import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from '../cardano-client';
import type { CardanoIndexer } from '../cardano-indexer';
import type { ChainSyncBackend, ChainSyncHandle, ChainPoint, PaginatingBackend } from '../backends/cardano-backend';
import type { BlockData, Transaction } from '../../utils/types';
import { ChainSyncClosedError, ChainSyncFrameError, ChainSyncStalledError, ProviderUnavailableError, storedMessage } from '../../utils/errors';
import { chunk, IN_CHUNK } from '../../utils/collections';
import { EPOCH_CONFIG_BY_NETWORK } from '../../utils/const';
import { epochOfSlot } from '../../utils/epoch-slots';
import { topLevelCount } from '../../utils/mappers';
import { emitBlockIndexed, emitReorg } from './hooks';
import { computeUtxoSetLovelace, undoLedgerForTransactions, utxoSetLovelaceDrift } from '../ledger-state';
import { assetSupplyHeight, computeAssetSupply, lowerAssetSupplyHeight, undoAssetSupply } from '../asset-supply';
import { deleteTransactionRows, type TxKey } from '../transaction-rows';
import {
  Blocks,
  Transactions,
  AddressTransactions,
  AddressUTxOs,
  UTxOAssets,
  // The typer appends an underscore to the plural class of this entity name.
  AssetHistory_ as AssetHistory,
  CardanoReorgLog,
  TransactionOutputAssets,
  TransactionInputAssets,
  PoolEpochSnapshots,
  DrepEpochSnapshots,
  EpochLedgerSnapshots,
  EpochParameters,
  EpochStakeDistributions,
} from '#cds-models/odatano/cardano';
import { snapshotAccounts, dropAccountSnapshotsAfter } from './account-snapshots';
import { dropEpochDataAfter } from '../epoch-stake';
import { withCallSignal } from '../backends/call-signal';
import {
  ensureSyncStateSingleton,
  readCursor,
  setUtxoSetState,
  advanceCursor,
  resetCursorTo,
  setSyncStatus,
  recordError,
  tryAcquireCrawlerLease,
  markCrawlerStarted,
  markSyncedAtTip,
  addUtxoSetLovelace,
  renewCrawlerLease,
  type SyncCursor,
  releaseCrawlerLease,
  latchPoisonBlock,
  markNodeBehind,
  recordRollbackRefusal,
  CRAWLER_LEASE_TTL_MS,
  MAX_CONSECUTIVE_ERRORS,
  type CrawlPoint,
  type CrawlSyncStatusValue,
} from './sync-state';

const { SELECT, DELETE, INSERT } = cds.ql;
const logger = cds.log('CardanoCrawler');

const CHAIN_POINT_MISMATCH_PREFIX = 'CHAIN_POINT_MISMATCH:';

class CrawlerStoppedError extends Error {
  constructor() { super('Crawler stopped'); this.name = 'CrawlerStoppedError'; }
}

class CrawlerLeaseLostError extends Error {
  constructor() { super('Crawler DB lease lost'); this.name = 'CrawlerLeaseLostError'; }
}

/** The source a running crawler is currently ingesting from. */
export type CrawlSource = 'chain-sync' | 'pagination';

/** Runtime configuration for the chain crawler (loaded from cds.requires by the server). */
export interface CrawlerConfig {
  enabled: boolean;
  /** Pre-sync origin. Required (slot+hash) when enabled; the crawler resumes from here on a fresh DB. */
  startSlot?: number;
  startBlockHash?: string;
  startHeight?: number;
  /** 'ogmios' = chain-sync only, 'pagination' = Koios or odatano only, 'auto' = chain-sync if available else pagination. */
  source: 'ogmios' | 'pagination' | 'auto';
  /** Blocks fetched per catch-up round (pagination path). */
  batchSize: number;
  /** Stay this many blocks behind the tip to avoid the volatile chain edge. */
  confirmationDepth: number;
  /** Poll cadence when caught up / on transient errors (pagination path). */
  pollIntervalMs: number;
  /** Write mint and burn rows into AssetHistory. Needs no provider call. */
  assetHistory: boolean;
  /** `bare` writes one Assets row per unit from block data. `enrich` also fetches registry data, rate limited. */
  assetCatalogue: 'off' | 'bare' | 'enrich';
  /** Units per second the background enrichment resolves (`assetCatalogue: 'enrich'` only). */
  assetEnrichRate: number;
  /** Snapshot every pool, DRep and the ada pots at each epoch boundary (Ogmios, or Koios at the tip). */
  epochSnapshots: boolean;
  /** Snapshot the reward accounts with the epoch snapshot. Needs `epochSnapshots` and Ogmios. */
  accountSnapshots?: boolean;
  /** Write certificates and withdrawals per block. Ogmios and Koios report them. */
  certificates: boolean;
  /** Maintain the Ledger* UTxO tables. Inactive until `importUtxoSet` has run once. */
  utxoSet: boolean;
  /** Answer 404 for chain data the database lacks instead of asking a provider. Needs a full synced crawl. */
  authoritative?: boolean;
  /** Store a copy of the assets of every input instead of pointing at the stored output. */
  inputAssetCopies?: boolean;
}

// Streams the chain forward from a start block and bulk-indexes it.
// Ogmios chain-sync is the primary source, provider pagination the fallback. Each block is written atomically.
export class CardanoCrawler {
  /** Transient-failure retries per block before giving up. */
  private static readonly PERSIST_RETRIES = 3;
  /** Final persist failures for the same block across restarts before the crawler latches off (poison block). */
  private static readonly POISON_BLOCK_THRESHOLD = 5;
  /** Process-wide, survives instance restarts: the block currently failing and how often. */
  private static poison: { hash: string; failures: number } | null = null;
  /** Errors caused by the block's data. Only these count towards the poison latch, outages never do. */
  private static readonly DATA_REJECTION_PATTERNS: readonly RegExp[] = [
    /unsupported unicode escape sequence/i, // PostgreSQL: U+0000 inside a JSON document
    /invalid byte sequence for encoding/i,  // PostgreSQL: bytes that are not valid UTF-8
    /out of range for type/i,               // PostgreSQL: bigint / integer overflow
    /invalid input syntax for type/i,       // PostgreSQL: NaN or text in a numeric column
    /value too long for type/i,             // PostgreSQL: varchar(n) exceeded
    /numeric value out of range/i,          // HANA / SQL-92
    /inserted value too large for column/i, // HANA
    /string or blob too big/i,              // SQLite
    /datatype mismatch/i,                   // SQLite
  ];
  /** Timeout for direct backend calls (the crawler bypasses the client's resilience layer). */
  private static readonly CALL_TIMEOUT_MS = 60_000;
  /** Epoch snapshots are ~100 batched provider requests on mainnet; wider bound, cancelled by beginHalt. */
  private static readonly SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
  /** One node request per 2000 known accounts; an hour covers a mainnet-sized set. */
  private static readonly ACCOUNT_SNAPSHOT_TIMEOUT_MS = 60 * 60_000;
  /** How long a timed-out snapshot may take to end before the next attempt is allowed. */
  private static readonly SNAPSHOT_ABORT_GRACE_MS = 60_000;
  /** Backoff after a failed snapshot attempt, doubling up to the cap; the marker is only set on success. */
  private static readonly SNAPSHOT_RETRY_BASE_MS = 30_000;
  private static readonly SNAPSHOT_RETRY_MAX_MS = 10 * 60_000;
  /** Retry cadence for a chain-sync backend's init while the crawl runs on pagination. */
  private static readonly CHAIN_SYNC_RETRY_MS = 30_000;
  /** Wait before chain-sync is reopened after the node was found behind the cursor. */
  private static readonly NODE_BEHIND_RETRY_MS = 60_000;
  /** Refused rollbacks that contradict the stored chain before the crawler halts with an error. */
  private static readonly MAX_ROLLBACK_REFUSALS = 5;
  /** At most one node-behind warning per this interval; the rest go to debug. */
  private static readonly NODE_BEHIND_LOG_MS = 10 * 60_000;

  private running = false;
  private chainSyncHandle: ChainSyncHandle | null = null;
  /** What the ingest loop is currently reading from; null while stopped. */
  private activeSource: CrawlSource | null = null;
  /** Chain-sync init retry while on pagination: own timer, in-flight probe, outcome. */
  private chainSyncProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private chainSyncProbe: Promise<void> | null = null;
  private chainSyncRecovered = false;
  /** The detached ingest pipeline. stop() awaits it so teardown never races it. */
  private pipeline: Promise<void> | null = null;
  /** The check of the UTxO set total that runs next to the crawl. It never rejects. */
  private totalCheck: Promise<void> | null = null;
  /** Resolver that cancels a pending poll sleep (set while sleeping). */
  private wake: (() => void) | null = null;
  /** Cancellers for backend waits, so shutdown is not held hostage by their timeout. */
  private readonly callCancels = new Set<() => void>();
  /** Chain-sync callback promises outlive openChainSync(); stop() explicitly drains them. */
  private readonly inFlightCallbacks = new Set<Promise<unknown>>();
  private haltPromise: Promise<void> | null = null;
  /** A block chain-sync cannot deliver; the ingest loop fetches it via pagination, then reopens chain-sync. */
  private frameFailure: ChainSyncFrameError | ChainSyncStalledError | null = null;
  /** The stream closed after making progress; the ingest loop reopens chain-sync at the cursor. */
  private reopenStream = false;
  /** The stream ended on a refused rollback; the ingest loop retries later. */
  private streamRefused = false;
  private rollbackRefusals = 0;
  private nodeBehindLoggedAt = 0;
  /** Blocks persisted by the current chain-sync stream. */
  private blocksThisStream = 0;
  /** Resolves the ingest loop's wait for the current chain-sync stream to end. */
  private streamEnded: (() => void) | null = null;
  /** An open stream that delivers nothing for this long is taken as dead and reopened at the cursor. */
  private static CHAIN_SYNC_IDLE_MS = 5 * 60 * 1000;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Reopens since the last block, so a chain that stands still warns once. */
  private idleReopens = 0;
  private finalStatus: CrawlSyncStatusValue = 'stopped';
  /** Set only by an unrecoverable halt. It clears desiredRunning so restarts stay down. */
  private latchOnHalt = false;
  /** Distance to k at which a block no longer counts as acquirable (the tip moves on while we query). */
  private static readonly SNAPSHOT_WINDOW_MARGIN = 10;
  /** Epoch whose pool/DRep snapshot this process has settled, and the in-flight attempt. */
  private snapshotedEpoch: number | null = null;
  private snapshotInFlight: Promise<void> | null = null;
  /** The snapshot work itself. It can outlive a timed-out attempt until it sees its abort flag. */
  private snapshotWork: Promise<unknown> | null = null;
  /** Consecutive snapshot failures and the earliest time the next attempt may run. */
  private snapshotFailures = 0;
  private accountSnapshotWarned = false;
  private snapshotRetryAfter = 0;
  private leaseHeld = false;
  private leaseHeartbeat: Promise<void> | null = null;
  /** Last successful lease renewal by a block commit (epoch ms). */
  private leaseRenewedAt = 0;
  private leaseWake: (() => void) | null = null;

  constructor(
    private readonly client: CardanoClient,
    private readonly indexer: CardanoIndexer,
    private readonly network: string,
    private readonly config: CrawlerConfig,
    /** Present for production instances created by index.ts; omitted in engine unit tests. */
    private readonly leaseOwner?: string,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  /** True once the crawler halted because of a failure (not via stop() or a lost lease). */
  haltedWithError(): boolean {
    return !this.running && this.finalStatus === 'error';
  }

  /** Source ingested from right now, or null while not running (a crawl degraded to pagination still advances the cursor). */
  getActiveSource(): CrawlSource | null {
    return this.running ? this.activeSource : null;
  }

  /** Start crawling without awaiting the pipeline. Refuses without a start block or cursor, never syncs from genesis. */
  async start(): Promise<void> {
    if (this.running) return;
    if (this.haltPromise) await this.haltPromise;

    const start: CrawlPoint | undefined =
      this.config.startSlot != null && this.config.startBlockHash
        ? { slot: this.config.startSlot, hash: this.config.startBlockHash, height: this.config.startHeight }
        : undefined;
    // Keep running=false until every DB guard succeeds. A cursor read/config error
    // must never leave a healthy-looking crawler behind.
    const cursor = await cds.tx((tx) => ensureSyncStateSingleton(tx, this.network, start));

    if (!cursor.lastBlockHash && !start) {
      logger.error('Crawler start refused: no start block configured and no existing cursor. Set crawler.startSlot + crawler.startBlockHash.');
      return;
    }

    if (this.leaseOwner) {
      const leaseOwner = this.leaseOwner;
      // One transaction, so a status left as 'synced' is never read together with the new lease.
      this.leaseHeld = await cds.tx(async (tx) => {
        if (!(await tryAcquireCrawlerLease(tx, leaseOwner))) return false;
        await markCrawlerStarted(tx, leaseOwner);
        return true;
      });
      if (!this.leaseHeld) {
        logger.info('Crawler start skipped: another instance owns the DB lease or the cluster is paused.');
        return;
      }
    } else {
      await cds.tx((tx) => markCrawlerStarted(tx));
    }

    this.running = true;
    // Hand the analytics coverage to the indexer before the first block is written.
    this.indexer.configureCrawlCoverage({
      assetHistory: this.config.assetHistory,
      assetCatalogue: this.config.assetCatalogue,
      assetEnrichRate: this.config.assetEnrichRate,
      certificates: this.config.certificates,
      utxoSet: this.config.utxoSet,
      authoritative: this.config.authoritative ?? false,
      inputAssetCopies: this.config.inputAssetCopies ?? false,
    });
    // Ledger state is only applied after an imported snapshot.
    if (this.config.utxoSet) {
      const u = cursor.utxoSet;
      // Blocks crawled while the mode was off never reached the ledger tables, so the set is stale.
      const lastApplied = u.appliedSlot ?? u.anchorSlot;
      if (u.status === 'active' && lastApplied != null && cursor.lastSlot > lastApplied) {
        const error = `cursor at slot ${cursor.lastSlot} is past the last ledger-applied slot ${lastApplied}: blocks were crawled without the set; re-import`;
        await cds.tx((tx) => setUtxoSetState(tx, { status: 'invalid', error }));
        u.status = 'invalid';
        u.error = error;
      }
      if (u.status === 'active' && u.anchorSlot != null && u.anchorHash) {
        this.indexer.setUtxoAnchor({ slot: u.anchorSlot, hash: u.anchorHash });
        void this.indexer.paymentCredentialsReady();
        logger.info(`UTxO set active from anchor ${u.anchorSlot}/${u.anchorHash}, ledger tables are maintained`);
      } else {
        this.indexer.setUtxoAnchor(null);
        logger.error(
          `crawler.utxoSet is enabled but the UTxO set is "${u.status}"${u.error ? ` (${u.error})` : ''}: ` +
          'ledger tables are not maintained until importUtxoSet has run (pause the crawler first)'
        );
      }
    } else {
      this.indexer.setUtxoAnchor(null);
    }
    this.startLeaseHeartbeat();

    // A pipeline crash must show on the cursor, or the crawler looks healthy while idle.
    // The sums run inside the pipeline, so a long first computation never delays the server start.
    this.pipeline = this.computeMissingSums(cursor).then(() => {
      this.totalCheck = this.verifyUtxoSetTotal(cursor);
      return this.runIngestPipeline();
    }).catch(async (err) => {
      if (err instanceof CrawlerStoppedError || err instanceof CrawlerLeaseLostError) {
        await this.halt('stopped');
        return;
      }
      logger.error('Ingest pipeline crashed:', err);
      const streak = await this.recordCrawlerError(err);
      await this.halt(streak < 0 ? 'stopped' : 'error');
    });
  }

  /** Runs `work` in a transaction that commits only while the lease is held. */
  private async underLease(work: (tx: CapTransaction) => Promise<void>): Promise<void> {
    await cds.tx(async (tx) => {
      await work(tx);
      if (this.leaseOwner && !(await renewCrawlerLease(tx, this.leaseOwner))) throw new CrawlerLeaseLostError();
    });
  }

  // Sums the crawler keeps per block, computed here only when missing. Runs before the first
  // block, because these statements overwrite what a block would add to.
  private async computeMissingSums(cursor: SyncCursor): Promise<void> {
    if (this.indexer.getUtxoAnchor() && cursor.utxoSet.lovelace == null) {
      let total: string | null = null;
      await this.underLease(async (tx) => { total = await computeUtxoSetLovelace(tx); });
      logger.info(`UTxO set total computed: ${total} lovelace`);
    }
    if (this.config.assetHistory && (await cds.tx((tx) => assetSupplyHeight(tx))) == null) {
      const started = Date.now();
      await this.underLease((tx) => computeAssetSupply(tx, cursor.lastHeight));
      logger.info(`Asset supply sums computed up to height ${cursor.lastHeight} in ${Date.now() - started} ms`);
    }
  }

  // Checks the stored UTxO set total against the address sums while blocks are applied, and
  // corrects it by the difference. A failure is logged and never stops the crawl.
  private async verifyUtxoSetTotal(cursor: SyncCursor): Promise<void> {
    if (!this.indexer.getUtxoAnchor() || cursor.utxoSet.lovelace == null) return;
    const started = Date.now();
    try {
      const drift = await cds.tx((tx) => utxoSetLovelaceDrift(tx));
      if (!this.running || drift == null) return;
      if (drift !== 0n) await this.underLease((tx) => addUtxoSetLovelace(tx, drift));
      if (drift === 0n) logger.info(`UTxO set total verified in ${Date.now() - started} ms`);
      else logger.warn(`UTxO set total corrected by ${drift} lovelace`);
    } catch (err) {
      if (!(err instanceof CrawlerLeaseLostError)) logger.warn('UTxO set total could not be verified:', err);
    }
  }

  /** Stop crawling and await the in-flight step, so callers can tear down backends and the DB. */
  async stop(finalStatus: CrawlSyncStatusValue = 'stopped'): Promise<void> {
    this.beginHalt(finalStatus);
    if (this.haltPromise) await this.haltPromise;
    this.pipeline = null;
  }

  // Halt without awaiting the pipeline, so it is safe to call from inside it.
  // `latch` keeps the crawler down across restarts. Use it only for misconfiguration, never for outages.
  private async halt(finalStatus: CrawlSyncStatusValue = 'stopped', latch = false): Promise<void> {
    this.beginHalt(finalStatus, latch);
  }

  /** Start teardown without awaiting it, so tracked callbacks can halt from inside themselves. */
  private beginHalt(finalStatus: CrawlSyncStatusValue, latch = false): void {
    if (latch) this.latchOnHalt = true;
    // Once a real failure was observed, a concurrent shutdown must not hide it.
    if (this.finalStatus !== 'error' || finalStatus === 'error') this.finalStatus = finalStatus;
    this.running = false;
    this.activeSource = null;
    // Background asset enrichment belongs to the crawl and must not outlive it.
    this.indexer.stopAssetEnrichment();
    this.wake?.(); // cancel a pending poll sleep so the loop exits now
    this.clearIdleWatchdog();
    this.stopChainSyncProbing();
    this.streamEnded?.(); // release the ingest loop, the pipeline is awaited below
    this.leaseWake?.();
    for (const cancel of [...this.callCancels]) cancel();
    if (this.haltPromise) return;

    this.haltPromise = Promise.resolve().then(async () => {
      const handle = this.chainSyncHandle;
      this.chainSyncHandle = null;
      if (handle) {
        try { await handle.close(); } catch (e) { logger.warn('chain-sync close failed:', e); }
      }

      // Pagination work lives in pipeline; streamed work lives in callback promises.
      // Drain both before releasing the lease or reporting the terminal state.
      const pipeline = this.pipeline;
      if (pipeline) await pipeline.catch(() => undefined);
      while (this.inFlightCallbacks.size) {
        await Promise.allSettled([...this.inFlightCallbacks]);
      }
      if (this.leaseHeartbeat) await this.leaseHeartbeat.catch(() => undefined);
      if (this.chainSyncProbe) await this.chainSyncProbe.catch(() => undefined);
      if (this.totalCheck) await this.totalCheck;
      this.totalCheck = null;

      try {
        if (this.leaseOwner && this.leaseHeld) {
          await cds.tx((tx) => releaseCrawlerLease(tx, this.leaseOwner!, this.finalStatus, this.latchOnHalt));
          this.leaseHeld = false;
        } else if (!this.leaseOwner) {
          await cds.tx((tx) => setSyncStatus(tx, this.finalStatus, this.latchOnHalt));
        }
      } catch { /* best effort during teardown */ }
    });
  }

  private async runIngestPipeline(): Promise<void> {
    while (this.running) {
      const chainSync = this.config.source !== 'pagination' ? this.client.getChainSyncBackend() : null;
      if (chainSync) {
        // One pass per chain-sync stream. An unparseable frame ends the stream, not the crawler:
        // pagination fetches that block, then chain-sync takes over again. Other errors halt.
        while (this.running) {
          const streamEnd = new Promise<void>((resolve) => { this.streamEnded = resolve; });
          try {
            await this.runChainSync(chainSync);
          } catch (err) {
            // With 'auto' an open that fails while the node replays falls back to pagination.
            if (!this.running || err instanceof CrawlerStoppedError || err instanceof CrawlerLeaseLostError) throw err;
            if (this.config.source !== 'auto' || !this.client.getPaginatingBackend()) throw err;
            logger.warn(`chain-sync could not be opened (${err instanceof Error ? err.message : String(err)}), crawling on pagination until it opens again`);
            await this.runPagination({ untilChainSync: true });
            continue;
          }
          if (!this.chainSyncHandle) return; // open refused, halted, or stop() raced us
          await streamEnd;

          const failure = this.takeFrameFailure();
          if (!this.running) return;
          if (this.reopenStream) { this.reopenStream = false; continue; }
          if (this.streamRefused) {
            this.streamRefused = false;
            if (this.config.source === 'auto' && this.client.getPaginatingBackend()) await this.runPagination({ untilChainSync: true });
            else await this.sleep(CardanoCrawler.NODE_BEHIND_RETRY_MS);
            continue;
          }
          if (failure?.height == null) return;
          logger.warn(
            `chain-sync cannot deliver block ${failure.height}, switching to pagination until it is behind the cursor`
          );
          await this.runPagination({ untilHeight: failure.height + 1 });
        }
        return;
      }
      if (this.config.source === 'ogmios') {
        // 'ogmios' means chain-sync only. Never fall back to pagination the operator opted out of.
        logger.error("Crawler source is 'ogmios' but no chain-sync backend is available. Crawler not started (use source 'auto' to allow pagination fallback).");
        await this.halt('error', true); // config error: a restart cannot fix it
        return;
      }
      if (this.config.source === 'pagination') {
        await this.runPagination();
        return;
      }
      // 'auto' with no usable chain-sync backend (typical while the node still replays after a
      // restart): crawl on pagination and keep retrying chain-sync.
      logger.warn('No chain-sync backend usable, crawling on pagination and retrying chain-sync periodically');
      await this.runPagination({ untilChainSync: true });
      // Returned because chain-sync came back (or we stopped): the loop reopens it.
    }
  }

  // Retry the chain-sync init on its own timer, because a poll sleep can last an hour.
  // On success the sleep is cut short and the ingest loop reopens chain-sync.
  private startChainSyncProbing(): void {
    this.chainSyncRecovered = false;
    // The startup init has just failed, so give the node a full interval first.
    this.scheduleChainSyncProbe();
  }

  private scheduleChainSyncProbe(): void {
    if (!this.running || this.chainSyncRecovered || this.chainSyncProbeTimer) return;
    const timer = setTimeout(() => {
      this.chainSyncProbeTimer = null;
      if (!this.running || this.chainSyncRecovered) return;
      this.chainSyncProbe = this.client.recoverChainSyncBackend()
        .then((backend) => {
          if (!backend || !this.running) return;
          this.chainSyncRecovered = true;
          this.wake?.(); // a poll sleep must not hold the handover back
        })
        .catch((err) => logger.debug('chain-sync probe failed:', err))
        .finally(() => {
          this.chainSyncProbe = null;
          this.scheduleChainSyncProbe();
        });
    }, CardanoCrawler.CHAIN_SYNC_RETRY_MS);
    timer.unref?.(); // never keep the process alive for a probe
    this.chainSyncProbeTimer = timer;
  }

  private stopChainSyncProbing(): void {
    if (!this.chainSyncProbeTimer) return;
    clearTimeout(this.chainSyncProbeTimer);
    this.chainSyncProbeTimer = null;
  }

  /** Bound a direct backend call. These calls bypass the client's timeout and circuit breaker. */
  private withTimeout<T>(p: Promise<T>, label: string, ms = CardanoCrawler.CALL_TIMEOUT_MS, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      let cancel: () => void;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.callCancels.delete(cancel);
        cb();
      };
      timer = setTimeout(
        () => finish(() => { onTimeout?.(); reject(new ProviderUnavailableError(`${label} timed out`, 'crawler', ms)); }),
        ms,
      );
      timer.unref?.(); // never keep the process alive for a watchdog timer
      cancel = () => finish(() => reject(new CrawlerStoppedError()));
      this.callCancels.add(cancel);
      p.then(
        (v) => finish(() => resolve(v)),
        (e) => finish(() => reject(e)),
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Chain-sync (Ogmios): primary source, reorg-aware
  // ---------------------------------------------------------------------------

  private async runChainSync(backend: ChainSyncBackend): Promise<void> {
    const cursor = await cds.tx((tx) => readCursor(tx));
    const points = await this.buildIntersectionPoints(cursor);
    if (!points.length) {
      // start() already refuses this state.
      logger.error('Chain-sync refused: no resume point (configured start block or cursor) available.');
      await this.halt('error', true); // config error: a restart cannot fix it
      return;
    }

    this.blocksThisStream = 0;
    const handle = await backend.openChainSync(points, {
      rollForward: (block, txs, tip) => this.trackCallback(async () => {
        if (!this.running) return;
        this.clearIdleWatchdog();
        if (await this.persistBlock(block, txs, tip, true)) {
          this.blocksThisStream++;
          this.idleReopens = 0;
          this.rollbackRefusals = 0;
        }
        this.armIdleWatchdog();
      }),
      rollBackward: (point, tip) => this.trackCallback(async () => {
        if (!this.running) return;
        this.clearIdleWatchdog();
        // Ogmios always opens the stream with a rollBackward to the intersection. That is the
        // handshake, not a reorg, so only roll back when the point differs from the cursor.
        const current = await cds.tx((tx) => readCursor(tx));
        if (point !== 'origin' && current?.lastBlockHash === point.hash) {
          logger.debug(`chain-sync intersection acknowledged at slot ${point.slot}, no reorg`);
          // No block follows a cursor at the tip, so the handshake is where 'synced' is written.
          if (this.atTip({ slot: current.lastSlot, height: current.lastHeight > 0 ? current.lastHeight : null }, tip)) {
            const leaseHeld = await cds.tx((tx) => markSyncedAtTip(tx, tip, this.leaseOwner));
            if (!leaseHeld) { await this.halt('stopped'); return; }
          }
        } else {
          const refusal = await this.rollbackRefusal(point, tip, current);
          if (refusal?.nodeBehind) {
            await this.waitForNode(refusal.reason);
            return;
          }
          if (refusal) {
            await this.refuseRollback(refusal.reason);
            return;
          }
          await this.handleReorg(point);
        }
        this.armIdleWatchdog();
      }),
      onError: (err) => this.trackCallback(async () => {
        if (err instanceof CrawlerStoppedError || err instanceof CrawlerLeaseLostError) return;
        // An unparseable frame is a fault of that one block. Pagination can still fetch it.
        if (err instanceof ChainSyncFrameError && this.canDegradeToPagination(err)) {
          await this.degradeToPagination(err);
          return;
        }
        // Socket dropped. After progress, reopen at the cursor. Without progress the server
        // cannot decode the next block, so fetch that block over pagination first.
        if (err instanceof ChainSyncClosedError) {
          if (this.blocksThisStream > 0) {
            logger.warn(`${err.message} after ${this.blocksThisStream} block(s), reopening chain-sync at the cursor`);
            await this.endStream(() => { this.reopenStream = true; });
            return;
          }
          const cursor = await cds.tx((tx) => readCursor(tx));
          if (cursor && this.config.source !== 'ogmios' && this.client.getPaginatingBackend()) {
            await this.degradeToPagination(new ChainSyncStalledError(cursor.lastHeight + 1, err.message));
            return;
          }
        }
        // Record and halt, so the cursor shows 'error' instead of a healthy-looking hang.
        const streak = await this.recordCrawlerError(err);
        logger.error('Chain-sync stream error, stopping crawler:', err);
        await this.halt(streak < 0 ? 'stopped' : 'error');
      }),
    });

    // stop() may have raced the async open. Close the fresh socket instead of leaking it.
    if (!this.running) {
      try { await handle.close(); } catch { /* best effort */ }
      return;
    }
    this.chainSyncHandle = handle;
    this.activeSource = 'chain-sync';
    this.armIdleWatchdog();
    logger.info(`Crawler running (chain-sync) from ${points[0].hash} (+${points.length - 1} fallback intersection point(s))`);
  }

  // Starts the silence timer of the open stream. It runs only between frames, so a block that
  // takes long to store never counts as silence. A half-open socket sends neither frames nor a close.
  private armIdleWatchdog(): void {
    this.clearIdleWatchdog();
    if (!this.running || !this.chainSyncHandle) return;
    const idleMs = CardanoCrawler.CHAIN_SYNC_IDLE_MS;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.running || !this.chainSyncHandle) return;
      const message = `chain-sync delivered nothing for ${Math.round(idleMs / 1000)} s, reopening at the cursor`;
      if (this.idleReopens++ === 0) logger.warn(message);
      else logger.debug(message);
      void this.trackCallback(() => this.endStream(() => { this.reopenStream = true; }));
    }, idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdleWatchdog(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Read and clear the pending frame failure, so each stream starts from a clean slate. */
  private takeFrameFailure(): ChainSyncFrameError | ChainSyncStalledError | null {
    const failure = this.frameFailure;
    this.frameFailure = null;
    return failure;
  }

  private canDegradeToPagination(err: ChainSyncFrameError): boolean {
    return err.height != null
      && this.config.source !== 'ogmios'
      && !!this.client.getPaginatingBackend();
  }

  /** End the stream so the ingest loop passes the bad block on pagination. Records first, so `lastError` names it. */
  private async degradeToPagination(err: ChainSyncFrameError | ChainSyncStalledError): Promise<void> {
    const streak = await this.recordCrawlerError(err);
    if (streak < 0) { await this.halt('stopped'); return; }
    logger.error('Chain-sync cannot deliver a block, continuing on pagination:', err.message);
    await this.endStream(() => { this.frameFailure = err; });
  }

  /** Close the current chain-sync stream and hand the decision in `mark` to the ingest loop. */
  private async endStream(mark: () => void): Promise<void> {
    mark();
    this.clearIdleWatchdog();
    const handle = this.chainSyncHandle;
    this.chainSyncHandle = null;
    if (handle) {
      try { await handle.close(); } catch (e) { logger.warn('chain-sync close failed:', e); }
    }
    this.streamEnded?.();
  }

  // Intersection points, newest first: cursor, crawled ancestors, configured start block.
  // The ancestors let the node find the last common block if the cursor was orphaned.
  private async buildIntersectionPoints(cursor: Awaited<ReturnType<typeof readCursor>>): Promise<ChainPoint[]> {
    const points: ChainPoint[] = [];
    const seen = new Set<string>();
    const add = (p: ChainPoint | null | undefined) => {
      if (!p?.hash || seen.has(p.hash)) return;
      seen.add(p.hash);
      points.push(p);
    };

    if (cursor?.lastBlockHash) {
      add({ slot: cursor.lastSlot, hash: cursor.lastBlockHash, height: cursor.lastHeight });

      // Dense over the last DENSE_DEPTH blocks (real rollbacks are shallow and must intersect
      // exactly), doubling after that for deep-reorg reach without hundreds of points.
      const DENSE_DEPTH = 10;
      const heights: number[] = [];
      const pushHeight = (height: number) => { if (height > 0 && !heights.includes(height)) heights.push(height); };
      for (let step = 1; step <= DENSE_DEPTH; step++) pushHeight(cursor.lastHeight - step);
      // A fork is never deeper than k, so no ancestor below that is offered.
      const k = this.securityParam();
      for (let step = 16; step <= k; step *= 2) pushHeight(cursor.lastHeight - step);
      pushHeight(cursor.lastHeight - k);
      if (heights.length) {
        const rows = await cds.tx((tx) => tx.run(
          SELECT.from(Blocks).columns('height', 'slot', 'hash').where({ height: { in: heights } }),
        )) as Array<{ height?: number; slot?: number; hash?: string }>;
        for (const row of (rows ?? []).sort((a, b) => Number(b.height ?? 0) - Number(a.height ?? 0))) {
          if (row.hash && row.slot != null) add({ slot: Number(row.slot), hash: row.hash, height: Number(row.height) });
        }
      }
    }

    if (this.config.startBlockHash && this.config.startSlot != null) {
      add({ slot: this.config.startSlot, hash: this.config.startBlockHash, height: this.config.startHeight });
    }
    return points;
  }

  // The first block of a Byron epoch follows that epoch's boundary block, which has no height and
  // is never stored. Its parent hash names that block, not the last stored one.
  private followsByronBoundary(block: BlockData, parentSlot: number): boolean {
    const cfg = EPOCH_CONFIG_BY_NETWORK[this.network as keyof typeof EPOCH_CONFIG_BY_NETWORK];
    if (!cfg || block.slot == null || block.slot >= cfg.shelleyStartSlot) return false;
    // a Byron epoch is 10k slots long
    const byronEpoch = (slot: number) => Math.floor(slot / (10 * cfg.securityParam));
    return byronEpoch(block.slot) > byronEpoch(parentSlot);
  }

  /** Blocks the node can roll back at most (Praos `k`). */
  private securityParam(): number {
    return EPOCH_CONFIG_BY_NETWORK[this.network as keyof typeof EPOCH_CONFIG_BY_NETWORK]?.securityParam
      ?? EPOCH_CONFIG_BY_NETWORK.mainnet.securityParam;
  }

  // Why a rollBackward must not be executed, or null for a real fork. A fork is at most k blocks
  // deep, its point is a stored block, and the new chain is not shorter than the cursor.
  // `nodeBehind` = the node's tip is below the cursor, so waiting resolves it; the rest contradict the stored chain.
  private async rollbackRefusal(
    point: ChainPoint | 'origin',
    tip: ChainPoint | undefined,
    cursor: Awaited<ReturnType<typeof readCursor>>,
  ): Promise<{ reason: string; nodeBehind: boolean } | null> {
    if (!cursor?.lastBlockHash) return null;
    if (tip?.height != null && cursor.lastHeight > 0 && tip.height < cursor.lastHeight) {
      return { reason: `the node's tip ${tip.height} is behind the cursor at block ${cursor.lastHeight}`, nodeBehind: true };
    }
    if (point === 'origin') return { reason: `the node rolled back to genesis while the cursor is at block ${cursor.lastHeight}`, nodeBehind: false };
    const isStart = point.hash === this.config.startBlockHash;
    let pointHeight = point.height ?? (isStart ? this.config.startHeight : undefined) ?? null;
    if (!isStart) {
      const stored = await cds.tx((tx) => tx.run(SELECT.one.from(Blocks).columns('hash', 'height').where({ hash: point.hash }))) as { height?: number | string | null } | undefined;
      if (!stored) return { reason: `the rollback point ${point.hash} at slot ${point.slot} is not a stored block`, nodeBehind: false };
      if (pointHeight == null && stored.height != null) pointHeight = Number(stored.height);
    }
    // The depth is the crawled chain between the point and the cursor; lazily stored tip blocks do not count.
    const k = this.securityParam();
    let depth: number;
    if (pointHeight != null && cursor.lastHeight > 0) {
      depth = cursor.lastHeight - pointHeight;
    } else {
      const after = await cds.tx((tx) => tx.run(
        SELECT.from(Blocks).columns('hash').where({ slot: { '>': point.slot, '<=': cursor.lastSlot } }).limit(k + 1)
      )) as unknown[];
      depth = (after ?? []).length;
    }
    if (depth > k) return { reason: `a rollback to slot ${point.slot} would remove more than k=${k} blocks`, nodeBehind: false };
    return null;
  }

  // Ends the stream without deleting anything and records why. The ingest loop tries again later,
  // when the node has caught up and intersects at the cursor.
  private async waitForNode(reason: string): Promise<void> {
    const now = Date.now();
    if (now - this.nodeBehindLoggedAt >= CardanoCrawler.NODE_BEHIND_LOG_MS) {
      logger.warn(`chain-sync rollback refused, nothing deleted: ${reason}. Waiting for the node`);
      this.nodeBehindLoggedAt = now;
    } else {
      logger.debug(`chain-sync rollback refused, nothing deleted: ${reason}`);
    }
    const recorded = await cds.tx((tx) => markNodeBehind(tx, reason, this.leaseOwner)).catch((err: unknown) => {
      logger.error('node-behind state could not be written:', err);
      return true;
    });
    if (!recorded) { await this.halt('stopped'); return; }
    await this.endStream(() => { this.streamRefused = true; });
  }

  // A rollback that contradicts the stored chain: nothing is deleted, the status turns error, and
  // after MAX_ROLLBACK_REFUSALS in a row the crawler halts until resumeCrawler.
  private async refuseRollback(reason: string): Promise<void> {
    this.rollbackRefusals++;
    logger.error(`chain-sync rollback refused, nothing deleted: ${reason} (${this.rollbackRefusals} of ${CardanoCrawler.MAX_ROLLBACK_REFUSALS})`);
    const streak = await cds.tx((tx) => recordRollbackRefusal(tx, reason, this.leaseOwner)).catch((err: unknown) => {
      logger.error('rollback refusal could not be written:', err);
      return 0;
    });
    if (streak < 0) { await this.halt('stopped'); return; }
    if (this.rollbackRefusals >= CardanoCrawler.MAX_ROLLBACK_REFUSALS) {
      logger.error(`chain-sync keeps asking for a rollback the stored chain contradicts; crawler halted until resumeCrawler. Check that Ogmios serves the configured network and node: ${reason}`);
      await this.halt('error', true);
      return;
    }
    await this.endStream(() => { this.streamRefused = true; });
  }

  /** Track streamed callbacks because closing a socket does not imply DB callbacks finished. */
  private trackCallback<T>(callback: () => Promise<T>): Promise<T> {
    const promise = Promise.resolve().then(callback);
    this.inFlightCallbacks.add(promise);
    void promise.then(
      () => this.inFlightCallbacks.delete(promise),
      () => this.inFlightCallbacks.delete(promise),
    );
    return promise;
  }

  // ---------------------------------------------------------------------------
  // Pagination (Koios, odatano): fallback source
  // ---------------------------------------------------------------------------

  /** `untilHeight` returns once the cursor reaches it. `untilChainSync` returns once chain-sync is usable again. */
  private async runPagination(opts: { untilHeight?: number; untilChainSync?: boolean } = {}): Promise<void> {
    if (opts.untilChainSync) this.startChainSyncProbing();
    try {
      await this.paginate(opts);
    } finally {
      this.stopChainSyncProbing();
    }
  }

  private async paginate({ untilHeight, untilChainSync = false }: { untilHeight?: number; untilChainSync?: boolean }): Promise<void> {
    const backend = this.client.getPaginatingBackend();
    if (!backend) {
      logger.error('No paginating backend available: cannot crawl without Ogmios, Koios or odatano');
      await this.halt('error', true); // config error: a restart cannot fix it
      return;
    }
    backend.configureCrawl?.({ certificates: this.config.certificates });
    this.activeSource = 'pagination';
    logger.info('Crawler running (pagination)');

    // Tip cache, refreshed only when the cursor reaches the cached target.
    let tip: BlockData | null = null;
    let target = Number.NEGATIVE_INFINITY;

    while (this.running) {
      try {
        if (untilChainSync && this.chainSyncRecovered) {
          logger.info('chain-sync backend usable again, leaving pagination');
          return;
        }

        const cursor = await cds.tx((tx) => readCursor(tx));
        if (!cursor?.lastBlockHash) {
          logger.error('Pagination refused: cursor has no resume block hash.');
          await this.halt('error', true); // broken precondition: a restart cannot fix it
          return;
        }

        if (untilHeight != null && cursor.lastHeight >= untilHeight) {
          logger.info(`pagination reached block ${cursor.lastHeight}, handing back to chain-sync`);
          return;
        }

        if (!tip || cursor.lastHeight >= target) {
          tip = await this.withTimeout(this.client.getLatestBlock(), 'getLatestBlock');
          target = (tip.height ?? 0) - this.config.confirmationDepth;
        }
        const tipHeight = tip.height ?? 0;
        // An unknown tip slot means "not at tip". A 0 fallback would mark every block 'synced'.
        const tipPoint: ChainPoint | undefined = tip.slot != null
          ? { slot: tip.slot, hash: tip.hash, height: tipHeight }
          : undefined;

        if (cursor.lastHeight >= target) {
          const statusWritten = await cds.tx(async (tx) => {
            if (this.leaseOwner && !(await renewCrawlerLease(tx, this.leaseOwner))) return false;
            await setSyncStatus(tx, 'synced');
            return true;
          });
          if (!statusWritten) { await this.halt('stopped'); return; }
          await this.pollPause(untilChainSync);
          continue;
        }

        const blocks = await this.withTimeout(
          // Cursor height as a hint. Height 0 can mean unknown on a fresh start.
          backend.getNextBlocks(cursor.lastBlockHash, this.config.batchSize, cursor.lastHeight > 0 ? cursor.lastHeight : undefined),
          'getNextBlocks',
        );
        if (!blocks.length) { await this.pollPause(untilChainSync); continue; }

        // Each block must name the one before it. A different parent means the cursor was orphaned.
        let parent = { hash: cursor.lastBlockHash, slot: cursor.lastSlot };
        for (const block of blocks) {
          if (block.previousHash != null && block.previousHash !== parent.hash && !this.followsByronBoundary(block, parent.slot)) {
            throw new Error(`${CHAIN_POINT_MISMATCH_PREFIX} block ${block.hash} at height ${block.height ?? '?'} follows ${block.previousHash}, not ${parent.hash}`);
          }
          parent = { hash: block.hash, slot: block.slot ?? parent.slot };
        }

        for (const block of blocks) {
          if (!this.running) break;
          if ((block.height ?? 0) > target) break; // stay behind the confirmation window
          const txs = await this.withTimeout(backend.getBlockTransactions(block.hash, block.txCount), 'getBlockTransactions');
          const ok = await this.persistBlock(block, txs, tipPoint);
          if (!ok) return; // persistBlock already recorded + halted
          // Chain-sync came back mid-batch. Streaming the rest is cheaper than fetching it.
          if (untilChainSync && this.chainSyncRecovered) break;
        }
      } catch (err) {
        if (!this.running || err instanceof CrawlerStoppedError) return;

        // Only an explicit chain point mismatch suggests an orphaned cursor.
        // Outages back off instead of starting up to 100 more provider calls.
        if (err instanceof Error && err.message.startsWith(CHAIN_POINT_MISMATCH_PREFIX)) {
          const recovered = await this.tryReorgRecovery(backend).catch(() => false);
          if (recovered) continue;
          if (!this.running) return;
        }

        const streak = await this.recordCrawlerError(err);
        if (streak < 0) { await this.halt('stopped'); return; }
        logger.error(`pagination round failed (error streak ${streak}):`, err);
        if (streak >= MAX_CONSECUTIVE_ERRORS) { await this.halt('error'); return; }
        await this.pollPause(untilChainSync);
      }
    }
  }

  /** Skipped when a chain-sync handover is due, since the probe's wake-up only reaches a running sleep. */
  private async pollPause(untilChainSync: boolean): Promise<void> {
    if (untilChainSync && this.chainSyncRecovered) return;
    await this.sleep(this.config.pollIntervalMs);
  }

  // Walk back by height until the on-chain hash matches the stored one. That height is the fork point.
  // Returns false if the cursor block still matches, so the error counts as transient.
  private async tryReorgRecovery(backend: PaginatingBackend): Promise<boolean> {
    if (!this.running) return false;
    const cursor = await cds.tx((tx) => readCursor(tx));
    if (!cursor || !cursor.lastBlockHash) return false;

    const MAX_DEPTH = 100;
    const floor = Math.max(0, cursor.lastHeight - MAX_DEPTH);
    for (let h = cursor.lastHeight; h > floor; h--) {
      if (!this.running) return false;
      let onChain: BlockData;
      try {
        onChain = await this.withTimeout(backend.getBlockByHeight(h), `getBlockByHeight(${h})`);
      } catch {
        // One unavailable height means the provider cannot currently prove a fork.
        // Abort this recovery round instead of multiplying a provider outage by 100.
        return false;
      }
      if (!this.running) return false;
      const ours = await cds.tx((tx) => tx.run(SELECT.one.from(Blocks).where({ height: h }))) as { hash?: string } | undefined;
      if (ours?.hash && onChain.hash === ours.hash) {
        if (h === cursor.lastHeight) return false; // tip still matches → not a reorg
        // A null slot would make forkSlot 0 and wipe all crawled data.
        if (onChain.slot == null) return false;
        await this.handleReorg({ slot: onChain.slot, hash: onChain.hash, height: h });
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Persist + reorg (shared)
  // ---------------------------------------------------------------------------

  // Pagination stays confirmationDepth behind the tip on purpose, so that distance counts as at
  // the tip. Without heights the slot decides.
  private atTip(point: { slot?: number | null; height?: number | null }, tip: ChainPoint | undefined): tip is ChainPoint {
    if (!tip) return false;
    if (tip.height != null && point.height != null) return tip.height - point.height <= this.config.confirmationDepth;
    return point.slot != null && point.slot >= tip.slot;
  }

  /** Persist one block atomically and advance the cursor. Returns false when the crawler stopped. */
  private async persistBlock(block: BlockData, txs: Transaction[], tip?: ChainPoint, fromChainSync = false): Promise<boolean> {
    const counted = topLevelCount(txs);
    if (counted !== block.txCount) {
      throw new ProviderUnavailableError(
        `Incomplete block ${block.hash}: backend returned ${counted}/${block.txCount} transactions`,
        'crawler',
      );
    }
    const isAtTip = this.atTip(block, tip);

    // Fetch epoch data before the write transaction, so no DB lock is held across network I/O.
    if (block.epoch != null) {
      await this.indexer.prefetchCrawlEpoch(block.epoch);
    }

    for (let attempt = 1; ; attempt++) {
      if (!this.running) return false;
      try {
        await cds.tx(async (tx) => {
          await this.indexer.indexBlockFull(tx, block, txs);
          // Written with the cursor, so a cursor ahead of this marker means blocks skipped the set.
          const anchor = this.indexer.getUtxoAnchor();
          const ledgerApplied = anchor != null && (block.slot ?? 0) > anchor.slot;
          // The cursor UPDATE also renews and fences the lease; a lost lease rolls the block back.
          const leaseHeld = await advanceCursor(
            tx,
            { slot: block.slot ?? 0, hash: block.hash, height: block.height ?? 0 },
            tip ? { slot: tip.slot, height: tip.height } : undefined,
            isAtTip ? 'synced' : 'syncing',
            {
              ...(ledgerApplied ? { utxoAppliedSlot: block.slot ?? 0 } : {}),
              // only a block from chain-sync shows that the node caught up
              ...(fromChainSync ? { nodeBehindSince: null } : {}),
            },
            this.leaseOwner,
          );
          if (!leaseHeld) throw new CrawlerLeaseLostError();
        });
        this.leaseRenewedAt = Date.now();
        this.indexer.confirmBlockCommit();
        if (CardanoCrawler.poison?.hash === block.hash) CardanoCrawler.poison = null;
        // Applied in memory only after the commit, so a rolled-back attempt changes nothing.
        const invalidation = this.indexer.takeLedgerInvalidation();
        if (invalidation) {
          logger.error(`UTxO set invalidated: ${invalidation}. Ledger tables stop updating until importUtxoSet runs again`);
        }
        // Notify observers after the commit. emitBlockIndexed swallows listener failures.
        emitBlockIndexed({
          hash: block.hash,
          slot: block.slot ?? null,
          height: block.height ?? null,
          txHashes: txs.map((t) => t.hash),
          tipSlot: tip?.slot ?? null,
          tipHeight: tip?.height ?? null,
        });
        this.maybeSnapshotEpoch(block, tip);
        return true;
      } catch (err) {
        if (err instanceof CrawlerLeaseLostError) {
          logger.warn('Crawler write fenced because its DB lease is no longer valid.');
          await this.halt('stopped');
          return false;
        }
        const streak = await this.recordCrawlerError(err);
        if (streak < 0) {
          await this.halt('stopped');
          return false;
        }
        if (attempt < CardanoCrawler.PERSIST_RETRIES && streak < MAX_CONSECUTIVE_ERRORS) {
          logger.warn(`persistBlock ${block.hash} failed (attempt ${attempt}/${CardanoCrawler.PERSIST_RETRIES}, streak ${streak}), retrying:`, err);
          await this.sleep(1000 * attempt);
          continue;
        }
        const dataRejection = CardanoCrawler.isDataRejection(err);
        const failures = dataRejection ? CardanoCrawler.notePersistFailure(block.hash) : 0;
        if (failures >= CardanoCrawler.POISON_BLOCK_THRESHOLD) {
          const message = `poison block ${block.hash} @${block.height ?? '?'} failed ${failures}x: ${storedMessage(err)}`;
          logger.error(`persistBlock failed for ${block.hash} (height ${block.height}) ${failures}x across restarts: poison block, latching the crawler off. Fix the cause, then resumeCrawler():`, err);
          // Memory is cleared only once the latch is stored, so a failed write retries after restart.
          const latched = await cds.tx((tx) => latchPoisonBlock(tx, message)).then(
            () => true,
            (e: unknown) => { logger.error('poison-block latch could not be written, retried after the next restart:', e); return false; },
          );
          if (latched) CardanoCrawler.poison = null;
          await this.halt('error', true);
          return false;
        }
        const perBlock = dataRejection ? ` (${failures}/${CardanoCrawler.POISON_BLOCK_THRESHOLD} for this block)` : '';
        logger.error(`persistBlock failed for ${block.hash} after ${attempt} attempts${perBlock}, stopping crawler (resume re-syncs from cursor):`, err);
        await this.halt('error');
        return false;
      }
    }
  }

  /** Epoch a slot belongs to, from the network's Shelley anchor. */
  private epochOfSlot(slot: number): number {
    return epochOfSlot(this.network as keyof typeof EPOCH_CONFIG_BY_NETWORK, slot);
  }

  // Snapshot pools and DReps once per epoch. Ogmios reads the ledger at a block within k of the tip.
  // Koios reports only current state, so the crawl must be in the tip's epoch. Other epochs are skipped.
  private maybeSnapshotEpoch(block: BlockData, tip?: ChainPoint): void {
    if (!this.config.epochSnapshots || block.epoch == null) return;
    if (this.snapshotedEpoch === block.epoch || this.snapshotInFlight) return;

    // Without a tip the crawler cannot prove it is live.
    if (tip == null) {
      logger.debug(`epoch ${block.epoch} snapshot skipped: no chain tip reported for this block`);
      return;
    }
    const fromLedger = this.client.getEpochStateBackend() != null && !!block.hash;
    if (fromLedger) {
      const k = this.securityParam();
      const behind = tip.height != null && block.height != null ? tip.height - block.height : null;
      if (behind == null || behind >= k - CardanoCrawler.SNAPSHOT_WINDOW_MARGIN) {
        logger.debug(`epoch ${block.epoch} snapshot skipped at height ${block.height}: ${behind ?? '?'} blocks behind the tip, outside the node's volatile window (k=${k})`);
        return;
      }
    } else {
      const tipEpoch = this.epochOfSlot(tip.slot);
      if (block.epoch !== tipEpoch) {
        logger.debug(
          `epoch ${block.epoch} snapshot skipped: still backfilling (tip is in epoch ${tipEpoch}); ` +
          `the provider reports the pool/DRep set as it is now, never as it was`
        );
        return;
      }
    }

    if (Date.now() < this.snapshotRetryAfter) return;
    // A timed-out attempt still runs until it sees its abort flag; never start a second one beside it.
    if (this.snapshotWork) return;

    const epoch = block.epoch;
    const at = { slot: block.slot ?? 0, time: block.time ?? 0, hash: fromLedger ? block.hash : null };
    const attempt = { aborted: false };
    const stopped = () => attempt.aborted || !this.running;
    this.snapshotInFlight = this.trackCallback(async () => {
      const existing = await cds.tx(async (tx) =>
        (await tx.run(SELECT.one.from(EpochLedgerSnapshots).columns('epoch').where({ epoch })))
          ?? (await tx.run(SELECT.one.from(PoolEpochSnapshots).columns('epoch').where({ epoch })))
      );
      if (!existing) {
        await this.attemptWithTimeout(
          () => this.indexer.snapshotEpoch(epoch, at, stopped),
          attempt,
          `snapshotEpoch(${epoch})`,
          CardanoCrawler.SNAPSHOT_TIMEOUT_MS,
        );
        const previous = await cds.tx((tx) =>
          tx.run(SELECT.one.from(EpochLedgerSnapshots).columns('max(epoch) as e').where({ epoch: { '<': epoch } }))
        ) as { e?: number | string | null } | undefined;
        const last = previous?.e == null ? null : Number(previous.e);
        if (last != null && epoch > last + 1) {
          logger.warn(`epoch snapshots missing for epochs ${last + 1}..${epoch - 1}: passed outside the snapshot window`);
        }
      } else if (fromLedger && !(await this.hasEpochData(epoch))) {
        // a pool snapshot stored without the epoch data: the ledger at its block is still in reach
        await this.attemptWithTimeout(
          () => this.indexer.snapshotEpochData(epoch, at, stopped),
          attempt,
          `snapshotEpochData(${epoch})`,
          CardanoCrawler.SNAPSHOT_TIMEOUT_MS,
        );
      }
      await this.maybeSnapshotAccounts(epoch, at, attempt);
      this.snapshotedEpoch = epoch;
      this.snapshotFailures = 0;
      this.snapshotRetryAfter = 0;
    })
      .catch((err: unknown) => {
        // Never fatal. The epoch is retried after a backoff, so an outage does not re-run per block.
        this.snapshotFailures++;
        const backoff = Math.min(
          CardanoCrawler.SNAPSHOT_RETRY_BASE_MS * 2 ** (this.snapshotFailures - 1),
          CardanoCrawler.SNAPSHOT_RETRY_MAX_MS,
        );
        this.snapshotRetryAfter = Date.now() + backoff;
        if (this.running) logger.error(`epoch ${epoch} snapshot failed (retry in ${backoff} ms):`, err);
      })
      .finally(() => { this.snapshotInFlight = null; });
  }

  /** True when the parameters of `epoch` and the stake distribution it reads for the next epoch are stored. */
  private async hasEpochData(epoch: number): Promise<boolean> {
    return cds.tx(async (tx) =>
      !!(await tx.run(SELECT.one.from(EpochParameters).columns('epoch').where({ epoch })))
      && !!(await tx.run(SELECT.one.from(EpochStakeDistributions).columns('epoch').where({ epoch: epoch + 1 })))
    );
  }

  // The account snapshot of an epoch, after its pool snapshot. Skipped with one warning without a
  // backend that reads the ledger at a block.
  private async maybeSnapshotAccounts(
    epoch: number,
    at: { slot: number; time: number; hash: string | null },
    attempt: { aborted: boolean },
  ): Promise<void> {
    if (!this.config.accountSnapshots) return;
    const backend = at.hash ? this.client.getRewardAccountStateBackend() : null;
    if (!backend || !at.hash) {
      if (!this.accountSnapshotWarned) logger.warn('account snapshots need Ogmios (the ledger at the snapshot block); none is taken');
      this.accountSnapshotWarned = true;
      return;
    }
    const point = { slot: at.slot, hash: at.hash };
    await this.attemptWithTimeout(
      () => snapshotAccounts({
        backend, epoch, at: point,
        withdrawals: this.config.certificates,
        shouldStop: () => attempt.aborted || !this.running,
      }),
      attempt,
      `snapshotAccounts(${epoch})`,
      CardanoCrawler.ACCOUNT_SNAPSHOT_TIMEOUT_MS,
    );
  }

  // A bounded snapshot step. On a timeout the attempt is marked aborted and its call signal fires,
  // which closes its ledger-state connection, so the work ends and writes nothing more.
  private attemptWithTimeout<T>(run: () => Promise<T>, attempt: { aborted: boolean }, label: string, ms: number): Promise<T> {
    const controller = new AbortController();
    const work = withCallSignal(controller.signal, run);
    this.snapshotWork = work;
    const forget = () => { if (this.snapshotWork === work) this.snapshotWork = null; };
    work.then(forget, forget);
    return this.withTimeout(work, label, ms, () => {
      attempt.aborted = true;
      controller.abort(new Error(`${label} timed out after ${ms} ms`));
      // A work that does not end once its connection is closed must not block every later attempt.
      const grace = setTimeout(() => {
        if (this.snapshotWork !== work) return;
        logger.warn(`${label} did not end ${CardanoCrawler.SNAPSHOT_ABORT_GRACE_MS} ms after its timeout; its connection is closed and it writes nothing more, so the next attempt may start`);
        this.snapshotWork = null;
      }, CardanoCrawler.SNAPSHOT_ABORT_GRACE_MS);
      grace.unref?.();
    });
  }

  // Roll back in one transaction. Deletes blocks after the fork slot, never by height, and their transactions.
  // Lazily indexed transactions of other blocks stay. Resets the cursor and logs the reorg.
  private async handleReorg(point: ChainPoint | 'origin'): Promise<void> {
    const forkSlot = point === 'origin' ? (this.config.startSlot ?? 0) : point.slot;
    let blocksRolledBack = 0;
    let txsRolledBack = 0;
    let emittedForkHeight: number | null = null;
    const rolledBackTxHashes: string[] = [];
    const rolledBackUnits = new Set<string>();
    let ledgerInvalidated = false;

    try {
      await cds.tx(async (tx) => {
      if (this.leaseOwner) {
        const renewed = await renewCrawlerLease(tx, this.leaseOwner);
        if (!renewed) throw new CrawlerLeaseLostError();
      }
      // Fork height is for the cursor and the log only, never a delete criterion.
      let forkHeight = point === 'origin' ? 0 : point.height;
      if (forkHeight == null && point !== 'origin') {
        const fb = await tx.run(SELECT.one.from(Blocks).where({ hash: point.hash })) as { height?: number | string } | undefined;
        forkHeight = fb ? Number(fb.height) : undefined;
      }
      emittedForkHeight = forkHeight ?? null;

      // Blocks strictly after the fork, cut on the absolute-slot axis. Rows without a
      // slot (lazily indexed blocks from an older schema) are deliberately excluded.
      const staleBlocks = await tx.run(
        SELECT.from(Blocks).columns('hash', 'height').where({ slot: { '>': forkSlot } })
      ) as Array<{ hash: string; height?: number | string | null }>;
      const blockHashes = staleBlocks.map((b) => b.hash);
      blocksRolledBack = blockHashes.length;

      for (const blockChunk of chunk(blockHashes, IN_CHUNK)) {
        // Select by blockHash, so lazily indexed transactions of other blocks stay.
        const staleTxs = await tx.run(
          SELECT.from(Transactions).columns('hash', 'txSeq').where({ blockHash: { in: blockChunk } })
        ) as TxKey[];
        const txHashes = staleTxs.map((t) => t.hash);
        txsRolledBack += txHashes.length;
        rolledBackTxHashes.push(...txHashes);

        // the units the catalogue may have first seen in these transactions: outputs, inputs, mints and burns
        for (const seqChunk of chunk(staleTxs.map((t) => t.txSeq), IN_CHUNK)) {
          for (const query of [
            SELECT.distinct.from(TransactionOutputAssets).columns('unit').where({ output_txSeq: { in: seqChunk } }),
            SELECT.distinct.from(TransactionInputAssets).columns('unit').where({ input_txSeq: { in: seqChunk } }),
          ]) {
            for (const u of (await tx.run(query) as Array<{ unit: string }>) ?? []) rolledBackUnits.add(u.unit);
          }
        }
        for (const txChunk of chunk(txHashes, IN_CHUNK)) {
          const history = await tx.run(SELECT.distinct.from(AssetHistory).columns('unit').where({ txHash: { in: txChunk } })) as Array<{ unit: string }>;
          for (const u of history ?? []) rolledBackUnits.add(u.unit);
        }
        await undoAssetSupply(tx, txHashes);
        for (const txChunk of chunk(txHashes, IN_CHUNK)) {
          // These tables have no cascading delete. Remove them first so no orphans leak via OData.
          await tx.run(DELETE.from(UTxOAssets).where({ utxo_hash: { in: txChunk } }));
          await tx.run(DELETE.from(AddressUTxOs).where({ hash: { in: txChunk } }));
          await tx.run(DELETE.from(AddressTransactions).where({ tx_hash: { in: txChunk } }));
          await tx.run(DELETE.from(AssetHistory).where({ txHash: { in: txChunk } }));
        }
        await deleteTransactionRows(tx, staleTxs);
        await tx.run(DELETE.from(Blocks).where({ hash: { in: blockChunk } }));
      }
      if (blocksRolledBack > 0) {
        const lowest = staleBlocks.reduce((m, b) => (b.height == null ? m : Math.min(m, Number(b.height))), Infinity);
        await lowerAssetSupplyHeight(tx, forkHeight ?? (Number.isFinite(lowest) ? lowest - 1 : null));
      }

      // Epoch snapshots read at a rolled-back block describe a chain that no longer exists.
      if (blocksRolledBack > 0) {
        await dropAccountSnapshotsAfter(tx, forkSlot);
        await dropEpochDataAfter(tx, forkSlot);
        for (const entity of [PoolEpochSnapshots, DrepEpochSnapshots, EpochLedgerSnapshots]) {
          await tx.run(DELETE.from(entity).where({ snapshotSlot: { '>': forkSlot } }));
        }
      }

      // Uses the stored status. A fork after the snapshot slot is undone, one before it invalidates the set.
      const persisted = (await readCursor(tx))?.utxoSet;
      if (persisted?.status === 'active' && persisted.anchorSlot != null) {
        if (forkSlot < persisted.anchorSlot) {
          await setUtxoSetState(tx, {
            status: 'invalid',
            error: `reorg to slot ${forkSlot} before the UTxO set anchor ${persisted.anchorSlot}: re-import the set`,
          });
          ledgerInvalidated = true;
        } else {
          await undoLedgerForTransactions(tx, rolledBackTxHashes, forkSlot);
          if (persisted.appliedSlot != null && persisted.appliedSlot > forkSlot) {
            await setUtxoSetState(tx, { appliedSlot: forkSlot });
          }
        }
      }
      if (rolledBackUnits.size) await this.indexer.reconcileRolledBackAssets(tx, [...rolledBackUnits], forkSlot);
      await resetCursorTo(tx, point === 'origin'
        ? { slot: forkSlot, hash: this.config.startBlockHash ?? '', height: 0 }
        : { slot: point.slot, hash: point.hash, height: forkHeight ?? 0 });

        await tx.run(INSERT.into(CardanoReorgLog).entries({
        ID: cds.utils.uuid(),
        detectedAt: new Date().toISOString(),
        forkSlot,
        forkHeight: forkHeight ?? null,
        oldTipHash: null,
        newTipHash: point === 'origin' ? null : point.hash,
        blocksRolledBack,
        status: 'completed',
        }));
      });
    } catch (err) {
      if (err instanceof CrawlerLeaseLostError) {
        await this.halt('stopped');
        throw new CrawlerStoppedError();
      }
      throw err;
    }

    if (ledgerInvalidated) {
      this.indexer.setUtxoAnchor(null);
      logger.error(`UTxO set invalidated: reorg to slot ${forkSlot} reaches behind the anchor. Ledger tables stop updating until importUtxoSet runs again`);
    }
    // The rollback may have removed this epoch's snapshot. The next block re-checks it.
    this.snapshotedEpoch = null;
    // Epoch totals cached in memory counted the removed blocks.
    this.indexer.forgetCrawlEpochs();
    emitReorg({ forkSlot, forkHeight: emittedForkHeight, blocksRolledBack });
    logger.warn(`Reorg handled: rolled back ${blocksRolledBack} blocks (${txsRolledBack} txs) to slot ${forkSlot}`);
  }

  /** Renew the lease while no block commits; block writes renew it transactionally. */
  private startLeaseHeartbeat(): void {
    if (!this.leaseOwner || this.leaseHeartbeat) return;
    const intervalMs = Math.max(1_000, Math.floor(CRAWLER_LEASE_TTL_MS / 3));
    this.leaseHeartbeat = (async () => {
      while (this.running) {
        await this.leaseSleep(intervalMs);
        if (!this.running) return;
        // Block commits renew the lease; the heartbeat only covers idle stretches.
        if (Date.now() - this.leaseRenewedAt < intervalMs) continue;
        try {
          const renewed = await cds.tx((tx) => renewCrawlerLease(tx, this.leaseOwner!));
          if (!renewed) {
            logger.warn('Crawler heartbeat lost the DB lease or observed a cluster pause.');
            await this.halt('stopped');
            return;
          }
        } catch (err) {
          logger.error('Crawler lease heartbeat failed:', err);
          const streak = await this.recordCrawlerError(err);
          await this.halt(streak < 0 ? 'stopped' : 'error');
          return;
        }
      }
    })();
  }

  /** Whether a persist error is deterministic for the block's data (see DATA_REJECTION_PATTERNS). */
  static isDataRejection(err: unknown): boolean {
    // RangeError: BigInt / number conversions in the mappers; SyntaxError: JSON of the block
    if (err instanceof RangeError || err instanceof SyntaxError) return true;
    const message = err instanceof Error ? err.message : String(err);
    return CardanoCrawler.DATA_REJECTION_PATTERNS.some((p) => p.test(message));
  }

  /** Count final persist failures per block hash (a different hash resets the count). */
  private static notePersistFailure(hash: string): number {
    const p = CardanoCrawler.poison;
    CardanoCrawler.poison = p && p.hash === hash ? { hash, failures: p.failures + 1 } : { hash, failures: 1 };
    return CardanoCrawler.poison.failures;
  }

  /** Test seam: forget the poison-block memory (process-wide state). */
  static resetPoisonMemory(): void {
    CardanoCrawler.poison = null;
  }

  /** Record state only while this instance still owns the lease. */
  private async recordCrawlerError(err: unknown): Promise<number> {
    if (err instanceof CrawlerStoppedError || err instanceof CrawlerLeaseLostError) {
      return -1;
    }
    return await cds.tx((tx) => recordError(tx, err, this.leaseOwner)).catch(() => 0);
  }

  private leaseSleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.leaseWake = null; resolve(); }, ms);
      timer.unref?.();
      this.leaseWake = () => { clearTimeout(timer); this.leaseWake = null; resolve(); };
    });
  }

  /** Cancellable delay. halt() wakes it so shutdown never waits out a poll. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.wake = null; resolve(); }, ms);
      timer.unref?.();
      this.wake = () => { clearTimeout(timer); this.wake = null; resolve(); };
    });
  }
}
