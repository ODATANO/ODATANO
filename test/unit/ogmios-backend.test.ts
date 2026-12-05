vi.mock('@sap/cds', () => {
  const cdsMock = {
  log: vi.fn(() => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  })),
};
  return { default: cdsMock, ...cdsMock };
});

vi.mock('@cardano-ogmios/client', () => ({
  createInteractionContext: vi.fn(),
  createLedgerStateQueryClient: vi.fn(),
  createTransactionSubmissionClient: vi.fn(),
  Method: vi.fn()
}));

import { Method, createInteractionContext, createLedgerStateQueryClient } from '@cardano-ogmios/client';
import { withCallSignal } from '../../srv/blockchain/backends/call-signal';
import { credentialToStakeAddress } from '../../srv/utils/mappers';
import { blake2b_224 } from '@harmoniclabs/crypto';
import { OgmiosBackend, resolveOgmiosTip, resolveOgmiosHeight, decodeDrepId, ogmiosScriptHash, issuerKeyToPoolId, mapOgmiosEpochState } from '../../srv/blockchain/backends/ogmios-backend';
import { BackendInitError, NotFoundError, ProviderUnavailableError, ScriptValidationError, TransactionValidationError, isSubmitRejection } from '../../srv/utils/errors';

describe('OgmiosBackend', () => {
  const NETWORK = 'preview' as const;
  const TIMEOUT_MS = 5000;
  const OGMIOS_URL = 'ws://localhost:1337';

  describe('Constructor', () => {
    it('should create instance successfully when ogmiosUrl is provided', () => {
      expect(() => new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL)).not.toThrow();

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(backend.name).toBe('ogmios');
    });

    it('should throw BackendInitError when ogmiosUrl is not provided', () => {
      expect(() => new OgmiosBackend(NETWORK, TIMEOUT_MS, '')).toThrow(BackendInitError);

      // Verify the error is about ogmios backend initialization
      try {
        new OgmiosBackend(NETWORK, TIMEOUT_MS, '');
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        expect(error).toBeInstanceOf(BackendInitError);
        expect((error as BackendInitError).backendName).toBe('ogmios');
      }
    });

    it('should throw BackendInitError when ogmiosUrl is empty string', () => {
      expect(() => new OgmiosBackend(NETWORK, TIMEOUT_MS, '')).toThrow(BackendInitError);
    });
  });

  describe('URL Validation', () => {
    it('should reject invalid URL scheme (http://)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, 'http://localhost:1337');
      await expect(backend.init()).rejects.toThrow(BackendInitError);
    });

    it('should reject invalid URL scheme (https://)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, 'https://localhost:1337');
      await expect(backend.init()).rejects.toThrow(BackendInitError);
    });

    it('should reject link-local/metadata IP (169.254.x.x)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, 'ws://169.254.169.254:1337');
      await expect(backend.init()).rejects.toThrow(BackendInitError);
    });

    it('should reject IPv6 link-local (fe80::)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, 'ws://[fe80::1]:1337');
      await expect(backend.init()).rejects.toThrow(BackendInitError);
    });

    it('should accept wss:// scheme', () => {
      // Will fail on connection, but URL validation should pass
      new OgmiosBackend(NETWORK, TIMEOUT_MS, 'wss://ogmios.example.com:1337');
      // validateOgmiosUrl is called in init(), which will fail on createInteractionContext, not URL validation
      expect(() => (OgmiosBackend as any).validateOgmiosUrl('wss://ogmios.example.com:1337')).not.toThrow();
    });
  });

  describe('convertOgmiosValue', () => {
    let backend: OgmiosBackend;

    beforeEach(() => {
      backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
    });

    it('should convert lovelace-only value correctly', () => {
      const ogmiosValue = {
        ada: { lovelace: 1000000 }
      };

      // Access private method via type assertion
      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toEqual([
        { unit: 'lovelace', quantity: '1000000' }
      ]);
    });

    it('should convert value with native assets correctly', () => {
      const ogmiosValue = {
        ada: { lovelace: 2000000 },
        'policy123': {
          'asset1': 100,
          'asset2': 200
        }
      };

      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toHaveLength(3);
      expect(result).toContainEqual({ unit: 'lovelace', quantity: '2000000' });
      expect(result).toContainEqual({ unit: 'policy123asset1', quantity: '100' });
      expect(result).toContainEqual({ unit: 'policy123asset2', quantity: '200' });
    });

    it('should convert multiple policies with multiple assets', () => {
      const ogmiosValue = {
        ada: { lovelace: 5000000 },
        'policyABC': {
          'tokenX': 500
        },
        'policyDEF': {
          'tokenY': 1000,
          'tokenZ': 2000
        }
      };

      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toHaveLength(4);
      expect(result).toContainEqual({ unit: 'lovelace', quantity: '5000000' });
      expect(result).toContainEqual({ unit: 'policyABCtokenX', quantity: '500' });
      expect(result).toContainEqual({ unit: 'policyDEFtokenY', quantity: '1000' });
      expect(result).toContainEqual({ unit: 'policyDEFtokenZ', quantity: '2000' });
    });

    it('should handle value without lovelace (assets only)', () => {
      const ogmiosValue = {
        'policy456': {
          'nft1': 1
        }
      };

      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toEqual([
        { unit: 'policy456nft1', quantity: '1' }
      ]);
    });

    it('should return only lovelace when no native assets present', () => {
      const ogmiosValue = {
        ada: { lovelace: 10000000 }
      };

      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toEqual([
        { unit: 'lovelace', quantity: '10000000' }
      ]);
    });

    it('should handle empty value object', () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const result = (backend as any).convertOgmiosValue({});
      expect(result).toEqual([]);
    });

    it('should handle value with ada but no lovelace', () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const result = (backend as any).convertOgmiosValue({ ada: {} });
      expect(result).toEqual([]);
    });

    it('should handle BigInt lovelace values', () => {
      const ogmiosValue = {
        ada: { lovelace: BigInt('999999999999999') }
      };

      const result = (backend as any).convertOgmiosValue(ogmiosValue);

      expect(result).toEqual([
        { unit: 'lovelace', quantity: '999999999999999' }
      ]);
    });
  });

  describe('getAccount', () => {
    it('should return account data for valid stake address', async () => {
      const mockStateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([{
          rewards: 1500000,
          deposit: 2000000,
          stakePool: { id: 'pool1abc123' },
          delegateRepresentative: { type: 'registered', id: 'bed9febc46ee63fa370bbc65446c067d61adcc46d8094e372694666b', from: 'verificationKey' }
        }])
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;

      const result = await backend.getAccount('stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr');

      // Ogmios queries from tip by default - no acquire/release needed
      expect(mockStateQueryClient.rewardAccountSummaries).toHaveBeenCalledWith({
        keys: ['stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr']
      });

      expect(result).toEqual({
        stakeaddress: 'stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr',
        active: true,
        // the summary carries the current balance only; every figure it does not report is null
        activeEpoch: null,
        controlledAmount: null,
        rewardsSum: null,
        withdrawalsSum: null,
        reservesSum: null,
        treasurySum: null,
        withdrawableAmount: '1500000',
        poolId: 'pool1abc123',
        drepId: 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0',
        addresses: []
      });
    });

    it('asks under scripts for a script stake address', async () => {
      const mockStateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([{ rewards: 0, deposit: 2000000 }])
      };
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;

      const script = 'stake_test17q3mtzuc29qluhla96unchhylg8pr4r2jdxzsd7qyvq8rlgjag3dz';
      const result = await backend.getAccount(script);

      expect(mockStateQueryClient.rewardAccountSummaries).toHaveBeenCalledWith({ scripts: [script] });
      expect(result.active).toBe(true);
    });

    it('should throw NotFoundError when account does not exist', async () => {
      const mockStateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([])
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;

      await expect(
        backend.getAccount('stake1u8notfound')
      ).rejects.toThrow('Account');
    });

    it('should throw error when stateQueryClient is not initialized', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = null;

      await expect(
        backend.getAccount('stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr')
      ).rejects.toThrow('Failed to initialize backend: ogmios');
    });

    // Ogmios 7.0 writes rewards 0 into a summary without a pool, whatever the account holds
    it('reports the balance of an account without a pool delegation as unknown', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([{
          from: 'verificationKey', credential: '0c'.repeat(28),
          delegateRepresentative: { type: 'abstain' }, rewards: { ada: { lovelace: 0 } }, deposit: { ada: { lovelace: 2000000 } },
        }]),
      };

      const result = await backend.getAccount('stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr');

      expect(result).toMatchObject({ active: true, poolId: null, drepId: 'drep_always_abstain', rewardsSum: null, withdrawableAmount: null });
    });

    it('reports the balance of an account with a pool delegation, zero included', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([{ stakePool: { id: 'pool1x' }, rewards: { ada: { lovelace: 0 } } }]),
      };
      expect(await backend.getAccount('stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr'))
        .toMatchObject({ poolId: 'pool1x', rewardsSum: null, withdrawableAmount: '0' });
    });

    it('maps the predefined DReps (abstain / no confidence)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {
        rewardAccountSummaries: vi.fn()
          .mockResolvedValueOnce([{ rewards: 0, delegateRepresentative: { type: 'abstain' } }])
          .mockResolvedValueOnce([{ rewards: 0, delegateRepresentative: { type: 'noConfidence' } }]),
      };

      expect((await backend.getAccount('stake1u8a')).drepId).toBe('drep_always_abstain');
      expect((await backend.getAccount('stake1u8a')).drepId).toBe('drep_always_no_confidence');
    });

    it('should extract lovelace from Ogmios v6 {ada:{lovelace}} value objects (no "[object Object]")', async () => {
      const mockStateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue([{
          // real Ogmios v6 shape: value objects, not numbers
          rewards: { ada: { lovelace: 1_500_000n } },
          deposit: { ada: { lovelace: 2_000_000n } },
          stakePool: { id: 'pool1abc123' },
        }])
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;

      const result = await backend.getAccount('stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrem30yavmgfswmswysxcgvr');

      expect(result.withdrawableAmount).toBe('1500000');
      expect(result.rewardsSum).toBeNull();
      expect(result.withdrawableAmount).toBe('1500000');
      expect(result.poolId).toBe('pool1abc123');
    });
  });

  describe('shutdown', () => {
    it('should terminate socket and set isShutdown flag', async () => {
      const mockSocket = {
        readyState: 1, // OPEN
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn().mockImplementation((_event: string, cb: () => void) => { cb(); }),
        terminate: vi.fn()
      };
      const mockContext = {
        socket: mockSocket
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { shutdown: vi.fn() };
      (backend as any).txSubmissionClient = { shutdown: vi.fn() };
      (backend as any).context = mockContext;
      (backend as any).isShutdown = false;

      await backend.shutdown();

      expect(mockSocket.terminate).toHaveBeenCalled();
      expect((backend as any).isShutdown).toBe(true);
      expect((backend as any).stateQueryClient).toBe(null);
      expect((backend as any).txSubmissionClient).toBe(null);
      expect((backend as any).context).toBe(null);
    });

    it('should handle null clients during shutdown', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = null;
      (backend as any).txSubmissionClient = null;
      (backend as any).context = null;

      await expect(backend.shutdown()).resolves.not.toThrow();
      expect((backend as any).isShutdown).toBe(true);
    });

    it('should be idempotent - calling shutdown twice should not throw', async () => {
      const mockSocket = {
        readyState: 1,
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn().mockImplementation((_event: string, cb: () => void) => { cb(); }),
        terminate: vi.fn()
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { shutdown: vi.fn() };
      (backend as any).txSubmissionClient = { shutdown: vi.fn() };
      (backend as any).context = { socket: mockSocket };
      (backend as any).isShutdown = false;

      await backend.shutdown();
      await backend.shutdown(); // second call should early-return

      // terminate should only be called once
      expect(mockSocket.terminate).toHaveBeenCalledTimes(1);
    });
  });

  describe('isConnected', () => {
    it('should return true when socket is open and not shutdown', () => {
      const mockSocket = {
        readyState: 1, // OPEN
        OPEN: 1
      };
      const mockContext = {
        socket: mockSocket
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).context = mockContext;
      (backend as any).isShutdown = false;

      expect(backend.isConnected()).toBe(true);
    });

    it('should return false when shutdown', () => {
      const mockSocket = {
        readyState: 1, // OPEN
        OPEN: 1
      };
      const mockContext = {
        socket: mockSocket
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).context = mockContext;
      (backend as any).isShutdown = true;

      expect(backend.isConnected()).toBe(false);
    });

    it('should return false when socket is not open', () => {
      const mockSocket = {
        readyState: 3, // CLOSED
        OPEN: 1
      };
      const mockContext = {
        socket: mockSocket
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).context = mockContext;
      (backend as any).isShutdown = false;

      expect(backend.isConnected()).toBe(false);
    });

    it('should return false when context is null', () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).context = null;
      (backend as any).isShutdown = false;

      expect(backend.isConnected()).toBe(false);
    });
  });

  describe('ensureNotShutdown', () => {
    it('should not throw when client is not shutdown', () => {
      const mockStateQueryClient = {
        epoch: vi.fn().mockResolvedValue(500)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      expect(() => (backend as any).ensureNotShutdown()).not.toThrow();
    });

    it('should throw when client is shutdown', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).isShutdown = true;

      expect(() => (backend as any).ensureNotShutdown()).toThrow('Ogmios client has been shutdown');
    });

    it('should prevent operations after shutdown', async () => {
      const mockStateQueryClient = {
        epoch: vi.fn().mockResolvedValue(500),
        protocolParameters: vi.fn().mockResolvedValue({})
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = true;

      await expect(backend.getProtocolParameters()).rejects.toThrow('Ogmios client has been shutdown');
    });
  });

  describe('submitTransaction', () => {
    it('should submit a transaction and return the transaction hash', async () => {
      const mockTxHash = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const mockTxSubmissionClient = {
        submitTransaction: vi.fn().mockResolvedValue(mockTxHash)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = mockTxSubmissionClient;
      (backend as any).isShutdown = false;

      const signedTxCbor = '84a300818258201234567890abcdef';
      const result = await backend.submitTransaction(signedTxCbor);

      expect(result).toBe(mockTxHash);
      expect(mockTxSubmissionClient.submitTransaction).toHaveBeenCalledWith(signedTxCbor);
    });

    it("turns a node rejection (JSON-RPC 3xxx) into a 400 carrying the node's reason", async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const rejection = Object.assign(new Error('Extraneous (i.e. non-required) scripts found in the transaction.'), {
        code: 3104, data: { extraneousScripts: ['61e32e15'] },
      });
      (backend as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(rejection) };
      (backend as any).isShutdown = false;

      await expect(backend.submitTransaction('84a4')).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/node rejected the transaction \(3104\): Extraneous .*61e32e15/),
      });
    });

    it('answers a failure without a node verdict as a 503, whatever words its text holds', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      // no JSON-RPC code: a socket or session failure, even when its text reads like a duplicate
      (backend as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(new Error('socket hang up: duplicate known transaction')) };
      (backend as any).isShutdown = false;
      await expect(backend.submitTransaction('84a4')).rejects.toMatchObject({ statusCode: 503, code: 'ODATANO_PROVIDER_UNAVAILABLE' });
    });

    it('decides a node refusal by its code, not by words such as "already known" in its text', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const worded = Object.assign(new Error('duplicate certificate, already known'), { code: 3145 });
      (backend as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(worded) };
      (backend as any).isShutdown = false;
      await expect(backend.submitTransaction('84a4')).rejects.toMatchObject({ statusCode: 400, originalError: { code: 3145 } });
    });

    describe('a resubmit the node reports as spent inputs', () => {
      const spent = () => Object.assign(new Error("The transaction couldn't be added to the mempool."), {
        code: 3997, data: { error: 'All inputs are spent. Transaction has probably already been included' },
      });
      const SIGNED = '84a400818258201234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef00018182581d60aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1a000f4240021a00029810031a00ffffffa0f5f6';
      function backendWith(inMempool: boolean, onChainOutputs: unknown[]) {
        const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
        (backend as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(spent()) };
        (backend as any).isShutdown = false;
        vi.spyOn(backend as any, 'mempoolHas').mockResolvedValue(inMempool);
        (backend as any).stateQueryClient = { utxo: vi.fn().mockResolvedValue(onChainOutputs) };
        return backend;
      }

      it('is a 409 when the transaction sits in the mempool', async () => {
        await expect(backendWith(true, []).submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 409, code: 'ODATANO_TX_ALREADY_SUBMITTED' });
      });

      it('is a 409 when the transaction is on chain', async () => {
        await expect(backendWith(false, [{ transaction: { id: 'x' }, index: 0 }]).submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 409 });
      });

      it('stays a 400 when another transaction spent the inputs', async () => {
        await expect(backendWith(false, []).submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 400 });
      });

      // a failed lookup is no proof the node lacks the transaction, so the refusal is no verdict
      it('is a 503 without verdict when the on-chain lookup hangs', async () => {
        const backend = backendWith(false, []);
        (backend as any).timeoutMs = 50;
        (backend as any).stateQueryClient = { utxo: vi.fn(() => new Promise(() => undefined)) };
        await expect(backend.submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 503, code: 'ODATANO_PROVIDER_UNAVAILABLE' });
      });

      it('is a 503 without verdict when the mempool lookup fails', async () => {
        const backend = backendWith(false, []);
        vi.spyOn(backend as any, 'mempoolHas').mockRejectedValue(new Error('socket closed'));
        const err = await backend.submitTransaction(SIGNED).catch((e: unknown) => e);
        expect(err).toMatchObject({ statusCode: 503 });
        expect(isSubmitRejection(err)).toBe(false);
      });

      it('asks for a ledger refusal by its code 3117 alone, whatever its text, and keeps the code on the 400', async () => {
        const unknownRefs = () => Object.assign(new Error('Some transaction outputs referenced as inputs are unknown.'), {
          code: 3117, data: { unknownOutputReferences: [{ transaction: { id: 'ab'.repeat(32) }, index: 0 }] },
        });
        const held = backendWith(true, []);
        (held as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(unknownRefs()) };
        await expect(held.submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 409 });

        const other = backendWith(false, []);
        (other as any).txSubmissionClient = { submitTransaction: vi.fn().mockRejectedValue(unknownRefs()) };
        const err = await other.submitTransaction(SIGNED).catch((e: unknown) => e);
        expect(err).toMatchObject({ statusCode: 400, originalError: { code: 3117 } });
      });

      it('takes a mempool refusal without spent inputs as a 400 and does not ask', async () => {
        const backend = backendWith(true, []);
        (backend as any).txSubmissionClient = {
          submitTransaction: vi.fn().mockRejectedValue(Object.assign(new Error('mempool'), { code: 3997, data: { error: 'mempool is full' } })),
        };
        await expect(backend.submitTransaction(SIGNED)).rejects.toMatchObject({ statusCode: 400, originalError: { code: 3997 } });
        expect((backend as any).mempoolHas).not.toHaveBeenCalled();
      });

      it('stays a 400 when the signed CBOR has no readable hash', async () => {
        const backend = backendWith(true, []);
        await expect(backend.submitTransaction('84a0')).rejects.toMatchObject({ statusCode: 400 });
        expect((backend as any).mempoolHas).not.toHaveBeenCalled();
      });
    });

    it('should throw error when backend is shutdown', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).isShutdown = true;

      await expect(backend.submitTransaction('84a300818258201234567890abcdef'))
        .rejects.toThrow('Ogmios client has been shutdown');
    });

    it('should throw error when txSubmissionClient is not initialized', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = null;
      (backend as any).isShutdown = false;

      await expect(backend.submitTransaction('84a300818258201234567890abcdef'))
        .rejects.toThrow();
    });
  });

  describe('evaluateTransaction', () => {
    it('should evaluate a transaction and return execution budgets', async () => {
      const mockEvaluationResult = [
        {
          validator: { purpose: 'spend', index: 0 },
          budget: { memory: 500000, cpu: 200000000 }
        }
      ];

      const mockTxSubmissionClient = {
        evaluateTransaction: vi.fn().mockResolvedValue(mockEvaluationResult)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = mockTxSubmissionClient;
      (backend as any).isShutdown = false;

      const unsignedTxCbor = '84a400818258201234567890abcdef';
      const result = await backend.evaluateTransaction(unsignedTxCbor);

      expect(result).toEqual(mockEvaluationResult);
      expect(mockTxSubmissionClient.evaluateTransaction).toHaveBeenCalledWith(unsignedTxCbor);
    });

    it('should return multiple validator budgets for multi-script tx', async () => {
      const mockEvaluationResult = [
        { validator: { purpose: 'spend', index: 0 }, budget: { memory: 500000, cpu: 200000000 } },
        { validator: { purpose: 'mint', index: 0 }, budget: { memory: 300000, cpu: 150000000 } }
      ];

      const mockTxSubmissionClient = {
        evaluateTransaction: vi.fn().mockResolvedValue(mockEvaluationResult)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = mockTxSubmissionClient;
      (backend as any).isShutdown = false;

      const result = await backend.evaluateTransaction('84a400818258201234567890abcdef');

      expect(result).toHaveLength(2);
      expect(result[0].budget.memory).toBe(500000);
      expect((result[1].validator as { purpose: string; index: number }).purpose).toBe('mint');
    });

    it('should throw error when backend is shutdown', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).isShutdown = true;

      await expect(backend.evaluateTransaction('84a400818258201234567890abcdef'))
        .rejects.toThrow('Ogmios client has been shutdown');
    });

    it('should throw error when txSubmissionClient is not initialized', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = null;
      (backend as any).isShutdown = false;

      await expect(backend.evaluateTransaction('84a400818258201234567890abcdef'))
        .rejects.toThrow();
    });

    it('should propagate evaluation errors from ogmios', async () => {
      const mockTxSubmissionClient = {
        evaluateTransaction: vi.fn().mockRejectedValue(
          new Error('Script execution failed: validation error')
        )
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = mockTxSubmissionClient;
      (backend as any).isShutdown = false;

      await expect(backend.evaluateTransaction('84a400818258201234567890abcdef'))
        .rejects.toThrow('Script execution failed');
    });

    const rpcError = (code: number, message: string, data?: unknown) => Object.assign(new Error(message), { code, data });
    const rejectingBackend = (err: Error) => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).txSubmissionClient = { evaluateTransaction: vi.fn().mockRejectedValue(err) };
      (backend as any).isShutdown = false;
      return backend;
    };

    it('maps a 3010 script failure to a ScriptValidationError naming the validator', async () => {
      const backend = rejectingBackend(rpcError(3010, 'Some scripts of the transactions terminated with error(s).',
        [{ validator: { index: 0, purpose: 'withdraw' }, error: { code: 3012, message: 'failed', data: { validationError: 'Caused by: (error)', traces: [] } } }]));

      await expect(backend.evaluateTransaction('84a0')).rejects.toSatisfy((e: unknown) =>
        e instanceof ScriptValidationError && (e as Error).message.includes('"purpose":"withdraw"'));
    });

    it('maps other evaluation failures to a TransactionValidationError with the reason', async () => {
      const backend = rejectingBackend(rpcError(3004, 'Unable to create the evaluation context.', { reason: 'unknown input' }));

      await expect(backend.evaluateTransaction('84a0')).rejects.toSatisfy((e: unknown) =>
        e instanceof TransactionValidationError && (e as Error).message.includes('unknown input'));
    });

    it('keeps a 3003 node-tip-too-old failure retryable', async () => {
      const backend = rejectingBackend(rpcError(3003, 'The node is still synchronizing.'));

      await expect(backend.evaluateTransaction('84a0')).rejects.toBeInstanceOf(ProviderUnavailableError);
    });
  });

  describe('shutdown error handling', () => {
    it('should handle shutdown when no socket exists', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { shutdown: vi.fn() };
      (backend as any).txSubmissionClient = { shutdown: vi.fn() };
      (backend as any).context = null;
      (backend as any).isShutdown = false;

      await expect(backend.shutdown()).resolves.not.toThrow();
      expect((backend as any).isShutdown).toBe(true);
    });

    it('should handle shutdown when socket is already closed', async () => {
      const mockSocket = {
        readyState: 3, // CLOSED
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn(),
        terminate: vi.fn()
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = null;
      (backend as any).txSubmissionClient = null;
      (backend as any).context = { socket: mockSocket };
      (backend as any).isShutdown = false;

      await expect(backend.shutdown()).resolves.not.toThrow();
      expect((backend as any).isShutdown).toBe(true);
      // terminate should NOT be called since socket is already closed
      expect(mockSocket.terminate).not.toHaveBeenCalled();
    });

    it('should clean up all references even with closed socket', async () => {
      const mockSocket = {
        readyState: 3, // CLOSED
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn(),
        terminate: vi.fn()
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { shutdown: vi.fn() };
      (backend as any).txSubmissionClient = { shutdown: vi.fn() };
      (backend as any).context = { socket: mockSocket };
      (backend as any).isShutdown = false;

      await expect(backend.shutdown()).resolves.not.toThrow();
      expect((backend as any).isShutdown).toBe(true);
      expect((backend as any).stateQueryClient).toBe(null);
      expect((backend as any).txSubmissionClient).toBe(null);
      expect((backend as any).context).toBe(null);
    });
  });

  describe('decodeDrepId', () => {
    // CIP-129: 0x22 = DRep key hash, 0x23 = DRep script hash, then the 28-byte hash
    const HASH = 'ab'.repeat(28);
    const KEY_DREP = 'drep1y246h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2caa85du';
    const SCRIPT_DREP = 'drep1yw46h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2ca0h9dm';

    it('splits a key-hash DRep ID into hash + isScript=false', () => {
      expect(decodeDrepId(KEY_DREP)).toEqual({ hashHex: HASH, isScript: false });
    });

    it('splits a script-hash DRep ID into hash + isScript=true', () => {
      expect(decodeDrepId(SCRIPT_DREP)).toEqual({ hashHex: HASH, isScript: true });
    });

    it('rejects a payload that is not 29 bytes', () => {
      expect(() => decodeDrepId('drep1test')).toThrow();
    });
  });

  describe('ogmiosScriptHash', () => {
    // native script of preview UTxO d51ecfd4…#0; db-sync reports bfa7584b…
    const NATIVE_CBOR = '830301818200581cc1baff904af9856e688bd19fc0cdb723c34a3cef8e1caf42f8ef265d';

    it('hashes a native script with tag 0 (matches the ledger hash)', () => {
      expect(ogmiosScriptHash({ language: 'native', json: {}, cbor: NATIVE_CBOR }))
        .toBe('bfa7584bb6fca4ba58a9b7a5acb7ed046b0bfeab1c737651c447dc5c');
    });

    it.each([['plutus:v1', 1], ['plutus:v2', 2], ['plutus:v3', 3]])('prefixes %s with tag %i', (language, tag) => {
      const expected = Buffer.from(blake2b_224(Uint8Array.from([tag, ...Buffer.from(NATIVE_CBOR, 'hex')]))).toString('hex');
      expect(ogmiosScriptHash({ language, cbor: NATIVE_CBOR })).toBe(expected);
    });

    it('returns null without a script, an unknown language or missing cbor', () => {
      expect(ogmiosScriptHash(undefined)).toBeNull();
      expect(ogmiosScriptHash({ language: 'plutus:v9', cbor: NATIVE_CBOR })).toBeNull();
      expect(ogmiosScriptHash({ language: 'native', json: {} })).toBeNull();
    });
  });

  describe('issuerKeyToPoolId', () => {
    it('derives the bech32 pool id from the issuer cold key (preview block cea2ec57…)', () => {
      expect(issuerKeyToPoolId('bf55661898d4b7c66caf7106c4e45caacd8f51265cf0dc61dabf6dd12fb5d952'))
        .toBe('pool1p0mrcmu9qn0x6nk4eunj0p8qy3tryv370a96u9su2l6jwkytnru');
    });
  });

  describe('getDrep — queryLedgerState/delegateRepresentatives via Method()', () => {
    const HASH = 'ab'.repeat(28);
    const KEY_DREP = 'drep1y246h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2caa85du';
    const SCRIPT_DREP = 'drep1yw46h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2ca0h9dm';
    // An OPEN socket: ensureConnected() otherwise treats the context as dead and
    // reconnects through the mocked createInteractionContext (which returns nothing).
    const CONTEXT = { socket: { readyState: 1, OPEN: 1 } };

    /** Drive the backend's own `handler` with a fake JSON-RPC envelope. */
    function mockRpc(envelope: Record<string, unknown>) {
      vi.mocked(Method).mockReset();
      vi.mocked(Method).mockImplementation((req: any, res: any) => new Promise((resolve, reject) => {
        res.handler({ method: req.method, ...envelope }, resolve, reject);
      }) as any);
    }

    function makeBackend(currentEpoch = 250) {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { epoch: vi.fn().mockResolvedValue(currentEpoch) };
      (backend as any).context = CONTEXT;
      (backend as any).isShutdown = false;
      return backend;
    }

    it('is not declared unsupported', () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(backend.unsupportedMethods.has('getDrep')).toBe(false);
    });

    it('queries by key hash and maps a registered DRep', async () => {
      mockRpc({ result: [{
        type: 'registered', id: HASH, from: 'verificationKey',
        mandate: { epoch: 300 },
        stake: { ada: { lovelace: 123456789n } },
        deposit: { ada: { lovelace: 500000000n } },
      }] });

      const result = await makeBackend(250).getDrep(KEY_DREP);

      expect(vi.mocked(Method)).toHaveBeenCalledTimes(1);
      const [req, , ctx] = vi.mocked(Method).mock.calls[0] as any[];
      expect(req).toEqual({
        method: 'queryLedgerState/delegateRepresentatives',
        params: { keys: [HASH] },
      });
      expect(ctx).toBe(CONTEXT);
      expect(result).toEqual({
        drepId: KEY_DREP,
        hex: HASH,
        amount: '123456789',
        hasScript: false,
        lastActiveEpoch: null,
        expired: false,
        retired: false,
      });
    });

    it('queries by script hash and reports hasScript', async () => {
      mockRpc({ result: [{ type: 'registered', id: HASH, from: 'script', mandate: { epoch: 300 }, stake: { ada: { lovelace: 1n } } }] });

      const result = await makeBackend(250).getDrep(SCRIPT_DREP);

      const [req] = vi.mocked(Method).mock.calls[0] as any[];
      expect(req.params).toEqual({ scripts: [HASH] });
      expect(result.hasScript).toBe(true);
      expect(result.amount).toBe('1');
    });

    it('derives expired from a mandate epoch before the current epoch', async () => {
      mockRpc({ result: [{ type: 'registered', id: HASH, from: 'verificationKey', mandate: { epoch: 200 } }] });

      const result = await makeBackend(250).getDrep(KEY_DREP);

      expect(result.expired).toBe(true);
      expect(result.amount).toBe('0');
    });

    it('throws NotFoundError when the ledger lists no registered DRep for the credential', async () => {
      mockRpc({ result: [] });

      await expect(makeBackend().getDrep(KEY_DREP)).rejects.toThrow(NotFoundError);
    });

    it('ignores abstain/noConfidence rows and rows with a different id', async () => {
      mockRpc({ result: [
        { type: 'abstain', stake: { ada: { lovelace: 9n } } },
        { type: 'registered', id: 'cd'.repeat(28), from: 'verificationKey', mandate: { epoch: 300 } },
      ] });

      await expect(makeBackend().getDrep(KEY_DREP)).rejects.toThrow(NotFoundError);
    });

    it('surfaces a JSON-RPC error envelope as a rejection', async () => {
      mockRpc({ error: { code: 3000, message: 'query unavailable in current era' } });

      await expect(makeBackend().getDrep(KEY_DREP)).rejects.toThrow(/unavailable in current era/);
    });

    it('rejects when no interaction context is available', async () => {
      mockRpc({ result: [] });
      const backend = makeBackend();
      (backend as any).context = null;

      await expect(backend.getDrep(KEY_DREP)).rejects.toThrow(/context not available/);
      expect(vi.mocked(Method)).not.toHaveBeenCalled();
    });
  });

  describe('getPool', () => {
    it('should return pool data for valid pool', async () => {
      const mockStateQueryClient = {
        stakePools: vi.fn().mockResolvedValue({
          'pool1abc': {
            vrfVerificationKeyHash: 'vrf123',
            stake: { ada: { lovelace: 50000000000n } },
            pledge: 1000000000n,
            margin: 0.05,
            cost: 340000000n,
            rewardAccount: 'stake1u8reward'
          }
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getPool('pool1abc');
      expect(result.poolId).toBe('pool1abc');
      expect(result.vrfKeyHash).toBe('vrf123');
      expect(result.liveStake).toBe('50000000000');
      expect(result.pledge).toBe('1000000000');
      expect(result.margin).toBe(0.05);
      expect(result.fixedCost).toBe('340000000');
      expect(result.rewardAccount).toBe('stake1u8reward');
      // one pool's stake gives no live share; unavailable, not 0
      expect(result.liveSize).toBeNull();
      // registered without a metadata file
      expect(result).toMatchObject({ metadataUrl: null, metadataHash: null });
      expect(result.name).toBeUndefined();
    });

    it('reports where the metadata file is, not what it says', async () => {
      const metadata = { url: 'https://pool.example/p.json', hash: 'ab'.repeat(32) };
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { stakePools: vi.fn().mockResolvedValue({ pool1abc: { vrfVerificationKeyHash: 'vrf123', metadata } }) };
      (backend as any).isShutdown = false;

      const result = await backend.getPool('pool1abc');
      expect(result).toMatchObject({ metadataUrl: metadata.url, metadataHash: metadata.hash });
      expect(result.name).toBeUndefined();
    });

    it('should map Ogmios v6 value shapes (ValueAdaOnly pledge/cost, Ratio margin) without fabricating activeStake', async () => {
      const mockStateQueryClient = {
        stakePools: vi.fn().mockResolvedValue({
          'pool1v6': {
            vrfVerificationKeyHash: 'vrf456',
            stake: { ada: { lovelace: 7000000000n } },
            pledge: { ada: { lovelace: 1000000000n } }, // ValueAdaOnly object, not a bigint
            margin: '1/20',
            cost: { ada: { lovelace: 340000000n } },
            rewardAccount: 'stake1u8reward'
          }
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getPool('pool1v6');
      expect(result.pledge).toBe('1000000000');
      expect(result.fixedCost).toBe('340000000');
      expect(result.margin).toBeCloseTo(0.05, 10);
      // activeStake is not derivable from pool params
      expect(result.activeStake).toBeNull();
      expect(result.liveSaturation).toBeNull();
      expect(result.blocksMinted).toBeNull();
    });

    it('should throw NotFoundError when pool does not exist', async () => {
      const mockStateQueryClient = {
        stakePools: vi.fn().mockResolvedValue({})
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      await expect(backend.getPool('pool1notfound')).rejects.toThrow('Pool');
    });

    it('should handle pool with missing optional fields', async () => {
      const mockStateQueryClient = {
        stakePools: vi.fn().mockResolvedValue({
          'pool1minimal': {}
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getPool('pool1minimal');
      expect(result.vrfKeyHash).toBe('');
      expect(result.liveStake).toBe('0');
      expect(result.pledge).toBe('0');
      expect(result.margin).toBe(0);
      expect(result.fixedCost).toBe('0');
      expect(result.rewardAccount).toBe('');
    });

    it('reports blocksEpoch as null (not in the ledger state)', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { stakePools: vi.fn().mockResolvedValue({ 'pool1abc': {} }) };
      (backend as any).isShutdown = false;

      const result = await backend.getPool('pool1abc');
      expect(result.blocksEpoch).toBeNull();
    });
  });

  describe('getAccount - object format response', () => {
    it('should handle rewardAccountSummaries returning object instead of array', async () => {
      // Ogmios may return a record keyed by stake address
      const mockStateQueryClient = {
        rewardAccountSummaries: vi.fn().mockResolvedValue({
          'stake1u8test': {
            rewards: 500000,
            stakePool: { id: 'pool1delegated' },
            delegateRepresentative: { type: 'registered', id: 'bed9febc46ee63fa370bbc65446c067d61adcc46d8094e372694666b', from: 'verificationKey' }
          }
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getAccount('stake1u8test');
      expect(result.withdrawableAmount).toBe('500000');
      expect(result.rewardsSum).toBeNull();
      expect(result.poolId).toBe('pool1delegated');
      expect(result.drepId).toBe('drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0');
    });
  });

  describe('ensureConnected — reconnect on dead socket', () => {
    const mkDeadBackend = () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      // close handler cleared the clients; socket is CLOSED (3)
      (backend as any).stateQueryClient = null;
      (backend as any).context = { socket: { readyState: 3, OPEN: 1 } };
      (backend as any).isShutdown = false;
      const initSpy = vi.spyOn(backend, 'init').mockImplementation(async () => {
        (backend as any).stateQueryClient = {
          epoch: vi.fn().mockResolvedValue(450),
          ledgerTip: vi.fn().mockResolvedValue({ slot: 100, id: 'tip' }),
        };
        (backend as any).context = { socket: { readyState: 1, OPEN: 1 } };
        return true;
      });
      return { backend, initSpy };
    };

    it('re-initializes on the next request instead of staying dead until restart', async () => {
      const { backend, initSpy } = mkDeadBackend();

      const result = await backend.getLatestEpoch();

      expect(initSpy).toHaveBeenCalledTimes(1);
      expect(result.epoch).toBe(450);
    });

    it('shares a single reconnect across concurrent requests', async () => {
      const { backend, initSpy } = mkDeadBackend();

      const [a, b] = await Promise.all([backend.getLatestEpoch(), backend.getLatestEpoch()]);

      expect(initSpy).toHaveBeenCalledTimes(1);
      expect(a.epoch).toBe(450);
      expect(b.epoch).toBe(450);
    });

    it('does not reconnect when the socket is healthy', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {
        epoch: vi.fn().mockResolvedValue(500),
        ledgerTip: vi.fn().mockResolvedValue({ slot: 100, id: 'tip' }),
      };
      (backend as any).context = { socket: { readyState: 1, OPEN: 1 } };
      (backend as any).isShutdown = false;
      const initSpy = vi.spyOn(backend, 'init');

      await backend.getLatestEpoch();
      expect(initSpy).not.toHaveBeenCalled();
    });
  });

  describe('getAddress and network information', () => {
    it('getAddress decodes type and stake address and sums the UTxOs at the tip', async () => {
      const ADDR = 'addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8';
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const utxo = vi.fn().mockResolvedValue([
        { transaction: { id: 'a'.repeat(64) }, index: 0, address: ADDR, value: { ada: { lovelace: 2_000_000n } } },
        { transaction: { id: 'b'.repeat(64) }, index: 1, address: ADDR, value: { ada: { lovelace: 3_000_000n }, ['p'.repeat(56)]: { '746f6b': 5n } } },
      ]);
      (backend as any).stateQueryClient = { utxo };
      (backend as any).isShutdown = false;

      const address = await backend.getAddress(ADDR);

      expect(utxo).toHaveBeenCalledWith({ addresses: [ADDR] });
      expect(address).toMatchObject({
        address: ADDR, type: 'base', isScript: false,
        stakeAddress: 'stake_test1uzkwsx05zawfcpyj8x53e8q8an3qhal8fpwhe4q5uus6tlq5k9vsh',
        amount: [{ unit: 'lovelace', quantity: '5000000' }, { unit: `${'p'.repeat(56)}746f6b`, quantity: '5' }],
      });
      expect(address.utxos).toHaveLength(2);
      expect(backend.unsupportedMethods.has('getAddress')).toBe(false);
    });

    it('runs address queries on their own connection, not on the one tip and parameters use', async () => {
      const ADDR = 'addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8';
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const open = { readyState: 1, OPEN: 1 };
      const shared = { utxo: vi.fn() };
      const scan = { utxo: vi.fn().mockResolvedValue([]) };
      Object.assign(backend as any, { context: { socket: open }, stateQueryClient: shared, scanContext: { socket: open }, scanClient: scan, isShutdown: false });

      await backend.getAddressUtxos(ADDR);
      await backend.getAddress(ADDR);

      expect(scan.utxo).toHaveBeenCalledTimes(2);
      expect(shared.utxo).not.toHaveBeenCalled();
    });

    it('getNetworkInformation reports treasury, reserves and total from treasuryAndReserves', async () => {
      // preview epoch 1432 values; db-sync ada_pots reports the same two numbers
      vi.mocked(Method).mockReset();
      vi.mocked(Method).mockImplementation((req: any, res: any) => new Promise((resolve, reject) => {
        res.handler({
          method: req.method,
          result: { treasury: { ada: { lovelace: 7144014116012711n } }, reserves: { ada: { lovelace: 7553280172123790n } } },
        }, resolve, reject);
      }) as any);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {};
      (backend as any).context = { socket: { readyState: 1, OPEN: 1 } };
      (backend as any).isShutdown = false;

      const info = await backend.getNetworkInformation();

      expect(vi.mocked(Method).mock.calls[0][0]).toEqual({ method: 'queryLedgerState/treasuryAndReserves' });
      expect(info.supply).toEqual({
        max: '45000000000000000',
        total: '37446719827876210',
        circulating: null,
        locked: null,
        treasury: '7144014116012711',
        reserves: '7553280172123790',
      });
      expect(backend.unsupportedMethods.has('getNetworkInformation')).toBe(false);
    });

    // Historic / out-of-protocol queries: Ogmios bridges live node state only, so these
    // reject (declared in unsupportedMethods → orchestrator falls back to Koios)
    // instead of returning fabricated or empty data.
    it.each([
      ['getBlock', (b: any) => b.getBlock('a'.repeat(64))],
      ['getTransaction', (b: any) => b.getTransaction('a'.repeat(64))],
      ['getTransactionMetadata', (b: any) => b.getTransactionMetadata('a'.repeat(64))],
      ['getAssetInfo', (b: any) => b.getAssetInfo('a'.repeat(56) + '74657374')],
      ['getAddressTransactions', (b: any) => b.getAddressTransactions('addr_test1qtest')],
    ])('%s rejects (declared unsupported) rather than returning data', async (method, call) => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = {};
      (backend as any).isShutdown = false;

      await expect(call(backend)).rejects.toThrow(/not supported|not available/i);
      expect(backend.unsupportedMethods.has(method as string)).toBe(true);
    });
  });

  describe('getAddressUtxos — UTxO mapping', () => {
    const mkBackend = (utxos: unknown[]) => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { utxo: vi.fn().mockResolvedValue(utxos) };
      (backend as any).isShutdown = false;
      return backend;
    };

    it('should handle UTxO with null transaction', async () => {
      const backend = mkBackend([{
        transaction: null,
        index: 0,
        address: 'addr_test1qtest',
        value: { ada: { lovelace: 5000000 } }
      }]);

      const result = await backend.getAddressUtxos('addr_test1qtest');
      expect(result[0].txHash).toBe('');
      expect(result[0].amount[0].quantity).toBe('5000000');
    });

    it('should handle UTxO with missing address fallback', async () => {
      const backend = mkBackend([{
        transaction: { id: 'txhash123' },
        index: 2,
        value: { ada: { lovelace: 3000000 } }
        // no address field
      }]);

      const result = await backend.getAddressUtxos('addr_test1qfallback');
      expect(result[0].address).toBe('addr_test1qfallback');
    });

    it('should map datumHash, scriptRef AND the inline datum', async () => {
      const backend = mkBackend([{
        transaction: { id: 'txhash456' },
        index: 0,
        address: 'addr_test1qscript',
        value: { ada: { lovelace: 2000000 } },
        datumHash: 'datum_hash_abc',
        datum: 'd87980', // inline datum CBOR hex
        // preview UTxO d51ecfd4…#0; db-sync reports script hash bfa7584b…
        script: { language: 'native', cbor: '830301818200581cc1baff904af9856e688bd19fc0cdb723c34a3cef8e1caf42f8ef265d' }
      }]);

      const result = await backend.getAddressUtxos('addr_test1qscript');
      expect(result[0].datumHash).toBe('datum_hash_abc');
      expect(result[0].inlineDatum).toBe('d87980');
      expect(result[0].scriptRef).toBe('bfa7584bb6fca4ba58a9b7a5acb7ed046b0bfeab1c737651c447dc5c');
    });

    it('getUnspentOutputs queries the ledger by output reference and maps the result', async () => {
      const backend = mkBackend([{
        transaction: { id: 'txhash_out' }, index: 2, address: 'addr_test1qref',
        value: { ada: { lovelace: 3000000 } },
      }]);

      const result = await backend.getUnspentOutputs([{ txHash: 'txhash_out', outputIndex: 2 }]);

      expect((backend as any).stateQueryClient.utxo).toHaveBeenCalledWith({
        outputReferences: [{ transaction: { id: 'txhash_out' }, index: 2 }],
      });
      expect(result).toEqual([expect.objectContaining({ txHash: 'txhash_out', outputIndex: 2, address: 'addr_test1qref' })]);
      expect(await backend.getUnspentOutputs([])).toEqual([]);
    });

    it('should map inlineDatum as null when absent', async () => {
      const backend = mkBackend([{
        transaction: { id: 'txhash789' },
        index: 0,
        address: 'addr_test1qplain',
        value: { ada: { lovelace: 1000000 } }
      }]);

      const result = await backend.getAddressUtxos('addr_test1qplain');
      expect(result[0].inlineDatum).toBeNull();
    });
  });

  describe('getLatestBlock', () => {
    it('should handle origin tip (genesis block)', async () => {
      const mockStateQueryClient = {
        ledgerTip: vi.fn().mockResolvedValue('origin'),
        networkBlockHeight: vi.fn().mockResolvedValue('origin'),
        epoch: vi.fn().mockResolvedValue(0),
        eraStart: vi.fn().mockResolvedValue({
          time: { seconds: 1654041600n },
          slot: 0
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getLatestBlock();
      expect(result.height).toBe(0);
      expect(result.hash).toBe('');
      expect(result.slot).toBe(0);
    });

    it('should return block data with correct epoch slot calculation', async () => {
      const mockStateQueryClient = {
        ledgerTip: vi.fn().mockResolvedValue({ slot: 432123, id: 'blockhash123' }),
        networkBlockHeight: vi.fn().mockResolvedValue(100000),
        epoch: vi.fn().mockResolvedValue(1),
        eraStart: vi.fn().mockResolvedValue({
          time: { seconds: 1654041600n },
          slot: 0
        })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getLatestBlock();
      expect(result.height).toBe(100000);
      expect(result.hash).toBe('blockhash123');
      expect(result.slot).toBe(432123);
      expect(result.epoch).toBe(1);
      // preview: 86 400 slots/epoch → epoch 1 starts at slot 86 400
      expect(result.epochSlot).toBe(432123 - 86400);
      // Shelley-anchored: previewSystemStart (1666656000) + slot seconds
      expect(result.time).toBe(1666656000 + 432123);
    });
  });

  describe('getProtocolParameters', () => {
    it('should handle missing optional fields with zero defaults', async () => {
      const mockStateQueryClient = {
        protocolParameters: vi.fn().mockResolvedValue({}),
        epoch: vi.fn().mockResolvedValue(100)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getProtocolParameters();
      expect(result.epoch).toBe(100);
      expect(result.minUtxo).toBe('0');
      expect(result.minFeeA).toBe(0);
      expect(result.minFeeB).toBe(0);
      expect(result.maxBlockSize).toBe(0);
      expect(result.priceMem).toBe(0);
      expect(result.priceStep).toBe(0);
      expect(result.maxTxExMem).toBe('0');
      expect(result.maxTxExSteps).toBe('0');
      expect(result.maxBlockExMem).toBe('0');
      expect(result.maxBlockExSteps).toBe('0');
      expect(result.maxValSize).toBe('0');
      expect(result.collateralPercent).toBe(0);
      expect(result.maxCollateralInputs).toBe(0);
      expect(result.coinsPerUtxoSize).toBe('0');
      expect(result.maxBlockHeaderSize).toBe(0);
      expect(result.maxTxSize).toBe(0);
      expect(result.keyDeposit).toBe('0');
      expect(result.minPoolCost).toBe('0');
      expect(result.poolDeposit).toBe('0');
      expect(result.protocolMajorVer).toBe(0);
      expect(result.protocolMinorVer).toBe(0);
      expect(result.source).toBe('ogmios');
    });

    it('should handle fully populated protocol parameters', async () => {
      const mockStateQueryClient = {
        protocolParameters: vi.fn().mockResolvedValue({
          minUtxoDepositCoefficient: 4310,
          minFeeCoefficient: 44,
          minFeeConstant: { ada: { lovelace: 155381 } },
          maxBlockBodySize: { bytes: 90112 },
          scriptExecutionPrices: { memory: 0.0577, cpu: 0.0000721 },
          maxExecutionUnitsPerTransaction: { memory: 14000000, cpu: 10000000000 },
          maxExecutionUnitsPerBlock: { memory: 62000000, cpu: 40000000000 },
          maxValueSize: { bytes: 5000 },
          collateralPercentage: 150,
          maxCollateralInputs: 3,
          maxBlockHeaderSize: { bytes: 1100 },
          maxTransactionSize: { bytes: 16384 },
          stakeCredentialDeposit: { ada: { lovelace: 2000000 } },
          minStakePoolCost: { ada: { lovelace: 170000000 } },
          stakePoolDeposit: { ada: { lovelace: 500000000 } },
          stakePoolRetirementEpochBound: 18,
          desiredNumberOfStakePools: 500,
          stakePoolPledgeInfluence: 0.3,
          treasuryExpansion: 0.2,
          monetaryExpansion: 0.003,
          version: { major: 9, minor: 0 },
          plutusCostModels: {}
        }),
        epoch: vi.fn().mockResolvedValue(450)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getProtocolParameters();
      expect(result.epoch).toBe(450);
      expect(result.minFeeA).toBe(44);
      expect(result.minFeeB).toBe(155381);
      expect(result.maxBlockSize).toBe(90112);
      expect(result.collateralPercent).toBe(150);
      expect(result.maxCollateralInputs).toBe(3);
      expect(result.protocolMajorVer).toBe(9);
      expect(result.eMax).toBe(18);
      expect(result.nOpt).toBe(500);
    });

    it('parses Ratio strings ("num/den") and maps rho/tau to the correct sources', async () => {
      const mockStateQueryClient = {
        protocolParameters: vi.fn().mockResolvedValue({
          // Ogmios v6 delivers ratios as STRINGS — Number("3/1000") is NaN
          scriptExecutionPrices: { memory: '577/10000', cpu: '721/10000000' },
          stakePoolPledgeInfluence: '3/10',
          monetaryExpansion: '3/1000', // ρ
          treasuryExpansion: '1/5',    // τ
        }),
        epoch: vi.fn().mockResolvedValue(500)
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getProtocolParameters();
      expect(result.priceMem).toBeCloseTo(0.0577, 10);
      expect(result.priceStep).toBeCloseTo(0.0000721, 10);
      expect(result.a0).toBeCloseTo(0.3, 10);
      // ρ = monetaryExpansion, τ = treasuryCut
      expect(result.rho).toBeCloseTo(0.003, 10);
      expect(result.tau).toBeCloseTo(0.2, 10);
    });
  });

  describe('shutdown - CONNECTING socket state', () => {
    it('should terminate socket in CONNECTING state', async () => {
      const mockSocket = {
        readyState: 0, // CONNECTING
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn().mockImplementation((_event: string, cb: () => void) => { cb(); }),
        terminate: vi.fn()
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = null;
      (backend as any).txSubmissionClient = null;
      (backend as any).context = { socket: mockSocket };
      (backend as any).isShutdown = false;

      await backend.shutdown();
      expect(mockSocket.terminate).toHaveBeenCalled();
      expect((backend as any).isShutdown).toBe(true);
    });

    it('should handle close timeout during shutdown', async () => {
      vi.useFakeTimers();
      const mockSocket = {
        readyState: 1, // OPEN
        OPEN: 1,
        CONNECTING: 0,
        once: vi.fn(), // Never calls the callback — simulates timeout
        terminate: vi.fn()
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = null;
      (backend as any).txSubmissionClient = null;
      (backend as any).context = { socket: mockSocket };
      (backend as any).isShutdown = false;

      const shutdownPromise = backend.shutdown();
      vi.advanceTimersByTime(3000);
      await shutdownPromise;

      expect(mockSocket.terminate).toHaveBeenCalled();
      expect((backend as any).isShutdown).toBe(true);
      vi.useRealTimers();
    });
  });

  describe('getLatestEpoch', () => {
    it('should return epoch data with calculated boundaries', async () => {
      const mockStateQueryClient = {
        epoch: vi.fn().mockResolvedValue(100),
        eraStart: vi.fn().mockResolvedValue({
          time: { seconds: 1654041600n },
          slot: 0
        }),
        ledgerTip: vi.fn().mockResolvedValue({ slot: 43200100, id: 'tiphash' })
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      const result = await backend.getLatestEpoch();
      expect(result.epoch).toBe(100);
      // block statistics are not in the ledger state
      expect(result.block_count).toBeNull();
      expect(result.tx_count).toBeNull();
      expect(result.first_block_time).toBeNull();
      expect(result.fees).toBeNull();
      // preview geometry: epoch 100 spans slots [8 640 000, 8 726 400)
      expect(result.start_time).toBe(1666656000 + 100 * 86400);
      expect(result.end_time).toBe(1666656000 + 101 * 86400);
      expect(result.last_block_time).toBe(1666656000 + 43200100);
    });
  });

  describe('getCurrentSlot', () => {
    it('returns the slot from ledger tip', async () => {
      const mockStateQueryClient = {
        ledgerTip: vi.fn().mockResolvedValue({ slot: 80_000_123, id: 'tiphash' }),
        networkBlockHeight: vi.fn().mockResolvedValue(1_000_000),
        epoch: vi.fn().mockResolvedValue(100),
        eraStart: vi.fn().mockResolvedValue({ time: { seconds: 1654041600n }, slot: 0 }),
      };

      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = mockStateQueryClient;
      (backend as any).isShutdown = false;

      expect(await backend.getCurrentSlot()).toBe(80_000_123);
    });
  });

  describe('isUtxoUnspent', () => {
    const TX = 'a'.repeat(64);

    it('returns true when utxo query returns a non-empty array', async () => {
      const utxo = vi.fn().mockResolvedValue([{ transaction: { id: TX }, index: 0 }]);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { utxo };
      (backend as any).isShutdown = false;

      expect(await backend.isUtxoUnspent(TX, 0)).toBe(true);
    });

    it('returns false when utxo query returns an empty array', async () => {
      const utxo = vi.fn().mockResolvedValue([]);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { utxo };
      (backend as any).isShutdown = false;

      expect(await backend.isUtxoUnspent(TX, 0)).toBe(false);
    });

    it('passes the correct outputReferences shape to the client', async () => {
      const utxo = vi.fn().mockResolvedValue([]);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { utxo };
      (backend as any).isShutdown = false;

      await backend.isUtxoUnspent(TX, 7);
      expect(utxo).toHaveBeenCalledWith({
        outputReferences: [{ transaction: { id: TX }, index: 7 }],
      });
    });

    it('returns false for negative outputIndex without invoking the client', async () => {
      const utxo = vi.fn();
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      (backend as any).stateQueryClient = { utxo };
      (backend as any).isShutdown = false;

      expect(await backend.isUtxoUnspent(TX, -1)).toBe(false);
      expect(utxo).not.toHaveBeenCalled();
    });
  });

  describe('resolveOgmiosTip', () => {
    it('should return slot and hash from a normal tip', () => {
      const tip = { slot: 12345, id: 'abc123' };
      expect(resolveOgmiosTip(tip)).toEqual({ slot: 12345, hash: 'abc123' });
    });

    it('should return zeros for origin (genesis block)', () => {
      expect(resolveOgmiosTip('origin')).toEqual({ slot: 0, hash: '' });
    });
  });

  describe('resolveOgmiosHeight', () => {
    it('should return the height number directly', () => {
      expect(resolveOgmiosHeight(999)).toBe(999);
    });

    it('should return 0 for origin (genesis block)', () => {
      expect(resolveOgmiosHeight('origin')).toBe(0);
    });
  });

  describe('rewardAccountsAt', () => {
    const point = { slot: 100, hash: 'a'.repeat(64) };
    const KEY_HEX = '0008704b7444d9ffb4aaa314862a567a5c70c6316c28d34142eb1968';
    const SCRIPT_HEX = '5251b10396decb9ee019e00e6bc5c5b468da4d8b95e04afcc7f32b92';
    const KEY = credentialToStakeAddress(KEY_HEX, false, 'preview');
    const SCRIPT = credentialToStakeAddress(SCRIPT_HEX, true, 'preview');
    const UNDELEGATED = credentialToStakeAddress('ab'.repeat(28), false, 'preview');
    const terminate = vi.fn();

    function session(rewardAccountSummaries: ReturnType<typeof vi.fn>) {
      const shutdown = vi.fn(async () => undefined);
      vi.mocked(createInteractionContext).mockResolvedValue({ socket: { terminate } } as never);
      vi.mocked(createLedgerStateQueryClient).mockResolvedValue({ rewardAccountSummaries, shutdown } as never);
      return shutdown;
    }

    beforeEach(() => {
      terminate.mockReset();
      vi.mocked(createInteractionContext).mockReset();
      vi.mocked(createLedgerStateQueryClient).mockReset();
    });

    it('asks keys and scripts in their own lists at the block and maps what the node reports', async () => {
      // the two entries as a v7 node answers them; the third account is not delegated and absent
      const rewardAccountSummaries = vi.fn(async () => [
        { from: 'verificationKey', credential: KEY_HEX, stakePool: { id: 'pool1x' }, rewards: { ada: { lovelace: 51978764146 } }, deposit: { ada: { lovelace: 2000000 } } },
        { from: 'script', credential: SCRIPT_HEX, stakePool: { id: 'pool1y' }, delegateRepresentative: { type: 'abstain' }, rewards: { ada: { lovelace: 0 } }, deposit: { ada: { lovelace: 2000000 } } },
      ]);
      const shutdown = session(rewardAccountSummaries);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);

      const pages = await backend.rewardAccountsAt(point, async (ask) => [await ask([KEY, SCRIPT, UNDELEGATED]), await ask([])]);

      expect(vi.mocked(createLedgerStateQueryClient).mock.calls[0][1]).toEqual({ point: { slot: 100, id: 'a'.repeat(64) } });
      // an empty page costs no request
      expect(rewardAccountSummaries).toHaveBeenCalledTimes(1);
      expect(rewardAccountSummaries).toHaveBeenCalledWith({ keys: [KEY, UNDELEGATED], scripts: [SCRIPT] });
      expect(pages).toEqual([[
        { stakeAddress: KEY, withdrawableAmount: '51978764146', deposit: '2000000', poolId: 'pool1x', drepId: null },
        { stakeAddress: SCRIPT, withdrawableAmount: '0', deposit: '2000000', poolId: 'pool1y', drepId: 'drep_always_abstain' },
      ], []]);
      expect(shutdown).toHaveBeenCalledTimes(1);
    });

    it('leaves the balance of an account without a pool delegation open', async () => {
      session(vi.fn(async () => [
        { from: 'verificationKey', credential: KEY_HEX, delegateRepresentative: { type: 'noConfidence' }, rewards: { ada: { lovelace: 0 } }, deposit: { ada: { lovelace: 2000000 } } },
      ]));
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(await backend.rewardAccountsAt(point, (ask) => ask([KEY]))).toEqual([
        { stakeAddress: KEY, withdrawableAmount: null, deposit: '2000000', poolId: null, drepId: 'drep_always_no_confidence' },
      ]);
    });

    it('closes its connection when the call signal is aborted, so a stuck query ends', async () => {
      let rejectQuery: (err: Error) => void = () => undefined;
      // a closed socket rejects pending queries; the mock does that on terminate
      terminate.mockImplementation(() => rejectQuery(new Error('Connection closed')));
      session(vi.fn(() => new Promise((_resolve, reject) => { rejectQuery = reject; })));
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const controller = new AbortController();

      const pending = withCallSignal(controller.signal, () => backend.rewardAccountsAt(point, (ask) => ask([KEY])));
      await new Promise((r) => setTimeout(r, 5));
      controller.abort(new Error('timed out'));

      await expect(pending).rejects.toThrow();
      expect(terminate).toHaveBeenCalledTimes(1);
    });

    it('opens no connection for a call that was already given up', async () => {
      session(vi.fn());
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const controller = new AbortController();
      controller.abort(new Error('timed out'));
      await expect(withCallSignal(controller.signal, () => backend.rewardAccountsAt(point, (ask) => ask([KEY])))).rejects.toThrow();
      expect(createInteractionContext).not.toHaveBeenCalled();
    });

    it('sends only the list that has entries', async () => {
      const rewardAccountSummaries = vi.fn(async () => []);
      session(rewardAccountSummaries);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      await backend.rewardAccountsAt(point, async (ask) => { await ask([KEY]); await ask([SCRIPT]); });
      expect(rewardAccountSummaries.mock.calls).toEqual([[{ keys: [KEY] }], [{ scripts: [SCRIPT] }]]);
    });

    it('closes the connection and passes an error of the caller on unchanged', async () => {
      const shutdown = session(vi.fn(async () => []));
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const own = new Error('database write failed');
      await expect(backend.rewardAccountsAt(point, async () => { throw own; })).rejects.toBe(own);
      expect(shutdown).toHaveBeenCalledTimes(1);
    });

    it('reports a block the node cannot acquire as a backend error and closes the socket', async () => {
      vi.mocked(createInteractionContext).mockResolvedValue({ socket: { terminate } } as never);
      vi.mocked(createLedgerStateQueryClient).mockRejectedValue(new Error('point not on chain'));
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      const read = vi.fn();
      await expect(backend.rewardAccountsAt(point, read)).rejects.toMatchObject({ backendName: 'ogmios' });
      expect(read).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledTimes(1);
    });

    it('reads the pool of each return account once, at the block', async () => {
      const rewardAccountSummaries = vi.fn(async () => [
        { from: 'verificationKey', credential: KEY_HEX, stakePool: { id: 'pool1x' }, rewards: { ada: { lovelace: 0 } } },
      ]);
      session(rewardAccountSummaries);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(await backend.poolDelegationsAt(point, [KEY, KEY])).toEqual([{ stakeAddress: KEY, poolId: 'pool1x' }]);
      expect(vi.mocked(createLedgerStateQueryClient).mock.calls[0][1]).toEqual({ point: { slot: 100, id: 'a'.repeat(64) } });
      expect(rewardAccountSummaries).toHaveBeenCalledWith({ keys: [KEY] });
    });

    it('opens no connection for delegations without accounts', async () => {
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(await backend.poolDelegationsAt(point, [])).toEqual([]);
      expect(createInteractionContext).not.toHaveBeenCalled();
    });

    it('reads the open governance proposals at the block', async () => {
      const shutdown = vi.fn(async () => undefined);
      const governanceProposals = vi.fn(async () => [
        { deposit: { ada: { lovelace: 1000000000 } }, returnAccount: KEY, since: { epoch: 1499 } },
        { deposit: { ada: { lovelace: 5 } }, since: { epoch: 1499 } }, // no return account
      ]);
      vi.mocked(createInteractionContext).mockResolvedValue({ socket: { terminate } } as never);
      vi.mocked(createLedgerStateQueryClient).mockResolvedValue({ governanceProposals, shutdown } as never);
      const backend = new OgmiosBackend(NETWORK, TIMEOUT_MS, OGMIOS_URL);
      expect(await backend.governanceProposalsAt(point)).toEqual([{ deposit: '1000000000', returnAccount: KEY, sinceEpoch: 1499 }]);
      expect(vi.mocked(createLedgerStateQueryClient).mock.calls[0][1]).toEqual({ point: { slot: 100, id: 'a'.repeat(64) } });
      expect(shutdown).toHaveBeenCalledTimes(1);
    });
  });
});

describe('mapOgmiosEpochState', () => {
  const ada = (lovelace: number) => ({ ada: { lovelace } });
  const POOL_A = 'pool1aaaa';
  const POOL_B = 'pool1bbbb';
  const DREP_HASH = 'bed9febc46ee63fa370bbc65446c067d61adcc46d8094e372694666b';
  // max supply 45e15 - reserves 5e15 = 40e15, nOpt 500 -> saturation point 8e13
  const raw = {
    epoch: 1201,
    stakePools: {
      [POOL_A]: { vrfVerificationKeyHash: 'vrf', stake: ada(20_000_000_000_000), pledge: ada(10), cost: ada(340), margin: '1/20', rewardAccount: 'stake_test1a' },
      [POOL_B]: { stake: ada(60_000_000_000_000), pledge: ada(0), cost: ada(170), margin: '0/1' },
    },
    performances: { desiredNumberOfStakePools: 500 },
    dreps: [
      { type: 'registered' as const, id: DREP_HASH, from: 'verificationKey' as const, mandate: { epoch: 1200 }, stake: ada(40), deposit: ada(500), delegators: [{}, {}] },
      { type: 'abstain' as const, stake: ada(9) },
      { type: 'noConfidence' as const, stake: ada(3) },
    ],
    pots: { treasury: ada(1_700_000_000_000_000), reserves: ada(5_000_000_000_000_000) },
  };

  it('maps pools with live share and saturation against (max - reserves) / nOpt', () => {
    const state = mapOgmiosEpochState(raw);
    const a = state.pools.find(p => p.poolId === POOL_A)!;
    expect(a).toMatchObject({
      vrfKeyHash: 'vrf', liveStake: '20000000000000', liveSize: 0.25, liveSaturation: 0.25,
      pledge: '10', fixedCost: '340', margin: 0.05,
      liveDelegators: null, blocksEpoch: null, rewardAccount: 'stake_test1a',
    });
    // the ledger's live view has no active stake; the indexer derives it from the previous snapshot
    expect(a).toMatchObject({ activeStake: null, activeSize: null, blocksMinted: null });
    expect(state.pools.find(p => p.poolId === POOL_B)).toMatchObject({ liveSize: 0.75, liveSaturation: 0.75 });
  });

  it('keeps registered DReps with deposit, mandate and delegator count and sums the predefined ones', () => {
    const state = mapOgmiosEpochState(raw);
    expect(state.dreps).toEqual([{
      drepId: 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0', hex: DREP_HASH, amount: '40',
      hasScript: false, lastActiveEpoch: null, retired: false, expired: true,
      deposit: '500', expiresEpoch: 1200, delegatorCount: 2,
    }]);
    expect(state).toMatchObject({
      epoch: 1201, treasury: '1700000000000000', reserves: '5000000000000000',
      drepAbstainStake: '9', drepNoConfidenceStake: '3',
    });
  });

  it('reports zero saturation without performances (no nOpt)', () => {
    const state = mapOgmiosEpochState({ ...raw, performances: null });
    expect(state.pools[0]).toMatchObject({ liveSaturation: 0, liveSize: 0.25 });
  });

  it('carries the epoch nonce and the maximum transaction size, a neutral nonce as null', () => {
    expect(mapOgmiosEpochState({ ...raw, epochNonce: 'ab'.repeat(32), maxTxSize: 16384 })).toMatchObject({ epochNonce: 'ab'.repeat(32), maxTxSize: 16384 });
    expect(mapOgmiosEpochState({ ...raw, epochNonce: 'neutral' })).toMatchObject({ epochNonce: null, maxTxSize: null });
  });
});
