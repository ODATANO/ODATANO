import { ERROR_CODES, type ErrorCode } from './error-codes';
import { Request } from '@sap/cds';
/** Typed errors for backend communication and request validation. */

/** Base class for all backend-related errors. */
export class BackendError extends Error {
  /** Text of a 5xx answer in place of `message`; set where `message` quotes a provider. */
  declare publicMessage?: string;
  /** HTTP status the provider answered the failed call with; unset when it gave no answer. */
  declare providerStatus?: number;
  /** CAP's flag on an error; `false` keeps the body of a 5xx in production. CAP removes it. */
  declare $sanitize?: boolean;

  constructor(
    message: string,
    public readonly statusCode: number = 500,
    public readonly code: ErrorCode = ERROR_CODES.INTERNAL_ERROR,
    public readonly backendName?: string,
    public readonly originalError?: unknown,
    public readonly target?: string
  ) {
    super(message);
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
    // CAP copies enumerable fields into the response body; these stay server-side
    for (const key of ['name', 'backendName', 'originalError']) Object.defineProperty(this, key, { enumerable: false });
    for (const key of ['publicMessage', 'providerStatus']) Object.defineProperty(this, key, { value: undefined, writable: true, enumerable: false });
  }

  /** Sets the text a 5xx answer carries; `message` keeps the provider's words for the log. */
  answeredAs(text: string): this {
    this.publicMessage = text;
    return this;
  }
}

/** The message of the answer: a 5xx carries `publicMessage` when the error has one. */
export function answerMessage(err: BackendError): string {
  return err.statusCode >= 500 ? err.publicMessage ?? err.message : err.message;
}

/** The text of any error for a stored field, a status or an event: what its answer would say. */
export function storedMessage(err: unknown): string {
  if (err instanceof BackendError) return answerMessage(err);
  return err instanceof Error ? err.message : String(err);
}

/** Resource not found (404); a valid response, not a provider fault. */
export class NotFoundError extends BackendError {
  constructor(resource: string, backendName?: string, originalError?: unknown) {
    super(
      `${resource} not found`,
      404,
      ERROR_CODES.NOT_FOUND,
      backendName,
      originalError
    );
  }
}

/** Transaction failed validation (400): wrong signature, tampered CBOR, invalid witnesses. `code` may be `TX_PARSE_FAILED`. */
export class TransactionValidationError extends BackendError {
  constructor(
    message: string,
    originalError?: unknown,
    code: ErrorCode = ERROR_CODES.TX_VALIDATION_FAILED
  ) {
    super(
      message,
      400,
      code,
      undefined,
      originalError
    );
  }
}

/** Ledger phase-2 script rejection (400): PlutusFailure, CekError, budget, hash mismatch. Not retryable on another provider. */
export class ScriptValidationError extends BackendError {
  constructor(
    message: string,
    originalError?: unknown
  ) {
    super(
      message,
      400,
      ERROR_CODES.SCRIPT_VALIDATION_FAILURE,
      undefined,
      originalError
    );
  }
}

// 409: the crawler cursor block is not on this instance's chain. A 4xx keeps its message in
// production, so a remote crawler receives the `CHAIN_POINT_MISMATCH:` marker it recovers on.
export class ChainPointMismatchError extends BackendError {
  constructor(message: string, backendName?: string) {
    super(message, 409, ERROR_CODES.CHAIN_POINT_MISMATCH, backendName);
  }
}

/** Transaction already in mempool or on chain (409). */
export class TransactionAlreadySubmittedError extends BackendError {
  constructor(
    public readonly txHash: string,
    originalError?: unknown
  ) {
    super(
      `Transaction ${txHash} already exists in mempool or on chain`,
      409,
      ERROR_CODES.TX_ALREADY_SUBMITTED,
      undefined,
      originalError
    );
  }
}

// 400: not enough of an asset. The amounts are 0n when unknown, and then detail replaces them in the message.
export class InsufficientFundsError extends BackendError {
  constructor(
    public readonly assetUnit: string,
    public readonly required: bigint,
    public readonly available: bigint,
    originalError?: unknown,
    detail?: string
  ) {
    super(
      detail
        ? `Insufficient ${assetUnit}: ${detail}`
        : `Insufficient ${assetUnit}: required ${required}, available ${available}`,
      400,
      ERROR_CODES.INSUFFICIENT_FUNDS,
      undefined,
      originalError,
      assetUnit
    );
  }
}

/** UTxO carries native assets where ADA-only is required (400). `utxoRef` is `txHash#outputIndex`. */
export class MixedAssetsError extends BackendError {
  constructor(
    public readonly utxoRef: string,
    public readonly assets: string[],
    originalError?: unknown
  ) {
    super(
      `UTxO ${utxoRef} contains non-ADA assets: ${assets.join(', ')}`,
      400,
      ERROR_CODES.INVALID_INPUT,
      undefined,
      originalError,
      utxoRef
    );
  }
}

/** Provider unavailable or timed out (503); retryable. `timeoutMs` is appended to the message. */
export class ProviderUnavailableError extends BackendError {
  constructor(message: string, backendName?: string, timeoutMs?: number, originalError?: unknown) {
    const msg = timeoutMs
      ? `${message} (timeout after ${timeoutMs}ms)`
      : message;

    super(
      msg,
      503,
      ERROR_CODES.PROVIDER_UNAVAILABLE,
      backendName,
      originalError
    );
  }
}

/** Provider rate limit exceeded (429). `retryAfter` is in seconds. */
export class RateLimitError extends BackendError {
  constructor(message: string, backendName?: string, retryAfter?: number, originalError?: unknown) {
    const msg = retryAfter
      ? `${message} (retry after ${retryAfter}s)`
      : message;

    super(
      msg,
      429,
      ERROR_CODES.PROVIDER_RATE_LIMITED,
      backendName,
      originalError
    );
  }
}

// Every backend failed. It answers 404 only when every backend said 404, else the last other error.
// With no error at all every backend was skipped, so 503.
export class AllBackendsFailedError extends BackendError {
  /** @param skipped why backends were not called at all, e.g. `koios: circuit open` */
  constructor(public readonly errors: BackendError[], originalError?: unknown, skipped: string[] = []) {
    const decisive = [...errors].reverse().find((e) => e.statusCode !== 404) ?? errors[errors.length - 1];
    const noneCalled = skipped.length ? `no backend available (${skipped.join('; ')})` : 'unknown error';

    super(
      `All backends failed: ${decisive?.message ?? noneCalled}`,
      decisive?.statusCode ?? 503,
      decisive?.code ?? ERROR_CODES.PROVIDER_UNAVAILABLE,
      undefined,
      originalError
    );
    if (decisive?.publicMessage) this.publicMessage = `All backends failed: ${decisive.publicMessage}`;
  }
}

// True when every consulted backend answered 404. A mixed result is not proof of absence.
export function isNotFoundOnAllBackends(err: unknown): boolean {
  if (err instanceof NotFoundError) return true;
  return err instanceof AllBackendsFailedError
    && err.errors.length > 0
    && err.errors.every((e) => e instanceof NotFoundError || e.statusCode === 404);
}

// A 4xx a healthy backend gave about the request itself. A rate limit is not one, and 401, 402
// and 403 arrive as 503 from normalizeBackendError.
export function isBackendVerdict(err: unknown): boolean {
  return err instanceof BackendError && !(err instanceof AllBackendsFailedError)
    && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429;
}

// True when the provider answered a failed call itself, so the failure is about the operation
// asked. No answer, a rate limit and a refused key concern every call to that provider.
export function isOperationFailure(err: BackendError): boolean {
  const status = err.providerStatus;
  if (status === undefined || err instanceof RateLimitError) return false;
  return ![401, 402, 403, 429].includes(status);
}

// True when every backend that was asked refused the transaction itself. A timeout, a 5xx or a
// rate limit is no verdict: the transaction may have been accepted before the answer was lost.
export function isSubmitRejection(err: unknown): boolean {
  if (err instanceof AllBackendsFailedError) return err.errors.length > 0 && err.errors.every(isBackendVerdict);
  return isBackendVerdict(err);
}

/** A submit failed without a verdict (503). The record stays open and the server keeps resolving it. */
export class SubmitOutcomeUnknownError extends BackendError {
  constructor(public readonly txHash: string, originalError?: unknown) {
    const text = (cause: string | null) =>
      `Submit of transaction ${txHash} got no verdict${cause ? ` (${cause})` : ''}. It may still reach the chain: read its status before sending a replacement.`;
    super(text(originalError instanceof Error ? originalError.message : null), 503, ERROR_CODES.SUBMIT_OUTCOME_UNKNOWN, undefined, originalError);
    // the answer names the cause only in the words that cause would answer with itself
    this.publicMessage = text(originalError instanceof BackendError ? answerMessage(originalError) : null);
  }
}

/** Simplified shape of HTTP errors from various client libraries. */
export interface HttpErrorLike {
  message?: string;
  code?: string;
  status?: number;
  response?: {
    status?: number;
    headers?: Record<string, unknown>;
    data?: {
      error?: string;
      message?: string;
      [k: string]: unknown;
    };
  };
  [k: string]: unknown;
}

// PostgreSQL error classes that mean a provider-side fault. Koios returns them as HTTP 400.
// Client-input classes such as 22 stay 4xx.
const PG_SERVER_ERROR_CODE_CLASSES = ['08', '42', '53', '57', '58', 'XX'];

/** True when a PostgREST error body's `code` denotes a provider-side SQL fault. */
export function isPostgrestServerErrorCode(code: unknown): boolean {
  return typeof code === 'string' && PG_SERVER_ERROR_CODE_CLASSES.some(c => code.startsWith(c));
}

/** HTTP status the provider answered with; undefined when the call got no answer. */
function answeredStatus(err: unknown): number | undefined {
  const e = (err ?? {}) as HttpErrorLike;
  return e.status ?? e.response?.status;
}

/** HTTP status of an HttpErrorLike, default 500. */
export function getErrorStatus(err: HttpErrorLike | unknown): number {
  return answeredStatus(err) ?? 500;
}

/** Message of an HttpErrorLike: `response.data.error` (Koios), else `message`. */
export function getErrorMessage(err: HttpErrorLike | unknown): string {
  const e = (err ?? {}) as HttpErrorLike;

  if (e.response?.data?.error) return e.response.data.error;

  if (e.message) return e.message;

  return 'Unknown error';
}

// What a 5xx answer says about a failed provider call: the backend and the kind of failure.
// The provider's own words may name a host or a URL, so they stay in the log.
export function providerFault(err: unknown, backendName?: string): string {
  const e = (err ?? {}) as HttpErrorLike;
  const status = answeredStatus(err);
  const who = backendName ?? 'backend';
  if (status != null) return `${who}: HTTP ${status}`;
  if (typeof e.code === 'string' && /^E[A-Z0-9_]+$/.test(e.code)) return `${who}: not reachable (${e.code})`;
  return `${who}: request failed`;
}

/** Characters of an error text kept in a stored status or log line. */
export const ERROR_TEXT_MAX = 500;

/** Message of any thrown value, at most ERROR_TEXT_MAX characters. */
export function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ERROR_TEXT_MAX);
}

/** The `error` entries of a cardano-submit-api rejection, else the body as text. */
export function nodeRejectionReason(body: unknown): string {
  const errors: string[] = [];
  const walk = (v: unknown): void => {
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.error)) errors.push(...o.error.map(String));
    else if (typeof o.error === 'string') errors.push(o.error);
    for (const child of Object.values(o)) walk(child);
  };
  walk(typeof body === 'string' ? (() => { try { return JSON.parse(body); } catch { return undefined; } })() : body);
  const text = errors.length > 0 ? errors.join('; ') : (typeof body === 'string' ? body : JSON.stringify(body));
  return text.slice(0, 1000);
}

// A node's refusal of a submitted transaction. Already-submitted and script failures keep their class.
export function submitRejection(reason: string, backendName: string, err: unknown): BackendError {
  const known = normalizeBackendError(new Error(reason), backendName);
  if (known.statusCode === 409 || known instanceof ScriptValidationError) return known;
  return new TransactionValidationError(`node rejected the transaction: ${reason}`, err);
}

/** Ogmios JSON-RPC code of a failed script evaluation. */
const OGMIOS_SCRIPT_EXECUTION_FAILURE = 3010;
/** Characters of Ogmios error data kept in a message. */
const OGMIOS_DETAIL_MAX = 2000;

// Turns any backend error into a typed BackendError. Ogmios script failures are matched by JSON-RPC code.
// Message hints are checked in a fixed priority order before the HTTP status.
export function normalizeBackendError(
  err: unknown,
  backendName?: string,
): BackendError {
  if (err instanceof BackendError) return err;
  const error = classifyBackendError(err, backendName);
  const status = answeredStatus(err);
  if (typeof status === 'number') error.providerStatus = status;
  return error;
}

function classifyBackendError(err: unknown, backendName?: string): BackendError {
  // TypeError from calling a method on an uninitialized (null) backend client
  if (err instanceof TypeError &&
      (err.message.includes('Cannot read properties of null') ||
       err.message.includes('Cannot read properties of undefined') ||
       err.message.includes('null is not an object') ||
       err.message.includes('undefined is not an object'))) {
    return new BackendInitError(
      backendName || 'unknown',
      new Error('Backend client not initialized - call init() first')
    );
  }

  // Ogmios evaluateTransaction 3010: a script failed. Its data names each failing validator.
  const rpc = err as { code?: unknown; message?: unknown; data?: unknown } | null;
  if (rpc?.code === OGMIOS_SCRIPT_EXECUTION_FAILURE) {
    const detail = rpc.data === undefined ? '' : ` ${JSON.stringify(rpc.data).slice(0, OGMIOS_DETAIL_MAX)}`;
    return new ScriptValidationError(`Script validation failed (${rpc.code}): ${String(rpc.message ?? '')}${detail}`, err);
  }

  const message = getErrorMessage(err);
  const status = getErrorStatus(err);
  const messageLower = message.toLowerCase();

  // Already submitted / duplicate: 409
  const alreadySubmittedHints = [
    'already exists',
    'already submitted',
    'already known',
    'known transaction',
    'duplicate',
    'in mempool',
  ];
  if (alreadySubmittedHints.some(h => messageLower.includes(h))) {
    const txHashMatch = message.match(/([a-f0-9]{64})/i);
    return new TransactionAlreadySubmittedError(txHashMatch?.[1] || 'unknown', err);
  }

  // Ledger phase-2 script rejection: 400, before the generic validation hints
  const scriptValidationHints = [
    'plutusfailure',
    'plutus failure',
    'cekerror',
    'cek error',
    'overspending the budget',
    'overspent',
    'script failure',
    'script failed',
    'script evaluation',
    'ppviewhashesdontmatch',
    'scriptsnotpaidforall',
  ];
  if (scriptValidationHints.some(h => messageLower.includes(h))) {
    return new ScriptValidationError(
      `Script validation failed: ${message}`,
      err
    );
  }

  // Address-shaped lookup errors: 404, before 'malformed' in the validation hints can catch them
  const addressNotFoundHints = [
    'invalid address',
    'malformed address',
  ];
  if (addressNotFoundHints.some(h => messageLower.includes(h))) {
    return new NotFoundError('Resource', backendName, err);
  }

  // Validation / signature errors: 400
  const validationErrorHints = [
    'signature',
    'witness',
    'verification failed',
    'deserialize',
    'malformed',
    'invalid cbor',
    'invalid transaction',
  ];
  if (validationErrorHints.some(h => messageLower.includes(h))) {
    return new TransactionValidationError(
      `Transaction validation failed: ${message}`,
      err
    );
  }

  // PostgREST server-side SQL faults arrive as HTTP 400 with a PG code: retryable 503 for failover.
  // Before the not-found hints, whose 'does not exist' would match "column ... does not exist".
  const pgErrorBody = (err as HttpErrorLike)?.response?.data;
  if ((status === 400 || status === 422) && isPostgrestServerErrorCode(pgErrorBody?.code)) {
    return new ProviderUnavailableError(
      `Provider database error (${pgErrorBody?.code}): ${pgErrorBody?.message ?? message}`,
      backendName,
      undefined,
      err
    ).answeredAs(`${backendName ?? 'backend'}: provider database error (${pgErrorBody?.code})`);
  }

  // Not-found messages: 404 regardless of status. 'not available' / bare 'no data' are excluded,
  // they also appear in outage messages and a 404 would be circuit-breaker-exempt.
  const notFoundHints = [
    'not found',
    'has not been found',
    'does not exist',
    'no data found',
    'no records',
    'empty result',
    'no metadata',
  ];
  if (notFoundHints.some(h => messageLower.includes(h))) {
    return new NotFoundError('Resource', backendName, err);
  }

  // Rate limiting: status 429 or message patterns
  if (status === 429 ||
    messageLower.includes('rate limit') ||
    messageLower.includes('too many requests') ||
    messageLower.includes('quota exceeded')) {
    const headers = (err as HttpErrorLike).response?.headers;
    const retryAfter = (headers?.["retry-after"] as string | undefined) ||
      (headers?.["x-ratelimit-reset"] as string | undefined);
    return new RateLimitError(
      message || 'Rate limit exceeded',
      backendName,
      retryAfter ? parseInt(retryAfter, 10) : undefined,
      err
    );
  }

  if (status === 404) {
    return new NotFoundError('Resource', backendName, err);
  }

  // 5xx: provider unavailable (retryable)
  if (status >= 500) {
    return new ProviderUnavailableError(
      message || 'Provider returned server error',
      backendName,
      undefined,
      err
    ).answeredAs(providerFault(err, backendName));
  }

  // Other 4xx by status code
  if (status === 400 || status === 422) {
    return new TransactionValidationError(
      message || `Provider returned ${status}: invalid request`, err);
  }
  // A refused key is the provider's fault, not the request's: another backend may answer.
  if (status === 401 || status === 402 || status === 403) {
    return new ProviderUnavailableError(`Provider authentication failed (${status}): ${message}`, backendName, undefined, err)
      .answeredAs(`${backendName ?? 'backend'}: provider authentication failed (${status})`);
  }
  if (status >= 400) {
    return new ProviderUnavailableError(
      message || 'Provider request failed',
      backendName,
      undefined,
      err
    ).answeredAs(providerFault(err, backendName));
  }

  // Unknown / network errors: unavailable
  return new ProviderUnavailableError(
    message || 'Unknown backend error',
    backendName,
    undefined,
    err
  ).answeredAs(providerFault(err, backendName));
}

/** HSM operation failed (session, key access, signing). */
export class HsmError extends BackendError {
  constructor(
    message: string,
    statusCode: number = 503,
    code: ErrorCode = ERROR_CODES.HSM_UNAVAILABLE,
    originalError?: unknown
  ) {
    super(message, statusCode, code, 'hsm', originalError);
    this.name = 'HsmError';
  }
}

/** Configuration error. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** The Ogmios chain-sync socket closed without being asked to. */
export class ChainSyncClosedError extends ProviderUnavailableError {}

/** Chain-sync closed before delivering block `height`; the crawler fetches it over pagination. */
export class ChainSyncStalledError extends BackendError {
  constructor(public readonly height: number, reason: string) {
    super(`Ogmios chain-sync closed before delivering block ${height}: ${reason}`, 503, ERROR_CODES.PROVIDER_UNAVAILABLE, 'ogmios');
  }
}

/** Unparsable chain-sync frame. Names the block when readable, so the crawler can fetch it by pagination. */
export class ChainSyncFrameError extends BackendError {
  constructor(
    public readonly height: number | null,
    public readonly id: string | null,
    reason: string
  ) {
    super(
      `Ogmios chain-sync frame for block ${height ?? '?'} ${id ?? ''} could not be parsed: ${reason}`,
      503,
      ERROR_CODES.PROVIDER_UNAVAILABLE,
      'ogmios'
    );
  }
}

/** A backend failed to initialize. */
export class BackendInitError extends BackendError {
  constructor(
    backendName: string,
    originalError: unknown
  ) {
    super(
      originalError != null
        ? `Failed to initialize backend: ${backendName} (${getErrorMessage(originalError)})`
        : `Failed to initialize backend: ${backendName}`,
      500,
      ERROR_CODES.INTERNAL_ERROR,
      backendName,
      originalError
    );
    this.name = 'BackendInitError';
    if (originalError != null) this.publicMessage = `Failed to initialize backend: ${backendName}`;
  }
}

/** Every backend failed to initialize. */
export class AllBackendsInitFailedError extends Error {
  constructor(public readonly errors: BackendInitError[]) {
    const summary = errors
      .map(e => `${e.backendName}: ${e.originalError instanceof Error ? e.originalError.message : String(e.originalError)}`)
      .join(' | ');
    super(`CardanoClient startup failed: all backends failed to initialize. ${summary}`);
    this.name = 'AllBackendsInitFailedError';
  }
}

/** Throws a 400 INVALID_INPUT BackendError `<ctx>: <message>`. */
export function rejectInvalid(req: Request, ctx: string, message: string, target?: string): never {
  throw new BackendError(
    `${ctx}: ${message}`,
    400,
    ERROR_CODES.INVALID_INPUT,
    undefined,
    undefined,
    target
  );
}

/** Throws a 400 INVALID_INPUT BackendError for a missing required field. */
export function rejectMissing(req: Request, ctx: string, field: string): never {
  throw new BackendError(
    `${ctx}: ${field} is required`,
    400,
    ERROR_CODES.INVALID_INPUT,
    undefined,
    undefined,
    field
  );
}

/** Validation error from validators.ts */
interface ValidationError {
  type: 'missing' | 'invalid';
  field: string;
  message: string;
}

/** Throws a BackendError for the first validation error, if any. */
export function throwIfValidationErrors(req: Request, ctx: string, errors: ValidationError[]): void {
  if (errors.length === 0) return;

  const firstError = errors[0];
  if (firstError.type === 'missing') {
    rejectMissing(req, ctx, firstError.field);
  } else {
    rejectInvalid(req, ctx, firstError.message, firstError.field);
  }
}