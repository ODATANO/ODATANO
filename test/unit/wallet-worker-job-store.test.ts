/**
 * Wallet worker job store over a small in-memory CQL store: job state machine, idempotency,
 * crash recovery and the per-wallet lease.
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
    _with: (_store: undefined, fn: () => unknown) => fn(),
  };
  return { default: cdsMock, ...cdsMock };
});

vi.mock('#cds-models/odatano/cardano', () => ({
  CardanoWalletJobs: 'odatano.cardano.CardanoWalletJobs',
  CardanoWorkerWallets: 'odatano.cardano.CardanoWorkerWallets',
}));

import {
  insertJob,
  getJobById,
  findNextDueJob,
  findSubmittedJobs,
  walletHasActiveJob,
  findOrphanedSubmittingJob,
  listWallets,
  releaseDedupClaim,
  markBuilding,
  markSubmitting,
  markSubmitted,
  markConfirmed,
  dedupKeyFor,
  markFailed,
  markFailedAfterSend,
  markCancelled,
  requeueForRetry,
  recoverInterruptedJobs,
  upsertWalletRegistration,
  readWallet,
  tryAcquireWalletLease,
  renewWalletLease,
  releaseWalletLease,
  bumpWalletStats,
  JOB_ERROR_CODES,
} from '../../srv/blockchain/wallet-worker/job-store';
import { normalizeBackendError } from '../../srv/utils/errors';

// ---- Tiny in-memory CQL interpreter -----------------------------------------

type Row = Record<string, unknown>;
type Query = { _op: string; entity: string; where?: Row; set?: Row; entries?: Row | Row[]; orderBy?: unknown[] };

function makeStore() {
  const tables = new Map<string, Row[]>();
  const table = (name: string) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };
  // Object predicates as cds.ql reads them: keys are ANDed, an `or` key adds an alternative.
  const matches = (row: Row, where?: Row): boolean => {
    if (!where) return true;
    const { or, ...rest } = where as Row & { or?: Row };
    const all = Object.entries(rest).every(([k, v]) => {
      if (k === 'and') return matches(row, v as Row);
      if (v !== null && typeof v === 'object' && 'in' in (v as Row)) {
        return ((v as { in: unknown[] }).in).includes(row[k]);
      }
      if (v !== null && typeof v === 'object' && '<=' in (v as Row)) {
        return row[k] != null && String(row[k]) <= String((v as Row)['<=']);
      }
      if (v !== null && typeof v === 'object' && '<' in (v as Row)) {
        return row[k] != null && String(row[k]) < String((v as Row)['<']);
      }
      return row[k] === v || (v === null && (row[k] === null || row[k] === undefined));
    });
    return all || (or !== undefined && matches(row, or));
  };
  const dispatchOrder = (rows: Row[]): Row[] => [...rows].sort((a, b) =>
    (Number(a.priority ?? 0) - Number(b.priority ?? 0)) ||
    String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  const db = {
    run: vi.fn(async (raw: Query & { _q?: Query }) => {
      // SELECT chains carry their data under `_q`; INSERT/UPDATE are flat.
      const q = raw._q ?? raw;
      const rows = table(q.entity);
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
          const entries = Array.isArray(q.entries) ? q.entries : [q.entries!];
          for (const e of entries) {
            // Mirror the deployed `dedup` UNIQUE constraint on the jobs table (SQLite table
            // constraint / HANA unique inverted index) so the fake gives the same guarantee.
            if (q.entity === 'odatano.cardano.CardanoWalletJobs'
              && rows.some(r => r.dedupKey === e.dedupKey)) {
              throw Object.assign(
                new Error('UNIQUE constraint failed: odatano_cardano_CardanoWalletJobs.dedupKey'),
                { code: 'SQLITE_CONSTRAINT_UNIQUE' },
              );
            }
          }
          rows.push(...entries.map(e => ({ ...e })));
          return entries.length;
        }
        case 'UPDATE': {
          let n = 0;
          for (const row of rows) {
            if (matches(row, q.where)) { Object.assign(row, q.set); n++; }
          }
          return n;
        }
        default:
          throw new Error(`Unsupported op ${q._op}`);
      }
    }),
    tables,
  };
  return db;
}

const JOBS = 'odatano.cardano.CardanoWalletJobs';
const WALLETS = 'odatano.cardano.CardanoWorkerWallets';

describe('job-store: insertJob + idempotency', () => {
  it('inserts a pending job with defaults', async () => {
    const db = makeStore();
    const result = await insertJob(db as never, {
      walletId: 'w1', kind: 'simpleAda', request: '{"lovelaceAmount":"1000000"}', createdBy: 'alice',
    });

    expect(result.deduplicated).toBe(false);
    expect(result.status).toBe('pending');
    const row = db.tables.get(JOBS)![0];
    expect(row).toMatchObject({
      walletId: 'w1', kind: 'simpleAda', status: 'pending', attempt: 0, maxAttempts: 3, priority: 100, createdBy: 'alice',
    });
  });

  it('refuses one key for another wallet or kind with 409: a key names one job per user', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', idempotencyKey: 'k1', createdBy: 'alice' });

    await expect(insertJob(db as never, { walletId: 'w2', kind: 'simpleAda', request: '{}', idempotencyKey: 'k1', createdBy: 'alice' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ODATANO_IDEMPOTENCY_KEY_CONFLICT' });
    await expect(insertJob(db as never, { walletId: 'w1', kind: 'payout', request: '{}', idempotencyKey: 'k1', createdBy: 'alice' }))
      .rejects.toMatchObject({ statusCode: 409 });
    // another user's key of the same text is another job
    const other = await insertJob(db as never, { walletId: 'w2', kind: 'payout', request: '{}', idempotencyKey: 'k1', createdBy: 'bob' });
    expect(other.jobId).not.toBe(first.jobId);
    expect(db.tables.get(JOBS)).toHaveLength(2);
  });

  it('dedupes on (walletId, kind, idempotencyKey) for non-failed rows', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    const second = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });

    expect(second.deduplicated).toBe(true);
    expect(second.jobId).toBe(first.jobId);
    expect(db.tables.get(JOBS)).toHaveLength(1);
  });

  it('does NOT dedupe against failed rows (retry path)', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    await markBuilding(db as never, first.jobId, 1);
    await markFailed(db as never, first.jobId, 'X', new Error('boom'));

    const second = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    expect(second.deduplicated).toBe(false);
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('does NOT dedupe against cancelled rows (the key is freed, not burned)', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    await markCancelled(db as never, first.jobId);

    const second = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    expect(second.deduplicated).toBe(false);
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('claims the key while active and hands it back on a terminal state', async () => {
    const db = makeStore();
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });
    const row = () => db.tables.get(JOBS)!.find(r => r.ID === jobId)!;

    expect(row().dedupKey).toBe('k1');
    await markBuilding(db as never, jobId, 1);
    await markFailed(db as never, jobId, 'X', new Error('boom'));
    // The claim moves to the row's own ID; the caller-visible key stays for audit.
    expect(row().dedupKey).toBe(jobId);
    expect(row().idempotencyKey).toBe('k1');
  });

  it('releaseDedupClaim frees a key without touching the rest of the row', async () => {
    const db = makeStore();
    const { jobId } = await insertJob(db as never, {
      walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1',
    });

    await releaseDedupClaim(db as never, jobId);

    const row = db.tables.get(JOBS)!.find(r => r.ID === jobId)!;
    expect(row.dedupKey).toBe(jobId);
    expect(row).toMatchObject({ status: 'pending', idempotencyKey: 'k1' });
    // The key is reusable immediately — a fresh job can claim it.
    const next = await insertJob(db as never, {
      walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1',
    });
    expect(next.deduplicated).toBe(false);
  });

  it('keyless jobs never contend for the constraint', async () => {
    const db = makeStore();
    const a = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}' });
    const b = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}' });

    expect(b.deduplicated).toBe(false);
    expect(b.jobId).not.toBe(a.jobId);
    expect(db.tables.get(JOBS)).toHaveLength(2);
    // dedupKey falls back to the row's own ID, which is unique by construction.
    expect(db.tables.get(JOBS)!.map(r => r.dedupKey)).toEqual([a.jobId, b.jobId]);
  });

  it('returns the winner when a concurrent transaction claims the key first', async () => {
    const db = makeStore();
    const inner = db.run;
    let raced = false;
    // Simulate the real race: our lookup sees nothing, then the other transaction
    // commits its job before our INSERT reaches the database.
    db.run = vi.fn(async (query: never) => {
      const result = await inner(query);
      const op = ((query as { _q?: { _op?: string } })._q ?? query as { _op?: string })._op;
      if (!raced && op === 'SELECT.one') {
        raced = true;
        await inner({
          _op: 'INSERT', entity: JOBS,
          entries: { ID: 'winner-job', walletId: 'w1', kind: 'mint', status: 'pending', idempotencyKey: 'k1', dedupKey: 'k1', request: '{}' },
        } as never);
      }
      return result;
    }) as typeof db.run;

    const result = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1' });

    // One job, one payment — the loser adopts the winner instead of inserting.
    expect(result).toEqual({ jobId: 'winner-job', status: 'pending', deduplicated: true });
    expect(db.tables.get(JOBS)).toHaveLength(1);
  });

  it('scopes the idempotency key to the submitting principal: two owners, same key, two jobs', async () => {
    const db = makeStore();
    const agentA = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'order-1', createdBy: 'agent:aaaa' });
    const agentB = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'order-1', createdBy: 'agent:bbbb' });

    // Neither is a dedup of the other; each owns a job.
    expect(agentB.deduplicated).toBe(false);
    expect(agentB.jobId).not.toBe(agentA.jobId);
    expect(db.tables.get(JOBS)).toHaveLength(2);

    // The same owner retrying IS deduplicated, and the claims differ per owner
    // while the caller-visible key is kept verbatim for both.
    const retry = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'order-1', createdBy: 'agent:aaaa' });
    expect(retry).toEqual({ jobId: agentA.jobId, status: 'pending', deduplicated: true });
    const rows = db.tables.get(JOBS)!;
    expect(rows.map(r => r.idempotencyKey)).toEqual(['order-1', 'order-1']);
    expect(rows[0]!.dedupKey).not.toBe(rows[1]!.dedupKey);
    expect(rows[0]!.dedupKey).toBe(dedupKeyFor('agent:aaaa', 'order-1'));
    expect(String(rows[0]!.dedupKey).length).toBeLessThanOrEqual(100);
  });

  it('dedupKeyFor keeps an owner-less key verbatim and hashes an owned one deterministically', () => {
    expect(dedupKeyFor(null, 'k1')).toBe('k1');
    expect(dedupKeyFor('', 'k1')).toBe('k1');
    expect(dedupKeyFor('alice', 'k1')).toBe(dedupKeyFor('alice', 'k1'));
    expect(dedupKeyFor('alice', 'k1')).not.toBe(dedupKeyFor('bob', 'k1'));
    expect(dedupKeyFor('alice', 'k1')).not.toBe('k1');
  });

  it('reports a transition as done by THIS call only: the second markConfirmed is false', async () => {
    const db = makeStore();
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'mint', request: '{}' });
    await markBuilding(db as never, jobId, 1);
    await markSubmitting(db as never, jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'cafe', fee: '1' });
    await markSubmitted(db as never, jobId, 'a'.repeat(64));

    expect(await markConfirmed(db as never, jobId)).toBe(true);
    // Already confirmed: the row is in the target state, but this call moved nothing.
    expect(await markConfirmed(db as never, jobId)).toBe(false);
    // Same for a competing terminal transition.
    expect(await markFailed(db as never, jobId, 'X', new Error('late'))).toBe(false);
    expect(db.tables.get(JOBS)![0]!.status).toBe('confirmed');
  });

  it('propagates a non-uniqueness insert failure instead of reporting a dedup', async () => {
    const db = makeStore();
    const inner = db.run;
    db.run = vi.fn(async (query: never) => {
      const op = ((query as { _q?: { _op?: string } })._q ?? query as { _op?: string })._op;
      if (op === 'INSERT') throw new Error('database is locked');
      return inner(query);
    }) as typeof db.run;

    await expect(insertJob(db as never, {
      walletId: 'w1', kind: 'mint', request: '{}', idempotencyKey: 'k1',
    })).rejects.toThrow('database is locked');
  });
});

describe('job-store: state machine transitions', () => {
  async function seedPending(db: ReturnType<typeof makeStore>): Promise<string> {
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}' });
    return jobId;
  }

  it('walks the happy path pending → building → submitting → submitted → confirmed', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);

    expect(await markBuilding(db as never, jobId, 1)).toBe(true);
    expect((await getJobById(db as never, jobId))!.attempt).toBe(1);

    expect(await markSubmitting(db as never, jobId, {
      txHash: 'a'.repeat(64), unsignedTxCbor: 'dead', signedTxCbor: 'beef', fee: '170000',
    })).toBe(true);
    // The signed artifacts are durable BEFORE the tx is sent — that is the point.
    const submitting = (await getJobById(db as never, jobId))!;
    expect(submitting.status).toBe('submitting');
    expect(submitting.txHash).toBe('a'.repeat(64));
    expect(submitting.signedTxCbor).toBe('beef');
    expect(submitting.unsignedTxCbor).toBe('dead');
    expect(submitting.fee).toBe(170000);
    expect(submitting.submittedAt).toBeTruthy();

    expect(await markSubmitted(db as never, jobId, 'a'.repeat(64))).toBe(true);
    expect((await getJobById(db as never, jobId))!.status).toBe('submitted');

    expect(await markConfirmed(db as never, jobId)).toBe(true);
    const confirmed = (await getJobById(db as never, jobId))!;
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.finishedAt).toBeTruthy();
  });

  it('refuses illegal transitions (guarded WHERE)', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);

    // submitting requires building
    expect(await markSubmitting(db as never, jobId, { txHash: 'x', unsignedTxCbor: null, signedTxCbor: 'y', fee: null })).toBe(false);
    // submitted requires submitting
    expect(await markSubmitted(db as never, jobId, 'x')).toBe(false);
    // confirmed requires submitted
    expect(await markConfirmed(db as never, jobId)).toBe(false);
    // cancel works from pending only
    expect(await markCancelled(db as never, jobId)).toBe(true);
    // and building cannot claim a cancelled job
    expect(await markBuilding(db as never, jobId, 1)).toBe(false);
  });

  it('requeueForRetry moves building back to pending with backoff notBefore', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);
    await markBuilding(db as never, jobId, 1);

    const notBefore = new Date(Date.now() + 10_000).toISOString();
    expect(await requeueForRetry(db as never, jobId, new Error('provider down'), notBefore)).toBe(true);
    const row = (await getJobById(db as never, jobId))!;
    expect(row.status).toBe('pending');
    expect(row.attempt).toBe(1); // attempt survives, next claim increments
    expect(row.notBefore).toBe(notBefore);
    expect(row.errorMessage).toContain('provider down');
  });

  it('stores the text of the answer for a provider failure', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);
    await markBuilding(db as never, jobId, 1);
    const down = normalizeBackendError({ message: 'upstream at 10.0.0.9 died', response: { status: 502 } }, 'koios');

    expect(await requeueForRetry(db as never, jobId, down)).toBe(true);
    expect((await getJobById(db as never, jobId))!.errorMessage).toBe('koios: HTTP 502');
  });

  it('refuses to re-queue a submitting job — a stored tx is never rebuilt', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);
    await markBuilding(db as never, jobId, 1);
    await markSubmitting(db as never, jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'beef', fee: null });

    expect(await requeueForRetry(db as never, jobId, new Error('submit timed out'))).toBe(false);
    const row = (await getJobById(db as never, jobId))!;
    expect(row.status).toBe('submitting');
    expect(row.signedTxCbor).toBe('beef');
  });

  it('findNextDueJob skips a job whose notBefore lies ahead, however high its priority', async () => {
    const db = makeStore();
    const later = new Date(Date.now() + 60_000).toISOString();
    await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', notBefore: later, priority: 1 });
    expect(await findNextDueJob(db as never, 'w1')).toBeNull();

    const { jobId: dueNow } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', priority: 50 });
    expect(await findNextDueJob(db as never, 'w1')).toMatchObject({ ID: dueNow, walletId: 'w1', priority: 50 });
    // the waiting job goes first once its time has come
    const afterwards = await findNextDueJob(db as never, 'w1', new Date(Date.now() + 120_000));
    expect(afterwards?.priority).toBe(1);
  });

  it('findNextDueJob answers one job of the asked wallet: lowest priority number, then oldest', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{"n":1}', priority: 50 });
    await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{"n":2}', priority: 50 });
    await insertJob(db as never, { walletId: 'w2', kind: 'simpleAda', request: '{}', priority: 1 });
    const rows = db.tables.get(JOBS)!;
    rows[0].createdAt = '2026-01-01T00:00:00.000Z';
    rows[1].createdAt = '2026-01-01T00:00:01.000Z';

    const next = await findNextDueJob(db as never, 'w1');
    expect(next).toEqual({ ID: first.jobId, walletId: 'w1', priority: 50, createdAt: '2026-01-01T00:00:00.000Z' });
    // no payload columns are read
    expect(db.run.mock.calls.at(-1)![0]._q).toMatchObject({ columns: ['ID', 'walletId', 'priority', 'createdAt'] });
    expect(await findNextDueJob(db as never, 'w3')).toBeNull();
  });

  it('walletHasActiveJob covers building, submitting AND submitted', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);
    expect(await walletHasActiveJob(db as never, 'w1')).toBe(false);
    await markBuilding(db as never, jobId, 1);
    expect(await walletHasActiveJob(db as never, 'w1')).toBe(true);
    await markSubmitting(db as never, jobId, { txHash: 'x', unsignedTxCbor: null, signedTxCbor: 'y', fee: null });
    expect(await walletHasActiveJob(db as never, 'w1')).toBe(true);
    await markSubmitted(db as never, jobId, 'x');
    expect(await walletHasActiveJob(db as never, 'w1')).toBe(true);
    await markConfirmed(db as never, jobId);
    expect(await walletHasActiveJob(db as never, 'w1')).toBe(false);
  });

  it('a submitting job still holds its idempotency key (no duplicate payment on retry)', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', idempotencyKey: 'invoice-1' });
    await markBuilding(db as never, first.jobId, 1);
    await markSubmitting(db as never, first.jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'beef', fee: null });

    const retry = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', idempotencyKey: 'invoice-1' });

    expect(retry.deduplicated).toBe(true);
    expect(retry.jobId).toBe(first.jobId);
    expect(db.tables.get(JOBS)).toHaveLength(1);
  });

  it('a job failed after its transaction may have been sent keeps the key: the retry gets that job', async () => {
    const db = makeStore();
    const request = '{"lovelaceAmount":"5"}';
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request, idempotencyKey: 'invoice-1' });
    await markBuilding(db as never, first.jobId, 1);
    await markSubmitting(db as never, first.jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'beef', fee: null });
    await markSubmitted(db as never, first.jobId, 'a'.repeat(64));

    expect(await markFailedAfterSend(db as never, first.jobId, JOB_ERROR_CODES.TX_DROPPED, new Error('unseen'))).toBe(true);
    const retry = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request, idempotencyKey: 'invoice-1' });

    expect(retry).toEqual({ jobId: first.jobId, status: 'failed', deduplicated: true });
    expect(db.tables.get(JOBS)).toHaveLength(1);
    expect(db.tables.get(JOBS)![0].dedupKey).toBe('invoice-1');
  });

  it('markFailed does not touch a job whose transaction may have been sent', async () => {
    const db = makeStore();
    const first = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', idempotencyKey: 'invoice-1' });
    await markBuilding(db as never, first.jobId, 1);
    await markSubmitting(db as never, first.jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'beef', fee: null });

    expect(await markFailed(db as never, first.jobId, 'X', new Error('boom'))).toBe(false);

    const row = db.tables.get(JOBS)![0];
    expect(row.status).toBe('submitting');
    expect(row.dedupKey).toBe('invoice-1');
  });

  it('markFailedAfterSend does not touch a job that never sent', async () => {
    const db = makeStore();
    const jobId = await seedPending(db);

    expect(await markFailedAfterSend(db as never, jobId, 'X', new Error('boom'))).toBe(false);
  });

  it('answers a retry in another key order with the job, and another request under the key with 409', async () => {
    const db = makeStore();
    const base = { walletId: 'w1', kind: 'simpleAda' as const, idempotencyKey: 'invoice-1' };
    const first = await insertJob(db as never, { ...base, request: '{"recipientAddress":"addr1","lovelaceAmount":"5"}' });

    const same = await insertJob(db as never, { ...base, request: '{"lovelaceAmount":"5", "recipientAddress":"addr1"}' });
    expect(same).toEqual({ jobId: first.jobId, status: 'pending', deduplicated: true });

    await expect(insertJob(db as never, { ...base, request: '{"recipientAddress":"addr1","lovelaceAmount":"6"}' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ODATANO_IDEMPOTENCY_KEY_CONFLICT' });
    // an integer above 2^53 is compared digit by digit
    const big = await insertJob(db as never, { ...base, idempotencyKey: 'invoice-2', request: '{"lovelaceAmount":90071992547409931}' });
    await expect(insertJob(db as never, { ...base, idempotencyKey: 'invoice-2', request: '{"lovelaceAmount":90071992547409932}' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(big.deduplicated).toBe(false);
  });
});

describe('job-store: crash recovery', () => {
  it('fails building jobs and returns submitted jobs for reconciliation', async () => {
    const db = makeStore();
    const { jobId: interrupted } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}' });
    await markBuilding(db as never, interrupted, 1);
    const { jobId: inChain } = await insertJob(db as never, { walletId: 'w2', kind: 'mint', request: '{}' });
    await markBuilding(db as never, inChain, 1);
    await markSubmitting(db as never, inChain, { txHash: 'b'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'cc', fee: null });
    await markSubmitted(db as never, inChain, 'b'.repeat(64));

    const result = await recoverInterruptedJobs(db as never);

    expect(result.failedBuilding).toBe(1);
    expect(result.submittedToReconcile.map(j => j.ID)).toEqual([inChain]);
    const failed = (await getJobById(db as never, interrupted))!;
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toBe(JOB_ERROR_CODES.PROCESS_RESTART);
    // The submitted job is NOT failed — the chain decides.
    expect((await getJobById(db as never, inChain))!.status).toBe('submitted');
  });

  it('never fails a job interrupted around submit — it is returned for reconciliation', async () => {
    const db = makeStore();
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}', idempotencyKey: 'k1' });
    await markBuilding(db as never, jobId, 1);
    await markSubmitting(db as never, jobId, { txHash: 'd'.repeat(64), unsignedTxCbor: 'dead', signedTxCbor: 'beef', fee: '170000' });

    const result = await recoverInterruptedJobs(db as never);

    expect(result.failedBuilding).toBe(0);
    expect(result.submittingToReconcile.map(j => j.ID)).toEqual([jobId]);
    const row = (await getJobById(db as never, jobId))!;
    expect(row.status).toBe('submitting');
    expect(row.signedTxCbor).toBe('beef'); // the exact bytes that may be on-chain
  });
});

describe('job-store: findOrphanedSubmittingJob', () => {
  async function seedSubmitting(db: ReturnType<typeof makeStore>): Promise<string> {
    await upsertWalletRegistration(db as never, {
      walletId: 'w1', signerType: 'software', address: 'addr_test1x', publicKeyHash: 'f'.repeat(56),
    });
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}' });
    await markBuilding(db as never, jobId, 1);
    await markSubmitting(db as never, jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'beef', fee: null });
    return jobId;
  }

  it('returns the stuck row when no live executor holds the wallet lease', async () => {
    const db = makeStore();
    const jobId = await seedSubmitting(db);
    expect((await findOrphanedSubmittingJob(db as never, 'w1'))!.ID).toBe(jobId);
  });

  it('leaves the row alone while the wallet lease is held (executor still working)', async () => {
    const db = makeStore();
    await seedSubmitting(db);
    await tryAcquireWalletLease(db as never, 'w1', 'other-instance');

    expect(await findOrphanedSubmittingJob(db as never, 'w1')).toBeNull();
    // …and it becomes claimable again once that lease expires.
    const afterTtl = new Date(Date.now() + 60_000);
    expect(await findOrphanedSubmittingJob(db as never, 'w1', afterTtl)).not.toBeNull();
  });
});

describe('job-store: per-wallet lease', () => {
  async function seedWallet(db: ReturnType<typeof makeStore>) {
    await upsertWalletRegistration(db as never, {
      walletId: 'w1', signerType: 'software', address: 'addr_test1x', publicKeyHash: 'f'.repeat(56),
    });
  }

  it('acquires a free lease and blocks a second owner until expiry', async () => {
    const db = makeStore();
    await seedWallet(db);

    expect(await tryAcquireWalletLease(db as never, 'w1', 'owner-A')).toBe(true);
    expect(await tryAcquireWalletLease(db as never, 'w1', 'owner-B')).toBe(false);

    // After TTL expiry the lease is up for grabs.
    const past = new Date(Date.now() + 60_000);
    expect(await tryAcquireWalletLease(db as never, 'w1', 'owner-B', past)).toBe(true);
  });

  it('renew succeeds for the owner only; release never clears a successor', async () => {
    const db = makeStore();
    await seedWallet(db);
    await tryAcquireWalletLease(db as never, 'w1', 'owner-A');

    expect(await renewWalletLease(db as never, 'w1', 'owner-B')).toBe(false);
    expect(await renewWalletLease(db as never, 'w1', 'owner-A')).toBe(true);

    await releaseWalletLease(db as never, 'w1', 'owner-B'); // no-op
    expect((await readWallet(db as never, 'w1'))!.leaseOwner).toBe('owner-A');
    await releaseWalletLease(db as never, 'w1', 'owner-A');
    expect((await readWallet(db as never, 'w1'))!.leaseOwner).toBeNull();
  });

  it('refuses a lease on a disabled wallet', async () => {
    const db = makeStore();
    await seedWallet(db);
    db.tables.get(WALLETS)![0].enabled = false;
    expect(await tryAcquireWalletLease(db as never, 'w1', 'owner-A')).toBe(false);
  });

  it('listWallets returns every registered wallet, normalized', async () => {
    const db = makeStore();
    await seedWallet(db);
    await upsertWalletRegistration(db as never, {
      walletId: 'w2', signerType: 'hsm', address: 'addr_test1y', publicKeyHash: 'e'.repeat(56),
    });

    const wallets = await listWallets(db as never);

    expect(wallets.map(w => w.walletId)).toEqual(['w1', 'w2']);
    expect(wallets[1]).toMatchObject({ signerType: 'hsm', enabled: true, jobsConfirmed: 0, jobsFailed: 0 });
  });

  it('upsertWalletRegistration refreshes an existing row instead of duplicating it', async () => {
    const db = makeStore();
    await seedWallet(db);
    await upsertWalletRegistration(db as never, {
      walletId: 'w1', signerType: 'hsm', address: 'addr_test1_rotated', publicKeyHash: 'd'.repeat(56),
    });

    expect(db.tables.get(WALLETS)).toHaveLength(1);
    expect(await readWallet(db as never, 'w1')).toMatchObject({
      signerType: 'hsm', address: 'addr_test1_rotated',
    });
  });

  it('upsertWalletRegistration stores the wallet role and clears it when the config drops it', async () => {
    const db = makeStore();
    const wallet = { walletId: 'w9', signerType: 'software' as const, address: 'addr_test1_w9', publicKeyHash: 'c'.repeat(56) };

    await upsertWalletRegistration(db as never, { ...wallet, requiresRole: 'Treasurer' });
    expect((await readWallet(db as never, 'w9'))!.requiresRole).toBe('Treasurer');

    await upsertWalletRegistration(db as never, wallet);
    expect((await readWallet(db as never, 'w9'))!.requiresRole).toBeNull();
  });

  it('bumpWalletStats increments the matching counter', async () => {
    const db = makeStore();
    await seedWallet(db);
    await bumpWalletStats(db as never, 'w1', 'confirmed');
    await bumpWalletStats(db as never, 'w1', 'confirmed');
    await bumpWalletStats(db as never, 'w1', 'failed');
    const wallet = (await readWallet(db as never, 'w1'))!;
    expect(wallet.jobsConfirmed).toBe(2);
    expect(wallet.jobsFailed).toBe(1);
  });
});

describe('job-store: findSubmittedJobs', () => {
  it('returns only submitted rows', async () => {
    const db = makeStore();
    const { jobId } = await insertJob(db as never, { walletId: 'w1', kind: 'simpleAda', request: '{}' });
    await insertJob(db as never, { walletId: 'w2', kind: 'mint', request: '{}' });
    await markBuilding(db as never, jobId, 1);
    await markSubmitting(db as never, jobId, { txHash: 'a'.repeat(64), unsignedTxCbor: null, signedTxCbor: 'ff', fee: null });
    await markSubmitted(db as never, jobId, 'a'.repeat(64));

    const submitted = await findSubmittedJobs(db as never);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].ID).toBe(jobId);
  });
});
