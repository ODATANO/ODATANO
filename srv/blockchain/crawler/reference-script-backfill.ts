import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { ChainPoint } from '../backends/cardano-backend';
import type { Transaction } from '../../utils/types';
import { transactionSeq, TX_SEQ_SLOT_FACTOR } from '../../utils/mappers';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { readTxKeys, seqKey } from '../transaction-rows';
import { streamCrawledBlocks } from './certificate-backfill';
import { applyOutputFills, planOutputFills, SCRIPT_FIELDS, type CopyRule, type OutputFill, type OutputSource } from './output-fields';
import { writeInputFills, type InputFill } from './transaction-backfill';
import { lookupsByKey, yieldToEventLoop } from './window-plan';
import { TransactionInputs, TransactionOutputs, type TransactionInput, type TransactionOutput } from '#cds-models/odatano/cardano';

const { SELECT } = cds.ql;
const logger = cds.log('ReferenceScriptBackfill');

// Fill the reference-script fields of stored outputs and their UTxO set rows from a second
// chain-sync stream over crawled blocks, and the size and type of stored inputs that carry the
// hash from the output they name. Only empty fields change.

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
  /** Input rows that got a reference-script field. */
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

// An input copied from an output with a script hash has the hash and is found by its own row.
// Only an output stored without the hash needs its inputs read through the outpoint.
const scriptCopies: CopyRule = (own, carried) => ({
  inputs: own.some(([field]) => field === 'referenceScriptHash') ? own : [],
  ledger: carried,
});

const INPUT_SCRIPT = ['utxoData_referenceScriptHash', 'utxoData_referenceScriptSize', 'utxoData_referenceScriptType'] as const;
const OUTPUT_SCRIPT = ['utxo_referenceScriptHash', 'utxo_referenceScriptSize', 'utxo_referenceScriptType'] as const;
type OpenInput = Pick<TransactionInput, 'txSeq' | 'inputIndex' | 'spentTxHash' | 'spentOutputIndex' | typeof INPUT_SCRIPT[number]>;
type StoredScript = Pick<TransactionOutput, 'txSeq' | 'outputIndex' | typeof OUTPUT_SCRIPT[number]>;

/** An input that carries a script hash and lacks the size or the type. */
const OPEN_INPUT = {
  utxoData_referenceScriptHash: { '!=': null },
  and: { utxoData_referenceScriptSize: null, or: { utxoData_referenceScriptType: null } },
};
/** Input rows written per transaction. */
const INPUT_ROWS = 5000;

// Size and type that stored inputs of the txSeq range [lo, hi) lack, from the stored output each
// names. The inputs are read by key range, so in the order the crawl wrote them.
async function planInputScripts(tx: CapTransaction, [lo, hi]: [lo: number, hi: number]): Promise<InputFill[]> {
  const rows = (await tx.run(
    SELECT.from(TransactionInputs).columns('txSeq', 'inputIndex', 'spentTxHash', 'spentOutputIndex', ...INPUT_SCRIPT)
      .where({ txSeq: { between: lo, and: hi - 1 }, ...OPEN_INPUT })
  )) as OpenInput[] ?? [];
  const seqOf = new Map<string, string>();
  const hashes = [...new Set(rows.flatMap((r) => (r.spentTxHash ? [r.spentTxHash] : [])))];
  for (const k of await readTxKeys(tx, hashes)) if (k.txSeq != null) seqOf.set(k.hash, seqKey(k.txSeq));
  const scripts = new Map<string, StoredScript>();
  for (const seqs of chunk([...seqOf.values()].map(Number), IN_CHUNK)) {
    // by key alone: a column filter could lead the planner away from the key
    const outputs = (await tx.run(SELECT.from(TransactionOutputs).columns('txSeq', 'outputIndex', ...OUTPUT_SCRIPT).where({ txSeq: { in: seqs } }))) as StoredScript[] ?? [];
    for (const o of outputs) scripts.set(`${seqKey(o.txSeq ?? 0)}#${Number(o.outputIndex)}`, o);
  }
  return rows.flatMap((r): InputFill[] => {
    const script = scripts.get(`${seqOf.get(r.spentTxHash ?? '')}#${Number(r.spentOutputIndex)}`);
    if (!script || script.utxo_referenceScriptHash !== r.utxoData_referenceScriptHash) return [];
    const set: Record<string, unknown> = {};
    if (r.utxoData_referenceScriptSize == null && script.utxo_referenceScriptSize != null) set.utxoData_referenceScriptSize = script.utxo_referenceScriptSize;
    if (r.utxoData_referenceScriptType == null && script.utxo_referenceScriptType) set.utxoData_referenceScriptType = script.utxo_referenceScriptType;
    return Object.keys(set).length ? [{ txSeq: Number(r.txSeq), inputIndex: Number(r.inputIndex), set }] : [];
  });
}

// Plans and writes the input fills of one txSeq range, INPUT_ROWS per transaction.
// `stopped` says that `shouldStop` ended the work before the last row.
async function fillInputScripts(window: [lo: number, hi: number], shouldStop?: () => boolean): Promise<{ inputs: number; stopped: boolean }> {
  const filled = { inputs: 0, stopped: true };
  await yieldToEventLoop();
  if (shouldStop?.()) return filled;
  const fills = await cds.tx(async (tx: CapTransaction) => {
    await lookupsByKey(tx);
    return planInputScripts(tx, window);
  });
  for (const part of chunk(fills, INPUT_ROWS)) {
    await yieldToEventLoop();
    if (shouldStop?.()) return filled;
    await cds.tx(async (tx: CapTransaction) => {
      await lookupsByKey(tx);
      await writeInputFills(tx, part);
    });
    filled.inputs += part.length;
  }
  return { ...filled, stopped: false };
}

export async function backfillReferenceScripts(opts: ReferenceScriptBackfillOptions): Promise<ReferenceScriptBackfillResult> {
  const { fromSlot, toSlot } = opts;
  const progress: ReferenceScriptBackfillProgress = { atSlot: 0, blocks: 0, transactions: 0, scripts: 0, outputs: 0, inputs: 0, ledgerUtxos: 0 };
  let started = false;
  /** What the last batch is to get; written once its transaction ended. */
  let fills: OutputFill[] = [];
  /** First slot whose stored inputs are still to be looked at. */
  let nextSlot = fromSlot;

  const intersection = await streamCrawledBlocks(
    { ...opts, errorType: ReferenceScriptBackfillError },
    (_block, txs) => scriptSources(txs),
    async (tx, blocks) => {
      const sources = blocks.flatMap((b) => b.payload);
      progress.blocks += blocks.length;
      for (const b of blocks) progress.transactions += b.transactions;
      progress.scripts += sources.reduce((n, s) => n + s.outputs.length, 0);
      fills = await planOutputFills(tx, sources, { fields: SCRIPT_FIELDS, copies: scriptCopies });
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
      // after the outputs of the batch: an input of the same batch then reads a complete output
      const copied = await fillInputScripts([nextSlot * TX_SEQ_SLOT_FACTOR, (atSlot + 1) * TX_SEQ_SLOT_FACTOR], opts.shouldStop);
      progress.inputs += copied.inputs;
      if (copied.stopped) return;
      nextSlot = atSlot + 1;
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
