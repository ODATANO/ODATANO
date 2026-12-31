import { CardanoClient, CardanoClientConfig, Network } from '../../srv/blockchain/cardano-client';
import { isEvaluatingBackend } from '../../srv/blockchain/backends/cardano-backend';
import { ConfigError, AllBackendsInitFailedError, AllBackendsFailedError, ProviderUnavailableError, NotFoundError } from '../../srv/utils/errors';
import nock from 'nock';

const NETWORK: Network = 'preview';
const TIMEOUT_MS = 5000;
const KOIOS_BASE_URL = 'https://preview.koios.rest/api/v1';
const ODATANO_BASE_URL = 'https://api.preview.odatano.dev/odata/v4/cardano-backend';

/**
 * Create a CardanoClientConfig for testing
 */
function createTestConfig(overrides: Partial<CardanoClientConfig> = {}): CardanoClientConfig {
  return {
    network: NETWORK,
    backends: ['koios'],
    koiosApiKey: 'test-koios-key',
    ogmiosUrl: 'ws://localhost:1337',
      primaryTimeoutMs: TIMEOUT_MS,
    fallbackTimeoutMs: TIMEOUT_MS * 2,
    indexTtlMs: 3600000,
    ...overrides,
  };
}

/**
 * Setup nock mocks for Koios tip endpoint (used for initialization)
 */
function setupKoiosTipMock() {
  nock(KOIOS_BASE_URL)
    .get('/tip')
    .reply(200, [{
      hash: 'test-block-hash',
      epoch_no: 100,
      abs_slot: 50000000,
      epoch_slot: 100000,
      block_no: 1000000,
      block_time: 1704067200,
    }]);
}

/** OdatanoBackend.init() asks the remote service for the current slot. */
function setupOdatanoInitMock() {
  nock(ODATANO_BASE_URL)
    .post('/GetCurrentSlot')
    .reply(200, { value: 50000000 });
}

/**
 * Setup nock mocks for network information
 */
function setupNetworkInfoMocks() {
  // Koios network info (GET with query params)
  nock(KOIOS_BASE_URL)
    .get('/totals')
    .query({ order: 'epoch_no.desc', limit: '1' })
    .reply(200, [{
      epoch_no: 100,
      circulation: '35000000000000000',
      treasury: '1000000000000000',
      reward: '500000000000000',
      supply: '35000000000000000',
      reserves: '10000000000000000',
    }]);
}

describe('CardanoClient Configuration', () => {

  beforeEach(() => {
    nock.cleanAll();
  });

  afterEach(() => {
    nock.cleanAll();
  });

  // ============================================================================
  // Constructor Validation
  // ============================================================================
  describe('Constructor', () => {
    it('should throw ConfigError when no backends provided', () => {
      const config = createTestConfig({ backends: [] });
      expect(() => new CardanoClient(config)).toThrow(ConfigError);
      expect(() => new CardanoClient(config)).toThrow('No valid backends configured');
    });

    it('should accept koios backend', () => {
      const config = createTestConfig({ backends: ['koios'] });
      expect(() => new CardanoClient(config)).not.toThrow();
    });

    it('wires indexTtlMs into the cache TTL the indexer reads', () => {
      const client = new CardanoClient(createTestConfig({ backends: ['koios'], indexTtlMs: 3_600_000 }));
      expect(client.max_age_ms).toBe(3_600_000);
    });

    it('keeps the default of one hour when indexTtlMs is zero/invalid', () => {
      const client = new CardanoClient(createTestConfig({ backends: ['koios'], indexTtlMs: 0 }));
      expect(client.max_age_ms).toBe(3_600_000);
    });

    it('should accept odatano backend', () => {
      const config = createTestConfig({ backends: ['odatano'] });
      expect(() => new CardanoClient(config)).not.toThrow();
    });

    it('should accept ogmios backend', () => {
      const config = createTestConfig({ backends: ['ogmios'] });
      expect(() => new CardanoClient(config)).not.toThrow();
    });

    it('should accept multiple backends', () => {
      const config = createTestConfig({ backends: ['koios', 'odatano'] });
      expect(() => new CardanoClient(config)).not.toThrow();
    });

    it('should accept all backends', () => {
      const config = createTestConfig({ backends: ['ogmios', 'koios', 'odatano'] });
      expect(() => new CardanoClient(config)).not.toThrow();
    });

    it('should set network from config', () => {
      const config = createTestConfig({ network: 'mainnet', backends: ['koios'] });
      const client = new CardanoClient(config);
      expect(client.network).toBe('mainnet');
    });
  });

  // ============================================================================
  // Backend Initialization
  // ============================================================================
  describe('Backend Initialization', () => {
    it('should initialize koios backend on first operation', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // This will trigger initialization
      await expect(client.getNetworkInformation()).resolves.toBeDefined();
      expect(nock.isDone()).toBe(true);
    });

    it('should throw AllBackendsInitFailedError when backend init fails', async () => {
      // Mock failing tip endpoint
      nock(KOIOS_BASE_URL)
        .get('/tip')
        .reply(500, { error: 'Server error' });

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsInitFailedError);
    });

    it('should continue with working backends when some fail to init', async () => {
      // Koios succeeds
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      // the remote ODATANO fails to init
      nock(ODATANO_BASE_URL)
        .post('/GetCurrentSlot')
        .reply(500, { error: { message: 'Server error' } });

      const config = createTestConfig({ backends: ['koios', 'odatano'] });
      const client = new CardanoClient(config);

      // Should still work via koios fallback
      await expect(client.getNetworkInformation()).resolves.toBeDefined();
    });

    it('should only initialize once', async () => {
      // Setup tip mock to be called only once
      const tipScope = nock(KOIOS_BASE_URL)
        .get('/tip')
        .reply(200, [{
          hash: 'test-block-hash',
          epoch_no: 100,
          abs_slot: 50000000,
          epoch_slot: 100000,
          block_no: 1000000,
          block_time: 1704067200,
        }]);

      // Setup network info mock to be called twice
      nock(KOIOS_BASE_URL)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .times(2)
        .reply(200, [{
          epoch_no: 100,
          circulation: '35000000000000000',
          treasury: '1000000000000000',
          reward: '500000000000000',
          supply: '35000000000000000',
          reserves: '10000000000000000',
        }]);

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Call multiple times
      await client.getNetworkInformation();
      await client.getNetworkInformation();

      // Tip should have been called only once (initialization)
      expect(tipScope.isDone()).toBe(true);
    });
  });

  // ============================================================================
  // Fallback Mechanism
  // ============================================================================
  describe('Fallback Mechanism', () => {
    it('should fall back to odatano when koios fails', async () => {
      // Koios init succeeds but the query fails
      setupKoiosTipMock();
      nock(KOIOS_BASE_URL)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(500, { error: 'Internal error' });

      // the remote ODATANO answers
      setupOdatanoInitMock();
      nock(ODATANO_BASE_URL)
        .post('/GetNetworkInformation')
        .reply(200, { value: JSON.stringify({ supply: { max: '45000000000000000' }, stake: { live: '1' } }) });

      const config = createTestConfig({ backends: ['koios', 'odatano'] });
      const client = new CardanoClient(config);

      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();
      expect(result.supply).toBeDefined();
    });

    it('should throw AllBackendsFailedError when all backends fail', async () => {
      // Koios init succeeds
      setupKoiosTipMock();

      // /totals network-info query fails (GET, matches koios-backend call)
      nock(KOIOS_BASE_URL)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(500, { error: 'Server error' });

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
    });
  });

  // ============================================================================
  // getTransaction Tests
  // ============================================================================
  describe('getTransaction', () => {
    it('should fetch transaction from backend', async () => {
      setupKoiosTipMock();

      const mockTxResponse = [{
        tx_hash: 'abc123',
        block_hash: 'block456',
        block_height: 1000,
        tx_timestamp: 1704067200,
        tx_block_index: 0,
        tx_size: 300,
        total_output: '5000000',
        fee: '170000',
        deposit: '0',
        invalid_before: null,
        invalid_after: null,
        collateral_inputs: [],
        collateral_output: null,
        reference_inputs: [],
        inputs: [],
        outputs: [],
        withdrawals: [],
        assets_minted: [],
        metadata: [],
        certificates: [],
        native_scripts: [],
        plutus_contracts: [],
      }];

      nock(KOIOS_BASE_URL)
        .post('/tx_info')
        .reply(200, mockTxResponse);

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const result = await client.getTransaction('abc123');
      expect(result.hash).toBe('abc123');
      expect(result.blockHash).toBe('block456');
    });
  });

  // ============================================================================
  // evaluateTransaction Tests
  // ============================================================================
  describe('evaluateTransaction', () => {
    it('should throw error when no ogmios backend is configured', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization first
      await client.getNetworkInformation();

      await expect(client.evaluateTransaction('test-cbor'))
        .rejects.toThrow('Transaction evaluation requires an evaluating backend');
    });
  });

  // ============================================================================
  // hasOgmiosBackend Tests
  // ============================================================================
  describe('hasOgmiosBackend', () => {
    it('should return false when ogmios is not configured', () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);
      expect(client.hasOgmiosBackend()).toBe(false);
    });

    it('should return true when ogmios is configured', () => {
      const config = createTestConfig({ backends: ['ogmios', 'koios'] });
      const client = new CardanoClient(config);
      expect(client.hasOgmiosBackend()).toBe(true);
    });
  });

  describe('supports', () => {
    it('is true when a configured backend serves the method', () => {
      const client = new CardanoClient(createTestConfig({ backends: ['ogmios', 'koios'] }));
      expect(client.supports('getTransaction')).toBe(true);
    });

    it('is false when no configured backend serves it', () => {
      const client = new CardanoClient(createTestConfig({ backends: ['ogmios'] }));
      expect(client.supports('getTransaction')).toBe(false);
      expect(client.supports('submitTransaction')).toBe(true);
    });
  });

  // ============================================================================
  // shutdown Tests
  // ============================================================================
  describe('shutdown', () => {
    it('should reset initialization state', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization
      await client.getNetworkInformation();

      // Shutdown
      await client.shutdown();

      // Setup mocks again for re-initialization
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      // Should re-initialize on next call
      await expect(client.getNetworkInformation()).resolves.toBeDefined();
    });

    it('should reset initialized flag (resetCardanoClient behavior)', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization
      await client.getNetworkInformation();

      // Verify initialized before shutdown
      expect((client as any).initialized).toBe(true);

      // Shutdown
      await client.shutdown();

      // Verify state is reset
      expect((client as any).initialized).toBe(false);
      expect((client as any).initPromise).toBeNull();
    });

    it('should allow re-initialization after shutdown', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization
      await client.getNetworkInformation();
      expect((client as any).initialized).toBe(true);

      // Shutdown
      await client.shutdown();
      expect((client as any).initialized).toBe(false);

      // Setup mocks for re-initialization
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      // Re-initialize
      await client.getNetworkInformation();
      expect((client as any).initialized).toBe(true);
    });

    it('should not throw when shutdown errors occur (logs instead)', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization
      await client.getNetworkInformation();

      // Shutdown should not throw even if internal cleanup fails
      await expect(client.shutdown()).resolves.not.toThrow();
    });
  });

  // ============================================================================
  // getProtocolParameters Tests
  // ============================================================================
  describe('getProtocolParameters', () => {
    // Note: Happy path for getProtocolParameters is tested in koios-backend.test.ts

    it('should fallback to historical backend on primary failure', async () => {
      // First backend (koios) init succeeds
      setupKoiosTipMock();

      // But protocol params query fails
      nock(KOIOS_BASE_URL)
        .get('/cli_protocol_params')
        .reply(500, { error: 'Server error' });

      // Fallback to second koios call (in this test, same backend retried)
      nock(KOIOS_BASE_URL)
        .get('/cli_protocol_params')
        .reply(500, { error: 'Server error' });

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Should throw AllBackendsFailedError when all backends fail
      await expect(client.getProtocolParameters()).rejects.toThrow(AllBackendsFailedError);
    });

    it('keeps the node values when the fallback answers for the same epoch, takes the fallback on a new epoch', async () => {
      const client = new CardanoClient(createTestConfig({ backends: ['koios'] }));
      const node = { name: 'ogmios', getProtocolParameters: vi.fn().mockResolvedValue({ epoch: 316, minFeeA: 44, source: 'node' }) };
      const koios = { name: 'koios', getProtocolParameters: vi.fn().mockResolvedValue({ epoch: 316, minFeeA: 44, source: 'koios' }) };
      Object.assign(client as any, { liveBackend: node, historicalBackends: [koios], initialized: true });

      expect(await client.getProtocolParameters()).toMatchObject({ source: 'node' });

      // cache expired, the node times out: same epoch -> the node's last values
      (client as any).protocolParamsCache = undefined;
      node.getProtocolParameters.mockRejectedValue(new Error('Backend timeout'));
      expect(await client.getProtocolParameters()).toMatchObject({ source: 'node', epoch: 316 });

      // a new epoch from the fallback wins over stale node values
      (client as any).protocolParamsCache = undefined;
      koios.getProtocolParameters.mockResolvedValue({ epoch: 317, minFeeA: 45, source: 'koios' });
      expect(await client.getProtocolParameters()).toMatchObject({ source: 'koios', epoch: 317 });
    });
  });

  // ============================================================================
  // initBackends - Live backend (Ogmios) failure with historical fallback
  // ============================================================================
  describe('initBackends - live backend failure', () => {
    it('should continue with historical backends when live backend (ogmios) fails to init', async () => {
      const config = createTestConfig({ backends: ['ogmios', 'koios'] });
      const client = new CardanoClient(config);

      // Ogmios init will fail (no real Ogmios running) - but we need to ensure
      // koios still works. Mock ogmios to fail and koios to succeed.
      const failingLiveBackend = {
        name: 'ogmios',
        init: vi.fn().mockRejectedValue(new Error('WebSocket connection refused')),
      };
      (client as any).liveBackend = failingLiveBackend;

      // Koios init succeeds; getCurrentSlot is live-preferred, so ogmios is tried first
      setupKoiosTipMock();
      setupKoiosTipMock();

      const result = await client.getCurrentSlot();
      expect(result).toBe(50000000);
      // The live backend is kept for lazy retry: the request retried its init once
      // before falling through to koios
      expect((client as any).liveBackend).toBe(failingLiveBackend);
      expect((client as any).uninitializedBackends.has(failingLiveBackend)).toBe(true);
      expect(failingLiveBackend.init.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('should throw AllBackendsInitFailedError when both live and historical backends fail', async () => {
      const config = createTestConfig({ backends: ['ogmios', 'koios'] });
      const client = new CardanoClient(config);

      // Ogmios fails
      const failingLiveBackend = {
        name: 'ogmios',
        init: vi.fn().mockRejectedValue(new Error('WebSocket connection refused')),
      };
      (client as any).liveBackend = failingLiveBackend;

      // Koios also fails
      nock(KOIOS_BASE_URL)
        .get('/tip')
        .reply(500, { error: 'Server error' });

      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsInitFailedError);
    });

    it('retries initialization on the next request after a transient startup failure', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const mockNetworkInfo = { supply: { max: '1', total: '1', circulating: '1', locked: '0', treasury: '0', reserves: '0' }, stake: { live: '0', active: '0' } };
      const backend = {
        name: 'koios',
        init: vi.fn()
          .mockRejectedValueOnce(new Error('transient outage'))
          .mockResolvedValue(true),
        getNetworkInformation: vi.fn().mockResolvedValue(mockNetworkInfo),
      };
      (client as any).historicalBackends = [backend];

      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsInitFailedError);

      // a rejected initPromise must not stay cached, or the client is broken until restart
      const result = await client.getNetworkInformation();
      expect(result).toBe(mockNetworkInfo);
      expect(backend.init).toHaveBeenCalledTimes(2);
    });
  });

  // ============================================================================
  // withTimeout - Timeout rejection path
  // ============================================================================
  describe('withTimeout', () => {
    it('should reject with ProviderUnavailableError when backend times out', async () => {
      setupKoiosTipMock();

      // Koios network info - delayed beyond timeout
      nock(KOIOS_BASE_URL)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .delay(6000) // longer than fallbackTimeoutMs (10000) ... we'll set a short timeout
        .reply(200, [{ epoch_no: 100, circulation: '35000000000000000', treasury: '1', reward: '1', supply: '35000000000000000', reserves: '1' }]);

      const config = createTestConfig({
        backends: ['koios'],
        primaryTimeoutMs: 100,
        fallbackTimeoutMs: 100, // very short timeout
      });
      const client = new CardanoClient(config);

      await expect(client.getNetworkInformation()).rejects.toThrow(/timeout/i);
    }, 10000);
  });

  // ============================================================================
  // executeWithPriority - Circuit breaker skip
  // ============================================================================
  describe('executeWithPriority - circuit breaker', () => {
    it('should skip backend with open circuit and use fallback', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Inject two mock historical backends and mark as initialized
      const mockNetworkInfo = { supply: { max: '1', total: '1', circulating: '1', locked: '0', treasury: '0', reserves: '0' }, stake: { live: '0', active: '0' } };
      const primaryBackend = { name: 'odatano', getNetworkInformation: vi.fn().mockResolvedValue(mockNetworkInfo) };
      const fallbackBackend = { name: 'koios', getNetworkInformation: vi.fn().mockResolvedValue(mockNetworkInfo) };
      (client as any).historicalBackends = [primaryBackend, fallbackBackend];
      (client as any).initialized = true;

      // Force circuit open for primary backend
      const cb = (client as any).circuitBreaker;
      for (let i = 0; i < 6; i++) {
        cb.recordBackendFailure('odatano');
      }

      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();
      // Primary should have been skipped, fallback should have been called
      expect(primaryBackend.getNetworkInformation).not.toHaveBeenCalled();
      expect(fallbackBackend.getNetworkInformation).toHaveBeenCalledTimes(1);
    });

    it('should throw AllBackendsFailedError when all backends have open circuits', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Inject mock backend and mark as initialized
      const mockBackend = { name: 'koios', getNetworkInformation: vi.fn() };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;

      // Force circuit open for koios
      const cb = (client as any).circuitBreaker;
      for (let i = 0; i < 6; i++) {
        cb.recordBackendFailure('koios');
      }

      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
      expect(mockBackend.getNetworkInformation).not.toHaveBeenCalled();
    });

    it('skips backends that declare a method unsupported — without breaker recording', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const mockNetworkInfo = { supply: { max: '1', total: '1', circulating: '1', locked: '0', treasury: '0', reserves: '0' }, stake: { live: '0', active: '0' } };
      const live = {
        name: 'ogmios',
        unsupportedMethods: new Set(['getNetworkInformation']),
        getNetworkInformation: vi.fn().mockResolvedValue({ fabricated: true }),
      };
      const historical = { name: 'koios', getNetworkInformation: vi.fn().mockResolvedValue(mockNetworkInfo) };
      (client as any).liveBackend = live;
      (client as any).historicalBackends = [historical];
      (client as any).initialized = true;

      // getNetworkInformation prefers live — the declared non-support must skip
      // Ogmios entirely (no call, no failure) and serve the historical answer
      const result = await client.getNetworkInformation();
      expect(result).toBe(mockNetworkInfo);
      expect(live.getNetworkInformation).not.toHaveBeenCalled();
      expect((client as any).circuitBreaker.refusal('ogmios', 'getNetworkInformation')).toBeNull();
    });

    it('keeps the circuit closed on 4xx client errors but opens it on 5xx', async () => {
      const { TransactionValidationError, RateLimitError, ProviderUnavailableError } = await import('../../srv/utils/errors.js');
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const mockBackend = {
        name: 'koios',
        getNetworkInformation: vi.fn().mockRejectedValue(new TransactionValidationError('bad input')), // 400
        getLatestBlock: vi.fn(),
      };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;
      const cb = (client as any).circuitBreaker;

      // a storm of client errors must NOT take the backend out of rotation
      for (let i = 0; i < 6; i++) {
        await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
      }
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.getState('koios', 'getNetworkInformation')).toBe('closed');

      // a rate limit is no verdict about the request: the backend is backed off like on a 5xx
      mockBackend.getNetworkInformation.mockRejectedValue(new RateLimitError('rate limited', 'koios')); // 429
      for (let i = 0; i < 6; i++) {
        await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
      }
      expect(cb.getState('koios')).toBe('open');
      cb.reset();

      // a backend that gives no answer is taken out for every operation
      mockBackend.getNetworkInformation.mockRejectedValue(new ProviderUnavailableError('koios down', 'koios')); // 503
      for (let i = 0; i < 6; i++) {
        await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
      }
      expect(cb.getState('koios')).toBe('open');
      await expect(client.getLatestBlock()).rejects.toThrow('no backend available (koios: circuit open)');
      expect(mockBackend.getLatestBlock).not.toHaveBeenCalled();
    });

    it('takes only the operation out when the provider answers its calls with a server error', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);
      // what an HTTP client throws for an answered 503
      const answered = Object.assign(new Error('Request failed with status code 503'), { response: { status: 503, data: {} } });
      const mockBackend = {
        name: 'koios',
        getTransaction: vi.fn().mockRejectedValue(answered),
        getLatestBlock: vi.fn().mockResolvedValue({ hash: 'b'.repeat(64) }),
      };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;
      const cb = (client as any).circuitBreaker;

      for (let i = 0; i < 5; i++) await expect(client.getTransaction('a'.repeat(64))).rejects.toThrow(AllBackendsFailedError);
      await expect(client.getTransaction('a'.repeat(64))).rejects.toThrow('no backend available (koios: circuit open for getTransaction)');
      expect(mockBackend.getTransaction).toHaveBeenCalledTimes(5);

      expect(cb.getState('koios')).toBe('closed');
      expect(await client.getLatestBlock()).toEqual({ hash: 'b'.repeat(64) });
    });

    it('counts a refused key for the whole backend', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);
      const refused = Object.assign(new Error('Request failed with status code 403'), { response: { status: 403, data: {} } });
      const mockBackend = { name: 'koios', getTransaction: vi.fn().mockRejectedValue(refused), getLatestBlock: vi.fn() };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;

      for (let i = 0; i < 5; i++) await expect(client.getTransaction('a'.repeat(64))).rejects.toThrow(AllBackendsFailedError);
      await expect(client.getLatestBlock()).rejects.toThrow('no backend available (koios: circuit open)');
      expect(mockBackend.getLatestBlock).not.toHaveBeenCalled();
    });

    it('counts a failed init retry as a failure of the backend', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);
      const mockBackend = { name: 'koios', init: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')), getLatestBlock: vi.fn() };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;
      (client as any).uninitializedBackends.add(mockBackend);

      for (let i = 0; i < 5; i++) await expect(client.getLatestBlock()).rejects.toThrow(AllBackendsFailedError);
      expect(mockBackend.init).toHaveBeenCalledTimes(5);
      await expect(client.getLatestBlock()).rejects.toThrow('no backend available (koios: circuit open)');
      expect(mockBackend.init).toHaveBeenCalledTimes(5);
      expect(mockBackend.getLatestBlock).not.toHaveBeenCalled();
    });

    it('closes a half-open circuit when the probes answer 404, so the backend is not shut out', async () => {
      const { NotFoundError, ProviderUnavailableError } = await import('../../srv/utils/errors.js');
      const config = createTestConfig({ backends: ['koios'], circuitBreaker: { resetTimeoutMs: 0 } });
      const client = new CardanoClient(config);
      const mockBackend = { name: 'koios', getAccount: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'koios')) };
      (client as any).historicalBackends = [mockBackend];
      (client as any).initialized = true;
      const cb = (client as any).circuitBreaker;

      for (let i = 0; i < 5; i++) await expect(client.getAccount('stake_test1x')).rejects.toThrow();
      expect(cb.getState('koios')).not.toBe('closed');

      // two probes that end in a verdict close the circuit again
      mockBackend.getAccount.mockRejectedValue(new NotFoundError('Account', 'koios'));
      await expect(client.getAccount('stake_test1x')).rejects.toThrow();
      await expect(client.getAccount('stake_test1x')).rejects.toThrow();
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.getState('koios', 'getAccount')).toBe('closed');
    });
  });

  // ============================================================================
  // Batch/hash fallback helpers
  // ============================================================================
  describe('batch/hash fallback helpers', () => {
    it('should fall back to getAddressTransactions when no backend exposes getAddressTransactionHashes', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      (client as any).historicalBackends = [{ name: 'plain-backend' } as any];
      (client as any).liveBackend = undefined;
      (client as any).initialized = true;

      const txs = [{ hash: 'a'.repeat(64) }, { hash: 'b'.repeat(64) }] as any;
      vi.spyOn(client, 'getAddressTransactions').mockResolvedValue(txs);

      const result = await client.getAddressTransactionHashes('addr_test1x', 2);
      expect(result).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    });

    it('should fall back to individual getTransaction calls when no batch method is available', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      (client as any).historicalBackends = [{ name: 'plain-backend' } as any];
      (client as any).liveBackend = undefined;
      (client as any).initialized = true;

      const txHash1 = 'a'.repeat(64);
      const txHash2 = 'b'.repeat(64);
      const getTxSpy = vi.spyOn(client, 'getTransaction')
        .mockResolvedValueOnce({ hash: txHash1 } as any)
        .mockResolvedValueOnce({ hash: txHash2 } as any);

      const result = await client.getTransactionsBatch([txHash1, txHash2]);

      expect(getTxSpy).toHaveBeenCalledTimes(2);
      expect(result.get(txHash1)?.hash).toBe(txHash1);
      expect(result.get(txHash2)?.hash).toBe(txHash2);
    });
  });

  // ============================================================================
  // shutdown - Historical backends + error handling
  // ============================================================================
  describe('shutdown - backend cleanup', () => {
    it('should call shutdown on backends that have a shutdown method', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Trigger initialization
      await client.getNetworkInformation();

      // Replace historical backends with mocks that have shutdown
      const mockBackend = {
        name: 'mock-historical',
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      (client as any).historicalBackends = [mockBackend as any];

      await client.shutdown();

      expect(mockBackend.shutdown).toHaveBeenCalledTimes(1);
      expect((client as any).initialized).toBe(false);
    });

    it('should not throw when backend shutdown throws an error', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      await client.getNetworkInformation();

      // Mock backend with failing shutdown
      const failingBackend = {
        name: 'failing-backend',
        shutdown: vi.fn().mockRejectedValue(new Error('Shutdown failed')),
      };
      (client as any).historicalBackends = [failingBackend as any];

      // Should not throw - errors are caught and logged
      await expect(client.shutdown()).resolves.not.toThrow();
      expect(failingBackend.shutdown).toHaveBeenCalledTimes(1);
    });

    it('should call shutdown on live backend when it has a shutdown method', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      await client.getNetworkInformation();

      // Add a mock live backend with shutdown
      const mockLiveBackend = {
        name: 'ogmios',
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      (client as any).liveBackend = mockLiveBackend;

      await client.shutdown();

      expect(mockLiveBackend.shutdown).toHaveBeenCalledTimes(1);
    });

    it('should catch and continue when live backend shutdown throws', async () => {
      setupKoiosTipMock();
      setupNetworkInfoMocks();

      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      await client.getNetworkInformation();

      const failingLiveBackend = {
        name: 'ogmios',
        shutdown: vi.fn().mockRejectedValue(new Error('live shutdown failed')),
      };
      (client as any).liveBackend = failingLiveBackend;

      await expect(client.shutdown()).resolves.not.toThrow();
      expect(failingLiveBackend.shutdown).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================================
  // evaluateTransaction - success path
  // ============================================================================
  describe('evaluateTransaction - success path', () => {
    it('should return evaluation results from live evaluating backend', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const evaluation = [{ validator: 'v1', budget: { memory: 1000, cpu: 2000 } }];
      (client as any).initialized = true;
      (client as any).liveBackend = {
        name: 'ogmios',
        evaluateTransaction: vi.fn().mockResolvedValue(evaluation),
      };

      const result = await client.evaluateTransaction('deadbeef');
      expect(result).toEqual(evaluation);
    });

    it('times out instead of hanging when the evaluating backend never responds', async () => {
      const config = createTestConfig({ backends: ['koios'], primaryTimeoutMs: 50 });
      const client = new CardanoClient(config);

      (client as any).initialized = true;
      (client as any).liveBackend = {
        name: 'ogmios',
        // hanging socket: must time out rather than block the build
        evaluateTransaction: vi.fn().mockReturnValue(new Promise(() => { /* never settles */ })),
      };

      await expect(client.evaluateTransaction('deadbeef')).rejects.toThrow(/timeout/i);
    }, 5000);

    it('skips evaluation while the circuit for the evaluating backend is open', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      (client as any).initialized = true;
      (client as any).liveBackend = {
        name: 'ogmios',
        evaluateTransaction: vi.fn().mockResolvedValue([]),
      };
      const cb = (client as any).circuitBreaker;
      for (let i = 0; i < 6; i++) cb.recordBackendFailure('ogmios');

      await expect(client.evaluateTransaction('deadbeef')).rejects.toThrow('ogmios: circuit open');
      expect((client as any).liveBackend.evaluateTransaction).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Batch methods — resilience (timeout/breaker on the per-backend attempts)
  // ============================================================================
  describe('batch methods - resilience', () => {
    it('fails over to the next batch-capable backend and records the failure', async () => {
      const { ProviderUnavailableError } = await import('../../srv/utils/errors.js');
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const txMap = new Map([['a'.repeat(64), { hash: 'a'.repeat(64) } as any]]);
      const failing = {
        name: 'odatano',
        getTransactionsBatch: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'odatano')),
      };
      const healthy = {
        name: 'koios',
        getTransactionsBatch: vi.fn().mockResolvedValue(txMap),
      };
      (client as any).historicalBackends = [failing, healthy];
      (client as any).initialized = true;

      const result = await client.getTransactionsBatch(['a'.repeat(64)]);
      expect(result).toBe(txMap);
      expect(healthy.getTransactionsBatch).toHaveBeenCalledTimes(1);

      // the failure was recorded against the failing backend
      const cb = (client as any).circuitBreaker;
      for (let i = 0; i < 4; i++) cb.recordBackendFailure('odatano');
      expect(cb.getState('odatano')).toBe('open'); // 1 (recorded) + 4 = threshold reached
    });
  });

  // ============================================================================
  // isEvaluatingBackend Type Guard Tests
  // ============================================================================
  describe('isEvaluatingBackend', () => {
    it('should return false for object without evaluateTransaction', () => {
      const notEvaluating = { name: 'test' };
      expect(isEvaluatingBackend(notEvaluating as any)).toBe(false);
    });

    it('should return true for object with evaluateTransaction function', () => {
      const evaluating = {
        name: 'test',
        evaluateTransaction: async () => [],
      };
      expect(isEvaluatingBackend(evaluating as any)).toBe(true);
    });
  });

  // ============================================================================
  // getCredentialUtxos - Koios-only routing
  // ============================================================================
  describe('getCredentialUtxos', () => {
    const CRED = 'a'.repeat(56);

    it('routes to Koios when configured (live or historical)', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const fakeUtxos = [{ txHash: 'a'.repeat(64), outputIndex: 0, address: 'addr1...', amount: [] }];
      const koiosBackend = {
        name: 'koios',
        getCredentialUtxos: vi.fn().mockResolvedValue(fakeUtxos),
      };
      (client as any).historicalBackends = [koiosBackend];

      const result = await client.getCredentialUtxos(CRED);
      expect(koiosBackend.getCredentialUtxos).toHaveBeenCalledWith(CRED);
      expect(result).toEqual(fakeUtxos);
    });

    it('routes to another ODATANO when no Koios is configured', async () => {
      const client = new CardanoClient(createTestConfig({ backends: ['odatano'] }));
      const odatano = { name: 'odatano', getCredentialUtxos: vi.fn().mockResolvedValue([]) };
      (client as any).historicalBackends = [odatano];
      await client.getCredentialUtxos(CRED);
      expect(odatano.getCredentialUtxos).toHaveBeenCalledWith(CRED);
    });

    it('throws ProviderUnavailableError when only Ogmios is configured', async () => {
      const config = createTestConfig({ backends: ['ogmios'] });
      const client = new CardanoClient(config);

      const ogmiosBackend = { name: 'ogmios' /* no getCredentialUtxos */ };
      (client as any).liveBackend = ogmiosBackend;
      (client as any).historicalBackends = [];

      expect(() => client.getCredentialUtxos(CRED)).toThrow(ProviderUnavailableError);
    });

    it('throws ProviderUnavailableError when Koios is present but lacks the method (defensive)', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      // Stale backend object without the method — guard against partial implementations
      const staleKoios = { name: 'koios' };
      (client as any).historicalBackends = [staleKoios];

      expect(() => client.getCredentialUtxos(CRED)).toThrow(ProviderUnavailableError);
    });

    it('coalesces concurrent requests for the same credential', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      let resolveBackend: (utxos: any[]) => void = () => {};
      const backendCall = vi.fn(() => new Promise<any[]>(resolve => { resolveBackend = resolve; }));
      (client as any).historicalBackends = [{
        name: 'koios',
        getCredentialUtxos: backendCall,
      }];

      // Fire three concurrent calls for the same credential
      const p1 = client.getCredentialUtxos(CRED);
      const p2 = client.getCredentialUtxos(CRED);
      const p3 = client.getCredentialUtxos(CRED);

      // Backend was called only once
      expect(backendCall).toHaveBeenCalledTimes(1);

      const fakeUtxos = [{ txHash: 'a'.repeat(64), outputIndex: 0, address: 'addr1', amount: [] }];
      resolveBackend(fakeUtxos);

      const results = await Promise.all([p1, p2, p3]);
      expect(results[0]).toBe(results[1]);
      expect(results[1]).toBe(results[2]);
      expect(results[0]).toEqual(fakeUtxos);
    });

    it('does not coalesce different credentials', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const backendCall = vi.fn().mockResolvedValue([]);
      (client as any).historicalBackends = [{
        name: 'koios',
        getCredentialUtxos: backendCall,
      }];

      await Promise.all([
        client.getCredentialUtxos('a'.repeat(56)),
        client.getCredentialUtxos('b'.repeat(56)),
      ]);

      expect(backendCall).toHaveBeenCalledTimes(2);
    });
  });

  // ============================================================================
  // getCurrentSlot / isUtxoUnspent routing
  // ============================================================================
  describe('getCurrentSlot routing', () => {
    it('prefers the live backend when configured', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const liveSlot = vi.fn().mockResolvedValue(80_000_001);
      const histSlot = vi.fn().mockResolvedValue(80_000_999);
      (client as any).liveBackend = { name: 'ogmios', getCurrentSlot: liveSlot };
      (client as any).historicalBackends = [{ name: 'koios', getCurrentSlot: histSlot }];
      (client as any).initialized = true;

      expect(await client.getCurrentSlot()).toBe(80_000_001);
      expect(liveSlot).toHaveBeenCalledTimes(1);
      expect(histSlot).not.toHaveBeenCalled();
    });

    it('falls back to a historical backend when live backend fails', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const liveSlot = vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'ogmios'));
      const histSlot = vi.fn().mockResolvedValue(80_000_999);
      (client as any).liveBackend = { name: 'ogmios', getCurrentSlot: liveSlot };
      (client as any).historicalBackends = [{ name: 'koios', getCurrentSlot: histSlot }];
      (client as any).initialized = true;

      expect(await client.getCurrentSlot()).toBe(80_000_999);
      expect(histSlot).toHaveBeenCalledTimes(1);
    });
  });

  describe('isUtxoUnspent routing', () => {
    const TX = 'a'.repeat(64);

    it('prefers the live backend when configured', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const liveCheck = vi.fn().mockResolvedValue(true);
      const histCheck = vi.fn().mockResolvedValue(false);
      (client as any).liveBackend = { name: 'ogmios', isUtxoUnspent: liveCheck };
      (client as any).historicalBackends = [{ name: 'koios', isUtxoUnspent: histCheck }];
      (client as any).initialized = true;

      expect(await client.isUtxoUnspent(TX, 0)).toBe(true);
      expect(liveCheck).toHaveBeenCalledWith(TX, 0);
      expect(histCheck).not.toHaveBeenCalled();
    });

    it('falls back to a historical backend when the live one escalates', async () => {
      const config = createTestConfig({ backends: ['koios'] });
      const client = new CardanoClient(config);

      const liveCheck = vi.fn().mockRejectedValue(new ProviderUnavailableError('field missing', 'odatano'));
      const histCheck = vi.fn().mockResolvedValue(true);
      (client as any).liveBackend = { name: 'ogmios', isUtxoUnspent: liveCheck };
      (client as any).historicalBackends = [{ name: 'koios', isUtxoUnspent: histCheck }];
      (client as any).initialized = true;

      expect(await client.isUtxoUnspent(TX, 0)).toBe(true);
      expect(histCheck).toHaveBeenCalledWith(TX, 0);
    });
  });

  describe('isRewardAccountRegistered', () => {
    const STAKE = 'stake_test1uqevw2xnsc0pvn9tm0tynp3nqfvxalykdzhcm8c3gkvsjyqsdmzpc';
    type Internals = { liveBackend: unknown; historicalBackends: unknown[]; initialized: boolean };
    const clientWith = (live: unknown, hist?: unknown, hist2?: unknown): CardanoClient => {
      const client = new CardanoClient(createTestConfig({ backends: ['koios'] }));
      Object.assign(client as unknown as Internals, {
        liveBackend: { name: 'ogmios', getAccount: live },
        historicalBackends: [
          ...(hist ? [{ name: 'odatano', getAccount: hist }] : []),
          ...(hist2 ? [{ name: 'koios', getAccount: hist2 }] : []),
        ],
        initialized: true,
      });
      return client;
    };

    describe('getAccount', () => {
      const partial = { stakeaddress: STAKE, active: true, withdrawableAmount: null, rewardsSum: null, poolId: null, drepId: 'drep_always_abstain' };
      const full = { stakeaddress: STAKE, active: true, withdrawableAmount: '9588137566', rewardsSum: '16511651303', poolId: null, drepId: 'drep_always_abstain' };

      it('takes the node\'s answer when it carries the balance', async () => {
        const live = vi.fn().mockResolvedValue({ ...full, poolId: 'pool1x' });
        const hist = vi.fn();
        expect(await clientWith(live, hist).getAccount(STAKE)).toMatchObject({ withdrawableAmount: '9588137566', poolId: 'pool1x' });
        expect(hist).not.toHaveBeenCalled();
      });

      it('takes a provider\'s answer when the node reports no balance', async () => {
        const live = vi.fn().mockResolvedValue(partial);
        const hist = vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', 'odatano'));
        const hist2 = vi.fn().mockResolvedValue(full);
        expect(await clientWith(live, hist, hist2).getAccount(STAKE)).toEqual(full);
      });

      it('keeps the node\'s answer, balance unknown, when no provider answers', async () => {
        const live = vi.fn().mockResolvedValue(partial);
        expect(await clientWith(live).getAccount(STAKE)).toEqual(partial);
        const hist = vi.fn().mockRejectedValue(new NotFoundError('Account', 'koios'));
        expect(await clientWith(live, hist).getAccount(STAKE)).toEqual(partial);
      });
    });

    // the node's summary lists only credentials delegated to a pool or a DRep
    it('asks a provider when the node has no summary and takes its answer', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      const hist = vi.fn().mockResolvedValue({ active: true });
      expect(await clientWith(live, hist).isRewardAccountRegistered(STAKE)).toBe(true);
      expect(live).toHaveBeenCalledWith(STAKE);
      expect(hist).toHaveBeenCalledWith(STAKE);
    });

    it('a provider that knows no such account means not registered', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      const hist = vi.fn().mockRejectedValue(new NotFoundError('Account', 'koios'));
      expect(await clientWith(live, hist).isRewardAccountRegistered(STAKE)).toBe(false);
    });

    it('asks the next provider when the first knows no such account yet', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      const hist = vi.fn().mockRejectedValue(new NotFoundError('Account', 'odatano'));
      const hist2 = vi.fn().mockResolvedValue({ active: true });
      expect(await clientWith(live, hist, hist2).isRewardAccountRegistered(STAKE)).toBe(true);
      expect(hist2).toHaveBeenCalledWith(STAKE);
    });

    it('a provider failure does not hide another provider\'s "no such account"', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      const hist = vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', 'odatano'));
      const hist2 = vi.fn().mockRejectedValue(new NotFoundError('Account', 'koios'));
      expect(await clientWith(live, hist, hist2).isRewardAccountRegistered(STAKE)).toBe(false);
    });

    it('returns null when the node has no summary and no provider is configured', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      expect(await clientWith(live).isRewardAccountRegistered(STAKE)).toBe(null);
    });

    it('returns null when the node has no summary and the provider is down: the node then decides', async () => {
      const live = vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios'));
      const hist = vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', 'koios'));
      expect(await clientWith(live, hist).isRewardAccountRegistered(STAKE)).toBe(null);
    });

    it('returns the node\'s registration state', async () => {
      const hist = vi.fn();
      expect(await clientWith(vi.fn().mockResolvedValue({ active: true }), hist).isRewardAccountRegistered(STAKE)).toBe(true);
      expect(hist).not.toHaveBeenCalled();
    });

    it('asks a provider only when the node fails', async () => {
      const live = vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', 'ogmios'));
      const hist = vi.fn().mockResolvedValue({ active: true });
      expect(await clientWith(live, hist).isRewardAccountRegistered(STAKE)).toBe(true);
      expect(hist).toHaveBeenCalledWith(STAKE);
    });

    it('passes on the failure of every backend', async () => {
      const live = vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', 'ogmios'));
      const hist = vi.fn().mockRejectedValue(new Error('timeout of 30000ms exceeded'));
      await expect(clientWith(live, hist).isRewardAccountRegistered(STAKE)).rejects.toThrow(AllBackendsFailedError);
    });
  });
});

describe('submitTransaction failover', () => {
  const setup = (liveError: Error) => {
    const client = new CardanoClient(createTestConfig({ backends: ['koios'] }));
    const node = { name: 'ogmios', submitTransaction: vi.fn().mockRejectedValue(liveError) };
    const koios = { name: 'koios', submitTransaction: vi.fn().mockResolvedValue('ab'.repeat(32)) };
    Object.assign(client as any, { liveBackend: node, historicalBackends: [koios], initialized: true });
    return { client, node, koios };
  };

  it("stops at the node's rejection instead of submitting through another backend", async () => {
    const { TransactionValidationError } = await import('../../srv/utils/errors.js');
    const { client, koios } = setup(new TransactionValidationError('node rejected the transaction (3104): Extraneous scripts'));
    await expect(client.submitTransaction('84a4')).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Extraneous') });
    expect(koios.submitTransaction).not.toHaveBeenCalled();
  });

  it('remembers a submitted transaction as pending, also when a backend reports it already submitted', async () => {
    const { ProviderUnavailableError, TransactionAlreadySubmittedError } = await import('../../srv/utils/errors.js');
    const { client } = setup(new ProviderUnavailableError('Backend timeout', 'ogmios'));
    const record = vi.spyOn(client.pendingSpends, 'record');
    await client.submitTransaction('84a4');
    expect(record).toHaveBeenCalledWith('84a4');

    const again = setup(new TransactionAlreadySubmittedError('ab'.repeat(32)));
    const record2 = vi.spyOn(again.client.pendingSpends, 'record');
    (again as any).koios.submitTransaction.mockRejectedValue(new TransactionAlreadySubmittedError('ab'.repeat(32)));
    await expect(again.client.submitTransaction('84a5')).rejects.toBeInstanceOf(TransactionAlreadySubmittedError);
    expect(record2).toHaveBeenCalledWith('84a5');
  });

  it('fails over when the node is unavailable', async () => {
    const { ProviderUnavailableError } = await import('../../srv/utils/errors.js');
    const { client, koios } = setup(new ProviderUnavailableError('Backend timeout', 'ogmios'));
    await expect(client.submitTransaction('84a4')).resolves.toBe('ab'.repeat(32));
    expect(koios.submitTransaction).toHaveBeenCalled();
  });
});

describe('odatano backend', () => {
  it('builds an OdatanoBackend for the public API of the network', () => {
    const client = new CardanoClient(createTestConfig({ backends: ['odatano'], odatanoApiKey: 'oda_x' } as Partial<CardanoClientConfig>));
    expect(client.listBackends()).toContain('odatano');
  });

  it('waits the fallback timeout for the remote, which runs its own failover within the primary one', () => {
    const client = new CardanoClient(createTestConfig({ backends: ['odatano'], primaryTimeoutMs: 30_000, fallbackTimeoutMs: 60_000 }));
    const remote = (client as any).historicalBackends.find((b: { name: string }) => b.name === 'odatano');
    expect((client as any).getTimeoutForBackend(remote)).toBe(60_000);
    expect(remote.api.defaults.timeout).toBe(60_000);
  });

  it('answers output lookups through the remote when there is no Ogmios', async () => {
    const client = new CardanoClient(createTestConfig({ backends: ['odatano'] }));
    const remote = { name: 'odatano', getUnspentOutputs: vi.fn().mockResolvedValue([{ txHash: 'aa', outputIndex: 0 }]) };
    (client as any).historicalBackends = [remote];
    (client as any).liveBackend = undefined;
    expect(await client.getUnspentOutputs([{ txHash: 'aa', outputIndex: 0 }])).toEqual([{ txHash: 'aa', outputIndex: 0 }]);
  });

  it('evaluates scripts through a historical evaluating backend when there is no Ogmios', async () => {
    const client = new CardanoClient(createTestConfig({ backends: ['odatano'] }));
    const remote = { name: 'odatano', evaluateTransaction: vi.fn().mockResolvedValue([{ validator: 'spend:0', budget: { memory: 1, cpu: 2 } }]) };
    (client as any).historicalBackends = [remote];
    (client as any).initialized = true;
    expect(client.hasEvaluatingBackend()).toBe(true);
    await client.evaluateTransaction('84a4');
    expect(remote.evaluateTransaction).toHaveBeenCalledWith('84a4');
  });
});

describe('CardanoClient: timeouts, init retries and failover', () => {
  const clientWith = (backends: unknown[], overrides: Partial<CardanoClientConfig> = {}) => {
    const client = new CardanoClient(createTestConfig(overrides));
    (client as any).historicalBackends = backends;
    (client as any).liveBackend = undefined;
    (client as any).initialized = true;
    return client;
  };

  it('aborts the signal of a call that timed out, so its requests stop', async () => {
    const { callSignal } = await import('../../srv/blockchain/backends/call-signal.js');
    let seen: AbortSignal | undefined;
    const slow = { name: 'koios', getNetworkInformation: vi.fn(() => { seen = callSignal(); return new Promise(() => {}); }) };
    const client = clientWith([slow], { fallbackTimeoutMs: 20 });

    await expect(client.getNetworkInformation()).rejects.toThrow(/timeout/);
    expect(seen?.aborted).toBe(true);
  });

  it('shares one init retry between concurrent callers', async () => {
    let release: () => void = () => {};
    const init = vi.fn(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    const backend = { name: 'koios', init, getBlock: vi.fn().mockResolvedValue({ hash: 'b' }) };
    const client = clientWith([backend]);
    (client as any).uninitializedBackends.add(backend);

    const calls = [client.getBlock('b'), client.getBlock('b'), client.getBlock('b')];
    await new Promise(r => setTimeout(r, 0));
    release();
    await Promise.all(calls);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('fails credential lookups over to the next capable backend', async () => {
    const koios = { name: 'koios', getCredentialUtxos: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'koios')) };
    const remote = { name: 'odatano', getCredentialUtxos: vi.fn().mockResolvedValue([{ txHash: 'a', outputIndex: 0 }]) };
    const client = clientWith([koios, remote]);

    expect(await client.getCredentialUtxos('c'.repeat(56))).toEqual([{ txHash: 'a', outputIndex: 0 }]);
    expect(koios.getCredentialUtxos).toHaveBeenCalled();
  });

  it('reads the tip and the outputs from one backend, says whether it was the node, and fails over to the next', async () => {
    const refs = [{ txHash: 'a', outputIndex: 0 }, { txHash: 'b', outputIndex: 1 }];
    const node = { name: 'ogmios', getCurrentSlot: vi.fn().mockResolvedValue(900), isUtxoUnspent: vi.fn(async (h: string) => h === 'a') };
    const live = clientWith([]);
    (live as any).liveBackend = node;
    expect(await live.readLedger(refs)).toEqual({ live: true, tip: 900, unspent: [true, false] });

    const down = { name: 'koios', getCurrentSlot: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'koios')), isUtxoUnspent: vi.fn() };
    const indexer = { name: 'odatano', getCurrentSlot: vi.fn().mockResolvedValue(880), isUtxoUnspent: vi.fn().mockResolvedValue(false) };
    const providers = clientWith([down, indexer]);
    expect(await providers.readLedger(refs)).toEqual({ live: false, tip: 880, unspent: [false, false] });
    // tip and outputs never come from two backends
    expect(down.isUtxoUnspent).not.toHaveBeenCalled();
  });

  it('looks unspent outputs up with failover and a timeout', async () => {
    const remote = { name: 'odatano', getUnspentOutputs: vi.fn().mockResolvedValue([{ txHash: 'a', outputIndex: 1 }]) };
    const client = clientWith([remote]);

    expect(await client.getUnspentOutputs([{ txHash: 'a', outputIndex: 1 }])).toEqual([{ txHash: 'a', outputIndex: 1 }]);
    expect(await clientWith([{ name: 'koios' }]).getUnspentOutputs([])).toBeNull();
  });

  it('takes the registration verdict of another ODATANO, and treats its null as a healthy "cannot tell"', async () => {
    const remote = { name: 'odatano', isRewardAccountRegistered: vi.fn().mockResolvedValue(true), getAccount: vi.fn() };
    expect(await clientWith([remote]).isRewardAccountRegistered('stake_test1x')).toBe(true);
    expect(remote.getAccount).not.toHaveBeenCalled();

    remote.isRewardAccountRegistered.mockResolvedValue(null);
    const client = clientWith([remote]);
    for (let i = 0; i < 6; i++) expect(await client.isRewardAccountRegistered('stake_test1x')).toBe(null);
    // a "cannot tell" is no failure, so the remote stays reachable for every other read
    expect((client as any).circuitBreaker.getState('odatano')).not.toBe('open');
  });

  it('asks the next source after a remote that cannot tell, and returns its verdict', async () => {
    const node = { name: 'ogmios', getAccount: vi.fn().mockRejectedValue(new NotFoundError('Account', 'ogmios')) };
    const remote = { name: 'odatano', isRewardAccountRegistered: vi.fn().mockResolvedValue(null), getAccount: vi.fn() };
    const koios = { name: 'koios', getAccount: vi.fn().mockRejectedValue(new NotFoundError('Account', 'koios')) };
    const client = clientWith([remote, koios]);
    (client as any).liveBackend = node;
    expect(await client.isRewardAccountRegistered('stake_test1x')).toBe(false);
    expect(koios.getAccount).toHaveBeenCalled();
  });

  it('fails only when no source answered at all', async () => {
    const remote = { name: 'odatano', isRewardAccountRegistered: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', 'odatano')), getAccount: vi.fn() };
    await expect(clientWith([remote]).isRewardAccountRegistered('stake_test1x')).rejects.toThrow(AllBackendsFailedError);
  });

  it('leaves no timer behind when a backend call throws before it returns a promise', async () => {
    vi.useFakeTimers();
    try {
      const client = clientWith([{ name: 'odatano', getCredentialUtxos: () => { throw new Error('sync'); } }]);
      await expect(client.getCredentialUtxos('c'.repeat(56))).rejects.toThrow();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
