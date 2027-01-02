/**
 * Reference-script backfill against the real model on an in-memory SQLite. A fake chain-sync
 * backend replays scripted blocks; stored outputs, inputs and UTxO set rows are read back.
 */
import cds from '@sap/cds';
import path from 'path';
import { backfillReferenceScripts, scriptSources } from '../../srv/blockchain/crawler/reference-script-backfill';
import type { CardanoClient } from '../../srv/blockchain/cardano-client';
import type { ChainSyncCallbacks, ChainSyncHandle } from '../../srv/blockchain/backends/cardano-backend';
import type { BlockData, Transaction, TxOutputLine } from '../../srv/utils/types';

const { SELECT, INSERT, DELETE } = cds.ql;
const BLOCKS = 'odatano.cardano.Blocks';
const OUTPUTS = 'odatano.cardano.TransactionOutputs';
const INPUTS = 'odatano.cardano.TransactionInputs';
const LEDGER = 'odatano.cardano.LedgerUTxOs';
const TXS = 'odatano.cardano.Transactions';
const SYNC = 'odatano.cardano.CardanoSyncState';

const T = 'c'.repeat(64);
const SLOT = 110;
const SEQ = SLOT * 65536;
const LATER = 500 * 65536;
const SCRIPT = { referenceScriptHash: 'e'.repeat(56), referenceScriptSize: 420, referenceScriptType: 'plutusV3' } as const;
const STORED_SCRIPT = { utxo_referenceScriptHash: SCRIPT.referenceScriptHash, utxo_referenceScriptSize: 420, utxo_referenceScriptType: 'plutusV3' };
const COPIED_SCRIPT = { utxoData_referenceScriptHash: SCRIPT.referenceScriptHash, utxoData_referenceScriptSize: 420, utxoData_referenceScriptType: 'plutusV3' };
const NO_SCRIPT = { utxoData_referenceScriptHash: null, utxoData_referenceScriptSize: null, utxoData_referenceScriptType: null };
const HASH_ONLY = { utxoData_referenceScriptHash: SCRIPT.referenceScriptHash };

type Row = Record<string, unknown>;
const block = (slot: number, hash: string): BlockData =>
  ({ time: slot, height: slot, hash, slot, slotLeader: '', epoch: 0, epochSlot: slot, size: 0, txCount: 1 });
const output = (outputIndex: number, over: Partial<TxOutputLine> = {}): TxOutputLine =>
  ({ address: 'addr', amount: [], txHash: T, outputIndex, dataHash: null, inlineDatum: null, isCollateral: false, ...over });
const chainTx = (outputs: TxOutputLine[], over: Partial<Transaction> = {}): Transaction => ({
  hash: T, blockHash: 'b1', blockHeight: SLOT, slot: SLOT, index: 0, fee: '0', deposit: '0', size: null, blockTime: 0,
  inputs: [], outputs, redeemers: [], ...over,
});

function fakeClient(script: Array<[BlockData, Transaction[]]>): CardanoClient {
  const backend = {
    openChainSync: async (_from: unknown, cb: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      void (async () => {
        await cb.rollBackward({ slot: 0, hash: 'x' });
        for (const [b, txs] of script) await cb.rollForward(b, txs);
      })();
      return { close: async () => undefined };
    },
  };
  return { getChainSyncBackend: () => backend } as unknown as CardanoClient;
}

const run = (txs: Transaction[], over: Partial<Parameters<typeof backfillReferenceScripts>[0]> = {}) =>
  backfillReferenceScripts({ client: fakeClient([[block(SLOT, 'b1'), txs]]), fromSlot: SLOT, toSlot: SLOT, ...over });
/** Blocks at slot 110 and 500; the first one creates output 0 of T with the script. */
const runRange = (over: Partial<Parameters<typeof backfillReferenceScripts>[0]> = {}) =>
  backfillReferenceScripts({
    client: fakeClient([[block(SLOT, 'b1'), [chainTx([output(0, SCRIPT)])]], [block(500, 'b2'), []]]), fromSlot: SLOT, toSlot: 500, ...over,
  });
/** A stored input at `txSeq` that names output `spentOutputIndex` of T. */
const input = (txSeq: number, spentOutputIndex = 0, over: Row = {}): Row => ({ txSeq, inputIndex: 0, spentTxHash: T, spentOutputIndex, ...over });
const inputScripts = async (): Promise<Row[]> =>
  ((await cds.run(SELECT.from(INPUTS).columns('txSeq', ...Object.keys(NO_SCRIPT)))) as Row[])
    .map((r) => ({ ...r, txSeq: Number(r.txSeq) })).sort((a, b) => Number(a.txSeq) - Number(b.txSeq));
const outputScripts = async (): Promise<Row[]> =>
  ((await cds.run(SELECT.from(OUTPUTS).columns('outputIndex', ...Object.keys(STORED_SCRIPT)))) as Row[])
    .sort((a, b) => Number(a.outputIndex) - Number(b.outputIndex));

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(db);
  await cds.run(INSERT.into(SYNC).entries([{ ID: 'SINGLETON', network: 'preview', startSlot: 100, startBlockHash: 'start', lastSlot: 900 }]));
  await cds.run(INSERT.into(BLOCKS).entries([
    { hash: 'start', slot: 100, height: 100 }, { hash: 'b1', slot: SLOT, height: SLOT }, { hash: 'b2', slot: 500, height: 500 },
  ]));
});

beforeEach(async () => {
  for (const entity of [OUTPUTS, INPUTS, LEDGER, TXS]) await cds.run(DELETE.from(entity));
  await cds.run(INSERT.into(TXS).entries([{ hash: T, txSeq: SEQ }]));
});

describe('backfillReferenceScripts', () => {
  it('fills the script fields of an output, of the inputs that name it and of its UTxO set row', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }, { txSeq: SEQ, outputIndex: 1 }]));
    await cds.run(INSERT.into(INPUTS).entries([
      { txSeq: LATER, inputIndex: 0, spentTxHash: T, spentOutputIndex: 0, isReference: true },
      { txSeq: LATER + 1, inputIndex: 0, spentTxHash: T, spentOutputIndex: 0 },
      { txSeq: LATER + 2, inputIndex: 0, spentTxHash: T, spentOutputIndex: 1 },
    ]));
    await cds.run(INSERT.into(LEDGER).entries([{ txHash: T, outputIndex: 0 }]));
    const txs = [chainTx([output(0, { dataHash: 'd'.repeat(64), inlineDatum: 'd87980', ...SCRIPT }), output(1, { inlineDatum: 'd87980' })])];
    const reported: Array<[number, number]> = [];

    const result = await run(txs, { onProgress: (p) => reported.push([p.atSlot, p.inputs]) });

    expect(result).toMatchObject({
      fromSlot: SLOT, toSlot: SLOT, atSlot: SLOT, blocks: 1, transactions: 1, scripts: 1, outputs: 1, inputs: 2, ledgerUtxos: 1,
      intersection: { slot: 100, hash: 'start' },
    });
    // once after the step that wrote the inputs, once when the batch is done
    expect(reported).toEqual([[SLOT, 2], [SLOT, 2]]);
    expect(await outputScripts()).toEqual([
      { outputIndex: 0, ...STORED_SCRIPT },
      { outputIndex: 1, utxo_referenceScriptHash: null, utxo_referenceScriptSize: null, utxo_referenceScriptType: null },
    ]);
    expect(await inputScripts()).toEqual([
      { txSeq: LATER, ...COPIED_SCRIPT }, { txSeq: LATER + 1, ...COPIED_SCRIPT }, { txSeq: LATER + 2, ...NO_SCRIPT },
    ]);
    // the datum of the stream is not this run's to write
    expect(await cds.run(SELECT.from(OUTPUTS).columns('utxo_inlineDatum'))).toEqual([{ utxo_inlineDatum: null }, { utxo_inlineDatum: null }]);
    expect(await cds.run(SELECT.from(LEDGER).columns('utxo_referenceScriptSize', 'utxo_inlineDatum')))
      .toEqual([{ utxo_referenceScriptSize: 420, utxo_inlineDatum: null }]);

    expect(await run(txs)).toMatchObject({ scripts: 1, outputs: 0, inputs: 0, ledgerUtxos: 0 });
  });

  it('gives the inputs of the range that carry the hash the size and type of their output', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, utxo_referenceScriptHash: SCRIPT.referenceScriptHash }]));
    await cds.run(INSERT.into(INPUTS).entries([
      input(LATER, 0, { isReference: true, ...HASH_ONLY }),
      input(LATER + 1, 0, { ...HASH_ONLY, utxoData_referenceScriptType: 'plutusV3' }),
      input(LATER + 2, 0, COPIED_SCRIPT),
      // past the range
      input(600 * 65536, 0, HASH_ONLY),
    ]));

    // the output gets size and type first, in the same batch
    expect(await runRange()).toMatchObject({ atSlot: 500, blocks: 2, scripts: 1, outputs: 1, inputs: 2, ledgerUtxos: 0 });

    expect(await inputScripts()).toEqual([
      { txSeq: LATER, ...COPIED_SCRIPT }, { txSeq: LATER + 1, ...COPIED_SCRIPT }, { txSeq: LATER + 2, ...COPIED_SCRIPT },
      { txSeq: 600 * 65536, ...NO_SCRIPT, ...HASH_ONLY },
    ]);
    expect(await runRange()).toMatchObject({ outputs: 0, inputs: 0 });
  });

  it('leaves an input whose stored output cannot give the fields', async () => {
    const other = { utxoData_referenceScriptHash: 'f'.repeat(56) };
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }, { txSeq: SEQ, outputIndex: 1 }]));
    await cds.run(INSERT.into(INPUTS).entries([
      // its output is stored without the script
      input(LATER, 1, HASH_ONLY),
      // its transaction is not stored
      input(LATER + 1, 0, { spentTxHash: 'd'.repeat(64), ...HASH_ONLY }),
      // its output holds another script
      input(LATER + 2, 0, other),
      // without the hash only a read of its spent output finds it
      input(LATER + 3),
    ]));

    expect(await runRange()).toMatchObject({ atSlot: 500, outputs: 0, inputs: 0 });

    expect(await inputScripts()).toEqual([
      { txSeq: LATER, ...NO_SCRIPT, ...HASH_ONLY }, { txSeq: LATER + 1, ...NO_SCRIPT, ...HASH_ONLY },
      { txSeq: LATER + 2, ...NO_SCRIPT, ...other }, { txSeq: LATER + 3, ...NO_SCRIPT },
    ]);
  });

  it('looks at the inputs batch by batch, each slot once', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }]));
    await cds.run(INSERT.into(INPUTS).entries([SEQ + 1, 300 * 65536, LATER].map((txSeq) => input(txSeq, 0, HASH_ONLY))));
    const reported: Array<[number, number]> = [];

    await runRange({ batchBlocks: 1, onProgress: (p) => reported.push([p.atSlot, p.inputs]) });

    expect(reported).toEqual([[SLOT, 1], [500, 3]]);
  });

  it('fills the UTxO set row of an output that lacks nothing', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }]));
    await cds.run(INSERT.into(LEDGER).entries([{ txHash: T, outputIndex: 0, utxo_referenceScriptHash: SCRIPT.referenceScriptHash }]));

    expect(await run([chainTx([output(0, SCRIPT)])])).toMatchObject({ outputs: 0, inputs: 0, ledgerUtxos: 1 });

    expect(await cds.run(SELECT.from(LEDGER).columns('utxo_referenceScriptSize', 'utxo_referenceScriptType')))
      .toEqual([{ utxo_referenceScriptSize: 420, utxo_referenceScriptType: 'plutusV3' }]);
  });

  it('leaves a block alone that the index does not hold', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }]));

    const result = await backfillReferenceScripts({
      client: fakeClient([[block(SLOT, 'other'), [chainTx([output(0, SCRIPT)])]]]), fromSlot: SLOT, toSlot: SLOT,
    });

    expect(result).toMatchObject({ blocks: 0, scripts: 0, outputs: 0 });
    expect(await outputScripts()).toEqual([{ outputIndex: 0, utxo_referenceScriptHash: null, utxo_referenceScriptSize: null, utxo_referenceScriptType: null }]);
  });

  it('does not count a batch as handled when a stop cuts its fill short', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0 }]));
    await cds.run(INSERT.into(INPUTS).entries([{ txSeq: LATER, inputIndex: 0, spentTxHash: T, spentOutputIndex: 0 }]));
    // the stream asks once per block, the fill once per output
    let asked = 0;

    const result = await run([chainTx([output(0, SCRIPT)])], { shouldStop: () => ++asked > 1 });

    expect(result).toMatchObject({ atSlot: 100, scripts: 1, outputs: 0, inputs: 0 });
    expect(await inputScripts()).toEqual([{ txSeq: LATER, ...NO_SCRIPT }]);
  });

  it('does not count a batch as handled when a stop cuts its input fill short', async () => {
    await cds.run(INSERT.into(OUTPUTS).entries([{ txSeq: SEQ, outputIndex: 0, ...STORED_SCRIPT }]));
    await cds.run(INSERT.into(INPUTS).entries([input(SEQ + 1, 0, HASH_ONLY)]));
    // asked per block, per output, before the inputs are read and before they are written
    let asked = 0;

    const result = await run([chainTx([output(0, SCRIPT)])], { shouldStop: () => ++asked > 3 });

    expect(result).toMatchObject({ atSlot: 100, inputs: 0 });
    expect(await inputScripts()).toEqual([{ txSeq: SEQ + 1, ...NO_SCRIPT, ...HASH_ONLY }]);
  });
});

describe('scriptSources', () => {
  it('keeps the transactions that create a script output, with those outputs only', () => {
    const other = 'f'.repeat(64);
    const sources = scriptSources([
      chainTx([output(0), output(1, SCRIPT)], { index: 2 }),
      chainTx([output(0, { inlineDatum: 'd87980' })], { hash: other, index: 3 }),
    ]);

    expect(sources).toEqual([{ hash: T, txSeq: SEQ + 2, outputs: [expect.objectContaining({ outputIndex: 1, ...SCRIPT })] }]);
  });
});
