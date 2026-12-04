/**
 * Secondary indexes (srv/utils/db-indexes.ts): the list answers real lookups,
 * the statements are plain SQL both databases accept, and a failing statement
 * never stops the others.
 */
import { DB_INDEXES, REPLACED_DB_INDEXES, INDEX_LOCK_STATEMENT, INDEX_UNLOCK_STATEMENT, INVALID_INDEXES_STATEMENT, ensureDbIndexes, indexStatement } from '../../srv/utils/db-indexes';

vi.mock('@sap/cds', () => {
  const cdsMock = {
    log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    db: undefined,
  };
  return { default: cdsMock, ...cdsMock };
});

describe('DB_INDEXES', () => {
  it('names are unique, lower case and prefixed with their table; tables and columns are plain identifiers', () => {
    const names = DB_INDEXES.map((i) => i.name);
    expect(new Set(names).size).toBe(names.length);
    for (const i of DB_INDEXES) {
      expect(i.name).toMatch(/^[a-z0-9_]+$/);
      expect(i.name.startsWith(i.table.toLowerCase())).toBe(true);
      expect(i.table).toMatch(/^odatano_cardano_[A-Za-z]+$/);
      expect(i.columns).toMatch(/^[A-Za-z_]+( DESC)?(, [A-Za-z_]+( DESC)?)*$/);
      if (i.postgres) expect(i.postgres).toMatch(/^([A-Za-z_]+, )*[A-Za-z_]+( DESC NULLS LAST| NULLS FIRST)?$/);
    }
  });

  it('covers the lookups that scanned on the box: latest block, metadata by tx, the temporal business keys', () => {
    const by = Object.fromEntries(DB_INDEXES.map((i) => [i.table + ':' + i.columns, i.name]));
    expect(by['odatano_cardano_Blocks:height']).toBeDefined();
    expect(by['odatano_cardano_TransactionMetadata:tx_hash']).toBeDefined();
    expect(by['odatano_cardano_Assets:unit']).toBeDefined();
    expect(by['odatano_cardano_Pools:poolId']).toBeDefined();
    expect(by['odatano_cardano_Accounts:stakeAddress']).toBeDefined();
    expect(by['odatano_cardano_CardanoAgentGrants:tokenHash']).toBeDefined();
    // outputs to / inputs from a payment credential in slot order; datum by hash
    expect(by['odatano_cardano_TransactionOutputs:utxo_paymentCredential, txSeq']).toBeDefined();
    expect(by['odatano_cardano_TransactionInputs:utxoData_paymentCredential, txSeq']).toBeDefined();
    expect(by['odatano_cardano_LedgerUTxOs:utxo_paymentCredential, spentTxHash']).toBeDefined();
    expect(by['odatano_cardano_TransactionDatums:dataHash']).toBeDefined();
  });

  it('serves the list reads with a composite index: filter columns first, then the sort column', () => {
    const by = Object.fromEntries(DB_INDEXES.map((i) => [i.table + ':' + i.columns, i.name]));
    expect(by['odatano_cardano_Transactions:blockHash, txIndex']).toBeDefined();
    expect(by['odatano_cardano_AssetHistory:unit, blockHeight DESC']).toBeDefined();
    expect(by['odatano_cardano_LedgerUTxOs:address, createdSlot']).toBeDefined();
    expect(by['odatano_cardano_LedgerUTxOs:address, spentSlot']).toBeDefined();
    // the next due job of one wallet: filter on wallet and status, then the dispatch order
    expect(by['odatano_cardano_CardanoWalletJobs:walletId, status, priority, createdAt']).toBeDefined();
    expect(by['odatano_cardano_CardanoWalletJobs:status']).toBeDefined();
    // a replaced index is dropped, never kept next to its successor
    const names = DB_INDEXES.map(i => i.name);
    for (const [name, successor] of Object.entries(REPLACED_DB_INDEXES)) {
      expect(names).not.toContain(name);
      expect(names).toContain(successor);
    }
  });

  it('builds the indexes behind an order on a nullable column NULLS FIRST on PostgreSQL', () => {
    const postgres = (name: string) => indexStatement(DB_INDEXES.find(i => i.name === name)!, 'postgres').replace(/^.* ON /, '');
    expect(postgres('odatano_cardano_transactions_height_nf')).toBe('odatano_cardano_Transactions (blockHeight NULLS FIRST)');
    expect(postgres('odatano_cardano_transactions_txseq_nf')).toBe('odatano_cardano_Transactions (txSeq NULLS FIRST)');
    expect(postgres('odatano_cardano_transactionmetadata_label_seq_nf')).toBe('odatano_cardano_TransactionMetadata (id, txSeq NULLS FIRST)');
  });

  it('renders CREATE INDEX IF NOT EXISTS with unquoted identifiers', () => {
    expect(indexStatement({ name: 'odatano_cardano_blocks_height', table: 'odatano_cardano_Blocks', columns: 'height' }))
      .toBe('CREATE INDEX IF NOT EXISTS odatano_cardano_blocks_height ON odatano_cardano_Blocks (height)');
  });

  it('uses the PostgreSQL spelling (NULLS LAST) only on postgres; SQLite gets the plain DESC', () => {
    const desc = DB_INDEXES.find((i) => i.name === 'odatano_cardano_blocks_height_desc')!;
    expect(indexStatement(desc, 'postgres')).toBe('CREATE INDEX CONCURRENTLY IF NOT EXISTS odatano_cardano_blocks_height_desc ON odatano_cardano_Blocks (height DESC NULLS LAST)');
    // a nullable column: CAP sorts it ASC NULLS FIRST or DESC NULLS LAST, one index serves both
    const time = DB_INDEXES.find(i => i.name === 'odatano_cardano_blocks_time')!;
    expect(indexStatement(time, 'postgres')).toBe('CREATE INDEX CONCURRENTLY IF NOT EXISTS odatano_cardano_blocks_time ON odatano_cardano_Blocks (time NULLS FIRST)');
    expect(indexStatement(time, 'sqlite')).toBe('CREATE INDEX IF NOT EXISTS odatano_cardano_blocks_time ON odatano_cardano_Blocks (time)');
    expect(indexStatement(desc, 'sqlite')).toBe('CREATE INDEX IF NOT EXISTS odatano_cardano_blocks_height_desc ON odatano_cardano_Blocks (height DESC)');
    expect(indexStatement(desc)).not.toContain('NULLS');
  });
});

describe('ensureDbIndexes', () => {
  it('runs one statement per index and reports the names', async () => {
    const ran: string[] = [];
    const r = await ensureDbIndexes({ run: async (sql: string) => { ran.push(sql); return 0; } });
    expect(r.ensured).toHaveLength(DB_INDEXES.length);
    expect(r.failed).toEqual([]);
    expect(ran[0]).toMatch(/^CREATE INDEX IF NOT EXISTS odatano_cardano_blocks_height ON /);
    // a replaced index goes after every successor exists
    const replaced = Object.keys(REPLACED_DB_INDEXES);
    expect(ran.slice(-replaced.length)).toEqual(replaced.map(n => `DROP INDEX IF EXISTS ${n}`));
  });

  it('keeps a replaced index while its successor is not built', async () => {
    const ran: string[] = [];
    const r = await ensureDbIndexes({
      run: async (sql: string) => { ran.push(sql); if (sql.includes('odatano_cardano_transactions_txseq_nf ')) throw new Error('canceling statement'); return 0; },
    });
    expect(r.failed).toEqual(['odatano_cardano_transactions_txseq_nf']);
    expect(ran).not.toContain('DROP INDEX IF EXISTS odatano_cardano_transactions_txseq');
    expect(ran).toContain('DROP INDEX IF EXISTS odatano_cardano_transactions_height');
  });

  it('skips a failing statement and keeps going', async () => {
    const r = await ensureDbIndexes({
      run: async (sql: string) => { if (sql.includes('odatano_cardano_Assets ')) throw new Error('relation does not exist'); return 0; },
    });
    expect(r.failed).toEqual(['odatano_cardano_assets_unit']);
    expect(r.ensured).toHaveLength(DB_INDEXES.length - 1);
  });

  it('runs nothing on HANA (no IF NOT EXISTS there, column store needs none)', async () => {
    const ran: string[] = [];
    const r = await ensureDbIndexes({ kind: 'hana', run: async (sql: string) => { ran.push(sql); return 0; } });
    expect(ran).toEqual([]);
    expect(r).toEqual({ ensured: [], failed: [] });
  });

  it('builds on PostgreSQL on a connection of its own, outside the service transactions, and rebuilds an invalid index', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const closed: unknown[] = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql === INDEX_LOCK_STATEMENT) return { rows: [{ locked: true }] };
        return { rows: sql === INVALID_INDEXES_STATEMENT ? [{ name: 'odatano_cardano_blocks_time' }] : [] };
      },
    };
    const db = {
      kind: 'postgres',
      options: { credentials: { schema: 'odatano' } },
      run: async () => { throw new Error('must not run inside a service transaction'); },
      factory: { create: async () => client, destroy: (c: unknown) => { closed.push(c); } },
    };

    const r = await ensureDbIndexes(db);

    expect(r).toEqual({ ensured: DB_INDEXES.map(s => s.name), failed: [] });
    expect(queries[0].sql).toBe('SET search_path TO "odatano", public');
    expect(queries[1].sql).toBe(INDEX_LOCK_STATEMENT);
    expect(queries[2]).toEqual({ sql: INVALID_INDEXES_STATEMENT, params: [DB_INDEXES.map(s => s.name)] });
    expect(queries[3].sql).toBe('DROP INDEX CONCURRENTLY IF EXISTS odatano_cardano_blocks_time');
    expect(queries.filter(q => q.sql.startsWith('CREATE INDEX CONCURRENTLY IF NOT EXISTS'))).toHaveLength(DB_INDEXES.length);
    const at = (start: string) => queries.findIndex(q => q.sql.startsWith(start));
    expect(at('DROP INDEX CONCURRENTLY IF EXISTS odatano_cardano_transactions_txseq')).toBeGreaterThan(at('CREATE INDEX CONCURRENTLY IF NOT EXISTS odatano_cardano_transactions_txseq_nf '));
    expect(queries.at(-1)!.sql).toBe(INDEX_UNLOCK_STATEMENT);
    expect(closed).toEqual([client]);
  });

  it('leaves the indexes to the instance that holds the lock, and drops nothing', async () => {
    const queries: string[] = [];
    const client = { query: async (sql: string) => { queries.push(sql); return { rows: sql === INDEX_LOCK_STATEMENT ? [{ locked: false }] : [] }; } };
    const db = { kind: 'postgres', run: async () => 0, factory: { create: async () => client, destroy: () => undefined } };

    expect(await ensureDbIndexes(db)).toEqual({ ensured: [], failed: [] });
    expect(queries).toEqual([INDEX_LOCK_STATEMENT]);
  });

  it('keeps going when an invalid index cannot be dropped', async () => {
    const client = {
      query: async (sql: string) => {
        if (sql === INDEX_LOCK_STATEMENT) return { rows: [{ locked: true }] };
        if (sql === INVALID_INDEXES_STATEMENT) return { rows: [{ name: 'odatano_cardano_blocks_time' }] };
        if (sql.startsWith('DROP INDEX CONCURRENTLY IF EXISTS odatano_cardano_blocks_time')) throw new Error('deadlock detected');
        return { rows: [] };
      },
    };
    const db = { kind: 'postgres', run: async () => 0, factory: { create: async () => client, destroy: () => undefined } };

    const r = await ensureDbIndexes(db);
    expect(r.ensured).toHaveLength(DB_INDEXES.length);
  });

  it('does nothing without a database service', async () => {
    expect(await ensureDbIndexes(undefined)).toEqual({ ensured: [], failed: [] });
  });
});
