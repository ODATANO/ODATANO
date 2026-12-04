/**
 * Vacuum settings of the UTxO set tables (srv/utils/pg-table-settings.ts): set on PostgreSQL
 * only, on a connection of its own, and never over a value an operator chose.
 */
import { LEDGER_TABLES, LEDGER_TABLE_SETTINGS, LOCK_TIMEOUT_STATEMENT, TABLE_OPTIONS_STATEMENT, ensureLedgerVacuumSettings } from '../../srv/utils/pg-table-settings';

vi.mock('@sap/cds', () => {
  const cdsMock = {
    log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    db: undefined,
  };
  return { default: cdsMock, ...cdsMock };
});

type Row = { name: string; options: string[] | null };

/** A PostgreSQL service whose own connection answers the options query with `rows`. */
function postgres(rows: Row[], alter: (sql: string) => void = () => undefined) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const closed: unknown[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.startsWith('ALTER TABLE')) alter(sql);
      return { rows: sql === TABLE_OPTIONS_STATEMENT ? rows : [] };
    },
  };
  const db = {
    kind: 'postgres',
    run: async () => { throw new Error('must not run inside a service transaction'); },
    factory: { create: async () => client, destroy: (c: unknown) => { closed.push(c); } },
  };
  return { db, queries, closed, client };
}

const tables = LEDGER_TABLES.map(t => t.toLowerCase());
const bare = (): Row[] => tables.map(name => ({ name, options: null }));

describe('ensureLedgerVacuumSettings', () => {
  it('vacuums after a fixed number of dead rows and always cleans the indexes', () => {
    expect(LEDGER_TABLE_SETTINGS).toBe('autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 50000, vacuum_index_cleanup = on');
    expect(LEDGER_TABLES).toHaveLength(5);
    for (const table of LEDGER_TABLES) expect(table).toMatch(/^odatano_cardano_Ledger[A-Za-z]+$/);
  });

  it('sets the options on every table that has none, with a lock timeout, on its own connection', async () => {
    const { db, queries, closed, client } = postgres(bare());

    const r = await ensureLedgerVacuumSettings(db);

    expect(r).toEqual({ set: tables, failed: [] });
    expect(queries[0]).toEqual({ sql: TABLE_OPTIONS_STATEMENT, params: [tables] });
    expect(queries[1].sql).toBe(LOCK_TIMEOUT_STATEMENT);
    expect(queries.slice(2).map(q => q.sql)).toEqual(tables.map(t => `ALTER TABLE ${t} SET (${LEDGER_TABLE_SETTINGS})`));
    expect(closed).toEqual([client]);
  });

  it('leaves a table alone that carries a vacuum option, and sets one that carries another option', async () => {
    const rows = bare();
    rows[0].options = ['autovacuum_vacuum_threshold=200000'];
    rows[1].options = ['vacuum_index_cleanup=auto'];
    rows[2].options = ['fillfactor=90'];
    const { db, queries } = postgres(rows);

    const r = await ensureLedgerVacuumSettings(db);

    expect(r.set).toEqual(tables.slice(2));
    expect(queries.filter(q => q.sql.startsWith('ALTER TABLE'))).toHaveLength(3);
  });

  it('runs no statement after the read when every table is set', async () => {
    const { db, queries } = postgres(bare().map(r => ({ ...r, options: ['autovacuum_vacuum_scale_factor=0'] })));

    expect(await ensureLedgerVacuumSettings(db)).toEqual({ set: [], failed: [] });
    expect(queries).toHaveLength(1);
  });

  it('skips a table whose lock it cannot get and sets the others', async () => {
    const { db } = postgres(bare(), (sql) => { if (sql.includes(tables[0] + ' ')) throw new Error('canceling statement due to lock timeout'); });

    expect(await ensureLedgerVacuumSettings(db)).toEqual({ set: tables.slice(1), failed: [tables[0]] });
  });

  it('touches only tables that exist', async () => {
    const { db, queries } = postgres(bare().slice(0, 1));

    expect((await ensureLedgerVacuumSettings(db)).set).toEqual([tables[0]]);
    expect(queries.filter(q => q.sql.startsWith('ALTER TABLE'))).toHaveLength(1);
  });

  it('does nothing on SQLite, on HANA or without a database service', async () => {
    const run = vi.fn();
    expect(await ensureLedgerVacuumSettings({ kind: 'sqlite', run })).toEqual({ set: [], failed: [] });
    expect(await ensureLedgerVacuumSettings({ kind: 'hana', run })).toEqual({ set: [], failed: [] });
    expect(await ensureLedgerVacuumSettings(undefined)).toEqual({ set: [], failed: [] });
    expect(run).not.toHaveBeenCalled();
  });
});
