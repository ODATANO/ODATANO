/**
 * Chain crawler — sync-state cursor helpers. Mocks the @sap/cds CQL layer and drives the
 * cursor primitives through a fake `db.run`, asserting the CQL payloads, the cluster lease
 * and the CAP-10 numeric-as-string normalization.
 */

// UPDATE/INSERT builders echo their payload so tests can inspect what would be written.
vi.mock('@sap/cds', () => {
  const cdsMock = {
  log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  ql: {
    SELECT: { one: { from: () => ({ where: () => ({ _op: 'SELECT.one' }) }) } },
    INSERT: { into: () => ({ entries: (rows: unknown) => ({ _op: 'INSERT', entries: rows }) }) },
    UPDATE: { entity: () => ({ set: (s: unknown) => ({ where: (w: unknown) => ({ _op: 'UPDATE', set: s, where: w }) }) }) },
  },
};
  return { default: cdsMock, ...cdsMock };
});

// The typed entity proxies need the real cds runtime — stub them with plain names.
vi.mock('#cds-models/odatano/cardano', () => ({
  CardanoSyncState: 'odatano.cardano.CardanoSyncState',
}));

import type { Mock } from 'vitest';
import {
  ensureSyncStateSingleton,
  readCursor,
  advanceCursor,
  recordRollbackRefusal,
  resetCursorTo,
  setSyncStatus,
  recordError,
  SINGLETON_ID,
  MAX_CONSECUTIVE_ERRORS,
  tryAcquireCrawlerLease,
  markCrawlerStarted,
  markSyncedAtTip,
  tryAcquireImportLease,
  renewImportLease,
  releaseImportLease,
  renewCrawlerLease,
  releaseCrawlerLease,
  setCrawlerDesiredRunning,
  latchPoisonBlock,
  isCrawlerLeaseActive,
} from '../../srv/blockchain/crawler/sync-state';
import { normalizeBackendError } from '../../srv/utils/errors';

type FakeDb = { run: Mock };
const makeDb = (): FakeDb => ({ run: vi.fn() });

describe('sync-state: ensureSyncStateSingleton', () => {
  it('INSERTs a new singleton with the configured start point when none exists', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce(undefined); // SELECT.one -> not found

    const cursor = await ensureSyncStateSingleton(db as never, 'preview', { slot: 100, hash: 'aa', height: 7 });

    const insertCall = db.run.mock.calls.find(c => (c[0] as { _op?: string })?._op === 'INSERT');
    expect(insertCall).toBeDefined();
    const entries = (insertCall![0] as { entries: Record<string, unknown> }).entries;
    expect(entries).toMatchObject({
      ID: SINGLETON_ID,
      network: 'preview',
      startSlot: 100,
      startBlockHash: 'aa',
      lastSlot: 100,
      lastBlockHash: 'aa',
      lastHeight: 7,
      syncStatus: 'stopped',
    });
    expect(cursor.lastSlot).toBe(100);
    expect(cursor.startBlockHash).toBe('aa');
  });

  it('returns the existing cursor without INSERT when the singleton is present', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ ID: SINGLETON_ID, network: 'preview', lastSlot: '55', lastBlockHash: 'bb', lastHeight: '3', syncStatus: 'syncing' });

    const cursor = await ensureSyncStateSingleton(db as never, 'preview');

    expect(db.run.mock.calls.some(c => (c[0] as { _op?: string })?._op === 'INSERT')).toBe(false);
    expect(cursor.lastSlot).toBe(55);
    expect(cursor.lastBlockHash).toBe('bb');
  });

  it('rejects an existing cursor from a different network', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ ID: SINGLETON_ID, network: 'mainnet' });

    await expect(ensureSyncStateSingleton(db as never, 'preview')).rejects.toThrow(/network mismatch/i);
  });
});

describe('sync-state: cluster lease', () => {
  function stateDb(initial: Record<string, unknown>) {
    const state = { ...initial };
    const db = makeDb();
    db.run.mockImplementation(async (query: { _op: string; set?: Record<string, unknown>; where?: Record<string, unknown> }) => {
      if (query._op === 'SELECT.one') return { ...state };
      if (query._op === 'UPDATE') {
        const matches = Object.entries(query.where ?? {}).every(([key, value]) => {
          // the takeover compares the stored deadline with now
          if (value && typeof value === 'object' && '<' in value) {
            return state[key] != null && Date.parse(String(state[key])) < Date.parse(String((value as { '<': string })['<']));
          }
          if (value && typeof value === 'object' && '!=' in value) return state[key] !== (value as { '!=': unknown })['!='];
          return (state[key] ?? null) === value;
        });
        if (!matches) return { affectedRows: 0 };
        const set = { ...(query.set ?? {}) };
        if (typeof set.leaseUntil === 'string') {
          // Simulate an adapter normalizing Timestamp precision and string format.
          set.leaseUntil = new Date(Math.floor(Date.parse(set.leaseUntil) / 1000) * 1000).toISOString();
        }
        Object.assign(state, set);
        return { affectedRows: 1 };
      }
      return undefined;
    });
    return { db, state };
  }

  const base = {
    ID: SINGLETON_ID, network: 'preview', desiredRunning: true,
    leaseOwner: null, leaseUntil: null, syncStatus: 'stopped',
  };

  it('import lease: taken while the cluster is paused, blocks a crawler start, released by its owner only', async () => {
    const { db, state } = stateDb({ ...base, desiredRunning: false }); // pauseCrawler ran
    const now = new Date('2026-01-01T00:00:00.500Z');

    await expect(tryAcquireImportLease(db as never, 'import:1', now, 15_000)).resolves.toBe(true);
    await expect(tryAcquireImportLease(db as never, 'import:2', now, 15_000)).resolves.toBe(false);
    await expect(renewImportLease(db as never, 'import:1', now, 15_000)).resolves.toBe(true);
    await expect(renewImportLease(db as never, 'import:2', now, 15_000)).resolves.toBe(false);

    state.desiredRunning = true; // an operator calls resumeCrawler meanwhile
    await expect(tryAcquireCrawlerLease(db as never, 'crawler-a', now, 15_000)).resolves.toBe(false);

    await releaseImportLease(db as never, 'import:2');
    expect(state.leaseOwner).toBe('import:1');
    await releaseImportLease(db as never, 'import:1');
    expect(state.leaseOwner).toBeNull();
    await expect(tryAcquireCrawlerLease(db as never, 'crawler-a', now, 15_000)).resolves.toBe(true);
  });

  it('elects one owner and rejects a second owner while the normalized lease is live', async () => {
    const { db } = stateDb(base);
    const now = new Date('2026-01-01T00:00:00.500Z');

    await expect(tryAcquireCrawlerLease(db as never, 'owner-a', now, 15_000)).resolves.toBe(true);
    await expect(tryAcquireCrawlerLease(db as never, 'owner-b', now, 15_000)).resolves.toBe(false);
  });

  it("markCrawlerStarted turns 'stopped' and 'synced' into 'syncing' for the lease owner only", async () => {
    const now = new Date('2026-01-01T00:00:00.500Z');
    for (const left of ['stopped', 'synced']) {
      const { db, state } = stateDb({ ...base, syncStatus: left });
      await tryAcquireCrawlerLease(db as never, 'owner-a', now, 15_000);

      await markCrawlerStarted(db as never, 'owner-b');
      expect(state.syncStatus).toBe(left);
      await markCrawlerStarted(db as never, 'owner-a');
      expect(state.syncStatus).toBe('syncing');
    }
  });

  it("markCrawlerStarted keeps 'error', with and without a lease", async () => {
    const { db, state } = stateDb({ ...base, syncStatus: 'error' });
    await tryAcquireCrawlerLease(db as never, 'owner-a', new Date('2026-01-01T00:00:00.500Z'), 15_000);

    await markCrawlerStarted(db as never, 'owner-a');
    await markCrawlerStarted(db as never);
    expect(state.syncStatus).toBe('error');
  });

  it("markSyncedAtTip turns 'syncing' into 'synced' with the tip, for the lease owner only", async () => {
    const now = new Date();
    const { db, state } = stateDb({ ...base, syncStatus: 'syncing', nodeBehindSince: null });
    await tryAcquireCrawlerLease(db as never, 'owner-a', now, 15_000);

    await expect(markSyncedAtTip(db as never, { slot: 9000, height: 90 }, 'owner-b')).resolves.toBe(false);
    expect(state.syncStatus).toBe('syncing');
    await expect(markSyncedAtTip(db as never, { slot: 9000, height: 90 }, 'owner-a')).resolves.toBe(true);
    expect(state).toMatchObject({ syncStatus: 'synced', tipSlot: 9000, tipHeight: 90 });
  });

  it("markSyncedAtTip keeps 'error' and a node behind the cursor", async () => {
    for (const left of [{ syncStatus: 'error', nodeBehindSince: null }, { syncStatus: 'syncing', nodeBehindSince: '2026-01-01T00:00:00.000Z' }]) {
      const { db, state } = stateDb({ ...base, ...left });

      await expect(markSyncedAtTip(db as never, { slot: 9000 })).resolves.toBe(true);
      expect(state.syncStatus).toBe(left.syncStatus);
      expect(state.tipSlot).toBeUndefined();
    }
  });

  it('allows failover after expiry and fences renewal/release by owner', async () => {
    const { db, state } = stateDb({
      ...base, leaseOwner: 'dead-owner', leaseUntil: '2025-12-31T23:59:00.000Z',
    });
    const now = new Date('2026-01-01T00:00:00.500Z');

    await expect(tryAcquireCrawlerLease(db as never, 'new-owner', now, 15_000)).resolves.toBe(true);
    await expect(renewCrawlerLease(db as never, 'dead-owner', now, 15_000)).resolves.toBe(false);
    await releaseCrawlerLease(db as never, 'dead-owner', 'error');

    expect(state.leaseOwner).toBe('new-owner');
    expect(isCrawlerLeaseActive(await readCursor(db as never), now)).toBe(true);
  });

  it('advanceCursor with an owner renews the lease in the cursor UPDATE and fences a lost one', async () => {
    const { db, state } = stateDb(base);
    const now = new Date('2026-01-01T00:00:00.500Z');
    await tryAcquireCrawlerLease(db as never, 'owner-a', now, 15_000);

    const later = new Date('2026-01-01T00:00:10.500Z');
    await expect(advanceCursor(db as never, { slot: 10, hash: 'h', height: 4 }, undefined, 'syncing', undefined, 'owner-a', later, 15_000))
      .resolves.toBe(true);
    expect(state.lastBlockHash).toBe('h');
    expect(Date.parse(state.leaseUntil as string)).toBe(Date.parse('2026-01-01T00:00:25.000Z'));

    await expect(advanceCursor(db as never, { slot: 11, hash: 'h2', height: 5 }, undefined, 'syncing', undefined, 'owner-b', later, 15_000))
      .resolves.toBe(false);
    expect(state.lastBlockHash).toBe('h');

    state.desiredRunning = false; // pauseCrawler
    await expect(advanceCursor(db as never, { slot: 11, hash: 'h2', height: 5 }, undefined, 'syncing', undefined, 'owner-a', later, 15_000))
      .resolves.toBe(false);
  });

  it('advanceCursor keeps the node-behind mark unless the caller clears it', async () => {
    const { db, state } = stateDb({ ...base, nodeBehindSince: '2026-01-01T00:00:00.000Z' });
    await advanceCursor(db as never, { slot: 10, hash: 'h', height: 4 });
    expect(state.nodeBehindSince).toBe('2026-01-01T00:00:00.000Z');
    await advanceCursor(db as never, { slot: 11, hash: 'h2', height: 5 }, undefined, 'syncing', { nodeBehindSince: null });
    expect(state.nodeBehindSince).toBeNull();
  });

  it('recordRollbackRefusal sets status error and counts the streak', async () => {
    const { db, state } = stateDb({ ...base, consecutiveErrors: 1 });
    await expect(recordRollbackRefusal(db as never, 'not a stored block')).resolves.toBe(2);
    expect(state).toMatchObject({ syncStatus: 'error', lastError: 'not a stored block', consecutiveErrors: 2 });
  });

  it('an errored release keeps the cluster runnable — a restart must resume', async () => {
    // A dropped chain-sync socket (node restart, provider blip) must not clear desiredRunning,
    // or the pre-sync stays silently down until an operator calls resumeCrawler.
    const { db, state } = stateDb({ ...base, leaseOwner: 'owner-a', leaseUntil: '2099-01-01T00:00:00.000Z' });

    await releaseCrawlerLease(db as never, 'owner-a', 'error');

    expect(state).toMatchObject({ syncStatus: 'error', desiredRunning: true, leaseOwner: null });
    await expect(tryAcquireCrawlerLease(db as never, 'owner-a', new Date(), 15_000)).resolves.toBe(true);
  });

  it('latches the cluster only when the caller says the failure is unrecoverable', async () => {
    const { db, state } = stateDb({ ...base, leaseOwner: 'owner-a', leaseUntil: '2099-01-01T00:00:00.000Z' });

    await releaseCrawlerLease(db as never, 'owner-a', 'error', true);

    expect(state).toMatchObject({ syncStatus: 'error', desiredRunning: false });
    // …and stays down across restarts until an operator resumes.
    await expect(tryAcquireCrawlerLease(db as never, 'owner-a', new Date(), 15_000)).resolves.toBe(false);
  });

  it('setSyncStatus latches only on request (no lease held path)', async () => {
    const { db, state } = stateDb(base);

    await setSyncStatus(db as never, 'error');
    expect(state).toMatchObject({ syncStatus: 'error', desiredRunning: true });

    await setSyncStatus(db as never, 'error', true);
    expect(state).toMatchObject({ syncStatus: 'error', desiredRunning: false });
  });

  it('shared pause prevents acquisition immediately', async () => {
    const { db, state } = stateDb(base);
    await setCrawlerDesiredRunning(db as never, false);

    await expect(tryAcquireCrawlerLease(db as never, 'owner', new Date(), 15_000)).resolves.toBe(false);
    expect(state).toMatchObject({ desiredRunning: false, syncStatus: 'stopped' });
  });

  it('resume clears the error streak (standby backoff starts over) but keeps lastError', async () => {
    const { db, state } = stateDb({ ...base, desiredRunning: false, consecutiveErrors: 12, lastError: 'poison block …' });
    await setCrawlerDesiredRunning(db as never, true);

    expect(state).toMatchObject({ desiredRunning: true, consecutiveErrors: 0, lastError: 'poison block …' });
  });

  it('latchPoisonBlock pauses the cluster even when another instance holds the lease', async () => {
    // The poison is a property of the block, not of the observer — a lease that moved
    // while the failure was recorded must not make the latch silently a no-op.
    const { db, state } = stateDb({ ...base, leaseOwner: 'owner-b', leaseUntil: '2099-01-01T00:00:00.000Z' });
    await latchPoisonBlock(db as never, 'poison block abc @41 failed 5x: unsupported Unicode escape sequence');

    expect(state).toMatchObject({ desiredRunning: false, syncStatus: 'error', leaseOwner: 'owner-b' });
    expect(state.lastError).toContain('poison block abc');
    expect(typeof state.lastErrorAt).toBe('string');
    await expect(tryAcquireCrawlerLease(db as never, 'owner-a', new Date('2100-01-01T00:00:00.000Z'), 15_000)).resolves.toBe(false);
  });
});

describe('sync-state: readCursor CAP-10 numeric normalization', () => {
  it('coerces Integer64/Decimal string reads back to numbers', async () => {
    const db = makeDb();
    // CAP 10 returns Int64/Decimal columns as STRINGS even via db.run
    db.run.mockResolvedValueOnce({
      lastSlot: '123456789',
      lastHeight: '42',
      tipSlot: '999',
      tipHeight: '50',
      consecutiveErrors: '2',
      syncStatus: 'syncing',
      lastBlockHash: 'cc',
    });

    const cursor = await readCursor(db as never);
    expect(cursor).not.toBeNull();
    expect(cursor!.lastSlot).toBe(123456789);
    expect(typeof cursor!.lastSlot).toBe('number');
    expect(cursor!.lastHeight).toBe(42);
    expect(cursor!.tipHeight).toBe(50);
    expect(cursor!.consecutiveErrors).toBe(2);
    expect(cursor!.syncStatus).toBe('syncing');
  });

  it('returns null when the singleton is absent', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce(undefined);
    expect(await readCursor(db as never)).toBeNull();
  });
});

describe('sync-state: advanceCursor / resetCursorTo / setSyncStatus', () => {
  it('advanceCursor sets the block, marks syncing and clears the error streak', async () => {
    const db = makeDb();
    await advanceCursor(db as never, { slot: 10, hash: 'h', height: 4 }, { slot: 12, height: 5 });

    const set = (db.run.mock.calls[0][0] as { set: Record<string, unknown> }).set;
    expect(set).toMatchObject({
      lastSlot: 10, lastBlockHash: 'h', lastHeight: 4,
      syncStatus: 'syncing', consecutiveErrors: 0, lastError: null,
      tipSlot: 12, tipHeight: 5,
    });
  });

  it('advanceCursor writes the given status (synced at the tip)', async () => {
    const db = makeDb();
    await advanceCursor(db as never, { slot: 12, hash: 'h', height: 5 }, { slot: 12, height: 5 }, 'synced');
    const set = (db.run.mock.calls[0][0] as { set: Record<string, unknown> }).set;
    expect(set.syncStatus).toBe('synced');
  });

  it('resetCursorTo rewinds the cursor to the fork point', async () => {
    const db = makeDb();
    await resetCursorTo(db as never, { slot: 3, hash: 'fork', height: 1 });
    const set = (db.run.mock.calls[0][0] as { set: Record<string, unknown> }).set;
    expect(set).toMatchObject({ lastSlot: 3, lastBlockHash: 'fork', lastHeight: 1 });
  });

  it('setSyncStatus writes only the status', async () => {
    const db = makeDb();
    await setSyncStatus(db as never, 'synced');
    const set = (db.run.mock.calls[0][0] as { set: Record<string, unknown> }).set;
    expect(set).toEqual({ syncStatus: 'synced' });
  });
});

describe('sync-state: recordError circuit breaker', () => {
  it('stays "syncing" below the threshold', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ consecutiveErrors: '0', syncStatus: 'syncing' }); // readCursor
    const streak = await recordError(db as never, new Error('boom'));
    expect(streak).toBe(1);
    const set = (db.run.mock.calls[1][0] as { set: Record<string, unknown> }).set;
    expect(set.consecutiveErrors).toBe(1);
    expect(set.syncStatus).toBe('syncing');
  });

  it('flips to "error" once the streak reaches the threshold', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ consecutiveErrors: String(MAX_CONSECUTIVE_ERRORS - 1), syncStatus: 'syncing' });
    const streak = await recordError(db as never, new Error('boom'));
    expect(streak).toBe(MAX_CONSECUTIVE_ERRORS);
    const set = (db.run.mock.calls[1][0] as { set: Record<string, unknown> }).set;
    expect(set.syncStatus).toBe('error');
  });

  it('records a provider failure with the text of its answer', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ consecutiveErrors: '0' });
    const refused = Object.assign(new Error('connect ECONNREFUSED 172.18.0.5:1337'), { code: 'ECONNREFUSED' });
    await recordError(db as never, normalizeBackendError(refused, 'ogmios'));
    const set = (db.run.mock.calls[1][0] as { set: Record<string, string> }).set;
    expect(set.lastError).toBe('ogmios: not reachable (ECONNREFUSED)');
  });

  it('truncates the error message to 500 chars', async () => {
    const db = makeDb();
    db.run.mockResolvedValueOnce({ consecutiveErrors: '0' });
    await recordError(db as never, new Error('x'.repeat(1000)));
    const set = (db.run.mock.calls[1][0] as { set: Record<string, string> }).set;
    expect(set.lastError.length).toBe(500);
  });
});
