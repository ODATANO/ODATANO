import cds from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { ChainPoint } from '../backends/cardano-backend';
import type { Transaction } from '../../utils/types';
import { transactionSeq } from '../../utils/mappers';
import { streamCrawledBlocks } from './certificate-backfill';
import { applyOutputFills, planOutputFills, SCRIPT_FIELDS, type OutputFill, type OutputSource } from './output-fields';

const logger = cds.log('ReferenceScriptBackfill');

// Fill the reference-script fields of stored outputs, of the inputs that name them and of their
// UTxO set rows, from a second chain-sync stream over crawled blocks. Only empty fields change.

export class ReferenceScriptBackfillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReferenceScriptBackfillError';
  }
}

export interface ReferenceScriptBackfillProgress {
  /** Slot of the last block handled. */
  atSlot: number;
  blocks: number;
  transactions: number;
  /** Outputs of the stream that carry a reference script. */
  scripts: number;
  /** Output rows that got a reference-script field. */
  outputs: number;
  /** Input rows that name such an output and got a field. */
  inputs: number;
  /** UTxO set rows that got a field. */
  ledgerUtxos: number;
}

export interface ReferenceScriptBackfillOptions {
  client: CardanoClient;
  fromSlot: number;
  toSlot: number;
  batchBlocks?: number;
  onProgress?: (p: ReferenceScriptBackfillProgress) => void;
  /** Ends the run at the next step; a batch it cuts short does not count as handled. */
  shouldStop?: () => boolean;
}

export interface ReferenceScriptBackfillResult extends ReferenceScriptBackfillProgress {
  fromSlot: number;
  toSlot: number;
  /** The chain point the stream started after. */
  intersection: ChainPoint | 'origin';
}

/** The transactions that create an output with a reference script, with those outputs only. */
export function scriptSources(txs: Transaction[]): OutputSource[] {
  return txs.flatMap((t) => {
    const outputs = (t.outputs ?? []).filter((o) => o.referenceScriptHash);
    return outputs.length ? [{ hash: t.hash, txSeq: transactionSeq(t), outputs }] : [];
  });
}

export async function backfillReferenceScripts(opts: ReferenceScriptBackfillOptions): Promise<ReferenceScriptBackfillResult> {
  const { fromSlot, toSlot } = opts;
  const progress: ReferenceScriptBackfillProgress = { atSlot: 0, blocks: 0, transactions: 0, scripts: 0, outputs: 0, inputs: 0, ledgerUtxos: 0 };
  let started = false;
  /** What the last batch is to get; written once its transaction ended. */
  let fills: OutputFill[] = [];

  const intersection = await streamCrawledBlocks(
    { ...opts, errorType: ReferenceScriptBackfillError },
    (_block, txs) => scriptSources(txs),
    async (tx, blocks) => {
      const sources = blocks.flatMap((b) => b.payload);
      progress.blocks += blocks.length;
      for (const b of blocks) progress.transactions += b.transactions;
      progress.scripts += sources.reduce((n, s) => n + s.outputs.length, 0);
      // also the copies of a complete output: an input may have been stored without its script
      fills = await planOutputFills(tx, sources, { fields: SCRIPT_FIELDS, allCopies: true });
    },
    async (atSlot) => {
      const batch = fills;
      fills = [];
      const filled = await applyOutputFills(batch, {
        shouldStop: opts.shouldStop,
        // a copy over many inputs shows in the counts while the slot stays
        onStep: (c) => opts.onProgress?.({
          ...progress, atSlot: started ? progress.atSlot : fromSlot,
          outputs: progress.outputs + c.outputs, inputs: progress.inputs + c.inputs, ledgerUtxos: progress.ledgerUtxos + c.ledgerUtxos,
        }),
      });
      progress.outputs += filled.outputs;
      progress.inputs += filled.inputs;
      progress.ledgerUtxos += filled.ledgerUtxos;
      if (filled.stopped) return;
      started = true;
      progress.atSlot = atSlot;
      opts.onProgress?.({ ...progress });
    },
  );
  if (!started) progress.atSlot = intersection === 'origin' ? 0 : intersection.slot;
  logger.info(
    `Reference-script backfill ${fromSlot}..${toSlot}: ${progress.blocks} blocks, ${progress.scripts} outputs with a script, ` +
    `${progress.outputs} outputs, ${progress.inputs} inputs and ${progress.ledgerUtxos} UTxO set rows filled`
  );
  return { ...progress, fromSlot, toSlot, intersection };
}
