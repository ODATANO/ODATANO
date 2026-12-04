import cds from '@sap/cds';

import { TEST_FIXTURES } from './test-fixtures';
import { setupKoiosMocks, setupTxInfoMock, nock } from './mock-helpers';
// Native require: must share the module graph of the cds.test()-booted CAP
// server, or the handlers never see the app context set by createTestContext.
const { createTestContext, resetAppContext, shutdownAppContext } =
  require('../../srv/server') as typeof import('../../srv/server');

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

// Skip server auto-init - mock tests create their own context after setting up nock mocks
process.env.SKIP_AUTO_INIT = 'true';
process.env.BACKENDS = 'koios';
delete process.env.OGMIOS_URL;
delete process.env.OGMIOS_WS_URL;

/**
 * Transaction submission through CardanoTransactionService against a nock-mocked Koios.
 */

describe('Transaction Submission Tests [MOCKED]', () => {
  const test = cds.test(__dirname + '/../../');
  const expect = test.expect;

  beforeAll(async () => {
    nock.cleanAll();
    nock.disableNetConnect();
    nock.enableNetConnect(/localhost/);
    setupKoiosMocks();

    const testContext = await createTestContext(['koios']);
    resetAppContext(testContext);
  });

  beforeEach(async () => {
    await test.data.reset();
    nock.cleanAll();
    setupKoiosMocks();
  });

  afterEach(() => {
    nock.cleanAll();
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await shutdownAppContext();
  });

  describe('Koios Backend - TX Submission Mock', () => {
    it('SubmitSignedTransaction - successful submission without prior build', async () => {
      const scope = nock('https://preview.koios.rest')
        .post('/api/v1/submittx')
        .reply(200, TEST_FIXTURES.expectedTxHashWithTtl);

      const submitResponse = await test.post(
        '/odata/v4/cardano-transaction/SubmitSignedTransaction',
        {
          signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
          network: TEST_FIXTURES.network,
        }
      );

      expect(submitResponse.status).to.equal(200);
      expect(submitResponse.data.txHash).to.equal(TEST_FIXTURES.expectedTxHashWithTtl);
      expect(scope.isDone()).to.be.true;
    });

    it('SubmitSignedTransaction - refuses a transaction without an expiry and sends nothing', async () => {
      const scope = nock('https://preview.koios.rest').post('/api/v1/submittx').reply(200, TEST_FIXTURES.expectedTxHashCbor2);

      const { status, data } = await test.post(
        '/odata/v4/cardano-transaction/SubmitSignedTransaction',
        { signedTxCbor: TEST_FIXTURES.signedTxCbor2, network: TEST_FIXTURES.network },
      ).catch(err => err.response);

      expect(status).to.equal(400);
      expect(data.error.message).to.match(/no expiry/);
      expect(scope.isDone()).to.be.false;
    });

    it('SubmitTransaction - successful submission with prior build', async () => {

      const mockBuildId = 'test-build-123';
      const { INSERT } = cds.ql;
      const now = Date.now();
      await cds.run(
        INSERT.into('CardanoTransactionService.TransactionBuilds').entries({
          id: mockBuildId,
          network: TEST_FIXTURES.network,
          senderAddress: TEST_FIXTURES.addressWithFunds,
          recipientAddress: TEST_FIXTURES.emptyAddress,
          lovelaceAmount: TEST_FIXTURES.lovelaceAmount,
          changeAddress: TEST_FIXTURES.addressWithFunds,
          status: 'BUILT',
          unsignedTxCbor: 'mock_unsigned_tx_cbor',
          txBodyHash: TEST_FIXTURES.expectedTxHashWithTtl,
          createdAt: now,
          validFrom: new Date(now).toISOString(),
          validTo: new Date(now + 300000).toISOString(),
        })
      );

      const scope = nock('https://preview.koios.rest')
        .post('/api/v1/submittx')
        .reply(200, TEST_FIXTURES.expectedTxHashWithTtl);

      const submitResponse = await test.post(
        '/odata/v4/cardano-transaction/SubmitTransaction',
        {
          buildId: mockBuildId,
          signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
        }
      );

      expect(submitResponse.status).to.equal(200);
      expect(submitResponse.data).to.exist;
      expect(submitResponse.data.txHash).to.equal(TEST_FIXTURES.expectedTxHashWithTtl);
      expect(submitResponse.data.build_id).to.equal(mockBuildId);
      expect(scope.isDone()).to.be.true;
    });

    it('SubmitTransaction - adds a CIP-30 witness set to the build before submitting', async () => {
      const buildId = 'test-build-witness-set';
      const now = Date.now();
      await cds.run(
        cds.ql.INSERT.into('CardanoTransactionService.TransactionBuilds').entries({
          id: buildId,
          network: TEST_FIXTURES.network,
          senderAddress: TEST_FIXTURES.addressWithFunds,
          recipientAddress: TEST_FIXTURES.emptyAddress,
          lovelaceAmount: TEST_FIXTURES.lovelaceAmount,
          changeAddress: TEST_FIXTURES.addressWithFunds,
          status: 'BUILT',
          unsignedTxCbor: TEST_FIXTURES.unsignedTxCbor,
          txBodyHash: TEST_FIXTURES.txBodyHash,
          createdAt: now,
          validFrom: new Date(now).toISOString(),
          validTo: new Date(now + 300000).toISOString(),
        })
      );

      // nock hands a binary request body to the matcher as hex
      let posted = '';
      const scope = nock('https://preview.koios.rest')
        .post('/api/v1/submittx', (body: string) => { posted = String(body); return true; })
        .reply(200, TEST_FIXTURES.txBodyHash);

      const submitResponse = await test.post('/odata/v4/cardano-transaction/SubmitTransaction', {
        buildId,
        signedTxCbor: TEST_FIXTURES.witnessSetCbor,
      });

      expect(submitResponse.status).to.equal(200);
      expect(submitResponse.data.txHash).to.equal(TEST_FIXTURES.txBodyHash);
      expect(scope.isDone()).to.be.true;
      // a full transaction (4-element array) that carries the wallet's witness
      expect(posted.startsWith('84')).to.be.true;
      expect(posted).to.include(TEST_FIXTURES.witnessSetCbor.slice(-128));
    });

    // ============================================================================
    // Error Scenario Tests
    // ============================================================================

    describe('Error Scenarios', () => {

      it('SubmitSignedTransaction - should return 400 for invalid signature', async () => {
        // a refusal is final only for a transaction that is not on chain
        setupTxInfoMock([]);
        const scope = nock('https://preview.koios.rest')
          .post('/api/v1/submittx')
          // the node's ledger failure for a bad signature, final for these bytes in any ledger state
          .reply(400, { error: 'ShelleyTxValidationError ShelleyBasedEraConway (ApplyTxError [ConwayUtxowFailure (InvalidWitnessesUTXOW [VKey (VKeyHash "…")])])' });

        const { status, data } = await test.post(
          '/odata/v4/cardano-transaction/SubmitSignedTransaction',
          {
            signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
            network: TEST_FIXTURES.network,
          }
        ).catch(err => err.response);

        expect(status).to.equal(400);
        expect(data).to.have.property('error');
        expect(data.error).to.have.property('message');
        expect(data.error.message).to.match(/InvalidWitnessesUTXOW/);
        expect(scope.isDone()).to.be.true;
      });

      it('SubmitSignedTransaction - should return 503 for network timeout', async () => {
        const scope = nock('https://preview.koios.rest')
          .post('/api/v1/submittx')
          .reply(503, {
            error: 'Service temporarily unavailable: timeout exceeded'
          });

        const { status, data } = await test.post(
          '/odata/v4/cardano-transaction/SubmitSignedTransaction',
          {
            signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
            network: TEST_FIXTURES.network,
          }
        ).catch(err => err.response);

        expect(status).to.equal(503);
        expect(data).to.have.property('error');
        expect(data.error.code).to.equal('ODATANO_SUBMIT_OUTCOME_UNKNOWN');
        // the answer names the backend and the status, not the provider's own text
        expect(data.error.message).to.include('koios: HTTP 503');
        expect(data.error.message).to.not.include('timeout exceeded');
        expect(scope.isDone()).to.be.true;
      });

      it('SubmitSignedTransaction - should return 409 for duplicate transaction', async () => {
        const scope = nock('https://preview.koios.rest')
          .post('/api/v1/submittx')
          .reply(400, {
            error: `Transaction ${TEST_FIXTURES.expectedTxHashWithTtl} already exists in mempool`
          });

        const { status, data } = await test.post(
          '/odata/v4/cardano-transaction/SubmitSignedTransaction',
          {
            signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
            network: TEST_FIXTURES.network,
          }
        ).catch(err => err.response);

        expect(status).to.equal(409);
        expect(data).to.have.property('error');
        expect(data.error).to.have.property('message');
        expect(data.error.message).to.match(/already|exists|duplicate/i);
        expect(scope.isDone()).to.be.true;
      });

      it('SubmitSignedTransaction - should return 503 for backend unavailable', async () => {
        const scope = nock('https://preview.koios.rest')
          .post('/api/v1/submittx')
          .reply(502, {
            error: 'Bad Gateway: upstream connection refused'
          });

        const { status, data } = await test.post(
          '/odata/v4/cardano-transaction/SubmitSignedTransaction',
          {
            signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
            network: TEST_FIXTURES.network,
          }
        ).catch(err => err.response);

        expect(status).to.equal(503);
        expect(data).to.have.property('error');
        expect(data.error).to.have.property('message');
        expect(scope.isDone()).to.be.true;
      });

      it('SubmitSignedTransaction - a decoding refusal of the node is no verdict: 503, the outcome stays open', async () => {
        setupTxInfoMock([]);
        const scope = nock('https://preview.koios.rest')
          .post('/api/v1/submittx')
          .reply(400, {
            error: 'Failed to deserialize transaction CBOR'
          });

        const { status, data } = await test.post(
          '/odata/v4/cardano-transaction/SubmitSignedTransaction',
          {
            signedTxCbor: TEST_FIXTURES.signedTxCborWithTtl,
            network: TEST_FIXTURES.network,
          }
        ).catch(err => err.response);

        // ODATANO decoded the bytes itself before the send; the node's refusal depends on its era, not the bytes
        expect(status).to.equal(503);
        expect(data.error.code).to.equal('ODATANO_SUBMIT_OUTCOME_UNKNOWN');
        expect(scope.isDone()).to.be.true;
      });
    });
  });
});
