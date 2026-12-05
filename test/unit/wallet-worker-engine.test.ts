/**
 * Wallet worker engine: executeJob/tick over an in-memory CQL fake with mocked client/indexer/signer.
 * Per-wallet serialization, retry with backoff, terminal failure, the durable `submitting` state
 * and its chain reconciliation.
 */

vi.mock('@sap/cds', () => {
  // Query data lives under `_q` so the chaining methods (where/orderBy/columns)
  // cannot clobber the captured where/orderBy data of the same name.
  const chain = (data: Record<string, unknown>) => ({
    _q: data,
    where: (w: unknown) => chain({ ...data, where: w }),
    orderBy: (...o: unknown[]) => chain({ ...data, orderBy: o }),
    columns: (...c: unknown[]) => chain({ ...data, columns: c }),
  });
  const tables = new Map<string, Record<string, unknown>[]>();
  const tableOf = (name: string) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };
  // Object predicates as cds.ql reads them: keys are ANDed, an `or` key adds an alternative.
  const matches = (row: Record<string, unknown>, where?: Record<string, unknown>): boolean => {
    if (!where) return true;
    const { or, ...rest } = where as Record<string, unknown> & { or?: Record<string, unknown> };
    const all = Object.entries(rest).every(([k, v]) => {
      if (k === 'and') return matches(row, v as Record<string, unknown>);
      if (v !== null && typeof v === 'object' && 'in' in (v as Record<string, unknown>)) {
        return ((v as { in: unknown[] }).in).includes(row[k]);
      }
      if (v !== null && typeof v === 'object' && '<=' in (v as Record<string, unknown>)) {
        return row[k] != null && String(row[k]) <= String((v as Record<string, unknown>)['<=']);
      }
      return row[k] === v || (v === null && (row[k] === null || row[k] === undefined));
    });
    return all || (or !== undefined && matches(row, or));
  };
  const dispatchOrder = (rows: Record<string, unknown>[]): Record<string, unknown>[] => [...rows].sort((a, b) =>
    (Number(a.priority ?? 0) - Number(b.priority ?? 0)) ||
    String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  const db = {
    run: async (raw: { _op: string; entity: string; where?: Record<string, unknown>; set?: Record<string, unknown>; entries?: unknown; orderBy?: unknown[]; _q?: never }) => {
      // SELECT chains carry their data under `_q`; INSERT/UPDATE are flat.
      const q = ((raw as { _q?: typeof raw })._q ?? raw) as typeof raw;
      const rows = tableOf(q.entity);
      switch (q._op) {
        case 'SELECT.one': {
          const found = rows.filter(r => matches(r, q.where));
          if (!found.length) return undefined;
          return { ...(q.orderBy?.includes('priority') ? dispatchOrder(found)[0] : found[found.length - 1]) };
        }
        case 'SELECT': {
          const found = rows.filter(r => matches(r, q.where));
          return (q.orderBy?.length ? dispatchOrder(found) : found).map(r => ({ ...r }));
        }
        case 'INSERT': {
          const entries = Array.isArray(q.entries) ? q.entries : [q.entries];
          rows.push(...(entries as Record<string, unknown>[]).map(e => ({ ...e })));
          return entries.length;
        }
        case 'UPDATE': {
          let n = 0;
          for (const row of rows) if (matches(row, q.where)) { Object.assign(row, q.set); n++; }
          return n;
        }
        default: throw new Error(`Unsupported op ${q._op}`);
      }
    },
  };
  const cdsMock = {
    log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    ql: {
      SELECT: {
        one: { from: (e: unknown) => chain({ _op: 'SELECT.one', entity: e }) },
        from: (e: unknown) => chain({ _op: 'SELECT', entity: e }),
      },
      INSERT: { into: (e: unknown) => ({ entries: (rows: unknown) => ({ _op: 'INSERT', entity: e, entries: rows }) }) },
      UPDATE: { entity: (e: unknown) => ({ set: (s: unknown) => ({ where: (w: unknown) => ({ _op: 'UPDATE', entity: e, set: s, where: w }) }) }) },
    },
    tx: (fn: (tx: unknown) => unknown) => fn(db),
    _with: (_store: undefined, fn: () => unknown) => fn(),
    __db: db,
    __tables: tables,
  };
  return { default: cdsMock, ...cdsMock };
});

vi.mock('#cds-models/odatano/cardano', () => ({
  CardanoWalletJobs: 'odatano.cardano.CardanoWalletJobs',
  CardanoWorkerWallets: 'odatano.cardano.CardanoWorkerWallets',
  TransactionSubmissions: 'odatano.cardano.TransactionSubmissions',
}));

const MOCK_TX_HASH = 'c'.repeat(64);
const { verifyOrThrow } = vi.hoisted(() => ({ verifyOrThrow: vi.fn() }));
vi.mock('../../srv/blockchain/signing/external-signer', () => ({ getExternalSignerModule: () => ({ verifyOrThrow }) }));
vi.mock('../../srv/cbor', () => ({ parseTransaction: () => ({ requiredSigners: ['AB'.repeat(28)] }) }));
vi.mock('../../srv/utils/tx-build-helper', () => ({
  getTxHashFromCbor: vi.fn(() => 'c'.repeat(64)),
  // the stand-in CBOR 'beef0000' carries no expiry; every other one expires an hour ahead (preview slots)
  extractTxCacheTargets: vi.fn((cbor: string) => ({
    inputs: [], outputAddresses: [], outputCount: 1, validityStartSlot: null,
    ttlSlot: cbor === 'beef0000' ? null : Math.floor((Date.now() - 1_666_656_000_000) / 1000) + 3600,
    isValid: true, collateralInputs: [], hasCollateralReturn: false,
  })),
}));

import cds from '@sap/cds';
import {
  CardanoWalletWorker,
  isTransientJobError,
  retryBackoffMs,
  type WalletWorkerConfig,
} from '../../srv/blockchain/wallet-worker/wallet-worker';
import {
  insertJob, getJobById, upsertWalletRegistration, tryAcquireWalletLease, releaseWalletLease,
  markBuilding, markSubmitting, markSubmitted,
  JOB_ERROR_CODES, WORKER_LEASE_TTL_MS,
  type WalletJobRow,
} from '../../srv/blockchain/wallet-worker/job-store';
import {
  ProviderUnavailableError,
  RateLimitError,
  AllBackendsFailedError,
  HsmError,
  TransactionValidationError,
  InsufficientFundsError,
  TransactionAlreadySubmittedError,
  NotFoundError,
} from '../../srv/utils/errors';

const db = (cds as unknown as { __db: unknown }).__db as never;
const tables = (cds as unknown as { __tables: Map<string, Record<string, unknown>[]> }).__tables;

const TX_HASH = 'b'.repeat(64);

const CONFIG: WalletWorkerConfig = {
  enabled: true,
  wallets: [{ walletId: 'w1', signerType: 'software', keyEnv: 'X' }],
  maxConcurrentWallets: 4,
  confirmationDepth: 3,
  confirmationTimeoutMs: 600_000,
  pollIntervalMs: 60_000,
  defaultMaxAttempts: 3,
  resubmitOnRollback: true,
  maxOpenJobsPerWallet: 1000,
  maxOpenJobsPerUser: 100,
};

function makeDeps() {
  const client = {
    network: 'preview' as const,
    submitTransaction: vi.fn().mockResolvedValue(TX_HASH),
    getTransaction: vi.fn(),
    getLatestBlock: vi.fn(),
    supports: vi.fn((_method: string) => true),
  };
  const indexer = {
    indexSimpleBuildResult: vi.fn().mockResolvedValue({
      id: 'build-1', unsignedTxCbor: 'dead', txBodyHash: 'e'.repeat(64), fee: '170000',
    }),
    indexMintBuildResult: vi.fn(),
    indexMetadataBuildResult: vi.fn(),
    indexMultiAssetBuildResult: vi.fn(),
    indexPlutusSpendBuildResult: vi.fn(),
    indexPlutusBuildResult: vi.fn().mockResolvedValue({
      id: 'build-payout', unsignedTxCbor: 'dead', txBodyHash: 'e'.repeat(64), fee: '190000',
    }),
    persistTransactionSubmission: vi.fn().mockResolvedValue({}),
    findCrawledTransaction: vi.fn().mockResolvedValue(null),
  };
  const signer = {
    type: 'software' as const,
    getAddress: vi.fn(() => 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt'),
    getPublicKeyHash: vi.fn(() => 'f'.repeat(56)),
    signTransaction: vi.fn(() => 'beef'),
  };
  return { client, indexer, signer };
}

function makeWorker(deps: ReturnType<typeof makeDeps>, config: WalletWorkerConfig = CONFIG) {
  const worker = new CardanoWalletWorker({
    client: deps.client as never,
    indexer: deps.indexer as never,
    network: 'preview',
    config,
    instanceId: 'test-instance',
  });
  (worker as unknown as { signers: Map<string, unknown> }).signers.set('w1', deps.signer);
  (worker as unknown as { running: boolean }).running = true; // dispatch without timers
  return worker;
}

async function seedJob(kind = 'simpleAda', request = '{"recipientAddress":"addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48","lovelaceAmount":"1000000"}'): Promise<WalletJobRow> {
  await upsertWalletRegistration(db, { walletId: 'w1', signerType: 'software', address: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', publicKeyHash: 'f'.repeat(56) });
  // executeJob fences on a held lease (renewWalletLease before build) — tests
  // driving executeJob directly must hold it, like the dispatch path would.
  await tryAcquireWalletLease(db, 'w1', 'test-instance');
  const { jobId } = await insertJob(db, { walletId: 'w1', kind: kind as never, request });
  return (await getJobById(db, jobId))!;
}

afterEach(() => {
  tables.clear();
  vi.clearAllMocks();
});

describe('engine: retry classification', () => {
  it('classifies provider/rate-limit/HSM errors as transient', () => {
    expect(isTransientJobError(new ProviderUnavailableError('down', 'koios'))).toBe(true);
    expect(isTransientJobError(new RateLimitError('slow down', 'koios'))).toBe(true);
    expect(isTransientJobError(new AllBackendsFailedError([], undefined))).toBe(true);
    expect(isTransientJobError(new HsmError('hsm gone'))).toBe(true);
  });

  it('classifies deterministic rejections as terminal', () => {
    expect(isTransientJobError(new TransactionValidationError('bad tx', undefined))).toBe(false);
    expect(isTransientJobError(new InsufficientFundsError('lovelace', 0n, 0n))).toBe(false);
    expect(isTransientJobError(new NotFoundError('Utxo', 'koios'))).toBe(false);
    expect(isTransientJobError(new Error('random'))).toBe(false);
  });

  it('backs off exponentially with a 60s cap', () => {
    expect(retryBackoffMs(1)).toBe(5_000);
    expect(retryBackoffMs(2)).toBe(10_000);
    expect(retryBackoffMs(3)).toBe(20_000);
    expect(retryBackoffMs(10)).toBe(60_000);
  });
});

describe('engine: executeJob', () => {
  it('happy path: builds with the wallet as sender, signs, submits, transitions to submitted', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    // sender/change forced to the wallet address
    const buildReq = deps.indexer.indexSimpleBuildResult.mock.calls[0][1];
    expect(buildReq.senderAddress).toBe('addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt');
    expect(buildReq.changeAddress).toBe('addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt');
    expect(buildReq.network).toBe('preview');

    expect(deps.signer.signTransaction).toHaveBeenCalledWith('dead', 'e'.repeat(64));
    expect(deps.client.submitTransaction).toHaveBeenCalledWith('beef');
    // recorded as submitted, so CheckSubmissionStatus accepts it
    expect(deps.indexer.persistTransactionSubmission).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ txHash: MOCK_TX_HASH, status: 'submitted' }));

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('submitted');
    expect(row.txHash).toBe(MOCK_TX_HASH);
    expect(row.signedTxCbor).toBe('beef');
    expect(row.attempt).toBe(1);
    expect(worker.getStatusSummary().awaitingConfirmation).toBe(1);
  });

  it('keeps the hash of the signed bytes when the backend answers something else', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockResolvedValue('accepted');
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('submitted');
    expect(row.txHash).toBe(MOCK_TX_HASH);
    expect(deps.indexer.persistTransactionSubmission).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ txHash: MOCK_TX_HASH }));
  });

  it('sends the change to the wallet even when the request names another change address', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob('simpleAda', '{"recipientAddress":"addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48","lovelaceAmount":"1000000","changeAddress":"addr_test1vqpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqc7thun8","senderAddress":"addr_test1vqpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqc7thun8"}');

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const buildReq = deps.indexer.indexSimpleBuildResult.mock.calls[0][1];
    expect(buildReq.senderAddress).toBe('addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt');
    expect(buildReq.changeAddress).toBe('addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt');
  });

  it('records the submission row once when an interrupted submit is adopted again', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();
    tables.set('odatano.cardano.TransactionSubmissions', [{ id: 's1', txHash: TX_HASH, status: 'submitted' }]);

    await (worker as unknown as { adoptSubmitted: (j: WalletJobRow, h: string, c: string) => Promise<void> })
      .adoptSubmitted(job, TX_HASH, 'beef');

    expect(deps.indexer.persistTransactionSubmission).not.toHaveBeenCalled();
    tables.delete('odatano.cardano.TransactionSubmissions');
  });

  it('transient failure re-queues with future notBefore and keeps attempts bounded', async () => {
    const deps = makeDeps();
    deps.indexer.indexSimpleBuildResult.mockRejectedValue(new ProviderUnavailableError('backend down', 'koios'));
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('pending');
    expect(row.attempt).toBe(1);
    expect(Date.parse(row.notBefore!)).toBeGreaterThan(Date.now());
    expect(row.errorMessage).toContain('backend down');
  });

  it('exhausted transient retries fail as RETRIES_EXHAUSTED', async () => {
    const deps = makeDeps();
    deps.indexer.indexSimpleBuildResult.mockRejectedValue(new ProviderUnavailableError('still down', 'koios'));
    const worker = makeWorker(deps);
    const seeded = await seedJob();
    // Simulate two prior attempts: maxAttempts 3, this execution is attempt 3.
    tables.get('odatano.cardano.CardanoWalletJobs')![0].attempt = 2;
    const job = (await getJobById(db, seeded.ID))!;

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorCode).toBe(JOB_ERROR_CODES.RETRIES_EXHAUSTED);
  });

  it('deterministic rejection fails immediately with the backend error code', async () => {
    const deps = makeDeps();
    deps.indexer.indexSimpleBuildResult.mockRejectedValue(new InsufficientFundsError('lovelace', 0n, 0n));
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.attempt).toBe(1);
    // wallet stats bumped on terminal failure
    const wallet = tables.get('odatano.cardano.CardanoWorkerWallets')![0];
    expect(Number(wallet.jobsFailed)).toBe(1);
  });

  it('treats "already submitted" as success (crash-retry idempotency)', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new TransactionAlreadySubmittedError(TX_HASH));
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('submitted');
    expect(row.txHash).toBe(MOCK_TX_HASH); // derived from the signed CBOR
  });

  it('persists the signed tx BEFORE submitting, so a crash mid-submit is recoverable', async () => {
    const deps = makeDeps();
    // The row must already carry the signed CBOR + hash when submit is called.
    let rowAtSubmit: WalletJobRow | null = null;
    const worker = makeWorker(deps);
    const job = await seedJob();
    deps.client.submitTransaction.mockImplementation(async () => {
      rowAtSubmit = await getJobById(db, job.ID);
      return TX_HASH;
    });

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(rowAtSubmit).toMatchObject({
      status: 'submitting',
      txHash: MOCK_TX_HASH, // derived from the signed bytes, not from the response
      signedTxCbor: 'beef',
      unsignedTxCbor: 'dead',
    });
    expect((rowAtSubmit as unknown as WalletJobRow).submittedAt).toBeTruthy();
  });

  it('a failed submit leaves the job submitting (never re-queued, never failed)', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new ProviderUnavailableError('submit timed out', 'ogmios'));
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    // Rebuilding this request would risk a second payment — the stored tx stays.
    expect(row.status).toBe('submitting');
    expect(row.signedTxCbor).toBe('beef');
    expect(row.txHash).toBe(MOCK_TX_HASH);
    expect(worker.getStatusSummary().awaitingConfirmation).toBe(0);
  });

  it('verifies its own signature against the wallet key and the required signers, and sends nothing when it fails', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();
    const { TransactionValidationError } = await import('../../srv/utils/errors.js');
    verifyOrThrow.mockImplementationOnce(() => { throw new TransactionValidationError('Missing required signer'); });

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(verifyOrThrow).toHaveBeenCalledWith('beef', 'e'.repeat(64), {
      requiredSigners: expect.arrayContaining([deps.signer.getPublicKeyHash().toLowerCase(), 'ab'.repeat(28)]),
    });
    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('failed');
  });

  it('submitSigned submits the provided CBOR without building or signing', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob('submitSigned', JSON.stringify({ signedTxCbor: 'f00d' }));

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(deps.indexer.indexSimpleBuildResult).not.toHaveBeenCalled();
    expect(deps.signer.signTransaction).not.toHaveBeenCalled();
    expect(deps.client.submitTransaction).toHaveBeenCalledWith('f00d');
    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
  });

  it('fails a submitSigned job queued before the expiry rule, without an expiry, and sends nothing', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob('submitSigned', JSON.stringify({ signedTxCbor: 'beef0000' }));

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toMatch(/no expiry/);
  });
});

describe('engine: start / stop', () => {
  // start() builds REAL signers via createWorkerSigner, so the configured keyEnv
  // vars must hold usable Ed25519 key material.
  const TEST_KEY = '9'.repeat(64);
  beforeEach(() => { process.env.X = TEST_KEY; process.env.WORKER_KEY = TEST_KEY; });
  afterEach(() => { delete process.env.X; delete process.env.WORKER_KEY; });

  /** A worker built the normal way — start() must install the signers itself. */
  function rawWorker(deps: ReturnType<typeof makeDeps>, config: WalletWorkerConfig = CONFIG) {
    return new CardanoWalletWorker({
      client: deps.client as never,
      indexer: deps.indexer as never,
      network: 'preview',
      config,
      instanceId: 'test-instance',
    });
  }

  it('registers each wallet, starts dispatching and reports itself running', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps);

    await worker.start();
    try {
      expect(worker.isRunning()).toBe(true);
      expect(worker.getWalletIds()).toEqual(['w1']);
      expect(worker.getSigner('w1')).toBeDefined();
      const wallet = tables.get('odatano.cardano.CardanoWorkerWallets')!.find(w => w.walletId === 'w1')!;
      expect(wallet).toMatchObject({ signerType: 'software', enabled: true });
      expect(String(wallet.address)).toMatch(/^addr_test1/); // derived from the key, not supplied
      expect(String(wallet.publicKeyHash)).toMatch(/^[0-9a-f]{56}$/);
      expect(worker.getStatusSummary()).toMatchObject({ running: true, wallets: ['w1'], executing: [] });
    } finally {
      await worker.stop();
    }
  });

  it('refuses to start without configured wallets', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps, { ...CONFIG, wallets: [] });

    await worker.start();

    expect(worker.isRunning()).toBe(false);
    expect(worker.getStatusSummary()).toMatchObject({ running: false, wallets: [], awaitingConfirmation: 0 });
  });

  it('refuses to start when no backend can confirm a transaction', async () => {
    const deps = makeDeps();
    deps.client.supports.mockReturnValue(false);
    const worker = rawWorker(deps);

    await worker.start();

    expect(worker.isRunning()).toBe(false);
  });

  it('starts with Ogmios alone: a ledger read of the outputs confirms', async () => {
    const deps = makeDeps();
    deps.client.supports.mockImplementation((method: string): boolean => method === 'isUtxoUnspent');
    const worker = rawWorker(deps);

    await worker.start();
    try {
      expect(worker.isRunning()).toBe(true);
    } finally {
      await worker.stop();
    }
  });

  it('watches the submitted jobs of its wallets that another instance left behind', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps);
    await worker.start();
    try {
      // a job another instance submitted after this one started
      const job = await seedJob();
      await markBuilding(db, job.ID, 1);
      await markSubmitting(db, job.ID, { txHash: MOCK_TX_HASH, unsignedTxCbor: 'dead', signedTxCbor: 'beef', fee: '170000' });
      await markSubmitted(db, job.ID, MOCK_TX_HASH);
      expect(worker.getStatusSummary().awaitingConfirmation).toBe(0);

      await (worker as unknown as { tick: () => Promise<void> }).tick();

      expect(worker.getStatusSummary().awaitingConfirmation).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it('skips a wallet whose signer cannot be built, but starts for the healthy ones', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps, {
      ...CONFIG,
      wallets: [
        { walletId: 'broken', signerType: 'software', keyEnv: 'MISSING_ENV_VAR' },
        { walletId: 'w1', signerType: 'software', keyEnv: 'WORKER_KEY' },
      ],
    });

    await worker.start();
    try {
      expect(worker.isRunning()).toBe(true);
      expect(worker.getWalletIds()).toEqual(['w1']);
    } finally {
      await worker.stop();
    }
  });

  it('does not start when no signer at all can be initialized', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps, {
      ...CONFIG,
      wallets: [{ walletId: 'broken', signerType: 'software', keyEnv: 'MISSING_ENV_VAR' }],
    });

    await worker.start();

    expect(worker.isRunning()).toBe(false);
    expect(worker.getWalletIds()).toEqual([]);
  });

  it('re-watches submitted jobs found at boot instead of failing them', async () => {
    const deps = makeDeps();
    await upsertWalletRegistration(db, { walletId: 'w1', signerType: 'software', address: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', publicKeyHash: 'f'.repeat(56) });
    const { jobId } = await insertJob(db, { walletId: 'w1', kind: 'simpleAda', request: '{}' });
    await markBuilding(db, jobId, 1);
    await markSubmitting(db, jobId, { txHash: TX_HASH, unsignedTxCbor: 'dead', signedTxCbor: 'beef', fee: '170000' });
    await markSubmitted(db, jobId, TX_HASH);
    const worker = rawWorker(deps);

    await worker.start();
    try {
      expect(worker.getStatusSummary().awaitingConfirmation).toBe(1);
      expect((await getJobById(db, jobId))!.status).toBe('submitted');
    } finally {
      await worker.stop();
    }
  });

  it('start is idempotent and stop releases this instance leases only', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps);
    await worker.start();
    await worker.start(); // no-op

    await tryAcquireWalletLease(db, 'w1', 'test-instance');
    await worker.stop();

    expect(worker.isRunning()).toBe(false);
    const wallet = tables.get('odatano.cardano.CardanoWorkerWallets')!.find(w => w.walletId === 'w1')!;
    expect(wallet.leaseOwner).toBeNull();
    await worker.stop(); // second stop is a no-op
  });

  it('a dispatch tick that throws is swallowed and does not stop the worker', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps);
    await worker.start();
    try {
      const failing = worker as unknown as { tick: () => Promise<void>; tickSafe: () => Promise<void> };
      failing.tick = () => Promise.reject(new Error('db exploded'));

      await expect(failing.tickSafe()).resolves.toBeUndefined();
      expect(worker.isRunning()).toBe(true);
    } finally {
      await worker.stop();
    }
  });

  it('waits for the running tick and starts no job once stop began', async () => {
    const deps = makeDeps();
    const worker = rawWorker(deps);
    await worker.start();
    let releaseTick!: () => void;
    const spawned = vi.fn();
    const internals = worker as unknown as {
      tick: () => Promise<void>; tickSafe: () => Promise<void>; spawn: (w: string, work: () => Promise<void>) => void;
      tickInFlight: Promise<void> | null;
    };
    await internals.tickInFlight; // the first tick start() fires
    const realSpawn = internals.spawn.bind(worker);
    // the tick holds a lease and spawns only after stop() was called
    internals.tick = () => new Promise<void>((resolve) => { releaseTick = () => { realSpawn('w1', async () => { spawned(); }); resolve(); }; });

    const tick = internals.tickSafe();
    let stopped = false;
    const stop = worker.stop().then(() => { stopped = true; });
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);

    releaseTick();
    await Promise.all([tick, stop]);
    expect(stopped).toBe(true);
    expect(spawned).not.toHaveBeenCalled();
  });
});

describe('engine: wallet lease fencing during execution', () => {
  const WALLETS_TABLE = 'odatano.cardano.CardanoWorkerWallets';

  /** Another instance takes the wallet over, as it may once the lease has expired. */
  function stealLease(owner = 'other-instance'): void {
    const wallet = tables.get(WALLETS_TABLE)!.find(w => w.walletId === 'w1')!;
    wallet.leaseOwner = owner;
    wallet.leaseUntil = new Date(Date.now() + 60_000).toISOString();
  }

  it('does NOT submit when the lease is lost while signing', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();
    // Signing is the last step before the submit fence — lose the wallet there.
    deps.signer.signTransaction.mockImplementation(() => { stealLease(); return 'beef'; });

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    const row = (await getJobById(db, job.ID))!;
    // Still pre-submit: the takeover's orphan cleanup fails it, the caller retries.
    expect(row.status).toBe('building');
    expect(row.signedTxCbor).toBeNull();
    // …and the stale executor did not clear the new owner's lease on the way out.
    expect(tables.get(WALLETS_TABLE)!.find(w => w.walletId === 'w1')!.leaseOwner).toBe('other-instance');
  });

  it('does not build at all when the lease is already gone', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();
    stealLease();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(deps.indexer.indexSimpleBuildResult).not.toHaveBeenCalled();
    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
  });

  it('keeps the lease alive across a build that outlasts the TTL', async () => {
    vi.useFakeTimers();
    try {
      const deps = makeDeps();
      let finishBuild!: () => void;
      deps.indexer.indexSimpleBuildResult.mockImplementation(() => new Promise((resolve) => {
        finishBuild = () => resolve({ id: 'build-1', unsignedTxCbor: 'dead', txBodyHash: 'e'.repeat(64), fee: '170000' });
      }));
      const worker = makeWorker(deps);
      const job = await seedJob();

      const execution = (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> })
        .executeJob(job, deps.signer);

      // Twice the raw lease TTL passes while the build is still in flight.
      await vi.advanceTimersByTimeAsync(WORKER_LEASE_TTL_MS * 2);
      const wallet = tables.get(WALLETS_TABLE)!.find(w => w.walletId === 'w1')!;
      expect(wallet.leaseOwner).toBe('test-instance');
      expect(Date.parse(String(wallet.leaseUntil))).toBeGreaterThan(Date.now());

      finishBuild();
      await execution;
      expect((await getJobById(db, job.ID))!.status).toBe('submitted');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('engine: reconciling an interrupted submit', () => {
  async function seedInterruptedSubmit(): Promise<WalletJobRow> {
    const job = await seedJob();
    await markBuilding(db, job.ID, 1);
    await markSubmitting(db, job.ID, {
      txHash: MOCK_TX_HASH, unsignedTxCbor: 'dead', signedTxCbor: 'beef', fee: '170000',
    });
    await releaseWalletLease(db, 'w1', 'test-instance'); // executor died
    return (await getJobById(db, job.ID))!;
  }

  const reconcile = (worker: CardanoWalletWorker, job: WalletJobRow) =>
    (worker as unknown as { reconcileSubmitting: (j: WalletJobRow) => Promise<void> }).reconcileSubmitting(job);

  it('re-submits the stored CBOR verbatim and promotes the job to submitted', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    expect(deps.client.submitTransaction).toHaveBeenCalledWith('beef'); // no rebuild
    expect(deps.indexer.indexSimpleBuildResult).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
    expect(worker.getStatusSummary().awaitingConfirmation).toBe(1);
  });

  it('treats "already known" as proof the original submit landed', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new TransactionAlreadySubmittedError(MOCK_TX_HASH));
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('submitted');
    expect(row.txHash).toBe(MOCK_TX_HASH);
  });

  it('adopts the job when the chain has the tx even though the re-submit was rejected', async () => {
    const deps = makeDeps();
    // Inputs already spent — by our own transaction, which is on-chain.
    deps.client.submitTransaction.mockRejectedValue(new TransactionValidationError('BadInputsUTxO', undefined));
    deps.client.getTransaction.mockResolvedValue({ hash: MOCK_TX_HASH, blockHeight: 42, slot: 100 });
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
    expect(worker.getStatusSummary().awaitingConfirmation).toBe(1);
  });

  it('adopts the job from the local index without asking the backends', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new TransactionValidationError('BadInputsUTxO', undefined));
    deps.indexer.findCrawledTransaction.mockResolvedValue({ slot: 100, blockHeight: 42, blockHash: 'b', tipHeight: 42, spendsCollaterals: false });
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    expect(deps.client.getTransaction).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
  });

  it('keeps the job submitting while the failure is transient and the tx is absent', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new ProviderUnavailableError('node down', 'ogmios'));
    deps.client.getTransaction.mockRejectedValue(new NotFoundError('Transaction', 'koios'));
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    expect((await getJobById(db, job.ID))!.status).toBe('submitting');
  });

  it('fails only once the chain proves absence and the tx is permanently rejected', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new TransactionValidationError('ConwayUtxowFailure (InvalidWitnessesUTXOW [...])', undefined));
    deps.client.getTransaction.mockRejectedValue(new NotFoundError('Transaction', 'koios'));
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorCode).toBe(JOB_ERROR_CODES.SUBMIT_REJECTED);
    expect(Number(tables.get('odatano.cardano.CardanoWorkerWallets')![0].jobsFailed)).toBe(1);
  });

  it('keeps the job submitting when the chain lookup itself is inconclusive', async () => {
    const deps = makeDeps();
    deps.client.submitTransaction.mockRejectedValue(new TransactionValidationError('BadInputsUTxO', undefined));
    deps.client.getTransaction.mockRejectedValue(new ProviderUnavailableError('backend down', 'koios'));
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    // Absence was never proven, so the key stays claimed and nothing is failed.
    expect((await getJobById(db, job.ID))!.status).toBe('submitting');
  });

  it('takes the rejection as final when no backend can look transactions up', async () => {
    const deps = makeDeps();
    deps.client.supports.mockReturnValue(false);
    deps.client.submitTransaction.mockRejectedValue(new TransactionValidationError('ConwayUtxowFailure (InvalidWitnessesUTXOW [...])', undefined));
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await reconcile(worker, job);

    expect(deps.client.getTransaction).not.toHaveBeenCalled();
    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorCode).toBe(JOB_ERROR_CODES.SUBMIT_REJECTED);
  });

  it('fails a submitting row that has no signed transaction rather than blocking the wallet', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();
    // Corrupt/legacy row: submitting without the artifacts markSubmitting writes.
    const row = tables.get('odatano.cardano.CardanoWalletJobs')!.find(r => r.ID === job.ID)!;
    row.signedTxCbor = null;
    row.txHash = null;

    await reconcile(worker, (await getJobById(db, job.ID))!);

    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    const failed = (await getJobById(db, job.ID))!;
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toBe(JOB_ERROR_CODES.PROCESS_RESTART);
  });

  it('a tick picks up an orphaned submitting row even with no pending jobs', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();

    await (worker as unknown as { tick: () => Promise<void> }).tick();
    await Promise.allSettled([...(worker as unknown as { executionPromises: Set<Promise<void>> }).executionPromises]);

    expect(deps.client.submitTransaction).toHaveBeenCalledWith('beef');
    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
  });

  it('leaves the row alone while another live executor holds the wallet lease', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedInterruptedSubmit();
    await tryAcquireWalletLease(db, 'w1', 'other-instance');

    await (worker as unknown as { tick: () => Promise<void> }).tick();
    await Promise.allSettled([...(worker as unknown as { executionPromises: Set<Promise<void>> }).executionPromises]);

    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('submitting');
  });
});

describe('engine: dispatch mapping and failure classification', () => {
  it('routes every job kind to its indexer build method and rejects unknown kinds', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const buildForKind = (kind: string) =>
      (worker as unknown as { buildForKind: (tx: unknown, job: unknown, req: unknown) => Promise<unknown> })
        .buildForKind(db, { kind } as never, {} as never);

    await buildForKind('simpleAda');
    await buildForKind('metadata');
    await buildForKind('multiAsset');
    await buildForKind('mint');
    await buildForKind('plutusSpend');

    expect(deps.indexer.indexSimpleBuildResult).toHaveBeenCalled();
    expect(deps.indexer.indexMetadataBuildResult).toHaveBeenCalled();
    expect(deps.indexer.indexMultiAssetBuildResult).toHaveBeenCalled();
    expect(deps.indexer.indexMintBuildResult).toHaveBeenCalled();
    expect(deps.indexer.indexPlutusSpendBuildResult).toHaveBeenCalled();
    expect(() => buildForKind('teleport')).toThrow(/Unsupported job kind/);
  });

  it('payout: one transaction for all recipients, the wallet as sender and change target', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const outputs = [{ address: 'addr_test1vqzqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqpqg3v3', lovelaceAmount: '2000000' }, { address: 'addr_test1vqzs2pg9q5zs2pg9q5zs2pg9q5zs2pg9q5zs2pg9q5zs2pg342m23', lovelaceAmount: '3000000' }];
    // address validation needs the app context; this test is about the dispatch
    const parser = await import('../../srv/utils/tx-request-parsers.js');
    const parse = vi.spyOn(parser, 'parseOutputList').mockReturnValue({ parsed: outputs });
    const job = await seedJob('payout', JSON.stringify({ outputsJson: JSON.stringify(outputs) }));

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);
    parse.mockRestore();

    expect(deps.indexer.indexPlutusBuildResult).toHaveBeenCalledTimes(1);
    expect(deps.indexer.indexPlutusBuildResult.mock.calls[0][1]).toMatchObject({
      network: 'preview', senderAddress: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', changeAddress: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', scriptInputs: [], outputs,
    });
    expect(deps.indexer.indexSimpleBuildResult).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('submitted');
  });

  it('payout: a job without recipients fails at once, nothing is built', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob('payout', '{}');

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toMatch(/outputsJson is required/);
    expect(deps.indexer.indexPlutusBuildResult).not.toHaveBeenCalled();
  });

  it('labels a non-BackendError failure EXECUTION_FAILED', async () => {
    const deps = makeDeps();
    deps.indexer.indexSimpleBuildResult.mockRejectedValue(new Error('kaboom'));
    const worker = makeWorker(deps);
    const job = await seedJob();

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    const row = (await getJobById(db, job.ID))!;
    expect(row.status).toBe('failed');
    expect(row.errorCode).toBe('EXECUTION_FAILED');
    expect(row.errorMessage).toContain('kaboom');
  });

  it('does not submit when a takeover already failed the row mid-signing', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    const job = await seedJob();
    // Another instance's orphan cleanup wins the race while we are signing.
    deps.signer.signTransaction.mockImplementation(() => {
      const row = tables.get('odatano.cardano.CardanoWalletJobs')!.find(r => r.ID === job.ID)!;
      row.status = 'failed';
      return 'beef';
    });

    await (worker as unknown as { executeJob: (j: WalletJobRow, s: unknown) => Promise<void> }).executeJob(job, deps.signer);

    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
    expect((await getJobById(db, job.ID))!.status).toBe('failed');
  });

  it('respects the concurrency cap without dispatching or reconciling', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps, { ...CONFIG, maxConcurrentWallets: 0 });
    await seedJob();

    await (worker as unknown as { tick: () => Promise<void> }).tick();
    await Promise.allSettled([...(worker as unknown as { executionPromises: Set<Promise<void>> }).executionPromises]);

    expect(deps.indexer.indexSimpleBuildResult).not.toHaveBeenCalled();
    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
  });
});

describe('engine: per-wallet serialization', () => {
  async function runTick(worker: CardanoWalletWorker): Promise<void> {
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    await Promise.allSettled([...(worker as unknown as { executionPromises: Set<Promise<void>> }).executionPromises]);
  }

  it('a submitted job blocks the wallet queue until confirmation', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    await seedJob(); // job 1
    const { jobId: secondId } = await insertJob(db, { walletId: 'w1', kind: 'simpleAda', request: '{}' });

    await runTick(worker);

    // Job 1 submitted, job 2 untouched.
    expect(deps.client.submitTransaction).toHaveBeenCalledTimes(1);
    expect((await getJobById(db, secondId))!.status).toBe('pending');

    // Second tick: wallet still has an active (submitted) job → nothing dispatches.
    await runTick(worker);
    expect(deps.client.submitTransaction).toHaveBeenCalledTimes(1);
    expect((await getJobById(db, secondId))!.status).toBe('pending');
  });

  it('different wallets execute independently', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    await seedJob(); // w1
    await upsertWalletRegistration(db, { walletId: 'w2', signerType: 'software', address: 'addr_test1_w2', publicKeyHash: 'e'.repeat(56) });
    const { jobId: w2Job } = await insertJob(db, { walletId: 'w2', kind: 'simpleAda', request: '{"recipientAddress":"addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48","lovelaceAmount":"1000000"}' });
    (worker as unknown as { signers: Map<string, unknown> }).signers.set('w2', deps.signer);

    await runTick(worker);

    expect((await getJobById(db, w2Job))!.status).toBe('submitted');
    expect(deps.client.submitTransaction).toHaveBeenCalledTimes(2);
  });

  it('with one slot, the wallet holding the more urgent job runs first', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps, { ...CONFIG, maxConcurrentWallets: 1 });
    const request = '{"recipientAddress":"addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48","lovelaceAmount":"1000000"}';
    await upsertWalletRegistration(db, { walletId: 'w1', signerType: 'software', address: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', publicKeyHash: 'f'.repeat(56) });
    await upsertWalletRegistration(db, { walletId: 'w2', signerType: 'software', address: 'addr_test1_w2', publicKeyHash: 'e'.repeat(56) });
    (worker as unknown as { signers: Map<string, unknown> }).signers.set('w2', deps.signer);
    const { jobId: routine } = await insertJob(db, { walletId: 'w1', kind: 'simpleAda', request, priority: 100 });
    const { jobId: urgent } = await insertJob(db, { walletId: 'w2', kind: 'simpleAda', request, priority: 1 });

    await runTick(worker);

    expect((await getJobById(db, urgent))!.status).toBe('submitted');
    expect((await getJobById(db, routine))!.status).toBe('pending');
  });

  it('a job scheduled for later does not hold back a due job of the same wallet', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    await upsertWalletRegistration(db, { walletId: 'w1', signerType: 'software', address: 'addr_test1vqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgasfzjt', publicKeyHash: 'f'.repeat(56) });
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const { jobId: scheduled } = await insertJob(db, { walletId: 'w1', kind: 'simpleAda', request: '{}', priority: 1, notBefore: later });
    const { jobId: due } = await insertJob(db, { walletId: 'w1', kind: 'simpleAda', request: '{"recipientAddress":"addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48","lovelaceAmount":"1000000"}' });

    await runTick(worker);

    expect((await getJobById(db, due))!.status).toBe('submitted');
    expect((await getJobById(db, scheduled))!.status).toBe('pending');
  });

  it('skips wallets this instance has no signer for', async () => {
    const deps = makeDeps();
    const worker = makeWorker(deps);
    await upsertWalletRegistration(db, { walletId: 'foreign', signerType: 'hsm', address: 'addr_test1vqrswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpcjw59ta', publicKeyHash: 'd'.repeat(56) });
    const { jobId } = await insertJob(db, { walletId: 'foreign', kind: 'simpleAda', request: '{}' });

    await runTick(worker);

    expect((await getJobById(db, jobId))!.status).toBe('pending');
    expect(deps.client.submitTransaction).not.toHaveBeenCalled();
  });
});
