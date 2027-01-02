/**
 * Output fields and their copies against the real model on an in-memory SQLite: the inputs that
 * name an output and its UTxO set row get the fields first, the output row last.
 */
import cds from '@sap/cds';
import path from 'path';
import {
  applyOutputFills, inputCopyStatement, planOutputFills, SCRIPT_FIELDS, type OutputSource,
} from '../../srv/blockchain/crawler/output-fields';
import type { TxOutputLine } from '../../srv/utils/types';

const { SELECT, INSERT, DELETE } = cds.ql;
const OUTPUTS = 'odatano.cardano.TransactionOutputs';
const INPUTS = 'odatano.cardano.TransactionInputs';
const LEDGER = 'odatano.cardano.LedgerUTxOs';

const HASH = 'a'.repeat(64);
const SEQ = 7 * 65536;
const DATUM_HASH = 'd'.repeat(64);
const SCRIPT = { referenceScriptHash: 'e'.repeat(56), referenceScriptSize: 420, referenceScriptType: 'plutusV3' } as const;
const STORED_SCRIPT = { utxo_referenceScriptHash: SCRIPT.referenceScriptHash, utxo_referenceScriptSize: 420, utxo_referenceScriptType: 'plutusV3' };
const COPIED_SCRIPT = { utxoData_referenceScriptHash: SCRIPT.referenceScriptHash, utxoData_referenceScriptSize: 420, utxoData_referenceScriptType: 'plutusV3' };

type Row = Record<string, unknown>;
const output = (outputIndex: number, over: Partial<TxOutputLine> = {}): TxOutputLine =>
  ({ address: 'addr', amount: [], txHash: HASH, outputIndex, dataHash: null, inlineDatum: null, isCollateral: false, ...over });
const source = (...outputs: TxOutputLine[]): OutputSource[] => [{ hash: HASH, txSeq: SEQ, outputs }];
/** An input row of a later transaction that names output `spentOutputIndex` of HASH. */
const input = (n: number, spentOutputIndex = 0, over: Row = {}): Row =>
  ({ txSeq: SEQ + n * 65536, inputIndex: 0, spentTxHash: HASH, spentOutputIndex, ...over });

const plan = (sources: OutputSource[], options?: Parameters<typeof planOutputFills>[2]) =>
  cds.tx((tx) => planOutputFills(tx, sources, options));
const fill = async (sources: OutputSource[], options?: Parameters<typeof planOutputFills>[2]) => applyOutputFills(await plan(sources, options));
const read = (entity: string, columns: string[]) => cds.run(SELECT.from(entity).columns(...columns)) as Promise<Row[]>;
const inputScripts = async (): Promise<Row[]> =>
  (await read(INPUTS, ['txSeq', 'utxoData_referenceScriptHash', 'utxoData_referenceScriptSize', 'utxoData_referenceScriptType']))
    .map((r) => ({ ...r, txSeq: Number(r.txSeq) })).sort((a, b) => Number(a.txSeq) - Number(b.txSeq));

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(db);
});

beforeEach(async () => {
  for (const entity of [OUTPUTS, INPUTS, LEDGER]) await cds.run(DELETE.from(entity));
});

describe('planOutputFills', () => {
  it('names the fields a stored output lacks and the fresh one carries', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([
      { txSeq: SEQ, outputIndex: 0, utxo_dataHash: DATUM_HASH },
      { txSeq: SEQ, outputIndex: 1, utxo_dataHash: DATUM_HASH, utxo_inlineDatum: 'd87980' },
      { txSeq: SEQ, outputIndex: 2 },
      { txSeq: SEQ, outputIndex: 5 },
    ]));

    const fills = await plan(source(
      output(0, { dataHash: DATUM_HASH, inlineDatum: 'd87980', ...SCRIPT }),
      output(1, { dataHash: DATUM_HASH, inlineDatum: 'ffff' }),
      output(2, { dataHash: DATUM_HASH }),
    ));

    const fields = fills.map((f) => [f.outputIndex, f.own.map(([name]) => name)]);
    expect(fields).toEqual([
      [0, ['inlineDatum', 'referenceScriptHash', 'referenceScriptSize', 'referenceScriptType']],
      [2, ['dataHash']],
    ]);
    expect(fills[0]).toMatchObject({ hash: HASH, txSeq: SEQ, inputs: fills[0].own, ledger: fills[0].own });
  });

  it('looks at the named fields only', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }]));

    const fills = await plan(source(output(0, { dataHash: DATUM_HASH, inlineDatum: 'd87980', ...SCRIPT })), { fields: SCRIPT_FIELDS });

    expect(fills).toHaveLength(1);
    expect(fills[0].own).toEqual([['referenceScriptHash', SCRIPT.referenceScriptHash], ['referenceScriptSize', 420], ['referenceScriptType', 'plutusV3']]);
  });

  it('asks the rule what the copies get, also for an output that lacks nothing', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }]));
    const sources = source(output(0, SCRIPT));

    expect(await plan(sources)).toEqual([]);
    const fills = await plan(sources, { copies: (own, carried) => ({ inputs: own, ledger: carried }) });
    expect(fills).toHaveLength(1);
    expect(fills[0]).toMatchObject({ own: [], inputs: [] });
    expect(fills[0].ledger.map(([name]) => name)).toEqual(['referenceScriptHash', 'referenceScriptSize', 'referenceScriptType']);
  });
});

describe('applyOutputFills', () => {
  it('fills the output, the inputs that name it and its UTxO set row', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, utxo_dataHash: DATUM_HASH }]));
    await cds.run(INSERT.into(INPUTS).entries([
      input(1),
      input(2, 0, { isReference: true, utxoData_referenceScriptHash: SCRIPT.referenceScriptHash }),
      input(3, 1),
    ]));
    await cds.run(INSERT.into(LEDGER).entries([{ txHash: HASH, outputIndex: 0 }, { txHash: HASH, outputIndex: 1 }]));
    const sources = source(output(0, { dataHash: DATUM_HASH, inlineDatum: 'd87980', ...SCRIPT }));

    expect(await fill(sources)).toEqual({ outputs: 1, inputs: 2, ledgerUtxos: 1, stopped: false });

    expect(await read(OUTPUTS, ['utxo_inlineDatum', 'utxo_referenceScriptHash', 'utxo_referenceScriptSize', 'utxo_referenceScriptType']))
      .toEqual([{ utxo_inlineDatum: 'd87980', ...STORED_SCRIPT }]);
    expect(await inputScripts()).toEqual([
      { txSeq: SEQ + 65536, ...COPIED_SCRIPT },
      { txSeq: SEQ + 2 * 65536, ...COPIED_SCRIPT },
      { txSeq: SEQ + 3 * 65536, utxoData_referenceScriptHash: null, utxoData_referenceScriptSize: null, utxoData_referenceScriptType: null },
    ]);
    expect((await read(INPUTS, ['utxoData_inlineDatum'])).map((r) => r.utxoData_inlineDatum).sort()).toEqual(['d87980', 'd87980', null].sort());
    expect(await read(LEDGER, ['outputIndex', 'utxo_inlineDatum', 'utxo_referenceScriptSize'])).toEqual([
      { outputIndex: 0, utxo_inlineDatum: 'd87980', utxo_referenceScriptSize: 420 },
      { outputIndex: 1, utxo_inlineDatum: null, utxo_referenceScriptSize: null },
    ]);

    // nothing is missing any more
    expect(await fill(sources)).toEqual({ outputs: 0, inputs: 0, ledgerUtxos: 0, stopped: false });
  });

  it('never replaces a stored value', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }]));
    await cds.run(INSERT.into(INPUTS).entries([input(1, 0, { utxoData_inlineDatum: 'ffff' })]));
    await cds.run(INSERT.into(LEDGER).entries([{ txHash: HASH, outputIndex: 0, utxo_referenceScriptSize: 7 }]));

    expect(await fill(source(output(0, { inlineDatum: 'd87980', ...SCRIPT })))).toMatchObject({ outputs: 1, inputs: 1, ledgerUtxos: 1 });

    expect(await read(INPUTS, ['utxoData_inlineDatum', 'utxoData_referenceScriptSize'])).toEqual([{ utxoData_inlineDatum: 'ffff', utxoData_referenceScriptSize: 420 }]);
    expect(await read(LEDGER, ['utxo_inlineDatum', 'utxo_referenceScriptSize'])).toEqual([{ utxo_inlineDatum: 'd87980', utxo_referenceScriptSize: 7 }]);
  });

  it('writes the UTxO set row alone when the fill names no field for the inputs', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }]));
    await cds.run(INSERT.into(INPUTS).entries([input(1), input(2, 0, COPIED_SCRIPT)]));
    await cds.run(INSERT.into(LEDGER).entries([{ txHash: HASH, outputIndex: 0 }]));

    const filled = await fill(source(output(0, SCRIPT)), { fields: SCRIPT_FIELDS, copies: (_own, carried) => ({ inputs: [], ledger: carried }) });

    expect(filled).toEqual({ outputs: 0, inputs: 0, ledgerUtxos: 1, stopped: false });
    expect(await inputScripts()).toEqual([
      { txSeq: SEQ + 65536, utxoData_referenceScriptHash: null, utxoData_referenceScriptSize: null, utxoData_referenceScriptType: null },
      { txSeq: SEQ + 2 * 65536, ...COPIED_SCRIPT },
    ]);
    expect(await read(LEDGER, ['utxo_referenceScriptHash', 'utxo_referenceScriptSize'])).toEqual([{ utxo_referenceScriptHash: SCRIPT.referenceScriptHash, utxo_referenceScriptSize: 420 }]);
  });

  it('writes the inputs of one output in steps, and the output only after the last step', async () => {
    const inputs = 5003;
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }]));
    await cds.run(INSERT.into(INPUTS).entries(Array.from({ length: inputs }, (_, i) => input(i + 1))));
    const sources = source(output(0, SCRIPT));
    const filledInputs = async (): Promise<number> => (await inputScripts()).filter((r) => r.utxoData_referenceScriptSize === 420).length;

    // asked before the output and before each step: stop in front of the second step
    let asked = 0;
    const steps: number[] = [];
    const stopped = await applyOutputFills(await plan(sources), { shouldStop: () => ++asked > 2, onStep: (c) => steps.push(c.inputs) });

    expect(stopped).toEqual({ outputs: 0, inputs: 5000, ledgerUtxos: 0, stopped: true });
    expect(steps).toEqual([5000]);
    expect(await filledInputs()).toBe(5000);
    expect(await read(OUTPUTS, ['utxo_referenceScriptHash'])).toEqual([{ utxo_referenceScriptHash: null }]);

    // the output is still incomplete, so the next run finds it and the inputs that are left
    expect(await fill(sources)).toEqual({ outputs: 1, inputs: 3, ledgerUtxos: 0, stopped: false });
    expect(await filledInputs()).toBe(inputs);
    expect(await read(OUTPUTS, ['utxo_referenceScriptHash'])).toEqual([{ utxo_referenceScriptHash: SCRIPT.referenceScriptHash }]);
  });
});

describe('inputCopyStatement', () => {
  it('keeps stored values and takes the key list as its first parameter', () => {
    expect(inputCopyStatement('postgres', ['referenceScriptHash', 'referenceScriptSize'])).toBe(
      'UPDATE odatano_cardano_TransactionInputs AS t SET utxoData_referenceScriptHash = COALESCE(t.utxoData_referenceScriptHash, $2), ' +
      'utxoData_referenceScriptSize = COALESCE(t.utxoData_referenceScriptSize, $3) ' +
      'FROM json_to_recordset($1::json) AS v(txseq bigint, inputindex integer) WHERE t.txSeq = v.txseq AND t.inputIndex = v.inputindex'
    );
    const sqlite = inputCopyStatement('sqlite', ['inlineDatum']);
    expect(sqlite).toContain('utxoData_inlineDatum = COALESCE(t.utxoData_inlineDatum, ?2)');
    expect(sqlite).toContain('FROM json_each(?1)');
  });
});
