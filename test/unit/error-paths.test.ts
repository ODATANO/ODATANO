import { CardanoClient, CardanoClientConfig, Network } from '../../srv/blockchain/cardano-client';
import { AllBackendsFailedError } from '../../srv/utils/errors';
import nock from 'nock';

const NETWORK: Network = 'preview';
const TIMEOUT_MS = 2000;
const KOIOS_BASE = 'https://preview.koios.rest/api/v1';
const ODATANO_BASE = 'https://api.preview.odatano.dev/odata/v4/cardano-backend';
const NETWORK_INFO = { value: JSON.stringify({ supply: { max: '45000000000000000' }, stake: { live: '1' } }) };

function createConfig(overrides: Partial<CardanoClientConfig> = {}): CardanoClientConfig {
  return {
    network: NETWORK,
    backends: ['koios'],
    koiosApiKey: 'test-key',
    ogmiosUrl: 'ws://localhost:1337',
      primaryTimeoutMs: TIMEOUT_MS,
    fallbackTimeoutMs: TIMEOUT_MS * 2,
    indexTtlMs: 3600000,
    ...overrides,
  };
}

function setupKoiosTip() {
  nock(KOIOS_BASE)
    .get('/tip')
    .reply(200, [{
      hash: 'test-hash', epoch_no: 100, abs_slot: 50000000,
      epoch_slot: 100000, block_no: 1000000, block_time: 1704067200,
    }]);
}

function setupOdatanoInit() {
  nock(ODATANO_BASE)
    .post('/GetCurrentSlot')
    .reply(200, { value: 50000000 });
}

describe('Error Path Tests', () => {
  beforeEach(() => nock.cleanAll());
  afterEach(() => nock.cleanAll());

  describe('503 Provider Unavailable – Failover', () => {
    it('should failover from koios 503 to odatano', async () => {
      // Koios init succeeds but the network query returns 503
      setupKoiosTip();
      nock(KOIOS_BASE)
        .persist()
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(503, { error: 'Service Unavailable' });

      // the remote ODATANO succeeds
      setupOdatanoInit();
      nock(ODATANO_BASE).post('/GetNetworkInformation').reply(200, NETWORK_INFO);

      const client = new CardanoClient(createConfig({ backends: ['koios', 'odatano'] }));
      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();
      expect(result.supply).toBeDefined();
    });

    it('should throw AllBackendsFailedError when all backends return 503', async () => {
      setupKoiosTip();
      nock(KOIOS_BASE)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(503, { error: 'Service Unavailable' });

      const client = new CardanoClient(createConfig({ backends: ['koios'] }));
      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
    });
  });

  describe('429 Rate Limiting', () => {
    it('should failover on 429 rate limit from first backend', async () => {
      // Koios returns 429
      setupKoiosTip();
      nock(KOIOS_BASE)
        .persist()
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(429, { error: 'Rate limit exceeded' }, { 'retry-after': '1' });

      // the remote ODATANO succeeds
      setupOdatanoInit();
      nock(ODATANO_BASE).post('/GetNetworkInformation').reply(200, NETWORK_INFO);

      const client = new CardanoClient(createConfig({ backends: ['koios', 'odatano'] }));
      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();
    });

    it('should throw AllBackendsFailedError when all backends rate-limited', async () => {
      setupKoiosTip();
      nock(KOIOS_BASE)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(429, { error: 'Rate limit exceeded' });

      const client = new CardanoClient(createConfig({ backends: ['koios'] }));
      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
    });
  });

  describe('Timeout Failover', () => {
    it('should failover when first backend times out', async () => {
      // Koios init succeeds but hangs on the query
      setupKoiosTip();
      nock(KOIOS_BASE)
        .persist()
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .delay(5000) // exceeds the 4s Koios timeout
        .reply(200, []);

      // the remote ODATANO succeeds
      setupOdatanoInit();
      nock(ODATANO_BASE).post('/GetNetworkInformation').reply(200, NETWORK_INFO);

      const client = new CardanoClient(createConfig({ backends: ['koios', 'odatano'] }));
      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();
      nock.cleanAll();
    }, 10000);

    it('should throw AllBackendsFailedError when all backends time out', async () => {
      setupKoiosTip();
      nock(KOIOS_BASE)
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .delay(5000) // exceeds fallback timeout (4s)
        .reply(200, {});

      const client = new CardanoClient(createConfig({ backends: ['koios'] }));
      await expect(client.getNetworkInformation()).rejects.toThrow(AllBackendsFailedError);
    }, 10000);
  });

  describe('Circuit Breaker Integration', () => {
    it('should skip backend after repeated failures', async () => {
      const config = createConfig({
        backends: ['koios', 'odatano'],
        circuitBreaker: { failureThreshold: 2, resetTimeoutMs: 5000 },
      });

      // Both backends init
      setupKoiosTip();
      setupOdatanoInit();

      // Koios fails on every attempt
      nock(KOIOS_BASE)
        .persist()
        .get('/totals')
        .query({ order: 'epoch_no.desc', limit: '1' })
        .reply(500, { error: 'Internal error' });

      // the remote ODATANO succeeds every time
      nock(ODATANO_BASE).post('/GetNetworkInformation').times(3).reply(200, NETWORK_INFO);

      const client = new CardanoClient(config);
      // Counts how often the circuit breaker let a request through to Koios
      const koiosBackend = (client as any).historicalBackends.find(
        (b: any) => b.name === 'koios'
      );
      expect(koiosBackend?.name).toBe('koios');
      const koiosSpy = vi.spyOn(koiosBackend, 'getNetworkInformation');

      // First two calls: koios fails, odatano succeeds (circuit records 2 failures and opens)
      await client.getNetworkInformation();
      await client.getNetworkInformation();

      // Third call: the koios circuit is open, so koios is skipped
      const result = await client.getNetworkInformation();
      expect(result).toBeDefined();

      expect(koiosSpy).toHaveBeenCalledTimes(2);

      // Clean up the persisted mock so it doesn't leak into the next test.
      nock.cleanAll();
    });

    it('should not open circuit on 404 errors', async () => {
      const config = createConfig({
        backends: ['koios'],
        circuitBreaker: { failureThreshold: 2, resetTimeoutMs: 5000 },
      });

      setupKoiosTip();

      // Return 404 multiple times (resource not found, not a backend failure)
      nock(KOIOS_BASE)
        .post('/tx_info')
        .times(3)
        .reply(404, { error: 'Not found' });

      const client = new CardanoClient(config);

      // Multiple 404s should NOT open the circuit
      for (let i = 0; i < 3; i++) {
        await expect(client.getTransaction('nonexistent')).rejects.toThrow(AllBackendsFailedError);
      }

      // Circuit still closed: the 3rd call reached the backend
      expect(nock.isDone()).toBe(true);
    });
  });
});
