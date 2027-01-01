/**
 * CardanoIndexerService handlers: getStatus shape and progress math, pauseCrawler,
 * the resumeCrawler `enabled` gate and the two probes. Dependencies are mocked at
 * module boundaries; handleRequest passes a fake db straight to the callback.
 */

// vi.mock factories are hoisted above all statements — every mock object they
// capture must be created inside vi.hoisted.
const { fakeDb, crawlerMock, readCursorMock, serverMock, readinessMock, backfillMock, txBackfillMock, credentialBackfillMock, decimalsBackfillMock, registryBackfillMock, registryFilesMock, registryEntryFilesMock, datumBackfillMock, metadataBackfillMock, payloadBackfillMock, scriptBackfillMock, sliceBackfillMock, copyPruneMock, copyRestoreMock } = vi.hoisted(() => ({
  fakeDb: { run: vi.fn() },
  readinessMock: vi.fn(),
  backfillMock: vi.fn(),
  txBackfillMock: vi.fn(),
  credentialBackfillMock: vi.fn(),
  decimalsBackfillMock: vi.fn(),
  registryBackfillMock: vi.fn(),
  registryFilesMock: vi.fn(),
  registryEntryFilesMock: vi.fn(),
  datumBackfillMock: vi.fn(),
  metadataBackfillMock: vi.fn(),
  payloadBackfillMock: vi.fn(),
  scriptBackfillMock: vi.fn(),
  sliceBackfillMock: vi.fn(),
  copyPruneMock: vi.fn(),
  copyRestoreMock: vi.fn(),
  crawlerMock: {
    isCrawlerRunning: vi.fn(() => true),
    getCrawler: vi.fn<() => { getActiveSource: () => string | null } | null>(() => null),
    isCrawlerRunningInCluster: vi.fn(async () => true),
    startCrawler: vi.fn(async () => undefined),
    stopCrawler: vi.fn(async () => undefined),
  },
  readCursorMock: vi.fn(),
  serverMock: {
    getCardanoClient: vi.fn(() => ({ network: 'preview' })),
    getCardanoIndexer: vi.fn(() => ({ indexer: true })),
    loadCrawlerConfigFromEnv: vi.fn(),
    readinessParts: vi.fn(() => ({ context: true, hsm: null })),
  },
}));

vi.mock('@sap/cds', () => {
  // getStatus reads the newest EpochLedgerSnapshots row: a chainable query stub, fakeDb.run answers it
  const query: Record<string, unknown> = {};
  for (const k of ['from', 'columns', 'orderBy', 'where']) query[k] = () => query;
  const cdsMock = {
  log: vi.fn(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  ql: { SELECT: { one: query } },
};
  return { default: cdsMock, ...cdsMock };
});

vi.mock('../../srv/utils/backend-request-handler', () => ({
  handleRequest: vi.fn((_req: unknown, cb: (db: unknown) => unknown) => cb(fakeDb)),
}));

vi.mock('../../srv/blockchain/crawler', () => crawlerMock);

vi.mock('../../srv/blockchain/crawler/sync-state', () => ({
  readCursor: (db: unknown) => readCursorMock(db),
  isCrawlerLeaseActive: (cursor: { desiredRunning?: boolean; leaseOwner?: string; leaseUntil?: string } | null) =>
    Boolean(cursor?.desiredRunning && cursor.leaseOwner && cursor.leaseUntil && Date.parse(cursor.leaseUntil) > Date.now()),
}));

vi.mock('../../srv/server', () => serverMock);
vi.mock('../../srv/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../srv/config')>()),
  loadCrawlerConfigFromEnv: serverMock.loadCrawlerConfigFromEnv,
}));
vi.mock('../../srv/utils/readiness', () => ({ buildReadiness: readinessMock }));
// the snapshot import pulls cds.ql + the DB models at load time; not under test here
vi.mock('../../srv/blockchain/crawler/utxo-set-import', () => ({ importUtxoSet: vi.fn(), rebuildUtxoSetAggregates: vi.fn(), refreshUtxoSetReferenceScripts: vi.fn() }));
vi.mock('../../srv/blockchain/crawler/certificate-backfill', () => ({ backfillCertificates: backfillMock }));
vi.mock('../../srv/blockchain/crawler/transaction-backfill', () => ({ backfillTransactions: txBackfillMock }));
vi.mock('../../srv/blockchain/crawler/credential-backfill', () => ({ backfillUtxoCredentials: credentialBackfillMock }));
vi.mock('../../srv/blockchain/crawler/asset-decimals-backfill', () => ({ backfillAssetDecimals: decimalsBackfillMock }));
vi.mock('../../srv/blockchain/crawler/asset-registry-backfill', () => ({
  backfillAssetRegistry: registryBackfillMock, backfillAssetRegistryFromFiles: registryFilesMock, registryEntryFiles: registryEntryFilesMock,
}));
vi.mock('../../srv/blockchain/crawler/output-datum-backfill', () => ({ backfillOutputDatums: datumBackfillMock }));
vi.mock('../../srv/blockchain/crawler/metadata-position-backfill', () => ({ backfillMetadataPositions: metadataBackfillMock }));
vi.mock('../../srv/blockchain/crawler/metadata-payload-backfill', () => ({ backfillMetadataPayloads: payloadBackfillMock }));
vi.mock('../../srv/blockchain/crawler/reference-script-backfill', () => ({ backfillReferenceScripts: scriptBackfillMock }));
vi.mock('../../srv/blockchain/crawler/asset-slice-backfill', () => ({ backfillAssetSlices: sliceBackfillMock }));
vi.mock('../../srv/blockchain/crawler/input-asset-copies', () => ({ pruneInputAssetCopies: copyPruneMock, restoreInputAssetCopies: copyRestoreMock }));

// The impl exports `module.exports = (srv) => {...}`; a dynamic import applies the
// mocks above and surfaces the CJS export as `.default`. beforeAll, not top-level
// await: the CommonJS build forbids TLA.
type Handler = (req: Record<string, unknown>) => Promise<unknown>;

let registerHandlers: (srv: unknown) => void;
beforeAll(async () => {
  const serviceModule: any = await import('../../srv/cardano-indexer-service.js');
  registerHandlers = serviceModule.default ?? serviceModule;
});

function boot(): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  const srv = { on: (event: string, handler: Handler) => { handlers[event] = handler; }, after: () => undefined };
  registerHandlers(srv);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  crawlerMock.isCrawlerRunning.mockReturnValue(true);
});

describe('CardanoIndexerService.getStatus', () => {
  it('returns run state and progress with numeric fields as strings (CAP-10 aligned)', async () => {
    readCursorMock.mockResolvedValue({
      lastSlot: 4000, lastHeight: 50, tipHeight: 200, syncStatus: 'syncing', consecutiveErrors: 2,
      desiredRunning: true, leaseOwner: 'leader', leaseUntil: '2999-01-01T00:00:00.000Z',
    });
    const handlers = boot();

    const status = await handlers.getStatus({});

    expect(status).toEqual({
      running: true,
      syncStatus: 'syncing',
      source: null, // no crawler in this process
      lastSlot: '4000',
      lastHeight: '50',
      tipHeight: '200',
      syncProgress: '25.00', // 50/200
      consecutiveErrors: 2,
      lastIndexedAt: null,
      stalled: false,
      nodeBehindSince: null,
      // crawler-fed UTxO set: not configured, nothing imported
      utxoSet: { enabled: false, status: 'none', anchorSlot: null, anchorHash: null, importedAt: null, error: null },
      certificateBackfill: {
        status: 'none', fromSlot: '0', toSlot: '0', atSlot: '0', blocks: 0, transactions: 0, certificates: 0, withdrawals: 0, removed: 0,
        startedAt: null, finishedAt: null, error: null,
      },
      transactionBackfill: {
        status: 'none', fromSlot: '0', toSlot: '0', atSlot: '0', blocks: 0, transactions: 0, inputs: 0, outputs: 0, redeemers: 0, datums: 0, metadata: 0, rewritten: 0, skipped: 0,
        startedAt: null, finishedAt: null, error: null,
      },
      credentialBackfill: { status: 'none', table: null, outputs: 0, inputs: 0, ledgerUtxos: 0, startedAt: null, finishedAt: null, error: null },
      decimalsBackfill: { status: 'none', scanned: 0, candidates: 0, filled: 0, startedAt: null, finishedAt: null, error: null },
      registryBackfill: { status: 'none', units: 0, processed: 0, filled: 0, failed: 0, absent: 0, skipped: 0, startedAt: null, finishedAt: null, error: null },
      epochDataImport: { status: 'none', lines: 0, parameters: 0, stakeEpochs: 0, pools: 0, kept: 0, startedAt: null, finishedAt: null, error: null },
      datumBackfill: {
        status: 'none', scanned: 0, candidates: 0, transactions: 0, missing: 0, outputs: 0, inputs: 0, ledgerUtxos: 0,
        startedAt: null, finishedAt: null, error: null,
      },
      metadataBackfill: { status: 'none', atSlot: '0', toSlot: '0', rows: 0, startedAt: null, finishedAt: null, error: null },
      metadataPayloadBackfill: {
        status: 'none', fromSlot: '0', toSlot: '0', atSlot: '0', blocks: 0, transactions: 0, labels: 0, payloads: 0, incomplete: 0,
        startedAt: null, finishedAt: null, error: null,
      },
      referenceScriptBackfill: {
        status: 'none', fromSlot: '0', toSlot: '0', atSlot: '0', blocks: 0, transactions: 0, scripts: 0, outputs: 0, inputs: 0, ledgerUtxos: 0,
        startedAt: null, finishedAt: null, error: null,
      },
      sliceBackfill: { status: 'none', table: null, outputs: 0, inputs: 0, ledgerUtxos: 0, ledgerAddresses: 0, utxoSlices: 0, addressSlices: 0, startedAt: null, finishedAt: null, error: null },
      epochBackfill: { status: 'none', atEpoch: 0, toEpoch: 0, updated: 0, created: 0, startedAt: null, finishedAt: null, error: null },
      failedRecheck: { status: 'none', submissions: 0, requests: 0, jobs: 0, restored: 0, startedAt: null, finishedAt: null, error: null },
      copyPrune: { status: 'none', atSlot: '0', toSlot: '0', referenced: 0, kept: 0, deleted: 0, startedAt: null, finishedAt: null, error: null },
      copyRestore: { status: 'none', atSlot: '0', toSlot: '0', restored: 0, rows: 0, startedAt: null, finishedAt: null, error: null },
      epochSnapshots: { enabled: false, source: null, lastEpoch: null, lastSource: null, lastSlot: null, accounts: false, lastAccountEpoch: null, lastAccountCount: null },
    });
  });

  it('reports a crawler that holds its lease but committed no block for 10 minutes as stalled', async () => {
    const lease = { desiredRunning: true, leaseOwner: 'leader', leaseUntil: '2999-01-01T00:00:00.000Z' };
    const base = { lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0, ...lease };
    const handlers = boot();

    readCursorMock.mockResolvedValue({ ...base, lastIndexedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
    expect(await handlers.getStatus({})).toMatchObject({ running: true, stalled: true });

    readCursorMock.mockResolvedValue({ ...base, lastIndexedAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await handlers.getStatus({})).toMatchObject({ stalled: false });

    // paused: meant to stand still, nothing to report
    readCursorMock.mockResolvedValue({ ...base, desiredRunning: false, leaseUntil: '2000-01-01T00:00:00.000Z', lastIndexedAt: '2000-01-01T00:00:00.000Z' });
    expect(await handlers.getStatus({})).toMatchObject({ running: false, stalled: false });
  });

  it('reports a crawl whose process died as stopped and stalled, not as synced at 100 percent', async () => {
    // The row of a crawler that was killed at the tip: 'synced', tip = cursor, lease expired, not paused.
    readCursorMock.mockResolvedValue({
      lastSlot: 1, lastHeight: 5589408, tipHeight: 5589408, syncStatus: 'synced', consecutiveErrors: 0,
      desiredRunning: true, leaseOwner: 'dead', leaseUntil: new Date(Date.now() - 6 * 3_600_000).toISOString(),
      lastIndexedAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
    });
    const handlers = boot();

    expect(await handlers.getStatus({})).toMatchObject({
      running: false, syncStatus: 'stopped', syncProgress: null, stalled: true, lastHeight: '5589408', tipHeight: '5589408',
    });
  });

  it('keeps the error status of a crawler that halted, so the reason stays visible without a lease', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 2, syncStatus: 'error', consecutiveErrors: 10, desiredRunning: true });
    const handlers = boot();

    expect(await handlers.getStatus({})).toMatchObject({ running: false, syncStatus: 'error', syncProgress: null });
  });

  it('reports the newest epoch snapshot and the source the next one would use', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 });
    serverMock.loadCrawlerConfigFromEnv.mockReturnValue({ epochSnapshots: true, accountSnapshots: true });
    serverMock.getCardanoClient.mockReturnValueOnce({
      network: 'preview', getEpochStateBackend: () => ({}), getEnumeratingBackend: () => ({}),
    } as never);
    fakeDb.run.mockResolvedValueOnce({ epoch: 1201, source: 'ogmios', snapshotSlot: 103_766_400 })
      .mockResolvedValueOnce({ epoch: 1200, accountCount: 345 });
    const handlers = boot();

    expect(await handlers.getStatus({})).toMatchObject({
      epochSnapshots: {
        enabled: true, source: 'ogmios', lastEpoch: 1201, lastSource: 'ogmios', lastSlot: '103766400',
        accounts: true, lastAccountEpoch: 1200, lastAccountCount: 345,
      },
    });
  });

  it('reports stopped defaults and no progress when no cursor exists yet', async () => {
    readCursorMock.mockResolvedValue(null);
    crawlerMock.isCrawlerRunning.mockReturnValue(false);
    const handlers = boot();

    const status = await handlers.getStatus({});

    expect(status).toMatchObject({
      running: false, syncStatus: 'stopped', lastSlot: '0', lastHeight: '0', tipHeight: '0', syncProgress: null, stalled: false,
    });
  });

  it('reports the source the local crawler ingests from, so a degraded crawl is visible', async () => {
    readCursorMock.mockResolvedValue({ ...{ lastSlot: 1, lastHeight: 50, tipHeight: 200, syncStatus: 'syncing', consecutiveErrors: 0 } });
    crawlerMock.getCrawler.mockReturnValue({ getActiveSource: () => 'pagination' });
    const handlers = boot();

    const status = await handlers.getStatus({});

    expect(status).toMatchObject({ source: 'pagination' });
  });

  it('reports no progress while a started crawler has not read the tip', async () => {
    const lease = { desiredRunning: true, leaseOwner: 'leader', leaseUntil: '2999-01-01T00:00:00.000Z', consecutiveErrors: 0 };
    const handlers = boot();
    const progressOf = async (cursor: Record<string, unknown>) => {
      readCursorMock.mockResolvedValue({ lastSlot: 1, ...lease, ...cursor });
      return (await handlers.getStatus({}) as { syncProgress: string | null }).syncProgress;
    };

    // restart at the tip: the stored tip is the one the crawler before saw
    expect(await progressOf({ lastHeight: 5012433, tipHeight: 5012433, syncStatus: 'syncing' })).toBeNull();
    // the handshake found the cursor at the tip
    expect(await progressOf({ lastHeight: 5012433, tipHeight: 5012436, syncStatus: 'synced' })).toBe('100.00');
    // catching up: the tip lies ahead
    expect(await progressOf({ lastHeight: 2506218, tipHeight: 5012436, syncStatus: 'syncing' })).toBe('50.00');
    // 248 blocks behind: 99.995 percent must not read as 100.00
    expect(await progressOf({ lastHeight: 5012188, tipHeight: 5012436, syncStatus: 'syncing' })).toBe('99.99');
    // a new crawl without a stored tip
    expect(await progressOf({ lastHeight: 0, tipHeight: null, syncStatus: 'syncing' })).toBeNull();
    // halted on an error at its last stored tip
    expect(await progressOf({ lastHeight: 7, tipHeight: 7, syncStatus: 'error' })).toBeNull();
  });

  it('caps progress at 100 when the cursor is ahead of the stale tip', async () => {
    readCursorMock.mockResolvedValue({
      lastSlot: 1, lastHeight: 250, tipHeight: 200, syncStatus: 'synced', consecutiveErrors: 0,
      desiredRunning: true, leaseOwner: 'leader', leaseUntil: '2999-01-01T00:00:00.000Z',
    });
    const handlers = boot();
    const status = await handlers.getStatus({}) as { syncProgress: string };
    expect(status.syncProgress).toBe('100.00');
  });
});

describe('CardanoIndexerService.pauseCrawler', () => {
  it('stops the crawler and returns true', async () => {
    const handlers = boot();
    const result = await handlers.pauseCrawler({});
    expect(crawlerMock.stopCrawler).toHaveBeenCalledWith(true);
    expect(result).toBe(true);
  });
});

describe('CardanoIndexerService.resumeCrawler', () => {
  it('rejects with 400 (rejectInvalid → BackendError) and does NOT start when the crawler is not enabled', async () => {
    serverMock.loadCrawlerConfigFromEnv.mockReturnValue({ enabled: false, source: 'auto' });
    const handlers = boot();

    await expect(handlers.resumeCrawler({})).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not enabled'),
    });
    expect(crawlerMock.startCrawler).not.toHaveBeenCalled();
  });

  it('maps a ConfigError from the loader to a clean 400 instead of an escaping 500', async () => {
    serverMock.loadCrawlerConfigFromEnv.mockImplementation(() => {
      throw new Error('Crawler is enabled but no start block is configured — set crawler.startSlot + crawler.startBlockHash.');
    });
    const handlers = boot();

    await expect(handlers.resumeCrawler({})).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('no start block'),
    });
    expect(crawlerMock.startCrawler).not.toHaveBeenCalled();
  });

  it('starts the crawler with client/indexer/network/config when enabled', async () => {
    const config = { enabled: true, startSlot: 1, startBlockHash: 'h', source: 'auto' };
    serverMock.loadCrawlerConfigFromEnv.mockReturnValue(config);
    readCursorMock.mockResolvedValue({
      desiredRunning: true, leaseOwner: 'leader', leaseUntil: '2999-01-01T00:00:00.000Z',
    });
    const handlers = boot();

    const result = await handlers.resumeCrawler({ reject: vi.fn() });

    expect(crawlerMock.startCrawler).toHaveBeenCalledWith({
      client: { network: 'preview' },
      indexer: { indexer: true },
      network: 'preview',
      config,
    }, true);
    expect(result).toBe(true); // isCrawlerRunning
  });
});

describe('CardanoIndexerService.getReadiness', () => {
  const READY = { status: 'ready', timestamp: '2026-11-16T12:00:00.000Z', context: true, database: true, hsm: null };
  const makeReq = () => ({ http: { res: { status: vi.fn() } } });

  it('answers the body with the default status when the instance is ready', async () => {
    readinessMock.mockResolvedValue(READY);
    const req = makeReq();

    await expect(boot().getReadiness(req)).resolves.toBe(READY);

    expect(readinessMock).toHaveBeenCalledWith({ context: true, hsm: null });
    expect(req.http.res.status).not.toHaveBeenCalled();
  });

  it('answers 503 with the same body while a part is missing', async () => {
    const notReady = { ...READY, status: 'not_ready', database: false };
    readinessMock.mockResolvedValue(notReady);
    const req = makeReq();

    await expect(boot().getReadiness(req)).resolves.toBe(notReady);

    expect(req.http.res.status).toHaveBeenCalledWith(503);
  });

  it('returns the body to an in-process caller that has no HTTP response', async () => {
    const notReady = { ...READY, status: 'not_ready', context: false };
    readinessMock.mockResolvedValue(notReady);

    await expect(boot().getReadiness({})).resolves.toBe(notReady);
  });
});

describe('CardanoIndexerService.getLiveness', () => {
  it('answers process facts only — no cursor read, no app context, no handleRequest', async () => {
    const handlers = boot();
    const body = (await handlers.getLiveness({})) as { status: string; timestamp: string; uptime: number; version: string; network: string };

    expect(body.status).toBe('alive');
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
    expect(Number.isInteger(body.uptime) && body.uptime >= 0).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    expect(body.version).toBe((require('../../package.json') as { version: string }).version);
    expect(['preview', 'preprod', 'mainnet']).toContain(body.network);
    expect(Object.keys(body).sort()).toEqual(['network', 'status', 'timestamp', 'uptime', 'version']);

    expect(readCursorMock).not.toHaveBeenCalled();
    expect(serverMock.getCardanoClient).not.toHaveBeenCalled();
    expect(serverMock.getCardanoIndexer).not.toHaveBeenCalled();
  });
});

// Runs last: the backfill state is module-level and outlives each boot().
describe('CardanoIndexerService.backfillCertificates', () => {
  const cursor = { startSlot: 100, startBlockHash: 'start', lastSlot: 900 };
  const withChainSync = () => serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as any);

  it('refuses without a chain-sync backend', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => null } as any);
    const handlers = boot();
    await expect(handlers.backfillCertificates({ data: {} })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('chain-sync') });
    expect(backfillMock).not.toHaveBeenCalled();
  });

  it('refuses a toSlot past the crawler cursor', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    const handlers = boot();
    await expect(handlers.backfillCertificates({ data: { toSlot: '901' } })).rejects.toThrow(/past the crawler cursor/);
    expect(backfillMock).not.toHaveBeenCalled();
  });

  it('starts one run only, even for two requests that arrive together', async () => {
    withChainSync();
    let releaseCursor!: (c: typeof cursor) => void;
    readCursorMock.mockReturnValueOnce(new Promise((r) => { releaseCursor = r; }));
    let finishRun!: (r: unknown) => void;
    backfillMock.mockReturnValue(new Promise((r) => { finishRun = r; }));
    const handlers = boot();

    const first = handlers.backfillCertificates({ data: {} });
    await expect(handlers.backfillCertificates({ data: {} })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('already running') });
    releaseCursor(cursor);
    expect(await first).toMatchObject({ accepted: true, fromSlot: '100', toSlot: '900' });
    expect(backfillMock).toHaveBeenCalledTimes(1);
    expect(backfillMock.mock.calls[0][0]).toMatchObject({ fromSlot: 100, toSlot: 900 });

    readCursorMock.mockResolvedValue(cursor);
    await expect(handlers.backfillCertificates({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ certificateBackfill: { status: 'running', fromSlot: '100', toSlot: '900' } });

    finishRun({ atSlot: 900, blocks: 3, transactions: 4, certificates: 2, withdrawals: 1, fromSlot: 100, toSlot: 900, intersection: 'origin' });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ certificateBackfill: { status: 'done', atSlot: '900', blocks: 3, certificates: 2, withdrawals: 1 } });
  });
});

describe('CardanoIndexerService.backfillTransactions', () => {
  const cursor = { startSlot: 100, startBlockHash: 'start', lastSlot: 900 };

  it('refuses without a chain-sync backend or past the cursor', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => null } as any);
    const handlers = boot();
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('chain-sync') });
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as any);
    readCursorMock.mockResolvedValue(cursor);
    await expect(handlers.backfillTransactions({ data: { toSlot: '901' } })).rejects.toThrow(/past the crawler cursor/);
    expect(txBackfillMock).not.toHaveBeenCalled();
  });

  it('runs detached with the indexer as resolver and reports progress in getStatus', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as any);
    readCursorMock.mockResolvedValue(cursor);
    let finishRun!: (r: unknown) => void;
    txBackfillMock.mockReturnValue(new Promise((r) => { finishRun = r; }));
    const handlers = boot();

    expect(await handlers.backfillTransactions({ data: { fromSlot: '200' } })).toMatchObject({ accepted: true, fromSlot: '200', toSlot: '900' });
    expect(txBackfillMock.mock.calls[0][0]).toMatchObject({ fromSlot: 200, toSlot: 900 });
    expect(txBackfillMock.mock.calls[0][0].indexer).toBeDefined();
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toThrow(/already running/);

    finishRun({ atSlot: 900, blocks: 3, transactions: 4, inputs: 5, redeemers: 2, datums: 3, skipped: 1, fromSlot: 200, toSlot: 900, intersection: 'origin' });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ transactionBackfill: { status: 'done', atSlot: '900', inputs: 5, redeemers: 2, datums: 3, skipped: 1 } });
  });
});

describe('CardanoIndexerService.backfillPaymentCredentials', () => {
  it('runs detached without a backend, refuses a second start and reports progress in getStatus', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 });
    let finishRun!: (r: unknown) => void;
    credentialBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ table: 'TransactionInputs', outputs: 7, inputs: 2, ledgerUtxos: 0 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillPaymentCredentials({ data: {} })).toMatchObject({ accepted: true });
    await expect(handlers.backfillPaymentCredentials({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ credentialBackfill: { status: 'running', table: 'TransactionInputs', outputs: 7, inputs: 2 } });

    finishRun({ table: null, outputs: 7, inputs: 9, ledgerUtxos: 4 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ credentialBackfill: { status: 'done', table: null, outputs: 7, inputs: 9, ledgerUtxos: 4, error: null } });
    expect(await handlers.backfillPaymentCredentials({ data: {} })).toMatchObject({ accepted: true });
  });
});

describe('CardanoIndexerService.backfillAssetDecimals', () => {
  it('runs detached without a backend, refuses a second start and reports progress in getStatus', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 });
    let finishRun!: (r: unknown) => void;
    decimalsBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ scanned: 5000, candidates: 3, filled: 2 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillAssetDecimals({ data: {} })).toMatchObject({ accepted: true });
    await expect(handlers.backfillAssetDecimals({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ decimalsBackfill: { status: 'running', scanned: 5000, candidates: 3, filled: 2 } });

    finishRun({ scanned: 9000, candidates: 4, filled: 4 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ decimalsBackfill: { status: 'done', scanned: 9000, candidates: 4, filled: 4, error: null } });
    expect(await handlers.backfillAssetDecimals({ data: {} })).toMatchObject({ accepted: true });
  });
});

describe('CardanoIndexerService.backfillOutputDatums', () => {
  const cursor = { lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 };
  const clientThat = (serves: boolean) => ({ network: 'preview', supports: vi.fn(() => serves) }) as any;

  it('refuses without a backend that serves transactions and names the other way', async () => {
    const client = clientThat(false);
    serverMock.getCardanoClient.mockReturnValue(client);
    const handlers = boot();

    await expect(handlers.backfillOutputDatums({ data: {} })).rejects.toThrow(/run backfillTransactions/);
    expect(client.supports).toHaveBeenCalledWith('getTransaction');
    expect(datumBackfillMock).not.toHaveBeenCalled();
  });

  it('runs detached, refuses a second start and reports progress in getStatus', async () => {
    readCursorMock.mockResolvedValue(cursor);
    const client = clientThat(true);
    serverMock.getCardanoClient.mockReturnValue(client);
    let finishRun!: (r: unknown) => void;
    datumBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ scanned: 5000, candidates: 40, transactions: 30, missing: 1, outputs: 12, inputs: 9, ledgerUtxos: 3 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillOutputDatums({ data: {} })).toMatchObject({ accepted: true });
    expect(datumBackfillMock).toHaveBeenCalledWith(expect.objectContaining({ client }));
    await expect(handlers.backfillOutputDatums({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ datumBackfill: { status: 'running', scanned: 5000, candidates: 40, outputs: 12 } });

    finishRun({ scanned: 9000, candidates: 70, transactions: 55, missing: 1, outputs: 20, inputs: 15, ledgerUtxos: 5 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ datumBackfill: { status: 'done', scanned: 9000, outputs: 20, inputs: 15, ledgerUtxos: 5, error: null } });
  });

  it('keeps the error of a failed run', async () => {
    readCursorMock.mockResolvedValue(cursor);
    serverMock.getCardanoClient.mockReturnValue(clientThat(true));
    datumBackfillMock.mockRejectedValue(new Error('provider down'));
    const handlers = boot();

    await handlers.backfillOutputDatums({ data: {} });
    await new Promise((r) => setImmediate(r));

    expect(await handlers.getStatus({})).toMatchObject({ datumBackfill: { status: 'failed', error: 'provider down' } });
  });
});

describe('CardanoIndexerService.backfillReferenceScripts', () => {
  const cursor = { startSlot: 100, startBlockHash: 'start', lastSlot: 900 };
  const idle = { atSlot: 900, blocks: 0, transactions: 0, scripts: 0, outputs: 0, inputs: 0, ledgerUtxos: 0 };
  const withChainSync = () => serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}), supports: () => true } as any);

  it('refuses without a chain-sync backend or past the cursor', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => null } as any);
    const handlers = boot();
    await expect(handlers.backfillReferenceScripts({ data: {} })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('chain-sync') });
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    await expect(handlers.backfillReferenceScripts({ data: { toSlot: '901' } })).rejects.toThrow(/past the crawler cursor/);
    expect(scriptBackfillMock).not.toHaveBeenCalled();
  });

  it('runs detached over the slot range, reports its counters in getStatus and stops on cancelMaintenance', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    let stop!: () => boolean;
    let finishRun!: (r: unknown) => void;
    scriptBackfillMock.mockImplementation((opts: { shouldStop: () => boolean; onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ atSlot: 300, blocks: 5, transactions: 9, scripts: 3, outputs: 2, inputs: 7000, ledgerUtxos: 1 });
      stop = opts.shouldStop;
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillReferenceScripts({ data: { fromSlot: '200', toSlot: '400' } })).toMatchObject({
      accepted: true, fromSlot: '200', toSlot: '400', message: expect.stringContaining('getStatus().referenceScriptBackfill'),
    });
    expect(scriptBackfillMock.mock.calls[0][0]).toMatchObject({ fromSlot: 200, toSlot: 400 });
    await expect(handlers.backfillReferenceScripts({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({
      referenceScriptBackfill: { status: 'running', fromSlot: '200', toSlot: '400', atSlot: '300', scripts: 3, outputs: 2, inputs: 7000, ledgerUtxos: 1, error: null },
    });

    expect(await handlers.cancelMaintenance({ data: { run: 'referenceScriptBackfill' } })).toMatchObject({ accepted: true });
    expect(stop()).toBe(true);
    finishRun({ atSlot: 300, blocks: 6, transactions: 11, scripts: 4, outputs: 2, inputs: 9000, ledgerUtxos: 1, fromSlot: 200, toSlot: 400, intersection: 'origin' });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ referenceScriptBackfill: { status: 'cancelled', atSlot: '300', inputs: 9000 } });
  });

  it('runs one fill of outputs and inputs at a time', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    const handlers = boot();
    const pending = (mock: typeof scriptBackfillMock): (r: unknown) => void => {
      let finish!: (r: unknown) => void;
      mock.mockReturnValue(new Promise((r) => { finish = r; }));
      return finish;
    };
    const settle = () => new Promise((r) => setImmediate(r));

    const finishScripts = pending(scriptBackfillMock);
    await handlers.backfillReferenceScripts({ data: {} });
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toThrow(/reference-script backfill is running/);
    await expect(handlers.backfillOutputDatums({ data: {} })).rejects.toThrow(/reference-script backfill is running/);
    finishScripts(idle);
    await settle();

    const finishTransactions = pending(txBackfillMock);
    await handlers.backfillTransactions({ data: {} });
    await expect(handlers.backfillReferenceScripts({ data: {} })).rejects.toThrow(/transaction backfill is running/);
    await expect(handlers.backfillOutputDatums({ data: {} })).rejects.toThrow(/transaction backfill is running/);
    finishTransactions({ atSlot: 900, blocks: 0, transactions: 0, inputs: 0, outputs: 0, redeemers: 0, datums: 0, metadata: 0, rewritten: 0, skipped: 0 });
    await settle();

    const finishDatums = pending(datumBackfillMock);
    await handlers.backfillOutputDatums({ data: {} });
    await expect(handlers.backfillReferenceScripts({ data: {} })).rejects.toThrow(/output-datum backfill is running/);
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toThrow(/output-datum backfill is running/);
    finishDatums({ scanned: 0, candidates: 0, transactions: 0, missing: 0, outputs: 0, inputs: 0, ledgerUtxos: 0 });
    await settle();
  });

  it('never runs next to a walk over input asset copies, which moves the same inputs', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    let finishPrune!: (r: unknown) => void;
    copyPruneMock.mockImplementation(() => new Promise((r) => { finishPrune = r; }));
    const handlers = boot();

    await handlers.pruneInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } });
    await expect(handlers.backfillReferenceScripts({ data: {} })).rejects.toThrow(/prune or restore/);
    await expect(handlers.backfillOutputDatums({ data: {} })).rejects.toThrow(/prune or restore/);
    finishPrune({ atSlot: 2, toSlot: 2, referenced: 0, kept: 0, deleted: 0 });
    await new Promise((r) => setImmediate(r));

    let finishScripts!: (r: unknown) => void;
    scriptBackfillMock.mockImplementation(() => new Promise((r) => { finishScripts = r; }));
    await handlers.backfillReferenceScripts({ data: {} });
    await expect(handlers.pruneInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/reference-script backfill is running/);
    await expect(handlers.restoreInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/reference-script backfill is running/);
    finishScripts(idle);
    await new Promise((r) => setImmediate(r));
  });
});

describe('CardanoIndexerService.backfillMetadataPayloads', () => {
  const cursor = { startSlot: 100, startBlockHash: 'start', lastSlot: 900 };
  const withChainSync = () => serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as any);

  it('refuses without a chain-sync backend or past the cursor', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => null } as any);
    const handlers = boot();
    await expect(handlers.backfillMetadataPayloads({ data: {} })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('chain-sync') });
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    await expect(handlers.backfillMetadataPayloads({ data: { toSlot: '901' } })).rejects.toThrow(/past the crawler cursor/);
    expect(payloadBackfillMock).not.toHaveBeenCalled();
  });

  it('runs detached over the slot range, reports its counters in getStatus and stops on cancelMaintenance', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    let stop!: () => boolean;
    let finishRun!: (r: unknown) => void;
    payloadBackfillMock.mockImplementation((opts: { shouldStop: () => boolean; onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ atSlot: 300, blocks: 5, transactions: 9, labels: 4, payloads: 2, incomplete: 0 });
      stop = opts.shouldStop;
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillMetadataPayloads({ data: { fromSlot: '200', toSlot: '400' } })).toMatchObject({
      accepted: true, fromSlot: '200', toSlot: '400', message: expect.stringContaining('getStatus().metadataPayloadBackfill'),
    });
    expect(payloadBackfillMock.mock.calls[0][0]).toMatchObject({ fromSlot: 200, toSlot: 400 });
    await expect(handlers.backfillMetadataPayloads({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({
      metadataPayloadBackfill: { status: 'running', fromSlot: '200', toSlot: '400', atSlot: '300', labels: 4, payloads: 2, incomplete: 0, error: null },
    });

    expect(await handlers.cancelMaintenance({ data: { run: 'metadataPayloadBackfill' } })).toMatchObject({ accepted: true });
    expect(stop()).toBe(true);
    finishRun({ atSlot: 320, blocks: 6, transactions: 11, labels: 5, payloads: 3, incomplete: 0, fromSlot: 200, toSlot: 400, intersection: 'origin' });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ metadataPayloadBackfill: { status: 'cancelled', atSlot: '320', payloads: 3 } });
  });

  it('shows the error of a failed run', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    payloadBackfillMock.mockRejectedValue(new Error('None of the 1200 metadata labels read from slot 200 on came with its CBOR. Start Ogmios with --include-metadata-cbor.'));
    const handlers = boot();
    await handlers.backfillMetadataPayloads({ data: { fromSlot: '200' } });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ metadataPayloadBackfill: { status: 'failed', error: expect.any(String) } });
  });

  it('never runs next to a transaction backfill, which writes the same rows', async () => {
    withChainSync();
    readCursorMock.mockResolvedValue(cursor);
    let finishPayloads!: (r: unknown) => void;
    let finishTransactions!: (r: unknown) => void;
    payloadBackfillMock.mockReturnValue(new Promise((r) => { finishPayloads = r; }));
    txBackfillMock.mockReturnValue(new Promise((r) => { finishTransactions = r; }));
    const handlers = boot();

    await handlers.backfillMetadataPayloads({ data: {} });
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toThrow(/metadata-payload backfill is running/);
    finishPayloads({ atSlot: 900, blocks: 1, transactions: 1, labels: 0, payloads: 0, incomplete: 0 });
    await new Promise((r) => setImmediate(r));

    await handlers.backfillTransactions({ data: {} });
    await expect(handlers.backfillMetadataPayloads({ data: {} })).rejects.toThrow(/transaction backfill is running/);
    finishTransactions({ atSlot: 900, blocks: 1, transactions: 1, inputs: 0, outputs: 0, redeemers: 0, datums: 0, metadata: 0, rewritten: 0, skipped: 0 });
    await new Promise((r) => setImmediate(r));
  });
});

describe('CardanoIndexerService.backfillMetadataPositions', () => {
  it('runs detached without a backend, refuses a second start and reports slots as strings', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 });
    let finishRun!: (r: unknown) => void;
    metadataBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ atSlot: 40_000, toSlot: 90_000, rows: 12 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillMetadataPositions({ data: {} })).toMatchObject({ accepted: true });
    await expect(handlers.backfillMetadataPositions({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ metadataBackfill: { status: 'running', atSlot: '40000', toSlot: '90000', rows: 12 } });
    expect(metadataBackfillMock).toHaveBeenCalledWith({ fromSlot: null, toSlot: null, onProgress: expect.any(Function), shouldStop: expect.any(Function) });

    finishRun({ atSlot: 90_000, toSlot: 90_000, rows: 30 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ metadataBackfill: { status: 'done', atSlot: '90000', rows: 30, error: null } });
  });
});

describe('CardanoIndexerService.backfillEpochs', () => {
  it('runs detached on the indexer and reports the epochs it wrote', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 });
    const backfillEpochs = vi.fn(async (onProgress: (p: unknown) => void) => {
      onProgress({ atEpoch: 5, toEpoch: 9, updated: 2, created: 1 });
      return { atEpoch: 9, toEpoch: 9, updated: 4, created: 3 };
    });
    serverMock.getCardanoIndexer.mockReturnValueOnce({ backfillEpochs } as never);
    const handlers = boot();

    expect(await handlers.backfillEpochs({ data: {} })).toMatchObject({ accepted: true });
    await new Promise((r) => setImmediate(r));
    expect(backfillEpochs).toHaveBeenCalledTimes(1);
    expect(await handlers.getStatus({})).toMatchObject({ epochBackfill: { status: 'done', atEpoch: 9, toEpoch: 9, updated: 4, created: 3, error: null } });
  });
});

describe('CardanoIndexerService input asset copies', () => {
  const cursor = { lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 };

  it('prunes the named slots detached, refuses a second walk and reports the counts', async () => {
    readCursorMock.mockResolvedValue(cursor);
    let finishRun!: (r: unknown) => void;
    copyPruneMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ atSlot: 119, toSlot: 500, referenced: 40, kept: 3, deleted: 95 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.pruneInputAssetCopies({ data: { fromSlot: 100, toSlot: '500' } })).toMatchObject({ accepted: true });
    await expect(handlers.pruneInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/already running/);
    await expect(handlers.restoreInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/already running/);
    expect(copyPruneMock).toHaveBeenCalledWith({ fromSlot: 100, toSlot: 500, onProgress: expect.any(Function), shouldStop: expect.any(Function) });
    expect(await handlers.getStatus({})).toMatchObject({ copyPrune: { status: 'running', atSlot: '119', toSlot: '500', referenced: 40, kept: 3, deleted: 95 } });

    finishRun({ atSlot: 500, toSlot: 500, referenced: 90, kept: 7, deleted: 210 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ copyPrune: { status: 'done', atSlot: '500', referenced: 90, deleted: 210, error: null } });
  });

  it.each(['pruneInputAssetCopies', 'restoreInputAssetCopies'])('%s moves only a slot range the caller names', async (action) => {
    readCursorMock.mockResolvedValue(cursor);
    const handlers = boot();

    await expect(handlers[action]({ data: { toSlot: 200 } })).rejects.toThrow(/fromSlot/);
    await expect(handlers[action]({ data: { fromSlot: 100 } })).rejects.toThrow(/toSlot/);
    await expect(handlers[action]({ data: { fromSlot: 300, toSlot: 200 } })).rejects.toThrow(/must not be after/);
    expect(copyPruneMock).not.toHaveBeenCalled();
    expect(copyRestoreMock).not.toHaveBeenCalled();
  });

  it('restores a slot range and reports a failed walk', async () => {
    readCursorMock.mockResolvedValue(cursor);
    copyRestoreMock.mockResolvedValueOnce({ atSlot: 200, toSlot: 200, restored: 12, rows: 30 }).mockRejectedValueOnce(new Error('disk full'));
    const handlers = boot();

    expect(await handlers.restoreInputAssetCopies({ data: { fromSlot: 100, toSlot: 200, slotWindow: 5000 } })).toMatchObject({ accepted: true });
    expect(copyRestoreMock).toHaveBeenCalledWith({ fromSlot: 100, toSlot: 200, slotWindow: 5000, onProgress: expect.any(Function), shouldStop: expect.any(Function) });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ copyRestore: { status: 'done', restored: 12, rows: 30 } });

    await handlers.restoreInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ copyRestore: { status: 'failed', error: 'disk full' } });
  });
});

describe('CardanoIndexerService.backfillAssetRegistry', () => {
  const cursor = { lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 };

  it('refuses without a backend that lists the registry', async () => {
    readCursorMock.mockResolvedValue(cursor);
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getTokenRegistryBackend: () => null } as any);
    const handlers = boot();

    await expect(handlers.backfillAssetRegistry({ data: {} })).rejects.toThrow(/needs Koios/);
    expect(registryBackfillMock).not.toHaveBeenCalled();
  });

  it('runs detached, refuses a second start and reports progress in getStatus', async () => {
    readCursorMock.mockResolvedValue(cursor);
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getTokenRegistryBackend: () => ({}) } as any);
    let finishRun!: (r: unknown) => void;
    registryBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void }) => new Promise((r) => {
      opts.onProgress({ units: 7984, processed: 100, filled: 98, failed: 2 });
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillAssetRegistry({ data: {} })).toMatchObject({ accepted: true });
    expect(registryBackfillMock).toHaveBeenCalledWith(expect.objectContaining({ indexer: { indexer: true } }));
    await expect(handlers.backfillAssetRegistry({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({ registryBackfill: { status: 'running', units: 7984, processed: 100, filled: 98, failed: 2 } });

    finishRun({ units: 7984, processed: 7984, filled: 7980, failed: 4 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ registryBackfill: { status: 'done', processed: 7984, filled: 7980, failed: 4, error: null } });
    expect(await handlers.backfillAssetRegistry({ data: {} })).toMatchObject({ accepted: true });
    // end the second run, so the next case starts idle
    finishRun({ units: 0, processed: 0, filled: 0, failed: 0 });
    await new Promise((r) => setImmediate(r));
  });

  it('reads the entry files of a folder without any backend', async () => {
    readCursorMock.mockResolvedValue(cursor);
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getTokenRegistryBackend: () => null } as any);
    registryBackfillMock.mockReset();
    registryEntryFilesMock.mockResolvedValue(['a.json']);
    registryFilesMock.mockResolvedValue({ units: 9000, processed: 9000, filled: 8700, failed: 1, absent: 250, skipped: 49 });
    const handlers = boot();

    expect(await handlers.backfillAssetRegistry({ data: { source: 'file', path: '/data/registry/mappings' } })).toMatchObject({ accepted: true });
    await new Promise((r) => setImmediate(r));

    expect(registryEntryFilesMock).toHaveBeenCalledWith('/data/registry/mappings');
    expect(registryFilesMock).toHaveBeenCalledWith({ directory: '/data/registry/mappings', onProgress: expect.any(Function), shouldStop: expect.any(Function) });
    expect(registryBackfillMock).not.toHaveBeenCalled();
    expect(await handlers.getStatus({})).toMatchObject({
      registryBackfill: { status: 'done', units: 9000, filled: 8700, failed: 1, absent: 250, skipped: 49 },
    });
  });

  it('refuses the file source without a path, and a path that holds no entries', async () => {
    readCursorMock.mockResolvedValue(cursor);
    registryFilesMock.mockReset();
    const handlers = boot();

    await expect(handlers.backfillAssetRegistry({ data: { source: 'file' } })).rejects.toThrow(/path/);
    registryEntryFilesMock.mockRejectedValue(new Error('path holds no entry files (*.json).'));
    await expect(handlers.backfillAssetRegistry({ data: { source: 'file', path: '/empty' } })).rejects.toThrow(/holds no entry files/);
    expect(registryFilesMock).not.toHaveBeenCalled();
  });
});

describe('CardanoIndexerService maintenance runs: cancel, exclusion, start races', () => {
  const cursor = { lastSlot: 900, startSlot: 100, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0 };

  it('cancels a running walk at its next check and reports it as cancelled', async () => {
    readCursorMock.mockResolvedValue(cursor);
    let stop!: () => boolean;
    let finishRun!: (r: unknown) => void;
    metadataBackfillMock.mockImplementation((opts: { shouldStop: () => boolean }) => new Promise((r) => { stop = opts.shouldStop; finishRun = r; }));
    const handlers = boot();

    // the restore of the copy tests above has ended
    expect(await handlers.cancelMaintenance({ data: { run: 'copyRestore' } })).toMatchObject({ accepted: false });
    await handlers.backfillMetadataPositions({ data: { fromSlot: 10, toSlot: 20 } });
    expect(stop()).toBe(false);
    expect(await handlers.cancelMaintenance({ data: { run: 'metadataBackfill' } })).toMatchObject({ accepted: true });
    expect(stop()).toBe(true);
    finishRun({ atSlot: 14, toSlot: 20, rows: 3 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ metadataBackfill: { status: 'cancelled', atSlot: '14', toSlot: '20', rows: 3 } });
    expect(metadataBackfillMock).toHaveBeenCalledWith(expect.objectContaining({ fromSlot: 10, toSlot: 20 }));

    // a new start runs again and is not stopped by the earlier request
    metadataBackfillMock.mockImplementation(async (opts: { shouldStop: () => boolean }) => ({ atSlot: 20, toSlot: 20, rows: opts.shouldStop() ? -1 : 4 }));
    await handlers.backfillMetadataPositions({ data: {} });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ metadataBackfill: { status: 'done', rows: 4 } });
    await expect(handlers.backfillMetadataPositions({ data: { fromSlot: 30, toSlot: 20 } })).rejects.toThrow(/must not be after/);
  });

  it('refuses an unknown run name', async () => {
    const handlers = boot();
    await expect(handlers.cancelMaintenance({ data: { run: 'everything' } })).rejects.toThrow(/run must be one of/);
  });

  it('never runs a transaction backfill and a copy walk at the same time', async () => {
    readCursorMock.mockResolvedValue(cursor);
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as never);
    let finishPrune!: (r: unknown) => void;
    copyPruneMock.mockImplementation(() => new Promise((r) => { finishPrune = r; }));
    const handlers = boot();

    await handlers.pruneInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } });
    await expect(handlers.backfillTransactions({ data: {} })).rejects.toThrow(/prune or restore/);
    finishPrune({ atSlot: 2, toSlot: 2, referenced: 0, kept: 0, deleted: 0 });
    await new Promise((r) => setImmediate(r));

    let finishTx!: (r: unknown) => void;
    txBackfillMock.mockImplementation(() => new Promise((r) => { finishTx = r; }));
    await handlers.backfillTransactions({ data: {} });
    await expect(handlers.pruneInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/transaction backfill is running/);
    await expect(handlers.restoreInputAssetCopies({ data: { fromSlot: 1, toSlot: 2 } })).rejects.toThrow(/transaction backfill is running/);
    finishTx({ atSlot: 900, blocks: 0, transactions: 0, inputs: 0, outputs: 0, redeemers: 0, datums: 0, rewritten: 0, skipped: 0 });
    await new Promise((r) => setImmediate(r));
  });

  it('starts one registry run when two requests arrive while the folder is still being read', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getTokenRegistryBackend: () => null } as never);
    let release!: () => void;
    registryEntryFilesMock.mockImplementation(() => new Promise<string[]>((r) => { release = () => r(['a.json']); }));
    registryFilesMock.mockImplementation(() => new Promise(() => undefined));
    const handlers = boot();

    const first = handlers.backfillAssetRegistry({ data: { source: 'file', path: '/data/registry' } });
    await expect(handlers.backfillAssetRegistry({ data: { source: 'file', path: '/data/registry' } })).rejects.toThrow(/already running/);
    release();
    expect(await first).toMatchObject({ accepted: true });
    expect(registryFilesMock).toHaveBeenCalledTimes(1);
  });

  it('a refused check leaves the earlier run state in place', async () => {
    serverMock.getCardanoClient.mockReturnValue({ network: 'preview', getChainSyncBackend: () => ({}) } as never);
    readCursorMock.mockResolvedValue(cursor);
    backfillMock.mockResolvedValueOnce({ atSlot: 900, blocks: 5, transactions: 9, certificates: 2, withdrawals: 1, removed: 0 });
    const handlers = boot();
    await handlers.backfillCertificates({ data: {} });
    await new Promise((r) => setImmediate(r));

    await expect(handlers.backfillCertificates({ data: { toSlot: '901' } })).rejects.toThrow(/past the crawler cursor/);
    expect(await handlers.getStatus({})).toMatchObject({ certificateBackfill: { status: 'done', blocks: 5, transactions: 9, atSlot: '900' } });
  });
});

describe('CardanoIndexerService.backfillAssetSlices', () => {
  it('runs detached, refuses a second start, reports progress and can be cancelled', async () => {
    readCursorMock.mockResolvedValue({ lastSlot: 1, lastHeight: 1, tipHeight: 1, syncStatus: 'synced', consecutiveErrors: 0, nodeBehindSince: '2026-11-22T10:00:00.000Z' });
    let finishRun!: (r: unknown) => void;
    let stop!: () => boolean;
    sliceBackfillMock.mockImplementation((opts: { onProgress: (p: unknown) => void; shouldStop: () => boolean }) => new Promise((r) => {
      opts.onProgress({ table: 'TransactionOutputAssets', outputs: 40, inputs: 0, ledgerUtxos: 0, ledgerAddresses: 0 });
      stop = opts.shouldStop;
      finishRun = r;
    }));
    const handlers = boot();

    expect(await handlers.backfillAssetSlices({ data: {} })).toMatchObject({ accepted: true });
    await expect(handlers.backfillAssetSlices({ data: {} })).rejects.toThrow(/already running/);
    expect(await handlers.getStatus({})).toMatchObject({
      nodeBehindSince: '2026-11-22T10:00:00.000Z',
      sliceBackfill: { status: 'running', table: 'TransactionOutputAssets', outputs: 40 },
    });
    expect(await handlers.cancelMaintenance({ data: { run: 'sliceBackfill' } })).toMatchObject({ accepted: true });
    expect(stop()).toBe(true);
    finishRun({ table: 'TransactionOutputAssets', outputs: 55, inputs: 0, ledgerUtxos: 0, ledgerAddresses: 0 });
    await new Promise((r) => setImmediate(r));
    expect(await handlers.getStatus({})).toMatchObject({ sliceBackfill: { status: 'cancelled', outputs: 55 } });
  });
});
