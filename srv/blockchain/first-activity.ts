import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import { AssetHistory, Blocks, TransactionOutputs, Transactions } from '#cds-models/odatano/cardano';
import { readCursor } from './crawler/sync-state';
import { paymentCredentialOf } from '../utils/mappers';

const { SELECT } = cds.ql;

/** Most addresses plus policies one GetFirstActivity call takes. */
export const MAX_FIRST_ACTIVITY_ITEMS = 100;

export interface FirstActivityPoint {
  kind: 'address' | 'policy';
  value: string;
  txHash: string | null;
  slot: number | null;
  blockHash: string | null;
  blockHeight: number | null;
  previousSlot: number | null; // null = the block before is not stored
  previousBlockHash: string | null;
}

export interface FirstActivity {
  complete: boolean;
  crawlStartSlot: number | null;
  crawledToSlot: number | null;
  earliest: FirstActivityPoint | null;
  items: FirstActivityPoint[];
}

export interface FirstActivityScope {
  shelleyStartSlot: number;
  assetHistory: boolean;
}

/** Mint rows of one policy read from its first block; more transactions in one block are rare. */
const MINTS_PER_BLOCK = 1000;

type TxRow = { hash: string; slot: unknown; blockHash: string | null; blockHeight: unknown };
const num = (v: unknown): number | null => (v == null ? null : Number(v));

// Earliest output at the address. The (paymentCredential, txSeq) index serves the order;
// NULLS LAST matches that index on PostgreSQL.
async function firstOutputTx(tx: CapTransaction, address: string): Promise<TxRow | null> {
  const credential = paymentCredentialOf(address);
  if (!credential) return null;
  const q = SELECT.one.from(TransactionOutputs).columns('txSeq').where({ utxo_paymentCredential: credential, address_address: address });
  q.SELECT.orderBy = [{ ref: ['txSeq'], sort: 'asc', nulls: 'last' }];
  const out = await tx.run(q) as { txSeq?: unknown } | undefined;
  if (out?.txSeq == null) return null;
  return await tx.run(SELECT.one.from(Transactions).columns('hash', 'slot', 'blockHash', 'blockHeight').where({ txSeq: out.txSeq })) as TxRow | null ?? null;
}

// Earliest mint of any unit under the policy. A token first appears in an output of its minting
// transaction. Units are hex, so the range ends below '<policy>g'.
async function firstMintTx(tx: CapTransaction, policy: string): Promise<TxRow | null> {
  const mints = { unit: { between: policy, and: `${policy}g` }, action: 'mint' };
  // the height alone comes from the (unit, action, blockHeight) index without reading the table
  const first = SELECT.one.from(AssetHistory).columns('blockHeight').where(mints);
  first.SELECT.orderBy = [{ ref: ['blockHeight'], sort: 'asc', nulls: 'first' }];
  const height = await tx.run(first) as { blockHeight?: unknown } | undefined;
  if (!height) return null;
  const at = await tx.run(
    SELECT.from(AssetHistory).columns('txHash').where({ ...mints, blockHeight: height.blockHeight ?? null }).limit(MINTS_PER_BLOCK)
  ) as Array<{ txHash: string }>;
  if (!at?.length) return null;
  const q = SELECT.one.from(Transactions).columns('hash', 'slot', 'blockHash', 'blockHeight').where({ hash: { in: at.map(m => m.txHash) } });
  q.SELECT.orderBy = [{ ref: ['txSeq'], sort: 'asc', nulls: 'last' }];
  return await tx.run(q) as TxRow | null ?? null;
}

async function pointOf(tx: CapTransaction, kind: FirstActivityPoint['kind'], value: string, row: TxRow | null): Promise<FirstActivityPoint> {
  const point: FirstActivityPoint = {
    kind, value, txHash: null, slot: null, blockHash: null, blockHeight: null, previousSlot: null, previousBlockHash: null,
  };
  if (!row) return point;
  Object.assign(point, { txHash: row.hash, slot: num(row.slot), blockHash: row.blockHash, blockHeight: num(row.blockHeight) });
  if (!row.blockHash) return point;
  // Blocks stored by older versions have no previousHash. Then the block one height lower is the one before.
  const block = await tx.run(SELECT.one.from(Blocks).columns('previousHash').where({ hash: row.blockHash })) as { previousHash?: string | null } | undefined;
  const prevWhere = block?.previousHash ? { hash: block.previousHash } : point.blockHeight != null ? { height: point.blockHeight - 1 } : null;
  if (!prevWhere) return point;
  const prev = await tx.run(SELECT.one.from(Blocks).columns('hash', 'slot').where(prevWhere)) as { hash?: string; slot?: unknown } | undefined;
  point.previousBlockHash = prev?.hash ?? block?.previousHash ?? null;
  point.previousSlot = num(prev?.slot);
  return point;
}

/** First transaction with an output at each address or with each policy, from the crawled chain only. */
export async function firstActivity(
  tx: CapTransaction, scope: FirstActivityScope, addresses: string[], policies: string[],
): Promise<FirstActivity> {
  const cursor = await readCursor(tx);
  const crawlStartSlot = cursor?.startSlot ?? null;
  const fromShelley = crawlStartSlot != null && crawlStartSlot <= scope.shelleyStartSlot;
  const items: FirstActivityPoint[] = [];
  for (const a of addresses) items.push(await pointOf(tx, 'address', a, await firstOutputTx(tx, a)));
  for (const p of policies) items.push(await pointOf(tx, 'policy', p, await firstMintTx(tx, p)));
  const found = items.filter(i => i.slot != null);
  const earliest = found.reduce<FirstActivityPoint | null>((a, i) => (a == null || (i.slot as number) < (a.slot as number) ? i : a), null);
  return {
    complete: fromShelley && (policies.length === 0 || scope.assetHistory),
    crawlStartSlot,
    crawledToSlot: cursor?.lastSlot ?? null,
    earliest,
    items,
  };
}
