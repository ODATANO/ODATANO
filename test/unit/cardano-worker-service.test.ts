/**
 * CardanoWorkerService handlers: the SubmitWalletJob role gate and validation,
 * job access control and worker control. Dependencies are mocked at module
 * boundaries; handleRequest passes a fake db straight to the callback.
 */

// No static imports here, so mark the file as a module — otherwise its top-level
// names collide with the identically-shaped harness in cardano-indexer-service.test.ts.
export {};

const { fakeDb, workerMock, jobStoreMock, serverMock } = vi.hoisted(() => ({
  fakeDb: { run: vi.fn() },
  // Return types are widened on purpose: the per-test mockResolvedValue calls
  // supply richer shapes than the defaults would infer.
  workerMock: {
    getWalletWorker: vi.fn((): unknown => undefined),
    isWalletWorkerRunning: vi.fn(() => true),
    startWalletWorker: vi.fn(async () => undefined),
    stopWalletWorker: vi.fn(async () => undefined),
  },
  jobStoreMock: {
    WALLET_JOB_KINDS: ['simpleAda', 'metadata', 'multiAsset', 'mint', 'plutusSpend', 'submitSigned'],
    findNextDueJob: vi.fn(async (): Promise<unknown> => null),
    countPendingJobs: vi.fn(async (): Promise<number> => 0),
    countJobs: vi.fn(async (): Promise<number> => 0),
    getJobById: vi.fn(async (): Promise<unknown> => null),
    insertJob: vi.fn(async (): Promise<unknown> => ({ jobId: 'job-1', status: 'pending', deduplicated: false })),
    markCancelled: vi.fn(async () => true),
    resolveUnresolvedJob: vi.fn(async () => true),
    bumpWalletStats: vi.fn(async () => undefined),
    readWalletForUpdate: vi.fn(),
    runWithoutAmbientTx: (fn: () => unknown) => fn(),
  },
  serverMock: {
    getCardanoClient: vi.fn(() => ({ network: 'preview' })),
    getCardanoIndexer: vi.fn(() => ({ indexer: true })),
    getHsmConfig: vi.fn(),
    loadWalletWorkerConfigFromEnv: vi.fn(),
  },
}));

vi.mock('@sap/cds', () => {
  const cdsMock = {
    log: vi.fn(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })),
    tx: (fn: (db: unknown) => unknown) => fn(fakeDb),
    ql: { UPDATE: { entity: () => ({ set: (set: unknown) => ({ where: (where: unknown) => ({ _op: 'UPDATE', set, where }) }) }) } },
  };
  return { default: cdsMock, ...cdsMock };
});

vi.mock('../../srv/utils/backend-request-handler', () => ({
  handleRequest: vi.fn((_req: unknown, cb: (db: unknown) => unknown) => cb(fakeDb)),
}));

vi.mock('../../srv/blockchain/wallet-worker', () => workerMock);
vi.mock('../../srv/blockchain/wallet-worker/job-store', () => jobStoreMock);
vi.mock('../../srv/server', () => serverMock);
vi.mock('../../srv/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../srv/config')>()),
  loadWalletWorkerConfigFromEnv: serverMock.loadWalletWorkerConfigFromEnv,
}));

type Handler = (req: Record<string, unknown>) => Promise<unknown>;

let registerHandlers: (srv: unknown) => void;
beforeAll(async () => {
  const serviceModule: any = await import('../../srv/cardano-worker-service.js');
  registerHandlers = serviceModule.default ?? serviceModule;
});

function boot(): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  const srv = { on: (event: string, handler: Handler) => { handlers[event] = handler; }, after: () => undefined };
  registerHandlers(srv);
  return handlers;
}

/** CAP's req.reject throws — mirror that so the handler stops at the gate. */
function makeReq(roles: string[], data: Record<string, unknown>) {
  // like CAP: req.reject(status, message) or req.reject({ status, code, message, target })
  const reject = vi.fn((arg: number | { status: number; code?: string; message: string; target?: string }, message?: string) => {
    if (typeof arg === 'object') throw Object.assign(new Error(arg.message), { statusCode: arg.status, code: arg.code, target: arg.target });
    throw Object.assign(new Error(message), { code: arg });
  });
  return {
    data,
    user: { id: 'alice', is: (role: string) => roles.includes(role) },
    reject,
  };
}

const JOB_DATA = {
  walletId: 'treasury',
  kind: 'simpleAda',
  requestJson: '{"recipientAddress":"addr_test1abc","lovelaceAmount":"2000000"}',
};

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
    enabled: true,
    wallets: [{ walletId: 'treasury', signerType: 'hsm' }],
    defaultMaxAttempts: 3,
    maxOpenJobsPerWallet: 1000,
    maxOpenJobsPerUser: 100,
  });
  serverMock.getHsmConfig.mockReturnValue({ requiresRole: 'HsmSigner' });
  jobStoreMock.readWalletForUpdate.mockResolvedValue({ walletId: 'treasury', signerType: 'hsm', enabled: true });
});

describe('CardanoWorkerService.SubmitWalletJob role gate', () => {
  it('rejects with 403 and queues nothing when the caller lacks hsm.requiresRole', async () => {
    const req = makeReq([], JOB_DATA);
    const handlers = boot();

    await expect(handlers.SubmitWalletJob(req)).rejects.toMatchObject({
      statusCode: 403, code: 'ODATANO_FORBIDDEN', target: 'walletId',
      message: `[ODATANO_FORBIDDEN] SubmitWalletJob: SubmitWalletJob on wallet "treasury" requires role 'HsmSigner'`,
    });
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('rejects a wallet registered as HSM-backed even when this instance has no config entry for it', async () => {
    serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
      enabled: true,
      wallets: [{ walletId: 'other', signerType: 'software' }],
      defaultMaxAttempts: 3,
    });
    const handlers = boot();

    await expect(handlers.SubmitWalletJob(makeReq([], JOB_DATA))).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining("requires role 'HsmSigner'"),
    });
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('refuses a submitSigned job whose transaction has no expiry, and queues one that has', async () => {
    const { TEST_FIXTURES } = await import('../integration/test-fixtures.js');
    const handlers = boot();
    const submitSigned = (signedTxCbor: string) => ({ ...JOB_DATA, kind: 'submitSigned', requestJson: JSON.stringify({ signedTxCbor }) });

    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], submitSigned(TEST_FIXTURES.signedTxCbor2)))).rejects.toThrow(/no expiry/);
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();

    await handlers.SubmitWalletJob(makeReq(['HsmSigner'], submitSigned(TEST_FIXTURES.signedTxCborWithTtl)));
    expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
  });

  it('refuses a submitSigned job whose transaction expires more than 24 hours ahead', async () => {
    const { withExpiry } = await import('../integration/test-fixtures.js');
    const handlers = boot();
    const far = { ...JOB_DATA, kind: 'submitSigned', requestJson: JSON.stringify({ signedTxCbor: withExpiry(25 * 3_600_000).cbor }) };

    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], far))).rejects.toThrow(/more than 24 hours ahead/);
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('queues the job when the caller holds the configured role', async () => {
    const handlers = boot();

    const result = await handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA));

    expect(result).toEqual({ jobId: 'job-1', status: 'pending', deduplicated: false });
    expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
  });

  it('reads the wallet locked and passes the open-job limits of the configuration', async () => {
    const handlers = boot();

    await handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA));

    expect(jobStoreMock.readWalletForUpdate).toHaveBeenCalledWith(fakeDb, 'treasury');
    expect(jobStoreMock.insertJob).toHaveBeenCalledWith(fakeDb, expect.objectContaining({
      createdBy: 'alice', limits: { perWallet: 1000, perUser: 100 },
    }));
  });

  it('lets any authenticated user queue on a software wallet without requiresRole', async () => {
    serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
      enabled: true,
      wallets: [{ walletId: 'treasury', signerType: 'software' }],
      defaultMaxAttempts: 3,
    });
    jobStoreMock.readWalletForUpdate.mockResolvedValue({ walletId: 'treasury', signerType: 'software', enabled: true });
    const handlers = boot();

    await handlers.SubmitWalletJob(makeReq([], JOB_DATA));

    expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
  });

  it('does not gate HSM wallets when no requiresRole is configured (HSM disabled)', async () => {
    serverMock.getHsmConfig.mockReturnValue(undefined);
    const handlers = boot();

    await handlers.SubmitWalletJob(makeReq([], JOB_DATA));

    expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
  });

  describe('wallet requiresRole', () => {
    function softwareWallet(requiresRole?: string) {
      serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
        enabled: true,
        wallets: [{ walletId: 'treasury', signerType: 'software', ...(requiresRole ? { requiresRole } : {}) }],
        defaultMaxAttempts: 3,
      });
      jobStoreMock.readWalletForUpdate.mockResolvedValue({
        walletId: 'treasury', signerType: 'software', enabled: true, requiresRole: requiresRole ?? null,
      });
    }

    it('rejects with 403 and queues nothing when the caller lacks it', async () => {
      softwareWallet('Treasurer');
      const req = makeReq([], JOB_DATA);
      const handlers = boot();

      await expect(handlers.SubmitWalletJob(req)).rejects.toMatchObject({
        statusCode: 403, code: 'ODATANO_FORBIDDEN', message: expect.stringContaining('wallet "treasury"'),
      });
      expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
    });

    it('does not let Admin stand in for it', async () => {
      softwareWallet('Treasurer');
      const handlers = boot();

      await expect(handlers.SubmitWalletJob(makeReq(['Admin'], JOB_DATA))).rejects.toThrow(/requires role 'Treasurer'/);
      expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
    });

    it('queues the job when the caller holds it', async () => {
      softwareWallet('Treasurer');
      const handlers = boot();

      await handlers.SubmitWalletJob(makeReq(['Treasurer'], JOB_DATA));

      expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
    });

    it('applies the role of the registered row when this instance has no config entry for the wallet', async () => {
      softwareWallet('Treasurer');
      serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
        enabled: true,
        wallets: [{ walletId: 'other', signerType: 'software' }],
        defaultMaxAttempts: 3,
      });
      const handlers = boot();

      await expect(handlers.SubmitWalletJob(makeReq([], JOB_DATA))).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining("requires role 'Treasurer'"),
      });
      expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
    });

    it('needs both roles on an HSM wallet that has its own', async () => {
      serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({
        enabled: true,
        wallets: [{ walletId: 'treasury', signerType: 'hsm', requiresRole: 'Treasurer' }],
        defaultMaxAttempts: 3,
      });
      jobStoreMock.readWalletForUpdate.mockResolvedValue({ walletId: 'treasury', signerType: 'hsm', enabled: true, requiresRole: 'Treasurer' });
      const handlers = boot();

      await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA))).rejects.toThrow(/requires role 'Treasurer'/);
      await expect(handlers.SubmitWalletJob(makeReq(['Treasurer'], JOB_DATA))).rejects.toThrow(/requires role 'HsmSigner'/);
      expect(jobStoreMock.insertJob).not.toHaveBeenCalled();

      await handlers.SubmitWalletJob(makeReq(['HsmSigner', 'Treasurer'], JOB_DATA));
      expect(jobStoreMock.insertJob).toHaveBeenCalledTimes(1);
    });
  });
});

describe('CardanoWorkerService.SubmitWalletJob validation', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['walletId is missing', { ...JOB_DATA, walletId: '  ' }, 'walletId is required'],
    ['requestJson is missing', { ...JOB_DATA, requestJson: '' }, 'requestJson is required'],
    ['requestJson is not JSON', { ...JOB_DATA, requestJson: 'not-json' }, 'requestJson'],
    ['requestJson is null', { ...JOB_DATA, requestJson: 'null' }, 'requestJson must be a JSON object'],
    ['requestJson is an array', { ...JOB_DATA, requestJson: '[1]' }, 'requestJson must be a JSON object'],
    ['requestJson is a number', { ...JOB_DATA, requestJson: '7' }, 'requestJson must be a JSON object'],
    ['notBefore is unparseable', { ...JOB_DATA, notBefore: 'whenever' }, 'notBefore must be a valid timestamp'],
    ['idempotencyKey is oversized', { ...JOB_DATA, idempotencyKey: 'x'.repeat(101) }, 'idempotencyKey exceeds'],
  ];

  it.each(cases)('rejects with 400 when %s', async (_label, data, message) => {
    const handlers = boot();
    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], data))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(message),
    });
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('rejects when the worker is disabled or its config does not load', async () => {
    const handlers = boot();

    serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({ enabled: false, wallets: [] });
    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('not enabled'),
    });

    serverMock.loadWalletWorkerConfigFromEnv.mockImplementation(() => { throw new Error('WALLET_WORKER_WALLETS is malformed'); });
    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('malformed'),
    });
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('rejects unknown and disabled wallets', async () => {
    const handlers = boot();

    jobStoreMock.readWalletForUpdate.mockResolvedValue(null);
    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('Unknown wallet'),
    });

    jobStoreMock.readWalletForUpdate.mockResolvedValue({ walletId: 'treasury', signerType: 'hsm', enabled: false });
    await expect(handlers.SubmitWalletJob(makeReq(['HsmSigner'], JOB_DATA))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('is disabled'),
    });
    expect(jobStoreMock.insertJob).not.toHaveBeenCalled();
  });

  it('passes idempotency key, priority and notBefore through to the store', async () => {
    const handlers = boot();
    const notBefore = '2026-08-09T10:00:00.000Z';

    await handlers.SubmitWalletJob(makeReq(['HsmSigner'], {
      ...JOB_DATA, idempotencyKey: 'invoice-4711', priority: 10, notBefore,
    }));

    expect(jobStoreMock.insertJob).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      walletId: 'treasury',
      kind: 'simpleAda',
      idempotencyKey: 'invoice-4711',
      priority: 10,
      notBefore,
      maxAttempts: 3,
      createdBy: 'alice',
    }));
  });
});

describe('CardanoWorkerService job access control', () => {
  const OWN_JOB = {
    ID: 'job-1', walletId: 'treasury', kind: 'simpleAda', status: 'submitted', attempt: 1,
    txHash: 'a'.repeat(64), fee: 170000, errorCode: null, errorMessage: null,
    submittedAt: '2026-08-09T10:00:00.000Z', confirmedAt: null, finishedAt: null,
    createdBy: 'alice',
  };

  it('GetJobStatus returns the job of its creator with numeric fee as a string', async () => {
    jobStoreMock.getJobById.mockResolvedValue(OWN_JOB);
    const handlers = boot();

    const status = await handlers.GetJobStatus(makeReq([], { jobId: 'job-1' }));

    expect(status).toEqual({
      jobId: 'job-1', walletId: 'treasury', kind: 'simpleAda', status: 'submitted', attempt: 1,
      txHash: 'a'.repeat(64), fee: '170000', errorCode: null, errorMessage: null,
      submittedAt: '2026-08-09T10:00:00.000Z', confirmedAt: null, finishedAt: null,
    });
  });

  it('GetJobStatus hides a foreign job behind the same 404 as a missing one', async () => {
    const handlers = boot();

    // Assert the status, not the mechanism: handleRequest remaps anything that is
    // not a BackendError to 500.
    jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, createdBy: 'bob' });
    await expect(handlers.GetJobStatus(makeReq([], { jobId: 'job-1' }))).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining('job-1'),
    });

    jobStoreMock.getJobById.mockResolvedValue(null);
    await expect(handlers.GetJobStatus(makeReq([], { jobId: 'job-1' }))).rejects.toThrow(/not found/);
  });

  it('GetJobStatus lets an Admin read foreign jobs', async () => {
    jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, createdBy: 'bob' });
    const handlers = boot();

    const status = await handlers.GetJobStatus(makeReq(['Admin'], { jobId: 'job-1' })) as { jobId: string };
    expect(status.jobId).toBe('job-1');
  });

  describe('GetJobStatus with waitMs', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('answers at once when the job is already terminal', async () => {
      jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, status: 'confirmed' });

      const status = await boot().GetJobStatus(makeReq([], { jobId: 'job-1', waitMs: 20_000 })) as { status: string };

      expect(status.status).toBe('confirmed');
      expect(jobStoreMock.getJobById).toHaveBeenCalledTimes(1);
    });

    it('reads again every second and answers when the job becomes terminal', async () => {
      jobStoreMock.getJobById
        .mockResolvedValueOnce(OWN_JOB)
        .mockResolvedValueOnce(OWN_JOB)
        .mockResolvedValue({ ...OWN_JOB, status: 'failed', errorCode: 'TX_DROPPED' });

      const pending = boot().GetJobStatus(makeReq([], { jobId: 'job-1', waitMs: 20_000 })) as Promise<{ status: string; errorCode: string }>;
      await vi.advanceTimersByTimeAsync(2000);

      await expect(pending).resolves.toMatchObject({ status: 'failed', errorCode: 'TX_DROPPED' });
      expect(jobStoreMock.getJobById).toHaveBeenCalledTimes(3);
    });

    it('answers with the open state when the time is up', async () => {
      jobStoreMock.getJobById.mockResolvedValue(OWN_JOB);

      const pending = boot().GetJobStatus(makeReq([], { jobId: 'job-1', waitMs: 2500 })) as Promise<{ status: string }>;
      await vi.advanceTimersByTimeAsync(3000);

      await expect(pending).resolves.toMatchObject({ status: 'submitted' });
      expect(jobStoreMock.getJobById).toHaveBeenCalledTimes(3);
    });

    it('stops waiting when the client has gone', async () => {
      jobStoreMock.getJobById.mockResolvedValue(OWN_JOB);
      const req = { ...makeReq([], { jobId: 'job-1', waitMs: 20_000 }), http: { res: { destroyed: true } } };

      await expect(boot().GetJobStatus(req)).resolves.toMatchObject({ status: 'submitted' });
      expect(jobStoreMock.getJobById).toHaveBeenCalledTimes(1);
    });

    it('does not wait for a foreign job', async () => {
      jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, createdBy: 'bob' });

      await expect(boot().GetJobStatus(makeReq([], { jobId: 'job-1', waitMs: 20_000 }))).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  it('GetJobStatus and CancelJob require a jobId', async () => {
    const handlers = boot();
    for (const action of ['GetJobStatus', 'CancelJob']) {
      await expect(handlers[action](makeReq([], {}))).rejects.toMatchObject({
        statusCode: 400, message: expect.stringContaining('jobId is required'),
      });
    }
  });

  it('CancelJob cancels a pending job of its creator', async () => {
    jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, status: 'pending' });
    jobStoreMock.markCancelled.mockResolvedValue(true);
    const handlers = boot();

    await expect(handlers.CancelJob(makeReq([], { jobId: 'job-1' }))).resolves.toBe(true);
    expect(jobStoreMock.markCancelled).toHaveBeenCalledWith(expect.anything(), 'job-1');
  });

  it('CancelJob refuses a job that already left pending', async () => {
    jobStoreMock.getJobById.mockResolvedValue(OWN_JOB); // submitted
    jobStoreMock.markCancelled.mockResolvedValue(false);
    const handlers = boot();

    await expect(handlers.CancelJob(makeReq([], { jobId: 'job-1' }))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('only pending jobs can be cancelled'),
    });
  });

  it('CancelJob 404s on a foreign job instead of cancelling it', async () => {
    jobStoreMock.getJobById.mockResolvedValue({ ...OWN_JOB, status: 'pending', createdBy: 'bob' });
    const handlers = boot();

    await expect(handlers.CancelJob(makeReq([], { jobId: 'job-1' }))).rejects.toThrow(/not found/);
    expect(jobStoreMock.markCancelled).not.toHaveBeenCalled();
  });
});

describe('CardanoWorkerService worker control', () => {
  it('GetWorkerStatus reports the live worker plus the queue depth', async () => {
    workerMock.getWalletWorker.mockReturnValue({
      getStatusSummary: () => ({ running: true, wallets: ['treasury'], executing: ['treasury'], awaitingConfirmation: 2 }),
    });
    jobStoreMock.countPendingJobs.mockResolvedValue(3);
    jobStoreMock.countJobs.mockResolvedValue(1);
    const handlers = boot();

    await expect(handlers.GetWorkerStatus(makeReq([], {}))).resolves.toEqual({
      running: true, wallets: ['treasury'], executing: ['treasury'], awaitingConfirmation: 2, pendingJobs: 3, unresolvedJobs: 1,
    });
    expect(jobStoreMock.countJobs).toHaveBeenCalledWith(fakeDb, 'unresolved');
  });

  it('GetWorkerStatus falls back to a stopped summary when no worker runs here', async () => {
    workerMock.getWalletWorker.mockReturnValue(undefined);
    // clearAllMocks() clears calls but keeps implementations — be explicit.
    jobStoreMock.countPendingJobs.mockResolvedValue(0);
    jobStoreMock.countJobs.mockResolvedValue(0);
    const handlers = boot();

    await expect(handlers.GetWorkerStatus(makeReq([], {}))).resolves.toEqual({
      running: false, wallets: [], executing: [], awaitingConfirmation: 0, pendingJobs: 0, unresolvedJobs: 0,
    });
  });

  it('PauseWorker stops the local instance', async () => {
    const handlers = boot();

    await expect(handlers.PauseWorker(makeReq(['Admin'], {}))).resolves.toBe(true);
    expect(workerMock.stopWalletWorker).toHaveBeenCalledTimes(1);
  });

  it('ResumeWorker starts the worker from the current config', async () => {
    const config = { enabled: true, wallets: [{ walletId: 'treasury', signerType: 'hsm' }], defaultMaxAttempts: 3 };
    serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue(config);
    const handlers = boot();

    await expect(handlers.ResumeWorker(makeReq(['Admin'], {}))).resolves.toBe(true);
    expect(workerMock.startWalletWorker).toHaveBeenCalledWith({
      client: { network: 'preview' },
      indexer: { indexer: true },
      network: 'preview',
      config,
    });
  });

  it('ResumeWorker refuses while the worker is disabled or misconfigured', async () => {
    const handlers = boot();

    serverMock.loadWalletWorkerConfigFromEnv.mockReturnValue({ enabled: false, wallets: [] });
    await expect(handlers.ResumeWorker(makeReq(['Admin'], {}))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('not enabled'),
    });

    serverMock.loadWalletWorkerConfigFromEnv.mockImplementation(() => { throw new Error('no wallets configured'); });
    await expect(handlers.ResumeWorker(makeReq(['Admin'], {}))).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining('no wallets configured'),
    });
    expect(workerMock.startWalletWorker).not.toHaveBeenCalled();
  });
});

describe('CardanoWorkerService.ResolveJob', () => {
  const unresolved = { ID: 'job-1', walletId: 'treasury', kind: 'simpleAda', status: 'unresolved', txHash: 'a'.repeat(64), resolution: null };
  const reqWithEvents = (data: Record<string, unknown>) => {
    const succeeded: Array<() => void> = [];
    return { ...makeReq(['Admin'], data), on: (event: string, fn: () => void) => { if (event === 'succeeded') succeeded.push(fn); }, succeeded };
  };

  it('refuses a job that is not unresolved', async () => {
    jobStoreMock.getJobById.mockResolvedValue({ ...unresolved, status: 'submitted' });
    await expect(boot().ResolveJob(reqWithEvents({ jobId: 'job-1', outcome: 'failed' }))).rejects.toThrow(/only an unresolved job/);
    expect(jobStoreMock.resolveUnresolvedJob).not.toHaveBeenCalled();
  });

  it('refuses a txHash of another transaction', async () => {
    jobStoreMock.getJobById.mockResolvedValue(unresolved);
    await expect(boot().ResolveJob(reqWithEvents({ jobId: 'job-1', outcome: 'confirmed', txHash: 'f'.repeat(64) }))).rejects.toThrow(/is not the transaction of this record/);
  });

  it('resolves with the note, counts it for the wallet and sends the terminal event after the commit', async () => {
    jobStoreMock.getJobById.mockResolvedValueOnce(unresolved).mockResolvedValue({ ...unresolved, status: 'confirmed', resolution: 'confirmed by alice' });
    const req = reqWithEvents({ jobId: 'job-1', outcome: 'confirmed', txHash: 'A'.repeat(64), note: 'seen on an explorer' });
    const result = await boot().ResolveJob(req);
    expect(jobStoreMock.resolveUnresolvedJob).toHaveBeenCalledWith(fakeDb, 'job-1', 'confirmed', expect.stringMatching(/^confirmed by alice at .*: seen on an explorer$/));
    expect(jobStoreMock.bumpWalletStats).toHaveBeenCalledWith(fakeDb, 'treasury', 'confirmed');
    expect(result).toMatchObject({ jobId: 'job-1', status: 'confirmed' });
    expect(req.succeeded).toHaveLength(1);
  });
});
