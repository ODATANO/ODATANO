import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import { createReadStream, promises as fs } from 'fs';
import { createInterface } from 'readline';
import { TransactionValidationError } from '../../utils/errors';
import { storedSources, writeEpochParameters, writeStakeDistribution, type PoolStake } from '../epoch-stake';
import { yieldToEventLoop } from './window-plan';

const logger = cds.log('EpochDataImport');

export interface EpochDataImportProgress {
  lines: number;
  /** Epochs whose parameters were written. */
  parameters: number;
  /** Epochs whose stake distribution was written. */
  stakeEpochs: number;
  /** Pool rows written. */
  pools: number;
  /** Epochs left as the crawler stored them. */
  kept: number;
}

export interface EpochDataImportOptions {
  filePath: string;
  onProgress?: (p: EpochDataImportProgress) => void;
  shouldStop?: () => boolean;
}

type ParameterLine = { epoch: number; maxTxSize: number; nonce: string };
type StakeLine = { epoch: number; pool: string; amount: string };

const HEX64 = /^[0-9a-f]{64}$/;
const HEX56 = /^[0-9a-f]{56}$/;
const DIGITS = /^\d+$/;
const isEpoch = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** One line of the file, checked; throws with the line number. */
export function parseEpochDataLine(text: string, n: number): ParameterLine | StakeLine {
  let l: Record<string, unknown>;
  try {
    l = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new TransactionValidationError(`line ${n}: not JSON`);
  }
  if (!isEpoch(l.epoch)) throw new TransactionValidationError(`line ${n}: epoch must be a non-negative integer`);
  if ('nonce' in l) {
    if (typeof l.nonce !== 'string' || !HEX64.test(l.nonce)) throw new TransactionValidationError(`line ${n}: nonce must be 64 hex characters`);
    if (!Number.isSafeInteger(l.maxTxSize) || (l.maxTxSize as number) <= 0) throw new TransactionValidationError(`line ${n}: maxTxSize must be a positive integer`);
    return { epoch: l.epoch, maxTxSize: l.maxTxSize as number, nonce: l.nonce };
  }
  if (typeof l.pool !== 'string' || !HEX56.test(l.pool)) throw new TransactionValidationError(`line ${n}: pool must be 56 hex characters`);
  if (typeof l.amount !== 'string' || !DIGITS.test(l.amount)) throw new TransactionValidationError(`line ${n}: amount must be a lovelace string`);
  return { epoch: l.epoch, pool: l.pool, amount: l.amount };
}

/** Fails before the run starts when the file cannot be read. */
export async function checkEpochDataFile(filePath: string): Promise<void> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat?.isFile()) throw new TransactionValidationError(`${filePath} is not a readable file`);
}

// Reads epoch parameters and stake per pool from a JSON lines file, stake lines grouped by epoch.
// Epochs the crawler stored keep its rows; imported epochs are replaced by a repeat.
export async function importEpochData(opts: EpochDataImportOptions): Promise<EpochDataImportProgress> {
  const progress: EpochDataImportProgress = { lines: 0, parameters: 0, stakeEpochs: 0, pools: 0, kept: 0 };
  const parameters: ParameterLine[] = [];
  const done = new Set<number>();
  // stake lines of the epoch being read; written when the next epoch starts
  const pending: { epoch: number | null; pools: PoolStake[] } = { epoch: null, pools: [] };

  const flush = async () => {
    const { epoch, pools } = pending;
    if (epoch == null) return;
    pending.epoch = null;
    pending.pools = [];
    done.add(epoch);
    await cds.tx(async (tx: CapTransaction) => {
      if ((await storedSources(tx, [epoch])).stake.get(epoch) === 'ogmios') { progress.kept++; return; }
      await writeStakeDistribution(tx, { epoch, pools, source: 'import' });
      progress.stakeEpochs++;
      progress.pools += pools.length;
    });
    opts.onProgress?.({ ...progress });
    await yieldToEventLoop();
  };

  const input = createReadStream(opts.filePath);
  try {
    for await (const text of createInterface({ input, crlfDelay: Infinity })) {
      progress.lines++;
      if (!text.trim()) continue;
      const line = parseEpochDataLine(text, progress.lines);
      if ('nonce' in line) { parameters.push(line); continue; }
      if (pending.epoch !== line.epoch) {
        if (opts.shouldStop?.()) return progress;
        await flush();
        if (done.has(line.epoch)) throw new TransactionValidationError(`line ${progress.lines}: stake lines of epoch ${line.epoch} are not together; sort the file by epoch`);
        pending.epoch = line.epoch;
      }
      pending.pools.push({ poolHash: line.pool, amount: BigInt(line.amount) });
    }
    await flush();
  } finally {
    input.destroy();
  }

  await cds.tx(async (tx: CapTransaction) => {
    const stored = await storedSources(tx, parameters.map(p => p.epoch));
    for (const p of parameters) {
      if (stored.parameters.get(p.epoch) === 'ogmios') { progress.kept++; continue; }
      await writeEpochParameters(tx, { epoch: p.epoch, nonce: p.nonce, maxTxSize: p.maxTxSize, source: 'import', snapshotSlot: null, snapshotHash: null });
      progress.parameters++;
    }
  });
  opts.onProgress?.({ ...progress });
  logger.info(`epoch data imported: ${progress.parameters} parameter epochs, ${progress.stakeEpochs} stake epochs, ${progress.pools} pools, ${progress.kept} kept`);
  return progress;
}
