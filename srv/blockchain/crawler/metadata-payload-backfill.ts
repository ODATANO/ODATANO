import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { ChainPoint } from '../backends/cardano-backend';
import type { JSONValue, Transaction } from '../../utils/types';
import { mapTransactionMetadata, transactionSeq } from '../../utils/mappers';
import { parseJson, stringifyJson } from '../../utils/deep-json';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { streamCrawledBlocks } from './certificate-backfill';
import { TransactionMetadata } from '#cds-models/odatano/cardano';

const { SELECT, UPSERT } = cds.ql;
const logger = cds.log('MetadataPayloadBackfill');

// Replace stored metadata payloads that differ from the chain, from a second chain-sync stream
// over crawled blocks. Only TransactionMetadata is read and written.

export class MetadataPayloadBackfillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetadataPayloadBackfillError';
  }
}

type MetadataRow = ReturnType<typeof mapTransactionMetadata>[number];

/** The metadata of streamed transactions as rows, and the labels that cannot be compared. */
export interface StreamedMetadata {
  rows: MetadataRow[];
  /** Labels the stream carried without readable CBOR; their stored payload stays. */
  incomplete: number;
}

export interface MetadataPayloadBackfillProgress {
  /** Slot of the last block handled. */
  atSlot: number;
  blocks: number;
  transactions: number;
  /** Metadata labels read from their CBOR. */
  labels: number;
  /** Stored payloads that were missing or differed from the chain, now written. */
  payloads: number;
  /** Labels the stream carried without readable CBOR; their stored payload stays. */
  incomplete: number;
}

export interface MetadataPayloadBackfillOptions {
  client: CardanoClient;
  fromSlot: number;
  toSlot: number;
  batchBlocks?: number;
  onProgress?: (p: MetadataPayloadBackfillProgress) => void;
  /** Ends the stream after the current batch. */
  shouldStop?: () => boolean;
}

export interface MetadataPayloadBackfillResult extends MetadataPayloadBackfillProgress {
  fromSlot: number;
  toSlot: number;
  /** The chain point the stream started after. */
  intersection: ChainPoint | 'origin';
}

/** Labels after which a stream without any metadata CBOR ends the run. */
const LABELS_BEFORE_VERDICT = 1000;

/** JSON text of `value` with the keys of every object in order, so two payloads compare by content. */
function sortedJson(value: JSONValue): string {
  const sort = (v: JSONValue): JSONValue => {
    if (Array.isArray(v)) return v.map(sort);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
  };
  return stringifyJson(sort(value));
}

/** True when two stored payloads say the same; a payload too deep to compare counts as different. */
export function samePayload(stored: string | null | undefined, fresh: string | null | undefined): boolean {
  if (stored == null || fresh == null) return stored == null && fresh == null;
  if (stored === fresh) return true;
  try {
    return sortedJson(parseJson(stored)) === sortedJson(parseJson(fresh));
  } catch {
    return false;
  }
}

export function streamedMetadata(txs: Transaction[]): StreamedMetadata {
  const labels = txs.flatMap((t) => (t.metadata ?? []).map((label) => ({ label, txSeq: transactionSeq(t) })));
  const complete = labels.filter((l) => !l.label.incomplete);
  return {
    rows: complete.flatMap((l) => mapTransactionMetadata([l.label], l.txSeq)),
    incomplete: labels.length - complete.length,
  };
}

// Store the rows whose stored payload is missing or says something else. Returns the rows written.
export async function writeChangedMetadata(tx: CapTransaction, fresh: MetadataRow[]): Promise<number> {
  if (!fresh.length) return 0;
  const rowKey = (hash: unknown, id: unknown): string => `${String(hash)}#${String(id)}`;
  const stored = new Map<string, string | null>();
  for (const hashes of chunk([...new Set(fresh.map((r) => r.tx_hash as string))], IN_CHUNK)) {
    const rows = (await tx.run(SELECT.from(TransactionMetadata).columns('id', 'tx_hash', 'payload').where({ tx_hash: { in: hashes } }))) as Array<{ id: number | string; tx_hash: string; payload: string | null }>;
    for (const r of rows ?? []) stored.set(rowKey(r.tx_hash, r.id), r.payload);
  }
  const changed = fresh.filter((r) => {
    const key = rowKey(r.tx_hash, r.id);
    return !stored.has(key) || !samePayload(stored.get(key), r.payload);
  });
  if (changed.length) await tx.run(UPSERT.into(TransactionMetadata).entries(changed));
  return changed.length;
}

/** The metadata step of a backfill over streamed transactions. Returns the rows written. */
export function rewriteMetadata(tx: CapTransaction, txs: Transaction[]): Promise<number> {
  return writeChangedMetadata(tx, streamedMetadata(txs).rows);
}

export async function backfillMetadataPayloads(opts: MetadataPayloadBackfillOptions): Promise<MetadataPayloadBackfillResult> {
  const { fromSlot, toSlot } = opts;
  const progress: MetadataPayloadBackfillProgress = { atSlot: 0, blocks: 0, transactions: 0, labels: 0, payloads: 0, incomplete: 0 };
  let started = false;
  // the JSON of Ogmios cannot repair a payload, so a stream without the CBOR has nothing to write
  const withoutCbor = (): boolean => progress.labels === 0 && progress.incomplete > 0;
  const noCbor = (): Error => new MetadataPayloadBackfillError(
    `None of the ${progress.incomplete} metadata labels read from slot ${fromSlot} on came with its CBOR. Start Ogmios with --include-metadata-cbor.`);

  const intersection = await streamCrawledBlocks(
    { ...opts, errorType: MetadataPayloadBackfillError },
    (_block, txs) => streamedMetadata(txs),
    async (tx, blocks) => {
      for (const b of blocks) {
        progress.blocks++;
        progress.transactions += b.transactions;
        progress.labels += b.payload.rows.length;
        progress.incomplete += b.payload.incomplete;
      }
      if (withoutCbor() && progress.incomplete >= LABELS_BEFORE_VERDICT) throw noCbor();
      progress.payloads += await writeChangedMetadata(tx, blocks.flatMap((b) => b.payload.rows));
    },
    (atSlot) => {
      started = true;
      progress.atSlot = atSlot;
      opts.onProgress?.({ ...progress });
    },
  );
  if (withoutCbor()) throw noCbor();
  if (!started) progress.atSlot = intersection === 'origin' ? 0 : intersection.slot;
  logger.info(`Metadata payload backfill ${fromSlot}..${toSlot}: ${progress.blocks} blocks, ${progress.labels} labels, ${progress.payloads} payloads written, ${progress.incomplete} labels without readable CBOR`);
  return { ...progress, fromSlot, toSlot, intersection };
}
