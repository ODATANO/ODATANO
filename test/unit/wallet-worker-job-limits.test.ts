/**
 * Open-job limits of SubmitWalletJob (insertJob with `limits`) against the real model on an
 * in-memory SQLite, so the counts and the wallet lock run as SQL.
 */
import cds from '@sap/cds';
import path from 'path';
import type { Transaction as CapTransaction } from '@sap/cds';
import {
  insertJob, lockWalletQuery, openJobCountQuery, readWalletForUpdate, type InsertJobArgs,
} from '../../srv/blockchain/wallet-worker/job-store';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PostgresService = require('@cap-js/postgres/lib/PostgresService');

const { INSERT, UPDATE, DELETE } = cds.ql;
const NS = 'odatano.cardano';
const LIMITS = { perWallet: 3, perUser: 2 };

const submit = (args: Partial<InsertJobArgs> = {}) => cds.tx((tx) => insertJob(tx as unknown as CapTransaction, {
  walletId: 'w1', kind: 'simpleAda', request: '{"n":1}', createdBy: 'alice', limits: LIMITS, ...args,
}));
const setStatus = (jobId: string, status: string) =>
  cds.run(UPDATE.entity(`${NS}.CardanoWalletJobs`).set({ status }).where({ ID: jobId }));

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(db);
  await cds.run(INSERT.into(`${NS}.CardanoWorkerWallets`).entries([
    { walletId: 'w1', signerType: 'software', enabled: true },
    { walletId: 'w2', signerType: 'software', enabled: true },
  ]));
});

beforeEach(async () => {
  await cds.run(DELETE.from(`${NS}.CardanoWalletJobs`));
});

describe('insertJob with open-job limits', () => {
  it('refuses the caller above its limit with 429 and accepts another caller', async () => {
    await submit();
    await submit();
    await expect(submit()).rejects.toMatchObject({
      statusCode: 429, code: 'ODATANO_JOB_QUEUE_FULL', target: 'walletId',
      message: expect.stringContaining('You have 2 open jobs on wallet "w1", the limit is 2'),
    });
    await expect(submit({ createdBy: 'bob' })).resolves.toMatchObject({ status: 'pending', deduplicated: false });
  });

  it('refuses every caller once the wallet holds its limit', async () => {
    await submit();
    await submit({ createdBy: 'bob' });
    await submit({ createdBy: 'carol' });
    await expect(submit({ createdBy: 'dave' })).rejects.toMatchObject({
      statusCode: 429, message: expect.stringContaining('Wallet "w1" has 3 open jobs, the limit is 3'),
    });
    await expect(submit({ walletId: 'w2', createdBy: 'dave' })).resolves.toMatchObject({ status: 'pending' });
  });

  it('counts every status that is not finished', async () => {
    const a = await submit();
    const b = await submit();
    await setStatus(a.jobId, 'submitted');
    await setStatus(b.jobId, 'unresolved');
    await expect(submit()).rejects.toMatchObject({ statusCode: 429 });

    await setStatus(a.jobId, 'confirmed');
    await expect(submit()).resolves.toMatchObject({ status: 'pending' });
    await setStatus(b.jobId, 'failed');
    await expect(submit()).resolves.toMatchObject({ status: 'pending' });
  });

  it('answers a retry with the same idempotency key at the limit', async () => {
    const first = await submit({ idempotencyKey: 'k1' });
    await submit();
    await expect(submit({ idempotencyKey: 'k1' })).resolves.toEqual({ jobId: first.jobId, status: 'pending', deduplicated: true });
  });

  it('counts jobs without a caller together', async () => {
    await submit({ createdBy: null });
    await submit({ createdBy: null });
    await expect(submit({ createdBy: null })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('reads the wallet through the lock query', async () => {
    const wallet = await cds.tx((tx) => readWalletForUpdate(tx as unknown as CapTransaction, 'w1'));
    expect(wallet).toMatchObject({ walletId: 'w1', enabled: true });
  });
});

describe('job admission SQL on PostgreSQL', () => {
  // built per call: cds.model is loaded in beforeAll, after the tests are collected
  const sql = (q: unknown) => String(new PostgresService('db', cds.model, { kind: 'postgres', credentials: {} }).cqn2sql(q).sql);

  it('locks the wallet row', () => {
    expect(sql(lockWalletQuery('w1'))).toMatch(/ WHERE "\$c"\.walletId = \$1 LIMIT \$2 FOR UPDATE$/);
  });

  it('counts open jobs by wallet and status, the leading columns of the dispatch index', () => {
    expect(sql(openJobCountQuery('w1'))).toMatch(/ WHERE "\$c"\.walletId = \$1 and "\$c"\.status in \(\$2,\$3,\$4,\$5,\$6\) LIMIT \$7$/);
    expect(sql(openJobCountQuery('w1', 'alice'))).toMatch(/ and "\$c"\.createdBy = \$7 LIMIT \$8$/);
  });
});
