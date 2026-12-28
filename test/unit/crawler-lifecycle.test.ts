/**
 * CardanoCrawler lifecycle: start refusal, chain-sync wiring, pagination loop, frame
 * failure handover, persistBlock retries, poison-block latch, tryReorgRecovery fork
 * search and the crawler/index.ts singleton. cds + entity proxies are mocked.
 */

type Q = { _op: string; entity: string; where?: unknown; set?: unknown; entries?: unknown };
// vi.mock factories are hoisted above all statements — anything they capture
// must be hoisted too.
const { dbRun, fakeDb } = vi.hoisted(() => {
  const dbRun = vi.fn<(q: Q) => Promise<unknown>>();
  return { dbRun, fakeDb: { run: dbRun } };
});

vi.mock('@sap/cds', () => {
  const cdsMock = {
  log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  utils: { uuid: () => 'uuid' },
  tx: (fn: (db: typeof fakeDb) => unknown) => fn(fakeDb),
  ql: {
    SELECT: {
      one: {
        from: (entity: string) => ({
          where: (where: unknown) => ({ _op: 'SELECT.one', entity, where }),
          columns: () => ({ where: (where: unknown) => ({ _op: 'SELECT.one', entity, where }) }),
        }),
      },
      from: (entity: string) => ({
        columns: () => ({
          where: (where: unknown) => {
            const q = { _op: 'SELECT.many', entity, where };
            return { ...q, limit: (limit: number) => ({ ...q, limit }) };
          },
        }),
        where: (where: unknown) => ({ _op: 'SELECT.many', entity, where }),
      }),
      distinct: {
        from: (entity: string) => ({ columns: () => ({ where: (where: unknown) => ({ _op: 'SELECT.many', entity, where }) }) }),
      },
    },
    DELETE: { from: (entity: string) => ({ where: (where: unknown) => ({ _op: 'DELETE', entity, where }) }) },
    INSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'INSERT', entity, entries }) }) },
    UPDATE: { entity: (entity: string) => ({ set: (set: unknown) => ({ where: () => ({ _op: 'UPDATE', entity, set }) }) }) },
  },
};
  return { default: cdsMock, ...cdsMock };
});

vi.mock('../../srv/blockchain/asset-supply', () => ({
  assetSupplyHeight: vi.fn(async () => 0),
  computeAssetSupply: vi.fn(async () => undefined),
  undoAssetSupply: vi.fn(async () => undefined),
  lowerAssetSupplyHeight: vi.fn(async () => undefined),
}));
vi.mock('#cds-models/odatano/cardano', () => ({
  Blocks: 'odatano.cardano.Blocks',
  Transactions: 'odatano.cardano.Transactions',
  TransactionInputs: 'odatano.cardano.TransactionInputs',
  TransactionInputAssets: 'odatano.cardano.TransactionInputAssets',
  TransactionInputAssetCopies: 'odatano.cardano.TransactionInputAssetCopies',
  TransactionOutputs: 'odatano.cardano.TransactionOutputs',
  TransactionOutputAssets: 'odatano.cardano.TransactionOutputAssets',
  AddressTransactions: 'odatano.cardano.AddressTransactions',
  AddressUTxOs: 'odatano.cardano.AddressUTxOs',
  UTxOAssets: 'odatano.cardano.UTxOAssets',
  AssetHistory_: 'odatano.cardano.AssetHistory',
  TransactionMetadata_: 'odatano.cardano.TransactionMetadata',
  CardanoReorgLog: 'odatano.cardano.CardanoReorgLog',
  CardanoSyncState: 'odatano.cardano.CardanoSyncState',
  PoolEpochSnapshots: 'odatano.cardano.PoolEpochSnapshots',
  DrepEpochSnapshots: 'odatano.cardano.DrepEpochSnapshots',
  EpochLedgerSnapshots: 'odatano.cardano.EpochLedgerSnapshots',
  EpochParameters: 'odatano.cardano.EpochParameters',
  EpochStakeDistributions: 'odatano.cardano.EpochStakeDistributions',
  EpochPoolStakes: 'odatano.cardano.EpochPoolStakes',
  TransactionCertificates: 'odatano.cardano.TransactionCertificates',
  TransactionWithdrawals: 'odatano.cardano.TransactionWithdrawals', TransactionCredits: 'odatano.cardano.TransactionCredits',
}));

import type { Mock } from 'vitest';
import { CardanoCrawler, type CrawlerConfig } from '../../srv/blockchain/crawler/crawler';
import { startCrawler, stopCrawler, isCrawlerRunning, getCrawler, standbyDelayMs } from '../../srv/blockchain/crawler';
import type { ChainSyncCallbacks, ChainSyncHandle } from '../../srv/blockchain/backends/cardano-backend';
import type { BlockData } from '../../srv/utils/types';
import { ChainSyncClosedError, ChainSyncFrameError } from '../../srv/utils/errors';

const CONFIG: CrawlerConfig = {
  enabled: true, startSlot: 1000, startBlockHash: 'start'.padEnd(64, '0'), startHeight: 10,
  source: 'auto', batchSize: 5, confirmationDepth: 3, pollIntervalMs: 10,
  assetHistory: true, assetCatalogue: 'bare', assetEnrichRate: 2, epochSnapshots: false, certificates: false, utxoSet: false,
};

const CURSOR_ROW = {
  ID: 'SINGLETON', lastSlot: '4000', lastBlockHash: 'cursor'.padEnd(64, '0'), lastHeight: '40',
  network: 'preview', syncStatus: 'syncing', consecutiveErrors: '0', desiredRunning: true,
  leaseOwner: null, leaseUntil: null,
};

const block = (over: Partial<BlockData> = {}): BlockData => ({
  time: 1700000000, height: 41, hash: 'blk'.padEnd(64, '1'), slot: 4100, slotLeader: '',
  epoch: 3, epochSlot: 100, size: 100, txCount: 0, fees: '0', ...over,
});

const opsFor = (op: string) => dbRun.mock.calls.map(c => c[0]).filter(q => q._op === op);
const updatesWith = (pred: (set: Record<string, unknown>) => boolean) =>
  opsFor('UPDATE').filter(q => pred(q.set as Record<string, unknown>));

/** Default db behavior: the cursor row exists. */
function cursorExists() {
  const state: Record<string, unknown> = { ...CURSOR_ROW };
  dbRun.mockImplementation(async (q) => {
    if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...state };
    if (q._op === 'UPDATE' && q.entity.endsWith('CardanoSyncState')) {
      Object.assign(state, q.set as Record<string, unknown>);
      return 1;
    }
    return undefined;
  });
}

function makeCrawler(client: unknown, config: CrawlerConfig = CONFIG, indexer: unknown = { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn(), forgetCrawlEpochs: vi.fn(), reconcileRolledBackAssets: vi.fn() }) {
  const crawler = new CardanoCrawler(client as never, indexer as never, 'preview', config);
  // collapse retry/poll sleeps so loops run instantly
  vi.spyOn(crawler as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(undefined);
  return crawler;
}

/** Await until the fire-and-forget pipeline settles (bounded spin). */
async function settle(pred: () => boolean, max = 200) {
  for (let i = 0; i < max && !pred(); i++) await Promise.resolve();
}

beforeEach(() => {
  dbRun.mockReset();
  vi.restoreAllMocks();
  CardanoCrawler.resetPoisonMemory();
});

// ---------------------------------------------------------------------------
// start() guardrails
// ---------------------------------------------------------------------------

describe('CardanoCrawler.start', () => {
  it('keeps running=false when the initial cursor read fails', async () => {
    dbRun.mockRejectedValueOnce(new Error('database unavailable'));
    const crawler = makeCrawler({ getChainSyncBackend: vi.fn(), getPaginatingBackend: vi.fn() });

    await expect(crawler.start()).rejects.toThrow('database unavailable');
    expect(crawler.isRunning()).toBe(false);
  });

  it('rejects a persisted cursor from another Cardano network', async () => {
    dbRun.mockResolvedValueOnce({ ...CURSOR_ROW, network: 'mainnet' });
    const crawler = makeCrawler({ getChainSyncBackend: vi.fn(), getPaginatingBackend: vi.fn() });

    await expect(crawler.start()).rejects.toThrow(/network mismatch/i);
    expect(crawler.isRunning()).toBe(false);
  });

  it('refuses to start without a configured start block AND without an existing cursor', async () => {
    dbRun.mockImplementation(async (q) => {
      // fresh DB: ensureSyncStateSingleton finds nothing, INSERTs a row without lastBlockHash
      if (q._op === 'SELECT.one') return undefined;
      return undefined;
    });
    const client = { getChainSyncBackend: vi.fn(), getPaginatingBackend: vi.fn() };
    const crawler = makeCrawler(client, { ...CONFIG, startSlot: undefined, startBlockHash: undefined });

    await crawler.start();

    expect(crawler.isRunning()).toBe(false);
    expect(client.getChainSyncBackend).not.toHaveBeenCalled(); // pipeline never launched
  });

  it('is idempotent while running', async () => {
    cursorExists();
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() };
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await crawler.start(); // no second pipeline

    expect(openChainSync).toHaveBeenCalledTimes(1);
    await crawler.stop();
  });

  it("writes 'syncing' with the start, before any block is stored", async () => {
    cursorExists();
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() };
    const indexer = { configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null) };

    for (const leaseOwner of [undefined, 'owner-1']) {
      dbRun.mockClear();
      const crawler = new CardanoCrawler(client as never, indexer as never, 'preview', CONFIG, leaseOwner);
      await crawler.start();

      expect(updatesWith(s => s.syncStatus === 'syncing' && Object.keys(s).length === 1)).toHaveLength(1);
      expect(updatesWith(s => 'lastSlot' in s)).toEqual([]);
      await crawler.stop();
    }
  });

  it('leaves the status alone when the lease is refused', async () => {
    // pauseCrawler ran: the cluster is switched off
    dbRun.mockImplementation(async (q) => (q._op === 'SELECT.one' ? { ...CURSOR_ROW, desiredRunning: false, syncStatus: 'stopped' } : undefined));
    const client = { getChainSyncBackend: vi.fn(), getPaginatingBackend: vi.fn() };
    const crawler = new CardanoCrawler(client as never, {} as never, 'preview', CONFIG, 'owner-1');

    await crawler.start();

    expect(crawler.isRunning()).toBe(false);
    expect(opsFor('UPDATE')).toEqual([]);
    expect(client.getChainSyncBackend).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// UTxO set total at the start
// ---------------------------------------------------------------------------

describe('CardanoCrawler UTxO set total', () => {
  const ANCHOR = { slot: 100, hash: 'anchor'.padEnd(64, '0') };
  const sql = () => dbRun.mock.calls.map(c => c[0] as unknown).filter((q): q is string => typeof q === 'string');
  const overwrites = () => sql().filter(s => s.startsWith('UPDATE odatano_cardano_CardanoSyncState SET utxoSetLovelace'));
  const additions = () => updatesWith(s => 'utxoSetLovelace' in s).map(q => (q.set as Record<string, unknown>).utxoSetLovelace);

  /** A crawler on an active UTxO set whose stored total is `lovelace`. `drift` answers the check. */
  function setup(lovelace: string | null, drift: () => Promise<unknown>) {
    const state: Record<string, unknown> = {
      ...CURSOR_ROW, utxoSetStatus: 'active', utxoAnchorSlot: ANCHOR.slot, utxoAnchorHash: ANCHOR.hash,
      utxoAppliedSlot: CURSOR_ROW.lastSlot, utxoSetLovelace: lovelace,
    };
    dbRun.mockImplementation(async (q) => {
      if (typeof (q as unknown) === 'string') return (q as unknown as string).startsWith('SELECT') ? drift() : undefined;
      if (q._op === 'SELECT.one') return { ...state };
      return undefined;
    });
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() };
    const indexer = {
      configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(),
      getUtxoAnchor: vi.fn(() => ANCHOR), paymentCredentialsReady: vi.fn(async () => true),
    };
    return { crawler: makeCrawler(client, { ...CONFIG, utxoSet: true }, indexer), openChainSync };
  }

  it('opens the stream while the check still runs, then corrects the total by the difference', async () => {
    let answer: (rows: unknown) => void = () => undefined;
    const { crawler, openChainSync } = setup('5000', () => new Promise((resolve) => { answer = resolve; }));

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    expect(openChainSync).toHaveBeenCalledTimes(1);
    expect(overwrites()).toEqual([]);
    expect(additions()).toEqual([]);

    answer([{ drift: '-7' }]);
    await settle(() => additions().length > 0);

    expect(additions()).toEqual([{ '+=': -7 }]);
    expect(overwrites()).toEqual([]);
    await crawler.stop();
  });

  it('writes nothing when the total matches the address sums', async () => {
    const { crawler, openChainSync } = setup('5000', async () => [{ drift: '0' }]);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await crawler.stop();

    expect(sql().filter(s => s.startsWith('SELECT'))).toHaveLength(1);
    expect(additions()).toEqual([]);
  });

  it('computes a missing total before the stream opens and skips the check', async () => {
    const { crawler, openChainSync } = setup(null, async () => [{ drift: null }]);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await crawler.stop();

    expect(overwrites()).toHaveLength(1);
    expect(sql().filter(s => s.startsWith('SELECT'))).toEqual([]);
  });

  it('keeps crawling when the check fails', async () => {
    const { crawler, openChainSync } = setup('5000', async () => { throw new Error('statement timeout'); });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    expect(crawler.isRunning()).toBe(true);
    expect(updatesWith(s => s.syncStatus === 'error')).toEqual([]);
    await crawler.stop();
  });
});

// ---------------------------------------------------------------------------
// chain-sync path
// ---------------------------------------------------------------------------

describe('CardanoCrawler chain-sync path', () => {
  function chainSyncClient() {
    let callbacks: ChainSyncCallbacks | undefined;
    const close = vi.fn();
    const openChainSync = vi.fn(async (_from: unknown, cbs: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      callbacks = cbs;
      return { close };
    });
    return { client: { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() }, openChainSync, close, cbs: () => callbacks! };
  }

  it('resumes from the persisted cursor (not the configured start block)', async () => {
    cursorExists();
    const { client, openChainSync } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    // The cursor must be the FIRST candidate; the ancestors behind it are only the
    // fallback that lets a reorg we slept through resolve to a rollBackward.
    const points = openChainSync.mock.calls[0][0] as Array<{ slot: number; hash: string; height?: number }>;
    expect(Array.isArray(points)).toBe(true);
    expect(points[0]).toEqual({ slot: 4000, hash: CURSOR_ROW.lastBlockHash, height: 40 });
    await crawler.stop();
  });

  it('rollForward persists the block via indexBlockFull and advances the cursor with the tip', async () => {
    cursorExists();
    const indexBlockFull = vi.fn();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollForward(block(), [], { slot: 9000, hash: 'tip'.padEnd(64, '2'), height: 90 });

    expect(indexBlockFull).toHaveBeenCalledTimes(1);
    const advance = updatesWith(s => s.lastBlockHash === 'blk'.padEnd(64, '1'));
    expect(advance).toHaveLength(1);
    expect(advance[0].set).toMatchObject({ lastSlot: 4100, tipSlot: 9000, tipHeight: 90, syncStatus: 'syncing' });
    await crawler.stop();
  });

  it("marks the cursor 'synced' when the persisted block reaches the reported tip", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollForward(block({ slot: 9000, height: 90 }), [], { slot: 9000, hash: 't', height: 90 });

    expect(updatesWith(s => s.syncStatus === 'synced')).toHaveLength(1);
    await crawler.stop();
  });

  it('acknowledges the initial intersection rollBackward WITHOUT logging a reorg', async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    // Ogmios protocol handshake: rollBackward to exactly our cursor point
    await cbs().rollBackward({ slot: 4000, hash: CURSOR_ROW.lastBlockHash });

    expect(opsFor('INSERT')).toHaveLength(0); // no spurious CardanoReorgLog row
    expect(opsFor('DELETE')).toHaveLength(0);
    await crawler.stop();
  });

  it("writes 'synced' with the handshake when the node has no block beyond the cursor", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollBackward({ slot: 4000, hash: CURSOR_ROW.lastBlockHash }, { slot: 4000, hash: CURSOR_ROW.lastBlockHash, height: 40 });

    const synced = updatesWith(s => s.syncStatus === 'synced');
    expect(synced).toHaveLength(1);
    expect(synced[0].set).toEqual({ syncStatus: 'synced', tipSlot: 4000, tipHeight: 40 });
    expect(updatesWith(s => 'lastSlot' in s)).toEqual([]);
    await crawler.stop();
  });

  it("writes 'synced' with the handshake when the tip is within confirmationDepth of the cursor", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollBackward({ slot: 4000, hash: CURSOR_ROW.lastBlockHash }, { slot: 4200, hash: 't', height: 42 });

    const synced = updatesWith(s => s.syncStatus === 'synced');
    expect(synced).toHaveLength(1);
    expect(synced[0].set).toEqual({ syncStatus: 'synced', tipSlot: 4200, tipHeight: 42 });
    await crawler.stop();
  });

  it("leaves 'syncing' with the handshake when the tip is further than confirmationDepth ahead", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollBackward({ slot: 4000, hash: CURSOR_ROW.lastBlockHash }, { slot: 4400, hash: 't', height: 44 });

    expect(updatesWith(s => s.syncStatus === 'synced')).toEqual([]);
    await crawler.stop();
  });

  it('stops when the lease is gone at the handshake', async () => {
    const state: Record<string, unknown> = { ...CURSOR_ROW };
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one') return { ...state };
      if (q._op === 'UPDATE') Object.assign(state, q.set as Record<string, unknown>);
      return undefined;
    });
    const { client, openChainSync, cbs } = chainSyncClient();
    const indexer = { configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null) };
    const crawler = new CardanoCrawler(client as never, indexer as never, 'preview', CONFIG, 'owner-1');
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    // another instance took the lease: the renewal reads back a foreign owner
    dbRun.mockImplementation(async (q) => (q._op === 'SELECT.one' ? { ...state, leaseOwner: 'owner-2' } : undefined));
    await cbs().rollBackward({ slot: 4000, hash: CURSOR_ROW.lastBlockHash }, { slot: 4000, hash: CURSOR_ROW.lastBlockHash, height: 40 });

    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'synced')).toEqual([]);
    await crawler.stop();
  });

  it("counts a block within confirmationDepth of the tip as synced, one further behind as syncing", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollForward(block({ slot: 8700, height: 87 }), [], { slot: 9000, hash: 't', height: 90 });
    await cbs().rollForward(block({ slot: 8600, height: 86, hash: 'blk86'.padEnd(64, '1') }), [], { slot: 9000, hash: 't', height: 90 });

    expect(updatesWith(s => s.syncStatus === 'synced')).toHaveLength(1);
    expect(updatesWith(s => s.syncStatus === 'syncing').length).toBeGreaterThan(0);
    await crawler.stop();
  });

  it('treats a rollBackward to a DIFFERENT stored point as a real reorg', async () => {
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW };
      // the fork point is a block the crawl stored
      if (q._op === 'SELECT.one' && q.entity.endsWith('Blocks')) return { hash: 'fork'.padEnd(64, '9') };
      if (q._op === 'SELECT.many') return [];
      return undefined;
    });
    const { client, openChainSync, cbs } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().rollBackward({ slot: 3000, hash: 'fork'.padEnd(64, '9') });

    const reorgLog = opsFor('INSERT').filter(q => q.entity.endsWith('CardanoReorgLog'));
    expect(reorgLog).toHaveLength(1);
    await crawler.stop();
  });

  it("with source 'auto', crawls on pagination when chain-sync cannot be opened", async () => {
    cursorExists();
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => { throw new Error('node is replaying'); });
    const backend = { getBlockByHeight: vi.fn(), getNextBlocks: vi.fn().mockResolvedValue([]), getBlockTransactions: vi.fn().mockResolvedValue([]) };
    const client = {
      getChainSyncBackend: () => ({ openChainSync }),
      getPaginatingBackend: () => backend,
      recoverChainSyncBackend: vi.fn(async () => null),
      getLatestBlock: vi.fn().mockResolvedValue(block({ height: 100, slot: 10000, hash: 'tip'.padEnd(64, '3') })),
    };
    const crawler = makeCrawler(client);
    (crawler as unknown as { sleep: Mock }).sleep = vi.fn(async () => { void crawler.stop(); });

    await crawler.start();
    await settle(() => !crawler.isRunning(), 1000);

    expect(openChainSync).toHaveBeenCalledTimes(1);
    expect(backend.getNextBlocks).toHaveBeenCalled();
    expect(updatesWith(s => s.syncStatus === 'error')).toHaveLength(0);
  });

  it("records and halts with 'error' when the stream cannot resume (pipeline crash is not silent)", async () => {
    cursorExists();
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => { throw new Error('IntersectionNotFound'); });
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() };
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => !crawler.isRunning());
    await settle(() => updatesWith(s => s.syncStatus === 'error').length > 0);

    expect(crawler.isRunning()).toBe(false); // NOT a healthy-looking zombie
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
    expect(updatesWith(s => typeof s.lastError === 'string' && (s.lastError as string).includes('IntersectionNotFound')).length).toBe(1);
  });

  it("onError records the failure and stops with status 'error'", async () => {
    cursorExists();
    const { client, openChainSync, cbs, close } = chainSyncClient();
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    await cbs().onError!(new Error('stream died'));
    await settle(() => updatesWith(s => s.syncStatus === 'error').length > 0);

    expect(crawler.isRunning()).toBe(false);
    expect(close).toHaveBeenCalled(); // stream closed on stop
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
    expect(updatesWith(s => typeof s.lastError === 'string' && (s.lastError as string).includes('stream died')).length).toBe(1);
  });

  it('closes a socket that finished opening after stop() (no leak on the start/stop race)', async () => {
    cursorExists();
    const close = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => { await gate; return { close }; });
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() };
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    const stopP = crawler.stop(); // races the pending open (stop awaits the pipeline)
    release();                    // open resolves AFTER stop halted the crawler
    await stopP;                  // stop returns only after the pipeline closed the socket

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-flight chain-sync DB persist before stop resolves', async () => {
    cursorExists();
    const { client, openChainSync, cbs } = chainSyncClient();
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    const indexBlockFull = vi.fn(async () => persistGate);
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);

    const callback = cbs().rollForward(block(), []);
    await settle(() => indexBlockFull.mock.calls.length > 0);
    let stopped = false;
    const stopping = crawler.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);

    releasePersist();
    await callback;
    await stopping;
    expect(stopped).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// pagination path
// ---------------------------------------------------------------------------

describe('CardanoCrawler pagination path', () => {
  function paginationSetup(over: Partial<Record<string, Mock>> = {}) {
    const backend = {
      getBlockByHeight: vi.fn(),
      getNextBlocks: vi.fn().mockResolvedValue([]),
      getBlockTransactions: vi.fn().mockResolvedValue([]),
      ...over,
    };
    const client = {
      getChainSyncBackend: () => null,
      getPaginatingBackend: () => backend,
      getLatestBlock: vi.fn().mockResolvedValue(block({ height: 100, slot: 10000, hash: 'tip'.padEnd(64, '3') })),
    };
    return { backend, client };
  }

  it("stops with 'error' when neither chain-sync nor pagination backends exist", async () => {
    cursorExists();
    const client = { getChainSyncBackend: () => null, getPaginatingBackend: () => null };
    const crawler = makeCrawler(client);
    await crawler.start();
    await settle(() => !crawler.isRunning());
    await settle(() => updatesWith(s => s.syncStatus === 'error').length > 0);

    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
  });

  it("marks 'synced' and idles when the cursor is within confirmationDepth of the tip", async () => {
    // cursor at 98, tip 100, depth 3 → target 97 → synced
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW, lastHeight: '98' };
      return undefined;
    });
    const { client, backend } = paginationSetup();
    const crawler = makeCrawler(client);
    // stop after the first idle sleep so the loop exits
    (crawler as unknown as { sleep: Mock }).sleep = vi.fn(async () => { void crawler.stop(); }); // fire-and-forget: stop() awaits the pipeline, awaiting it from inside the pipeline's sleep would deadlock

    await crawler.start();
    await settle(() => !crawler.isRunning());

    expect(updatesWith(s => s.syncStatus === 'synced').length).toBeGreaterThan(0);
    expect(backend.getNextBlocks).not.toHaveBeenCalled();
  });

  it('persists each fetched block within the confirmation window and stays behind it', async () => {
    // stateful cursor: SELECT reflects the lastHeight written by advanceCursor
    let lastHeight = 40;
    let lastHash = CURSOR_ROW.lastBlockHash;
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) {
        return { ...CURSOR_ROW, lastHeight: String(lastHeight), lastBlockHash: lastHash };
      }
      if (q._op === 'UPDATE') {
        const set = q.set as Record<string, unknown>;
        if (set.lastHeight != null) { lastHeight = Number(set.lastHeight); lastHash = String(set.lastBlockHash); }
      }
      return undefined;
    });
    const indexBlockFull = vi.fn();
    const { client, backend } = paginationSetup({
      getNextBlocks: vi.fn()
        .mockResolvedValueOnce([
          block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }),
          block({ height: 42, hash: 'b42'.padEnd(64, '0'), slot: 4200 }),
          block({ height: 98, hash: 'b98'.padEnd(64, '0'), slot: 9800 }), // beyond target 97 → skipped
        ])
        .mockResolvedValue([]), // subsequent rounds: nothing new → idle sleep
    });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { sleep: Mock }).sleep = vi.fn(async () => { void crawler.stop(); }); // fire-and-forget: stop() awaits the pipeline, awaiting it from inside the pipeline's sleep would deadlock

    await crawler.start();
    await settle(() => !crawler.isRunning(), 1000);

    expect(backend.getNextBlocks).toHaveBeenCalledWith(CURSOR_ROW.lastBlockHash, CONFIG.batchSize, 40); // cursor height passed as anchor hint
    expect(backend.getBlockTransactions).toHaveBeenCalledTimes(2); // 41 + 42, NOT 98
    expect(indexBlockFull).toHaveBeenCalledTimes(2);
    expect(client.getLatestBlock).toHaveBeenCalledTimes(1); // tip cached while behind the target
  });

  it('records an error streak on repeated round failures and stops at the breaker threshold', async () => {
    let streak = 0;
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) {
        return { ...CURSOR_ROW, lastHeight: '40', consecutiveErrors: String(streak) };
      }
      if (q._op === 'UPDATE') {
        const set = (q as Q).set as Record<string, unknown>;
        if (typeof set.consecutiveErrors === 'number') streak = set.consecutiveErrors as number;
      }
      return undefined;
    });
    const { client, backend } = paginationSetup();
    (client.getLatestBlock as Mock).mockRejectedValue(new Error('backend down'));
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => !crawler.isRunning(), 3000);

    expect(crawler.isRunning()).toBe(false);
    expect(streak).toBeGreaterThanOrEqual(10); // MAX_CONSECUTIVE_ERRORS
    expect(backend.getBlockByHeight).not.toHaveBeenCalled(); // provider outage is not a reorg signal
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
  });

  it('runs fork recovery only for the explicit chain-point mismatch marker', async () => {
    cursorExists();
    const { client } = paginationSetup({
      getNextBlocks: vi.fn().mockRejectedValue(new Error('CHAIN_POINT_MISMATCH: orphaned cursor')),
    });
    const crawler = makeCrawler(client);
    const recovery = vi.spyOn(
      crawler as unknown as { tryReorgRecovery: (backend: unknown) => Promise<boolean> },
      'tryReorgRecovery',
    ).mockResolvedValue(false);
    (crawler as unknown as { sleep: Mock }).sleep.mockImplementation(async () => { void crawler.stop(); });

    await crawler.start();
    await settle(() => !crawler.isRunning(), 1000);

    expect(recovery).toHaveBeenCalledTimes(1);
  });

  it('runs fork recovery and stores nothing when a listed block names another parent than the cursor', async () => {
    cursorExists();
    const indexBlockFull = vi.fn();
    const { client } = paginationSetup({
      getNextBlocks: vi.fn().mockResolvedValue([
        block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100, previousHash: 'other'.padEnd(64, '0') }),
      ]),
    });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    const recovery = vi.spyOn(
      crawler as unknown as { tryReorgRecovery: (backend: unknown) => Promise<boolean> },
      'tryReorgRecovery',
    ).mockResolvedValue(false);
    (crawler as unknown as { sleep: Mock }).sleep.mockImplementation(async () => { void crawler.stop(); });

    await crawler.start();
    await settle(() => !crawler.isRunning(), 1000);

    expect(recovery).toHaveBeenCalledTimes(1);
    expect(indexBlockFull).not.toHaveBeenCalled();
  });

  it('stores a listed block whose parent is the cursor', async () => {
    cursorExists();
    const indexBlockFull = vi.fn();
    const { client } = paginationSetup({
      getNextBlocks: vi.fn()
        .mockResolvedValueOnce([block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100, previousHash: CURSOR_ROW.lastBlockHash })])
        .mockResolvedValue([]),
    });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { sleep: Mock }).sleep.mockImplementation(async () => { void crawler.stop(); });

    await crawler.start();
    await settle(() => !crawler.isRunning(), 1000);

    expect(indexBlockFull).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// persistBlock retries
// ---------------------------------------------------------------------------

describe('CardanoCrawler chain-sync frame failure', () => {
  /** A cursor whose lastHeight follows the writes, so a bounded pagination run can finish. */
  function statefulCursor(startHeight = 40) {
    let lastHeight = startHeight;
    let lastHash = CURSOR_ROW.lastBlockHash;
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) {
        return { ...CURSOR_ROW, lastHeight: String(lastHeight), lastBlockHash: lastHash };
      }
      if (q._op === 'UPDATE') {
        const set = q.set as Record<string, unknown>;
        if (set.lastHeight != null) { lastHeight = Number(set.lastHeight); lastHash = String(set.lastBlockHash); }
      }
      return undefined;
    });
  }

  /** Both sources available — the shape an 'auto' deployment actually has. */
  function hybridClient(over: Partial<Record<string, Mock>> = {}) {
    let callbacks: ChainSyncCallbacks | undefined;
    const close = vi.fn();
    const openChainSync = vi.fn(async (_from: unknown, cbs: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      callbacks = cbs;
      return { close };
    });
    const backend = {
      getBlockByHeight: vi.fn(),
      getNextBlocks: vi.fn().mockResolvedValue([]),
      getBlockTransactions: vi.fn().mockResolvedValue([]),
      ...over,
    };
    const client = {
      getChainSyncBackend: () => ({ openChainSync }),
      getPaginatingBackend: () => backend,
      getLatestBlock: vi.fn().mockResolvedValue(block({ height: 100, slot: 10000, hash: 'tip'.padEnd(64, '3') })),
    };
    return { client, backend, openChainSync, close, cbs: () => callbacks! };
  }

  const frameError = (height: number | null = 41) =>
    new ChainSyncFrameError(height, height === null ? null : 'b41'.padEnd(64, '0'), 'Maximum call stack size exceeded');

  it('walks past the unusable block on pagination and hands back to chain-sync', async () => {
    statefulCursor();
    const indexBlockFull = vi.fn();
    const { client, openChainSync, close, cbs } = hybridClient({
      getNextBlocks: vi.fn()
        .mockResolvedValueOnce([
          block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }),
          block({ height: 42, hash: 'b42'.padEnd(64, '0'), slot: 4200 }),
        ])
        .mockResolvedValue([]),
    });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(frameError());
    await settle(() => openChainSync.mock.calls.length > 1, 2000);

    expect(close).toHaveBeenCalled();                 // the stream goes, the crawler stays
    expect(indexBlockFull).toHaveBeenCalledTimes(2);  // 41 and 42 came over HTTP instead
    expect(openChainSync).toHaveBeenCalledTimes(2);   // and chain-sync took over again
    expect(crawler.isRunning()).toBe(true);
    await crawler.stop();
  });

  it('records the failure so lastError names the block instead of leaving it blank', async () => {
    statefulCursor();
    const { client, openChainSync, cbs } = hybridClient({
      getNextBlocks: vi.fn()
        .mockResolvedValueOnce([block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }),
                                block({ height: 42, hash: 'b42'.padEnd(64, '0'), slot: 4200 })])
        .mockResolvedValue([]),
    });
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(frameError());
    await settle(() => openChainSync.mock.calls.length > 1, 2000);

    // lastError must name the block, not stay empty
    expect(updatesWith(s => typeof s.lastError === 'string' && s.lastError.includes('41')).length)
      .toBeGreaterThan(0);
    await crawler.stop();
  });

  it("halts instead of degrading when the operator pinned the source to 'ogmios'", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = hybridClient();
    const crawler = makeCrawler(client, { ...CONFIG, source: 'ogmios' });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(frameError());
    await settle(() => !crawler.isRunning() && updatesWith(s => s.syncStatus === 'error').length > 0, 2000);

    // 'ogmios' means chain-sync only — degrading to the weaker pagination reorg handling
    // behind the operator's back would defeat the setting
    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
    expect(openChainSync).toHaveBeenCalledTimes(1);
  });

  it('halts when no paginating backend can fetch the block instead', async () => {
    cursorExists();
    let callbacks: ChainSyncCallbacks | undefined;
    const openChainSync = vi.fn(async (_f: unknown, cbs: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      callbacks = cbs;
      return { close: vi.fn() };
    });
    const client = { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: () => null };
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await callbacks!.onError!(frameError());
    await settle(() => !crawler.isRunning() && updatesWith(s => s.syncStatus === 'error').length > 0, 2000);

    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
  });

  const socketClosed = () => new ChainSyncClosedError('Ogmios chain-sync socket closed unexpectedly (code 1006: no reason supplied)', 'ogmios');

  it('fetches the next block over pagination when the server closes the stream before delivering it', async () => {
    statefulCursor();
    const indexBlockFull = vi.fn();
    const getNextBlocks = vi.fn()
      .mockResolvedValueOnce([block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }),
                              block({ height: 42, hash: 'b42'.padEnd(64, '0'), slot: 4200 })])
      .mockResolvedValue([]);
    const { client, openChainSync, close, cbs } = hybridClient({ getNextBlocks });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(socketClosed()); // no block delivered on this stream
    await settle(() => openChainSync.mock.calls.length > 1, 2000);

    expect(close).toHaveBeenCalled();
    expect(indexBlockFull).toHaveBeenCalledTimes(2);   // 41 (and the one after) came over HTTP
    expect(openChainSync).toHaveBeenCalledTimes(2);    // then chain-sync again
    expect(crawler.isRunning()).toBe(true);
    // lastError names the block the stream could not deliver
    expect(updatesWith(s => typeof s.lastError === 'string' && s.lastError.includes('block 41')).length).toBeGreaterThan(0);
    await crawler.stop();
  });

  it('reopens chain-sync without pagination when the stream closes after delivering blocks', async () => {
    statefulCursor();
    const getNextBlocks = vi.fn().mockResolvedValue([]);
    const { client, openChainSync, cbs } = hybridClient({ getNextBlocks });
    const crawler = makeCrawler(client, CONFIG, { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().rollForward(block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }), [], { slot: 9000, hash: 't'.padEnd(64, '9'), height: 90 });
    await cbs().onError!(socketClosed());
    await settle(() => openChainSync.mock.calls.length > 1, 2000);

    expect(openChainSync).toHaveBeenCalledTimes(2);
    expect(getNextBlocks).not.toHaveBeenCalled();
    expect(crawler.isRunning()).toBe(true);
    await crawler.stop();
  });

  describe('a stream that goes silent', () => {
    const idle = CardanoCrawler as unknown as { CHAIN_SYNC_IDLE_MS: number };
    const standard = idle.CHAIN_SYNC_IDLE_MS;
    const mocks = () => ({ indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    const tip = { slot: 9000, hash: 't'.padEnd(64, '9'), height: 90 };

    // settle() spins microtasks only, so these cases wait in real time for the timer
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    beforeEach(() => { idle.CHAIN_SYNC_IDLE_MS = 200; });
    afterEach(() => { idle.CHAIN_SYNC_IDLE_MS = standard; });

    it('waits five minutes by default', () => {
      expect(standard).toBe(5 * 60 * 1000);
    });

    it('is closed and reopened at the cursor, without pagination and without an error', async () => {
      statefulCursor();
      const getNextBlocks = vi.fn().mockResolvedValue([]);
      const { client, openChainSync, close } = hybridClient({ getNextBlocks });
      const crawler = makeCrawler(client, CONFIG, mocks());

      await crawler.start();
      await settle(() => openChainSync.mock.calls.length > 0);
      await wait(450);
      await settle(() => openChainSync.mock.calls.length > 1, 2000);

      expect(openChainSync.mock.calls.length).toBeGreaterThan(1);
      expect(close).toHaveBeenCalled();
      expect(getNextBlocks).not.toHaveBeenCalled();
      expect(crawler.isRunning()).toBe(true);
      expect(updatesWith(s => s.syncStatus === 'error')).toEqual([]);
      await crawler.stop();
    });

    it('stays open while frames keep arriving', async () => {
      statefulCursor();
      const { client, openChainSync, cbs } = hybridClient({ getNextBlocks: vi.fn().mockResolvedValue([]) });
      const crawler = makeCrawler(client, CONFIG, mocks());

      await crawler.start();
      await settle(() => openChainSync.mock.calls.length > 0);
      for (let height = 41; height <= 45; height++) {
        await cbs().rollForward(block({ height, hash: `b${height}`.padEnd(64, '0'), slot: height * 100 }), [], tip);
        await wait(40);
      }

      expect(openChainSync).toHaveBeenCalledTimes(1);
      await crawler.stop();
    });

    it('does not fire once the crawler stopped', async () => {
      statefulCursor();
      const { client, openChainSync } = hybridClient({ getNextBlocks: vi.fn().mockResolvedValue([]) });
      const crawler = makeCrawler(client, CONFIG, mocks());

      await crawler.start();
      await settle(() => openChainSync.mock.calls.length > 0);
      await crawler.stop();
      await wait(450);

      expect(openChainSync).toHaveBeenCalledTimes(1);
    });
  });

  it("still halts on a closed stream without progress when the source is pinned to 'ogmios'", async () => {
    cursorExists();
    const { client, openChainSync, cbs } = hybridClient();
    const crawler = makeCrawler(client, { ...CONFIG, source: 'ogmios' });

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(socketClosed());
    await settle(() => !crawler.isRunning() && updatesWith(s => s.syncStatus === 'error').length > 0, 2000);

    expect(crawler.isRunning()).toBe(false);
    expect(openChainSync).toHaveBeenCalledTimes(1);
  });

  it('halts when the frame was too broken to even name a block', async () => {
    cursorExists();
    const { client, openChainSync, cbs } = hybridClient();
    const crawler = makeCrawler(client);

    await crawler.start();
    await settle(() => openChainSync.mock.calls.length > 0);
    await cbs().onError!(frameError(null)); // no height → nothing to walk to
    await settle(() => !crawler.isRunning() && updatesWith(s => s.syncStatus === 'error').length > 0, 2000);

    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// pagination-only start: chain-sync backend not usable yet (node still replaying)
// ---------------------------------------------------------------------------

describe('CardanoCrawler pagination-only start', () => {
  const RETRY_MS = 30_000; // CardanoCrawler.CHAIN_SYNC_RETRY_MS
  const stubIndexer = () => ({ indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
  // The REAL sleep on the fake clock (makeCrawler collapses it, which turns the idle loop
  // into a hot spin that never lets the fake timers advance). Poll every second.
  const POLLING: CrawlerConfig = { ...CONFIG, pollIntervalMs: 1000 };
  const idleCrawler = (client: unknown, config: CrawlerConfig = POLLING, indexer: unknown = stubIndexer()) =>
    new CardanoCrawler(client as never, indexer as never, 'preview', config);

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Ogmios failed its startup init; the lazy retry makes it usable later. */
  function lateChainSyncClient() {
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
    const chainSync = { openChainSync };
    let usable: typeof chainSync | null = null;
    const backend = {
      getBlockByHeight: vi.fn(),
      getNextBlocks: vi.fn().mockResolvedValue([]),
      getBlockTransactions: vi.fn().mockResolvedValue([]),
    };
    const client = {
      getChainSyncBackend: vi.fn(() => usable),
      recoverChainSyncBackend: vi.fn<() => Promise<typeof chainSync | null>>(async () => { usable = chainSync; return chainSync; }),
      getPaginatingBackend: () => backend,
      getLatestBlock: vi.fn().mockResolvedValue(block({ height: 100, slot: 10000, hash: 'tip'.padEnd(64, '3') })),
    };
    return { client, backend, openChainSync };
  }

  it('crawls on pagination meanwhile and hands over to chain-sync once its init succeeds', async () => {
    cursorExists();
    const { client, backend, openChainSync } = lateChainSyncClient();
    const crawler = idleCrawler(client);

    await crawler.start();
    await settle(() => backend.getNextBlocks.mock.calls.length > 0);
    expect(crawler.getActiveSource()).toBe('pagination');
    // the startup init has only just failed — the first retry waits a full interval
    expect(client.recoverChainSyncBackend).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await settle(() => openChainSync.mock.calls.length > 0, 50_000);

    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(1);
    expect(openChainSync).toHaveBeenCalledTimes(1); // the ingest loop reopened chain-sync
    expect(crawler.getActiveSource()).toBe('chain-sync');
    expect(crawler.isRunning()).toBe(true);
    await crawler.stop();
    expect(crawler.getActiveSource()).toBeNull();
  });

  it('retries on its own clock — an hour-long poll sleep does not delay the handover', async () => {
    // cursor within confirmationDepth of the tip → 'synced' → the loop sleeps pollIntervalMs
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW, lastHeight: '98' };
      return undefined;
    });
    const { client, openChainSync } = lateChainSyncClient();
    const crawler = idleCrawler(client, { ...CONFIG, pollIntervalMs: 3_600_000 });

    await crawler.start();
    await settle(() => updatesWith(s => s.syncStatus === 'synced').length > 0);
    expect(crawler.getActiveSource()).toBe('pagination');

    await vi.advanceTimersByTimeAsync(RETRY_MS); // one retry interval, not one poll interval
    await settle(() => openChainSync.mock.calls.length > 0, 50_000);

    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(1);
    expect(openChainSync).toHaveBeenCalledTimes(1);
    expect(crawler.getActiveSource()).toBe('chain-sync');
    await crawler.stop();
  });

  it('does not sleep a full poll interval when the retry succeeded while the round was fetching', async () => {
    // cursor 98 → 'synced' after the tip fetch; the tip fetch is held while the probe fires
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW, lastHeight: '98' };
      return undefined;
    });
    const { client, openChainSync } = lateChainSyncClient();
    let releaseTip!: (b: BlockData) => void;
    client.getLatestBlock.mockReturnValueOnce(new Promise<BlockData>((resolve) => { releaseTip = resolve; }));
    const crawler = idleCrawler(client, { ...CONFIG, pollIntervalMs: 3_600_000 });

    await crawler.start();
    await settle(() => client.getLatestBlock.mock.calls.length > 0, 50_000);
    await vi.advanceTimersByTimeAsync(RETRY_MS); // recovered while no sleep is pending — nothing to wake
    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(1);

    releaseTip(block({ height: 100, slot: 10000, hash: 'tip'.padEnd(64, '3') }));
    await settle(() => openChainSync.mock.calls.length > 0, 50_000); // no clock advance: the poll pause was skipped

    expect(openChainSync).toHaveBeenCalledTimes(1);
    expect(crawler.getActiveSource()).toBe('chain-sync');
    await crawler.stop();
  });

  it('finishes the block in flight and leaves the rest of the batch to chain-sync', async () => {
    // stateful cursor: SELECT reflects the lastHeight written by advanceCursor
    let lastHeight = 40;
    let lastHash = CURSOR_ROW.lastBlockHash;
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) {
        return { ...CURSOR_ROW, lastHeight: String(lastHeight), lastBlockHash: lastHash };
      }
      if (q._op === 'UPDATE') {
        const set = q.set as Record<string, unknown>;
        if (set.lastHeight != null) { lastHeight = Number(set.lastHeight); lastHash = String(set.lastBlockHash); }
      }
      return undefined;
    });
    const { client, backend, openChainSync } = lateChainSyncClient();
    backend.getNextBlocks
      .mockResolvedValueOnce([
        block({ height: 41, hash: 'b41'.padEnd(64, '0'), slot: 4100 }),
        block({ height: 42, hash: 'b42'.padEnd(64, '0'), slot: 4200 }),
        block({ height: 43, hash: 'b43'.padEnd(64, '0'), slot: 4300 }),
      ])
      .mockResolvedValue([]);
    // block 41 is held in flight while the retry succeeds
    let releaseBlock!: () => void;
    const blockWritten = new Promise<void>((resolve) => { releaseBlock = resolve; });
    const indexBlockFull = vi.fn(async () => { await blockWritten; });
    const crawler = idleCrawler(client, POLLING, { ...stubIndexer(), indexBlockFull });

    await crawler.start();
    await settle(() => indexBlockFull.mock.calls.length > 0, 50_000);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(1);
    expect(openChainSync).not.toHaveBeenCalled(); // never mid-block

    releaseBlock();
    await settle(() => openChainSync.mock.calls.length > 0, 50_000);

    expect(indexBlockFull).toHaveBeenCalledTimes(1); // 41 completed; 42 + 43 are streamed instead
    expect(backend.getBlockTransactions).toHaveBeenCalledTimes(1);
    expect(openChainSync).toHaveBeenCalledTimes(1);
    expect(crawler.getActiveSource()).toBe('chain-sync');
    await crawler.stop();
  });

  it('stays on pagination, probing once per interval, while the init keeps failing', async () => {
    cursorExists();
    const { client, backend, openChainSync } = lateChainSyncClient();
    client.recoverChainSyncBackend.mockResolvedValue(null);
    const crawler = idleCrawler(client);

    await crawler.start();
    await settle(() => backend.getNextBlocks.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(client.recoverChainSyncBackend).toHaveBeenCalledTimes(2); // one per interval, rescheduled after each failure

    expect(openChainSync).not.toHaveBeenCalled();
    expect(crawler.getActiveSource()).toBe('pagination');
    expect(crawler.isRunning()).toBe(true);
    await crawler.stop();
  });

  it("never retries chain-sync when the operator pinned the source to 'pagination'", async () => {
    cursorExists();
    const { client, backend } = lateChainSyncClient();
    const crawler = idleCrawler(client, { ...POLLING, source: 'pagination' });

    await crawler.start();
    await settle(() => backend.getNextBlocks.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(2 * RETRY_MS);

    expect(client.recoverChainSyncBackend).not.toHaveBeenCalled();
    expect(crawler.getActiveSource()).toBe('pagination');
    await crawler.stop();
  });
});

describe('CardanoCrawler.persistBlock', () => {
  it('rejects a partial backend transaction list without advancing the cursor', async () => {
    cursorExists();
    const indexBlockFull = vi.fn();
    const crawler = makeCrawler({}, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { running: boolean }).running = true;

    await expect((crawler as unknown as { persistBlock: (b: BlockData, t: unknown[]) => Promise<boolean> })
      .persistBlock(block({ txCount: 2 }), [{}])).rejects.toThrow('returned 1/2 transactions');

    expect(indexBlockFull).not.toHaveBeenCalled();
    expect(updatesWith(s => s.lastBlockHash != null)).toHaveLength(0);
  });
  it('retries a transient failure and succeeds without stopping', async () => {
    cursorExists();
    const indexBlockFull = vi.fn()
      .mockRejectedValueOnce(new Error('SQLITE_BUSY'))
      .mockResolvedValueOnce(undefined);
    const crawler = makeCrawler({ getChainSyncBackend: () => null, getPaginatingBackend: () => null }, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { running: boolean }).running = true;

    const ok = await (crawler as unknown as { persistBlock: (b: BlockData, t: unknown[]) => Promise<boolean> })
      .persistBlock(block(), []);

    expect(ok).toBe(true);
    expect(indexBlockFull).toHaveBeenCalledTimes(2);
    expect(crawler.isRunning()).toBe(true); // breaker NOT tripped by one transient error
  });

  it("stops with 'error' only after exhausting the bounded retries", async () => {
    cursorExists();
    const indexBlockFull = vi.fn().mockRejectedValue(new Error('disk full'));
    const crawler = makeCrawler({ getChainSyncBackend: () => null, getPaginatingBackend: () => null }, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { running: boolean }).running = true;

    const ok = await (crawler as unknown as { persistBlock: (b: BlockData, t: unknown[]) => Promise<boolean> })
      .persistBlock(block(), []);

    expect(ok).toBe(false);
    expect(indexBlockFull).toHaveBeenCalledTimes(3); // PERSIST_RETRIES
    expect(crawler.isRunning()).toBe(false);
    expect(updatesWith(s => s.syncStatus === 'error').length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// poison block: the same block failing across restarts with an error that is
// deterministic for its data (PostgreSQL rejecting a value) latches the crawler off
// ---------------------------------------------------------------------------

describe('CardanoCrawler poison block', () => {
  const persist = (crawler: CardanoCrawler, b: BlockData) =>
    (crawler as unknown as { persistBlock: (b: BlockData, t: unknown[]) => Promise<boolean> }).persistBlock(b, []);
  const poisonUpdates = () =>
    updatesWith(s => typeof s.lastError === 'string' && s.lastError.startsWith('poison block'));

  function failingCrawler(err: Error = new Error('unsupported Unicode escape sequence')) {
    const indexBlockFull = vi.fn().mockRejectedValue(err);
    const crawler = makeCrawler({ getChainSyncBackend: () => null, getPaginatingBackend: () => null }, CONFIG, { indexBlockFull, prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (crawler as unknown as { running: boolean }).running = true;
    return crawler;
  }

  it('never latches on transient failures, however often the same block fails', async () => {
    // A DB outage, a statement timeout or an exhausted pool fails the same block on
    // every restart too — but a restart fixes those (halt() contract: no latch).
    cursorExists();
    for (let i = 0; i < 12; i++) {
      expect(await persist(failingCrawler(new Error('connect ETIMEDOUT 10.0.0.5:5432')), block())).toBe(false);
    }
    expect(updatesWith(s => s.desiredRunning === false)).toHaveLength(0);
    expect(poisonUpdates()).toHaveLength(0);
  });

  it.each([
    ['PostgreSQL bigint overflow', new Error('value "17802948329108123211" is out of range for type bigint')],
    ['HANA value too large', new Error('inserted value too large for column: assetName')],
    ['mapper RangeError', new RangeError('The number 1e+21 cannot be converted to a BigInt because it is not an integer')],
  ])('counts %s as deterministic for the block', async (_name, err) => {
    cursorExists();
    for (let i = 0; i < 5; i++) await persist(failingCrawler(err), block());
    expect(poisonUpdates().length).toBeGreaterThan(0);
  });

  it('keeps the memory when the latch cannot be written and retries after the next restart', async () => {
    cursorExists();
    const base = dbRun.getMockImplementation()!;
    let latchWrites = 0;
    dbRun.mockImplementation(async (q) => {
      const set = q.set as Record<string, unknown> | undefined;
      if (q._op === 'UPDATE' && typeof set?.lastError === 'string' && set.lastError.startsWith('poison block') && ++latchWrites === 1) {
        throw new Error('connection reset'); // DB blip exactly when the latch is written
      }
      return base(q);
    });
    for (let i = 0; i < 6; i++) await persist(failingCrawler(), block());
    expect(poisonUpdates().map(q => String((q.set as Record<string, unknown>).lastError))).toEqual([
      expect.stringContaining('failed 5x'),
      expect.stringContaining('failed 6x'), // count continued, not restarted from 1
    ]);
  });

  it('does NOT latch on the first failures (a restart may still fix a transient cause)', async () => {
    cursorExists();
    for (let i = 0; i < 4; i++) {
      expect(await persist(failingCrawler(), block())).toBe(false); // each call = one crawler restart
    }
    expect(updatesWith(s => s.desiredRunning === false)).toHaveLength(0);
    expect(updatesWith(s => typeof s.lastError === 'string' && s.lastError.startsWith('poison block'))).toHaveLength(0);
  });

  it('latches the crawler off after the threshold and names the block in lastError', async () => {
    cursorExists();
    for (let i = 0; i < 5; i++) await persist(failingCrawler(), block());
    expect(updatesWith(s => s.desiredRunning === false).length).toBeGreaterThan(0);
    const poison = updatesWith(s => typeof s.lastError === 'string' && s.lastError.startsWith('poison block'));
    expect(poison.length).toBeGreaterThan(0);
    expect(String(poison[0].set && (poison[0].set as Record<string, unknown>).lastError)).toContain('blk'.padEnd(64, '1'));
    expect(String((poison[0].set as Record<string, unknown>).lastError)).toContain('unsupported Unicode escape sequence');
  });

  it('resets the count when a different block fails or the block finally persists', async () => {
    cursorExists();
    for (let i = 0; i < 3; i++) await persist(failingCrawler(), block());
    await persist(failingCrawler(), block({ hash: 'other'.padEnd(64, '2') })); // different hash → count restarts at 1
    for (let i = 0; i < 3; i++) await persist(failingCrawler(), block());
    expect(updatesWith(s => s.desiredRunning === false)).toHaveLength(0);

    // success clears the memory: 4 more failures afterwards do not latch either
    const ok = makeCrawler({ getChainSyncBackend: () => null, getPaginatingBackend: () => null }, CONFIG, { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() });
    (ok as unknown as { running: boolean }).running = true;
    expect(await persist(ok, block())).toBe(true);
    for (let i = 0; i < 4; i++) await persist(failingCrawler(), block());
    expect(updatesWith(s => s.desiredRunning === false)).toHaveLength(0);
  });
});

describe('standby backoff', () => {
  it('keeps the 5 s cadence for a healthy standby and backs off exponentially on an error streak', () => {
    expect(standbyDelayMs(0)).toBe(5_000);
    expect(standbyDelayMs(1)).toBe(5_000);
    expect(standbyDelayMs(2)).toBe(10_000);
    expect(standbyDelayMs(3)).toBe(20_000);
    expect(standbyDelayMs(6)).toBe(160_000);
    expect(standbyDelayMs(7)).toBe(300_000); // capped at 5 min
    expect(standbyDelayMs(82)).toBe(300_000);
    expect(standbyDelayMs(Number.NaN)).toBe(5_000);
  });
});

// ---------------------------------------------------------------------------
// pagination reorg recovery
// ---------------------------------------------------------------------------

describe('CardanoCrawler.tryReorgRecovery', () => {
  it('aborts the fork scan after the first unavailable height', async () => {
    cursorExists();
    const backend = { getBlockByHeight: vi.fn().mockRejectedValue(new Error('provider down')) };
    const crawler = makeCrawler({});
    (crawler as unknown as { running: boolean }).running = true;

    const recovered = await (crawler as unknown as { tryReorgRecovery: (b: unknown) => Promise<boolean> })
      .tryReorgRecovery(backend);

    expect(recovered).toBe(false);
    expect(backend.getBlockByHeight).toHaveBeenCalledTimes(1);
  });

  it('cancels a hanging fork-scan request when stopped', async () => {
    cursorExists();
    const backend = { getBlockByHeight: vi.fn(() => new Promise<BlockData>(() => undefined)) };
    const crawler = makeCrawler({});
    (crawler as unknown as { running: boolean }).running = true;

    const recovery = (crawler as unknown as { tryReorgRecovery: (b: unknown) => Promise<boolean> })
      .tryReorgRecovery(backend);
    await settle(() => backend.getBlockByHeight.mock.calls.length > 0);
    await crawler.stop();

    await expect(recovery).resolves.toBe(false);
  });

  it('returns false (transient) when the stored tip still matches on-chain', async () => {
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW, lastHeight: '40' };
      if (q._op === 'SELECT.one' && q.entity.endsWith('Blocks')) return { hash: 'match'.padEnd(64, '4') };
      return undefined;
    });
    const backend = { getBlockByHeight: vi.fn().mockResolvedValue(block({ height: 40, hash: 'match'.padEnd(64, '4') })) };
    const crawler = makeCrawler({});
    (crawler as unknown as { running: boolean }).running = true;

    const recovered = await (crawler as unknown as { tryReorgRecovery: (b: unknown) => Promise<boolean> })
      .tryReorgRecovery(backend);

    expect(recovered).toBe(false);
  });

  it('walks back to the fork point and hands it to handleReorg', async () => {
    dbRun.mockImplementation(async (q) => {
      if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...CURSOR_ROW, lastHeight: '40' };
      if (q._op === 'SELECT.one' && q.entity.endsWith('Blocks')) {
        const h = (q.where as { height: number }).height;
        // heights 40 (orphaned) mismatches; 39 matches on-chain
        return { hash: h === 39 ? 'agree'.padEnd(64, '5') : 'orphan'.padEnd(64, '6') };
      }
      return undefined;
    });
    const backend = {
      getBlockByHeight: vi.fn(async (h: number) =>
        block({ height: h, hash: h === 39 ? 'agree'.padEnd(64, '5') : 'chain'.padEnd(64, '7'), slot: h * 100 })),
    };
    const crawler = makeCrawler({});
    (crawler as unknown as { running: boolean }).running = true;
    const handleReorg = vi.spyOn(crawler as unknown as { handleReorg: (p: unknown) => Promise<void> }, 'handleReorg')
      .mockResolvedValue(undefined);

    const recovered = await (crawler as unknown as { tryReorgRecovery: (b: unknown) => Promise<boolean> })
      .tryReorgRecovery(backend);

    expect(recovered).toBe(true);
    expect(handleReorg).toHaveBeenCalledWith({ slot: 3900, hash: 'agree'.padEnd(64, '5'), height: 39 });
  });
});

// ---------------------------------------------------------------------------
// module singleton (crawler/index.ts)
// ---------------------------------------------------------------------------

describe('crawler singleton lifecycle', () => {
  it('startCrawler is idempotent while running; stopCrawler clears the instance', async () => {
    cursorExists();
    const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
    const deps = {
      client: { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() },
      indexer: { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() },
      network: 'preview',
      config: CONFIG,
    };

    await startCrawler(deps as never);
    await settle(() => openChainSync.mock.calls.length > 0);
    expect(isCrawlerRunning()).toBe(true);
    const first = getCrawler();

    await startCrawler(deps as never); // no-op while running
    expect(getCrawler()).toBe(first);
    expect(openChainSync).toHaveBeenCalledTimes(1);

    await stopCrawler();
    expect(isCrawlerRunning()).toBe(false);
    expect(getCrawler()).toBeNull();
  });

  it('a healthy leader\'s standby tick ignores the shared error streak (no backoff, no restart)', async () => {
    vi.useFakeTimers();
    try {
      // Cursor carries a long streak (e.g. Ogmios reconnects) while the leader still runs.
      const state: Record<string, unknown> = { ...CURSOR_ROW, consecutiveErrors: '8' };
      dbRun.mockImplementation(async (q) => {
        if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...state };
        if (q._op === 'UPDATE' && q.entity.endsWith('CardanoSyncState')) { Object.assign(state, q.set as Record<string, unknown>); return 1; }
        return undefined;
      });
      const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
      const deps = {
        client: { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() },
        indexer: { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() },
        network: 'preview',
        config: CONFIG,
      };
      await startCrawler(deps as never);
      await settle(() => openChainSync.mock.calls.length > 0);
      const timers = vi.spyOn(globalThis, 'setTimeout');

      await vi.advanceTimersByTimeAsync(5_000); // standby tick on the running leader
      await settle(() => timers.mock.calls.some(c => c[1] === 5_000));

      expect(openChainSync).toHaveBeenCalledTimes(1);
      expect(timers.mock.calls.some(c => c[1] === 300_000)).toBe(false);
      await stopCrawler();
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off from the cursor streak only after the local crawler halted with an error', async () => {
    vi.useFakeTimers();
    try {
      const state: Record<string, unknown> = { ...CURSOR_ROW, consecutiveErrors: '8' };
      dbRun.mockImplementation(async (q) => {
        if (q._op === 'SELECT.one' && q.entity.endsWith('CardanoSyncState')) return { ...state };
        if (q._op === 'UPDATE' && q.entity.endsWith('CardanoSyncState')) { Object.assign(state, q.set as Record<string, unknown>); return 1; }
        return undefined;
      });
      const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
      const deps = {
        client: { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() },
        indexer: { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() },
        network: 'preview',
        config: CONFIG,
      };
      await startCrawler(deps as never);
      await settle(() => openChainSync.mock.calls.length > 0);
      const failed = getCrawler()!;
      await (failed as unknown as { halt: (s: string) => Promise<void> }).halt('error'); // e.g. persist failure
      expect(failed.haltedWithError()).toBe(true);
      const timers = vi.spyOn(globalThis, 'setTimeout');

      await vi.advanceTimersByTimeAsync(5_000); // tick sees the local failure → restart + backoff
      await settle(() => timers.mock.calls.some(c => c[1] === 300_000));

      expect(openChainSync).toHaveBeenCalledTimes(2); // restarted once…
      expect(timers.mock.calls.some(c => c[1] === 300_000)).toBe(true); // …next attempt in 5 min (streak 8)
      await stopCrawler();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restart from a standby timer callback invalidated by stopCrawler', async () => {
    vi.useFakeTimers();
    try {
      cursorExists();
      const openChainSync = vi.fn(async (): Promise<ChainSyncHandle> => ({ close: vi.fn() }));
      const deps = {
        client: { getChainSyncBackend: () => ({ openChainSync }), getPaginatingBackend: vi.fn() },
        indexer: { indexBlockFull: vi.fn(), prefetchCrawlEpoch: vi.fn(), configureCrawlCoverage: vi.fn(), stopAssetEnrichment: vi.fn(), setUtxoAnchor: vi.fn(), getUtxoAnchor: vi.fn(() => null), takeLedgerInvalidation: vi.fn(() => null), confirmBlockCommit: vi.fn() },
        network: 'preview',
        config: CONFIG,
      };
      await startCrawler(deps as never);
      await settle(() => openChainSync.mock.calls.length > 0);

      vi.advanceTimersByTime(5_000); // callback has queued an acquire attempt
      await stopCrawler();            // invalidates it before the queued operation runs
      await Promise.resolve();
      await Promise.resolve();

      expect(openChainSync).toHaveBeenCalledTimes(1);
      expect(getCrawler()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
