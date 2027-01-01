import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { ChainPoint, ChainSyncHandle } from '../backends/cardano-backend';
import type { BlockData, Transaction } from '../../utils/types';
import { mapTransactionCertificates, mapTransactionCredits, mapTransactionWithdrawals } from '../../utils/mappers';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { readCursor } from './sync-state';
import { Block, TransactionCertificates, TransactionCredits, TransactionWithdrawals, Transactions } from '#cds-models/odatano/cardano';

const { SELECT, UPSERT, UPDATE, DELETE } = cds.ql;
const logger = cds.log('CertificateBackfill');

// Fill certificates, withdrawals and credits for already crawled blocks from a second chain-sync stream.
// Only those three tables are written, and a repeat run is idempotent. Unknown blocks are skipped.

export class CertificateBackfillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CertificateBackfillError';
  }
}

export interface CertificateBackfillProgress {
  /** Slot of the last block handled. */
  atSlot: number;
  blocks: number;
  transactions: number;
  certificates: number;
  withdrawals: number;
  /** Stored rows removed: certificates and withdrawals of transactions whose script phase failed. */
  removed: number;
}

export interface CertificateBackfillOptions {
  client: CardanoClient;
  /** First slot to cover; the stream intersects at the newest indexed block before it. */
  fromSlot: number;
  /** Last slot to cover; the stream ends at the first block past it. */
  toSlot: number;
  /** Rows are written per batch of blocks; smaller batches show progress sooner. */
  batchBlocks?: number;
  onProgress?: (p: CertificateBackfillProgress) => void;
  /** Ends the stream after the current batch. */
  shouldStop?: () => boolean;
}

export interface CertificateBackfillResult extends CertificateBackfillProgress {
  fromSlot: number;
  toSlot: number;
  /** The chain point the stream started after. */
  intersection: ChainPoint | 'origin';
}

// Newest crawled block before `slot`, else the crawl start. Lazily indexed blocks below the start
// are never picked, since they may lie on a fork the node no longer knows.
export async function intersectionBefore(db: CapTransaction, slot: number): Promise<ChainPoint | 'origin'> {
  const cursor = await readCursor(db);
  const floor = cursor?.startSlot ?? null;
  const range = floor != null ? { between: floor, and: slot - 1 } : { '<': slot };
  type Row = { hash?: string; slot?: number | string; height?: number | string };
  let row: Row | null = null;
  if (floor == null || slot - 1 >= floor) {
    const q = SELECT.one.from(Block).columns('hash', 'slot', 'height').where({ slot: range });
    // nulls last is the order the slot index (NULLS FIRST) is read backwards in; the range excludes null
    q.SELECT.orderBy = [{ ref: ['slot'], sort: 'desc', nulls: 'last' }];
    row = (await db.run(q)) as Row | null;
  }
  if (row?.hash && row.slot != null) return { slot: Number(row.slot), hash: row.hash, height: row.height == null ? undefined : Number(row.height) };
  if (floor != null && cursor?.startBlockHash) return { slot: floor, hash: cursor.startBlockHash };
  return 'origin';
}

/** One streamed block of a backfill, with what the collector took from it. */
export interface StreamedBlock<T> {
  hash: string;
  slot: number;
  transactions: number;
  /** Hashes of the nested transactions. */
  nested: string[];
  payload: T;
}

export interface CrawledBlockStreamOptions {
  client: CardanoClient;
  fromSlot: number;
  toSlot: number;
  batchBlocks?: number;
  /** Error class the range and backend checks throw. */
  errorType?: new (message: string) => Error;
  /** Ends the stream after the current batch. */
  shouldStop?: () => boolean;
}

/** Ends a batch before its block count is reached, once its payloads weigh `limit`. */
export interface BatchWeight<T> {
  of: (payload: T) => number;
  limit: number;
}

// Stream `fromSlot..toSlot` over a second chain-sync connection and pass stored blocks to
// `writeBatch`, one DB transaction per batch. `afterBatch` runs once that transaction ended,
// before the next batch. Returns the intersection used.
export async function streamCrawledBlocks<T>(
  opts: CrawledBlockStreamOptions,
  collect: (block: BlockData, txs: Transaction[]) => T,
  writeBatch: (tx: CapTransaction, blocks: StreamedBlock<T>[]) => Promise<void>,
  afterBatch: (toSlot: number) => void | Promise<void>,
  weight?: BatchWeight<T>,
): Promise<ChainPoint | 'origin'> {
  const { client, fromSlot, toSlot } = opts;
  const Err = opts.errorType ?? CertificateBackfillError;
  if (!Number.isInteger(fromSlot) || !Number.isInteger(toSlot) || fromSlot < 0 || toSlot < fromSlot) {
    throw new Err(`Invalid slot range ${fromSlot}..${toSlot}`);
  }
  const backend = client.getChainSyncBackend();
  if (!backend) throw new Err('No chain-sync backend available (the backfill streams from Ogmios).');
  const batchBlocks = Math.max(1, opts.batchBlocks ?? 200);

  const intersection = await cds.tx((tx) => intersectionBefore(tx, fromSlot));
  const points: ChainPoint[] | 'origin' = intersection === 'origin' ? 'origin' : [intersection];

  let pending: StreamedBlock<T>[] = [];
  let pendingWeight = 0;

  // Read the stored blocks of the batch's slot range in one range query, not one lookup per block.
  const flush = async (): Promise<void> => {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    pendingWeight = 0;
    const fromBatch = batch[0].slot, toBatch = batch[batch.length - 1].slot;
    await cds.tx(async (tx) => {
      const rows = (await tx.run(
        SELECT.from(Block).columns('hash').where({ slot: { between: fromBatch, and: toBatch } })
      )) as Array<{ hash: string }>;
      const known = new Set(rows.map((r) => r.hash));
      const storedNested = new Set<string>();
      for (const part of chunk(batch.flatMap((b) => b.nested), IN_CHUNK)) {
        const found = (await tx.run(SELECT.from(Transactions).columns('hash').where({ hash: { in: part } }))) as Array<{ hash: string }>;
        for (const r of found) storedNested.add(r.hash);
      }
      const held = batch.filter((b) => {
        if (!known.has(b.hash)) {
          logger.warn(`Block ${b.hash} at slot ${b.slot} is not in the index, skipped`);
          return false;
        }
        // without them the other transactions of the block are stored at other positions
        if (!b.nested.every((h) => storedNested.has(h))) {
          logger.warn(`Block ${b.hash} at slot ${b.slot} is stored without its nested transactions, skipped`);
          return false;
        }
        return true;
      });
      await writeBatch(tx, held);
    });
    await afterBatch(toBatch);
  };

  let handle: ChainSyncHandle | null = null;
  let settled = false;
  const done = new Promise<void>((resolve, reject) => {
    const finish = (err?: unknown): void => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve();
    };
    const onBlock = async (block: BlockData, txs: Transaction[]): Promise<void> => {
      if (settled) return;
      const slot = block.slot ?? 0;
      if (slot > toSlot || opts.shouldStop?.()) { finish(); return; }
      if (slot < fromSlot) return;   // between the intersection and the range: skipped, not counted
      const payload = collect(block, txs);
      pending.push({ hash: block.hash, slot, transactions: txs.length, nested: txs.filter((t) => t.parentTxHash).map((t) => t.hash), payload });
      if (weight) pendingWeight += weight.of(payload);
      if (pending.length >= batchBlocks || (weight && pendingWeight >= weight.limit)) await flush();
      if (slot === toSlot) finish();
    };
    backend.openChainSync(points, {
      rollForward: (block, txs) => onBlock(block, txs).catch(finish),
      // The handshake acknowledges the intersection; a reorg mid-run is the crawler's to undo,
      // it deletes the rows of the rolled-back transactions.
      rollBackward: async () => undefined,
      onError: async (err) => finish(err),
    }).then((h) => { handle = h; if (settled) void h.close().catch(() => undefined); }, finish);
  });

  try {
    await done;
    await flush();
  } finally {
    const h = handle as ChainSyncHandle | null;
    if (h) { try { await h.close(); } catch { /* best effort */ } }
  }
  return intersection;
}

export async function backfillCertificates(opts: CertificateBackfillOptions): Promise<CertificateBackfillResult> {
  const { fromSlot, toSlot } = opts;
  const progress: CertificateBackfillProgress = { atSlot: 0, blocks: 0, transactions: 0, certificates: 0, withdrawals: 0, removed: 0 };
  let started = false;

  const intersection = await streamCrawledBlocks(
    opts,
    (_block, txs) => ({
      certs: txs.flatMap((t) => mapTransactionCertificates(t.hash, t.certificates ?? [])),
      withdrawals: txs.flatMap((t) => mapTransactionWithdrawals(t.hash, t.withdrawals ?? [])),
      credits: txs.flatMap((t) => mapTransactionCredits(t.hash, t.credits ?? [])),
      failed: txs.filter((t) => t.spendsCollaterals).map((t) => t.hash),
      // the rule of the crawl: every transaction of the block reported its withdrawals
      withdrawalsReported: txs.every((t) => t.withdrawals !== undefined),
    }),
    async (tx, blocks) => {
      const certs = blocks.flatMap((b) => b.payload.certs);
      const withdrawals = blocks.flatMap((b) => b.payload.withdrawals);
      const credits = blocks.flatMap((b) => b.payload.credits);
      for (const b of blocks) {
        progress.blocks++;
        progress.transactions += b.transactions;
      }
      progress.certificates += certs.length;
      progress.withdrawals += withdrawals.length;
      if (certs.length) await tx.run(UPSERT.into(TransactionCertificates).entries(certs));
      if (withdrawals.length) await tx.run(UPSERT.into(TransactionWithdrawals).entries(withdrawals));
      if (credits.length) await tx.run(UPSERT.into(TransactionCredits).entries(credits));
      // the ledger applied neither for a failed script phase; an earlier version stored them
      for (const part of chunk(blocks.flatMap((b) => b.payload.failed), IN_CHUNK)) {
        progress.removed += Number(await tx.run(DELETE.from(TransactionCertificates).where({ tx_hash: { in: part } }))) || 0;
        progress.removed += Number(await tx.run(DELETE.from(TransactionWithdrawals).where({ tx_hash: { in: part } }))) || 0;
      }
      // the account snapshot derives credited amounts only over blocks marked here
      for (const part of chunk(blocks.filter((b) => b.payload.withdrawalsReported).map((b) => b.hash), IN_CHUNK)) {
        await tx.run(UPDATE.entity(Block).set({ withdrawalsReported: true }).where({ hash: { in: part } }));
      }
    },
    (atSlot) => {
      started = true;
      progress.atSlot = atSlot;
      opts.onProgress?.({ ...progress });
    },
  );
  if (!started) progress.atSlot = intersection === 'origin' ? 0 : intersection.slot;
  logger.info(`Certificate backfill ${fromSlot}..${toSlot}: ${progress.blocks} blocks, ${progress.certificates} certificates, ${progress.withdrawals} withdrawals, ${progress.removed} rows of failed transactions removed`);
  return { ...progress, fromSlot, toSlot, intersection };
}
