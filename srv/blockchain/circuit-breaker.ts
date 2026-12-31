import cds from '@sap/cds';

const logger = cds.log('CircuitBreaker');

export type CircuitState = 'closed' | 'open' | 'half-open';

/** What a circuit covers: every call to a backend, or one operation on it. */
export type CircuitScope = 'backend' | 'operation';

export interface CircuitBreakerConfig {
  /** Number of failures before opening the circuit (default: 5) */
  failureThreshold: number;
  /** Number of successes in half-open before closing (default: 2) */
  successThreshold: number;
  /** Time in ms before transitioning from open to half-open (default: 30000) */
  resetTimeoutMs: number;
}

const DEFAULT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,
  successThreshold: 2,
  resetTimeoutMs: 30_000,
};

interface CircuitEntry {
  state: CircuitState;
  failures: number;
  successes: number;
  lastFailureTime: number;
  /** Probe slots handed out while half-open (released on success/failure) */
  halfOpenProbes: number;
}

// Two circuits guard a call: the backend's and the one of the operation on that backend.
// Closed passes requests, open skips them, half-open lets a few probe requests through.
export class CircuitBreakerManager {
  private circuits = new Map<string, CircuitEntry>();
  private config: CircuitBreakerConfig;

  constructor(config?: Partial<CircuitBreakerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  // The circuit that refuses a call, or null. An admitted call takes its probe slots, so it must
  // end in recordSuccess, recordVerdict or recordFailure.
  refusal(backendName: string, operation: string): CircuitScope | null {
    const now = Date.now();
    const operationKey = operationCircuit(backendName, operation);
    if (!this.admits(this.circuits.get(backendName), now)) return 'backend';
    if (!this.admits(this.circuits.get(operationKey), now)) return 'operation';
    this.enter(backendName, now);
    this.enter(operationKey, now);
    return null;
  }

  /** True when the circuit lets a call through: closed, due for a probe, or with a probe slot left. */
  private admits(entry: CircuitEntry | undefined, now: number): boolean {
    if (!entry || entry.state === 'closed') return true;
    if (entry.state === 'open') return now - entry.lastFailureTime >= this.config.resetTimeoutMs;
    // cap in-flight probes, so a burst of requests does not all probe a barely-recovering backend
    return entry.halfOpenProbes < this.config.successThreshold;
  }

  /** Counts an admitted call: an open circuit turns half-open, a half-open one hands out a probe slot. */
  private enter(key: string, now: number): void {
    const entry = this.circuits.get(key);
    if (entry?.state === 'open') {
      entry.state = 'half-open';
      entry.successes = 0;
      entry.halfOpenProbes = 1;
      logger.debug(`Circuit half-open for ${key} after ${now - entry.lastFailureTime}ms`);
    } else if (entry?.state === 'half-open') {
      entry.halfOpenProbes++;
    }
  }

  /** Record a successful call. */
  recordSuccess(backendName: string, operation: string): void {
    this.succeed(backendName);
    this.succeed(operationCircuit(backendName, operation));
  }

  // A verdict about the request (404, 400) shows the backend is up. It counts toward closing a
  // half-open circuit, but in the closed state it does not wipe the count of real failures.
  recordVerdict(backendName: string, operation: string): void {
    this.answer(backendName);
    this.answer(operationCircuit(backendName, operation));
  }

  // Record a failed call. With scope 'operation' the backend answered the call itself, so only
  // the operation's circuit counts the failure.
  recordFailure(backendName: string, operation: string, scope: CircuitScope): void {
    this.fail(operationCircuit(backendName, operation));
    if (scope === 'backend') this.fail(backendName);
    else this.answer(backendName);
  }

  /** Record a failure that belongs to no operation, such as a failed init. */
  recordBackendFailure(backendName: string): void {
    this.fail(backendName);
  }

  private succeed(key: string): void {
    const entry = this.circuits.get(key);
    if (!entry) return;

    if (entry.state === 'half-open') {
      entry.halfOpenProbes = Math.max(0, entry.halfOpenProbes - 1); // release probe slot
      entry.successes++;
      if (entry.successes >= this.config.successThreshold) {
        entry.state = 'closed';
        entry.failures = 0;
        entry.successes = 0;
        entry.halfOpenProbes = 0;
        logger.info(`Circuit closed for ${key} (recovered)`);
      }
    } else if (entry.state === 'closed') {
      // Reset failure count on success
      entry.failures = 0;
    }
  }

  private answer(key: string): void {
    if (this.circuits.get(key)?.state === 'half-open') this.succeed(key);
  }

  private fail(key: string): void {
    let entry = this.circuits.get(key);
    if (!entry) {
      entry = { state: 'closed', failures: 0, successes: 0, lastFailureTime: 0, halfOpenProbes: 0 };
      this.circuits.set(key, entry);
    }

    entry.failures++;
    entry.lastFailureTime = Date.now();

    if (entry.state === 'half-open') {
      // Any failure in half-open reopens the circuit
      entry.state = 'open';
      entry.successes = 0;
      entry.halfOpenProbes = 0;
      logger.warn(`Circuit re-opened for ${key} (failed during probe)`);
    } else if (entry.state === 'closed' && entry.failures >= this.config.failureThreshold) {
      entry.state = 'open';
      logger.warn(`Circuit opened for ${key} after ${entry.failures} failures`);
    }
  }

  /** State of a backend's circuit, or of the circuit of one operation on it. */
  getState(backendName: string, operation?: string): CircuitState {
    const entry = this.circuits.get(operation ? operationCircuit(backendName, operation) : backendName);
    if (!entry) return 'closed';

    // Check for auto-transition to half-open
    if (entry.state === 'open') {
      const elapsed = Date.now() - entry.lastFailureTime;
      if (elapsed >= this.config.resetTimeoutMs) return 'half-open';
    }
    return entry.state;
  }

  /** Reset all circuit states (for testing). */
  reset(): void {
    this.circuits.clear();
  }
}

/** Key of the circuit of one operation on a backend; the log names the circuit by it. */
function operationCircuit(backendName: string, operation: string): string {
  return `${backendName} ${operation}`;
}
