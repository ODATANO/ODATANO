import { CircuitBreakerManager } from '../../srv/blockchain/circuit-breaker';

describe('CircuitBreakerManager', () => {
  let cb: CircuitBreakerManager;

  beforeEach(() => {
    cb = new CircuitBreakerManager({
      failureThreshold: 3,
      successThreshold: 2,
      resetTimeoutMs: 1000,
    });
  });

  // ==========================================================================
  // Initial State
  // ==========================================================================

  describe('Initial State', () => {
    it('should allow attempts for unknown backends (default closed)', () => {
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      expect(cb.getState('koios')).toBe('closed');
    });

    it('should allow attempts for multiple backends independently', () => {
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      expect(cb.refusal('odatano', 'getBlock')).toBeNull();
      expect(cb.refusal('ogmios', 'getBlock')).toBeNull();
    });
  });

  // ==========================================================================
  // Closed → Open Transition
  // ==========================================================================

  describe('Closed → Open Transition', () => {
    it('should remain closed below failure threshold', () => {
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
    });

    it('should open after reaching failure threshold', () => {
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');
      expect(cb.refusal('koios', 'getBlock')).toBe('backend');
    });

    it('should reset failure count on success', () => {
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordSuccess('koios', 'getBlock');
      cb.recordFailure('koios', 'getBlock', 'backend'); // should be 1 again, not 3
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
    });

    it('a verdict (404, 400) does not wipe the count of real failures', () => {
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordVerdict('koios', 'getBlock');
      cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');
    });

    it('a verdict releases a half-open probe and counts toward closing', async () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      await new Promise(r => setTimeout(r, 1100));
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      cb.recordVerdict('koios', 'getBlock');
      cb.recordVerdict('koios', 'getBlock');
      expect(cb.getState('koios')).toBe('closed');
    });
  });

  // ==========================================================================
  // Open → Half-Open Transition
  // ==========================================================================

  describe('Open → Half-Open Transition', () => {
    it('should block attempts while open', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.refusal('koios', 'getBlock')).toBe('backend');
    });

    it('should transition to half-open after reset timeout', async () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');

      // Wait for reset timeout
      await new Promise(r => setTimeout(r, 1100));

      expect(cb.getState('koios')).toBe('half-open');
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
    });
  });

  // ==========================================================================
  // Half-Open → Closed (Recovery)
  // ==========================================================================

  describe('Half-Open → Closed (Recovery)', () => {
    it('should close after enough successes in half-open', async () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      await new Promise(r => setTimeout(r, 1100));

      // Trigger half-open via refusal
      expect(cb.refusal('koios', 'getBlock')).toBeNull();

      cb.recordSuccess('koios', 'getBlock');
      cb.recordSuccess('koios', 'getBlock');
      expect(cb.getState('koios')).toBe('closed');
    });

    it('should allow normal operation after recovery', async () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      await new Promise(r => setTimeout(r, 1100));
      cb.refusal('koios', 'getBlock'); // trigger half-open

      cb.recordSuccess('koios', 'getBlock');
      cb.recordSuccess('koios', 'getBlock');

      // Should behave like fresh closed state
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('closed'); // 1 failure, not at threshold
    });
  });

  // ==========================================================================
  // Half-Open → Open (Re-failure)
  // ==========================================================================

  describe('Half-Open → Open (Re-failure)', () => {
    it('should re-open on failure during half-open', async () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      await new Promise(r => setTimeout(r, 1100));
      cb.refusal('koios', 'getBlock'); // trigger half-open

      cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');
      expect(cb.refusal('koios', 'getBlock')).toBe('backend');
    });
  });

  // ==========================================================================
  // Per-Backend Independence
  // ==========================================================================

  describe('Per-Backend Independence', () => {
    it('should track backends independently', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');
      expect(cb.getState('odatano')).toBe('closed');
      expect(cb.refusal('odatano', 'getBlock')).toBeNull();
    });

    it('should not affect other backends when one opens', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      cb.recordFailure('odatano', 'getBlock', 'backend');

      expect(cb.getState('koios')).toBe('open');
      expect(cb.getState('odatano')).toBe('closed');
    });
  });

  // ==========================================================================
  // Half-Open Probe Requests
  // ==========================================================================

  describe('Half-Open Probe Requests', () => {
    it('should allow subsequent probe requests in half-open state', async () => {
      // Transition to open
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');

      // Wait for reset timeout
      await new Promise(r => setTimeout(r, 1100));

      // The first admitted call transitions to half-open
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      expect(cb.getState('koios')).toBe('half-open');

      // A second call in half-open is still admitted
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
      expect(cb.getState('koios')).toBe('half-open');
    });
  });

  // ==========================================================================
  // Operation circuits
  // ==========================================================================

  describe('Operation circuits', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('a failure the backend answered opens the circuit of that operation only', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getTransaction', 'operation');

      expect(cb.getState('koios', 'getTransaction')).toBe('open');
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.refusal('koios', 'getTransaction')).toBe('operation');
      expect(cb.refusal('koios', 'getLatestBlock')).toBeNull();
    });

    it('a failure without an answer refuses every operation of the backend', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getTransaction', 'backend');

      expect(cb.getState('koios')).toBe('open');
      expect(cb.refusal('koios', 'getLatestBlock')).toBe('backend');
      expect(cb.refusal('odatano', 'getLatestBlock')).toBeNull();
    });

    it('a failure that belongs to no operation counts for the backend alone', () => {
      for (let i = 0; i < 3; i++) cb.recordBackendFailure('ogmios');

      expect(cb.getState('ogmios')).toBe('open');
      expect(cb.refusal('ogmios', 'getLatestBlock')).toBe('backend');
    });

    it('the success of another operation resets the count of the backend, not of the operation', () => {
      cb.recordFailure('koios', 'getTransaction', 'backend');
      cb.recordFailure('koios', 'getTransaction', 'backend');
      cb.recordSuccess('koios', 'getLatestBlock');
      cb.recordFailure('koios', 'getTransaction', 'backend');

      expect(cb.getState('koios', 'getTransaction')).toBe('open');
      expect(cb.getState('koios')).toBe('closed');
    });

    it('an answered failure counts toward closing the half-open circuit of the backend', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getTransaction', 'backend');
      vi.advanceTimersByTime(1100);

      expect(cb.refusal('koios', 'getLatestBlock')).toBeNull();
      cb.recordFailure('koios', 'getLatestBlock', 'operation');
      expect(cb.refusal('koios', 'getLatestBlock')).toBeNull();
      cb.recordFailure('koios', 'getLatestBlock', 'operation');

      expect(cb.getState('koios')).toBe('closed');
      expect(cb.getState('koios', 'getLatestBlock')).toBe('closed'); // two of three failures
    });

    it('a call refused by the circuit of its operation takes no probe slot of the backend', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getTransaction', 'backend');
      vi.advanceTimersByTime(1100);
      expect(cb.refusal('koios', 'getTransaction')).toBeNull();
      expect(cb.refusal('koios', 'getTransaction')).toBeNull();
      // the operation is open again, the backend keeps one probe slot in use
      cb.recordFailure('koios', 'getTransaction', 'operation');

      expect(cb.refusal('koios', 'getTransaction')).toBe('operation');
      expect(cb.refusal('koios', 'getTransaction')).toBe('operation');
      expect(cb.refusal('koios', 'getLatestBlock')).toBeNull();
      expect(cb.refusal('koios', 'getLatestBlock')).toBe('backend');
    });

    it('a recovered operation needs its own successes to close', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getTransaction', 'operation');
      vi.advanceTimersByTime(1100);

      expect(cb.refusal('koios', 'getTransaction')).toBeNull();
      cb.recordSuccess('koios', 'getLatestBlock');
      cb.recordSuccess('koios', 'getLatestBlock');
      expect(cb.getState('koios', 'getTransaction')).toBe('half-open');

      cb.recordSuccess('koios', 'getTransaction');
      expect(cb.refusal('koios', 'getTransaction')).toBeNull();
      cb.recordSuccess('koios', 'getTransaction');
      expect(cb.getState('koios', 'getTransaction')).toBe('closed');
    });
  });

  // ==========================================================================
  // Reset
  // ==========================================================================

  describe('Reset', () => {
    it('should clear all circuit states', () => {
      for (let i = 0; i < 3; i++) cb.recordFailure('koios', 'getBlock', 'backend');
      expect(cb.getState('koios')).toBe('open');

      cb.reset();
      expect(cb.getState('koios')).toBe('closed');
      expect(cb.refusal('koios', 'getBlock')).toBeNull();
    });
  });

  // ==========================================================================
  // Default Config
  // ==========================================================================

  describe('Default Config', () => {
    it('should use defaults when no config provided', () => {
      const defaultCb = new CircuitBreakerManager();
      // Default threshold is 5
      for (let i = 0; i < 4; i++) defaultCb.recordFailure('test', 'getBlock', 'backend');
      expect(defaultCb.getState('test')).toBe('closed');
      defaultCb.recordFailure('test', 'getBlock', 'backend');
      expect(defaultCb.getState('test')).toBe('open');
    });
  });
});
