import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { TxOutputLine } from '../../utils/types';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { bulkSqlKind, jsonFillUpdate, type BulkSqlKind } from '../../utils/db-kind';
import { lookupsByKey, yieldToEventLoop } from './window-plan';
import { TransactionInputs, TransactionOutputs, LedgerUTxOs, type TransactionOutput } from '#cds-models/odatano/cardano';

const { SELECT, UPDATE } = cds.ql;
const logger = cds.log('OutputFields');

// Datum and reference-script fields of stored outputs that an earlier read left empty. The same
// values go to the inputs that name the output and to its row in the crawler-fed UTxO set.

export const OUTPUT_FIELDS = ['dataHash', 'inlineDatum', 'referenceScriptHash', 'referenceScriptSize', 'referenceScriptType'] as const;
export type OutputField = typeof OUTPUT_FIELDS[number];
export const SCRIPT_FIELDS = ['referenceScriptHash', 'referenceScriptSize', 'referenceScriptType'] as const satisfies readonly OutputField[];

export type FieldValue = [field: OutputField, value: string | number];

const OUTPUT_COLUMNS = ['txSeq', 'outputIndex', ...OUTPUT_FIELDS.map((f) => `utxo_${f}`)];

type StoredOutput = Pick<TransactionOutput,
  'txSeq' | 'outputIndex' | 'utxo_dataHash' | 'utxo_inlineDatum' | 'utxo_referenceScriptHash' | 'utxo_referenceScriptSize' | 'utxo_referenceScriptType'>;

/** A transaction as the source of its outputs' fields. */
export interface OutputSource {
  hash: string;
  txSeq: number;
  outputs: TxOutputLine[];
}

/** Rows that received at least one field, per table. */
export interface OutputFillCounts {
  outputs: number;
  inputs: number;
  ledgerUtxos: number;
}

export interface OutputFillResult extends OutputFillCounts {
  /** True when `shouldStop` ended the work before the last fill. */
  stopped: boolean;
}

/** What one stored output and the rows that copy it are to get. */
export interface OutputFill {
  hash: string;
  txSeq: number;
  outputIndex: number;
  /** Fields the stored output lacks. */
  own: FieldValue[];
  /** Fields for the inputs that name the output; none leaves them unread. */
  inputs: FieldValue[];
  /** Fields for its UTxO set row. */
  ledger: FieldValue[];
}

/** What the copies of an output get, from the fields its stored row lacks and all the fresh one carries. */
export type CopyRule = (own: FieldValue[], carried: FieldValue[]) => Pick<OutputFill, 'inputs' | 'ledger'>;

export interface OutputFillPlan {
  /** Fields to look at; default all. */
  fields?: readonly OutputField[];
  /** Default: the inputs and the UTxO set row get what the stored output lacks. */
  copies?: CopyRule;
}

// Reads the stored outputs of these transactions and says which fields they and their copies
// are to get from the fresh ones. Writes nothing.
export async function planOutputFills(tx: CapTransaction, sources: OutputSource[], plan: OutputFillPlan = {}): Promise<OutputFill[]> {
  const fields = plan.fields ?? OUTPUT_FIELDS;
  const fills: OutputFill[] = [];
  const bySeq = new Map(sources.map((s) => [s.txSeq, s]));
  for (const seqs of chunk([...bySeq.keys()], IN_CHUNK)) {
    const rows = (await tx.run(SELECT.from(TransactionOutputs).columns(...OUTPUT_COLUMNS).where({ txSeq: { in: seqs } }))) as StoredOutput[] ?? [];
    for (const row of rows) {
      const source = bySeq.get(Number(row.txSeq));
      const outputIndex = Number(row.outputIndex);
      const fresh = source?.outputs.find((o) => o.outputIndex === outputIndex);
      if (!source || !fresh) continue;
      const carried = fields.flatMap((f): FieldValue[] => {
        const value = fresh[f];
        return value != null && value !== '' ? [[f, value]] : [];
      });
      const own = carried.filter(([f]) => row[`utxo_${f}`] == null);
      const { inputs, ledger } = plan.copies?.(own, carried) ?? { inputs: own, ledger: own };
      if (own.length || inputs.length || ledger.length) fills.push({ hash: source.hash, txSeq: source.txSeq, outputIndex, own, inputs, ledger });
    }
  }
  return fills;
}

const INPUTS_TABLE = 'odatano_cardano_TransactionInputs';
/** Input rows per statement and transaction. */
const COPY_CHUNK = 5000;
/** Inputs of one output from which the copy is logged. */
const LOGGED_COPY = 100_000;

export interface OutputFillControl {
  /** Ends the work at the next step. */
  shouldStop?: () => boolean;
  /** Called with the counts so far after each step of a copy. */
  onStep?: (counts: OutputFillCounts) => void;
}

// One UPDATE over a JSON list of input keys; COALESCE keeps a stored value.
// Parameters: the key list, then one value per field.
export function inputCopyStatement(kind: BulkSqlKind, fields: OutputField[]): string {
  const marker = kind === 'postgres' ? '$' : '?';
  const set = fields.map((f, i) => `utxoData_${f} = COALESCE(t.utxoData_${f}, ${marker}${i + 2})`).join(', ');
  return jsonFillUpdate(kind, { table: INPUTS_TABLE, keys: [['txSeq', 'bigint'], ['inputIndex', 'integer']], values: [], set });
}

/** The SET list that fills empty columns only, and the condition that one of them is empty. */
function emptyColumnFill(prefix: 'utxo' | 'utxoData', values: FieldValue[]): { set: Record<string, unknown>; anyEmpty: Record<string, unknown> } {
  const column = (f: OutputField): string => `${prefix}_${f}`;
  const set = Object.fromEntries(values.map(([f, v]) => [column(f), { func: 'coalesce', args: [{ ref: [column(f)] }, { val: v }] }]));
  const anyEmpty = values.reduceRight<Record<string, unknown>>((rest, [f]) => ({ [column(f)]: null, ...(Object.keys(rest).length ? { or: rest } : {}) }), {});
  return { set, anyEmpty };
}

// Gives the UTxO set row of an output and every input that names it the values it lacks.
// One output can be named by millions of inputs: their keys are read as a stream and written
// COPY_CHUNK rows per transaction. False when `shouldStop` ended the copy.
async function copyOutputFields(fill: OutputFill, counts: OutputFillCounts, control: OutputFillControl): Promise<boolean> {
  if (!fill.inputs.length && !fill.ledger.length) return true;
  const spent = emptyColumnFill('utxoData', fill.inputs);
  const unspent = emptyColumnFill('utxo', fill.ledger);
  const naming = { spentTxHash: fill.hash, spentOutputIndex: fill.outputIndex, and: spent.anyEmpty };
  const bulk = bulkSqlKind();
  const seqs: number[] = [];
  const indexes: number[] = [];

  await cds.tx(async (tx: CapTransaction) => {
    await lookupsByKey(tx);
    if (fill.inputs.length && bulk) {
      // runs in this transaction: a query without a service joins the one of its context
      for await (const row of SELECT.from(TransactionInputs).columns('txSeq', 'inputIndex').where(naming)) {
        seqs.push(Number(row.txSeq));
        indexes.push(Number(row.inputIndex));
      }
    } else if (fill.inputs.length) {
      counts.inputs += Number(await tx.run(UPDATE.entity(TransactionInputs).set(spent.set).where(naming))) || 0;
    }
    if (!fill.ledger.length) return;
    const row = { txHash: fill.hash, outputIndex: fill.outputIndex, and: unspent.anyEmpty };
    counts.ledgerUtxos += Number(await tx.run(UPDATE.entity(LedgerUTxOs).set(unspent.set).where(row))) || 0;
  });
  if (!bulk || !seqs.length) return true;
  if (seqs.length >= LOGGED_COPY) logger.info(`Output ${fill.hash}#${fill.outputIndex}: ${seqs.length} inputs get ${fill.inputs.map(([f]) => f).join(', ')}`);

  const sql = inputCopyStatement(bulk, fill.inputs.map(([f]) => f));
  const values = fill.inputs.map(([, v]) => v);
  for (let at = 0; at < seqs.length; at += COPY_CHUNK) {
    await yieldToEventLoop();
    if (control.shouldStop?.()) return false;
    const keys = seqs.slice(at, at + COPY_CHUNK).map((txseq, i) => ({ txseq, inputindex: indexes[at + i] }));
    await cds.tx(async (tx: CapTransaction) => {
      await lookupsByKey(tx);
      await tx.run(sql, [JSON.stringify(keys), ...values]);
    });
    counts.inputs += keys.length;
    control.onStep?.(counts);
  }
  return true;
}

// Writes each fill in transactions of its own: the copies first, the output row last. A run
// that ends in between finds the output still incomplete and copies again.
export async function applyOutputFills(fills: OutputFill[], control: OutputFillControl = {}): Promise<OutputFillResult> {
  const counts: OutputFillResult = { outputs: 0, inputs: 0, ledgerUtxos: 0, stopped: false };
  for (const fill of fills) {
    await yieldToEventLoop();
    if (control.shouldStop?.() || !(await copyOutputFields(fill, counts, control))) {
      counts.stopped = true;
      break;
    }
    if (!fill.own.length) continue;
    const set: Record<string, unknown> = Object.fromEntries(fill.own.map(([f, v]) => [`utxo_${f}`, v]));
    await cds.tx((tx: CapTransaction) => tx.run(UPDATE.entity(TransactionOutputs).set(set).where({ txSeq: fill.txSeq, outputIndex: fill.outputIndex })));
    counts.outputs++;
  }
  return counts;
}
