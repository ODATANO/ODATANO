import cds from '@sap/cds';
import { CardanoClient, CardanoClientConfig, BackendName } from './blockchain/cardano-client';
import { CardanoIndexer } from './blockchain/cardano-indexer';
import { CardanoTransactionBuilder } from './blockchain/cardano-tx-builder';
import { redeemerPatchWarning } from './blockchain/transaction-building/redeemer-encoding';
import type { LedgerProtocolParameters, HsmConfig } from './utils/types';
import { HsmSigner, getHsmSigner, setHsmSigner } from './blockchain/signing/hsm-signer';
import { ConfigError, ProviderUnavailableError } from './utils/errors';
import { setActiveNetwork } from './utils/network-context';
import { installDbSanitizer } from './utils/db-sanitize';
import { ensureDbIndexes } from './utils/db-indexes';
import { ensureLedgerVacuumSettings } from './utils/pg-table-settings';
import { installPostgresOrderNulls } from './utils/pg-order-nulls';
import { installReadTimeout } from './utils/read-limits';
import { installPostgresInlineJson } from './utils/pg-inline-json';
import { startCrawler, stopCrawler } from './blockchain/crawler';
import type { CrawlerConfig } from './blockchain/crawler/crawler';
import { startWalletWorker, stopWalletWorker } from './blockchain/wallet-worker';
import type { WalletWorkerConfig } from './blockchain/wallet-worker';
import { activateAgentGrants } from './utils/agent-grants-config';
import {
  autoInitSkipped, isProduction, loadConfigFromEnv, loadCrawlerConfigFromEnv, loadHsmConfigFromEnv,
  loadPoolMetadataFetchFromEnv, loadWalletWorkerConfigFromEnv,
} from './config';

const logger = cds.log('ODATANO');

interface AppContext {
  cardanoClient: CardanoClient;
  cardanoIndexer: CardanoIndexer;
  cardanoTxBuilder: CardanoTransactionBuilder;
}

let appContext: AppContext | null = null;
let bootstrapError: Error | null = null;

const START_RETRY_MS = 5_000;
const START_RETRY_MAX_MS = 60_000;

let startRequested = false;
let startRetrying = false;
let startRetryTimer: ReturnType<typeof setTimeout> | null = null;
// Raised by every start and shutdown, so an attempt that outlives a shutdown discards its result.
let startGeneration = 0;

/** Every start path, standalone hook and plugin, comes through here. */
async function initializeAppContext(
  config: CardanoClientConfig,
  protocolParams?: LedgerProtocolParameters,
  hsmConfig?: HsmConfig,
): Promise<AppContext> {
  logger.debug('Initializing blockchain components...');
  warnAboutListRedeemers();
  await prepareDatabase();
  return buildAppContext(config, protocolParams, hsmConfig);
}

function warnAboutListRedeemers(): void {
  try {
    const warning = redeemerPatchWarning();
    if (warning) logger.warn(warning);
  } catch (err) {
    logger.debug('redeemer encoding of the installed libraries not checked:', err);
  }
}

/** The part of a start that needs no backend. A repeated start attempt does not run it again. */
async function prepareDatabase(): Promise<void> {
  // Postgres ORDER BY without a NULLS clause on key / NOT NULL columns so the indexes serve
  // `$top` / `$orderby`, bulk rows inline instead of through a COPY buffer;
  // then the secondary indexes the model cannot declare.
  installPostgresOrderNulls();
  installPostgresInlineJson();
  installReadTimeout();
  // PostgreSQL builds its indexes CONCURRENTLY, so the service answers while a large one builds.
  // The vacuum settings go first: an index build holds the table lock they need for its whole run.
  const indexes = ensureLedgerVacuumSettings()
    .catch((err: unknown) => { logger.warn('vacuum settings not ensured (non-fatal):', err); })
    .then(() => ensureDbIndexes())
    .catch((err: unknown) => { logger.warn('secondary indexes not ensured (non-fatal):', err); });
  if ((cds.db as { kind?: string } | undefined)?.kind !== 'postgres') await indexes;
}

/** Client, transaction builder, indexer and HSM signer. Throws when no backend answers. */
async function buildAppContext(
  config: CardanoClientConfig,
  protocolParams?: LedgerProtocolParameters,
  hsmConfig?: HsmConfig,
): Promise<AppContext> {
  const cardanoClient = new CardanoClient(config);

  // Lets leaf utilities (network-aware validators) read the network without importing this module.
  setActiveNetwork(config.network);

  const cardanoTxBuilder = new CardanoTransactionBuilder(cardanoClient);
  try {
    await cardanoTxBuilder.init(protocolParams);
  } catch (err) {
    // A failed start leaves no backend connection open.
    await cardanoClient.shutdown();
    throw err;
  }

  // PostgreSQL rejects U+0000 in text/JSON; one db-level `before` hook covers every write.
  if (installDbSanitizer()) logger.debug('DB NUL sanitizer installed');

  const cardanoIndexer = new CardanoIndexer(cardanoClient, cardanoTxBuilder);
  cardanoIndexer.setPoolMetadataFetch(loadPoolMetadataFetchFromEnv());

  // HSM signer failure is non-fatal
  if (hsmConfig?.enabled) {
    try {
      const hsmSigner = new HsmSigner(hsmConfig);
      await hsmSigner.init(config.network);
      setHsmSigner(hsmSigner);
      logger.debug('HSM signer initialized');
    } catch (err) {
      logger.error('Failed to initialize HSM signer:', err);
      setHsmSigner(null);
    }
  }

  logger.info('Blockchain components initialized successfully');

  return {
    cardanoClient,
    cardanoIndexer,
    cardanoTxBuilder,
  };
}

// Standalone mode never loads src/plugin.ts, so swap the auth impl here as well
// (bin/serve.js imports this file before the middlewares exist). Idempotent.
activateAgentGrants();

/** Throws 503 when uninitialized, with a failed start as cause. */
export function getAppContext(): AppContext {
  if (!appContext) {
    throw new ProviderUnavailableError(notInitializedMessage(), 'odatano-bootstrap', undefined, bootstrapError ?? undefined)
      .answeredAs('The service is not initialized');
  }
  return appContext;
}

function notInitializedMessage(): string {
  if (!bootstrapError) return 'Application not initialized. This should be called after cds.served event.';
  const next = startRetrying ? 'The start is retried in the background.' : 'The start is not retried.';
  return `Application not initialized, the start failed: ${bootstrapError.message}. ${next}`;
}

export function getCardanoIndexer(): CardanoIndexer {
  return getAppContext().cardanoIndexer;
}

export function getCardanoClient(): CardanoClient {
  return getAppContext().cardanoClient;
}

export function getCardanoTxBuilder(): CardanoTransactionBuilder {
  return getAppContext().cardanoTxBuilder;
}

let hsmConfigInstance: HsmConfig | undefined;

/** HSM configuration when enabled; the sign service reads requiresRole from it. */
export function getHsmConfig(): HsmConfig | undefined {
  return hsmConfigInstance;
}

/** What getReadiness() reports about this process: the app context and, when configured, the HSM session. */
export function readinessParts(): { context: boolean; hsm: boolean | null } {
  return { context: appContext !== null, hsm: hsmConfigInstance ? getHsmSigner()?.isConnected() === true : null };
}

let contextBuilds: Promise<unknown> = Promise.resolve();

/** Runs context builds one after the other, so a caller and a background start attempt never overlap. */
function oneBuildAtATime<T>(build: () => Promise<T>): Promise<T> {
  const run = contextBuilds.then(build, build);
  contextBuilds = run.catch(() => undefined);
  return run;
}

// One attempt for a caller that initializes itself; throws when it fails. Idempotent, so a second
// call never creates a duplicate CardanoClient. Tests reinitialize with resetAppContext() or createTestContext().
export function initializeFromConfig(config: CardanoClientConfig, protocolParams?: LedgerProtocolParameters, hsmConfig?: HsmConfig): Promise<void> {
  return oneBuildAtATime(async () => {
    if (appContext) {
      logger.debug('initializeFromConfig: appContext already initialized, skipping');
      return;
    }
    hsmConfigInstance = hsmConfig;
    try {
      appContext = await initializeAppContext(config, protocolParams, hsmConfig);
      bootstrapError = null;
    } catch (err) {
      // Keep the cause so getAppContext() can surface a structured 503.
      bootstrapError = err instanceof Error ? err : new Error(String(err));
      throw err;
    }
  });
}

/** Reset the application context (tests only); lets tests inject their own instances. */
export function resetAppContext(context: AppContext | null): void {
  if (isProduction()) {
    throw new Error('resetAppContext() is not available in production');
  }
  cancelStart();
  appContext = context;
  bootstrapError = null;
  setActiveNetwork(context?.cardanoClient.network ?? null);
  logger.debug('Application context reset');
}

/** Isolated test context: the configuration of the environment with the given backends. */
export async function createTestContext(backends: BackendName[], protocolParams?: LedgerProtocolParameters): Promise<AppContext> {
  return await initializeAppContext({ ...loadConfigFromEnv(), backends }, protocolParams);
}

let shutdownInFlight: Promise<void> | null = null;

/** Stop worker and crawler, then close all backend connections. Concurrent callers share one run. */
export function shutdownAppContext(): Promise<void> {
  shutdownInFlight ??= runShutdown().finally(() => { shutdownInFlight = null; });
  return shutdownInFlight;
}

async function runShutdown(): Promise<void> {
  cancelStart();
  if (submissionReconcilerStarted) {
    submissionFinalizer().stopSubmissionReconciler();
    submissionReconcilerStarted = false;
  }

  // Worker and crawler first: their in-flight writes must not hit a torn-down client.
  try {
    await stopWalletWorker();
  } catch (err) {
    logger.warn('Wallet worker shutdown failed (continuing):', err);
  }

  try {
    await stopCrawler();
  } catch (err) {
    logger.warn('Crawler shutdown failed (continuing):', err);
  }

  if (appContext) {
    logger.info('Shutting down application context...');
    await closeContext(appContext);
    appContext = null;
    setActiveNetwork(null);
  }
}

/** Closes the HSM session and the backend connections of a context. */
async function closeContext(context: AppContext): Promise<void> {
  const hsm = getHsmSigner();
  if (hsm) {
    hsm.shutdown();
    setHsmSigner(null);
    logger.debug('HSM signer shutdown');
  }
  await context.cardanoClient.shutdown();
}


/** Start the crawler if enabled and the app context is ready. Never throws; idempotent. */
export async function startCrawlerIfConfigured(): Promise<void> {
  if (autoInitSkipped() || !appContext) return;
  let config: CrawlerConfig;
  try {
    config = loadCrawlerConfigFromEnv();
  } catch (err) {
    logger.error('Invalid crawler configuration, crawler not started:', err);
    return;
  }
  if (!config.enabled) return;

  try {
    await startCrawler({
      client: appContext.cardanoClient,
      indexer: appContext.cardanoIndexer,
      network: appContext.cardanoClient.network,
      config,
    });
    logger.info(`Chain crawler started (source=${config.source}, start=${config.startBlockHash})`);
  } catch (err) {
    logger.error('Failed to start chain crawler (non-fatal):', err);
  }
}

/** Start the wallet worker if enabled and the app context is ready. Never throws; idempotent. */
export async function startWalletWorkerIfConfigured(): Promise<void> {
  if (autoInitSkipped() || !appContext) return;
  let config: WalletWorkerConfig;
  try {
    config = loadWalletWorkerConfigFromEnv();
  } catch (err) {
    logger.error('Invalid wallet-worker configuration, worker not started:', err);
    return;
  }
  if (!config.enabled) return;

  try {
    await startWalletWorker({
      client: appContext.cardanoClient,
      indexer: appContext.cardanoIndexer,
      network: appContext.cardanoClient.network,
      config,
    });
    logger.info(`Wallet worker started (wallets=${config.wallets.map((w2) => w2.walletId).join(',')})`);
  } catch (err) {
    logger.error('Failed to start wallet worker (non-fatal):', err);
  }
}

let submissionReconcilerStarted = false;

function submissionFinalizer(): typeof import('./blockchain/signing/submission-finalizer') {
  return require('./blockchain/signing/submission-finalizer') as typeof import('./blockchain/signing/submission-finalizer');
}

// Resolves submits left open by a crash or by a submit without a verdict, now and then on a timer.
// Idempotent, because a transaction the node already holds finalizes as submitted. Never throws.
export async function redriveInterruptedSubmissionsIfConfigured(): Promise<void> {
  if (autoInitSkipped() || !appContext) return;
  // Without a database there are no signing requests to re-drive
  if (!cds.db) return;
  try {
    const attempted = await submissionFinalizer().redriveInterruptedSubmissions();
    if (attempted > 0) logger.info(`Resolved or retried ${attempted} open submission(s)`);
  } catch (err) {
    logger.error('Failed to re-drive interrupted submissions (non-fatal):', err);
  }
  submissionFinalizer().startSubmissionReconciler();
  submissionReconcilerStarted = true;
}

/** Delay after the given number of failed start attempts: 5 s, doubling up to one minute. */
export function startRetryDelayMs(failedAttempts: number): number {
  return Math.min(START_RETRY_MAX_MS, START_RETRY_MS * 2 ** Math.min(Math.max(failedAttempts, 1) - 1, 10));
}

// Starts the context, then crawler, wallet worker and open submits. Returns after the first attempt.
// A failure that is no configuration error is retried in the background until it succeeds.
// Never throws; a second call in the same process is a no-op.
export async function startService(): Promise<void> {
  if (appContext || startRequested) return;
  startRequested = true;
  await attemptStart(++startGeneration, 1);
}

async function attemptStart(generation: number, attempt: number): Promise<void> {
  let config: CardanoClientConfig | undefined;
  let started: boolean;
  try {
    started = await oneBuildAtATime(async () => {
      // A shutdown ended this start, or a caller initialized the context itself.
      if (generation !== startGeneration || appContext) return false;
      // Config loading stays inside the try: a ConfigError must never crash the host app.
      config = loadConfigFromEnv();
      const hsmConfig = loadHsmConfigFromEnv();
      hsmConfigInstance = hsmConfig;
      const context = attempt === 1
        ? await initializeAppContext(config, undefined, hsmConfig)
        : await buildAppContext(config, undefined, hsmConfig);
      if (generation !== startGeneration) {
        await closeContext(context);
        return false;
      }
      appContext = context;
      bootstrapError = null;
      return true;
    });
  } catch (err) {
    if (generation === startGeneration) startFailed(generation, attempt, err, config);
    return;
  }
  if (generation === startGeneration) startRetrying = false;
  if (!started) return;
  logger.info(attempt === 1 ? 'CAP server bootstrap complete' : `CAP server bootstrap complete at attempt ${attempt}`);

  // Optional subsystems; each is non-fatal.
  await startCrawlerIfConfigured();
  await startWalletWorkerIfConfigured();
  await redriveInterruptedSubmissionsIfConfigured();
}

/** Keeps the cause for getAppContext() and schedules the next attempt, unless the configuration is wrong. */
function startFailed(generation: number, attempt: number, err: unknown, config?: CardanoClientConfig): void {
  bootstrapError = err instanceof Error ? err : new Error(String(err));
  startRetrying = !(err instanceof ConfigError);
  if (attempt === 1) {
    // stderr directly: the cause stays visible when a test runner silences console.error.
    const where = config ? `backends={${config.backends.join(',')}} network=${config.network}` : 'config load';
    const msg = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
    process.stderr.write(`[ODATANO] Failed to initialize blockchain components: ${where}\n${msg}\n`);
    logger.error('Failed to initialize blockchain components:', err);
  }
  if (!startRetrying) {
    logger.error('The configuration is invalid, so the start is not retried. Requests answer 503 until a restart.');
    return;
  }
  const delayMs = startRetryDelayMs(attempt);
  logger.warn(`Start attempt ${attempt} failed (${bootstrapError.message}), next attempt in ${delayMs / 1000} s`);
  startRetryTimer = setTimeout(() => {
    startRetryTimer = null;
    attemptStart(generation, attempt + 1).catch((failure: unknown) => logger.error('Start attempt failed unexpectedly:', failure));
  }, delayMs);
  startRetryTimer.unref?.();
}

/** Ends a start that is still retrying. */
function cancelStart(): void {
  ++startGeneration;
  startRequested = false;
  startRetrying = false;
  if (startRetryTimer) {
    clearTimeout(startRetryTimer);
    startRetryTimer = null;
  }
}

// Standalone bootstrap; a no-op when the plugin already asked for the start.
cds.on('served', async () => {
  // SKIP_AUTO_INIT: tests with mocked backends
  if (autoInitSkipped()) {
    logger.info('Skipping auto-initialization (SKIP_AUTO_INIT=true)');
    return;
  }
  await startService();
});

cds.on('shutdown', async () => {
  await shutdownAppContext();
});
