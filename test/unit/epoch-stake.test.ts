/**
 * Epoch parameters and stake distributions on the real model in an in-memory SQLite
 * (srv/blockchain/epoch-stake.ts, srv/blockchain/crawler/epoch-data-import.ts).
 */
import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  dropEpochDataAfter, epochDataGaps, poolHashOf, poolIdOf, withoutProposalDeposits, writeEpochParameters, writeStakeDistribution,
} from '../../srv/blockchain/epoch-stake';
import { importEpochData, parseEpochDataLine } from '../../srv/blockchain/crawler/epoch-data-import';

const { SELECT, DELETE, INSERT } = cds.ql;
const PARAMS = 'odatano.cardano.EpochParameters';
const DIST = 'odatano.cardano.EpochStakeDistributions';
const POOLS = 'odatano.cardano.EpochPoolStakes';
const P1 = '11'.repeat(28);
const P2 = '22'.repeat(28);
const NONCE = 'ab'.repeat(32);
const ACCOUNT = 'stake_test1uqrswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpcjx2auh';

const db = () => cds.db as unknown as CapTransaction;
const pools = async (epoch: number) =>
  ((await cds.run(SELECT.from(POOLS).where({ epoch }).orderBy('poolHash'))) as Array<{ poolHash: string; amount: unknown }>)
    .map(r => [r.poolHash, String(r.amount)]);

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const conn = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(conn);
});

beforeEach(async () => {
  for (const e of [PARAMS, DIST, POOLS]) await cds.run(DELETE.from(e));
});

describe('pool IDs', () => {
  it('turn into the key hash and back', () => {
    const id = poolIdOf(P1);
    expect(id).toMatch(/^pool1/);
    expect(poolHashOf(id)).toBe(P1);
  });
});

describe('withoutProposalDeposits', () => {
  const stake = [{ poolHash: P1, amount: 1000n }, { poolHash: P2, amount: 0n }];
  const delegated = { delegations: [{ stakeAddress: ACCOUNT, poolId: poolIdOf(P1) }] };

  it('leaves pools without stake out and takes the deposit off the delegated pool', () => {
    const r = withoutProposalDeposits(stake, { ...delegated, proposals: [{ deposit: '300', returnAccount: ACCOUNT, sinceEpoch: 1 }] });
    expect(r).toEqual({ pools: [{ poolHash: P1, amount: 700n }], deposits: 300n });
  });

  it('ignores a proposal whose return account delegates to no pool', () => {
    const r = withoutProposalDeposits(stake, { delegations: [], proposals: [{ deposit: '300', returnAccount: ACCOUNT, sinceEpoch: 1 }] });
    expect(r).toEqual({ pools: [{ poolHash: P1, amount: 1000n }], deposits: 0n });
  });

  it('refuses a deposit above the stake of its pool, or for a pool without a stake row', () => {
    expect(() => withoutProposalDeposits(stake, { ...delegated, proposals: [{ deposit: '1001', returnAccount: ACCOUNT, sinceEpoch: 1 }] }))
      .toThrow(/less stake/);
    expect(() => withoutProposalDeposits([], { ...delegated, proposals: [{ deposit: '1', returnAccount: ACCOUNT, sinceEpoch: 1 }] }))
      .toThrow(/without stake/);
  });
});

describe('stored epoch data', () => {
  it('replaces the pools of an epoch, and a rollback drops only rows read after the fork', async () => {
    await writeStakeDistribution(db(), { epoch: 11, pools: [{ poolHash: P1, amount: 5n }, { poolHash: P2, amount: 6n }], source: 'ogmios', snapshotSlot: 500 });
    await writeStakeDistribution(db(), { epoch: 11, pools: [{ poolHash: P1, amount: 7n }], source: 'ogmios', snapshotSlot: 500 });
    expect(await pools(11)).toEqual([[P1, '7']]);
    expect(await cds.run(SELECT.one.from(DIST).where({ epoch: 11 }))).toMatchObject({ poolCount: 1, source: 'ogmios' });

    await writeStakeDistribution(db(), { epoch: 5, pools: [{ poolHash: P1, amount: 1n }], source: 'import' });
    await writeEpochParameters(db(), { epoch: 10, nonce: NONCE, maxTxSize: 16384, source: 'ogmios', snapshotSlot: 500, snapshotHash: null });

    await dropEpochDataAfter(db(), 499);
    expect(await pools(11)).toEqual([]);
    expect(await cds.run(SELECT.from(DIST))).toEqual([expect.objectContaining({ epoch: 5 })]);
    expect(await cds.run(SELECT.from(PARAMS))).toEqual([]);
  });

  it('lists the epochs without parameters or stake; parameters only for started epochs', async () => {
    await writeEpochParameters(db(), { epoch: 2, nonce: NONCE, maxTxSize: 1, source: 'import', snapshotSlot: null, snapshotHash: null });
    await writeStakeDistribution(db(), { epoch: 3, pools: [], source: 'import' });
    // the stake of epoch 3 is stored while epoch 2 runs, so epoch 3 has no parameters yet
    expect(await epochDataGaps(db(), 1, null)).toEqual({ fromEpoch: 1, toEpoch: 3, missingParameters: [1], missingStake: [1, 2] });
    expect((await epochDataGaps(db(), 0, 100_000)).toEpoch).toBe(1999);
  });

  it('takes the started epoch from the crawler cursor too', async () => {
    await writeStakeDistribution(db(), { epoch: 3, pools: [], source: 'import' });
    await cds.run(DELETE.from('odatano.cardano.CardanoSyncState'));
    // preview: 86400 slots per epoch, so slot 300000 lies in epoch 3
    await cds.run(INSERT.into('odatano.cardano.CardanoSyncState').entries({ ID: 'SINGLETON', lastSlot: 300_000, lastHeight: 1 }));
    expect((await epochDataGaps(db(), 1, null, 'preview')).missingParameters).toEqual([1, 2, 3]);
    expect((await epochDataGaps(db(), 1, null)).missingParameters).toEqual([1, 2]);
  });
});

describe('importEpochData', () => {
  const file = async (lines: string[]) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'epochs-'));
    const p = path.join(dir, 'epochs.jsonl');
    await fs.writeFile(p, lines.join('\n') + '\n');
    return p;
  };

  it('writes parameters and stake per epoch and keeps what the crawler read', async () => {
    await writeStakeDistribution(db(), { epoch: 9, pools: [{ poolHash: P1, amount: 99n }], source: 'ogmios', snapshotSlot: 1 });
    const filePath = await file([
      JSON.stringify({ epoch: 8, maxTxSize: 16384, nonce: NONCE }),
      JSON.stringify({ epoch: 8, pool: P1, amount: '10' }),
      JSON.stringify({ epoch: 8, pool: P2, amount: '20' }),
      JSON.stringify({ epoch: 9, pool: P1, amount: '30' }),
    ]);
    const progress = await importEpochData({ filePath });

    expect(progress).toEqual({ lines: 4, parameters: 1, stakeEpochs: 1, pools: 2, kept: 1 });
    expect(await pools(8)).toEqual([[P1, '10'], [P2, '20']]);
    expect(await pools(9)).toEqual([[P1, '99']]);
    expect(await cds.run(SELECT.one.from(PARAMS).where({ epoch: 8 }))).toMatchObject({ nonce: NONCE, maxTxSize: 16384, source: 'import' });
  });

  it('refuses stake lines of one epoch that do not stand together', async () => {
    const filePath = await file([
      JSON.stringify({ epoch: 8, pool: P1, amount: '10' }),
      JSON.stringify({ epoch: 9, pool: P1, amount: '10' }),
      JSON.stringify({ epoch: 8, pool: P2, amount: '10' }),
    ]);
    await expect(importEpochData({ filePath })).rejects.toThrow(/line 3: .*sort the file/);
  });

  it('checks every field of a line', () => {
    expect(() => parseEpochDataLine('{', 1)).toThrow(/not JSON/);
    expect(() => parseEpochDataLine(JSON.stringify({ epoch: -1, pool: P1, amount: '1' }), 2)).toThrow(/epoch/);
    expect(() => parseEpochDataLine(JSON.stringify({ epoch: 1, nonce: 'zz', maxTxSize: 1 }), 3)).toThrow(/nonce/);
    expect(() => parseEpochDataLine(JSON.stringify({ epoch: 1, pool: 'pool1x', amount: '1' }), 4)).toThrow(/pool/);
    expect(() => parseEpochDataLine(JSON.stringify({ epoch: 1, pool: P1, amount: 1 }), 5)).toThrow(/amount/);
  });
});
