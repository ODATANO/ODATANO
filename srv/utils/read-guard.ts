// Refuses reads on the large tables that no index can answer, so a client cannot make the
// database scan a whole table. Keyed reads, navigations and expands go by key and pass.
import cds from '@sap/cds';
import type { Request } from '@sap/cds';
import { BackendError } from './errors';
import { ERROR_CODES } from './error-codes';
import { DB_INDEXES } from './db-indexes';

/** Entities of the read service whose tables grow with the chain. */
export const GUARDED_ENTITIES: readonly string[] = Object.freeze([
  'Blocks', 'Transactions', 'TransactionInputs', 'TransactionOutputs', 'TransactionInputAssets',
  'TransactionOutputAssets', 'TransactionMetadata', 'TransactionCertificates', 'TransactionWithdrawals', 'TransactionCredits',
  'TransactionRedeemers', 'TransactionDatums', 'AssetHistory', 'Assets',
  'LedgerUTxOs', 'LedgerUTxOAssets', 'LedgerAddresses', 'LedgerAddressAssets', 'LedgerAccounts',
  'AccountEpochSnapshots', 'PoolEpochSnapshots', 'DrepEpochSnapshots', 'EpochPoolStakes',
]);

// One row per block: counting a slot or height range reads only the index, and stays fast.
const RANGE_COUNTS: ReadonlySet<string> = new Set(['Blocks']);

const DB_NAMESPACE = 'odatano.cardano';

type Token = { ref?: unknown[]; val?: unknown; func?: string; xpr?: Token[]; list?: Token[]; SELECT?: unknown } | string;
type OrderTerm = { ref?: unknown[]; implicit?: boolean; func?: string; xpr?: unknown; sort?: string };
type Select = {
  from?: { ref?: unknown[] };
  where?: Token[];
  orderBy?: OrderTerm[];
  search?: unknown;
  groupBy?: unknown[];
  having?: unknown;
  count?: boolean;
  columns?: Array<{ func?: string; as?: string }>;
};
type EntityDef = { query?: unknown; projection?: unknown; elements?: Record<string, { key?: boolean; notNull?: boolean; isAssociation?: boolean; keys?: Array<{ ref: string[] }>; '@cds.valid.from'?: boolean }> };

/** One column of an order: of an index as PostgreSQL built it, or of a read as CAP writes it. */
interface OrderColumn { name: string; desc: boolean; nullsFirst: boolean }

const lower = (s: string) => s.toLowerCase();

/** The validFrom column of a temporal entity, or none. */
function validFromColumns(entity: EntityDef | undefined): string[] {
  return Object.entries(entity?.elements ?? {}).filter(([, el]) => el['@cds.valid.from']).map(([name]) => name);
}

/** Primary key columns in table order; a managed association key becomes its foreign key columns. */
export function keyColumns(entity: EntityDef | undefined): string[] {
  const elements = Object.entries(entity?.elements ?? {});
  // a temporal table's primary key starts with validFrom, which the model does not mark as key
  const out: string[] = validFromColumns(entity);
  for (const [name, el] of elements) {
    if (!el.key) continue;
    if (el.isAssociation) { for (const fk of el.keys ?? []) { const col = `${name}_${fk.ref.join('_')}`; if (!out.includes(col)) out.push(col); } }
    else if (!out.includes(name)) out.push(name);
  }
  return out;
}

// An index column in its PostgreSQL spelling. Without a NULLS clause PostgreSQL puts NULL last
// in an ascending column and first in a descending one.
function indexColumn(spelling: string): OrderColumn {
  const [name, ...rest] = spelling.trim().split(/\s+/);
  const words = rest.join(' ').toUpperCase();
  const desc = /\bDESC\b/.test(words);
  const nullsFirst = words.includes('NULLS FIRST') ? true : words.includes('NULLS LAST') ? false : desc;
  return { name: lower(name), desc, nullsFirst };
}

/** The primary key and every secondary index on the table, each as its ordered columns. */
export function indexOrders(entityName: string, entity: EntityDef | undefined): OrderColumn[][] {
  const table = lower(`${DB_NAMESPACE}.${entityName}`.replace(/\./g, '_'));
  const orders = [keyColumns(entity).map(indexColumn)];
  for (const spec of DB_INDEXES) {
    if (lower(spec.table) === table) orders.push((spec.postgres ?? spec.columns).split(',').map(indexColumn));
  }
  return orders.filter(o => o.length > 0);
}

/** Column lists of the primary key and of every secondary index on the table, lower case. */
export function indexColumnLists(entityName: string, entity: EntityDef | undefined): string[][] {
  return indexOrders(entityName, entity).map(order => order.map(c => c.name));
}

/** Columns that hold no NULL: the primary key and the `not null` elements. */
export function notNullColumns(entity: EntityDef | undefined): Set<string> {
  const out = new Set(keyColumns(entity).map(lower));
  for (const [name, el] of Object.entries(entity?.elements ?? {})) {
    if (el.notNull && !el.isAssociation) out.add(lower(name));
  }
  return out;
}

const columnOf = (ref: unknown[] | undefined): string | null =>
  Array.isArray(ref) && ref.every(r => typeof r === 'string') ? lower((ref as string[]).join('_')) : null;

// fixed: columns a top-level `and` sets equal to a value or null. narrowing: equal to a value,
// which leaves few rows. unsupported: the first construct no index serves.
interface WhereShape { columns: Set<string>; fixed: Set<string>; narrowing: Set<string>; unsupported: string | null }

/** The shape of a filter as the guard needs it. */
export function whereShape(where: Token[] | undefined): WhereShape {
  const shape: WhereShape = { columns: new Set(), fixed: new Set(), narrowing: new Set(), unsupported: null };
  const walk = (tokens: Token[]) => {
    for (const t of tokens) {
      if (typeof t === 'string') continue;
      if (t.func) shape.unsupported ??= `function ${t.func}`;
      else if (t.SELECT) shape.unsupported ??= 'subquery';
      else if (t.ref) {
        const col = columnOf(t.ref);
        if (col) shape.columns.add(col);
        else shape.unsupported ??= 'expression path';
      }
      if (t.xpr) walk(t.xpr);
      if (t.list) walk(t.list);
    }
  };
  walk(where ?? []);
  const tokens = where ?? [];
  const topLevelAnd = tokens.every(t => typeof t !== 'string' || !['or', 'not'].includes(lower(t)));
  if (topLevelAnd) {
    for (let i = 0; i + 2 < tokens.length; i++) {
      const [a, op, b] = [tokens[i], tokens[i + 1], tokens[i + 2]];
      if (op === 'is' && b === 'null' && typeof a === 'object' && a.ref) {
        const col = columnOf(a.ref);
        if (col) shape.fixed.add(col);
        continue;
      }
      if (op !== '=') continue;
      const left = typeof a === 'object' && a.ref && typeof b === 'object' && 'val' in b ? columnOf(a.ref) : null;
      const right = typeof b === 'object' && b.ref && typeof a === 'object' && 'val' in a ? columnOf(b.ref) : null;
      const col = left ?? right;
      const value = (typeof a === 'object' && 'val' in a ? a.val : typeof b === 'object' && 'val' in b ? b.val : null);
      if (col) shape.fixed.add(col);
      if (col && value !== null) shape.narrowing.add(col);
    }
  }
  return shape;
}

/** True when `column` sits right after a prefix of an index that the filter fixes. */
function reachable(column: string, lists: string[][], fixed: Set<string>): boolean {
  return lists.some(list => {
    const k = list.indexOf(column);
    return k >= 0 && list.slice(0, k).every(c => fixed.has(c));
  });
}

// The order as it reaches PostgreSQL. CAP sorts a nullable column NULLS FIRST ascending and
// NULLS LAST descending; a column without NULL is written plain (srv/utils/pg-order-nulls.ts).
export function readOrder(order: OrderTerm[], notNull: Set<string>): OrderColumn[] {
  return order.map(o => {
    const name = columnOf(o.ref) as string;
    const desc = lower(String(o.sort ?? 'asc')) === 'desc';
    return { name, desc, nullsFirst: notNull.has(name) ? desc : !desc };
  });
}

// True when an index delivers the order after its fixed prefix: every column in the index's own
// direction and NULL position, or every column reversed, which is the index read backwards.
function orderServed(order: OrderColumn[], indexes: OrderColumn[][], fixed: Set<string>): boolean {
  return indexes.some(index => {
    let k = 0;
    while (k < index.length && fixed.has(index[k].name) && index[k].name !== order[0].name) k++;
    const columns = index.slice(k, k + order.length);
    if (columns.length < order.length || columns.some((c, i) => c.name !== order[i].name)) return false;
    const forwards = order.every((o, i) => o.desc === columns[i].desc && o.nullsFirst === columns[i].nullsFirst);
    const backwards = order.every((o, i) => o.desc !== columns[i].desc && o.nullsFirst !== columns[i].nullsFirst);
    return forwards || backwards;
  });
}

/** The reason a read on `entityName` would scan its table, or null when an index answers it. */
export function unindexedReason(entityName: string, select: Select, entity: EntityDef | undefined): string | null {
  const ref = select.from?.ref;
  const head = ref?.[0] as { where?: unknown } | undefined;
  if ((ref?.length ?? 0) > 1 || (head && typeof head === 'object' && head.where)) return null;
  if (select.search) return '$search is not supported on this entity set';
  const aggregated = select.columns?.some(c => c.func && c.func !== 'count') ?? false;
  if (select.groupBy?.length || select.having || aggregated) return '$apply is not supported on this entity set';

  const lists = indexColumnLists(entityName, entity);
  const shape = whereShape(select.where);
  if (shape.unsupported) return `$filter uses a ${shape.unsupported}; filter with comparisons on indexed fields`;
  for (const col of shape.columns) {
    if (!reachable(col, lists, shape.fixed)) return `$filter on ${col} is not indexed`;
  }
  // A view has no index of its own. PostgreSQL may read all its rows for any order, so it needs an eq filter.
  if ((entity?.query || entity?.projection) && shape.narrowing.size === 0) {
    return 'this entity set is a view and needs an eq $filter on an indexed field';
  }
  // No index holds the time filter of a temporal entity, and many rows share one validFrom.
  const validFrom = new Set(validFromColumns(entity).map(lower));
  if (validFrom.size && ![...shape.narrowing].some(c => !validFrom.has(c))) {
    return 'this entity set is temporal and lists only rows valid now. Read a row by key, which fetches it when missing or expired, or use an eq $filter on an indexed field other than validFrom';
  }

  const counted = select.count === true || (select.columns?.some(c => c.func === 'count') ?? false);
  if (counted && !select.where?.length) return '$count needs a $filter on an indexed field';
  // a range on a large table counts every row in it
  if (counted && shape.narrowing.size === 0 && !RANGE_COUNTS.has(entityName)) return '$count needs an eq $filter on an indexed field';

  const order = (select.orderBy ?? []).filter(o => !o.implicit);
  if (order.some(o => !columnOf(o.ref))) return '$orderby supports plain fields only';
  const orderCols = readOrder(order, notNullColumns(entity));
  // after an equality on an indexed field few rows are left, so any order is cheap to sort
  if (orderCols.length && shape.narrowing.size === 0 && !orderServed(orderCols, indexOrders(entityName, entity), shape.fixed)) {
    return `$orderby on ${orderCols.map(c => c.name).join(', ')} needs an equality $filter or an index in that order`;
  }
  return null;
}

/** The fields a filter may start with on `entityName`; named in the refusal. */
export function filterableFields(entityName: string, entity: EntityDef | undefined): string[] {
  const validFrom = new Set(validFromColumns(entity).map(lower));
  const firsts = indexColumnLists(entityName, entity).map(l => l[0]).filter(c => !validFrom.has(c));
  return [...new Set(firsts)];
}

/** Registers the guard on the read service; refuses with 400 before any handler reads. */
export function guardLargeReads(srv: Pick<cds.Service, 'before' | 'prepend'>): void {
  const guarded = new Set(GUARDED_ENTITIES);
  srv.prepend(() => srv.before('READ', (req: Request) => {
    // in-process callers of a plugin host keep their queries; the guard covers HTTP requests
    if (!(req as unknown as { context?: { http?: unknown } }).context?.http) return;
    const name = req.target?.name?.split('.').pop();
    if (!name || !guarded.has(name)) return;
    const entity = cds.model?.definitions?.[`${DB_NAMESPACE}.${name}`] as EntityDef | undefined;
    const reason = unindexedReason(name, (req.query as { SELECT?: Select })?.SELECT ?? {}, entity);
    if (!reason) return;
    throw new BackendError(
      `${name}: ${reason} (indexed: ${filterableFields(name, entity).join(', ')})`,
      400,
      ERROR_CODES.QUERY_NOT_INDEXED,
    );
  }));
}
