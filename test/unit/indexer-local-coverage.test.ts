/**
 * CardanoIndexer: values answered from crawled data while a live crawler is at the tip —
 * pool block counts from Blocks, controlled amount from LedgerAccounts, circulating supply
 * from LedgerAddresses — and the epoch snapshot writes. String entity proxies, real mappers.
 */

type Q = { _op: string; entity: string; columns?: string; where?: Record<string, unknown>; entries?: unknown };
const runs: Q[] = [];
let blockCounts: { sinceEpochStart: number; total: number } = { sinceEpochStart: 0, total: 0 };
let ledgerControlled: unknown = undefined;
/** What the epoch aggregate over crawled Blocks returns (cds.db.run). */
let epochTotals: Record<string, unknown> | undefined;
const dbRuns: Q[] = [];
/** Crawled blocks per pool for the snapshot's grouped count (cds.db.run with groupBy). */
let blocksByPool: Array<{ slotLeader: string; n: number | string }> = [];
/** Pool rows of the previous epoch's Ogmios snapshot (cds.db.run on PoolEpochSnapshots). */
let previousLive: Array<{ poolId: string; liveStake: string }> = [];
/** Last stored block before the snapshot epoch (cds.db.run on Blocks, newest first). */
let boundaryBlock: { slot: number; hash: string } | undefined;

/** Per-test answers for queries the default dispatch does not cover (undefined = fall through). */
let answer: ((q: Q) => unknown) | null = null;

const mockTx = {
  run: vi.fn(async (q: Q) => {
    runs.push(q);
    const custom = answer?.(q);
    if (custom !== undefined) return custom;
    if (q._op === 'SELECT.one' && q.entity === 'Blocks') {
      const slot = (q.where?.slot as { '>=': number })['>='];
      return { n: slot === 0 ? blockCounts.total : blockCounts.sinceEpochStart };
    }
    if (q._op === 'SELECT.one' && q.entity === 'LedgerAccounts') return ledgerControlled === undefined ? undefined : { controlledAmount: ledgerControlled };
    return undefined;
  }),
};

vi.mock('@sap/cds', () => {
  const one = (entity: string) => ({
    columns: (columns: string) => {
      const q: Q = { _op: 'SELECT.one', entity, columns };
      return Object.assign(q, {
        where: (where: Record<string, unknown>) => ({
          ...q, where, SELECT: {} as { orderBy?: unknown },
          groupBy: (by: string) => ({ ...q, where, groupBy: by }),
          orderBy: (orderBy: string) => ({ ...q, where, orderBy }),
        }),
      });
    },
    where: (where: Record<string, unknown>) => ({ _op: 'SELECT.one', entity, where }),
  });
  // SELECT.many: tagged so the dispatch can tell it from SELECT.one; orderBy/limit are recorded
  const many = (entity: string) => {
    const finish = (q: Record<string, unknown>) => ({
      ...q,
      SELECT: {} as { orderBy?: unknown },
      orderBy: (orderBy: string) => ({ ...q, orderBy, limit: (limit: number) => ({ ...q, orderBy, limit }) }),
      // a query whose order carries a NULLS placement sets SELECT.orderBy itself
      limit: (limit: number) => ({ ...q, limit, SELECT: {} as { orderBy?: unknown } }),
      groupBy: (groupBy: string) => ({ ...q, groupBy }),
    });
    return {
      columns: (...columns: string[]) => ({
        where: (where: Record<string, unknown>) => finish({ _op: 'SELECT.many', entity, columns: columns.join(','), where }),
      }),
      where: (where: Record<string, unknown>) => finish({ _op: 'SELECT.many', entity, where }),
    };
  };
  const cdsMock = {
    db: {
      run: vi.fn(async (q: Q & { groupBy?: string }) => {
        dbRuns.push(q);
        if (typeof q.groupBy === 'string') return blocksByPool;
        if (q.entity === 'PoolEpochSnapshots') return previousLive;
        if (q.entity === 'BlocksTable') return boundaryBlock;
        return q.entity === 'Blocks' ? epochTotals : undefined;
      }),
    },
    tx: async (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
    log: vi.fn(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })),
    ql: {
      UPSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'UPSERT', entity, entries }) }) },
      INSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'INSERT', entity, entries }) }) },
      UPDATE: { entity: (entity: string) => ({ set: () => ({ where: () => ({ _op: 'UPDATE', entity }) }) }) },
      DELETE: { from: (entity: string) => ({ where: (where: unknown) => ({ _op: 'DELETE', entity, where }) }) },
      SELECT: { one: { from: one }, from: many },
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
  EpochLedgerSnapshots: 'EpochLedgerSnapshots',
  Account: 'Account', Drep: 'Drep', Pool: 'Pool', Asset: 'Asset', Address: 'Address',
  LedgerProtocolParameter: 'LedgerProtocolParameter', AddressTransactions: 'AddressTransactions',
  TransactionCertificates: 'TransactionCertificates', TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  LedgerAddresses: 'LedgerAddresses', LedgerAccounts: 'LedgerAccounts',
}));
/** Stored supply sums (asset-supply module); height null = not computed. */
let supplyHeight: number | null = 100;
let supplySums: { unit: string; totalSupply: string; mintOrBurnCount: number } | undefined;
vi.mock('../../srv/blockchain/asset-supply', () => ({
  applyBlockAssetSupply: vi.fn(async () => undefined),
  assetSupplyHeight: vi.fn(async () => supplyHeight),
  readAssetSupply: vi.fn(async () => supplySums),
}));
vi.mock('#cds-models/odatano/cardano', () => ({
  // the account row is written to the table, under the name the assertions use
  Accounts: 'Accounts',
  Assets: 'AssetsTable', Transactions: 'Transactions', LedgerUTxOs: 'LedgerUTxOs', LedgerUTxOAssets: 'LedgerUTxOAssets',
  Blocks: 'BlocksTable', EpochParameters: 'EpochParameters', EpochStakeDistributions: 'EpochStakeDistributions', EpochPoolStakes: 'EpochPoolStakes',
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

let cursor: Record<string, unknown> | null = null;
let leaseActive = true;
const fetchPoolMetadata = vi.fn();
vi.mock('../../srv/blockchain/pool-metadata', () => ({ fetchPoolMetadata: (...args: unknown[]) => fetchPoolMetadata(...args) }));

vi.mock('../../srv/blockchain/crawler/sync-state', () => ({
  setUtxoSetState: vi.fn(async () => undefined),
  readCursor: vi.fn(async () => cursor),
  isCrawlerLeaseActive: vi.fn(() => leaseActive),
}));

import { CardanoIndexer } from '../../srv/blockchain/cardano-indexer';
import { NotFoundError, ProviderUnavailableError } from '../../srv/utils/errors';
import type { AccountData } from '../../srv/utils/types';

const POOL = 'pool1p0mrcmu9qn0x6nk4eunj0p8qy3tryv370a96u9su2l6jwkytnru';
// preview: 86 400 slots per epoch, so slot 123 744 027 lies in epoch 1432 starting at 123 724 800
const TIP_SLOT = 123_744_027;
const EPOCH_START = 123_724_800;

const synced = (over: Record<string, unknown> = {}) => ({
  syncStatus: 'synced', startSlot: 0, lastSlot: TIP_SLOT, utxoSet: { status: 'active' }, ...over,
});

function makeIndexer() {
  const client = {
    network: 'preview',
    max_age_ms: 60_000,
    // a provider is configured unless a test says otherwise
    hasBackendFor: vi.fn((_method: string) => true),
    getPool: vi.fn(async () => ({
      poolId: POOL, vrfKeyHash: 'v', blocksMinted: 5, blocksEpoch: null, liveStake: '1', liveSize: 0,
      liveSaturation: 0, liveDelegators: 0, activeStake: '0', activeSize: 0, pledge: '0', margin: 0,
      fixedCost: '0', rewardAccount: '',
    })),
    getAccount: vi.fn(async (): Promise<AccountData> => ({
      stakeaddress: 'stake_test1x', active: true, activeEpoch: 0, controlledAmount: '0', rewardsSum: '300',
      withdrawalsSum: '0', reservesSum: '0', treasurySum: '0', withdrawableAmount: '300',
      poolId: POOL, drepId: 'drep_always_abstain', addresses: [],
    })),
    getNetworkInformation: vi.fn(async () => ({
      supply: { max: '45000000000000000', total: '37446719827876210', circulating: '0', locked: '0', treasury: '7', reserves: '8' },
      stake: { live: '0', active: '0' },
    })),
  };
  return { client, indexer: new CardanoIndexer(client as never, {} as never) };
}

const upserted = (entity: string) => runs.find(q => q._op === 'UPSERT' && q.entity === entity)?.entries as Record<string, unknown>;

beforeEach(() => {
  runs.length = 0;
  dbRuns.length = 0;
  supplyHeight = 100;
  supplySums = undefined;
  // first and last crawled slot of the epoch; preview time = 1666656000 + slot
  epochTotals = { blockCount: 4, txCount: '9', fees: '1700000', firstSlot: '123638406', lastSlot: 123_724_700 };
  mockTx.run.mockClear();
  cursor = synced();
  leaseActive = true;
  blockCounts = { sinceEpochStart: 3, total: 812 };
  ledgerControlled = '5000000';
  blocksByPool = [];
  previousLive = [];
  boundaryBlock = undefined;
  answer = null;
});

describe('pool block counts from crawled blocks', () => {
  it('counts the current epoch and the lifetime when the crawl covers the chain from genesis', async () => {
    const { indexer } = makeIndexer();
    await indexer.indexPool(mockTx as never, POOL);

    const counts = runs.filter(q => q._op === 'SELECT.one' && q.entity === 'Blocks');
    expect(counts.map(q => q.where)).toEqual([
      { slotLeader: POOL, slot: { '>=': EPOCH_START } },
      { slotLeader: POOL, slot: { '>=': 0 } },
    ]);
    expect(upserted('Pools')).toMatchObject({ blocksEpoch: 3, blocksMinted: 812 });
  });

  it('counts only the epoch when the crawl started after Shelley', async () => {
    cursor = synced({ startSlot: 111_542_419 });
    const { indexer } = makeIndexer();
    await indexer.indexPool(mockTx as never, POOL);

    expect(upserted('Pools')).toMatchObject({ blocksEpoch: 3, blocksMinted: 5 });
  });

  it('keeps the backend values while the crawler is behind the tip or not running', async () => {
    for (const state of [synced({ syncStatus: 'syncing' }), null]) {
      runs.length = 0;
      cursor = state;
      const { indexer } = makeIndexer();
      await indexer.indexPool(mockTx as never, POOL);
      expect(upserted('Pools')).toMatchObject({ blocksEpoch: null, blocksMinted: 5 });
    }
    runs.length = 0;
    cursor = synced();
    leaseActive = false;
    const { indexer } = makeIndexer();
    await indexer.indexPool(mockTx as never, POOL);
    expect(upserted('Pools')).toMatchObject({ blocksEpoch: null, blocksMinted: 5 });
  });
});

describe('pool metadata from the registered file', () => {
  const FILE = { name: 'Stake Nuts', ticker: 'NUTS', homepage: 'https://stakenuts.example', description: 'The best pool ever' };
  const registered = { metadataUrl: 'https://pool.example/p.json', metadataHash: 'ab'.repeat(32) };
  const withPool = (extra: Record<string, unknown>) => {
    const made = makeIndexer();
    const base = made.client.getPool;
    made.client.getPool = vi.fn(async () => ({ ...(await base()), ...extra }));
    return made;
  };

  beforeEach(() => fetchPoolMetadata.mockReset());

  it('loads the file once per hash when the switch is on', async () => {
    fetchPoolMetadata.mockResolvedValue(FILE);
    const { indexer } = withPool(registered);
    indexer.setPoolMetadataFetch(true);

    await indexer.indexPool(mockTx as never, POOL);
    expect(fetchPoolMetadata).toHaveBeenCalledWith(registered.metadataUrl, registered.metadataHash);
    expect(upserted('Pools')).toMatchObject({ ...registered, ...FILE });

    await indexer.indexPool(mockTx as never, POOL);
    expect(fetchPoolMetadata).toHaveBeenCalledTimes(1);
  });

  it('stores the pool without the fields when the file cannot be used, and asks again next time', async () => {
    fetchPoolMetadata.mockResolvedValue(null);
    const { indexer } = withPool(registered);
    indexer.setPoolMetadataFetch(true);

    await indexer.indexPool(mockTx as never, POOL);
    expect(upserted('Pools')).toMatchObject({ ...registered, name: null, ticker: null });
    await indexer.indexPool(mockTx as never, POOL);
    expect(fetchPoolMetadata).toHaveBeenCalledTimes(2);
  });

  it('loads nothing while the switch is off, for a pool the backend already named, or without a registered file', async () => {
    const off = withPool(registered);
    await off.indexer.indexPool(mockTx as never, POOL);

    runs.length = 0;
    const named = withPool({ ...registered, ...FILE });
    named.indexer.setPoolMetadataFetch(true);
    await named.indexer.indexPool(mockTx as never, POOL);
    expect(upserted('Pools')).toMatchObject(FILE);

    const bare = withPool({ metadataUrl: null, metadataHash: null });
    bare.indexer.setPoolMetadataFetch(true);
    await bare.indexer.indexPool(mockTx as never, POOL);

    expect(fetchPoolMetadata).not.toHaveBeenCalled();
  });
});

describe('account controlled amount from the crawled UTxO set', () => {
  it('adds the UTxOs under the stake key to the reward balance and keeps the delegation', async () => {
    const { indexer } = makeIndexer();
    await indexer.indexAccount(mockTx as never, 'stake_test1x');

    expect(upserted('Accounts')).toMatchObject({
      controlledAmount: '5000300', poolId_poolId: POOL, drepId_drepId: 'drep_always_abstain',
    });
  });

  it('counts only the rewards for a stake key without UTxOs', async () => {
    ledgerControlled = undefined;
    const { indexer } = makeIndexer();
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    expect(upserted('Accounts')).toMatchObject({ controlledAmount: '300' });
  });

  it('keeps the backend value when the UTxO set is not active', async () => {
    cursor = synced({ utxoSet: { status: 'none' } });
    const { indexer } = makeIndexer();
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    expect(upserted('Accounts')).toMatchObject({ controlledAmount: '0' });
    expect(runs.some(q => q.entity === 'LedgerAccounts')).toBe(false);
  });
});

describe('circulating supply from the crawled UTxO set', () => {
  it('replaces circulating with the stored set total, without a sum over the address table', async () => {
    cursor = synced({ utxoSet: { status: 'active', lovelace: '29984126226016860' } });
    const { indexer } = makeIndexer();
    await indexer.indexNetworkInformation(mockTx as never);
    expect(upserted('NetworkInformation')).toMatchObject({ circulatingSupply: '29984126226016860', treasurySupply: '7' });
    expect(dbRuns.filter((q) => q.entity === 'LedgerAddresses')).toHaveLength(0);
  });

  it('keeps the backend figure while the set total is not computed yet', async () => {
    cursor = synced({ utxoSet: { status: 'active', lovelace: null } });
    const { indexer } = makeIndexer();
    await indexer.indexNetworkInformation(mockTx as never);
    expect(upserted('NetworkInformation')).toMatchObject({ circulatingSupply: '0' });
  });

  it('keeps the backend figure without an active UTxO set', async () => {
    cursor = synced({ utxoSet: { status: 'invalid' } });
    const { indexer } = makeIndexer();
    await indexer.indexNetworkInformation(mockTx as never);
    expect(upserted('NetworkInformation')).toMatchObject({ circulatingSupply: '0' });
  });
});

describe('crawl epoch rows from crawled blocks', () => {
  const EPOCH = 1431;
  const epochRow = (indexer: CardanoIndexer) => (indexer as any).crawlEpochCache.get(EPOCH)?.row;
  // reads of crawled blocks; the first prefetch also looks up the stored row of the epoch before
  const blockReads = () => dbRuns.filter((q) => (q.where as Record<string, unknown> | undefined)?.epochNumber !== undefined);
  const providerEpoch = {
    epoch: EPOCH, start_time: 1, end_time: 2, first_block_time: 3, last_block_time: 4,
    block_count: 0, tx_count: 0, output: '555', fees: '0', active_stake: '777',
  };

  it('overlays block, transaction and fee totals on the backend row', async () => {
    const { client, indexer } = makeIndexer();
    (client as any).getEpoch = vi.fn(async () => providerEpoch);
    await indexer.prefetchCrawlEpoch(EPOCH);

    expect(blockReads()[0].where).toEqual({ epochNumber: EPOCH });
    expect(epochRow(indexer)).toEqual({
      epoch: EPOCH, startTime: 1, endTime: 2, firstBlockTime: 1790294406, lastBlockTime: 1790380700,
      blockCount: 4, txCount: 9, output: '555', fees: '1700000', activeStake: '777',
    });
  });

  it('builds the row from crawled blocks alone when the backend has no such epoch', async () => {
    const { client, indexer } = makeIndexer();
    (client as any).getEpoch = vi.fn(async () => { throw new Error('historic epoch not served'); });
    await indexer.prefetchCrawlEpoch(EPOCH);

    // preview: epoch 1431 spans slots 123 638 400 – 123 724 800
    expect(epochRow(indexer)).toEqual({
      epoch: EPOCH, startTime: 1666656000 + 123_638_400, endTime: 1666656000 + 123_724_800,
      output: null, activeStake: null,
      blockCount: 4, txCount: 9, fees: '1700000', firstBlockTime: 1790294406, lastBlockTime: 1790380700,
    });
  });

  it('leaves the backend row alone when the crawl started inside the epoch', async () => {
    cursor = synced({ startSlot: 123_700_000 });
    const { client, indexer } = makeIndexer();
    (client as any).getEpoch = vi.fn(async () => providerEpoch);
    await indexer.prefetchCrawlEpoch(EPOCH);

    expect(blockReads()).toHaveLength(0);
    expect(epochRow(indexer)).toMatchObject({ blockCount: 0, txCount: 0, fees: '0' });
  });
});

describe('epoch snapshots', () => {
  const AT = { slot: 103_766_400, time: 1_770_000_000, hash: 'ab'.repeat(32) };
  const ledgerState = {
    epoch: 1201,
    pools: [{
      poolId: POOL, vrfKeyHash: 'v', blocksMinted: 0, blocksEpoch: null, liveStake: '300', liveSize: 0.75,
      liveSaturation: 0.1, liveDelegators: null, activeStake: '250', activeSize: 0.5, pledge: '10', margin: 0.02,
      fixedCost: '340000000', rewardAccount: 'stake_test1x',
    }],
    dreps: [{
      drepId: 'drep1x', hex: 'aa', amount: '40', hasScript: false, lastActiveEpoch: 0, retired: false, expired: false,
      deposit: '500000000', expiresEpoch: 1220, delegatorCount: 3,
    }],
    treasury: '1700000000000000', reserves: '7000000000000000',
    drepAbstainStake: '9', drepNoConfidenceStake: null,
    epochNonce: 'cd'.repeat(32), maxTxSize: 16384,
  };
  // the return account of a proposal, delegated to POOL
  const RETURN = 'stake_test1uqrswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpcjx2auh';
  type Proposal = { deposit: string; returnAccount: string; sinceEpoch: number };
  type Delegation = { stakeAddress: string; poolId: string | null };
  const withLedger = (
    governanceProposalsAt = vi.fn(async (_point: unknown): Promise<Proposal[]> => []),
    poolDelegationsAt = vi.fn(async (_point: unknown, _accounts: string[]): Promise<Delegation[]> => []),
  ) => {
    const { client, indexer } = makeIndexer();
    const epochStateAt = vi.fn(async () => ledgerState);
    Object.assign(client, {
      getEpochStateBackend: () => ({ epochStateAt }), getEnumeratingBackend: () => null,
      getProposalDepositBackend: () => ({ governanceProposalsAt, poolDelegationsAt }),
    });
    return { indexer, epochStateAt, governanceProposalsAt, poolDelegationsAt };
  };
  const BOUNDARY = { slot: AT.slot - 20, hash: 'ef'.repeat(32) };
  const delegatedTo = (pool: string) => vi.fn(async (_point: unknown, accounts: string[]) => accounts.map(stakeAddress => ({ stakeAddress, poolId: pool })));

  it('reads the node ledger at the block and writes dated rows plus the epoch marker', async () => {
    blocksByPool = [{ slotLeader: POOL, n: '812' }];
    // the previous epoch's Ogmios snapshot recorded the stake that is active now
    previousLive = [{ poolId: POOL, liveStake: '250' }, { poolId: 'pool1other', liveStake: '250' }];
    const { indexer, epochStateAt } = withLedger();

    expect(await indexer.snapshotEpoch(1201, AT)).toEqual({ pools: 1, dreps: 1, source: 'ogmios' });

    expect(epochStateAt).toHaveBeenCalledWith({ slot: AT.slot, hash: AT.hash });
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({
      poolId: POOL, epoch: 1201, snapshotSlot: AT.slot, snapshotHash: AT.hash, source: 'ogmios',
      liveStake: '300', activeStake: '250', activeSize: 0.5, liveDelegators: null, blocksMinted: 812,
    });
    expect(dbRuns.find(q => q.entity === 'PoolEpochSnapshots')?.where).toEqual({ epoch: 1200, source: 'ogmios' });
    expect((upserted('DrepEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({
      drepId: 'drep1x', source: 'ogmios', deposit: '500000000', expiresEpoch: 1220, delegatorCount: 3,
    });
    expect(upserted('EpochLedgerSnapshots')).toMatchObject({
      epoch: 1201, source: 'ogmios', snapshotHash: AT.hash, treasury: '1700000000000000',
      reserves: '7000000000000000', totalSupply: '38000000000000000', liveStake: '300', activeStake: '500',
      poolCount: 1, drepCount: 1, drepAbstainStake: '9', drepNoConfidenceStake: null,
    });
    // the acquired state may be hours old: the live rows are not touched
    expect(upserted('Pools')).toBeUndefined();
    expect(upserted('Dreps')).toBeUndefined();
  });

  it('stores the nonce and maximum transaction size of the epoch and the stake the next epoch uses', async () => {
    boundaryBlock = BOUNDARY;
    const { indexer, governanceProposalsAt } = withLedger();
    await indexer.snapshotEpoch(1201, AT);

    expect(governanceProposalsAt).toHaveBeenCalledWith({ slot: AT.slot, hash: AT.hash });
    expect(upserted('EpochParameters')).toEqual({
      epoch: 1201, nonce: 'cd'.repeat(32), maxTxSize: 16384, source: 'ogmios', snapshotSlot: AT.slot, snapshotHash: AT.hash,
    });
    expect(upserted('EpochStakeDistributions')).toMatchObject({
      epoch: 1202, poolCount: 1, totalStake: '300', proposalDeposits: '0', proposalsReadAt: 'snapshot', source: 'ogmios', snapshotSlot: AT.slot,
    });
    expect(upserted('EpochPoolStakes')).toEqual([{ epoch: 1202, poolHash: expect.stringMatching(/^[0-9a-f]{56}$/), poolId: POOL, amount: '300' }]);
  });

  it('takes off the deposits of proposals open at the snapshot block, from the pool of the return account at the boundary', async () => {
    boundaryBlock = BOUNDARY;
    // a proposal refunded at the boundary is gone at the snapshot block; its deposit is account balance there
    const governanceProposalsAt = vi.fn(async () => [
      { deposit: '100', returnAccount: RETURN, sinceEpoch: 1200 },
      { deposit: '50', returnAccount: RETURN, sinceEpoch: 1201 }, // made after the snapshot
    ]);
    const poolDelegationsAt = vi.fn(async (point: unknown, accounts: string[]) =>
      accounts.map(stakeAddress => ({ stakeAddress, poolId: (point as { slot: number }).slot === BOUNDARY.slot ? POOL : 'pool1other' })));
    const { indexer } = withLedger(governanceProposalsAt, poolDelegationsAt);
    await indexer.snapshotEpoch(1201, AT);

    expect(poolDelegationsAt).toHaveBeenCalledWith(BOUNDARY, [RETURN]);
    expect(upserted('EpochStakeDistributions')).toMatchObject({ totalStake: '200', proposalDeposits: '100', proposalsReadAt: 'snapshot' });
    expect(upserted('EpochPoolStakes')).toEqual([expect.objectContaining({ amount: '200' })]);
    // the pool snapshot keeps the ledger figure
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({ liveStake: '300' });
  });

  it('reads the proposals at the tip when the snapshot block is out of reach', async () => {
    boundaryBlock = BOUNDARY;
    const governanceProposalsAt = vi.fn(async (point: unknown) => {
      if (point) throw new Error('acquire failed');
      return [{ deposit: '100', returnAccount: RETURN, sinceEpoch: 1200 }, { deposit: '50', returnAccount: RETURN, sinceEpoch: 1202 }];
    });
    const { indexer } = withLedger(governanceProposalsAt, delegatedTo(POOL));
    await indexer.snapshotEpoch(1201, AT);

    expect(governanceProposalsAt).toHaveBeenLastCalledWith(null);
    expect(upserted('EpochStakeDistributions')).toMatchObject({ totalStake: '200', proposalDeposits: '100', proposalsReadAt: 'tip' });
  });

  it('reads the delegations at the snapshot block without a crawled boundary block, and at the tip when that fails', async () => {
    const governanceProposalsAt = vi.fn(async () => [{ deposit: '100', returnAccount: RETURN, sinceEpoch: 1200 }]);
    const poolDelegationsAt = vi.fn(async (point: unknown, accounts: string[]) => {
      if (point) throw new Error('acquire failed');
      return accounts.map(stakeAddress => ({ stakeAddress, poolId: POOL }));
    });
    const { indexer } = withLedger(governanceProposalsAt, poolDelegationsAt);
    await indexer.snapshotEpoch(1201, AT);

    expect(poolDelegationsAt).toHaveBeenNthCalledWith(1, { slot: AT.slot, hash: AT.hash }, [RETURN]);
    expect(poolDelegationsAt).toHaveBeenLastCalledWith(null, [RETURN]);
    expect(upserted('EpochStakeDistributions')).toMatchObject({ totalStake: '200', proposalDeposits: '100' });
  });

  it('stores the snapshot without a stake distribution when the deposits do not fit the pools', async () => {
    const governanceProposalsAt = vi.fn(async () => [{ deposit: '400', returnAccount: RETURN, sinceEpoch: 1200 }]);
    const { indexer } = withLedger(governanceProposalsAt, delegatedTo(POOL));
    await indexer.snapshotEpoch(1201, AT);
    expect(upserted('EpochLedgerSnapshots')).toMatchObject({ epoch: 1201 });
    expect(upserted('EpochParameters')).toMatchObject({ epoch: 1201 });
    expect(upserted('EpochStakeDistributions')).toBeUndefined();
  });

  it('leaves active stake empty without a snapshot of the previous epoch', async () => {
    const { indexer } = withLedger();
    await indexer.snapshotEpoch(1201, AT);
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({ activeStake: null, activeSize: null });
    expect(upserted('EpochLedgerSnapshots')).toMatchObject({ activeStake: null });
  });

  it('leaves blocksMinted empty when the crawl started after Shelley', async () => {
    cursor = synced({ startSlot: 50_000_000 });
    const { indexer } = withLedger();
    await indexer.snapshotEpoch(1201, AT);
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0].blocksMinted).toBeNull();
    expect(dbRuns.some(q => typeof (q as { groupBy?: unknown }).groupBy === 'string')).toBe(false);
  });

  it('uses Koios (current state) without a block hash and marks the epoch as a koios snapshot', async () => {
    const { client, indexer } = makeIndexer();
    const koios = {
      getPoolIds: vi.fn(async () => [POOL]), getPools: vi.fn(async () => [{ ...ledgerState.pools[0], liveDelegators: 7 }]),
      getDrepIds: vi.fn(async () => []), getDreps: vi.fn(async () => []),
    };
    Object.assign(client, { getEpochStateBackend: () => ({ epochStateAt: vi.fn() }), getEnumeratingBackend: () => koios });

    expect(await indexer.snapshotEpoch(1201, { slot: AT.slot, time: AT.time, hash: null })).toEqual({ pools: 1, dreps: 0, source: 'koios' });
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({ source: 'koios', snapshotHash: null, liveDelegators: 7 });
    expect(upserted('EpochLedgerSnapshots')).toMatchObject({ epoch: 1201, source: 'koios', poolCount: 1, drepCount: 0 });
    expect(upserted('Pools')).toBeDefined();
  });

  it('marks a snapshot read from another ODATANO as an odatano snapshot', async () => {
    const { client, indexer } = makeIndexer();
    const remote = {
      name: 'odatano',
      getPoolIds: vi.fn(async () => [POOL]), getPools: vi.fn(async () => [ledgerState.pools[0]]),
      getDrepIds: vi.fn(async () => []), getDreps: vi.fn(async () => []),
    };
    Object.assign(client, { getEpochStateBackend: () => null, getEnumeratingBackend: () => remote });

    expect(await indexer.snapshotEpoch(1201, AT)).toEqual({ pools: 1, dreps: 0, source: 'odatano' });
    expect((upserted('PoolEpochSnapshots') as unknown as Record<string, unknown>[])[0]).toMatchObject({ source: 'odatano', snapshotHash: null });
    expect(upserted('EpochLedgerSnapshots')).toMatchObject({ epoch: 1201, source: 'odatano' });
  });

  it('skips without any backend that can read pools', async () => {
    const { client, indexer } = makeIndexer();
    Object.assign(client, { getEpochStateBackend: () => null, getEnumeratingBackend: () => null });
    expect(await indexer.snapshotEpoch(1201, AT)).toEqual({ pools: 0, dreps: 0, source: null });
    expect(runs.filter(q => q._op === 'UPSERT')).toHaveLength(0);
  });
});

describe('addresses from the crawled UTxO set', () => {
  const ADDR = 'addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8';
  const T1 = '1'.repeat(64);
  const T2 = '2'.repeat(64);
  const UNIT = `${'p'.repeat(56)}746f6b`;
  const w = (q: Q) => q.where ?? {};

  it('lists received and spent transactions with net amounts, newest first', async () => {
    answer = (q) => {
      if (q.entity === 'LedgerAddresses' && q._op === 'SELECT.one') return { firstSeenSlot: 100 };
      if (q.entity !== 'LedgerUTxOs') return undefined;
      if ('createdSlot' in w(q)) return [{ txHash: T1, createdSlot: 200 }];
      if ('spentSlot' in w(q)) return [{ spentTxHash: T2, spentSlot: 300 }];
      if ('txHash' in w(q)) return [{ txHash: T1, outputIndex: 0, lovelace: '5000000', hasAssets: false }];
      if ('spentTxHash' in w(q)) return [{ txHash: T1, outputIndex: 0, lovelace: '5000000', hasAssets: false, spentTxHash: T2 }];
      return undefined;
    };
    const { indexer } = makeIndexer();
    const rows = await indexer.indexAddressTransactions(mockTx as never, ADDR, 10) as unknown as Array<Record<string, unknown>>;

    expect(rows.map(r => [r.tx_hash, String(r.netAmount)])).toEqual([[T2, '-5000000'], [T1, '5000000']]);
    expect(Number(rows[0].blockTime)).toBeGreaterThan(Number(rows[1].blockTime));
    expect(upserted('AddressTransactions')).toBeDefined();
  });

  it('asks the provider when the address predates the anchor and the crawled history is short', async () => {
    answer = (q) => {
      if (q.entity === 'LedgerAddresses' && q._op === 'SELECT.one') return { firstSeenSlot: null };
      if (q.entity === 'LedgerUTxOs') return [];
      return undefined;
    };
    const { client, indexer } = makeIndexer();
    const getAddressTransactionHashes = vi.fn(async () => []);
    Object.assign(client, { getAddressTransactionHashes });
    await indexer.indexAddressTransactions(mockTx as never, ADDR, 10);
    expect(getAddressTransactionHashes).toHaveBeenCalledWith(ADDR, 10);
  });

  it('keeps the crawled history when no backend has address history', async () => {
    answer = (q) => {
      if (q.entity === 'LedgerAddresses' && q._op === 'SELECT.one') return { firstSeenSlot: null };
      if (q.entity !== 'LedgerUTxOs') return undefined;
      if ('createdSlot' in w(q)) return [{ txHash: T1, createdSlot: 200 }];
      if ('spentSlot' in w(q)) return [];
      if ('txHash' in w(q)) return [{ txHash: T1, outputIndex: 0, lovelace: '5000000', hasAssets: false }];
      return [];
    };
    const { client, indexer } = makeIndexer();
    const { ProviderUnavailableError } = await import('../../srv/utils/errors.js');
    Object.assign(client, { getAddressTransactionHashes: vi.fn(async () => { throw new ProviderUnavailableError('no history backend', 'ogmios'); }) });
    const rows = await indexer.indexAddressTransactions(mockTx as never, ADDR, 10) as unknown as Array<Record<string, unknown>>;
    expect(rows.map(r => r.tx_hash)).toEqual([T1]);
  });

  it('builds the address from the crawled set, checked unspent at the node by output reference', async () => {
    const { client, indexer } = makeIndexer();
    const getAddress = vi.fn();
    const T3 = '3'.repeat(64);
    const getUnspentOutputs = vi.fn(async (refs: Array<{ txHash: string }>) => refs.filter(r => r.txHash !== T3));
    Object.assign(client, { getAddress, getAddressTransactionHashes: vi.fn(async () => []), getUnspentOutputs });
    answer = (q) => {
      if (q.entity === 'LedgerAddresses' && q._op === 'SELECT.one') return { firstSeenSlot: 1 };
      if (q.entity === 'LedgerUTxOs') return [
        { txHash: T1, outputIndex: 0, address: ADDR, lovelace: '2000000', hasAssets: false },
        { txHash: T2, outputIndex: 1, address: ADDR, lovelace: '3000000', hasAssets: true },
        { txHash: T3, outputIndex: 0, address: ADDR, lovelace: '9000000', hasAssets: false }, // spent after the cursor
      ];
      if (q.entity === 'LedgerUTxOAssets') return [{ utxo_txHash: T2, utxo_outputIndex: 1, unit: UNIT, asset_quantity: '4' }];
      return undefined;
    };

    const address = await indexer.indexAddress(mockTx as never, ADDR) as unknown as Record<string, unknown>;

    expect(getAddress).not.toHaveBeenCalled();
    expect(getUnspentOutputs).toHaveBeenCalledTimes(1);
    expect(address).toMatchObject({ address: ADDR, type: 'base', totalLovelace: '5000000', utxoCount: 2, hasAssets: true,
      stakeAddress: 'stake_test1uzkwsx05zawfcpyj8x53e8q8an3qhal8fpwhe4q5uus6tlq5k9vsh' });
  });

  it('fills a zero active stake from the Ogmios snapshot of the running epoch', async () => {
    answer = (q) => (q.entity === 'PoolEpochSnapshots' ? { activeStake: '777', activeSize: 0.01 } : undefined);
    const { client, indexer } = makeIndexer();
    const base = await client.getPool();
    client.getPool.mockResolvedValueOnce({ ...base, activeStake: '0' });
    await indexer.indexPool(mockTx as never, POOL);
    const snap = runs.find(q => q.entity === 'PoolEpochSnapshots')!;
    expect(snap.where).toEqual({ poolId: POOL, epoch: 1432, source: 'ogmios' });
    expect(upserted('Pools')).toMatchObject({ activeStake: '777' });
  });

  it('stores the account with the number of its addresses and reads no address', async () => {
    const A1 = 'addr_test1vqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxgntxrh0';
    const A2 = ADDR;
    const { client, indexer } = makeIndexer();
    const getAddress = vi.fn();
    client.getAccount.mockResolvedValue({ ...(await client.getAccount()), addresses: [A1, A2] } as never);
    Object.assign(client, { getAddress, getAddressTransactionHashes: vi.fn(async () => []), getUnspentOutputs: vi.fn(async () => []) });

    cursor = synced({ utxoSet: { status: 'none' } });
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    expect(getAddress).not.toHaveBeenCalled();
    expect(runs.filter(q => q._op === 'UPSERT' && q.entity === 'Addresses')).toEqual([]);
    expect(upserted('Accounts')).toMatchObject({ hasAddresses: true, addressCount: 2, addressList: JSON.stringify([A1, A2].sort()) });
    expect((await indexer.fetchAccount(mockTx as never, 'stake_test1x')).account.addresses).toEqual([A1, A2]);
  });

  it('takes the addresses of a stake key from the crawled set, also when the node lists none', async () => {
    const { client, indexer } = makeIndexer();
    const getAddress = vi.fn();
    // Ogmios: getAccount carries no addresses (the node has no stake-key index)
    Object.assign(client, { getAddress, getAddressTransactionHashes: vi.fn(async () => []),
      getUnspentOutputs: vi.fn(async (refs: Array<{ txHash: string; outputIndex: number }>) => refs) });
    answer = (q) => {
      if (q.entity === 'LedgerAddresses' && q._op === 'SELECT.many') return [{ address: ADDR }];
      if (q.entity === 'LedgerUTxOs') return [{ txHash: T1, outputIndex: 0, address: ADDR, lovelace: '4000000', hasAssets: false }];
      return undefined;
    };

    const account = await indexer.indexAccount(mockTx as never, 'stake_test1x') as unknown as Record<string, unknown>;

    expect(account).toMatchObject({ hasAddresses: true, addressCount: 1 });
    expect(getAddress).not.toHaveBeenCalled();
    expect((await indexer.fetchAccount(mockTx as never, 'stake_test1x')).account.addresses).toEqual([ADDR]);
  });

  it('sums crawled withdrawals only when certificates are crawled since Shelley', async () => {
    answer = (q) => (q.entity === 'TransactionWithdrawals' ? { total: '1200' } : undefined);
    const { indexer } = makeIndexer();
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    expect(upserted('Accounts')).toMatchObject({ withdrawalsSum: '0' }); // certificates off

    indexer.configureCrawlCoverage({ certificates: true } as never);
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    const last = runs.filter(q => q._op === 'UPSERT' && q.entity === 'Accounts').pop()!;
    expect((last.entries as Record<string, unknown>).withdrawalsSum).toBe('1200');
  });

  it('puts the crawled withdrawals in for a backend that reports none, and leaves null when they are not crawled', async () => {
    answer = (q) => (q.entity === 'TransactionWithdrawals' ? { total: '1200' } : undefined);
    const { client, indexer } = makeIndexer();
    const base = await client.getAccount();
    client.getAccount.mockImplementation(async () => ({ ...base, withdrawalsSum: null }));
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    expect(upserted('Accounts')).toMatchObject({ withdrawalsSum: null }); // certificates off: unknown stays unknown

    indexer.configureCrawlCoverage({ certificates: true } as never);
    await indexer.indexAccount(mockTx as never, 'stake_test1x');
    const last = runs.filter(q => q._op === 'UPSERT' && q.entity === 'Accounts').pop()!;
    expect((last.entries as Record<string, unknown>).withdrawalsSum).toBe('1200');
  });
});

describe('crawled chain as the authority (crawler.authoritative)', () => {
  const TX = 'a'.repeat(64);
  const UNIT = `${'b'.repeat(56)}746f6b656e`;
  const authoritative = () => {
    const made = makeIndexer();
    made.indexer.configureCrawlCoverage({ assetHistory: true, assetCatalogue: 'bare', authoritative: true });
    return made;
  };

  it('answers a transaction the crawl does not hold with 404, without asking a provider', async () => {
    const { client, indexer } = authoritative();
    const getTransaction = vi.fn();
    Object.assign(client, { getTransaction });
    await expect(indexer.indexTransaction(mockTx as never, TX)).rejects.toMatchObject({ statusCode: 404 });
    expect(getTransaction).not.toHaveBeenCalled();
  });

  it('also answers 404 without the knob when no configured backend can look the block up', async () => {
    const { client, indexer } = makeIndexer();
    client.hasBackendFor.mockReturnValue(false); // Ogmios only
    const getBlock = vi.fn();
    Object.assign(client, { getBlock });
    await expect(indexer.indexBlock(mockTx as never, 'c'.repeat(64))).rejects.toMatchObject({ statusCode: 404 });
    expect(getBlock).not.toHaveBeenCalled();
  });

  it('still asks the provider when the crawl started after Shelley', async () => {
    cursor = synced({ startSlot: 50_000_000 });
    const { client, indexer } = authoritative();
    const getTransaction = vi.fn(async () => { throw new Error('provider asked'); });
    Object.assign(client, { getTransaction });
    await expect(indexer.indexTransaction(mockTx as never, TX)).rejects.toThrow('provider asked');
  });

  it('reports no metadata for a crawled transaction without metadata rows', async () => {
    answer = (q) => (q.entity === 'Transactions' && q._op === 'SELECT.one' ? { hash: TX } : undefined);
    const { client, indexer } = authoritative();
    const getTransactionMetadata = vi.fn();
    Object.assign(client, { getTransactionMetadata });
    expect(await indexer.indexTransactionMetadata(mockTx as never, TX)).toEqual([]);
    expect(getTransactionMetadata).not.toHaveBeenCalled();
  });

  it('builds the asset from the stored sums, its first mint and the CIP-25 payload of the latest mint', async () => {
    const cip25 = { [('b').repeat(56)]: { token: { name: 'Token', image: 'ipfs://x' } } };
    supplySums = { unit: UNIT, totalSupply: '75', mintOrBurnCount: 3 };
    const mints = { asc: { txHash: 'm1', blockTime: 1_700_000_000 }, desc: { txHash: 'm2', blockTime: 1_700_000_200 } };
    answer = (q) => {
      if (q.entity === 'AssetHistory') {
        const order = (q as unknown as { SELECT: { orderBy: Array<{ sort: 'asc' | 'desc'; nulls: string }> } }).SELECT.orderBy[0];
        expect(order.nulls).toBe(order.sort === 'asc' ? 'first' : 'last');
        expect(q.where).toEqual({ unit: UNIT, action: 'mint' });
        return mints[order.sort];
      }
      if (q.entity === 'TransactionMetadata') return (q.where as Record<string, unknown>).tx_hash === 'm2' ? { payload: JSON.stringify(cip25) } : undefined;
      return undefined;
    };
    const { client, indexer } = authoritative();
    const getAssetInfo = vi.fn();
    Object.assign(client, { getAssetInfo });

    const asset = await indexer.indexAsset(mockTx as never, UNIT) as unknown as Record<string, unknown>;

    expect(getAssetInfo).not.toHaveBeenCalled();
    expect(asset).toMatchObject({
      unit: UNIT, policyId: 'b'.repeat(56), assetNameHex: '746f6b656e', assetName: 'token',
      totalSupply: '75', mintOrBurnCount: 3, initialMintTxHash: 'm1', initialMintTime: 1_700_000_000,
    });
    expect(String(asset.fingerprint)).toMatch(/^asset1/);
    expect(JSON.stringify(asset)).toContain('ipfs://x');
    // no read of every mint and burn row of the unit
    expect(runs.filter(r => r.entity === 'AssetHistory' && r._op === 'SELECT.many')).toHaveLength(0);
  });

  it('keeps the registry fields of the newest stored slice that has them', async () => {
    supplySums = { unit: UNIT, totalSupply: '75', mintOrBurnCount: 3 };
    const empty = { registryName: null, registryTicker: null, registryDecimals: null, registryDescription: null, registryUrl: null, registryLogo: null };
    answer = (q) => {
      if (q.entity === 'AssetsTable' && q._op === 'SELECT.many') {
        expect((q as unknown as { SELECT: { orderBy: unknown } }).SELECT.orderBy).toEqual([{ ref: ['validFrom'], sort: 'desc' }]);
        return [empty, { ...empty, registryName: 'Token', registryTicker: 'TKN', registryDecimals: 6, registryLogo: 'iVBO' }];
      }
      return undefined;
    };
    const { indexer } = authoritative();
    const asset = await indexer.indexAsset(mockTx as never, UNIT) as unknown as Record<string, unknown>;
    expect(asset).toMatchObject({ registryName: 'Token', registryTicker: 'TKN', registryDecimals: 6, registryLogo: 'iVBO', registryUrl: null });
    expect(asset.decimals).toBe(6); // no CIP-68 datum: the registry value applies
  });

  it('answers 404 for an asset the crawled chain never minted', async () => {
    supplySums = undefined;
    const { indexer } = authoritative();
    await expect(indexer.indexAsset(mockTx as never, UNIT)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('asks the provider while the supply sums are not computed yet', async () => {
    supplyHeight = null;
    const { client, indexer } = authoritative();
    const getAssetInfo = vi.fn(async () => { throw new Error('provider asked'); });
    Object.assign(client, { getAssetInfo });
    await expect(indexer.indexAsset(mockTx as never, UNIT)).rejects.toThrow('provider asked');
  });

  it('serves the asset history from the crawled rows', async () => {
    const rows = [{ unit: UNIT, txHash: 'm1', action: 'mint', quantity: '100', blockTime: 1, blockHeight: 10 }];
    answer = (q) => (q.entity === 'AssetHistory' ? rows : undefined);
    const { client, indexer } = authoritative();
    const getAssetHistory = vi.fn();
    Object.assign(client, { getAssetHistory });
    expect(await indexer.indexAssetHistory(mockTx as never, UNIT, 5)).toEqual(rows);
    expect(getAssetHistory).not.toHaveBeenCalled();
    const q = runs.find(r => r.entity === 'AssetHistory') as Q & { orderBy?: string; limit?: number };
    expect(q).toMatchObject({ orderBy: 'blockHeight desc', limit: 5 });
  });
});

describe('backfillEpochs', () => {
  it('writes the totals of every fully crawled epoch, into the row it has or into a new one', async () => {
    // the crawl starts ten slots before epoch 1430: 1429 is not covered in full, 1430 to 1432 are
    cursor = synced({ startSlot: 1430 * 86_400 - 10 });
    answer = (q) => (q._op === 'SELECT.one' && q.entity === 'Epoch' ? ((q.where as { epoch: number }).epoch === 1430 ? { epoch: 1430 } : null) : undefined);
    const { indexer } = makeIndexer();
    const seen: number[] = [];

    const r = await indexer.backfillEpochs((p) => seen.push(p.atEpoch));

    expect(r).toEqual({ atEpoch: 1432, toEpoch: 1432, updated: 1, created: 2 });
    expect(seen).toEqual([1429, 1430, 1431, 1432]);
    expect(runs.filter(q => q._op === 'UPDATE' && q.entity === 'Epoch')).toHaveLength(1);
    const created = runs.filter(q => q._op === 'INSERT' && q.entity === 'Epoch').map(q => q.entries as Record<string, unknown>);
    expect(created.map(e => e.epoch)).toEqual([1431, 1432]);
    // a new row carries the slot-derived bounds and the totals of the crawled blocks
    expect(created[0]).toMatchObject({
      startTime: 1666656000 + 1431 * 86_400, endTime: 1666656000 + 1432 * 86_400, output: null, activeStake: null,
      blockCount: 4, txCount: 9, fees: '1700000', firstBlockTime: 1790294406, lastBlockTime: 1790380700,
    });
    // 1431 lies behind the cursor and past the rollback horizon; the cursor is still inside 1432
    expect(created.map(e => e.final)).toEqual([true, false]);
  });

  it('keeps a final row when the crawl has not passed its epoch yet', async () => {
    cursor = synced({ startSlot: 1430 * 86_400 - 10 });
    answer = (q) => (q._op === 'SELECT.one' && q.entity === 'Epoch' && (q.where as { epoch: number }).epoch === 1432 ? { epoch: 1432, final: true } : undefined);
    const { indexer } = makeIndexer();

    await indexer.backfillEpochs();

    const touches1432 = (q: Q) => (q._op === 'UPDATE' && (q.where as { epoch?: number } | undefined)?.epoch === 1432)
      || (q._op === 'INSERT' && (q.entries as { epoch?: number } | undefined)?.epoch === 1432);
    expect(runs.filter(q => q.entity === 'Epoch' && touches1432(q))).toHaveLength(0);
  });

  it('does nothing without a crawl', async () => {
    cursor = null;
    const { indexer } = makeIndexer();
    expect(await indexer.backfillEpochs()).toEqual({ atEpoch: 0, toEpoch: 0, updated: 0, created: 0 });
  });
});

describe('transaction confirmations', () => {
  const TX = 'c'.repeat(64);
  const BLOCK = 'd'.repeat(64);
  /** A stored Transactions row; `crawledBlock` = its block is in Blocks. */
  const stored = (blockHeight: number, slot = TIP_SLOT - 100, crawledBlock = true) => {
    answer = (q) => {
      if (q._op !== 'SELECT.one') return undefined;
      if (q.entity === 'Transactions') return { slot, blockHeight, blockHash: BLOCK };
      if (q.entity === 'Blocks') return crawledBlock ? { hash: BLOCK } : null;
      return undefined;
    };
  };
  const withTip = (height: number | null) => {
    const made = makeIndexer();
    const getLatestBlock = vi.fn(async () => ({ height }));
    Object.assign(made.client, { getLatestBlock });
    const fetchTransaction = vi.spyOn(made.indexer, 'fetchTransaction');
    const storeTransaction = vi.spyOn(made.indexer, 'storeTransaction').mockResolvedValue({} as never);
    return { ...made, getLatestBlock, fetchTransaction, storeTransaction };
  };

  it('counts a crawled transaction against the crawler tip without a provider call', async () => {
    stored(100);
    cursor = synced({ tipHeight: 104 });
    const { indexer, getLatestBlock, fetchTransaction } = withTip(999);

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toEqual({ txHash: TX, blockHeight: 100, tipHeight: 104, confirmations: 5 });
    expect(getLatestBlock).not.toHaveBeenCalled();
    expect(fetchTransaction).not.toHaveBeenCalled();
  });

  it('asks the backends for a stored row whose block the crawler does not hold', async () => {
    stored(100, TIP_SLOT - 100, false);
    cursor = synced({ tipHeight: 104 });
    const { indexer, fetchTransaction } = withTip(103);
    fetchTransaction.mockResolvedValue({ blockHeight: 102 } as never);

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toEqual({ txHash: TX, blockHeight: 102, tipHeight: 103, confirmations: 2 });
  });

  it('answers 0 when a stored row was rolled back and no backend knows the tx any more', async () => {
    stored(100, TIP_SLOT - 100, false);
    cursor = null;
    const { indexer, fetchTransaction } = withTip(110);
    fetchTransaction.mockRejectedValue(new NotFoundError(`Transaction ${TX}`));

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toEqual({ txHash: TX, blockHeight: null, tipHeight: null, confirmations: 0 });
  });

  it('takes height and tip from the backends for a tx newer than the crawled range', async () => {
    stored(104, TIP_SLOT + 60);
    cursor = synced({ tipHeight: 103 });
    const { indexer, fetchTransaction } = withTip(106);
    fetchTransaction.mockResolvedValue({ blockHeight: 104 } as never);

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toMatchObject({ tipHeight: 106, confirmations: 3 });
  });

  it('takes height and tip from the backends while the crawler is not synced', async () => {
    stored(100);
    cursor = synced({ syncStatus: 'syncing', tipHeight: 104 });
    const { indexer, fetchTransaction } = withTip(101);
    fetchTransaction.mockResolvedValue({ blockHeight: 100 } as never);

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toMatchObject({ tipHeight: 101, confirmations: 2 });
  });

  it('answers 0 for a transaction no source knows', async () => {
    const { indexer, getLatestBlock, fetchTransaction } = withTip(100);
    fetchTransaction.mockRejectedValue(new NotFoundError(`Transaction ${TX}`));

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX))
      .resolves.toEqual({ txHash: TX, blockHeight: null, tipHeight: null, confirmations: 0 });
    expect(getLatestBlock).not.toHaveBeenCalled();
  });

  it('passes a provider failure on instead of answering 0', async () => {
    const { indexer, fetchTransaction } = withTip(100);
    fetchTransaction.mockRejectedValue(new ProviderUnavailableError('down'));

    await expect(indexer.resolveTransactionConfirmations(mockTx as never, TX)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('reads the tip before it stores the transaction', async () => {
    const { indexer, getLatestBlock, fetchTransaction, storeTransaction } = withTip(103);
    fetchTransaction.mockResolvedValue({ blockHeight: 102 } as never);

    await indexer.resolveTransactionConfirmations(mockTx as never, TX);

    expect(storeTransaction).toHaveBeenCalledTimes(1);
    expect(getLatestBlock.mock.invocationCallOrder[0]).toBeLessThan(storeTransaction.mock.invocationCallOrder[0]);
  });
});
