import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { ChainPoint } from '../backends/cardano-backend';
import type { Transaction, TxInputLine } from '../../utils/types';
import { mapTransactionInputAssets, mapTransactionRedeemers, mapTransactionDatums, transactionSeq } from '../../utils/mappers';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { streamCrawledBlocks } from './certificate-backfill';
import { applyOutputFills, planOutputFills, type OutputFill } from './output-fields';
import { rewriteMetadata } from './metadata-payload-backfill';
import { bulkSqlKind, connectedDbKind, jsonFillUpdate, type FillColumn } from '../../utils/db-kind';
import type { LedgerLookup } from '../ledger-state';
import { TransactionInputs, TransactionInputAssets, TransactionInputAssetCopies, TransactionOutputs, TransactionOutputAssets, TransactionRedeemers, TransactionDatums, type TransactionInput } from '#cds-models/odatano/cardano';

const { SELECT, UPDATE, UPSERT, DELETE } = cds.ql;
const logger = cds.log('TransactionBackfill');

// Complete crawled transactions from a second chain-sync stream: spent outputs, input and output
// fields, redeemers, witness datums and metadata. Only empty fields are filled, and a metadata
// payload that differs from the chain is replaced. Mismatching transactions stay.

export class TransactionBackfillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionBackfillError';
  }
}

export interface TransactionBackfillProgress {
  /** Slot of the last block handled. */
  atSlot: number;
  blocks: number;
  transactions: number;
  /** Input rows that got at least one field. */
  inputs: number;
  /** Output rows that got a datum or reference-script field. */
  outputs: number;
  /** Redeemer rows that were missing or differed from the chain, now written. */
  redeemers: number;
  /** Witness datum rows that were missing, now written. */
  datums: number;
  /** Metadata rows whose payload was missing or differed from the chain. */
  metadata: number;
  /** Transactions whose stored rows differed from the ledger view (order, inputs or outputs the ledger did not apply) and were rewritten. */
  rewritten: number;
  /** Transactions left as they are: stored inputs differ from the stream. */
  skipped: number;
}

/** Resolves bare chain-sync inputs from the index (CardanoIndexer.resolveInputs). */
export interface InputResolver {
  resolveInputs(tx: CapTransaction, txs: Transaction[], ledger?: LedgerLookup, wantsAmount?: (input: TxInputLine) => boolean): Promise<void>;
}

export interface TransactionBackfillOptions {
  client: CardanoClient;
  indexer: InputResolver;
  fromSlot: number;
  toSlot: number;
  batchBlocks?: number;
  onProgress?: (p: TransactionBackfillProgress) => void;
  /** Ends the stream after the current batch. */
  shouldStop?: () => boolean;
}

export interface TransactionBackfillResult extends TransactionBackfillProgress {
  fromSlot: number;
  toSlot: number;
  intersection: ChainPoint | 'origin';
}

/** A stored input row with its key set. */
type StoredInputRow = TransactionInput & { txSeq: number | string; inputIndex: number };

const key = (txSeq: number | string, inputIndex: number): string => `${Number(txSeq)}#${Number(inputIndex)}`;
const lovelaceOf = (i: TxInputLine): string | null => i.amount?.find((a) => a.unit === 'lovelace')?.quantity ?? null;

// Whether a stored and a streamed input are the same: same flags, output, address and lovelace
// where known. A stored address the stream cannot resolve does not match.
function sameInput(row: StoredInputRow, fresh: TxInputLine, storedLovelace: string | null): boolean {
  if (Boolean(row.isCollateral) !== Boolean(fresh.isCollateral) || Boolean(row.isReference) !== Boolean(fresh.isReference)) return false;
  if (row.spentTxHash != null) {
    return row.spentTxHash === fresh.txHash && Number(row.spentOutputIndex) === fresh.outputIndex;
  }
  if (!row.address_address) return true;
  if (!fresh.address) return false;
  if (row.address_address !== fresh.address) return false;
  const freshLovelace = lovelaceOf(fresh);
  return storedLovelace == null || freshLovelace == null || String(storedLovelace) === String(freshLovelace);
}

/** Stored rows in stream order if they hold the same outputs once each, else null. */
function reorderByOutpoint(rows: StoredInputRow[], fresh: TxInputLine[]): StoredInputRow[] | null {
  if (rows.length !== fresh.length || rows.some((r) => r.spentTxHash == null)) return null;
  const byOutpoint = new Map<string, StoredInputRow[]>();
  for (const r of rows) {
    const k = `${r.spentTxHash}#${Number(r.spentOutputIndex)}#${Boolean(r.isCollateral)}#${Boolean(r.isReference)}`;
    byOutpoint.set(k, [...(byOutpoint.get(k) ?? []), r]);
  }
  const ordered: StoredInputRow[] = [];
  for (const f of fresh) {
    const k = `${f.txHash}#${f.outputIndex}#${Boolean(f.isCollateral)}#${Boolean(f.isReference)}`;
    const r = byOutpoint.get(k)?.shift();
    if (!r) return null;
    ordered.push(r);
  }
  return ordered;
}

/** Columns of `row` that are empty and `fresh` can fill. */
function missingFields(row: StoredInputRow, fresh: TxInputLine): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  if (row.spentTxHash == null && fresh.txHash) {
    set.spentTxHash = fresh.txHash;
    set.spentOutputIndex = fresh.outputIndex;
  }
  if (row.utxoData_dataHash == null && fresh.dataHash) set.utxoData_dataHash = fresh.dataHash;
  if (row.utxoData_inlineDatum == null && fresh.inlineDatum) set.utxoData_inlineDatum = fresh.inlineDatum;
  if (row.utxoData_referenceScriptHash == null && fresh.referenceScriptHash) set.utxoData_referenceScriptHash = fresh.referenceScriptHash;
  if (row.utxoData_referenceScriptSize == null && fresh.referenceScriptSize != null) set.utxoData_referenceScriptSize = fresh.referenceScriptSize;
  if (row.utxoData_referenceScriptType == null && fresh.referenceScriptType) set.utxoData_referenceScriptType = fresh.referenceScriptType;
  if (!row.address_address && fresh.address) {
    set.address_address = fresh.address;
    set.hasAddresses = true;
    set.hasAssets = (fresh.amount ?? []).length > 0;
  }
  return set;
}

/** Empty columns of one stored input and the values that fill them. */
export interface InputFill {
  txSeq: number;
  inputIndex: number;
  set: Record<string, unknown>;
}

/** Inputs after which a batch ends. Each one is a lookup of its spent output. */
const BATCH_INPUTS = 5000;

const INPUTS_TABLE = 'odatano_cardano_TransactionInputs';
/** Rows per statement; one JSON parameter each. */
const FILL_CHUNK = 5000;

/** Fill columns in the order the JSON records and the SET list use them. */
const FILL_COLUMNS: FillColumn[] = [
  ['spentTxHash', 'text'],
  ['spentOutputIndex', 'integer'],
  ['utxoData_dataHash', 'text'],
  ['utxoData_inlineDatum', 'text'],
  ['utxoData_referenceScriptHash', 'text'],
  ['utxoData_referenceScriptSize', 'integer'],
  ['utxoData_referenceScriptType', 'text'],
  ['address_address', 'text'],
  ['hasAddresses', 'boolean'],
  ['hasAssets', 'boolean'],
];

// One UPDATE per chunk that joins a JSON array of fills on the input key. COALESCE keeps existing
// values. Null for databases other than Postgres and SQLite, which update row by row.
export function inputFillStatement(kind: string): string | null {
  const bulk = bulkSqlKind(kind);
  if (!bulk) return null;
  const set = FILL_COLUMNS
    .map(([c]) => c.startsWith('has')
      ? `${c} = CASE WHEN v.address_address IS NOT NULL AND t.address_address IS NULL THEN v.${c} ELSE t.${c} END`
      : `${c} = COALESCE(t.${c}, v.${c})`)
    .join(', ');
  return jsonFillUpdate(bulk, { table: INPUTS_TABLE, keys: [['txSeq', 'bigint'], ['inputIndex', 'integer']], values: FILL_COLUMNS, set });
}

/** Writes the fills of a batch: bulk statement where the database has one, else row by row. */
export async function writeInputFills(tx: CapTransaction, fills: InputFill[]): Promise<void> {
  if (!fills.length) return;
  const sql = inputFillStatement(connectedDbKind());
  if (!sql) {
    for (const f of fills) await tx.run(UPDATE.entity(TransactionInputs).set(f.set).where({ txSeq: f.txSeq, inputIndex: f.inputIndex }));
    return;
  }
  for (const part of chunk(fills, FILL_CHUNK)) {
    const records = part.map((f) => {
      const r: Record<string, unknown> = { txseq: f.txSeq, inputindex: f.inputIndex };
      for (const [c] of FILL_COLUMNS) r[c.toLowerCase()] = f.set[c] ?? null;
      return r;
    });
    await tx.run(sql, [JSON.stringify(records)]);
  }
}

// Rewrite one transaction's inputs in ledger order. Rows left out are dropped, empty fields filled.
async function rewriteInOrder(tx: CapTransaction, seq: number, ordered: StoredInputRow[], fresh: TxInputLine[]): Promise<void> {
  const assets = (await tx.run(SELECT.from(TransactionInputAssetCopies).where({ input_txSeq: seq }))) as Array<Record<string, unknown>> ?? [];
  const newIndex = new Map(ordered.map((r, i) => [Number(r.inputIndex), i]));
  const rows = ordered.map((r, i) => ({ ...r, ...missingFields(r, fresh[i]), txSeq: seq, inputIndex: i }));
  // assets of rows the ledger view drops go with them
  const movedAssets = assets
    .filter((a) => newIndex.has(Number(a.input_inputIndex)))
    .map((a) => ({ ...a, input_txSeq: seq, input_inputIndex: newIndex.get(Number(a.input_inputIndex)) }));
  await tx.run(DELETE.from(TransactionInputAssetCopies).where({ input_txSeq: seq }));
  await tx.run(DELETE.from(TransactionInputs).where({ txSeq: seq }));
  await tx.run(UPSERT.into(TransactionInputs).entries(rows));
  if (movedAssets.length) await tx.run(UPSERT.into(TransactionInputAssetCopies).entries(movedAssets));
}

// Delete outputs the ledger never produced, which some providers list for phase-2 results.
// Runs only when every streamed output is stored. Returns the transactions touched.
async function dropUnappliedOutputs(tx: CapTransaction, txs: Transaction[]): Promise<number[]> {
  const wanted = new Map(txs.map((t) => [transactionSeq(t), new Set((t.outputs ?? []).map((o) => o.outputIndex))]));
  const stored = new Map<number, number[]>();
  for (const seqChunk of chunk([...wanted.keys()], IN_CHUNK)) {
    const rows = (await tx.run(SELECT.from(TransactionOutputs).columns('txSeq', 'outputIndex').where({ txSeq: { in: seqChunk } }))) as Array<{ txSeq: number | string; outputIndex: number }>;
    for (const r of rows ?? []) stored.set(Number(r.txSeq), [...(stored.get(Number(r.txSeq)) ?? []), Number(r.outputIndex)]);
  }
  const touched: number[] = [];
  for (const [seq, indices] of stored) {
    const keep = wanted.get(seq)!;
    const extra = indices.filter((i) => !keep.has(i));
    if (!extra.length || [...keep].some((i) => !indices.includes(i))) continue;
    await tx.run(DELETE.from(TransactionOutputAssets).where({ output_txSeq: seq, output_outputIndex: { in: extra } }));
    await tx.run(DELETE.from(TransactionOutputs).where({ txSeq: seq, outputIndex: { in: extra } }));
    touched.push(seq);
  }
  return touched;
}

type RedeemerRow = ReturnType<typeof mapTransactionRedeemers>[number];
type DatumRow = ReturnType<typeof mapTransactionDatums>[number];
/** The fields of a redeemer row next to its key. */
const REDEEMER_FIELDS = ['data', 'mem', 'steps', 'spentTxHash', 'spentOutputIndex', 'policyId'] as const;

/** Redeemer rows the index lacks or holds with other values. */
async function changedRedeemers(tx: CapTransaction, fresh: RedeemerRow[]): Promise<RedeemerRow[]> {
  const rowKey = (r: RedeemerRow): string => `${String(r.tx_hash)}#${String(r.purpose)}#${String(r.redeemerIndex)}`;
  const text = (v: unknown): string | null => (v == null ? null : String(v));
  const stored = new Map<string, RedeemerRow>();
  for (const hashes of chunk([...new Set(fresh.map((r) => r.tx_hash as string))], IN_CHUNK)) {
    const rows = (await tx.run(SELECT.from(TransactionRedeemers).where({ tx_hash: { in: hashes } }))) as RedeemerRow[];
    for (const r of rows ?? []) stored.set(rowKey(r), r);
  }
  return fresh.filter((r) => {
    const held = stored.get(rowKey(r));
    return !held || REDEEMER_FIELDS.some((f) => text(held[f]) !== text(r[f]));
  });
}

// Datum rows the index lacks. The key holds the hash of the datum, so a stored row is the same row.
async function missingDatums(tx: CapTransaction, fresh: DatumRow[]): Promise<DatumRow[]> {
  const rowKey = (r: DatumRow): string => `${String(r.tx_hash)}#${String(r.dataHash)}`;
  const stored = new Set<string>();
  for (const hashes of chunk([...new Set(fresh.map((r) => r.tx_hash as string))], IN_CHUNK)) {
    const rows = (await tx.run(SELECT.from(TransactionDatums).columns('tx_hash', 'dataHash').where({ tx_hash: { in: hashes } }))) as DatumRow[];
    for (const r of rows ?? []) stored.add(rowKey(r));
  }
  return fresh.filter((r) => !stored.has(rowKey(r)));
}

export async function backfillTransactions(opts: TransactionBackfillOptions): Promise<TransactionBackfillResult> {
  const { fromSlot, toSlot, indexer } = opts;
  const progress: TransactionBackfillProgress = { atSlot: 0, blocks: 0, transactions: 0, inputs: 0, outputs: 0, redeemers: 0, datums: 0, metadata: 0, rewritten: 0, skipped: 0 };
  let started = false;
  /** Output fields the last batch found missing; written once its transaction ended. */
  let outputFills: OutputFill[] = [];

  const intersection = await streamCrawledBlocks(
    { ...opts, errorType: TransactionBackfillError },
    (_block, txs) => txs,
    async (tx, blocks) => {
      const txs = blocks.flatMap((b) => b.payload);
      progress.blocks += blocks.length;
      progress.transactions += txs.length;
      if (!txs.length) return;

      outputFills = await planOutputFills(tx, txs.map((t) => ({ hash: t.hash, txSeq: transactionSeq(t), outputs: t.outputs ?? [] })));

      const seqs = txs.map((t) => transactionSeq(t));
      const stored = new Map<string, StoredInputRow>();
      const storedCount = new Map<string, number>();
      const storedBySeq = new Map<string, StoredInputRow[]>();
      for (const seqChunk of chunk(seqs, IN_CHUNK)) {
        const rows = (await tx.run(SELECT.from(TransactionInputs).where({ txSeq: { in: seqChunk } }))) as StoredInputRow[];
        for (const r of rows ?? []) {
          stored.set(key(r.txSeq, r.inputIndex), r);
          storedCount.set(String(Number(r.txSeq)), (storedCount.get(String(Number(r.txSeq))) ?? 0) + 1);
          storedBySeq.set(String(Number(r.txSeq)), [...(storedBySeq.get(String(Number(r.txSeq))) ?? []), r]);
        }
      }

      // A row without outpoint is matched by address and lovelace, one without address gets its
      // assets. Only those transactions need the amounts of their spent outputs.
      const withAmounts = new Set<TxInputLine>();
      const matchedByLovelace: number[] = [];
      for (const t of txs) {
        const seq = transactionSeq(t);
        const rows = storedBySeq.get(String(seq)) ?? [];
        if (rows.some((r) => r.spentTxHash == null)) matchedByLovelace.push(seq);
        if (rows.some((r) => r.spentTxHash == null || !r.address_address)) for (const i of t.inputs ?? []) withAmounts.add(i);
      }
      const storedLovelace = new Map<string, string>();
      for (const seqChunk of chunk(matchedByLovelace, IN_CHUNK)) {
        const lovelace = (await tx.run(SELECT.from(TransactionInputAssets).columns('input_txSeq', 'input_inputIndex', 'asset_quantity')
          .where({ input_txSeq: { in: seqChunk }, unit: 'lovelace' }))) as Array<{ input_txSeq: number | string; input_inputIndex: number; asset_quantity: unknown }>;
        for (const a of lovelace ?? []) storedLovelace.set(key(a.input_txSeq, a.input_inputIndex), String(a.asset_quantity));
      }

      // the UTxO set rows answer too: they keep spent outputs, also those from before the crawl
      await indexer.resolveInputs(tx, txs, { hashes: new Set(), rows: new Map(), assets: new Map() }, (input) => withAmounts.has(input));

      const fills: InputFill[] = [];
      const assetRows: ReturnType<typeof mapTransactionInputAssets> = [];
      const reorders: Array<{ seq: number; rows: StoredInputRow[]; inputs: TxInputLine[] }> = [];
      const rewritten = new Set<number>();
      for (const t of txs) {
        const seq = transactionSeq(t);
        const inputs = t.inputs ?? [];
        const rows = inputs.map((_, i) => stored.get(key(seq, i)));
        const lines = (storedCount.get(String(seq)) ?? 0) === inputs.length && rows.every((r, i) => r && sameInput(r, inputs[i], storedLovelace.get(key(seq, i)) ?? null));
        if (!lines) {
          // after a phase-2 failure the ledger applied no regular input: rows a provider stored for them go
          const all = [...(storedBySeq.get(String(seq)) ?? [])].sort((a, b) => Number(a.inputIndex) - Number(b.inputIndex));
          const kept = t.spendsCollaterals ? all.filter((r) => r.isCollateral || r.isReference) : all;
          const inPlace = kept.length === inputs.length &&
            kept.every((r, i) => sameInput(r, inputs[i], storedLovelace.get(key(seq, Number(r.inputIndex))) ?? null));
          const ordered = inPlace ? kept : reorderByOutpoint(kept, inputs);
          if (ordered) {
            reorders.push({ seq, rows: ordered, inputs });
            rewritten.add(seq);
            continue;
          }
          progress.skipped++;
          logger.debug(`Transaction ${t.hash}: stored inputs differ from the stream, left as it is`);
          continue;
        }
        for (let i = 0; i < inputs.length; i++) {
          const set = missingFields(rows[i]!, inputs[i]);
          if (!Object.keys(set).length) continue;
          fills.push({ txSeq: seq, inputIndex: i, set });
          if (set.address_address) assetRows.push(...mapTransactionInputAssets(seq, inputs).filter((a) => a.input_inputIndex === i));
        }
      }
      await writeInputFills(tx, fills);
      progress.inputs += fills.length;
      if (assetRows.length) await tx.run(UPSERT.into(TransactionInputAssetCopies).entries(assetRows));
      for (const r of reorders) await rewriteInOrder(tx, r.seq, r.rows, r.inputs);
      for (const seq of await dropUnappliedOutputs(tx, txs)) rewritten.add(seq);
      progress.rewritten += rewritten.size;

      const redeemerRows = await changedRedeemers(tx, txs.flatMap((t) => mapTransactionRedeemers(t.hash, t.redeemers ?? [])));
      progress.redeemers += redeemerRows.length;
      if (redeemerRows.length) await tx.run(UPSERT.into(TransactionRedeemers).entries(redeemerRows));
      const datumRows = await missingDatums(tx, txs.flatMap((t) => mapTransactionDatums(t.hash, t.datums ?? [])));
      progress.datums += datumRows.length;
      if (datumRows.length) await tx.run(UPSERT.into(TransactionDatums).entries(datumRows));
      progress.metadata += await rewriteMetadata(tx, txs);
    },
    async (atSlot) => {
      // before the next batch, so its inputs read the filled outputs
      const fills = outputFills;
      outputFills = [];
      const filled = await applyOutputFills(fills, { shouldStop: opts.shouldStop });
      progress.outputs += filled.outputs;
      if (filled.stopped) return;
      started = true;
      progress.atSlot = atSlot;
      opts.onProgress?.({ ...progress });
    },
    { of: (txs) => txs.reduce((n, t) => n + (t.inputs?.length ?? 0), 0), limit: BATCH_INPUTS },
  );
  if (!started) progress.atSlot = intersection === 'origin' ? 0 : intersection.slot;
  logger.info(
    `Transaction backfill ${fromSlot}..${toSlot}: ${progress.blocks} blocks, ${progress.inputs} inputs, ${progress.outputs} outputs, ` +
    `${progress.redeemers} redeemers, ${progress.datums} datums, ${progress.metadata} metadata rows, ${progress.rewritten} transactions rewritten, ${progress.skipped} skipped`
  );
  return { ...progress, fromSlot, toSlot, intersection };
}
