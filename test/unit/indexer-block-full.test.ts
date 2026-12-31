/**
 * CardanoIndexer.indexBlockFull + resolveInputs: one UPSERT per table, the per-epoch memo,
 * and the Ogmios bare-ref input backfill. String entity proxies, real mappers.
 */

type Q = { _op: string; entity: string; where?: unknown; entries?: unknown; set?: unknown };
const runs: Q[] = [];
/** Units the `Assets` table already holds, as the catalogue's existence check sees them. */
let knownAssets: string[] = [];
/** Other Block rows at the crawled height, and which of them a transaction references. */
let blocksAtHeight: string[] = [];
let referencedBlocks: string[] = [];
/** Transactions the stale-seq range check finds at this block's txSeq keys. */
let seqRangeRows: Array<{ hash: string; txSeq: string }> = [];
/** Transactions stored by hash elsewhere on the chain (a rollback moved them). */
let storedByHash: Array<{ hash: string; txSeq: string }> = [];
/** The crawler cursor the ledger anchor verification reads (readCursor is mocked below). */
let cursorRow: { lastSlot: number; lastBlockHash: string | null; utxoSet: { appliedSlot: number | null } } | null =
  { lastSlot: 5000, lastBlockHash: 'h', utxoSet: { appliedSlot: null } };
/** Rows the CIP-68 reference trail finds, by entity (SELECT.one); null = the chain has no trail. */
let refTrail: Record<string, unknown> | null = null;
/** txSeq of the prior-block transaction prev… (string, as Postgres returns Int64). */
const PREV_SEQ = '262144000';
const mockTx = {
  run: vi.fn(async (q: Q) => {
    runs.push(q);
    if (q._op === 'SELECT.many' && q.entity === 'Transactions') {
      // hash -> txSeq lookup of input resolution; the stale-seq range check finds nothing
      if ((q.where as { txSeq?: unknown }).txSeq) return seqRangeRows;
      const hashes = (q.where as { hash?: { in: string[] } }).hash?.in ?? [];
      const moved = storedByHash.filter(r => hashes.includes(r.hash));
      return hashes.includes('prev'.padEnd(64, '0')) ? [{ hash: 'prev'.padEnd(64, '0'), txSeq: PREV_SEQ }, ...moved] : moved;
    }
    if (q._op === 'SELECT.many' && q.entity === 'TransactionOutputs') {
      // prior-block output for input resolution: prevTx#0 belongs to addrPrev
      return [{ txSeq: PREV_SEQ, outputIndex: 0, address_address: 'addrPrev', utxo_dataHash: null, utxo_inlineDatum: 'd87b80', utxo_referenceScriptHash: 'ab'.repeat(28) }];
    }
    if (q._op === 'SELECT.many' && q.entity === 'TransactionOutputAssets') {
      return [{ output_txSeq: PREV_SEQ, output_outputIndex: 0, unit: 'lovelace', asset_quantity: '7000000' }];
    }
    if (q._op === 'SELECT.many' && q.entity === 'Blocks') return blocksAtHeight.map(hash => ({ hash }));
    if (q._op === 'SELECT.distinct' && q.entity === 'Transactions') return referencedBlocks.map(blockHash => ({ blockHash }));
    // asset catalogue: nothing known yet unless a test says otherwise (see knownAssets)
    if (q._op === 'SELECT.many' && q.entity === 'AssetsTable') {
      return knownAssets.map(unit => ({ unit }));
    }
    if (q._op === 'SELECT.one') return refTrail?.[q.entity];
    return undefined;
  }),
};

vi.mock('@sap/cds', () => {
  const cdsMock = {
  log: vi.fn(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  ql: {
    UPSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'UPSERT', entity, entries }) }) },
    INSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'INSERT', entity, entries }) }) },
    UPDATE: { entity: (entity: string) => ({ set: (set: unknown) => ({ where: (where: unknown) => ({ _op: 'UPDATE', entity, set, where }) }) }) },
    DELETE: { from: (entity: string) => ({ where: (where: unknown) => ({ _op: 'DELETE', entity, where }) }) },
    SELECT: {
      one: {
        from: (entity: string) => {
          const q: Record<string, unknown> = { _op: 'SELECT.one', entity };
          q.columns = () => q;
          q.orderBy = () => q;
          q.where = (where: unknown) => { const w: Record<string, unknown> = { ...q, where }; w.orderBy = () => w; return w; };
          return q;
        },
      },
      distinct: { from: (entity: string) => ({ columns: () => ({ where: (where: unknown) => ({ _op: 'SELECT.distinct', entity, where }) }) }) },
      from: (entity: string) => ({
        where: (where: unknown) => ({ _op: 'SELECT.many', entity, where }),
        columns: () => ({ where: (where: unknown) => ({ _op: 'SELECT.many', entity, where }) }),
      }),
    },
  },
};
  return { default: cdsMock, ...cdsMock };
});

vi.mock('#cds-models/CardanoODataService', () => ({
  Addresses: 'Addresses', Transaction: 'Transaction', AddressAssets: 'AddressAssets',
  AddressUTxOs: 'AddressUTxOs', Transactions: 'Transactions',
  TransactionInputs: 'TransactionInputs', TransactionInputAssets: 'TransactionInputAssets',
  TransactionOutputs: 'TransactionOutputs', TransactionOutputAssets: 'TransactionOutputAssets',
  TransactionMetadata: 'TransactionMetadata', NetworkInformation: 'NetworkInformation',
  UTxOAssets: 'UTxOAssets', Block: 'Block', Blocks: 'Blocks', Epoch: 'Epoch', Accounts: 'Accounts',
  Pools: 'Pools', Dreps: 'Dreps', Assets: 'Assets', AssetHistory: 'AssetHistory',
  PoolEpochSnapshots: 'PoolEpochSnapshots', DrepEpochSnapshots: 'DrepEpochSnapshots',
  Account: 'Account', Drep: 'Drep', Pool: 'Pool', Asset: 'Asset', Address: 'Address',
  LedgerProtocolParameter: 'LedgerProtocolParameter', AddressTransactions: 'AddressTransactions',
  TransactionCertificates: 'TransactionCertificates', TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  TransactionRedeemers: 'TransactionRedeemers', TransactionDatums: 'TransactionDatums',
}));

// ledger-state reads the DB-level entities; the indexer only forwards to it
vi.mock('../../srv/blockchain/ledger-state', () => ({
  applyBlockToLedger: vi.fn(async () => ({ created: 1, spent: 0, missing: 0, addresses: 1 })),
  // one open ledger row: 'led…'#0 at addrLedger with 3 ada
  readLedgerOutputs: vi.fn(async (_tx: unknown, hashes: Iterable<string>, into: { hashes: Set<string>; rows: Map<string, unknown> }) => {
    for (const h of hashes) {
      into.hashes.add(h);
      if (h === 'led'.padEnd(64, '0')) into.rows.set(`${h}#0`, { txHash: h, outputIndex: 0, address: 'addrLedger', lovelace: '3000000' });
    }
    return into;
  }),
  ledgerRowAmount: (row: { lovelace: string }) => [{ unit: 'lovelace', quantity: row.lovelace }],
}));
vi.mock('../../srv/blockchain/crawler/sync-state', () => ({
  setUtxoSetState: vi.fn(async () => undefined),
  readCursor: vi.fn(async () => cursorRow),
}));

// DB-level entity: the asset catalogue's existence check reads past the temporal filter
vi.mock('../../srv/blockchain/asset-supply', () => ({
  applyBlockAssetSupply: vi.fn(async () => undefined),
  assetSupplyHeight: vi.fn(async () => null),
  readAssetSupply: vi.fn(async () => undefined),
}));
vi.mock('#cds-models/odatano/cardano', () => ({
  Assets: 'AssetsTable',
  // the block row is written to the table, under the name the assertions use
  Blocks: 'Block',
  // transaction-rows (hash -> txSeq lookup, stale-seq delete)
  Transactions: 'Transactions', TransactionInputs: 'TransactionInputs', TransactionInputAssets: 'TransactionInputAssets',
  TransactionInputAssetCopies: 'TransactionInputAssetCopies',
  TransactionOutputs: 'TransactionOutputs', TransactionOutputAssets: 'TransactionOutputAssets',
  TransactionMetadata_: 'TransactionMetadata', TransactionCertificates: 'TransactionCertificates',
  TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  TransactionRedeemers: 'TransactionRedeemers', TransactionDatums: 'TransactionDatums',
  // asset-decimals (CIP-68 reference trail)
  AssetHistory: 'AssetHistory',
}));

vi.mock('#cds-models/CardanoTransactionService', () => ({
  TransactionBuild: 'TransactionBuild', TransactionBuilds: 'TransactionBuilds',
  TransactionBuildInputs: 'TransactionBuildInputs', TransactionBuildOutputs: 'TransactionBuildOutputs',
  TransactionSubmission: 'TransactionSubmission', TransactionSubmissions: 'TransactionSubmissions',
  AddressTransactionBuilds: 'AddressTransactionBuilds',
}));

vi.mock('#cds-models/CardanoSignService', () => ({
  SigningRequests: 'SigningRequests', SignatureVerifications: 'SignatureVerifications',
  AddressSigningRequests: 'AddressSigningRequests',
}));

import type { Mock } from 'vitest';
import { CardanoIndexer } from '../../srv/blockchain/cardano-indexer';
import { applyBlockToLedger, readLedgerOutputs } from '../../srv/blockchain/ledger-state';
import { setUtxoSetState, readCursor } from '../../srv/blockchain/crawler/sync-state';
import { BARE_ASSET_STAMP } from '../../srv/utils/mappers';
import { CIP68_LABEL } from '../../srv/cbor/cip68';
import { DataConstr, DataMap, DataPair, DataB, DataI, dataToCbor } from '@harmoniclabs/plutus-data';
import type { BlockData, Transaction } from '../../srv/utils/types';

const blockData = (over: Partial<BlockData> = {}): BlockData => ({
  time: 1700000000, height: 50, hash: 'blk'.padEnd(64, '9'), slot: 5000, slotLeader: 'sl',
  epoch: 7, epochSlot: 100, size: 400, txCount: 2, fees: '340000', ...over,
});

const tx = (hash: string, over: Partial<Transaction> = {}): Transaction => ({
  hash, blockHash: 'blk'.padEnd(64, '9'), blockHeight: 50, slot: 5000, index: 0,
  fee: '170000', deposit: '0', size: 0, blockTime: 1700000000,
  inputs: [], outputs: [], ...over,
});

const upsertsFor = (entity: string) => runs.filter(q => q._op === 'UPSERT' && q.entity === entity);

function makeIndexer(getEpoch: Mock = vi.fn().mockRejectedValue(new Error('no epoch backend'))) {
  const client = { getEpoch, max_age_ms: 60000, network: 'preview' };
  return { indexer: new CardanoIndexer(client as never, {} as never), getEpoch };
}

beforeEach(() => {
  runs.length = 0;
  knownAssets = [];
  refTrail = null;
  blocksAtHeight = [];
  referencedBlocks = [];
  seqRangeRows = [];
  storedByHash = [];
  mockTx.run.mockClear();
});

describe('CardanoIndexer.indexBlockFull — bulk persistence', () => {
  it('accumulates rows across the block and issues ONE UPSERT per table', async () => {
    const { indexer } = makeIndexer();
    const txs = [
      tx('t1'.padEnd(64, '0'), {
        outputs: [{ address: 'addrA', amount: [{ unit: 'lovelace', quantity: '1000000' }], txHash: 't1'.padEnd(64, '0'), outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false }],
        metadata: [{ txHash: 't1'.padEnd(64, '0'), label: '721', json: '{}' }],
      }),
      tx('t2'.padEnd(64, '0'), {
        inputs: [{ address: 'addrA', amount: [], txHash: 't1'.padEnd(64, '0'), outputIndex: 0 }],
        outputs: [{ address: 'addrB', amount: [{ unit: 'lovelace', quantity: '900000' }], txHash: 't2'.padEnd(64, '0'), outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false }],
      }),
    ];

    await indexer.indexBlockFull(mockTx as never, blockData(), txs);

    // one bulk UPSERT per table
    expect(upsertsFor('Transactions')).toHaveLength(1);
    expect((upsertsFor('Transactions')[0].entries as unknown[]).length).toBe(2);
    expect(upsertsFor('TransactionInputs')).toHaveLength(1);
    expect(upsertsFor('TransactionOutputs')).toHaveLength(1);
    expect((upsertsFor('TransactionOutputs')[0].entries as unknown[]).length).toBe(2);
    expect(upsertsFor('TransactionOutputAssets')).toHaveLength(1);
    expect(upsertsFor('TransactionMetadata')).toHaveLength(1);
    expect(upsertsFor('Block')).toHaveLength(1);
    // block row carries the absolute slot (the crawler's reorg cut axis)
    expect(upsertsFor('Block')[0].entries).toMatchObject({ hash: 'blk'.padEnd(64, '9'), slot: 5000, height: 50 });
  });

  it('writes the redeemers of the block keyed by transaction, purpose and index', async () => {
    const { indexer } = makeIndexer();
    const redeemers = [{ purpose: 'spend', index: 0, data: 'd87980', mem: '1200', steps: '3400000', txHash: 'e'.repeat(64), outputIndex: 2, policyId: null }];
    await indexer.indexBlockFull(mockTx as never, blockData(), [tx('t1'.padEnd(64, '0'), { redeemers }), tx('t2'.padEnd(64, '0'), { index: 1, redeemers: [] })]);
    expect(upsertsFor('TransactionRedeemers')).toHaveLength(1);
    expect(upsertsFor('TransactionRedeemers')[0].entries).toEqual([{
      tx_hash: 't1'.padEnd(64, '0'), purpose: 'spend', redeemerIndex: 0, data: 'd87980', mem: 1200, steps: 3400000,
      spentTxHash: 'e'.repeat(64), spentOutputIndex: 2, policyId: null,
    }]);
  });

  it('writes the witness datums of the block keyed by transaction and hash', async () => {
    const { indexer } = makeIndexer();
    const datums = [{ hash: 'd'.repeat(64), cbor: 'd8799f182aff' }];
    await indexer.indexBlockFull(mockTx as never, blockData(), [tx('t1'.padEnd(64, '0'), { datums }), tx('t2'.padEnd(64, '0'), { index: 1, datums: [] })]);
    expect(upsertsFor('TransactionDatums')).toHaveLength(1);
    expect(upsertsFor('TransactionDatums')[0].entries).toEqual([{ tx_hash: 't1'.padEnd(64, '0'), dataHash: 'd'.repeat(64), datum: 'd8799f182aff' }]);
  });

  it('skips empty tables (no UPSERT with zero rows)', async () => {
    const { indexer } = makeIndexer();
    await indexer.indexBlockFull(mockTx as never, blockData({ txCount: 0 }), []);
    expect(upsertsFor('Transactions')).toHaveLength(0);
    expect(upsertsFor('TransactionInputs')).toHaveLength(0);
    expect(upsertsFor('Block')).toHaveLength(1); // block row is always written
  });
});

describe('CardanoIndexer.indexBlockFull — superseded rows at the same height', () => {
  const deletes = () => runs.filter(q => q._op === 'DELETE' && q.entity === 'Blocks');

  it('deletes other rows at the height that no transaction references', async () => {
    const { indexer } = makeIndexer();
    blocksAtHeight = ['stub'.padEnd(64, '0'), 'lazy'.padEnd(64, '0')];
    referencedBlocks = ['lazy'.padEnd(64, '0')];

    await indexer.indexBlockFull(mockTx as never, blockData(), []);

    const select = runs.find(q => q._op === 'SELECT.many' && q.entity === 'Blocks');
    expect(select?.where).toEqual({ height: 50, hash: { '!=': 'blk'.padEnd(64, '9') } });
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].where).toEqual({ hash: { in: ['stub'.padEnd(64, '0')] } });
  });

  it('checks for references only after the transactions of the block moved to it', async () => {
    const { indexer } = makeIndexer();
    blocksAtHeight = ['lazy'.padEnd(64, '0')];

    await indexer.indexBlockFull(mockTx as never, blockData(), [tx('t1'.padEnd(64, '0'))]);

    const txUpsert = runs.findIndex(q => q._op === 'UPSERT' && q.entity === 'Transactions');
    const referenceCheck = runs.findIndex(q => q._op === 'SELECT.distinct');
    expect(txUpsert).toBeGreaterThanOrEqual(0);
    expect(referenceCheck).toBeGreaterThan(txUpsert);
  });

  it('deletes nothing when the height holds no other row or every other row is referenced', async () => {
    const { indexer } = makeIndexer();
    await indexer.indexBlockFull(mockTx as never, blockData(), []);
    expect(runs.some(q => q._op === 'SELECT.distinct')).toBe(false);

    blocksAtHeight = ['lazy'.padEnd(64, '0')];
    referencedBlocks = ['lazy'.padEnd(64, '0')];
    await indexer.indexBlockFull(mockTx as never, blockData(), []);
    expect(deletes()).toHaveLength(0);
  });
});
describe('CardanoIndexer.indexBlockFull — txSeq keys', () => {
  const deletesOf = (entity: string) => runs.filter(q => q._op === 'DELETE' && q.entity === entity);

  it('keys input/output rows by slot * 65536 + txIndex', async () => {
    const { indexer } = makeIndexer();
    const t = tx('k1'.padEnd(64, '0'), {
      index: 3,
      outputs: [{ address: 'addrA', amount: [{ unit: 'lovelace', quantity: '1' }], txHash: 'k1'.padEnd(64, '0'), outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const seq = 5000 * 65536 + 3;
    expect(upsertsFor('Transactions')[0].entries).toEqual([expect.objectContaining({ hash: 'k1'.padEnd(64, '0'), txSeq: seq })]);
    expect(upsertsFor('TransactionOutputs')[0].entries).toEqual([expect.objectContaining({ txSeq: seq, outputIndex: 0 })]);
    expect(upsertsFor('TransactionOutputAssets')[0].entries).toEqual([expect.objectContaining({ output_txSeq: seq, output_outputIndex: 0 })]);
  });

  it('deletes a transaction of another fork that holds one of the keys of the block', async () => {
    const { indexer } = makeIndexer();
    const ours = 'k2'.padEnd(64, '0');
    seqRangeRows = [{ hash: ours, txSeq: String(5000 * 65536) }, { hash: 'fork'.padEnd(64, '0'), txSeq: String(5000 * 65536) }];

    await indexer.indexBlockFull(mockTx as never, blockData(), [tx(ours)]);

    const range = runs.find(q => q._op === 'SELECT.many' && q.entity === 'Transactions' && (q.where as { txSeq?: unknown }).txSeq);
    // the whole slot, so another fork's transaction at a higher index is found too
    expect(range?.where).toEqual({ txSeq: { between: 5000 * 65536, and: 5001 * 65536 - 1 } });
    expect(deletesOf('TransactionOutputs')[0].where).toEqual({ txSeq: { in: [String(5000 * 65536)] } });
    expect(deletesOf('Transactions')[0].where).toEqual({ hash: { in: ['fork'.padEnd(64, '0')] } });
  });

  it('deletes the rows of a transaction of this block that is stored at another position', async () => {
    const { indexer } = makeIndexer();
    const ours = 'k4'.padEnd(64, '0');
    storedByHash = [{ hash: ours, txSeq: String(4000 * 65536 + 3) }];

    await indexer.indexBlockFull(mockTx as never, blockData(), [tx(ours)]);

    expect(deletesOf('TransactionOutputs')[0].where).toEqual({ txSeq: { in: [String(4000 * 65536 + 3)] } });
    expect(deletesOf('Transactions')[0].where).toEqual({ hash: { in: [ours] } });
  });

  it('deletes nothing when the keys belong to the transactions of the block', async () => {
    const { indexer } = makeIndexer();
    const ours = 'k3'.padEnd(64, '0');
    seqRangeRows = [{ hash: ours, txSeq: String(5000 * 65536) }];

    await indexer.indexBlockFull(mockTx as never, blockData(), [tx(ours)]);

    expect(deletesOf('Transactions')).toHaveLength(0);
  });
});

// The crawler fetches the epoch before it opens the block transaction.
async function persist(indexer: CardanoIndexer, block: BlockData, txs: Transaction[]): Promise<void> {
  if (block.epoch != null) await indexer.prefetchCrawlEpoch(block.epoch);
  await indexer.indexBlockFull(mockTx as never, block, txs);
}

describe('CardanoIndexer.indexBlockFull — epoch memo', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls no backend inside the block transaction, also when the epoch was not prefetched', async () => {
    const getEpoch = vi.fn().mockResolvedValue({
      epoch: 7, start_time: 1, end_time: 2, first_block_time: 1, last_block_time: 2,
      block_count: 1, tx_count: 1, output: '0', fees: '0', active_stake: '0',
    });
    const { indexer } = makeIndexer(getEpoch);

    await indexer.indexBlockFull(mockTx as never, blockData({ epoch: 7 }), []);

    expect(getEpoch).not.toHaveBeenCalled();
    expect(upsertsFor('Block')).toHaveLength(1);
  });

  it('reuses the network snapshot and UPSERTs it until a block that wrote it has committed', async () => {
    const getEpoch = vi.fn().mockResolvedValue({
      epoch: 7, start_time: 1, end_time: 2, first_block_time: 1, last_block_time: 2,
      block_count: 1, tx_count: 1, output: '0', fees: '0', active_stake: '0',
    });
    const { indexer } = makeIndexer(getEpoch);

    await persist(indexer, blockData({ epoch: 7 }), []);
    await persist(indexer, blockData({ epoch: 7, hash: 'blk2'.padEnd(64, '9') }), []);
    expect(upsertsFor('Epoch')).toHaveLength(2); // nothing confirmed yet

    indexer.confirmBlockCommit();
    await persist(indexer, blockData({ epoch: 7, hash: 'blk3'.padEnd(64, '9') }), []);

    expect(getEpoch).toHaveBeenCalledTimes(1); // memoized — NOT one HTTP call per block
    expect(upsertsFor('Epoch')).toHaveLength(2); // committed row is not written again
  });

  it('final-refreshes the previous epoch when the epoch changes', async () => {
    const getEpoch = vi.fn(async (epoch: number) => ({
      epoch, start_time: 1, end_time: 2, first_block_time: 1, last_block_time: epoch === 7 ? 99 : 2,
      block_count: epoch === 7 ? 99 : 1, tx_count: 1, output: '0', fees: '0', active_stake: '0',
    }));
    const { indexer } = makeIndexer(getEpoch);

    await persist(indexer, blockData({ epoch: 7 }), []);
    await persist(indexer, blockData({ epoch: 8 }), []);

    expect(getEpoch.mock.calls.map(([epoch]) => epoch)).toEqual([7, 7, 8]);
    const persisted = upsertsFor('Epoch').at(-1)!.entries as Array<Record<string, unknown>>;
    expect(persisted).toEqual(expect.arrayContaining([
      expect.objectContaining({ epoch: 7, blockCount: 99, lastBlockTime: 99 }),
      expect.objectContaining({ epoch: 8 }),
    ]));
  });

  it('backs off a failing epoch fetch briefly, then retries it', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const getEpoch = vi.fn().mockRejectedValue(new Error('ogmios: only current epoch'));
    const { indexer } = makeIndexer(getEpoch);

    await persist(indexer, blockData({ epoch: 7 }), []);
    await persist(indexer, blockData({ epoch: 7, hash: 'blk2'.padEnd(64, '9') }), []);

    expect(getEpoch).toHaveBeenCalledTimes(1); // immediate retry is suppressed
    now += 30_001;
    await persist(indexer, blockData({ epoch: 7, hash: 'blk3'.padEnd(64, '9') }), []);
    expect(getEpoch).toHaveBeenCalledTimes(2);
    expect(upsertsFor('Block')).toHaveLength(3); // enrichment failure never blocks persist
  });

  it('refreshes a live epoch after the refresh interval', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const getEpoch = vi.fn().mockResolvedValue({
      epoch: 7, start_time: 1, end_time: 2, first_block_time: 1, last_block_time: 2,
      block_count: 1, tx_count: 1, output: '0', fees: '0', active_stake: '0',
    });
    const { indexer } = makeIndexer(getEpoch);

    await persist(indexer, blockData({ epoch: 7 }), []);
    now += 5 * 60 * 1000 + 1;
    await persist(indexer, blockData({ epoch: 7, hash: 'blk2'.padEnd(64, '9') }), []);

    expect(getEpoch).toHaveBeenCalledTimes(2);
  });

  it('retries the Epoch UPSERT after a later write rolls the transaction back', async () => {
    const getEpoch = vi.fn().mockResolvedValue({
      epoch: 7, start_time: 1, end_time: 2, first_block_time: 1, last_block_time: 2,
      block_count: 1, tx_count: 1, output: '0', fees: '0', active_stake: '0',
    });
    const { indexer } = makeIndexer(getEpoch);
    const failedWrites: Q[] = [];
    const failingTx = {
      run: vi.fn(async (q: Q) => {
        failedWrites.push(q);
        if (q._op === 'UPSERT' && q.entity === 'Block') throw new Error('rollback');
        return undefined;
      }),
    };

    await indexer.prefetchCrawlEpoch(7);
    await expect(indexer.indexBlockFull(failingTx as never, blockData({ epoch: 7 }), []))
      .rejects.toThrow('rollback');
    await persist(indexer, blockData({ epoch: 7 }), []);

    expect(failedWrites.filter(q => q._op === 'UPSERT' && q.entity === 'Epoch')).toHaveLength(1);
    expect(upsertsFor('Epoch')).toHaveLength(1);
    expect(upsertsFor('Block')).toHaveLength(1);
  });
});

describe('CardanoIndexer.resolveInputs (via indexBlockFull)', () => {
  it('backfills a bare-ref input from an output of the SAME block without touching the DB', async () => {
    const { indexer } = makeIndexer();
    const producer = tx('t1'.padEnd(64, '0'), {
      outputs: [{ address: 'addrSame', amount: [{ unit: 'lovelace', quantity: '5000000' }], txHash: 't1'.padEnd(64, '0'), outputIndex: 0, dataHash: null, inlineDatum: 'd87980', isCollateral: false }],
    });
    const spender = tx('t2'.padEnd(64, '0'), {
      index: 1,
      inputs: [{ address: '', amount: [], txHash: 't1'.padEnd(64, '0'), outputIndex: 0 }], // ogmios bare ref
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [producer, spender]);

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    const resolved = inputRows.find(r => r.txSeq === 5000 * 65536 + 1);
    expect(resolved!.address_address).toBe('addrSame');
    expect(resolved!.hasAddresses).toBe(true);
    expect(resolved!.utxoData_inlineDatum).toBe('d87980');
    // same-block resolution → no DB read for outputs
    expect(runs.filter(q => q._op === 'SELECT.many' && q.entity === 'TransactionOutputs')).toHaveLength(0);
  });

  it('backfills a bare-ref input from previously indexed outputs via a batched DB read', async () => {
    const { indexer } = makeIndexer();
    const spender = tx('t3'.padEnd(64, '0'), {
      inputs: [{ address: '', amount: [], txHash: 'prev'.padEnd(64, '0'), outputIndex: 0 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [spender]);

    const outputsRead = runs.filter(q => q._op === 'SELECT.many' && q.entity === 'TransactionOutputs');
    expect(outputsRead).toHaveLength(1);
    expect(outputsRead[0].where).toEqual({ txSeq: { in: [Number(PREV_SEQ)] } });

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    expect(inputRows[0].address_address).toBe('addrPrev');
    // the spent output's datum and reference-script hash come along
    expect(inputRows[0]).toMatchObject({ utxoData_inlineDatum: 'd87b80', utxoData_referenceScriptHash: 'ab'.repeat(28), utxoData_dataHash: null });
    // the spent output is stored: the input points at it and gets no copy of its assets
    expect(inputRows[0].spentTxSeq).toBe(Number(PREV_SEQ));
    expect(upsertsFor('TransactionInputAssetCopies')).toHaveLength(0);
  });

  it('reads no asset rows for an input that does not ask for its amount', async () => {
    const { indexer } = makeIndexer();
    const spender = tx('t3'.padEnd(64, '0'), { inputs: [{ address: '', amount: [], txHash: 'prev'.padEnd(64, '0'), outputIndex: 0 }] });

    await indexer.resolveInputs(mockTx as never, [spender], undefined, () => false);

    expect(spender.inputs[0]).toMatchObject({ address: 'addrPrev', inlineDatum: 'd87b80', amount: [] });
    expect(runs.filter(q => q._op === 'SELECT.many' && q.entity === 'TransactionOutputAssets')).toHaveLength(0);
  });

  it('names to the UTxO set lookup the transactions whose amounts are asked', async () => {
    const { indexer } = makeIndexer();
    const led = 'led'.padEnd(64, '0'), prev = 'prev'.padEnd(64, '0');
    const spender = tx('t3'.padEnd(64, '0'), {
      inputs: [{ address: '', amount: [], txHash: led, outputIndex: 0 }, { address: '', amount: [], txHash: prev, outputIndex: 0 }],
    });
    vi.mocked(readLedgerOutputs).mockClear();

    await indexer.resolveInputs(mockTx as never, [spender], { hashes: new Set(), rows: new Map(), assets: new Map() }, (input) => input.txHash === prev);

    expect(vi.mocked(readLedgerOutputs).mock.calls[0][3]).toEqual(new Set([prev]));
    // the ledger row answers the first input, its amount was not asked
    expect(spender.inputs[0]).toMatchObject({ address: 'addrLedger', amount: [] });
    expect(spender.inputs[1]).toMatchObject({ address: 'addrPrev', amount: [{ unit: 'lovelace', quantity: '7000000' }] });
  });

  it('points an input at an output of the same block', async () => {
    const { indexer } = makeIndexer();
    const creator = tx('t1'.padEnd(64, '0'), {
      outputs: [{ address: 'addrNew', amount: [{ unit: 'lovelace', quantity: '3000000' }], txHash: 't1'.padEnd(64, '0'), outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false }],
    });
    const spender = { ...tx('t2'.padEnd(64, '0'), { inputs: [{ address: '', amount: [], txHash: 't1'.padEnd(64, '0'), outputIndex: 0 }] }), index: 1 };

    await indexer.indexBlockFull(mockTx as never, blockData(), [creator, spender]);

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    const creatorSeq = (upsertsFor('Transactions')[0].entries as Array<Record<string, unknown>>)[0].txSeq;
    expect(inputRows[0]).toMatchObject({ address_address: 'addrNew', spentTxSeq: creatorSeq });
    expect(upsertsFor('TransactionInputAssetCopies')).toHaveLength(0);
  });

  it('keeps a copy of the assets of an input whose spent output is not stored', async () => {
    const { indexer } = makeIndexer();
    const resolved = tx('t6'.padEnd(64, '0'), {
      inputs: [{ address: 'addrKnown', amount: [{ unit: 'lovelace', quantity: '9' }], txHash: 'unknown'.padEnd(64, '0'), outputIndex: 2 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [resolved]);

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    expect(inputRows[0].spentTxSeq).toBeNull();
    expect(upsertsFor('TransactionInputAssetCopies')[0].entries).toMatchObject([{ unit: 'lovelace', asset_quantity: '9' }]);
  });

  it('leaves an unresolvable pre-start-point input with a NULL address FK (not empty string)', async () => {
    const { indexer } = makeIndexer();
    const spender = tx('t4'.padEnd(64, '0'), {
      inputs: [{ address: '', amount: [], txHash: 'unknown'.padEnd(64, '0'), outputIndex: 5 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [spender]);

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    expect(inputRows[0].address_address).toBeNull(); // '' would be a dangling Addresses FK
    expect(inputRows[0].hasAddresses).toBe(false);
  });

  it('reads no output data for inputs that already carry an address (Koios path)', async () => {
    const { indexer } = makeIndexer();
    const resolved = tx('t5'.padEnd(64, '0'), {
      inputs: [{ address: 'addrKnown', amount: [{ unit: 'lovelace', quantity: '1' }], txHash: 'x'.padEnd(64, '0'), outputIndex: 0 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [resolved]);

    // only the lookup whether the spent output is stored: one key read, no output or asset rows
    expect(runs.filter(q => q._op === 'SELECT.many' && ['TransactionOutputs', 'TransactionOutputAssets'].includes(q.entity))).toHaveLength(0);
    const spentLookups = runs.filter(q => q._op === 'SELECT.many' && q.entity === 'Transactions'
      && ((q.where as { hash?: { in: string[] } }).hash?.in ?? []).includes('x'.padEnd(64, '0')));
    expect(spentLookups).toHaveLength(1);
    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    expect(inputRows[0].address_address).toBe('addrKnown');
  });
});

describe('CardanoIndexer.applyDeposits (via indexBlockFull)', () => {
  /** Resolvable from the DB mock: prev#0 = addrPrev holding 7 ADA. */
  const spentIn = { address: '', amount: [], txHash: 'prev'.padEnd(64, '0'), outputIndex: 0 };
  const output = (quantity: string, hash: string) => ({
    address: 'addrOut', amount: [{ unit: 'lovelace', quantity }], txHash: hash, outputIndex: 0, dataHash: null, inlineDatum: null, isCollateral: false,
  });
  const depositOf = (hash: string) =>
    (upsertsFor('Transactions')[0].entries as Array<Record<string, unknown>>).find(r => r.hash === hash)!.deposit;

  it('derives an open deposit from inputs, withdrawals, outputs, fee and donation', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd1'.padEnd(64, '0');
    // 7 ADA in + 1 ADA withdrawn = 4.33 ADA out + 0.17 fee + 0.5 donated + 3 ADA deposit
    const registering = tx(hash, {
      deposit: null, treasuryDonation: '500000', inputs: [{ ...spentIn }], outputs: [output('4330000', hash)],
      withdrawals: [{ stakeAddress: 'stake_test1x', amount: '1000000' }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [registering]);

    expect(depositOf(hash)).toBe('3000000');
  });

  it('reports a refund as a negative deposit', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd2'.padEnd(64, '0');
    // 7 ADA in = 8.83 ADA out + 0.17 fee - 2 ADA refunded
    const deregistering = tx(hash, { deposit: null, inputs: [{ ...spentIn }], outputs: [output('8830000', hash)] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [deregistering]);

    expect(depositOf(hash)).toBe('-2000000');
  });

  describe('with a nested transaction', () => {
    const outer = 'da'.padEnd(64, '0'), nested = 'db'.padEnd(64, '0');
    // 7 ADA in = 1 + 4 ADA out + 0.17 fee + 0.5 paid into a reward account + 1.33 ADA deposit
    const batch = (over: { outer?: Partial<Transaction>; nested?: Partial<Transaction> } = {}) => [
      tx(outer, { inputs: [{ ...spentIn }], outputs: [output('1000000', outer)], ...over.outer }),
      tx(nested, { fee: '0', position: 1, parentTxHash: outer, outputs: [output('4000000', nested)], credits: [{ stakeAddress: 'stake_test1x', amount: '500000' }], ...over.nested }),
    ];

    it('derives the one open deposit over both', async () => {
      const { indexer } = makeIndexer();
      await indexer.indexBlockFull(mockTx as never, blockData(), batch({ nested: { deposit: null } }));
      expect(depositOf(nested)).toBe('1330000');
      expect(depositOf(outer)).toBe('0');
    });

    it('leaves two open deposits open', async () => {
      const { indexer } = makeIndexer();
      await indexer.indexBlockFull(mockTx as never, blockData(), batch({ outer: { deposit: null }, nested: { deposit: null } }));
      expect(depositOf(nested)).toBeNull();
      expect(depositOf(outer)).toBeNull();
    });
  });

  it('leaves the deposit open while a spent input is not indexed', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd3'.padEnd(64, '0');
    const open = tx(hash, {
      deposit: null, outputs: [output('1000000', hash)],
      inputs: [{ ...spentIn }, { address: '', amount: [], txHash: 'unknown'.padEnd(64, '0'), outputIndex: 5 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [open]);

    expect(depositOf(hash)).toBeNull();
  });

  it('keeps a deposit the source reported', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd4'.padEnd(64, '0');
    const reported = tx(hash, { deposit: '2000000', inputs: [{ ...spentIn }], outputs: [output('1000000', hash)] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [reported]);

    expect(depositOf(hash)).toBe('2000000');
  });
});

describe('CardanoIndexer.applyCollateralFees (via indexBlockFull)', () => {
  /** Collateral input resolvable from the DB mock: prev#0 = addrPrev holding 7 ADA. */
  const collateralIn = { address: '', amount: [], txHash: 'prev'.padEnd(64, '0'), outputIndex: 0, isCollateral: true };
  const collateralReturn = (quantity: string, hash: string) => ({
    address: 'addrReturn', amount: [{ unit: 'lovelace', quantity }],
    txHash: hash, outputIndex: 1, dataHash: null, inlineDatum: null, isCollateral: true,
  });
  const feeOf = (hash: string) =>
    (upsertsFor('Transactions')[0].entries as Array<Record<string, unknown>>).find(r => r.hash === hash)!.fee;
  const blockFees = () => (upsertsFor('Block')[0].entries as Record<string, unknown>).fees;

  it('charges collateral minus collateral return when the body declared no total_collateral', async () => {
    const { indexer } = makeIndexer();
    const hash = 'f1'.padEnd(64, '0');
    const failed = tx(hash, {
      spendsCollaterals: true, totalCollateral: null,
      inputs: [{ ...collateralIn }],
      outputs: [collateralReturn('2000000', hash)],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [failed]);

    expect(feeOf(hash)).toBe('5000000'); // 7 ADA collateral − 2 ADA returned, not the declared 170000
    expect(blockFees()).toBe('5000000'); // the block total follows the corrected fee
  });

  it('keeps the declared fee when a collateral input cannot be resolved', async () => {
    const { indexer } = makeIndexer();
    const hash = 'f2'.padEnd(64, '0');
    const failed = tx(hash, {
      spendsCollaterals: true, totalCollateral: null,
      // produced before the crawl start → no local output row, so the sum would be short
      inputs: [{ address: '', amount: [], txHash: 'unknown'.padEnd(64, '0'), outputIndex: 5, isCollateral: true }],
      outputs: [collateralReturn('2000000', hash)],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [failed]);

    expect(feeOf(hash)).toBe('170000');
    expect(blockFees()).toBe('340000'); // untouched — no correction happened
  });

  it('leaves a fee the mapper already settled from total_collateral alone', async () => {
    const { indexer } = makeIndexer();
    const hash = 'f3'.padEnd(64, '0');
    const failed = tx(hash, {
      fee: '3000000', spendsCollaterals: true, totalCollateral: '3000000',
      inputs: [{ ...collateralIn }],
      outputs: [collateralReturn('2000000', hash)],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [failed]);

    expect(feeOf(hash)).toBe('3000000'); // NOT re-derived as 5000000 from the resolved inputs
    expect(blockFees()).toBe('340000');
  });

  it('does not touch a successful transaction that merely declares collateral', async () => {
    const { indexer } = makeIndexer();
    const hash = 'f4'.padEnd(64, '0');
    const ok = tx(hash, {
      spendsCollaterals: false, totalCollateral: '3000000',
      inputs: [{ ...collateralIn }],
      outputs: [],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [ok]);

    expect(feeOf(hash)).toBe('170000');
    expect(blockFees()).toBe('340000');
  });

  it('leaves the Koios path alone (no phase-2 information at all)', async () => {
    const { indexer } = makeIndexer();
    const hash = 'f5'.padEnd(64, '0');
    const lazy = tx(hash, { inputs: [{ address: 'addrKnown', amount: [{ unit: 'lovelace', quantity: '7000000' }], txHash: 'x'.padEnd(64, '0'), outputIndex: 0, isCollateral: true }] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [lazy]);

    expect(feeOf(hash)).toBe('170000');
    expect(blockFees()).toBe('340000');
  });
});

// Mint/burn history (analytics coverage)

const POLICY = 'a1'.repeat(28);
const UNIT_A = `${POLICY}${Buffer.from('TOKA').toString('hex')}`;
const UNIT_B = `${POLICY}${Buffer.from('TOKB').toString('hex')}`;

/** Output line carrying native assets. */
const out = (txHash: string, index: number, amount: Array<{ unit: string; quantity: string }>, isCollateral = false) => ({
  address: 'addrOut', amount, txHash, outputIndex: index, dataHash: null, inlineDatum: null, isCollateral,
});

const historyRows = () => (upsertsFor('AssetHistory')[0]?.entries ?? []) as Array<Record<string, unknown>>;

describe('CardanoIndexer.indexBlockFull — mint/burn history', () => {
  it("takes the ledger's own mint field when the backend reports one", async () => {
    const { indexer } = makeIndexer();
    const hash = 'm1'.padEnd(64, '0');
    const minted = tx(hash, {
      // the delta would say something else — the native field must win
      mint: [{ unit: UNIT_A, quantity: '1000' }, { unit: UNIT_B, quantity: '-25' }],
      outputs: [out(hash, 0, [{ unit: 'lovelace', quantity: '2000000' }, { unit: UNIT_A, quantity: '999' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [minted]);

    expect(historyRows()).toEqual(expect.arrayContaining([
      expect.objectContaining({ unit: UNIT_A, txHash: hash, action: 'mint', quantity: '1000' }),
      expect.objectContaining({ unit: UNIT_B, txHash: hash, action: 'burn', quantity: '25' }),
    ]));
    // blockTime/blockHeight come from the block the crawler already holds
    expect(historyRows()[0]).toMatchObject({ blockTime: 1700000000, blockHeight: 50 });
  });

  it('derives the delta from outputs minus inputs when the backend has no mint field', async () => {
    const { indexer } = makeIndexer();
    const hash = 'm2'.padEnd(64, '0');
    const derived = tx(hash, {
      inputs: [{ address: 'addrIn', amount: [{ unit: UNIT_A, quantity: '400' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 }],
      outputs: [out(hash, 0, [{ unit: 'lovelace', quantity: '2000000' }, { unit: UNIT_A, quantity: '700' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [derived]);

    expect(historyRows()).toEqual([
      expect.objectContaining({ unit: UNIT_A, action: 'mint', quantity: '300' }),
    ]);
  });

  it('records a burn when the delta is negative, and nothing when assets only move', async () => {
    const { indexer } = makeIndexer();
    const burn = tx('m3'.padEnd(64, '0'), {
      inputs: [{ address: 'addrIn', amount: [{ unit: UNIT_A, quantity: '400' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 }],
      outputs: [out('m3'.padEnd(64, '0'), 0, [{ unit: UNIT_A, quantity: '100' }])],
    });
    const move = tx('m4'.padEnd(64, '0'), {
      inputs: [{ address: 'addrIn', amount: [{ unit: UNIT_B, quantity: '5' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 1 }],
      outputs: [out('m4'.padEnd(64, '0'), 0, [{ unit: UNIT_B, quantity: '5' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [burn, move]);

    expect(historyRows()).toEqual([
      expect.objectContaining({ unit: UNIT_A, txHash: 'm3'.padEnd(64, '0'), action: 'burn', quantity: '300' }),
    ]);
  });

  // The two exclusions below only bite on the delta path (no mint field), where
  // collateral/reference inputs arrive with these flags on the TxInputLine.
  it('ignores collateral declared by a transaction whose script phase succeeded', async () => {
    const { indexer } = makeIndexer();
    const hash = 'm8'.padEnd(64, '0');
    const withCollateral = tx(hash, {
      inputs: [
        { address: 'addrIn', amount: [{ unit: UNIT_A, quantity: '100' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 },
        { address: 'addrColl', amount: [{ unit: UNIT_A, quantity: '40' }], txHash: 'coll'.padEnd(64, '0'), outputIndex: 0, isCollateral: true },
      ],
      outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '100' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [withCollateral]);

    // the collateral was never consumed — counting it would report a phantom 40 burn
    expect(historyRows()).toHaveLength(0);
  });

  it('ignores reference inputs — they are read, never consumed', async () => {
    const { indexer } = makeIndexer();
    const hash = 'm5'.padEnd(64, '0');
    const withRef = tx(hash, {
      inputs: [
        { address: 'addrIn', amount: [{ unit: UNIT_A, quantity: '100' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 },
        { address: 'addrRef', amount: [{ unit: UNIT_A, quantity: '900' }], txHash: 'ref'.padEnd(64, '0'), outputIndex: 0, isReference: true },
      ],
      outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '100' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [withRef]);

    // counting the reference input would have reported a 900 burn
    expect(historyRows()).toHaveLength(0);
  });

  it('records nothing for a phase-2 failure — the ledger applies no mint', async () => {
    const { indexer } = makeIndexer();
    const hash = 'm6'.padEnd(64, '0');
    const failed = tx(hash, {
      spendsCollaterals: true,
      inputs: [{ address: 'addrColl', amount: [{ unit: UNIT_A, quantity: '50' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0, isCollateral: true }],
      outputs: [out(hash, 1, [{ unit: 'lovelace', quantity: '1000000' }], true)],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [failed]);

    expect(historyRows()).toHaveLength(0);
  });

  it('skips a transaction whose consumed input could not be resolved', async () => {
    const { indexer } = makeIndexer();
    const hash = 'm7'.padEnd(64, '0');
    const unresolved = tx(hash, {
      // chain-sync bare reference to an output created before the crawl start:
      // resolveInputs() finds nothing locally, so address stays empty
      inputs: [{ address: '', amount: [], txHash: 'old'.padEnd(64, '0'), outputIndex: 3 }],
      outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '777' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [unresolved]);

    // a 777 "mint" here would be an artefact of the missing input, not a fact
    expect(historyRows()).toHaveLength(0);
  });

  describe('a transaction with a nested one, from a backend without the mint field', () => {
    const outer = 'm9'.padEnd(64, '0'), nested = 'ma'.padEnd(64, '0');
    // the nested one hands 40 of UNIT_A to the outer one, whose outputs hold `kept` of it
    const batch = (kept: string) => [
      tx(outer, { outputs: [out(outer, 0, [{ unit: UNIT_A, quantity: kept }])] }),
      tx(nested, {
        position: 1, parentTxHash: outer,
        inputs: [{ address: 'addrIn', amount: [{ unit: UNIT_A, quantity: '40' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 }],
      }),
    ];

    it('records no mint and burn when assets only move between them', async () => {
      const { indexer } = makeIndexer();
      await indexer.indexBlockFull(mockTx as never, blockData(), batch('40'));
      expect(historyRows()).toHaveLength(0);
    });

    it('records nothing when it cannot tell which of them minted', async () => {
      const { indexer } = makeIndexer();
      await indexer.indexBlockFull(mockTx as never, blockData(), batch('100'));
      expect(historyRows()).toHaveLength(0);
    });
  });

  it('writes no AssetHistory statement at all when the block mints nothing', async () => {
    const { indexer } = makeIndexer();
    await indexer.indexBlockFull(mockTx as never, blockData({ txCount: 0 }), []);
    expect(upsertsFor('AssetHistory')).toHaveLength(0);
  });
});

// Asset catalogue (bare rows)

const assetWrites = () => upsertsFor('AssetsTable');
const assetSelects = () => runs.filter(q => q._op === 'SELECT.many' && q.entity === 'AssetsTable');

describe('CardanoIndexer.indexBlockFull — asset catalogue', () => {
  it('writes a bare row for every unseen unit, with fingerprint and decoded name', async () => {
    const { indexer } = makeIndexer();
    const hash = 'c1'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: 'lovelace', quantity: '1' }, { unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const rows = assetWrites()[0].entries as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1); // lovelace is not a catalogue entry
    expect(rows[0]).toMatchObject({ unit: UNIT_A, policyId: POLICY, assetName: 'TOKA' });
    expect(rows[0].fingerprint).toMatch(/^asset1/);
    // born expired at the fixed sentinel, so the lazy path still treats the first keyed
    // read as a miss AND no mapAsset() slice can ever share the (validFrom, unit) key
    expect(rows[0].validFrom).toBe(BARE_ASSET_STAMP);
    expect(rows[0].validTo).toBe(BARE_ASSET_STAMP);
  });

  it('never rewrites a unit the table already holds — an enriched row must survive', async () => {
    const { indexer } = makeIndexer();
    knownAssets = [UNIT_A];
    const hash = 'c2'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(assetWrites()).toHaveLength(0);
  });

  it('memoizes a unit it has written, so the next block costs no SELECT', async () => {
    const { indexer } = makeIndexer();
    const t1 = tx('c3'.padEnd(64, '0'), { outputs: [out('c3'.padEnd(64, '0'), 0, [{ unit: UNIT_A, quantity: '5' }])] });
    const t2 = tx('c4'.padEnd(64, '0'), { outputs: [out('c4'.padEnd(64, '0'), 0, [{ unit: UNIT_A, quantity: '6' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t1]);
    indexer.confirmBlockCommit();
    const selectsAfterFirst = assetSelects().length;
    await indexer.indexBlockFull(mockTx as never, blockData({ hash: 'blk2'.padEnd(64, '9') }), [t2]);

    expect(assetSelects()).toHaveLength(selectsAfterFirst);
    expect(assetWrites()).toHaveLength(1);
  });

  it('writes the unit again when the block that wrote it was rolled back', async () => {
    const { indexer } = makeIndexer();
    const t1 = tx('c6'.padEnd(64, '0'), { outputs: [out('c6'.padEnd(64, '0'), 0, [{ unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t1]);
    // no confirmBlockCommit: the transaction rolled back, the retry must not trust the memo
    await indexer.indexBlockFull(mockTx as never, blockData(), [t1]);

    expect(assetWrites()).toHaveLength(2);
  });

  it('catalogues units seen on the input side too', async () => {
    const { indexer } = makeIndexer();
    const hash = 'c5'.padEnd(64, '0');
    const t = tx(hash, {
      inputs: [{ address: 'addrIn', amount: [{ unit: UNIT_B, quantity: '3' }], txHash: 'src'.padEnd(64, '0'), outputIndex: 0 }],
      outputs: [out(hash, 0, [{ unit: UNIT_B, quantity: '3' }])],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const rows = assetWrites()[0].entries as Array<Record<string, unknown>>;
    expect(rows.map(r => r.unit)).toEqual([UNIT_B]);
  });

  it('writes nothing when the catalogue is switched off', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off' });
    const hash = 'c6'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(assetWrites()).toHaveLength(0);
    expect(assetSelects()).toHaveLength(0);
  });

  it('writes no mint rows when mint/burn coverage is switched off', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: false, assetCatalogue: 'bare' });
    const hash = 'c7'.padEnd(64, '0');
    const t = tx(hash, { mint: [{ unit: UNIT_A, quantity: '10' }], outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '10' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(upsertsFor('AssetHistory')).toHaveLength(0);
    expect(assetWrites()).toHaveLength(1); // catalogue is independent of it
  });
});

// CIP-68 decimals: reference datums in the block, and the stored trail for new catalogue rows

const REF_NAME = Buffer.from('INDY').toString('hex');
const REF_UNIT = POLICY + CIP68_LABEL.reference + REF_NAME;
const FT_UNIT = POLICY + CIP68_LABEL.ft + REF_NAME;
const RFT_UNIT = POLICY + CIP68_LABEL.rft + REF_NAME;
const referenceDatum = (decimals: number) => Buffer.from(dataToCbor(new DataConstr(0, [
  new DataMap([new DataPair(new DataB(Buffer.from('decimals').toString('hex')), new DataI(decimals))]), new DataI(1),
])) as unknown as Uint8Array).toString('hex');
const decimalsUpdates = () => runs.filter(q => q._op === 'UPDATE' && q.entity === 'AssetsTable');

describe('CardanoIndexer.indexBlockFull — CIP-68 decimals', () => {
  it('writes the decimals of a reference-NFT datum to the label-333 and label-444 units', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd1'.padEnd(64, '0');
    const t = tx(hash, { outputs: [{ ...out(hash, 0, [{ unit: REF_UNIT, quantity: '1' }]), inlineDatum: referenceDatum(6) }] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(decimalsUpdates().map(q => [q.set, q.where])).toEqual([
      [{ decimals: 6 }, { unit: FT_UNIT }], [{ decimals: 6 }, { unit: RFT_UNIT }],
    ]);
  });

  it('resolves a datum given by hash from the witness datums of the transaction', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd2'.padEnd(64, '0');
    const dataHash = 'e'.repeat(64);
    const t = tx(hash, {
      outputs: [{ ...out(hash, 0, [{ unit: REF_UNIT, quantity: '1' }]), dataHash }],
      datums: [{ hash: dataHash, cbor: referenceDatum(2) }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(decimalsUpdates().map(q => q.set)).toEqual([{ decimals: 2 }, { decimals: 2 }]);
  });

  it('gives a new catalogue row of a label-333 unit its decimals from the stored reference trail', async () => {
    const { indexer } = makeIndexer();
    refTrail = {
      AssetHistory: { txHash: 'mint'.padEnd(64, '0') },
      Transactions: { txSeq: '7' },
      TransactionOutputAssets: { output_outputIndex: 0 },
      TransactionOutputs: { utxo_inlineDatum: referenceDatum(4), utxo_dataHash: null },
    };
    const hash = 'd3'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: FT_UNIT, quantity: '500' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const rows = assetWrites()[0].entries as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ unit: FT_UNIT, decimals: 4 })]);
    expect(decimalsUpdates()).toHaveLength(0);
  });

  it('leaves decimals null and makes no lookup for a unit without a CIP-68 label', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd4'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const rows = assetWrites()[0].entries as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ unit: UNIT_A, decimals: null });
    expect(runs.filter(q => q._op === 'SELECT.one')).toHaveLength(0);
  });
});

// Crawler-fed ledger state: outpoint on inputs, certificates, withdrawals
describe('CardanoIndexer.reconcileRolledBackAssets', () => {
  it('drops by key the bare rows a block after the fork wrote, and recomputes CIP-68 decimals', async () => {
    const { indexer } = makeIndexer();
    const GONE = 'f'.repeat(56) + '676f6e65';

    await indexer.reconcileRolledBackAssets(mockTx as never, [REF_UNIT, GONE], 500);

    const deleted = runs.filter(q => q._op === 'DELETE' && q.entity === 'AssetsTable');
    // validFrom and unit are the key, so the delete never reads the output assets
    expect(deleted.map(q => q.where)).toEqual([{ validFrom: BARE_ASSET_STAMP, unit: { in: [REF_UNIT, GONE] }, firstSeenSlot: { '>': 500 } }]);
    expect(runs.filter(q => String(q.entity).endsWith('TransactionOutputAssets'))).toHaveLength(0);
    // no reference datum is stored any more, so both tokens fall back to the registry value
    expect(decimalsUpdates().map(q => q.where)).toEqual([{ unit: FT_UNIT }, { unit: RFT_UNIT }]);
  });

  it('stamps a new bare row with the slot of its block', async () => {
    const { indexer } = makeIndexer();
    const hash = 'd5'.padEnd(64, '0');
    const t = tx(hash, { outputs: [out(hash, 0, [{ unit: UNIT_A, quantity: '5' }])] });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    const rows = assetWrites()[0].entries as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ unit: UNIT_A, firstSeenSlot: blockData().slot });
  });
});

describe('CardanoIndexer.indexBlockFull — outpoint, certificates, withdrawals', () => {
  const STAKE = 'stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn';
  const POOL = 'pool1knap9hldvhww0fjqew26sxkfjpj3c8tp8uuj7j3729lzqn9x70r';
  const withCerts = (hash: string): Transaction => tx(hash, {
    certificates: [
      { certIndex: 0, kind: 'stake_registration', stakeAddress: STAKE, deposit: '2000000' },
      { certIndex: 1, kind: 'pool_delegation', stakeAddress: STAKE, poolId: POOL },
      { certIndex: 1, kind: 'vote_delegation', stakeAddress: STAKE, drepId: 'drep_always_abstain' },
    ],
    withdrawals: [{ stakeAddress: STAKE, amount: '123456' }],
  });

  it('persists the consumed outpoint on every input row — no knob, no network', async () => {
    const { indexer } = makeIndexer();
    const t = tx('t9'.padEnd(64, '0'), {
      inputs: [{ address: 'addrA', amount: [], txHash: 'prev'.padEnd(64, '0'), outputIndex: 3 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData(), [t]);

    expect(upsertsFor('TransactionInputs')[0].entries).toEqual([
      expect.objectContaining({ txSeq: 5000 * 65536, inputIndex: 0, spentTxHash: 'prev'.padEnd(64, '0'), spentOutputIndex: 3 }),
    ]);
  });

  it('writes nothing for certificates/withdrawals by default (opt-in knob)', async () => {
    const { indexer } = makeIndexer();

    await indexer.indexBlockFull(mockTx as never, blockData(), [withCerts('c1'.padEnd(64, '0'))]);

    expect(upsertsFor('TransactionCertificates')).toHaveLength(0);
    expect(upsertsFor('TransactionWithdrawals')).toHaveLength(0);
  });

  it('writes one row per (tx, certIndex, kind) and one per withdrawal when enabled', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', certificates: true });
    const hash = 'c2'.padEnd(64, '0');

    await indexer.indexBlockFull(mockTx as never, blockData(), [withCerts(hash)]);

    expect(upsertsFor('TransactionCertificates')).toHaveLength(1);
    expect(upsertsFor('TransactionCertificates')[0].entries).toEqual([
      { tx_hash: hash, certIndex: 0, kind: 'stake_registration', stakeAddress: STAKE, poolId: null, drepId: null, deposit: '2000000', epoch: null },
      { tx_hash: hash, certIndex: 1, kind: 'pool_delegation', stakeAddress: STAKE, poolId: POOL, drepId: null, deposit: null, epoch: null },
      { tx_hash: hash, certIndex: 1, kind: 'vote_delegation', stakeAddress: STAKE, poolId: null, drepId: 'drep_always_abstain', deposit: null, epoch: null },
    ]);
    expect(upsertsFor('TransactionWithdrawals')[0].entries).toEqual([
      { tx_hash: hash, stakeAddress: STAKE, lovelace: '123456' },
    ]);
  });

  it('writes payments into reward accounts with the certificates, and none without the knob', async () => {
    const paying = () => tx('c4'.padEnd(64, '0'), { certificates: [], withdrawals: [], credits: [{ stakeAddress: STAKE, amount: '5000000' }] });
    const off = makeIndexer().indexer;
    await off.indexBlockFull(mockTx as never, blockData(), [paying()]);
    expect(upsertsFor('TransactionCredits')).toHaveLength(0);

    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', certificates: true });
    await indexer.indexBlockFull(mockTx as never, blockData(), [paying()]);
    expect(upsertsFor('TransactionCredits')[0].entries).toEqual([{ tx_hash: 'c4'.padEnd(64, '0'), stakeAddress: STAKE, lovelace: '5000000' }]);
  });

  it('issues no statement for a block whose transactions carry none ([] = known empty)', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', certificates: true });

    await indexer.indexBlockFull(mockTx as never, blockData(), [tx('c3'.padEnd(64, '0'), { certificates: [], withdrawals: [] })]);

    expect(upsertsFor('TransactionCertificates')).toHaveLength(0);
    expect(upsertsFor('TransactionWithdrawals')).toHaveLength(0);
  });
});

// Crawler-fed UTxO set: the indexer applies a block only past the anchor
describe('CardanoIndexer.indexBlockFull — ledger state gating', () => {
  const ledger = () => (applyBlockToLedger as unknown as Mock);
  beforeEach(() => {
    ledger().mockClear(); (setUtxoSetState as unknown as Mock).mockClear(); (readCursor as unknown as Mock).mockClear();
    cursorRow = { lastSlot: 5000, lastBlockHash: 'h', utxoSet: { appliedSlot: null } };
  });

  it('does nothing when the mode is off, even with an anchor', async () => {
    const { indexer } = makeIndexer();
    indexer.setUtxoAnchor({ slot: 100, hash: 'h' });
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5000 }), [tx('l1'.padEnd(64, '0'))]);
    expect(ledger()).not.toHaveBeenCalled();
    expect(indexer.getUtxoAnchor()).toBeNull(); // no anchor reported while the mode is off
  });

  it('does nothing when the mode is on but no snapshot anchor exists', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5000 }), [tx('l2'.padEnd(64, '0'))]);
    expect(ledger()).not.toHaveBeenCalled();
  });

  it('applies blocks strictly after the anchor, in the same transaction', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'h' });
    expect(indexer.getUtxoAnchor()).toEqual({ slot: 5000, hash: 'h' });

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5000 }), [tx('l3'.padEnd(64, '0'))]);
    expect(ledger()).not.toHaveBeenCalled(); // the anchor block itself is already in the snapshot

    const txs = [tx('l4'.padEnd(64, '0'))];
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), txs);
    expect(ledger()).toHaveBeenCalledTimes(1);
    expect(ledger().mock.calls[0][0]).toBe(mockTx);
    expect(ledger().mock.calls[0][1]).toMatchObject({ slot: 5001 });
    expect(ledger().mock.calls[0][2]).toBe(txs);
    // the cursor was the anchor when the first block past it arrived — verified, no invalidation
    expect(setUtxoSetState).not.toHaveBeenCalled();
    indexer.confirmBlockCommit();
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5002 }), txs);
    // verified once per anchor (the crawl epoch totals read the cursor outside the block transaction)
    expect((readCursor as unknown as Mock).mock.calls.filter(c => c[0] === mockTx)).toHaveLength(1);
  });

  it('verifies the anchor again when the transaction that verified it rolled back', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'h' });
    const txs = [tx('l9'.padEnd(64, '0'))];

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), txs);
    // no confirmBlockCommit: rolled back, the retry must check the cursor again
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), txs);

    expect((readCursor as unknown as Mock).mock.calls.filter(c => c[0] === mockTx)).toHaveLength(2);
    expect(ledger()).toHaveBeenCalledTimes(2);
  });

  it('resolves bare inputs from the UTxO set and hands the same lookup to the ledger apply', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'h' });
    const spender = tx('l8'.padEnd(64, '0'), {
      inputs: [{ address: '', amount: [], txHash: 'led'.padEnd(64, '0'), outputIndex: 0 }],
    });

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), [spender]);

    const inputRows = upsertsFor('TransactionInputs')[0].entries as Array<Record<string, unknown>>;
    expect(inputRows[0].address_address).toBe('addrLedger');
    expect(runs.filter(q => q._op === 'SELECT.many' && q.entity === 'TransactionOutputs')).toHaveLength(0);
    const lookup = ledger().mock.calls[0][3] as { rows: Map<string, unknown> };
    expect(lookup.rows.has(`${'led'.padEnd(64, '0')}#0`)).toBe(true);
  });

  it('accepts the anchor at the configured start block (bootstrap: cursor set, no Blocks row yet)', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'H' }); // hash case must not matter
    cursorRow = { lastSlot: 5000, lastBlockHash: 'h', utxoSet: { appliedSlot: null } };

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), [tx('l7'.padEnd(64, '0'))]);

    expect(ledger()).toHaveBeenCalledTimes(1);
    expect(setUtxoSetState).not.toHaveBeenCalled();
  });

  it('invalidates the set instead of applying when the cursor is not the anchor (snapshot on a dropped fork)', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'h' });
    cursorRow = { lastSlot: 5000, lastBlockHash: 'other', utxoSet: { appliedSlot: null } };

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), [tx('l5'.padEnd(64, '0'))]);

    expect(ledger()).not.toHaveBeenCalled();
    expect(setUtxoSetState).toHaveBeenCalledWith(mockTx, expect.objectContaining({ status: 'invalid', error: expect.stringContaining('not the block the crawler followed') }));
    // pending until the crawler confirms the commit: no anchor reported (no progress marker),
    // a retry of the block re-writes the verdict instead of re-verifying or applying
    expect(indexer.getUtxoAnchor()).toBeNull();
    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 5001 }), [tx('l5'.padEnd(64, '0'))]);
    expect(ledger()).not.toHaveBeenCalled();
    expect(setUtxoSetState).toHaveBeenCalledTimes(2);
    expect((readCursor as unknown as Mock).mock.calls.filter(c => c[0] === mockTx)).toHaveLength(1);
    expect(indexer.takeLedgerInvalidation()).toMatch(/not the block the crawler followed/);
    expect(indexer.takeLedgerInvalidation()).toBeNull(); // handed out once
  });

  it('skips the check after a restart once a block has been applied (utxoAppliedSlot set)', async () => {
    const { indexer } = makeIndexer();
    indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'off', utxoSet: true });
    indexer.setUtxoAnchor({ slot: 5000, hash: 'h' });
    cursorRow = { lastSlot: 7000, lastBlockHash: 'far-ahead', utxoSet: { appliedSlot: 7000 } };

    await indexer.indexBlockFull(mockTx as never, blockData({ slot: 7001 }), [tx('l6'.padEnd(64, '0'))]);

    expect(ledger()).toHaveBeenCalledTimes(1);
    expect(setUtxoSetState).not.toHaveBeenCalled();
  });
});
