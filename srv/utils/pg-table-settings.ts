// Autovacuum settings for the UTxO set tables on PostgreSQL. Every spend updates indexed columns
// there, and the dead index entries slow the reads of a busy address until a vacuum removes them.
import cds from '@sap/cds';
import { withOwnConnection, type SqlRunner } from './db-indexes';

const logger = cds.log('DbTableSettings');

/** Tables of the crawler-fed UTxO set, as @cap-js creates them. */
export const LEDGER_TABLES: readonly string[] = Object.freeze([
  'odatano_cardano_LedgerUTxOs',
  'odatano_cardano_LedgerUTxOAssets',
  'odatano_cardano_LedgerAddresses',
  'odatano_cardano_LedgerAddressAssets',
  'odatano_cardano_LedgerAccounts',
]);

// A vacuum after 50000 dead rows whatever the table size, always with its index pass.
// PostgreSQL skips that pass by itself when few pages hold dead rows.
export const LEDGER_TABLE_SETTINGS = 'autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 50000, vacuum_index_cleanup = on';

/** Storage options of the given tables in this schema; `options` is null when none is set. */
export const TABLE_OPTIONS_STATEMENT =
  'SELECT c.relname AS name, c.reloptions AS options FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
  "WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname = ANY($1)";

/** ALTER TABLE waits behind a running vacuum or index build on the table; give up and try at the next start. */
export const LOCK_TIMEOUT_STATEMENT = "SET lock_timeout = '5s'";

const isVacuumOption = (option: string) => /^(autovacuum_|vacuum_index_cleanup)/.test(option);

/** Sets the vacuum options on every UTxO set table that has none; an operator's own value stays. */
export async function ensureLedgerVacuumSettings(runner: SqlRunner | undefined = cds.db as unknown as SqlRunner | undefined): Promise<{ set: string[]; failed: string[] }> {
  const set: string[] = [];
  const failed: string[] = [];
  if (!runner || runner.kind !== 'postgres') return { set, failed };
  await withOwnConnection(runner, async (run) => {
    const rows = await run(TABLE_OPTIONS_STATEMENT, [LEDGER_TABLES.map(t => t.toLowerCase())]) as Array<{ name: string; options: string[] | null }>;
    const open = (rows ?? []).filter(r => !(r.options ?? []).some(isVacuumOption));
    if (open.length === 0) return;
    await run(LOCK_TIMEOUT_STATEMENT);
    for (const { name } of open) {
      try {
        await run(`ALTER TABLE ${name} SET (${LEDGER_TABLE_SETTINGS})`);
        set.push(name);
      } catch (err) {
        failed.push(name);
        logger.warn(`vacuum settings on ${name} not set, tried again at the next start: ${String((err as Error)?.message ?? err)}`);
      }
    }
  });
  if (set.length) logger.info(`vacuum settings set on ${set.join(', ')}: ${LEDGER_TABLE_SETTINGS}`);
  return { set, failed };
}
