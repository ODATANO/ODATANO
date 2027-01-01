/**
 * Transaction backfill — a second chain-sync stream over already crawled blocks that fills
 * empty input fields (outpoint, datum, address) and the redeemers. CQL is mocked; the fake
 * backend replays scripted blocks, the resolver stands in for CardanoIndexer.resolveInputs.
 */
type Q = { _op: string; entity: string; _where?: any; _set?: any; entries?: unknown };
const { dbRun, fakeDb } = vi.hoisted(() => {
  const dbRun = vi.fn<(q: Q) => Promise<unknown>>();
  return { dbRun, fakeDb: { run: dbRun } };
});
vi.mock('@sap/cds', () => {
  const select = (op: string) => (entity: string) => {
    const q: any = { _op: op, entity, SELECT: {} };
    q.columns = () => q;
    q.where = (where: unknown) => { q._where = where; return q; };
    q.orderBy = () => q;
    return q;
  };
  const cdsMock = {
    log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    tx: (fn: (db: typeof fakeDb) => unknown) => fn(fakeDb),
    ql: {
      SELECT: Object.assign({ one: { from: select('SELECT.one') } }, { from: select('SELECT.many') }),
      UPSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'UPSERT', entity, entries }) }) },
      UPDATE: { entity: (entity: string) => ({ set: (set: unknown) => ({ where: (where: unknown) => ({ _op: 'UPDATE', entity, _set: set, _where: where }) }) }) },
      DELETE: { from: (entity: string) => ({ where: (where: unknown) => ({ _op: 'DELETE', entity, _where: where }) }) },
    },
  };
  return { default: cdsMock, ...cdsMock };
});
vi.mock('#cds-models/odatano/cardano', () => ({
  Block: 'Blocks',
  TransactionCertificates: 'TransactionCertificates',
  TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  TransactionInputs: 'TransactionInputs',
  TransactionInputAssets: 'TransactionInputAssets',
  TransactionInputAssetCopies: 'TransactionInputAssetCopies',
  TransactionRedeemers: 'TransactionRedeemers',
  TransactionDatums: 'TransactionDatums',
  TransactionMetadata: 'TransactionMetadata',
  TransactionOutputs: 'TransactionOutputs',
  TransactionOutputAssets: 'TransactionOutputAssets',
  Transactions: 'Transactions',
  LedgerUTxOs: 'LedgerUTxOs',
}));
vi.mock('../../srv/blockchain/crawler/sync-state', () => ({
  readCursor: vi.fn(async () => ({ startSlot: 100, startBlockHash: 'start', lastSlot: 900 })),
}));

import cds from '@sap/cds';
import { backfillTransactions, inputFillStatement } from '../../srv/blockchain/crawler/transaction-backfill';
import type { ChainSyncCallbacks, ChainSyncHandle } from '../../srv/blockchain/backends/cardano-backend';
import type { Transaction, TxInputLine } from '../../srv/utils/types';

const SLOT = 110;
const SEQ = SLOT * 65536;
const A = 'a'.repeat(64), B = 'b'.repeat(64), T = 'c'.repeat(64);

const block = (slot: number, hash: string) => ({ time: slot, height: slot, hash, slot, slotLeader: '' }) as any;
const bare = (txHash: string, outputIndex: number, flags: Partial<TxInputLine> = {}): TxInputLine =>
  ({ address: '', amount: [], txHash, outputIndex, ...flags });
const chainTx = (inputs: TxInputLine[], over: Partial<Transaction> = {}): Transaction => ({
  hash: T, blockHash: 'b1', blockHeight: SLOT, slot: SLOT, index: 0, fee: '0', deposit: '0', size: null, blockTime: 0,
  inputs, outputs: [], redeemers: [], ...over,
});

/** Spent outputs the resolver knows: outpoint -> address, lovelace, inline datum. */
const known: Record<string, { address: string; lovelace: string; inlineDatum?: string }> = {
  [`${A}#0`]: { address: 'addrA', lovelace: '5000000', inlineDatum: 'd87980' },
  [`${B}#1`]: { address: 'addrB', lovelace: '2000000' },
};
const resolver = {
  resolveInputs: vi.fn(async (_tx: unknown, txs: Transaction[], _ledger?: unknown, _wantsAmount?: (input: TxInputLine) => boolean) => {
    for (const t of txs) for (const i of t.inputs) {
      const k = known[`${i.txHash}#${i.outputIndex}`];
      if (!k) continue;
      i.address = k.address;
      i.amount = [{ unit: 'lovelace', quantity: k.lovelace }];
      i.inlineDatum = k.inlineDatum ?? null;
    }
  }),
};

type Row = Record<string, unknown>;
/** Stored metadata, redeemer and datum rows the next fakeIndex answers with. */
let storedMetadata: Row[] = [];
let storedRedeemers: Row[] = [];
let storedDatums: Row[] = [];
function fakeIndex(inputs: Row[], lovelace: Row[] = [], assets: Row[] = lovelace, outputs: Row[] = []) {
  dbRun.mockImplementation(async (q: Q) => {
    if (q.entity === 'TransactionMetadata' && q._op === 'SELECT.many') return storedMetadata;
    if (q.entity === 'TransactionRedeemers' && q._op === 'SELECT.many') return storedRedeemers;
    if (q.entity === 'TransactionDatums' && q._op === 'SELECT.many') return storedDatums;
    if (q.entity === 'Blocks') {
      if (q._op === 'SELECT.one') return { hash: 'start', slot: 100 };
      return [{ hash: 'b1' }];
    }
    if (q.entity === 'TransactionInputs' && q._op === 'SELECT.many') return inputs;
    if (q.entity === 'TransactionOutputs' && q._op === 'SELECT.many') return outputs;
    // the lovelace of an input is read through the view, the rows to move from the copies
    if (q.entity === 'TransactionInputAssets' && q._op === 'SELECT.many') return lovelace;
    if (q.entity === 'TransactionInputAssetCopies' && q._op === 'SELECT.many') return assets;
    return undefined;
  });
}

function fakeClient(script: Array<[ReturnType<typeof block>, Transaction[]]>) {
  const backend = {
    openChainSync: vi.fn(async (_from: unknown, cb: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      void (async () => {
        await cb.rollBackward({ slot: 0, hash: 'x' });
        for (const [b, txs] of script) await cb.rollForward(b, txs);
      })();
      return { close: vi.fn(async () => undefined) };
    }),
  };
  return { getChainSyncBackend: () => backend } as any;
}

const row = (inputIndex: number, over: Row = {}): Row => ({
  txSeq: String(SEQ), inputIndex, address_address: null, spentTxHash: null, spentOutputIndex: null,
  utxoData_dataHash: null, utxoData_inlineDatum: null, utxoData_referenceScriptHash: null,
  isCollateral: false, isReference: false, ...over,
});
const updates = () => dbRun.mock.calls.map(c => c[0]).filter(q => q._op === 'UPDATE');
const upserts = (entity: string) => dbRun.mock.calls.map(c => c[0]).filter(q => q._op === 'UPSERT' && q.entity === entity);
const selects = (entity: string) => dbRun.mock.calls.map(c => c[0]).filter(q => q._op === 'SELECT.many' && q.entity === entity);
const run = (txs: Transaction[]) => backfillTransactions({ client: fakeClient([[block(SLOT, 'b1'), txs]]), indexer: resolver, fromSlot: SLOT, toSlot: SLOT });

beforeEach(() => { dbRun.mockReset(); resolver.resolveInputs.mockClear(); storedMetadata = []; storedRedeemers = []; storedDatums = []; });

describe('backfillTransactions', () => {
  it('fills outpoint and datum of old rows and writes the redeemers and witness datums', async () => {
    fakeIndex(
      [row(0, { address_address: 'addrA' }), row(1, { address_address: 'addrB', isCollateral: true })],
      [{ input_txSeq: String(SEQ), input_inputIndex: 0, asset_quantity: '5000000' }],
    );
    const redeemers = [{ purpose: 'spend', index: 0, data: 'd87980', mem: '1', steps: '2', txHash: A, outputIndex: 0, policyId: null }];
    const datums = [{ hash: 'd'.repeat(64), cbor: 'd8799f182aff' }];
    const r = await run([chainTx([bare(A, 0), bare(B, 1, { isCollateral: true })], { redeemers, datums })]);

    expect(updates().map(u => [u._where, u._set])).toEqual([
      [{ txSeq: SEQ, inputIndex: 0 }, { spentTxHash: A, spentOutputIndex: 0, utxoData_inlineDatum: 'd87980' }],
      [{ txSeq: SEQ, inputIndex: 1 }, { spentTxHash: B, spentOutputIndex: 1 }],
    ]);
    expect(upserts('TransactionRedeemers')[0].entries).toEqual([
      { tx_hash: T, purpose: 'spend', redeemerIndex: 0, data: 'd87980', mem: 1, steps: 2, spentTxHash: A, spentOutputIndex: 0, policyId: null },
    ]);
    expect(upserts('TransactionDatums')[0].entries).toEqual([{ tx_hash: T, dataHash: 'd'.repeat(64), datum: 'd8799f182aff' }]);
    expect(r).toMatchObject({ blocks: 1, transactions: 1, inputs: 2, redeemers: 1, datums: 1, skipped: 0, atSlot: SLOT });
  });

  it('writes a redeemer only where it is missing or differs, a datum only where it is missing', async () => {
    const redeemer = (index: number, mem = '1') => ({ purpose: 'spend', index, data: 'd87980', mem, steps: '2', txHash: A, outputIndex: index, policyId: null });
    const held = (redeemerIndex: number, over: Row = {}): Row =>
      ({ tx_hash: T, purpose: 'spend', redeemerIndex, data: 'd87980', mem: '1', steps: '2', spentTxHash: A, spentOutputIndex: redeemerIndex, policyId: null, ...over });
    // Int64 columns read back as text: redeemer 0 is the same row, 1 holds another budget, 2 is missing
    storedRedeemers = [held(0), held(1, { mem: '9' })];
    storedDatums = [{ tx_hash: T, dataHash: 'd'.repeat(64) }];
    fakeIndex([]);
    const datums = [{ hash: 'd'.repeat(64), cbor: 'd8799f182aff' }, { hash: 'e'.repeat(64), cbor: 'd87980' }];
    const r = await run([chainTx([], { redeemers: [redeemer(0), redeemer(1), redeemer(2)], datums })]);

    expect(upserts('TransactionRedeemers').flatMap(q => q.entries as Row[]).map(e => e.redeemerIndex)).toEqual([1, 2]);
    expect(upserts('TransactionDatums').flatMap(q => q.entries)).toEqual([{ tx_hash: T, dataHash: 'e'.repeat(64), datum: 'd87980' }]);
    expect(r).toMatchObject({ redeemers: 2, datums: 1 });

    // a repeat over rows that are all stored writes nothing
    dbRun.mockClear();
    storedRedeemers = [held(0), held(1), held(2)];
    storedDatums = datums.map(d => ({ tx_hash: T, dataHash: d.hash }));
    const again = await run([chainTx([], { redeemers: [redeemer(0), redeemer(1), redeemer(2)], datums })]);
    expect(again).toMatchObject({ redeemers: 0, datums: 0 });
    expect([...upserts('TransactionRedeemers'), ...upserts('TransactionDatums')]).toEqual([]);
  });

  it('fills the empty datum of a stored output from the stream once the batch is written, the output row last', async () => {
    fakeIndex([], [], [], [{ txSeq: String(SEQ), outputIndex: 0, utxo_dataHash: 'd'.repeat(64), utxo_inlineDatum: null }]);
    const outputs = [{ address: 'addrS', amount: [], txHash: T, outputIndex: 0, dataHash: 'd'.repeat(64), inlineDatum: 'd87980', isCollateral: false }];
    const slots: number[] = [];
    const r = await backfillTransactions({
      client: fakeClient([[block(SLOT, 'b1'), [chainTx([], { outputs })]]]), indexer: resolver, fromSlot: SLOT, toSlot: SLOT,
      onProgress: (p) => slots.push(p.outputs),
    });

    const calls = dbRun.mock.calls.map(c => c[0]);
    const at = calls.findIndex(q => q._op === 'UPDATE' && q.entity === 'TransactionOutputs');
    expect(calls[at]).toMatchObject({ _where: { txSeq: SEQ, outputIndex: 0 }, _set: { utxo_inlineDatum: 'd87980' } });
    // the batch reads its inputs and metadata first; the fill follows in transactions of its own
    expect(resolver.resolveInputs.mock.invocationCallOrder[0]).toBeLessThan(dbRun.mock.invocationCallOrder[at]);
    expect(calls.filter(q => q._op === 'UPDATE').map(q => q.entity)).toEqual(['TransactionInputs', 'LedgerUTxOs', 'TransactionOutputs']);
    expect(r).toMatchObject({ outputs: 1, inputs: 0, atSlot: SLOT });
    expect(slots).toEqual([1]);
  });

  it('does not count a batch as handled when a stop cuts its output fill short', async () => {
    fakeIndex([], [], [], [{ txSeq: String(SEQ), outputIndex: 0, utxo_dataHash: 'd'.repeat(64), utxo_inlineDatum: null }]);
    const outputs = [{ address: 'addrS', amount: [], txHash: T, outputIndex: 0, dataHash: 'd'.repeat(64), inlineDatum: 'd87980', isCollateral: false }];
    const r = await backfillTransactions({
      client: fakeClient([[block(SLOT, 'b1'), [chainTx([], { outputs })]]]), indexer: resolver, fromSlot: SLOT, toSlot: SLOT,
      // the stream asks once per block, the fill once per output
      shouldStop: (() => { let asked = 0; return () => ++asked > 1; })(),
    });

    expect(updates()).toEqual([]);
    // nothing counts as handled: the run reports the point it started after
    expect(r).toMatchObject({ outputs: 0, atSlot: 100 });
  });

  it('leaves a transaction alone whose stored inputs are in another order', async () => {
    // rows written from a provider in a different input order: position 0 holds B's address
    fakeIndex([row(0, { address_address: 'addrB' }), row(1, { address_address: 'addrA' })]);
    const r = await run([chainTx([bare(A, 0), bare(B, 1)])]);
    expect(updates()).toEqual([]);
    expect(r).toMatchObject({ inputs: 0, skipped: 1 });
  });

  it('moves rows stored in another order (Koios crawl) to the ledger order, with their assets', async () => {
    fakeIndex(
      [row(0, { address_address: 'addrB', spentTxHash: B, spentOutputIndex: 1 }), row(1, { address_address: 'addrA', spentTxHash: A, spentOutputIndex: 0 })],
      [],
      [
        { input_txSeq: String(SEQ), input_inputIndex: 0, unit: 'lovelace', asset_quantity: '2000000' },
        { input_txSeq: String(SEQ), input_inputIndex: 1, unit: 'lovelace', asset_quantity: '5000000' },
      ],
    );
    const r = await run([chainTx([bare(A, 0), bare(B, 1)])]);

    const ops = dbRun.mock.calls.map(c => c[0]);
    expect(ops.filter(q => q._op === 'DELETE').map(q => q.entity)).toEqual(['TransactionInputAssetCopies', 'TransactionInputs']);
    const rows = upserts('TransactionInputs')[0].entries as Row[];
    expect(rows.map(x => [x.inputIndex, x.spentTxHash, x.address_address])).toEqual([[0, A, 'addrA'], [1, B, 'addrB']]);
    // the empty inline datum is filled on the way
    expect(rows[0].utxoData_inlineDatum).toBe('d87980');
    const assets = upserts('TransactionInputAssetCopies')[0].entries as Row[];
    expect(assets.map(a => [a.input_inputIndex, a.asset_quantity])).toEqual([[1, '2000000'], [0, '5000000']]);
    expect(r).toMatchObject({ rewritten: 1, skipped: 0 });
  });

  it('drops the regular inputs a provider stored for a phase-2 failure, with their assets', async () => {
    // Koios stored the declared input (no outpoint yet) next to the collateral
    fakeIndex(
      [row(0, { address_address: 'addrA' }), row(1, { address_address: 'addrB', isCollateral: true })],
      [],
      [
        { input_txSeq: String(SEQ), input_inputIndex: 0, unit: 'lovelace', asset_quantity: '5000000' },
        { input_txSeq: String(SEQ), input_inputIndex: 1, unit: 'lovelace', asset_quantity: '2000000' },
      ],
    );
    const r = await run([chainTx([bare(B, 1, { isCollateral: true })], { spendsCollaterals: true })]);

    const rows = upserts('TransactionInputs')[0].entries as Row[];
    expect(rows.map(x => [x.inputIndex, x.address_address, x.isCollateral, x.spentTxHash])).toEqual([[0, 'addrB', true, B]]);
    expect((upserts('TransactionInputAssetCopies')[0].entries as Row[]).map(a => [a.input_inputIndex, a.asset_quantity])).toEqual([[0, '2000000']]);
    expect(r).toMatchObject({ rewritten: 1, skipped: 0 });
  });

  it('deletes stored outputs the ledger never produced, never when an output of the stream is missing', async () => {
    const out = (i: number) => ({ address: 'addrO', amount: [], txHash: T, outputIndex: i, dataHash: null, inlineDatum: null, isCollateral: false });
    // a valid transaction: the provider also stored its collateral return (#1)
    fakeIndex([], [], [], [{ txSeq: String(SEQ), outputIndex: 0 }, { txSeq: String(SEQ), outputIndex: 1 }]);
    expect(await run([chainTx([], { outputs: [out(0)] })])).toMatchObject({ rewritten: 1 });
    const deletes = dbRun.mock.calls.map(c => c[0]).filter(q => q._op === 'DELETE');
    expect(deletes.map(q => [q.entity, q._where])).toEqual([
      ['TransactionOutputAssets', { output_txSeq: SEQ, output_outputIndex: { in: [1] } }],
      ['TransactionOutputs', { txSeq: SEQ, outputIndex: { in: [1] } }],
    ]);

    dbRun.mockReset();
    fakeIndex([], [], [], [{ txSeq: String(SEQ), outputIndex: 1 }]);
    expect(await run([chainTx([], { outputs: [out(0)] })])).toMatchObject({ rewritten: 0 });
    expect(dbRun.mock.calls.map(c => c[0]).filter(q => q._op === 'DELETE')).toEqual([]);
  });

  it('checks the lovelace where the address alone cannot tell two inputs apart', async () => {
    known[`${A}#1`] = { address: 'addrA', lovelace: '1000000' };
    fakeIndex(
      [row(0, { address_address: 'addrA' }), row(1, { address_address: 'addrA' })],
      [{ input_txSeq: String(SEQ), input_inputIndex: 0, asset_quantity: '1000000' }, { input_txSeq: String(SEQ), input_inputIndex: 1, asset_quantity: '5000000' }],
    );
    const r = await run([chainTx([bare(A, 0), bare(A, 1)])]);
    delete known[`${A}#1`];
    expect(updates()).toEqual([]);
    expect(r.skipped).toBe(1);
  });

  it('does not touch complete rows, and skips a stored address the stream cannot confirm', async () => {
    fakeIndex([row(0, { address_address: 'addrA', spentTxHash: A, spentOutputIndex: 0, utxoData_inlineDatum: 'd87980' })]);
    expect(await run([chainTx([bare(A, 0)])])).toMatchObject({ inputs: 0, skipped: 0 });
    expect(updates()).toEqual([]);

    dbRun.mockReset();
    fakeIndex([row(0, { address_address: 'addrX' })]);
    expect(await run([chainTx([bare('9'.repeat(64), 0)])])).toMatchObject({ inputs: 0, skipped: 1 });
  });

  it('fills a missing address with its assets', async () => {
    fakeIndex([row(0)]);
    const r = await run([chainTx([bare(B, 1)])]);
    expect(updates()[0]._set).toEqual({ spentTxHash: B, spentOutputIndex: 1, address_address: 'addrB', hasAddresses: true, hasAssets: true });
    expect(upserts('TransactionInputAssetCopies')[0].entries).toMatchObject([{ input_txSeq: SEQ, input_inputIndex: 0, unit: 'lovelace', asset_quantity: '2000000' }]);
    expect(r.inputs).toBe(1);
  });

  it('skips a transaction whose stored input count differs', async () => {
    fakeIndex([row(0, { address_address: 'addrA' })]);
    expect(await run([chainTx([bare(A, 0), bare(B, 1)])])).toMatchObject({ skipped: 1, inputs: 0 });
  });

  it('asks for the amounts of spent outputs only where a stored row lacks its outpoint or address', async () => {
    const wantsAmount = (input: TxInputLine) => resolver.resolveInputs.mock.calls.at(-1)![3]!(input);

    // outpoint and address stored: the spent output is read for its datum fields alone
    const complete = [bare(A, 0)];
    fakeIndex([row(0, { spentTxHash: A, spentOutputIndex: 0, address_address: 'addrA' })]);
    await run([chainTx(complete)]);
    expect(wantsAmount(complete[0])).toBe(false);
    expect(selects('TransactionInputAssets')).toHaveLength(0);

    // no outpoint: matched by address and lovelace, so the stored lovelace is read too
    dbRun.mockReset();
    const old = [bare(A, 0)];
    fakeIndex([row(0, { address_address: 'addrA' })]);
    await run([chainTx(old)]);
    expect(wantsAmount(old[0])).toBe(true);
    expect(selects('TransactionInputAssets')).toHaveLength(1);

    // no address: its assets are stored with it
    dbRun.mockReset();
    const unresolved = [bare(A, 0)];
    fakeIndex([row(0, { spentTxHash: A, spentOutputIndex: 0 })]);
    await run([chainTx(unresolved)]);
    expect(wantsAmount(unresolved[0])).toBe(true);
    expect(selects('TransactionInputAssets')).toHaveLength(0);
  });

  it('ends a batch after 5000 inputs, before its block count is reached', async () => {
    fakeIndex([]);
    const sweep = (slot: number) => chainTx(Array.from({ length: 3000 }, (_, i) => bare(A, i)), { slot });
    const slots: number[] = [];
    const r = await backfillTransactions({
      client: fakeClient([[block(110, 'b1'), [sweep(110)]], [block(111, 'b1'), [sweep(111)]], [block(112, 'b1'), [sweep(112)]]]),
      indexer: resolver, fromSlot: 110, toSlot: 112, onProgress: (p) => slots.push(p.atSlot),
    });
    expect(slots).toEqual([111, 112]);
    expect(resolver.resolveInputs.mock.calls.map((c) => c[1].length)).toEqual([2, 1]);
    expect(r.blocks).toBe(3);
  });

  it('writes the fills of a batch as one statement with a JSON parameter on Postgres', async () => {
    (cds as unknown as { db?: unknown }).db = { kind: 'postgres' };
    try {
      fakeIndex([row(0, { address_address: 'addrA' }), row(1, { address_address: 'addrB', isCollateral: true })]);
      const r = await run([chainTx([bare(A, 0), bare(B, 1, { isCollateral: true })])]);
      const raw = dbRun.mock.calls.map(c => c as unknown[]).filter(c => typeof c[0] === 'string');
      expect(raw).toHaveLength(1);
      expect(raw[0][0]).toBe(inputFillStatement('postgres'));
      expect(JSON.parse((raw[0][1] as string[])[0])).toMatchObject([
        { txseq: SEQ, inputindex: 0, spenttxhash: A, spentoutputindex: 0, utxodata_inlinedatum: 'd87980', address_address: null },
        { txseq: SEQ, inputindex: 1, spenttxhash: B, spentoutputindex: 1 },
      ]);
      expect(updates()).toEqual([]);
      expect(r.inputs).toBe(2);
    } finally {
      delete (cds as unknown as { db?: unknown }).db;
    }
  });

  describe('metadata', () => {
    const label = (id: string, json: unknown, incomplete?: boolean) => ({ txHash: T, label: id, json, ...(incomplete ? { incomplete } : {}) }) as any;
    const stored = (id: number, payload: string | null): Row => ({ id: String(id), tx_hash: T, payload });

    it('replaces a stored payload that lacks the byte values of the chain, and fills an empty one', async () => {
      storedMetadata = [stored(1155, '{"v":1}'), stored(7, null)];
      fakeIndex([]);
      const result = await run([chainTx([], { metadata: [label('1155', { v: 1, hash: '0xc8c8' }), label('7', '0xbeef')] })]);

      expect(result.metadata).toBe(2);
      expect(upserts('TransactionMetadata')[0].entries).toEqual([
        { id: 1155, tx_hash: T, label: '1155', payload: '{"v":1,"hash":"0xc8c8"}', txSeq: SEQ },
        { id: 7, tx_hash: T, label: '7', payload: '"0xbeef"', txSeq: SEQ },
      ]);
    });

    it('stores a label the index does not hold yet', async () => {
      fakeIndex([]);
      const result = await run([chainTx([], { metadata: [label('674', { msg: ['hi'] })] })]);
      expect(result.metadata).toBe(1);
      expect(upserts('TransactionMetadata')[0].entries).toEqual([{ id: 674, tx_hash: T, label: '674', payload: '{"msg":["hi"]}', txSeq: SEQ }]);
    });

    it('leaves a payload with the same content alone, whatever the order of its keys', async () => {
      storedMetadata = [stored(1155, '{"hash":"0xc8c8","v":1,"point":{"b":2,"a":[1,"x"]}}')];
      fakeIndex([]);
      const result = await run([chainTx([], { metadata: [label('1155', { v: 1, point: { a: [1, 'x'], b: 2 }, hash: '0xc8c8' })] })]);
      expect(result.metadata).toBe(0);
      expect(upserts('TransactionMetadata')).toEqual([]);
    });

    it('never replaces a stored payload with a label the stream could not read in full', async () => {
      storedMetadata = [stored(1155, '{"v":1,"hash":"0xc8c8"}')];
      fakeIndex([]);
      const result = await run([chainTx([], { metadata: [label('1155', { v: 1 }, true)] })]);
      expect(result.metadata).toBe(0);
      expect(dbRun.mock.calls.map(c => c[0]).filter(q => q.entity === 'TransactionMetadata')).toEqual([]);
    });
  });

  it('keeps existing values in the bulk statement (COALESCE) and has none for other databases', () => {
    expect(inputFillStatement('postgres')).toContain('spentTxHash = COALESCE(t.spentTxHash, v.spentTxHash)');
    expect(inputFillStatement('sqlite')).toContain('FROM json_each(?1)');
    expect(inputFillStatement('hana')).toBeNull();
  });
});
