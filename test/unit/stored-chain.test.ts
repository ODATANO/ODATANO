/**
 * Stored blocks and transactions back in the provider shape: block rows, contiguous next blocks,
 * transactions with inputs/outputs/assets/metadata/certificates/withdrawals/mint.
 */

type Q = { _op: string; entity: string; where?: Record<string, unknown>; orderBy?: string[]; columns?: string };
let tables: Record<string, Array<Record<string, unknown>>> = {};

function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in (v as object)) return ((v as { in: unknown[] }).in).map(String).includes(String(row[k]));
    if (v && typeof v === 'object') {
      const c = v as Record<string, number>;
      const n = Number(row[k]);
      return c.between != null && n >= c.between && n <= c.and;
    }
    return String(row[k]) === String(v);
  });
}

const db = {
  run: vi.fn(async ({ q }: { q: Q }) => {
    const rows = (tables[q.entity] ?? []).filter(r => matches(r, q.where));
    const terms = (q.orderBy ?? []).map((term) => term.split(' '));
    rows.sort((a, b) => {
      for (const [col, dir] of terms) {
        const diff = (Number(a[col]) - Number(b[col])) * (dir === 'desc' ? -1 : 1);
        if (diff) return diff;
      }
      return 0;
    });
    return q._op === 'one' ? rows[0] : rows;
  }),
};

vi.mock('@sap/cds', () => {
  const build = (op: string) => (entity: string) => {
    // query state lives in `q`; the builder methods only record into it
    const q: Q = { _op: op, entity };
    const chain = {
      q,
      columns: () => chain,
      where: (where: Record<string, unknown>) => { q.where = where; return chain; },
      orderBy: (...orderBy: string[]) => { q.orderBy = orderBy; return chain; },
    };
    return chain;
  };
  const cdsMock = { log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }), ql: { SELECT: { one: { from: build('one') }, from: build('many') } } };
  return { default: cdsMock, ...cdsMock };
});

vi.mock('#cds-models/odatano/cardano', () => ({
  Blocks: 'Blocks', Transactions: 'Transactions', TransactionInputs: 'TransactionInputs',
  TransactionInputAssets: 'TransactionInputAssets', TransactionOutputs: 'TransactionOutputs',
  TransactionOutputAssets: 'TransactionOutputAssets', TransactionMetadata_: 'TransactionMetadata',
  TransactionCertificates: 'TransactionCertificates', TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  TransactionRedeemers: 'TransactionRedeemers', TransactionDatums: 'TransactionDatums',
  AssetHistory_: 'AssetHistory', CardanoSyncState: 'CardanoSyncState',
}));

import { blockRowToData, readNextBlocks, readTransactionsByHash, readBlockTransactions, readTransactionMetadata, lacksOutpoints } from '../../srv/blockchain/stored-chain';

const T1 = '1'.repeat(64);
const B1 = 'b'.repeat(64);
const UNIT = `${'p'.repeat(56)}746f6b`;

beforeEach(() => {
  tables = {
    Blocks: [10, 11, 13].map(h => ({ hash: `h${h}`, height: h, time: '2026-09-27T00:00:00.000Z', slot: h * 20, slotLeader: 'pool1x', epochNumber: 5, epochSlot: 1, size: 100, txCount: 1, fees: '170000', previousHash: h === 11 ? 'h10' : null })),
    Transactions: [{ hash: T1, txSeq: '700', blockHash: B1, blockHeight: 12, slot: '240', txIndex: 0, fee: '170000', deposit: '0', size: 300, blockTime: '1790000000' }],
    TransactionInputs: [
      { txSeq: '700', inputIndex: 1, address_address: 'addr_in2', spentTxHash: '9'.repeat(64), spentOutputIndex: 3, isCollateral: true, isReference: false },
      { txSeq: '700', inputIndex: 0, address_address: 'addr_in1', spentTxHash: '8'.repeat(64), spentOutputIndex: 0, isCollateral: false, isReference: false, utxoData_inlineDatum: 'd87980' },
    ],
    TransactionInputAssets: [
      { input_txSeq: '700', input_inputIndex: 0, unit: UNIT, asset_quantity: '5' },
      { input_txSeq: '700', input_inputIndex: 0, unit: 'lovelace', asset_quantity: '2000000' },
    ],
    TransactionOutputs: [{ txSeq: '700', outputIndex: 0, address_address: 'addr_out', utxo_referenceScriptHash: 'ab'.repeat(28) }],
    TransactionOutputAssets: [{ output_txSeq: '700', output_outputIndex: 0, unit: 'lovelace', asset_quantity: '1830000' }],
    TransactionMetadata: [{ tx_hash: T1, label: '674', payload: '{"msg":["hi"],"n":18446744073709551615}' }],
    TransactionCertificates: [{ tx_hash: T1, certIndex: 0, kind: 'pool_delegation', stakeAddress: 'stake_test1x', poolId: 'pool1x' }],
    TransactionWithdrawals: [{ tx_hash: T1, stakeAddress: 'stake_test1x', lovelace: '42' }],
    TransactionCredits: [{ tx_hash: T1, stakeAddress: 'stake_test1y', lovelace: '7' }],
    TransactionRedeemers: [
      { tx_hash: T1, purpose: 'spend', redeemerIndex: 0, data: 'd87980', mem: '1000', steps: '2000', spentTxHash: '8'.repeat(64), spentOutputIndex: 0, policyId: null },
      { tx_hash: T1, purpose: 'mint', redeemerIndex: 0, data: 'd87a80', mem: '10', steps: '20', spentTxHash: null, spentOutputIndex: null, policyId: 'p'.repeat(56) },
    ],
    TransactionDatums: [{ tx_hash: T1, dataHash: 'd'.repeat(64), datum: 'd8799f182aff' }],
    AssetHistory: [{ unit: UNIT, txHash: T1, action: 'burn', quantity: '5' }],
    CardanoSyncState: [{ ID: 'SINGLETON', startSlot: '100', lastSlot: '300' }],
  };
});

describe('stored chain in the provider shape', () => {
  it('maps a block row back to BlockData (ISO time -> unix seconds)', () => {
    expect(blockRowToData(tables.Blocks[0])).toEqual({
      time: Date.parse('2026-09-27T00:00:00.000Z') / 1000, height: 10, hash: 'h10', slot: 200, slotLeader: 'pool1x',
      epoch: 5, epochSlot: 1, size: 100, txCount: 1, fees: '170000', previousHash: null,
    });
  });

  it('returns next blocks only as long as the heights are contiguous', async () => {
    const next = await readNextBlocks(db as never, 9, 5, 'h9');
    expect(next.map(b => b.height)).toEqual([10, 11]); // 12 is missing, 13 is not reached
    // the stored parent hash, null where the store does not know it; never a made-up one
    expect(next.map(b => b.previousHash)).toEqual([null, 'h10']);
    // one height past the page, to tell two rows at the last height apart; a single operator per
    // column object, two render as `height > $1 <= $2` (a Postgres syntax error)
    expect(db.run.mock.calls.at(-1)![0].q.where).toEqual({ height: { between: 10, and: 15 } });
  });

  it('assembles a transaction with its children in order, lovelace first, and leaves the mint to the reader', async () => {
    const tx = (await readTransactionsByHash(db as never, [T1])).get(T1)!;
    expect(tx).toMatchObject({ hash: T1, blockHash: B1, blockHeight: 12, slot: 240, index: 0, fee: '170000', blockTime: 1790000000, size: 300 });
    expect(tx.inputs.map(i => i.outputIndex)).toEqual([0, 3]);
    expect(tx.inputs[0]).toMatchObject({ address: 'addr_in1', inlineDatum: 'd87980', amount: [{ unit: 'lovelace', quantity: '2000000' }, { unit: UNIT, quantity: '5' }] });
    expect(tx.inputs[1]).toMatchObject({ isCollateral: true, amount: [] });
    expect(tx.outputs).toEqual([{ address: 'addr_out', amount: [{ unit: 'lovelace', quantity: '1830000' }], txHash: T1, outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false, referenceScriptHash: 'ab'.repeat(28), referenceScriptSize: null, referenceScriptType: null }]);
    // AssetHistory may hold only part of the mint, so the reader derives it from inputs and outputs
    expect(tx.mint).toBeUndefined();
    expect(tx.certificates).toEqual([{ certIndex: 0, kind: 'pool_delegation', stakeAddress: 'stake_test1x', poolId: 'pool1x', drepId: null, deposit: null, epoch: null }]);
    expect(tx.withdrawals).toEqual([{ stakeAddress: 'stake_test1x', amount: '42' }]);
    expect(tx.credits).toEqual([{ stakeAddress: 'stake_test1y', amount: '7' }]);
    expect(tx.redeemers).toEqual([
      { purpose: 'mint', index: 0, data: 'd87a80', mem: '10', steps: '20', txHash: null, outputIndex: null, policyId: 'p'.repeat(56) },
      { purpose: 'spend', index: 0, data: 'd87980', mem: '1000', steps: '2000', txHash: '8'.repeat(64), outputIndex: 0, policyId: null },
    ]);
    expect(tx.datums).toEqual([{ hash: 'd'.repeat(64), cbor: 'd8799f182aff' }]);
    expect(lacksOutpoints(tx)).toBe(false);
    // metadata numbers above 2^53 survive
    expect(String((tx.metadata![0].json as { n: unknown }).n)).toBe('18446744073709551615');
  });

  it('reports a missing input outpoint as null, never as an empty hash and index 0', async () => {
    tables.TransactionInputs[0].spentTxHash = null; // inputIndex 1
    tables.TransactionInputs[0].spentOutputIndex = null;
    tables.TransactionRedeemers = [];
    tables.TransactionDatums = [];
    const tx = (await readTransactionsByHash(db as never, [T1])).get(T1)!;
    expect(tx.inputs[0]).toMatchObject({ txHash: '8'.repeat(64), outputIndex: 0 });
    expect(tx.inputs[1]).toMatchObject({ txHash: null, outputIndex: null });
    expect(lacksOutpoints(tx)).toBe(true);
    expect(tx.redeemers).toBeUndefined();
    expect(tx.datums).toBeUndefined();
  });

  it('derives the phase-2 flag from the ledger view: only collateral and reference inputs mean a failure', async () => {
    expect((await readTransactionsByHash(db as never, [T1])).get(T1)!.spendsCollaterals).toBe(false);
    // the stored failure: the collateral input and the collateral return output remain
    tables.TransactionInputs = tables.TransactionInputs.filter(r => r.isCollateral);
    const failed = (await readTransactionsByHash(db as never, [T1])).get(T1)!;
    expect(failed.spendsCollaterals).toBe(true);
    expect(failed.outputs.every(o => o.isCollateral)).toBe(true);
  });

  it('leaves unknown hashes out of the batch', async () => {
    const found = await readTransactionsByHash(db as never, [T1, '2'.repeat(64)]);
    expect([...found.keys()]).toEqual([T1]);
  });

  it('answers block transactions only when the block is stored with all of them', async () => {
    tables.Blocks.push({ hash: B1, height: 12, time: '2026-09-27T00:00:00.000Z', slot: '240', txCount: 1 });
    expect((await readBlockTransactions(db as never, B1))?.map(t => t.hash)).toEqual([T1]);
    tables.Blocks[tables.Blocks.length - 1].txCount = 2;
    expect(await readBlockTransactions(db as never, B1)).toBeNull();
    expect(await readBlockTransactions(db as never, 'c'.repeat(64))).toBeNull();
  });

  it('returns nested transactions after the one around them and does not count them', async () => {
    const T2 = '2'.repeat(64), T3 = '3'.repeat(64);
    const seq = 240 * 65536;
    tables.Blocks.push({ hash: B1, height: 12, time: '2026-09-27T00:00:00.000Z', slot: '240', txCount: 2 });
    tables.Transactions = [
      { hash: T3, txSeq: String(seq + 2), blockHash: B1, slot: '240', txIndex: 1, parentTxHash: null },
      { hash: T2, txSeq: String(seq + 1), blockHash: B1, slot: '240', txIndex: 0, parentTxHash: T1 },
      { hash: T1, txSeq: String(seq), blockHash: B1, slot: '240', txIndex: 0, parentTxHash: null },
    ];
    expect((await readBlockTransactions(db as never, B1))?.map(t => [t.hash, t.index, t.position, t.parentTxHash])).toEqual([
      [T1, 0, 0, null], [T2, 0, 1, T1], [T3, 1, 2, null],
    ]);
    // a missing top-level transaction is not made up for by a nested one
    tables.Transactions = tables.Transactions.filter(t => t.hash !== T3);
    expect(await readBlockTransactions(db as never, B1)).toBeNull();
  });

  it.each([
    ['no crawler ran', []],
    ['the crawl started at the block', [{ ID: 'SINGLETON', startSlot: '240', lastSlot: '300' }]],
    ['the crawl started after it', [{ ID: 'SINGLETON', startSlot: '250', lastSlot: '300' }]],
    ['the crawl has not reached it', [{ ID: 'SINGLETON', startSlot: '100', lastSlot: '239' }]],
    ['the start of the crawl is unknown', [{ ID: 'SINGLETON', startSlot: null, lastSlot: '300' }]],
  ])('does not answer block transactions read on demand: %s', async (_case, cursor) => {
    // every counted transaction is stored, a nested one may be missing
    tables.Blocks.push({ hash: B1, height: 12, time: '2026-09-27T00:00:00.000Z', slot: '240', txCount: 1 });
    tables.CardanoSyncState = cursor;
    expect(await readBlockTransactions(db as never, B1)).toBeNull();
  });

  it('answers block transactions up to the block the crawl stored last', async () => {
    tables.Blocks.push({ hash: B1, height: 12, time: '2026-09-27T00:00:00.000Z', slot: '240', txCount: 1 });
    tables.CardanoSyncState = [{ ID: 'SINGLETON', startSlot: '239', lastSlot: '240' }];
    expect((await readBlockTransactions(db as never, B1))?.map(t => t.hash)).toEqual([T1]);
  });

  it('reads metadata of a stored transaction, null for an unknown one', async () => {
    expect((await readTransactionMetadata(db as never, T1))?.map(m => m.label)).toEqual(['674']);
    expect(await readTransactionMetadata(db as never, '2'.repeat(64))).toBeNull();
  });
});
