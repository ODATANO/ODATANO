import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { pageByKey } from './key-pages';
import { applyOutputFills, planOutputFills, type OutputFillCounts, type OutputSource } from './output-fields';
import { Transactions, TransactionOutputs, type TransactionOutput } from '#cds-models/odatano/cardano';

const { SELECT } = cds.ql;
const logger = cds.log('OutputDatumBackfill');

export class OutputDatumBackfillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputDatumBackfillError';
  }
}

export interface OutputDatumBackfillProgress extends OutputFillCounts {
  /** Stored outputs read. */
  scanned: number;
  /** Outputs with a datum hash and no inline datum. */
  candidates: number;
  /** Transactions read again from the backend. */
  transactions: number;
  /** Candidate transactions the backend did not return. */
  missing: number;
}

export interface OutputDatumBackfillOptions {
  client: Pick<CardanoClient, 'getTransactionsBatch' | 'supports'>;
  /** Stored outputs per page. */
  chunkSize?: number;
  /** Transactions per backend read. */
  batchSize?: number;
  onProgress?: (p: OutputDatumBackfillProgress) => void;
  /** Stops the walk before the next page. */
  shouldStop?: () => boolean;
}

type PageRow = Pick<TransactionOutput, 'txSeq' | 'outputIndex' | 'utxo_dataHash' | 'utxo_inlineDatum'>;

// Reads every transaction again that holds an output with a datum hash and no inline datum, and
// fills what the backend returns. Pages by primary key only. Backend reads run outside any DB tx.
export async function backfillOutputDatums(opts: OutputDatumBackfillOptions): Promise<OutputDatumBackfillProgress> {
  if (!opts.client.supports('getTransaction')) {
    throw new OutputDatumBackfillError('No configured backend serves transactions. With Ogmios only, run backfillTransactions over the crawled range.');
  }
  const chunkSize = opts.chunkSize ?? 5000;
  const batchSize = Math.min(opts.batchSize ?? 100, IN_CHUNK);
  const progress: OutputDatumBackfillProgress = { scanned: 0, candidates: 0, transactions: 0, missing: 0, outputs: 0, inputs: 0, ledgerUtxos: 0 };
  await pageByKey<PageRow>({
    entity: TransactionOutputs, keys: ['txSeq', 'outputIndex'], columns: ['utxo_dataHash', 'utxo_inlineDatum'], chunkSize,
    shouldStop: opts.shouldStop,
  }, async (rows) => {
    const candidates = rows.filter((r) => r.utxo_dataHash != null && r.utxo_inlineDatum == null);
    progress.scanned += rows.length;
    progress.candidates += candidates.length;

    for (const seqs of chunk([...new Set(candidates.map((r) => Number(r.txSeq)))], batchSize)) {
      const stored = (await cds.tx((tx: CapTransaction) => tx.run(
        SELECT.from(Transactions).columns('hash', 'txSeq').where({ txSeq: { in: seqs } })
      ))) as Array<{ hash: string; txSeq: number | string }> ?? [];
      const fresh = stored.length ? await opts.client.getTransactionsBatch(stored.map((t) => t.hash)) : new Map();
      const sources: OutputSource[] = stored.flatMap((t) => {
        const read = fresh.get(t.hash);
        return read ? [{ hash: t.hash, txSeq: Number(t.txSeq), outputs: read.outputs ?? [] }] : [];
      });
      progress.transactions += sources.length;
      progress.missing += seqs.length - sources.length;
      const fills = await cds.tx((tx: CapTransaction) => planOutputFills(tx, sources));
      const counts = await applyOutputFills(fills, { shouldStop: opts.shouldStop });
      progress.outputs += counts.outputs;
      progress.inputs += counts.inputs;
      progress.ledgerUtxos += counts.ledgerUtxos;
    }
    opts.onProgress?.({ ...progress });
  });
  logger.info(
    `output datums: ${progress.outputs} outputs, ${progress.inputs} inputs and ${progress.ledgerUtxos} UTxO set rows filled; ` +
    `${progress.candidates} candidates in ${progress.scanned} outputs, ${progress.transactions} transactions read, ${progress.missing} not returned`
  );
  return progress;
}
