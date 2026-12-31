import nock from 'nock';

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

import { KoiosBackend, mapKoiosCertificates } from '../../srv/blockchain/backends/koios-backend';
import { CARDANO_DEFAULTS } from '../../srv/utils/const';
import { NotFoundError, ProviderUnavailableError, isOperationFailure } from '../../srv/utils/errors';

describe('KoiosBackend', () => {
  let backend: KoiosBackend;
  const TEST_ADDR = 'addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8';

  const NETWORK = 'mainnet' as const;
  const TIMEOUT_MS = 5000;
  const KOIOS_BASE_URL = 'https://api.koios.rest';

  beforeEach(() => {
    backend = new KoiosBackend(NETWORK, TIMEOUT_MS);
    nock.cleanAll();
  });

  afterEach(() => {
    nock.cleanAll();
  });

  describe('getNetworkInformation', () => {
    it('should return network info from /totals endpoint when data is available (mainnet)', async () => {
      // Mock data based on actual mainnet response
      const totalsResponse = [{
        epoch_no: 608,
        circulation: '36035240284477897',
        treasury: '1614459422162537',
        reward: '733225009829408',
        supply: '38388567212743111',
        reserves: '6611432787256889',
        fees: '39018273269',
        deposits_stake: '4399478000000',
        deposits_drep: '504000000000',
        deposits_proposal: '700000000000'
      }];

      nock(KOIOS_BASE_URL)
        .get('/api/v1/totals')
        .query({ order: 'epoch_no.desc', limit: 1 })
        .reply(200, totalsResponse);

      const result = await backend.getNetworkInformation();

      expect(result).toEqual({
        supply: {
          max: CARDANO_DEFAULTS.MAX_LOVELACE_SUPPLY,
          total: '38388567212743111',
          circulating: '36035240284477897',
          // /totals has no locked supply and no stake
          locked: null,
          treasury: '1614459422162537',
          reserves: '6611432787256889',
        },
        stake: {
          live: null,
          active: null,
        },
      });
    });

    it('should fallback to /genesis endpoint when /totals returns empty array (preview/preprod)', async () => {
      // Mock empty /totals response (preview/preprod behavior)
      nock(KOIOS_BASE_URL)
        .get('/api/v1/totals')
        .query({ order: 'epoch_no.desc', limit: 1 })
        .reply(200, []);

      // Mock /genesis response
      const genesisResponse = [{
        networkmagic: '1',
        networkid: 'preview',
        epochlength: 86400,
        slotlength: 1,
        maxlovelacesupply: '45000000000000000',
        systemstart: '2022-04-01T00:00:00Z',
        activeslotcoeff: '0.05',
        slotsperkesperiod: 129600,
        maxkesrevolutions: 62,
        securityparam: 2160,
        updatequorum: 5,
        alonzogenesis: '{}',
        conwaygenesis: '{}'
      }];

      nock(KOIOS_BASE_URL)
        .get('/api/v1/genesis')
        .reply(200, genesisResponse);

      const result = await backend.getNetworkInformation();

      // only the maximum supply is known; the rest is null, not a made-up figure
      expect(result).toEqual({
        supply: {
          max: '45000000000000000',
          total: null,
          circulating: null,
          locked: null,
          treasury: null,
          reserves: null,
        },
        stake: {
          live: null,
          active: null,
        },
      });
    });

    it('should use CARDANO_DEFAULTS max supply when genesis maxlovelacesupply is missing', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/totals')
        .query({ order: 'epoch_no.desc', limit: 1 })
        .reply(200, []);

      // Genesis without maxlovelacesupply
      nock(KOIOS_BASE_URL)
        .get('/api/v1/genesis')
        .reply(200, [{ networkmagic: '1' }]);

      const result = await backend.getNetworkInformation();

      expect(result.supply.max).toBe(CARDANO_DEFAULTS.MAX_LOVELACE_SUPPLY);
    });
  });

  describe('constructor', () => {
    it('should create backend with API key', () => {
      const backendWithKey = new KoiosBackend('preview', 10000, 'test-api-key');
      expect(backendWithKey.name).toBe('koios');
    });

    it('should create backend without API key', () => {
      const backendWithoutKey = new KoiosBackend('preprod', 10000);
      expect(backendWithoutKey.name).toBe('koios');
    });
  });

  describe('getProtocolParameters', () => {
    const mockProtocolParams = {
      txFeePerByte: 44,
      txFeeFixed: 155381,
      maxTxSize: 16384,
      maxBlockHeaderSize: 1100,
      maxBlockBodySize: 65536,
      stakeAddressDeposit: 2000000,
      stakePoolDeposit: 500000000,
      poolRetireMaxEpoch: 18,
      stakePoolTargetNum: 500,
      poolPledgeInfluence: 0.3,
      monetaryExpansion: 0.003,
      treasuryCut: 0.2,
      minPoolCost: 340000000,
      protocolVersion: { major: 8, minor: 0 },
      executionUnitPrices: { priceMemory: 0.0577, priceSteps: 0.0000721 },
      maxTxExecutionUnits: { memory: 14000000, steps: 10000000000 },
      maxBlockExecutionUnits: { memory: 62000000, steps: 20000000000 },
      maxValueSize: 5000,
      collateralPercentage: 150,
      maxCollateralInputs: 3,
      utxoCostPerByte: 4310,
      costModels: {
        'PlutusV3': Array(297).fill(1000)
      }
    };

    it('should return protocol parameters from /cli_protocol_params', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/cli_protocol_params')
        .reply(200, mockProtocolParams)
        .get('/api/v1/tip')
        .reply(200, [{ epoch_no: 316, abs_slot: 1 }]);

      const result = await backend.getProtocolParameters();

      expect(result).toHaveProperty('epoch', 316); // from the tip, the endpoint has none
      expect(result).toHaveProperty('minFeeA', 44);
      expect(result).toHaveProperty('minFeeB', 155381);
      expect(result).toHaveProperty('maxTxSize', 16384);
      expect(result).toHaveProperty('network', 'mainnet');
    });

    it('keeps the parameters with epoch 0 when the tip is unavailable', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/cli_protocol_params')
        .reply(200, mockProtocolParams)
        .get('/api/v1/tip')
        .reply(500, {});
      const result = await backend.getProtocolParameters().catch((e: Error) => e);
      expect(result).not.toBeInstanceOf(Error);
      expect(result).toHaveProperty('epoch', 0);
    });

    it('should throw on API error', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .reply(200, [{ epoch_no: 316 }])
        .get('/api/v1/cli_protocol_params')
        .reply(500, { error: 'Internal server error' });

      await expect(backend.getProtocolParameters()).rejects.toThrow();
    });
  });

  describe('submitTransaction', () => {
    it('returns the tx hash Koios answers', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/submittx').reply(202, '"' + 'ab'.repeat(32) + '"');
      await expect(backend.submitTransaction('84a4')).resolves.toBe('ab'.repeat(32));
    });

    it("passes the node's rejection on as a 400 instead of the bare HTTP status", async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/submittx').reply(400, {
        contents: { contents: { contents: { era: 'ShelleyBasedEraConway',
          error: ['ConwayUtxowFailure (ExtraneousScriptWitnessesUTXOW (NonEmptySet (fromList [ScriptHash "61e3"])))'] } } },
        tag: 'TxSubmitFail',
      });
      await expect(backend.submitTransaction('84a4')).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('ExtraneousScriptWitnessesUTXOW'),
      });
    });
  });

  describe('submitTransaction duplicates', () => {
    it('keeps an already-submitted transaction a 409', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/submittx').reply(400, { error: `Transaction ${'ab'.repeat(32)} already exists in mempool` });
      await expect(backend.submitTransaction('84a4')).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  describe('getAddressTransactions', () => {
    it('asks Koios for the newest rows first, so the limit cuts the oldest', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_txs')
        .query({ order: 'block_height.desc,tx_hash.asc', limit: '2' })
        .reply(200, [
          { tx_hash: 'c'.repeat(64), block_height: 300 },
          { tx_hash: 'b'.repeat(64), block_height: 200 },
        ]);

      const batchSpy = vi.spyOn(backend, 'getTransactionsBatch').mockResolvedValue(new Map([
        ['c'.repeat(64), { hash: 'c'.repeat(64) } as any],
        ['b'.repeat(64), { hash: 'b'.repeat(64) } as any],
      ]));

      const result = await backend.getAddressTransactions(TEST_ADDR, 2);

      // newest two (heights 300, 200)
      expect(batchSpy).toHaveBeenCalledWith(['c'.repeat(64), 'b'.repeat(64)]);
      expect(result.map(t => t.hash)).toEqual(['c'.repeat(64), 'b'.repeat(64)]);
    });
  });

  describe('getAddressTransactionHashes', () => {
    it('returns the newest hashes in the order Koios sorted them', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_txs')
        .query({ order: 'block_height.desc,tx_hash.asc', limit: '2' })
        .reply(200, [
          { tx_hash: 'c'.repeat(64), block_height: 300 },
          { tx_hash: 'b'.repeat(64), block_height: 200 },
        ]);

      const result = await backend.getAddressTransactionHashes(TEST_ADDR, 2);
      expect(result).toEqual(['c'.repeat(64), 'b'.repeat(64)]);
    });
  });

  describe('not found and fallback branches', () => {
    it('should throw when getBlock receives empty results after retry', async () => {
      // fetchWithRetryOnEmpty does 1 initial call + 3 retries = 4 attempts; fewer interceptors
      // would leak no-match errors from the retries' setTimeout callbacks into later tests.
      const blockInfoScope = nock(KOIOS_BASE_URL)
        .post('/api/v1/block_info')
        .times(4)
        .reply(200, []);

      await expect(backend.getBlock('a'.repeat(64))).rejects.toThrow();
      expect(blockInfoScope.isDone()).toBe(true);
    });

    it('should throw when /totals is empty and /genesis has no rows', async () => {
      const totalsScope = nock(KOIOS_BASE_URL)
        .get('/api/v1/totals')
        .query({ order: 'epoch_no.desc', limit: 1 })
        .reply(200, []);

      const genesisScope = nock(KOIOS_BASE_URL)
        .get('/api/v1/genesis')
        .reply(200, []);

      await expect(backend.getNetworkInformation()).rejects.toThrow();
      expect(totalsScope.isDone()).toBe(true);
      expect(genesisScope.isDone()).toBe(true);
    });

    it('should throw when latest block tip is empty after retry', async () => {
      // 1 initial + 3 retries, all intercepted
      const tipScope = nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .times(4)
        .reply(200, []);

      await expect(backend.getLatestBlock()).rejects.toThrow();
      expect(tipScope.isDone()).toBe(true);
    });

    it('should fallback to previous epoch when current epoch is unavailable', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .reply(200, [{ hash: 'tiphash', epoch_no: 100 }]);

      const epoch99 = {
        epoch: 99,
        start_time: 1700000000,
        end_time: 1700001000,
        first_block_time: 1700000001,
        last_block_time: 1700000999,
        block_count: 10,
        tx_count: 20,
        output: '1000',
        fees: '5',
        active_stake: '2000',
      };

      const epochSpy = vi.spyOn(backend, 'getEpoch')
        .mockRejectedValueOnce(new NotFoundError('Epoch', 'koios'))
        .mockResolvedValueOnce(epoch99 as any);

      const result = await backend.getLatestEpoch();

      expect(result.epoch).toBe(99);
      expect(epochSpy).toHaveBeenNthCalledWith(1, 100);
      expect(epochSpy).toHaveBeenNthCalledWith(2, 99);
    });

    it('does not answer with the previous epoch when the current one fails for another reason', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .reply(200, [{ hash: 'tiphash', epoch_no: 100 }]);
      const epochSpy = vi.spyOn(backend, 'getEpoch').mockRejectedValueOnce(new ProviderUnavailableError('koios down', 'koios'));

      await expect(backend.getLatestEpoch()).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(epochSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('failures of one endpoint', () => {
    it('marks a 503 Koios answered itself as a failure of the operation, an unreachable Koios not', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(503, '<html><body><h1>503 Service Unavailable</h1>No server is available to handle this request.</body></html>');
      const answered = await backend.getTransaction('a'.repeat(64)).catch(e => e);
      expect(answered).toBeInstanceOf(ProviderUnavailableError);
      expect(isOperationFailure(answered)).toBe(true);

      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .replyWithError(Object.assign(new Error('connect ECONNREFUSED 203.0.113.1:443'), { code: 'ECONNREFUSED' }));
      const unreachable = await backend.getTransaction('a'.repeat(64)).catch(e => e);
      expect(unreachable).toBeInstanceOf(ProviderUnavailableError);
      expect(isOperationFailure(unreachable)).toBe(false);
    });
  });

  describe('getAddress', () => {
    it('takes the script flag from /address_info and the type from the address', async () => {
      // an /address_info row as the Koios OpenAPI schema defines it
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_info', { _addresses: [TEST_ADDR] })
        .reply(200, [{ address: TEST_ADDR, balance: '0', stake_address: null, script_address: false, utxo_set: [] }]);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos', { _addresses: [TEST_ADDR], _extended: true }).query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, []);

      const result = await backend.getAddress(TEST_ADDR);

      expect(result.isScript).toBe(false);
      expect(result.type).toBe('base');
    });
  });

  describe('getAccount', () => {
    const STAKE = 'stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrh8z8j6p5y0x3m5qcz0gqtq';
    // an /account_info row as the Koios OpenAPI schema defines it: no active, no *_sum fields
    const row = (status: string) => ({
      stake_address: STAKE,
      status,
      delegated_drep: 'drep_always_abstain',
      delegated_pool: 'pool1knap9hldvhww0fjqew26sxkfjpj3c8tp8uuj7j3729lzqn9x70r',
      total_balance: '12000000',
      utxo: '10000000',
      rewards: '3000000',
      withdrawals: '1000000',
      rewards_available: '2000000',
      deposit: '2000000',
      reserves: '0',
      treasury: '0',
      'proposal-refund': '0',
    });
    const reply = (status: string) => {
      nock(KOIOS_BASE_URL).post('/api/v1/account_info', { _stake_addresses: [STAKE] }).reply(200, [row(status)]);
      nock(KOIOS_BASE_URL).post('/api/v1/account_addresses', { _stake_addresses: [STAKE], _empty: true }).reply(200, [{ stake_address: STAKE, addresses: [] }]);
    };

    it('maps a registered account from the Koios schema', async () => {
      reply('registered');

      expect(await backend.getAccount(STAKE)).toEqual({
        stakeaddress: STAKE,
        active: true,
        activeEpoch: null,
        controlledAmount: '12000000',
        rewardsSum: '3000000',
        withdrawalsSum: '1000000',
        reservesSum: '0',
        treasurySum: '0',
        withdrawableAmount: '2000000',
        poolId: 'pool1knap9hldvhww0fjqew26sxkfjpj3c8tp8uuj7j3729lzqn9x70r',
        drepId: 'drep_always_abstain',
        addresses: [],
      });
    });

    it('reports a not registered account as inactive', async () => {
      reply('not registered');

      expect((await backend.getAccount(STAKE)).active).toBe(false);
    });
  });

  describe('getDrep', () => {
    const DREP_ID = 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0';
    const DREP_HEX = 'bed9febc46ee63fa370bbc65446c067d61adcc46d8094e372694666b';

    // Newer Koios drep_info schema: drep_status/active/expires_epoch_no instead of
    // expired/retired/last_active_epoch.
    const newSchemaRow = {
      drep_id: DREP_ID,
      hex: DREP_HEX,
      has_script: false,
      drep_status: 'registered',
      deposit: '500000000',
      active: true,
      expires_epoch_no: 1369,
      amount: '9653730',
    };

    it('should map the new drep_info schema (registered + active)', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info', { _drep_ids: [DREP_ID] })
        .reply(200, [newSchemaRow]);

      const result = await backend.getDrep(DREP_ID);

      expect(result).toMatchObject({
        drepId: DREP_ID,
        hex: DREP_HEX,
        amount: '9653730',
        hasScript: false,
        lastActiveEpoch: null,
        expired: false,
        retired: false,
      });
    });

    it('maps deposit, expiry epoch and delegator count of the spec', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(200, [{ ...newSchemaRow, deposit: '500000000', expires_epoch_no: 612, live_delegator_count: 17 }]);

      const result = await backend.getDrep(DREP_ID);

      expect(result).toMatchObject({ deposit: '500000000', expiresEpoch: 612, delegatorCount: 17 });
    });

    it('should derive retired from drep_status deregistered', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(200, [{ ...newSchemaRow, drep_status: 'deregistered', active: false }]);

      const result = await backend.getDrep(DREP_ID);

      expect(result.retired).toBe(true);
      expect(result.expired).toBe(false);
    });

    it('should derive expired from active=false (not retired) in the new schema', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(200, [{ ...newSchemaRow, drep_status: 'registered', active: false }]);

      const result = await backend.getDrep(DREP_ID);

      expect(result.expired).toBe(true);
      expect(result.retired).toBe(false);
    });

    it('should prefer the old schema fields when present (mainnet/preprod lag)', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(200, [{
          drep_id: DREP_ID,
          hex: DREP_HEX,
          has_script: false,
          amount: '9653730',
          last_active_epoch: 500,
          expired: true,
          retired: false,
        }]);

      const result = await backend.getDrep(DREP_ID);

      expect(result.lastActiveEpoch).toBe(500);
      expect(result.expired).toBe(true);
      expect(result.retired).toBe(false);
    });

    it('should retry an instance-specific PostgREST 400 (42703) and succeed', async () => {
      // One Koios LB instance can serve a half-migrated SQL function while the others are healthy.
      const scope = nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(400, { code: '42703', details: null, hint: null, message: 'column dc.live_deleg_count does not exist' })
        .post('/api/v1/drep_info')
        .reply(200, [newSchemaRow]);

      const result = await backend.getDrep(DREP_ID);

      expect(result.drepId).toBe(DREP_ID);
      expect(scope.isDone()).toBe(true);
    });

    it('should surface ProviderUnavailableError (503) when PostgREST retries are exhausted', async () => {
      // 1 initial attempt + 2 interceptor retries = 3 requests.
      const scope = nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .times(3)
        .reply(400, { code: '42703', message: 'column dc.live_deleg_count does not exist' });

      const err = await backend.getDrep(DREP_ID).catch(e => e);
      expect(err).toBeInstanceOf(ProviderUnavailableError);
      expect(err.statusCode).toBe(503);
      expect(isOperationFailure(err)).toBe(true);
      expect(scope.isDone()).toBe(true);
    });

    it('should NOT retry PostgREST client-input errors (class 22)', async () => {
      const scope = nock(KOIOS_BASE_URL)
        .post('/api/v1/drep_info')
        .reply(400, { code: '22P02', message: 'invalid input syntax for type' });

      await expect(backend.getDrep(DREP_ID)).rejects.toThrow();
      expect(scope.isDone()).toBe(true);
      expect(nock.pendingMocks()).toHaveLength(0);
    });
  });

  describe('getPool', () => {
    const POOL_ID = 'pool1knap9hldvhww0fjqew26sxkfjpj3c8tp8uuj7j3729lzqn9x70r';

    // Koios reports live_saturation in percent. The
    // canonical PoolData is a fraction, and the columns behind it are
    // Decimal(9, 4) — a percent value would be off by a factor of 100.
    it('converts the percent saturation Koios reports into a fraction', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/pool_info', { _pool_bech32_ids: [POOL_ID] })
        .reply(200, [{
          pool_id_bech32: POOL_ID,
          vrf_key_hash: 'vrf',
          block_count: 11,
          live_stake: '1000000',
          live_delegators: 4,
          live_saturation: 75.42,
          active_stake: '900000',
          sigma: 0.0011,
          pledge: '5000000',
          margin: 0.02,
          fixed_cost: '340000000',
          reward_addr: 'stake1',
        }]);

      const result = await backend.getPool(POOL_ID);

      expect(result.liveSaturation).toBeCloseTo(0.7542, 10);
      expect(result.liveSaturation).toBeLessThan(10);
      // fractions the provider already reports as fractions stay untouched
      expect(result.activeSize).toBe(0.0011);
      expect(result.margin).toBe(0.02);
      // /pool_info has no live share
      expect(result.liveSize).toBeNull();
    });

    it('maps the registered metadata file and its fields', async () => {
      const meta_json = { name: 'Input Output Global (IOHK) - Private', ticker: 'IOGP', homepage: 'https://iohk.io', description: 'Our mission' };
      nock(KOIOS_BASE_URL)
        .post('/api/v1/pool_info', { _pool_bech32_ids: [POOL_ID] })
        .reply(200, [{
          pool_id_bech32: POOL_ID,
          meta_url: 'https://pools.iohk.io/IOGP.json',
          meta_hash: '37eb004c0dd8a221ac3598ca1c6d6257fb5207ae9857b7c163ae0f39259d6cc0',
          meta_json,
        }]);

      expect(await backend.getPool(POOL_ID)).toMatchObject({
        metadataUrl: 'https://pools.iohk.io/IOGP.json',
        metadataHash: '37eb004c0dd8a221ac3598ca1c6d6257fb5207ae9857b7c163ae0f39259d6cc0',
        ...meta_json,
      });
    });

    it('leaves the fields empty for a pool without a file, and for a file that breaks the limits', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/pool_info').reply(200, [{ pool_id_bech32: POOL_ID, meta_url: null, meta_hash: null, meta_json: null }]);
      expect(await backend.getPool(POOL_ID)).toMatchObject({ metadataUrl: null, metadataHash: null, name: null, ticker: null });

      nock(KOIOS_BASE_URL).post('/api/v1/pool_info').reply(200, [{
        pool_id_bech32: POOL_ID, meta_url: 'https://p.example/a.json', meta_hash: 'ab'.repeat(32),
        meta_json: { name: 'n'.repeat(51), ticker: 'OK', homepage: 'https://p.example', description: 'd' },
      }]);
      expect(await backend.getPool(POOL_ID)).toMatchObject({ metadataUrl: 'https://p.example/a.json', name: null, ticker: null, homepage: null, description: null });
    });

    it('reports blocksEpoch as null — Koios has no per-epoch figure, and a 0 would read as a real zero', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/pool_info', { _pool_bech32_ids: [POOL_ID] })
        .reply(200, [{ pool_id_bech32: POOL_ID, vrf_key_hash: 'vrf', block_count: 11, live_saturation: 1.5 }]);

      const result = await backend.getPool(POOL_ID);

      expect(result.blocksEpoch).toBeNull();
      expect(result.blocksMinted).toBe(11); // the lifetime figure Koios does supply
    });

    it('defaults a missing saturation to 0 instead of NaN', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/pool_info', { _pool_bech32_ids: [POOL_ID] })
        .reply(200, [{ pool_id_bech32: POOL_ID, vrf_key_hash: 'vrf', block_count: 0 }]);

      const result = await backend.getPool(POOL_ID);

      expect(result.liveSaturation).toBe(0);
    });
  });

  describe('getEpoch', () => {
    it('should return epoch data for a valid epoch number', async () => {
      const epochResponse = [{
        epoch_no: 100,
        start_time: 1700000000,
        end_time: 1700086400,
        first_block_time: 1700000010,
        last_block_time: 1700086390,
        blk_count: 21600,
        tx_count: 5000,
        out_sum: '50000000000000',
        fees: '25000000',
        active_stake: '15000000000000000',
      }];

      nock(KOIOS_BASE_URL)
        .get('/api/v1/epoch_info')
        .query({ _epoch_no: 100 })
        .reply(200, epochResponse);

      const result = await backend.getEpoch(100);

      expect(result).toEqual({
        epoch: 100,
        start_time: 1700000000,
        end_time: 1700086400,
        first_block_time: 1700000010,
        last_block_time: 1700086390,
        block_count: 21600,
        tx_count: 5000,
        output: '50000000000000',
        fees: '25000000',
        active_stake: '15000000000000000',
      });
    });

    it('should throw NotFoundError when epoch_info returns empty array after retries', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/epoch_info')
        .query({ _epoch_no: 99999 })
        .times(4) // 1 initial + 3 retries
        .reply(200, []);

      await expect(backend.getEpoch(99999)).rejects.toThrow('Epoch');
    });

    it('should throw on API error', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/epoch_info')
        .query({ _epoch_no: 100 })
        .reply(500, { error: 'Internal server error' });

      await expect(backend.getEpoch(100)).rejects.toThrow();
    });
  });

  describe('batch and datum helpers', () => {
    it('should return partial batch map when some transactions are missing', async () => {
      const txHash1 = 'a'.repeat(64);
      const txHash2 = 'b'.repeat(64);

      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(200, [
          {
            tx_hash: txHash1,
            block_hash: 'c'.repeat(64),
            block_height: 1,
            tx_timestamp: 1700000000,
            absolute_slot: 10,
            tx_index: 0,
            tx_fee: '170000',
            deposit: '0',
            tx_size: 300,
            inputs: [
              {
                payment_addr: { bech32: TEST_ADDR },
                tx_hash: 'd'.repeat(64),
                tx_index: 0,
                value: '5000000',
                datum_hash: null,
                inline_datum: null,
                reference_script: null,
                asset_list: [],
              },
            ],
            outputs: [
              {
                payment_addr: { bech32: TEST_ADDR },
                tx_index: 0,
                value: '4800000',
                datum_hash: null,
                inline_datum: null,
                reference_script: null,
                asset_list: [],
              },
            ],
            metadata: null,
          },
        ]);

      const result = await backend.getTransactionsBatch([txHash1, txHash2]);

      expect(result.size).toBe(1);
      expect(result.has(txHash1)).toBe(true);
      expect(result.has(txHash2)).toBe(false);
    });

    it('asks /tx_info for scripts and bytecode and stores the inline datum bytes of an output', async () => {
      const txHash = 'a'.repeat(64);
      const bodies: Record<string, unknown>[] = [];
      const row = {
        tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0,
        fee: '1', deposit: '0', tx_size: 1, inputs: [], metadata: null,
        outputs: [{
          payment_addr: { bech32: TEST_ADDR }, tx_hash: txHash, tx_index: 0, value: '2000000', asset_list: [],
          datum_hash: 'e'.repeat(64), inline_datum: { bytes: 'd87980', value: { constructor: 0, fields: [] } }, reference_script: null,
        }],
      };
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info', (b) => { bodies.push(b); return true; })
        .times(2)
        .reply(200, [row]);

      const batch = await backend.getTransactionsBatch([txHash]);
      const single = await backend.getTransaction(txHash);

      for (const body of bodies) expect(body).toMatchObject({ _scripts: true, _bytecode: true });
      expect(batch.get(txHash)!.outputs[0].inlineDatum).toBe('d87980');
      expect(single.outputs[0].inlineDatum).toBe('d87980');
    });

    it('does not ask /tx_info for certificates unless the crawl configured it', async () => {
      const txHash = 'a'.repeat(64);
      let body: Record<string, unknown> = {};
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info', (b) => { body = b; return true; })
        .reply(200, [{ tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1, inputs: [], outputs: [], metadata: null }]);

      await backend.getTransactionsBatch([txHash]);

      expect(body._certs).toBe(false);
      expect(body._withdrawals).toBe(false);
    });

    it('maps valid_contract, collateral inputs/output and reference inputs (phase-2 information)', async () => {
      const txHash = 'a'.repeat(64);
      const io = (i: number, value: string) => ({ payment_addr: { bech32: TEST_ADDR }, tx_hash: 'd'.repeat(64), tx_index: i, value, datum_hash: null, inline_datum: null, reference_script: null, asset_list: [] });
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(200, [{
          tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1,
          valid_contract: false,
          inputs: [io(0, '5000000')], collateral_inputs: [io(1, '7000000')], reference_inputs: [io(2, '1')],
          outputs: [{ ...io(0, '4000000'), tx_hash: undefined }],
          // live Koios: ONE object, asset_list as the JSON string "[]" (the spec says array)
          collateral_output: { ...io(1, '6000000'), tx_hash: undefined, asset_list: '[{"policy_id":"' + 'p'.repeat(56) + '","asset_name":"746f6b656e","quantity":"3"}]' },
          metadata: null,
        }]);

      const tx = (await backend.getTransactionsBatch([txHash])).get(txHash)!;

      expect(tx.spendsCollaterals).toBe(true);
      // the ledger view, as chain-sync reports it: no declared input, the collateral return as the only output
      expect(tx.inputs.map(i => [i.outputIndex, Boolean(i.isCollateral), Boolean(i.isReference)])).toEqual([[1, true, false], [2, false, true]]);
      expect(tx.outputs.map(o => [o.outputIndex, o.isCollateral, o.txHash])).toEqual([[1, true, txHash]]);
      expect(tx.outputs[0].amount).toEqual([{ unit: 'lovelace', quantity: '6000000' }, { unit: `${'p'.repeat(56)}746f6b656e`, quantity: '3' }]);
    });

    it('drops the collateral return of a valid transaction and the mint of a failed one', async () => {
      const txHash = 'a'.repeat(64);
      const io = (i: number) => ({ payment_addr: { bech32: TEST_ADDR }, tx_hash: 'd'.repeat(64), tx_index: i, value: '1', asset_list: [] });
      const row = (valid: boolean) => ({
        tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1,
        valid_contract: valid, inputs: [io(0)], collateral_inputs: [io(1)], outputs: [{ ...io(0), tx_hash: undefined }],
        collateral_output: { ...io(1), tx_hash: undefined }, assets_minted: [{ policy_id: 'p'.repeat(56), asset_name: '', quantity: '1' }], metadata: null,
      });
      nock(KOIOS_BASE_URL).post('/api/v1/tx_info').reply(200, [row(true)]);
      const valid = (await backend.getTransactionsBatch([txHash])).get(txHash)!;
      expect(valid.outputs.map(o => [o.outputIndex, o.isCollateral])).toEqual([[0, false]]);
      expect(valid.mint).toHaveLength(1);

      nock(KOIOS_BASE_URL).post('/api/v1/tx_info').reply(200, [row(false)]);
      const failed = (await backend.getTransactionsBatch([txHash])).get(txHash)!;
      expect(failed.mint).toBeUndefined();
    });

    it('orders the inputs like the ledger: per class, by transaction hash and output index', async () => {
      const txHash = 'a'.repeat(64);
      const io = (h: string, i: number) => ({ payment_addr: { bech32: TEST_ADDR }, tx_hash: h, tx_index: i, value: '1', asset_list: [] });
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(200, [{
          tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1,
          valid_contract: true,
          // as Koios delivered 01e5c59e…: #1 before #0
          inputs: [io('7d'.repeat(32), 1), io('7d'.repeat(32), 0), io('0a'.repeat(32), 5)],
          collateral_inputs: [io('ff'.repeat(32), 0), io('01'.repeat(32), 0)],
          reference_inputs: [io('bb'.repeat(32), 2), io('bb'.repeat(32), 1)],
          outputs: [], metadata: null,
        }]);

      const tx = (await backend.getTransactionsBatch([txHash])).get(txHash)!;

      expect(tx.inputs.map(i => [i.txHash.slice(0, 2), i.outputIndex, Boolean(i.isCollateral), Boolean(i.isReference)])).toEqual([
        ['0a', 5, false, false], ['7d', 0, false, false], ['7d', 1, false, false],
        ['01', 0, true, false], ['ff', 0, true, false],
        ['bb', 1, false, true], ['bb', 2, false, true],
      ]);
    });

    it('tolerates null collateral/reference fields and a collateral_output array (spec shape)', async () => {
      const txHash = 'a'.repeat(64);
      const io = (i: number, value: string) => ({ payment_addr: { bech32: TEST_ADDR }, tx_hash: 'd'.repeat(64), tx_index: i, value, asset_list: '[]' });
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(200, [{
          tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1, absolute_slot: 1, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1,
          valid_contract: true, inputs: [io(0, '1')], outputs: [io(0, '1')],
          collateral_inputs: null, collateral_output: [], reference_inputs: null, metadata: null,
        }]);

      const tx = (await backend.getTransactionsBatch([txHash])).get(txHash)!;

      expect(tx.spendsCollaterals).toBe(false);
      expect(tx.inputs).toHaveLength(1);
      expect(tx.outputs).toHaveLength(1);
      expect(tx.outputs[0].amount).toEqual([{ unit: 'lovelace', quantity: '1' }]);
    });

    it('asks /tx_info for certificates + withdrawals on the batch (crawler) path and maps them', async () => {
      backend.configureCrawl({ certificates: true });
      const txHash = 'a'.repeat(64);
      let body: Record<string, unknown> = {};
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info', (b) => { body = b; return true; })
        .reply(200, [{
          tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1700000000,
          absolute_slot: 10, tx_block_index: 0, fee: '170000', deposit: '2000000', tx_size: 300,
          inputs: [], outputs: [], metadata: null,
          withdrawals: [{ amount: '9845162', stake_addr: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj' }],
          certificates: [
            { index: 0, type: 'stake_registration', info: { stake_address: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj', deposit: '2000000' } },
            { index: 1, type: 'pool_delegation', info: { stake_address: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj', pool_id_bech32: 'pool1k53pf4wzn263c08e3wr3gttndfecm9f4uzekgctcx947vt7fh2p' } },
          ],
        }]);

      const result = await backend.getTransactionsBatch([txHash]);

      expect(body._certs).toBe(true);
      expect(body._withdrawals).toBe(true);
      const tx = result.get(txHash)!;
      expect(tx.withdrawals).toEqual([{ stakeAddress: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj', amount: '9845162' }]);
      expect(tx.certificates).toEqual([
        { certIndex: 0, kind: 'stake_registration', stakeAddress: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj', poolId: null, drepId: null, deposit: '2000000', epoch: null },
        { certIndex: 1, kind: 'pool_delegation', stakeAddress: 'stake1uxggf4shfvpghcangm67ky0q4zlc3xn7gezy0auhxczu3pslm9wrj', poolId: 'pool1k53pf4wzn263c08e3wr3gttndfecm9f4uzekgctcx947vt7fh2p', drepId: null, deposit: null, epoch: null },
      ]);
    });

    it('leaves certificates/withdrawals undefined (not []) when the response has no such fields (lazy path)', async () => {
      const txHash = 'a'.repeat(64);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/tx_info')
        .reply(200, [{
          tx_hash: txHash, block_hash: 'c'.repeat(64), block_height: 1, tx_timestamp: 1700000000,
          absolute_slot: 10, tx_block_index: 0, fee: '170000', deposit: '0', tx_size: 300,
          inputs: [], outputs: [], metadata: null, certificates: null, withdrawals: null,
        }]);

      const tx = (await backend.getTransactionsBatch([txHash])).get(txHash)!;
      expect(tx.certificates).toBeUndefined();
      expect(tx.withdrawals).toBeUndefined();
    });
  });

  describe('mapKoiosCertificates', () => {
    it("normalizes Koios' type names onto the shared vocabulary and reads every info alias", () => {
      expect(mapKoiosCertificates([
        { index: 0, type: 'delegation', info: { stake_address: 'stake1a', pool: 'pool1old' } },
        { index: 1, type: 'vote_delegation', info: { stake_address: 'stake1a', drep_id: 'drep_always_no_confidence' } },
        { index: 2, type: 'pool_retire', info: { pool_id_bech32: 'pool1x', 'retiring epoch': 330 } },
        { index: 3, type: 'pool_update', info: { pool_id_bech32: 'pool1x' } },
        { index: 4, type: 'drep_registration', info: { drep_id: 'drep1x', deposit: '500000000' } },
        { index: 5, type: 'drep_retire', info: { drep_id: 'drep1x' } },
        { index: 6, type: 'treasury_MIR', info: { stake_address: 'stake1a', amount: '5' } },
      ])).toEqual([
        { certIndex: 0, kind: 'pool_delegation', stakeAddress: 'stake1a', poolId: 'pool1old', drepId: null, deposit: null, epoch: null },
        { certIndex: 1, kind: 'vote_delegation', stakeAddress: 'stake1a', poolId: null, drepId: 'drep_always_no_confidence', deposit: null, epoch: null },
        { certIndex: 2, kind: 'pool_retirement', stakeAddress: null, poolId: 'pool1x', drepId: null, deposit: null, epoch: 330 },
        { certIndex: 3, kind: 'pool_registration', stakeAddress: null, poolId: 'pool1x', drepId: null, deposit: null, epoch: null },
        { certIndex: 4, kind: 'drep_registration', stakeAddress: null, poolId: null, drepId: 'drep1x', deposit: '500000000', epoch: null },
        { certIndex: 5, kind: 'drep_retirement', stakeAddress: null, poolId: null, drepId: 'drep1x', deposit: null, epoch: null },
        { certIndex: 6, kind: 'treasury_mir', stakeAddress: 'stake1a', poolId: null, drepId: null, deposit: null, epoch: null },
      ]);
    });

    it('falls back to the array position when Koios reports no index, and keeps unknown types raw', () => {
      expect(mapKoiosCertificates([
        { index: null, type: 'param_proposal', info: { min_fee_a: 44 } },
        { type: 'brand_new_cert_type', info: null },
      ])).toEqual([
        { certIndex: 0, kind: 'param_proposal', stakeAddress: null, poolId: null, drepId: null, deposit: null, epoch: null },
        { certIndex: 1, kind: 'brand_new_cert_type', stakeAddress: null, poolId: null, drepId: null, deposit: null, epoch: null },
      ]);
    });
  });

  describe('getAddressUtxos', () => {
    it('extracts hex CBOR from Koios _extended inline_datum wrapper', async () => {
      const txHash = 'a'.repeat(64);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: txHash,
            tx_index: 0,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: { bytes: '19a6aa', value: { int: 42 } },
            reference_script: null,
            asset_list: [],
          },
        ]);

      const result = await backend.getAddressUtxos(TEST_ADDR);
      expect(result).toHaveLength(1);
      expect(result[0].inlineDatum).toBe('19a6aa');
    });

    it('returns null inlineDatum for empty Koios wrapper', async () => {
      const txHash = 'a'.repeat(64);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: txHash,
            tx_index: 0,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: { bytes: null, value: null },
            reference_script: null,
            asset_list: [],
          },
        ]);

      const result = await backend.getAddressUtxos(TEST_ADDR);
      expect(result).toHaveLength(1);
      expect(result[0].inlineDatum).toBeNull();
    });

    it('returns null inlineDatum when field is null', async () => {
      const txHash = 'a'.repeat(64);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: txHash,
            tx_index: 0,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: null,
            reference_script: null,
            asset_list: [],
          },
        ]);

      const result = await backend.getAddressUtxos(TEST_ADDR);
      expect(result).toHaveLength(1);
      expect(result[0].inlineDatum).toBeNull();
    });

    it('extracts script CBOR bytes from the extended reference_script OBJECT', async () => {
      const scriptBytes = '5876010100' + 'ab'.repeat(40); // full CBOR-wrapped script hex (>56 chars)
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: 'a'.repeat(64),
            tx_index: 0,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: null,
            // _extended:true shape: reference_script is an object, not a string
            reference_script: {
              hash: 'd'.repeat(56),
              size: 42,
              type: 'plutusV3',
              bytes: scriptBytes,
              value: null,
            },
            asset_list: [],
          },
        ]);

      const result = await backend.getAddressUtxos(TEST_ADDR);
      expect(result).toHaveLength(1);
      // the hash goes into scriptRef, the bytes into scriptRefCbor
      expect(result[0].scriptRef).toBe('d'.repeat(56));
      expect(result[0].scriptRefCbor).toBe(scriptBytes);
    });

    it('falls back to the script hash when the extended object carries no bytes', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: 'a'.repeat(64),
            tx_index: 0,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: null,
            reference_script: { hash: 'd'.repeat(56), size: 42, type: 'plutusV3', bytes: null, value: null },
            asset_list: [],
          },
        ]);

      const result = await backend.getAddressUtxos(TEST_ADDR);
      expect(result[0].scriptRef).toBe('d'.repeat(56));
    });
  });

  describe('getCredentialUtxos', () => {
    const CRED_HASH = 'a'.repeat(56);
    const ADDR_WITH_STAKE = 'addr1z' + 'q'.repeat(98);
    const ADDR_NO_STAKE = 'addr1w' + 'q'.repeat(56);

    it('returns UTxOs across multiple bech32 forms with one POST', async () => {
      let capturedBody: any = null;
      nock(KOIOS_BASE_URL)
        .post('/api/v1/credential_utxos', (body) => {
          capturedBody = body;
          return true;
        })
        .query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: 'a'.repeat(64),
            tx_index: 0,
            address: ADDR_WITH_STAKE,
            block_hash: 'c'.repeat(64),
            value: '10000000',
            datum_hash: null,
            inline_datum: { bytes: 'd87980', value: { constructor: 0, fields: [] } },
            reference_script: null,
            asset_list: [],
          },
          {
            tx_hash: 'b'.repeat(64),
            tx_index: 1,
            address: ADDR_NO_STAKE,
            block_hash: 'c'.repeat(64),
            value: '5000000',
            datum_hash: null,
            inline_datum: null,
            reference_script: null,
            asset_list: [],
          },
        ]);

      const result = await backend.getCredentialUtxos(CRED_HASH);

      expect(capturedBody).toMatchObject({
        _payment_credentials: [CRED_HASH],
        _extended: true,
      });
      expect(result).toHaveLength(2);
      expect(result[0].address).toBe(ADDR_WITH_STAKE);
      expect(result[1].address).toBe(ADDR_NO_STAKE);
      expect(result[0].inlineDatum).toBe('d87980');
      expect(result[1].inlineDatum).toBeNull();
    });

    it('returns empty array when credential has no UTxOs', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/credential_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, []);

      const result = await backend.getCredentialUtxos(CRED_HASH);
      expect(result).toEqual([]);
    });

    it('throws on Koios 5xx error', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/credential_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(500, { error: 'Internal server error' });

      await expect(backend.getCredentialUtxos(CRED_HASH)).rejects.toThrow();
    });

    it('hydrates native assets per UTxO', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/credential_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, [
          {
            tx_hash: 'a'.repeat(64),
            tx_index: 0,
            address: ADDR_WITH_STAKE,
            block_hash: 'c'.repeat(64),
            value: '2000000',
            datum_hash: null,
            inline_datum: null,
            reference_script: null,
            asset_list: [
              { policy_id: 'a'.repeat(56), asset_name: '484f534b59', quantity: '100' },
            ],
          },
        ]);

      const result = await backend.getCredentialUtxos(CRED_HASH);
      expect(result[0].amount).toEqual([
        { unit: 'lovelace', quantity: '2000000' },
        { unit: 'a'.repeat(56) + '484f534b59', quantity: '100' },
      ]);
    });
  });

  describe('getAssetInfo', () => {
    const POLICY = 'a'.repeat(56);
    const ASSET_NAME_HEX = '484f534b59';
    const UNIT = POLICY + ASSET_NAME_HEX;

    it('combines mint_cnt + burn_cnt and extracts CIP-25 label 721', async () => {
      let captured: any = null;
      nock(KOIOS_BASE_URL)
        .post('/api/v1/asset_info', (body) => { captured = body; return true; })
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          asset_name_ascii: 'HOSKY',
          fingerprint: 'asset1xyz',
          minting_tx_hash: 'b'.repeat(64),
          total_supply: '1000000000',
          mint_cnt: 5,
          burn_cnt: 2,
          creation_time: 1700000000,
          minting_tx_metadata: {
            '721': { [POLICY]: { HOSKY: { name: 'Hosky' } } },
          },
          token_registry_metadata: {
            name: 'Hosky Token',
            ticker: 'HOSKY',
            decimals: 0,
            description: 'Wow such token',
            url: 'https://hosky.io',
            logo: 'data:image/png;base64,...',
          },
        }]);

      const result = await backend.getAssetInfo(UNIT);

      expect(captured).toMatchObject({
        _asset_list: [[POLICY, ASSET_NAME_HEX]],
      });
      expect(result.unit).toBe(UNIT);
      expect(result.policyId).toBe(POLICY);
      expect(result.assetNameHex).toBe(ASSET_NAME_HEX);
      expect(result.assetName).toBe('HOSKY');
      expect(result.totalSupply).toBe('1000000000');
      expect(result.mintOrBurnCount).toBe(7);
      expect(result.initialMintTxHash).toBe('b'.repeat(64));
      expect(result.initialMintTime).toBe(1700000000);
      expect(result.onchainMetadata).toEqual({ [POLICY]: { HOSKY: { name: 'Hosky' } } });
      expect(result.registryName).toBe('Hosky Token');
      expect(result.registryTicker).toBe('HOSKY');
      expect(result.registryDecimals).toBe(0);
    });

    it('returns null for missing metadata fields', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/asset_info')
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          fingerprint: 'asset1xyz',
          total_supply: '1',
          mint_cnt: 1,
          burn_cnt: 0,
        }]);

      const result = await backend.getAssetInfo(UNIT);

      expect(result.onchainMetadata).toBeNull();
      expect(result.registryName).toBeNull();
      expect(result.initialMintTime).toBeNull();
      expect(result.mintOrBurnCount).toBe(1);
    });

    it('maps an empty registry string to null', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/asset_info')
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          fingerprint: 'asset1xyz',
          total_supply: '1',
          token_registry_metadata: { name: 'Hosky Token', ticker: '', description: { value: '' }, decimals: 0 },
        }]);

      const result = await backend.getAssetInfo(UNIT);

      expect(result.registryName).toBe('Hosky Token');
      expect(result.registryTicker).toBeNull();
      expect(result.registryDescription).toBeNull();
      expect(result.registryDecimals).toBe(0);
    });

    it('throws NotFoundError for empty result', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/asset_info')
        .reply(200, []);

      await expect(backend.getAssetInfo(UNIT)).rejects.toThrow(/not found/i);
    });

    it('throws NotFoundError for malformed unit', async () => {
      await expect(backend.getAssetInfo('not-hex-unit')).rejects.toThrow(/not found/i);
    });
  });

  describe('getAssetHistory', () => {
    const POLICY = 'a'.repeat(56);
    const ASSET_NAME_HEX = '484f534b59';
    const UNIT = POLICY + ASSET_NAME_HEX;

    it('derives action from sign and stores absolute quantity', async () => {
      let captured: any = null;
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_history')
        .query((q) => { captured = q; return true; })
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          minting_txs: [
            // minting_txs as the schema defines them: no block height
            { tx_hash: 'a'.repeat(64), block_time: 1700000200, quantity: '1000' },
            { tx_hash: 'b'.repeat(64), block_time: 1700000100, quantity: '-50' },
          ],
        }]);

      const result = await backend.getAssetHistory(UNIT);

      expect(captured).toEqual({ _asset_policy: POLICY, _asset_name: ASSET_NAME_HEX });
      expect(result).toEqual([
        { unit: UNIT, txHash: 'a'.repeat(64), action: 'mint', quantity: '1000', blockTime: 1700000200, blockHeight: null },
        { unit: UNIT, txHash: 'b'.repeat(64), action: 'burn', quantity: '50',   blockTime: 1700000100, blockHeight: null },
      ]);
    });

    it('sorts by block_time descending and applies limit', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_history')
        .query(true)
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          minting_txs: [
            // intentionally out of order
            { tx_hash: 'a'.repeat(64), block_time: 100, quantity: '1' },
            { tx_hash: 'b'.repeat(64), block_time: 300, quantity: '1' },
            { tx_hash: 'c'.repeat(64), block_time: 200, quantity: '1' },
          ],
        }]);

      const result = await backend.getAssetHistory(UNIT, 2);
      expect(result).toHaveLength(2);
      expect(result[0].txHash).toBe('b'.repeat(64));
      expect(result[1].txHash).toBe('c'.repeat(64));
    });

    it('fills the limit with distinct transactions when Koios lists one twice', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_history')
        .query(true)
        .reply(200, [{
          policy_id: POLICY,
          asset_name: ASSET_NAME_HEX,
          minting_txs: [
            { tx_hash: 'b'.repeat(64), block_time: 300, quantity: '1' },
            { tx_hash: 'b'.repeat(64), block_time: 300, quantity: '1' },
            { tx_hash: 'c'.repeat(64), block_time: 200, quantity: '1' },
          ],
        }]);

      const result = await backend.getAssetHistory(UNIT, 2);
      expect(result.map(r => r.txHash)).toEqual(['b'.repeat(64), 'c'.repeat(64)]);
    });

    it('returns empty array when asset has no minting_txs', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_history')
        .query(true)
        .reply(200, [{ policy_id: POLICY, asset_name: ASSET_NAME_HEX, minting_txs: [] }]);

      const result = await backend.getAssetHistory(UNIT);
      expect(result).toEqual([]);
    });

    it('returns empty array when response is empty', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_history')
        .query(true)
        .reply(200, []);

      const result = await backend.getAssetHistory(UNIT);
      expect(result).toEqual([]);
    });

    it('throws NotFoundError for malformed unit', async () => {
      await expect(backend.getAssetHistory('garbage')).rejects.toThrow(/not found/i);
    });
  });

  describe('getCurrentSlot', () => {
    it('returns abs_slot directly from /tip', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .reply(200, [{ hash: 'tiphash', epoch_no: 100, abs_slot: 80_000_123 }]);

      expect(await backend.getCurrentSlot()).toBe(80_000_123);
    });

    it('throws NotFoundError when /tip returns empty array', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .times(4)
        .reply(200, []);

      await expect(backend.getCurrentSlot()).rejects.toThrow(/not found/i);
    });

    it('throws ProviderUnavailableError when /tip row has no abs_slot', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/tip')
        .reply(200, [{ hash: 'tiphash', epoch_no: 100 }]);

      await expect(backend.getCurrentSlot()).rejects.toThrow(/abs_slot/);
    });
  });

  describe('isUtxoUnspent', () => {
    const TX = 'a'.repeat(64);

    it('returns true when /utxo_info reports is_spent=false', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/utxo_info', { _utxo_refs: [`${TX}#0`], _extended: false })
        .reply(200, [{ tx_hash: TX, tx_index: 0, is_spent: false }]);

      expect(await backend.isUtxoUnspent(TX, 0)).toBe(true);
    });

    it('returns false when /utxo_info reports is_spent=true', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/utxo_info', { _utxo_refs: [`${TX}#0`], _extended: false })
        .reply(200, [{ tx_hash: TX, tx_index: 0, is_spent: true }]);

      expect(await backend.isUtxoUnspent(TX, 0)).toBe(false);
    });

    it('returns false when /utxo_info returns an empty array (nonexistent)', async () => {
      nock(KOIOS_BASE_URL)
        .post('/api/v1/utxo_info', { _utxo_refs: [`${TX}#0`], _extended: false })
        .reply(200, []);

      expect(await backend.isUtxoUnspent(TX, 0)).toBe(false);
    });

    it('lowercases the txHash before building the utxo ref', async () => {
      const MIXED = 'A'.repeat(64);
      nock(KOIOS_BASE_URL)
        .post('/api/v1/utxo_info', { _utxo_refs: [`${'a'.repeat(64)}#3`], _extended: false })
        .reply(200, [{ is_spent: false }]);

      expect(await backend.isUtxoUnspent(MIXED, 3)).toBe(true);
    });

    it('returns false for negative outputIndex without hitting the network', async () => {
      // No nock interceptor set up — if the implementation calls out, nock throws.
      expect(await backend.isUtxoUnspent(TX, -1)).toBe(false);
    });

    it('returns false for non-integer outputIndex without hitting the network', async () => {
      expect(await backend.isUtxoUnspent(TX, 1.5)).toBe(false);
    });
  });
  // Crawler analytics coverage: mint field + pool/DRep enumeration
  describe('getBlockTransactions — assets_minted', () => {
    const BLOCK = 'b'.repeat(64);
    const TX = 'c'.repeat(64);
    const POLICY = 'a1'.repeat(28);

    const txInfoRow = (over: Record<string, unknown> = {}) => ({
      tx_hash: TX,
      block_hash: BLOCK,
      block_height: 100,
      tx_timestamp: 1700000000,
      absolute_slot: 5000,
      tx_block_index: 0,
      fee: '170000',
      deposit: '0',
      tx_size: 300,
      inputs: [],
      outputs: [],
      ...over,
    });

    function mockBlockTxs(row: Record<string, unknown>) {
      nock(KOIOS_BASE_URL).post('/api/v1/block_txs').reply(200, [{ tx_hashes: [TX] }]);
      nock(KOIOS_BASE_URL).post('/api/v1/tx_info').reply(200, [row]);
    }

    it('maps assets_minted into the signed mint field', async () => {
      mockBlockTxs(txInfoRow({
        assets_minted: [
          { policy_id: POLICY, asset_name: '746f6b656e', quantity: '1000' },
          { policy_id: POLICY, asset_name: null, quantity: '-25' },
        ],
      }));

      const [tx] = await backend.getBlockTransactions(BLOCK);

      expect(tx.mint).toEqual([
        { unit: `${POLICY}746f6b656e`, quantity: '1000' },
        { unit: POLICY, quantity: '-25' },
      ]);
    });

    it('leaves mint undefined when Koios does not report the field', async () => {
      mockBlockTxs(txInfoRow());

      const [tx] = await backend.getBlockTransactions(BLOCK);

      // undefined, not [] — the indexer must fall back to the input/output delta
      // rather than read "no mint" into a gap in the response
      expect(tx.mint).toBeUndefined();
    });

    it('reports an empty mint list as an empty array', async () => {
      mockBlockTxs(txInfoRow({ assets_minted: [] }));

      const [tx] = await backend.getBlockTransactions(BLOCK);

      expect(tx.mint).toEqual([]);
    });
  });

  describe('EnumeratingBackend — pool and DRep sets', () => {
    it('pages /pool_list until a short page and collects the bech32 ids', async () => {
      const full = Array.from({ length: 1000 }, (_, i) => ({ pool_id_bech32: `pool1${i}` }));
      nock(KOIOS_BASE_URL)
        .get('/api/v1/pool_list')
        .query({ select: 'pool_id_bech32', order: 'pool_id_bech32.asc', limit: '1000', offset: '0' })
        .reply(200, full);
      nock(KOIOS_BASE_URL)
        .get('/api/v1/pool_list')
        .query({ select: 'pool_id_bech32', order: 'pool_id_bech32.asc', limit: '1000', offset: '1000' })
        .reply(200, [{ pool_id_bech32: 'pool1last' }]);

      const ids = await backend.getPoolIds();

      expect(ids).toHaveLength(1001);
      expect(ids.at(-1)).toBe('pool1last');
    });

    it('resolves pools in batches of 50 and maps them like getPool', async () => {
      const ids = Array.from({ length: 60 }, (_, i) => `pool1${i}`);
      const rows = (batch: string[]) => batch.map(id => ({
        pool_id_bech32: id, vrf_key_hash: 'vrf', block_count: 3, live_stake: '10',
        live_size: 0.1, live_delegators: 2, live_saturation: 40, active_stake: '9',
        active_size: 0.09, pledge: '5', margin: 0.02, fixed_cost: '340000000',
        reward_addr: 'stake1',
      }));
      const batchRows = async (request: Request) =>
        rows((await request.json() as { _pool_bech32_ids: string[] })._pool_bech32_ids);
      nock(KOIOS_BASE_URL).post('/api/v1/pool_info').reply(200, batchRows);
      nock(KOIOS_BASE_URL).post('/api/v1/pool_info').reply(200, batchRows);

      const pools = await backend.getPools(ids);

      expect(pools).toHaveLength(60); // 50 + 10, two requests
      expect(pools[0]).toMatchObject({ poolId: 'pool10', blocksMinted: 3, liveStake: '10', blocksEpoch: null });
      // Koios percent -> canonical fraction
      expect(pools[0].liveSaturation).toBeCloseTo(0.4, 10);
    });

    it('pages /drep_list and resolves DReps through the shared drep mapper', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/drep_list')
        .query({ select: 'drep_id', order: 'drep_id.asc', limit: '1000', offset: '0' })
        .reply(200, [{ drep_id: 'drep1a' }, { drep_id: 'drep1b' }]);
      nock(KOIOS_BASE_URL).post('/api/v1/drep_info').reply(200, [
        { drep_id: 'drep1a', hex: 'aa', amount: '100', has_script: false, drep_status: 'registered', active: true },
        { drep_id: 'drep1b', hex: 'bb', amount: '200', has_script: true, drep_status: 'deregistered', active: false, deposit: null, expires_epoch_no: null, live_delegator_count: 0 },
      ]);

      const ids = await backend.getDrepIds();
      const dreps = await backend.getDreps(ids);

      expect(ids).toEqual(['drep1a', 'drep1b']);
      expect(dreps).toEqual([
        { drepId: 'drep1a', hex: 'aa', amount: '100', hasScript: false, lastActiveEpoch: null, expired: false, retired: false, deposit: null, expiresEpoch: null, delegatorCount: null },
        { drepId: 'drep1b', hex: 'bb', amount: '200', hasScript: true, lastActiveEpoch: null, expired: false, retired: true, deposit: null, expiresEpoch: null, delegatorCount: 0 },
      ]);
    });

    it('returns an empty set rather than throwing when a list endpoint is empty', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/pool_list')
        .query({ select: 'pool_id_bech32', order: 'pool_id_bech32.asc', limit: '1000', offset: '0' })
        .reply(200, []);

      expect(await backend.getPoolIds()).toEqual([]);
    });
  });

  describe('TokenRegistryBackend', () => {
    it('pages /asset_token_registry and returns units as policy id plus asset name', async () => {
      const full = Array.from({ length: 1000 }, (_, i) => ({ policy_id: 'a'.repeat(56), asset_name: i.toString(16).padStart(4, '0') }));
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_token_registry')
        .query({ select: 'policy_id,asset_name', order: 'policy_id.asc,asset_name.asc', limit: '1000', offset: '0' })
        .reply(200, full);
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_token_registry')
        .query({ select: 'policy_id,asset_name', order: 'policy_id.asc,asset_name.asc', limit: '1000', offset: '1000' })
        .reply(200, [
          { policy_id: 'B'.repeat(56), asset_name: null },
          { policy_id: 'not-a-policy', asset_name: '00' },
          { policy_id: 'c'.repeat(56), asset_name: 'zz' },
        ]);

      const units = await backend.getTokenRegistryUnits();

      expect(units).toHaveLength(1001);
      expect(units[0]).toBe('a'.repeat(56) + '0000');
      expect(units.at(-1)).toBe('b'.repeat(56));
    });

    it('returns an empty list when the registry endpoint is empty', async () => {
      nock(KOIOS_BASE_URL)
        .get('/api/v1/asset_token_registry')
        .query({ select: 'policy_id,asset_name', order: 'policy_id.asc,asset_name.asc', limit: '1000', offset: '0' })
        .reply(200, []);

      expect(await backend.getTokenRegistryUnits()).toEqual([]);
    });
  });

  describe('paging, retries and empty answers', () => {
    const utxoRow = (i: number) => ({ tx_hash: i.toString(16).padStart(64, '0'), tx_index: 0, value: '1000000', asset_list: [] });

    it('pages /address_utxos past the 1000-row cap of a Koios answer', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '0' })
        .reply(200, Array.from({ length: 1000 }, (_, i) => utxoRow(i)));
      nock(KOIOS_BASE_URL).post('/api/v1/address_utxos').query({ order: 'tx_hash.asc,tx_index.asc', limit: '1000', offset: '1000' })
        .reply(200, [utxoRow(1000)]);

      const utxos = await backend.getAddressUtxos(TEST_ADDR);

      expect(utxos).toHaveLength(1001);
      expect(nock.isDone()).toBe(true);
    });

    it('lists the addresses of an account without reading each address', async () => {
      const STAKE = 'stake1u8a9qstrmj4rvc3k5z8fems7f0j2vzrh8z8j6p5y0x3m5qcz0gqtq';
      nock(KOIOS_BASE_URL).post('/api/v1/account_info').reply(200, [{ stake_address: STAKE, status: 'registered', total_balance: '1', rewards: '0', withdrawals: '0', rewards_available: '0', reserves: '0', treasury: '0' }]);
      nock(KOIOS_BASE_URL).post('/api/v1/account_addresses', { _stake_addresses: [STAKE], _empty: true })
        .reply(200, [{ stake_address: STAKE, addresses: ['addr1a', 'addr1b'] }]);

      const account = await backend.getAccount(STAKE);

      expect(account.addresses).toEqual(['addr1a', 'addr1b']);
      expect(nock.isDone()).toBe(true);
    });

    it('answers an empty block without a request', async () => {
      expect(await backend.getBlockTransactions('e'.repeat(64), 0)).toEqual([]);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it('refuses a transaction list shorter than the block holds, instead of storing the block without them', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/block_txs').times(4).reply(200, []);
      await expect(backend.getBlockTransactions('e'.repeat(64), 2)).rejects.toMatchObject({ statusCode: 503 });
      nock(KOIOS_BASE_URL).post('/api/v1/block_txs').reply(200, [{ tx_hashes: ['c'.repeat(64)] }]);
      await expect(backend.getBlockTransactions('e'.repeat(64), 2)).rejects.toThrow('1/2 transaction(s)');
    });

    it('asks again when an empty list comes back for a block whose count is unknown', async () => {
      nock(KOIOS_BASE_URL).post('/api/v1/block_txs').reply(200, []);
      nock(KOIOS_BASE_URL).post('/api/v1/block_txs').reply(200, [{ tx_hashes: ['c'.repeat(64)] }]);
      nock(KOIOS_BASE_URL).post('/api/v1/tx_info').reply(200, [{ tx_hash: 'c'.repeat(64), block_hash: 'e'.repeat(64), block_height: 1, tx_timestamp: 1700000000, absolute_slot: 5, tx_block_index: 0, fee: '1', deposit: '0', tx_size: 1, inputs: [], outputs: [] }]);
      expect((await backend.getBlockTransactions('e'.repeat(64))).map(t => t.hash)).toEqual(['c'.repeat(64)]);
    }, 15_000);

    it('retries a version-skew 42804 in one layer only', async () => {
      const skew = { code: '42804', message: 'structure of query does not match function result type' };
      let requests = 0;
      nock(KOIOS_BASE_URL).get('/api/v1/epoch_info').query(true).times(20).reply(400, () => { requests++; return skew; });

      await expect(backend.getEpoch(5)).rejects.toBeDefined();

      // one request plus eight retries, not nested retries
      expect(requests).toBe(9);
      nock.cleanAll();
    }, 20000);
  });
});
