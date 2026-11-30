import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import { bech32 } from 'bech32';
import {
  EpochParameter, EpochParameters, EpochPoolStake, EpochPoolStakes, EpochStakeDistribution, EpochStakeDistributions,
} from '#cds-models/odatano/cardano';
import type { ProposalDeposits } from './backends/cardano-backend';
import { chunk, IN_CHUNK } from '../utils/collections';
import { BECH32_MAX_LENGTH, EPOCH_CONFIG_BY_NETWORK } from '../utils/const';
import { epochOfSlot } from '../utils/epoch-slots';
import { readCursor } from './crawler/sync-state';

type EpochNetwork = keyof typeof EPOCH_CONFIG_BY_NETWORK;

const { SELECT, UPSERT, DELETE } = cds.ql;

// The epoch nonce, the maximum transaction size and the stake distribution per epoch. The crawler
// writes them with its epoch snapshot; older epochs are imported from a file.

const bytesOf = (b32: string): Buffer => Buffer.from(bech32.fromWords(bech32.decode(b32, BECH32_MAX_LENGTH).words));

/** Pool key hash (hex) of a bech32 pool ID. */
export const poolHashOf = (poolId: string): string => bytesOf(poolId).toString('hex');

/** Bech32 pool ID of a pool key hash (hex). */
export const poolIdOf = (poolHash: string): string => bech32.encode('pool', bech32.toWords(Buffer.from(poolHash, 'hex')), BECH32_MAX_LENGTH);

/** Pool stake as written to EpochPoolStakes. */
export interface PoolStake { poolHash: string; amount: bigint }

// The ledger counts the deposit of an open governance proposal toward the pool its return account
// delegates to. The distribution leaves it out, so it comes off that pool; pools without stake go.
export function withoutProposalDeposits(
  stake: PoolStake[], deposits: ProposalDeposits,
): { pools: PoolStake[]; deposits: bigint } {
  const poolOf = new Map(deposits.delegations.flatMap(d => (d.poolId ? [[bytesOf(d.stakeAddress).toString('hex'), poolHashOf(d.poolId)] as const] : [])));
  const off = new Map<string, bigint>();
  let total = 0n;
  for (const p of deposits.proposals) {
    const pool = poolOf.get(bytesOf(p.returnAccount).toString('hex'));
    if (!pool) continue;
    off.set(pool, (off.get(pool) ?? 0n) + BigInt(p.deposit));
    total += BigInt(p.deposit);
  }
  const pools: PoolStake[] = [];
  for (const e of stake) {
    const amount = e.amount - (off.get(e.poolHash) ?? 0n);
    off.delete(e.poolHash);
    if (amount < 0n) throw new Error(`pool ${e.poolHash} holds less stake than the proposal deposits counted for it`);
    if (amount > 0n) pools.push({ poolHash: e.poolHash, amount });
  }
  if (off.size) throw new Error(`proposal deposits counted for ${off.size} pool(s) without stake`);
  return { pools, deposits: total };
}

/** Proposals the ledger held at the stake snapshot. Read at the tip, only those made before `epoch` count. */
export function openAtSnapshot(deposits: ProposalDeposits, epoch: number, readAt: 'boundary' | 'tip'): ProposalDeposits {
  return readAt === 'boundary' ? deposits : { ...deposits, proposals: deposits.proposals.filter(p => p.sinceEpoch < epoch) };
}

export interface StakeDistribution {
  epoch: number; // epoch the distribution is used in
  pools: PoolStake[];
  source: 'ogmios' | 'import';
  proposalDeposits?: bigint | null;
  proposalsReadAt?: 'boundary' | 'tip' | null;
  snapshotSlot?: number | null;
  snapshotHash?: string | null;
}

/** Replaces the stored distribution of one epoch. */
export async function writeStakeDistribution(tx: CapTransaction, d: StakeDistribution): Promise<void> {
  await tx.run(DELETE.from(EpochPoolStakes).where({ epoch: d.epoch }));
  const rows: EpochPoolStake[] = d.pools.map(p => ({ epoch: d.epoch, poolHash: p.poolHash, poolId: poolIdOf(p.poolHash), amount: p.amount.toString() }));
  for (const part of chunk(rows, IN_CHUNK)) await tx.run(UPSERT.into(EpochPoolStakes).entries(part));
  const header: EpochStakeDistribution = {
    epoch: d.epoch,
    poolCount: d.pools.length,
    totalStake: d.pools.reduce((a, p) => a + p.amount, 0n).toString(),
    proposalDeposits: d.proposalDeposits == null ? null : d.proposalDeposits.toString(),
    proposalsReadAt: d.proposalsReadAt ?? null,
    source: d.source,
    snapshotSlot: d.snapshotSlot ?? null,
    snapshotHash: d.snapshotHash ?? null,
  };
  await tx.run(UPSERT.into(EpochStakeDistributions).entries(header));
}

/** Stores the parameters of one epoch. */
export async function writeEpochParameters(tx: CapTransaction, row: EpochParameter): Promise<void> {
  await tx.run(UPSERT.into(EpochParameters).entries(row));
}

/** Sources of the stored rows, so an import keeps what the crawler read. */
export async function storedSources(tx: CapTransaction, epochs: number[]): Promise<{ parameters: Map<number, string>; stake: Map<number, string> }> {
  const parameters = new Map<number, string>();
  const stake = new Map<number, string>();
  for (const part of chunk(epochs, IN_CHUNK)) {
    const p = await tx.run(SELECT.from(EpochParameters).columns('epoch', 'source').where({ epoch: { in: part } })) as Array<{ epoch: number; source: string }>;
    for (const r of p ?? []) parameters.set(Number(r.epoch), String(r.source));
    const s = await tx.run(SELECT.from(EpochStakeDistributions).columns('epoch', 'source').where({ epoch: { in: part } })) as Array<{ epoch: number; source: string }>;
    for (const r of s ?? []) stake.set(Number(r.epoch), String(r.source));
  }
  return { parameters, stake };
}

/** Drops the rows the crawler read at a block after `forkSlot`; imported rows have no slot and stay. */
export async function dropEpochDataAfter(tx: CapTransaction, forkSlot: number): Promise<void> {
  await tx.run(DELETE.from(EpochParameters).where({ snapshotSlot: { '>': forkSlot } }));
  const stale = await tx.run(SELECT.from(EpochStakeDistributions).columns('epoch').where({ snapshotSlot: { '>': forkSlot } })) as Array<{ epoch: number }>;
  for (const { epoch } of stale ?? []) {
    await tx.run(DELETE.from(EpochPoolStakes).where({ epoch }));
    await tx.run(DELETE.from(EpochStakeDistributions).where({ epoch }));
  }
}

/** Largest epoch range GetEpochDataGaps answers in one call. */
export const MAX_GAP_RANGE = 2000;

// An epoch has parameters only once it started. Stored parameters of epoch p, a stored stake
// distribution of epoch e (read in e - 1) and the crawler cursor each show a started epoch.
async function lastStartedEpoch(tx: CapTransaction, network: EpochNetwork | null, newestParameters: number | null, newestStake: number | null): Promise<number | null> {
  const cursor = network ? await readCursor(tx) : null;
  const started = [newestParameters, newestStake == null ? null : newestStake - 1, network && cursor ? epochOfSlot(network, cursor.lastSlot) : null]
    .filter((e): e is number => e != null);
  return started.length ? Math.max(...started) : null;
}

/** Epochs from `from` to `to` without parameters or without a stake distribution; at most MAX_GAP_RANGE epochs. */
export async function epochDataGaps(
  tx: CapTransaction, from: number, to: number | null, network: EpochNetwork | null = null,
): Promise<{ fromEpoch: number; toEpoch: number; missingParameters: number[]; missingStake: number[] }> {
  const newest = async (entity: typeof EpochParameters | typeof EpochStakeDistributions) => {
    const row = await tx.run(SELECT.one.from(entity).columns('epoch').orderBy('epoch desc')) as { epoch?: number } | undefined;
    return row?.epoch == null ? null : Number(row.epoch);
  };
  const newestParameters = await newest(EpochParameters);
  const newestStake = await newest(EpochStakeDistributions);
  let last = to ?? Math.max(newestParameters ?? from, newestStake ?? from);
  last = Math.min(last, from + MAX_GAP_RANGE - 1);
  const started = await lastStartedEpoch(tx, network, newestParameters, newestStake);
  const range = { epoch: { between: from, and: last } };
  const p = await tx.run(SELECT.from(EpochParameters).columns('epoch').where(range)) as Array<{ epoch: number }>;
  const s = await tx.run(SELECT.from(EpochStakeDistributions).columns('epoch').where(range)) as Array<{ epoch: number }>;
  const hasP = new Set((p ?? []).map(r => Number(r.epoch)));
  const hasS = new Set((s ?? []).map(r => Number(r.epoch)));
  const missingParameters: number[] = [];
  const missingStake: number[] = [];
  for (let e = from; e <= last; e++) {
    if (!hasP.has(e) && (started == null || e <= started)) missingParameters.push(e);
    if (!hasS.has(e)) missingStake.push(e);
  }
  return { fromEpoch: from, toEpoch: last, missingParameters, missingStake };
}
