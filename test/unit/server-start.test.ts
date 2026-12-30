/**
 * startService: a start at which no backend answers is repeated in the background. Once a backend
 * answers, the context exists and the crawler starts, without a restart of the process.
 * A configuration error is not retried. The crawler module is mocked; the client is the real one.
 */

const { crawlerMock, workerMock, redeemerMock } = vi.hoisted(() => ({
  crawlerMock: { startCrawler: vi.fn(async () => undefined), stopCrawler: vi.fn(async () => undefined) },
  workerMock: { startWalletWorker: vi.fn(async () => undefined), stopWalletWorker: vi.fn(async () => undefined) },
  redeemerMock: { redeemerPatchWarning: vi.fn((): string | null => null) },
}));

vi.mock('../../srv/blockchain/crawler', () => crawlerMock);
vi.mock('../../srv/blockchain/wallet-worker', () => workerMock);
vi.mock('../../srv/blockchain/transaction-building/redeemer-encoding', () => redeemerMock);

import { env } from 'process';
import cds from '@sap/cds';
import {
  getAppContext, readinessParts, resetAppContext, shutdownAppContext, startRetryDelayMs, startService,
} from '../../srv/server';
import { CardanoClient } from '../../srv/blockchain/cardano-client';
import { AllBackendsInitFailedError, BackendInitError } from '../../srv/utils/errors';
import { setHsmSigner } from '../../srv/blockchain/signing/hsm-signer';

// CAP copies a local .env into process.env on the first read of cds.env. Read it here, so the
// values set below are not overwritten later.
void cds.env;

const START_HASH = 'ab'.repeat(32);
const SETTINGS = ['NETWORK', 'BACKENDS', 'OGMIOS_URL', 'CRAWLER_ENABLED', 'CRAWLER_START_SLOT', 'CRAWLER_START_HASH',
  'WALLET_WORKER_ENABLED', 'HSM_ENABLED', 'SKIP_AUTO_INIT'];

// The fields the transaction builder reads; the rest falls back to the library defaults.
const PROTOCOL_PARAMS = {
  minFeeA: 44, minFeeB: 155381, coinsPerUtxoSize: '4310', maxTxSize: 16384, maxValSize: '5000',
  keyDeposit: '2000000', poolDeposit: '500000000',
} as never;

/** What the client throws when Ogmios answers its health route with 500 and the Koios name does not resolve. */
function noBackendAnswers(): AllBackendsInitFailedError {
  return new AllBackendsInitFailedError([
    new BackendInitError('ogmios', new Error('Internal Server Error')),
    new BackendInitError('koios', Object.assign(new Error('getaddrinfo EAI_AGAIN preview.koios.rest'), { code: 'EAI_AGAIN' })),
  ]);
}

/** The causes of failed starts written to stderr. */
const writtenCauses = () => vi.mocked(process.stderr.write).mock.calls
  .map(([text]) => String(text)).filter(text => text.includes('Failed to initialize blockchain components'));

describe('startService', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of SETTINGS) {
      saved[name] = env[name];
      delete env[name];
    }
    env.NETWORK = 'preview';
    env.BACKENDS = 'ogmios,koios';
    env.OGMIOS_URL = 'ws://localhost:1337';
    env.CRAWLER_ENABLED = 'true';
    env.CRAWLER_START_SLOT = '1000';
    env.CRAWLER_START_HASH = START_HASH;
    vi.useFakeTimers();
    // A failed start writes its cause to stderr. The tests read it there, the run stays quiet.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    crawlerMock.startCrawler.mockClear();
    workerMock.startWalletWorker.mockClear();
    redeemerMock.redeemerPatchWarning.mockClear();
  });

  afterEach(async () => {
    await shutdownAppContext();
    resetAppContext(null);
    setHsmSigner(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete env[name];
      else env[name] = saved[name];
    }
  });

  it('waits 5 s after the first failure and doubles up to one minute', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(startRetryDelayMs)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  });

  it('becomes ready and starts the crawler once a backend answers, without a restart', async () => {
    const params = vi.spyOn(CardanoClient.prototype, 'getProtocolParameters')
      .mockRejectedValueOnce(noBackendAnswers())
      .mockRejectedValueOnce(noBackendAnswers())
      .mockResolvedValue(PROTOCOL_PARAMS);
    const closed = vi.spyOn(CardanoClient.prototype, 'shutdown');

    await startService();

    expect(params).toHaveBeenCalledTimes(1);
    expect(readinessParts().context).toBe(false);
    expect(() => getAppContext()).toThrow('all backends failed to initialize');
    expect(() => getAppContext()).toThrow('The start is retried in the background.');
    expect(crawlerMock.startCrawler).not.toHaveBeenCalled();
    // the client of the failed attempt is closed, so no connection is left behind
    expect(closed).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(params).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2));
    expect(readinessParts().context).toBe(false);

    // Ogmios is up at the third attempt, 10 s after the second
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(readinessParts().context).toBe(true));
    await vi.waitFor(() => expect(crawlerMock.startCrawler).toHaveBeenCalledTimes(1));

    expect(params).toHaveBeenCalledTimes(3);
    const context = getAppContext();
    expect(crawlerMock.startCrawler).toHaveBeenCalledWith(expect.objectContaining({
      client: context.cardanoClient,
      indexer: context.cardanoIndexer,
      network: 'preview',
      config: expect.objectContaining({ enabled: true, startSlot: 1000, startBlockHash: START_HASH }),
    }));
    expect(workerMock.startWalletWorker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // the installed libraries are checked once, not at every attempt
    expect(redeemerMock.redeemerPatchWarning).toHaveBeenCalledTimes(1);
    // the cause is written at the first failed attempt, not at every one
    expect(writtenCauses()).toEqual([expect.stringContaining('backends={ogmios,koios} network=preview')]);
  });

  it('warns once at the start when a library handles redeemers as a list only', async () => {
    vi.spyOn(CardanoClient.prototype, 'getProtocolParameters').mockResolvedValue(PROTOCOL_PARAMS);
    redeemerMock.redeemerPatchWarning.mockReturnValueOnce('apply the patches');
    const warn = vi.spyOn(cds.log('ODATANO'), 'warn');

    await startService();

    expect(readinessParts().context).toBe(true);
    expect(warn.mock.calls.filter(([text]) => text === 'apply the patches')).toHaveLength(1);
  });

  it('starts once when the plugin hook and the standalone hook both ask', async () => {
    const params = vi.spyOn(CardanoClient.prototype, 'getProtocolParameters').mockRejectedValue(noBackendAnswers());

    await startService();
    await startService();

    expect(params).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('does not retry a configuration error', async () => {
    env.BACKENDS = 'blockfrost';
    const params = vi.spyOn(CardanoClient.prototype, 'getProtocolParameters');

    await startService();

    expect(params).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(readinessParts().context).toBe(false);
    expect(() => getAppContext()).toThrow('The start is not retried.');
    expect(writtenCauses()).toEqual([expect.stringContaining('BACKENDS names "blockfrost"')]);
  });

  it('ends the retries at shutdown', async () => {
    const params = vi.spyOn(CardanoClient.prototype, 'getProtocolParameters').mockRejectedValue(noBackendAnswers());

    await startService();
    expect(vi.getTimerCount()).toBe(1);

    await shutdownAppContext();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(params).toHaveBeenCalledTimes(1);
    expect(crawlerMock.startCrawler).not.toHaveBeenCalled();
  });

  it('closes a context that is built while the service shuts down', async () => {
    let answer!: (params: never) => void;
    vi.spyOn(CardanoClient.prototype, 'getProtocolParameters')
      .mockImplementation(() => new Promise<never>((resolve) => { answer = resolve; }));
    const closed = vi.spyOn(CardanoClient.prototype, 'shutdown');

    const start = startService();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await shutdownAppContext();
    answer(PROTOCOL_PARAMS);
    await start;

    expect(readinessParts().context).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(crawlerMock.startCrawler).not.toHaveBeenCalled();
  });
});
