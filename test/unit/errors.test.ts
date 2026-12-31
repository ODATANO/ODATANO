import {
  BackendError,
  NotFoundError,
  ProviderUnavailableError,
  RateLimitError,
  AllBackendsFailedError,
  ConfigError,
  BackendInitError,
  AllBackendsInitFailedError,
  TransactionAlreadySubmittedError,
  TransactionValidationError,
  ScriptValidationError,
  SubmitOutcomeUnknownError,
  isSubmitRejection,
  isBackendVerdict,
  isOperationFailure,
  errorText,
  ERROR_TEXT_MAX,
  nodeRejectionReason,
  submitRejection,
  getErrorStatus,
  getErrorMessage,
  normalizeBackendError,
  answerMessage,
  storedMessage,
  rejectInvalid,
  rejectMissing
} from '../../srv/utils/errors';
import { ERROR_CODES } from '../../srv/utils/error-codes';

describe('Error Classes', () => {

  describe('BackendError', () => {
    it('should create error with default values', () => {
      const error = new BackendError('Test error');

      expect(error.message).toBe('Test error');
      expect(error.statusCode).toBe(500);
      expect(error.code).toBe(ERROR_CODES.INTERNAL_ERROR);
      expect(error.name).toBe('BackendError');
      expect(error instanceof Error).toBe(true);
    });

    it('should create error with custom values', () => {
      const error = new BackendError(
        'Custom error',
        400,
        ERROR_CODES.INVALID_INPUT,
        'odatano',
        { original: 'error' },
        'field1'
      );

      expect(error.message).toBe('Custom error');
      expect(error.statusCode).toBe(400);
      expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
      expect(error.backendName).toBe('odatano');
      expect(error.originalError).toEqual({ original: 'error' });
      expect(error.target).toBe('field1');
    });
  });

  describe('NotFoundError', () => {
    it('should create 404 error for resource', () => {
      const error = new NotFoundError('Transaction');

      expect(error.message).toBe('Transaction not found');
      expect(error.statusCode).toBe(404);
      expect(error.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(error.name).toBe('NotFoundError');
    });

    it('should include backend name', () => {
      const error = new NotFoundError('Address', 'koios');

      expect(error.message).toBe('Address not found');
      expect(error.backendName).toBe('koios');
    });

    it('should store original error', () => {
      const originalError = new Error('Original');
      const error = new NotFoundError('Block', 'odatano', originalError);

      expect(error.originalError).toBe(originalError);
    });
  });

  describe('ProviderUnavailableError', () => {
    it('should create 503 error with message', () => {
      const error = new ProviderUnavailableError('Service down');

      expect(error.message).toBe('Service down');
      expect(error.statusCode).toBe(503);
      expect(error.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(error.name).toBe('ProviderUnavailableError');
    });

    it('should include backend name', () => {
      const error = new ProviderUnavailableError('Timeout', 'koios');

      expect(error.backendName).toBe('koios');
      expect(error.message).toBe('Timeout');
    });

    it('should include timeout duration in message', () => {
      const error = new ProviderUnavailableError('Backend timeout', 'odatano', 5000);

      expect(error.message).toBe('Backend timeout (timeout after 5000ms)');
      expect(error.statusCode).toBe(503);
    });

    it('should store original error', () => {
      const originalError = new Error('Network error');
      const error = new ProviderUnavailableError('Connection failed', 'koios', undefined, originalError);

      expect(error.originalError).toBe(originalError);
    });
  });

  describe('RateLimitError', () => {
    it('should create 429 error with message', () => {
      const error = new RateLimitError('Rate limit exceeded');

      expect(error.message).toBe('Rate limit exceeded');
      expect(error.statusCode).toBe(429);
      expect(error.code).toBe(ERROR_CODES.PROVIDER_RATE_LIMITED);
      expect(error.name).toBe('RateLimitError');
    });

    it('should include backend name', () => {
      const error = new RateLimitError('Too many requests', 'odatano');

      expect(error.backendName).toBe('odatano');
      expect(error.message).toBe('Too many requests');
    });

    it('should include retry-after duration in message', () => {
      const error = new RateLimitError('Rate limit exceeded', 'koios', 60);

      expect(error.message).toBe('Rate limit exceeded (retry after 60s)');
      expect(error.statusCode).toBe(429);
    });

    it('should store original error', () => {
      const originalError = new Error('Quota exceeded');
      const error = new RateLimitError('Rate limited', 'odatano', undefined, originalError);

      expect(error.originalError).toBe(originalError);
    });
  });

  describe('AllBackendsFailedError', () => {
    it('should create error with multiple backend failures', () => {
      const errors = [
        new BackendError('Error 1', 503, ERROR_CODES.PROVIDER_UNAVAILABLE, 'odatano'),
        new BackendError('Error 2', 500, ERROR_CODES.INTERNAL_ERROR, 'koios'),
      ];

      const error = new AllBackendsFailedError(errors);

      expect(error.message).toBe('All backends failed: Error 2');
      expect(error.statusCode).toBe(500);
      expect(error.code).toBe(ERROR_CODES.INTERNAL_ERROR);
      expect(error.errors).toEqual(errors);
      expect(error.name).toBe('AllBackendsFailedError');
    });

    it('should use last error status and code', () => {
      const errors = [
        new BackendError('Error 1', 500),
        new ProviderUnavailableError('Service down', 'koios'),
      ];

      const error = new AllBackendsFailedError(errors);

      expect(error.statusCode).toBe(503);
      expect(error.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
    });

    it('answers 404 only when every backend said 404, else the last other error', () => {
      const notFound = new NotFoundError('Epoch', 'ogmios');
      const outage = new ProviderUnavailableError('koios down', 'koios');
      expect(new AllBackendsFailedError([outage, notFound]).statusCode).toBe(503);
      expect(new AllBackendsFailedError([outage, notFound]).message).toContain('koios down');
      expect(new AllBackendsFailedError([notFound, notFound]).statusCode).toBe(404);
    });

    it('should handle empty errors array', () => {
      const error = new AllBackendsFailedError([]);

      expect(error.message).toContain('All backends failed');
      // Empty == every backend skipped (e.g. method unsupported) → 503 no-provider,
      // not 502 (which would imply an upstream backend returned a bad response).
      expect(error.statusCode).toBe(503);
    });

    it('names why no backend was called when every one was skipped', () => {
      const error = new AllBackendsFailedError([], undefined, ['ogmios: does not support getNetworkInformation', 'koios: circuit open']);

      expect(error.message).toBe('All backends failed: no backend available (ogmios: does not support getNetworkInformation; koios: circuit open)');
      expect(error.statusCode).toBe(503);
    });
  });

  describe('ConfigError', () => {
    it('should create config error', () => {
      const error = new ConfigError('Missing ODATANO_URL');

      expect(error.message).toBe('Missing ODATANO_URL');
      expect(error.name).toBe('ConfigError');
      expect(error instanceof Error).toBe(true);
    });
  });

  describe('BackendInitError', () => {
    it('should create init error with backend name', () => {
      const originalError = new Error('Connection failed');
      const error = new BackendInitError('koios', originalError);

      expect(error.message).toBe('Failed to initialize backend: koios (Connection failed)');
      expect(error.backendName).toBe('koios');
      expect(error.originalError).toBe(originalError);
      expect(error.name).toBe('BackendInitError');
    });

    it('carries the HTTP cause of a rate-limited init', () => {
      const axiosLike = { message: 'Request failed with status code 429', response: { status: 429, data: 'Exceeded Tier Limit' } };
      const error = new BackendInitError('koios', axiosLike);

      expect(error.message).toBe('Failed to initialize backend: koios (Request failed with status code 429)');
    });
  });

  describe('AllBackendsInitFailedError', () => {
    it('should create error with all init failures', () => {
      const errors = [
        new BackendInitError('odatano', new Error('Auth failed')),
        new BackendInitError('koios', new Error('Connection timeout')),
      ];

      const error = new AllBackendsInitFailedError(errors);

      expect(error.message).toContain('CardanoClient startup failed');
      expect(error.message).toContain('odatano: Auth failed');
      expect(error.message).toContain('koios: Connection timeout');
      expect(error.errors).toEqual(errors);
      expect(error.name).toBe('AllBackendsInitFailedError');
    });

    it('should handle init errors with non-string originals', () => {
      const errors = [
        new BackendInitError('odatano', { code: 500 }),
      ];

      const error = new AllBackendsInitFailedError(errors);
      expect(error.message).toContain('odatano');
    });
  });

  describe('getErrorStatus', () => {
    it('should extract status from error.status', () => {
      const err = { status: 404 };
      expect(getErrorStatus(err)).toBe(404);
    });

    it('should extract status from error.response.status', () => {
      const err = { response: { status: 503 } };
      expect(getErrorStatus(err)).toBe(503);
    });

    it('should prefer direct status over response status', () => {
      const err = { status: 400, response: { status: 503 } };
      expect(getErrorStatus(err)).toBe(400);
    });

    it('should return 500 for unknown error', () => {
      expect(getErrorStatus({})).toBe(500);
      expect(getErrorStatus(null)).toBe(500);
      expect(getErrorStatus(undefined)).toBe(500);
    });
  });

  describe('getErrorMessage', () => {
    it('should extract message from error.message', () => {
      const err = new Error('Test error');
      expect(getErrorMessage(err)).toBe('Test error');
    });

    it('should return unknown for empty error', () => {
      expect(getErrorMessage({})).toBe('Unknown error');
      expect(getErrorMessage(null)).toBe('Unknown error');
      expect(getErrorMessage(undefined)).toBe('Unknown error');
    });

    it('should handle error with only code', () => {
      const err = { code: 'SOME_CODE' };
      expect(getErrorMessage(err)).toBe('Unknown error');
    });
  });

  describe('normalizeBackendError', () => {
    it('should return already normalized BackendError', () => {
      const originalError = new BackendError('Already normalized');
      const result = normalizeBackendError(originalError);

      expect(result).toBe(originalError);
    });

    it('should map an Ogmios 3010 script failure to a 400 ScriptValidationError with the validator detail', () => {
      const error = Object.assign(new Error('Some scripts of the transactions terminated with error(s).'), {
        code: 3010,
        data: [{ validator: { index: 0, purpose: 'withdraw' }, error: { code: 3012, message: 'failed', data: { validationError: 'Caused by: (error)', traces: ['t1'] } } }],
      });
      const result = normalizeBackendError(error, 'ogmios');

      expect(result).toBeInstanceOf(ScriptValidationError);
      expect(result.statusCode).toBe(400);
      expect(result.message).toContain('(3010)');
      expect(result.message).toContain('"purpose":"withdraw"');
      expect(result.message).toContain('Caused by: (error)');
      expect(result.message).toContain('"traces":["t1"]');
    });

    it('should convert message "not found" to 404 NotFoundError (even with 5xx status)', () => {
      const error = { status: 500, message: 'Transaction not found' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(404);
      expect(result.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should convert 404 status to NotFoundError', () => {
      const error = { status: 404, message: 'Resource not found' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should convert plain 404 status to NotFoundError (Priority 3 - exact 404 not caught earlier)', () => {
      const error = { status: 404, message: 'Error occurred' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(result).toBeInstanceOf(NotFoundError);
      expect(result.backendName).toBe('odatano');
    });

    it('should convert 5xx error to 503 ProviderUnavailableError', () => {
      const error = { status: 500, message: 'Server error' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert 429 status to RateLimitError', () => {
      const error = { status: 429, message: 'Too many requests' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(429);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_RATE_LIMITED);
      expect(result).toBeInstanceOf(RateLimitError);
    });

    it('should convert rate limit message to RateLimitError (even without 429 status)', () => {
      const error = { status: 403, message: 'Rate limit exceeded' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(429);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_RATE_LIMITED);
      expect(result).toBeInstanceOf(RateLimitError);
    });

    it('should extract retry-after header from rate limit error', () => {
      const error = {
        status: 429,
        message: 'Too many requests',
        response: {
          headers: { 'retry-after': '60' }
        }
      };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.message).toContain('retry after 60s');
      expect(result).toBeInstanceOf(RateLimitError);
    });

    it('should convert network error to 503 ProviderUnavailableError', () => {
      const error = { message: 'Network timeout' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
    });

    it('should check message for "not found" in 4xx range', () => {
      const error = { status: 400, message: 'Resource does not exist' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    // PostgREST server-side SQL faults surfaced as HTTP 400
    it('should classify PostgREST 42703 (undefined column) 400 as 503 ProviderUnavailableError', () => {
      // A half-migrated SQL function on one provider LB instance answers 400 with a server-side code.
      const error = {
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: { code: '42703', details: null, hint: null, message: 'column dc.live_deleg_count does not exist' },
        },
      };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toContain('42703');
      expect(result.message).toContain('does not exist');
    });

    it('should classify PostgREST 57014 (statement timeout) 400 as 503 ProviderUnavailableError', () => {
      const error = {
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: { code: '57014', message: 'canceling statement due to statement timeout' },
        },
      };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should NOT reclassify PostgREST client-input errors (class 22) — stays 400', () => {
      const error = {
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: { code: '22P02', message: 'invalid input syntax for type' },
        },
      };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(400);
      expect(result).toBeInstanceOf(TransactionValidationError);
    });

    it('should NOT misread the PostgREST "does not exist" message as a resource 404', () => {
      // 'column … does not exist' contains the Priority-4 'does not exist' hint —
      // the code-based check must win so a provider fault is not served as 404.
      const error = {
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: { code: '42703', message: 'column dc.live_deleg_count does not exist' },
        },
      };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result).not.toBeInstanceOf(NotFoundError);
    });

    it('should convert unknown error to 503 PROVIDER_UNAVAILABLE', () => {
      const error = new Error('Unknown error');
      const result = normalizeBackendError(error);

      // Unknown errors get status 500 from getErrorStatus, which triggers >= 500 path → 503
      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
    });

    it('should convert error without status to ProviderUnavailable (Priority 6 - unknown/network error)', () => {
      const error = { message: 'Something went wrong', someProperty: 'value' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.backendName).toBe('koios');
      expect(result.message).toContain('Something went wrong');
    });

    it('should convert null error to ProviderUnavailable (Priority 6)', () => {
      const result = normalizeBackendError(null, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toBe('Unknown error');
    });

    it('should convert undefined error to ProviderUnavailable (Priority 6)', () => {
      const result = normalizeBackendError(undefined, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toBe('Unknown error');
    });

    it('should convert generic Error without HTTP properties to ProviderUnavailable (Priority 6)', () => {
      const error = new Error('Generic network failure');
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toContain('Generic network failure');
    });

    it('should convert ECONNREFUSED error to ProviderUnavailable (Priority 6)', () => {
      const error = new Error('ECONNREFUSED - Connection refused');
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toContain('ECONNREFUSED');
    });

    it('should convert ETIMEDOUT error to ProviderUnavailable (Priority 6)', () => {
      const error = new Error('ETIMEDOUT - Connection timeout');
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert status < 400 to ProviderUnavailable (Priority 6 - unusual redirect)', () => {
      const error = { status: 301, message: 'Moved permanently' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
      expect(result.message).toContain('Moved permanently');
    });

    it('should convert status 200 with error message to ProviderUnavailable (Priority 6)', () => {
      const error = { status: 200, message: 'Unexpected success status with error' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert status 302 to ProviderUnavailable (Priority 6)', () => {
      const error = { status: 302, message: 'Found - redirect' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should preserve original error', () => {
      const originalError = { status: 503, message: 'Timeout' };
      const result = normalizeBackendError(originalError, 'odatano');

      expect(result.originalError).toBe(originalError);
    });

    it('should convert 400 error to TransactionValidationError when not "not found"', () => {
      const error = { status: 400, message: 'Invalid request format' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(400);
      expect(result.code).toBe(ERROR_CODES.TX_VALIDATION_FAILED);
      expect(result).toBeInstanceOf(TransactionValidationError);
    });

    it('turns a refused key (401, 402, 403) into a 503, so another backend is asked', () => {
      for (const status of [401, 402, 403]) {
        const result = normalizeBackendError({ status, message: 'Forbidden' }, 'koios');
        expect(result).toBeInstanceOf(ProviderUnavailableError);
        expect(result.statusCode).toBe(503);
        expect(result.message).toContain(`Provider authentication failed (${status})`);
        expect(isBackendVerdict(result)).toBe(false);
      }
    });

    it('should convert 405 error to ProviderUnavailable', () => {
      const error = { status: 405, message: 'Method Not Allowed' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert 502 error to ProviderUnavailable', () => {
      const error = { status: 502, message: 'Bad Gateway' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert 503 error to ProviderUnavailable', () => {
      const error = { status: 503, message: 'Service Unavailable' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should convert 504 error to ProviderUnavailable', () => {
      const error = { status: 504, message: 'Gateway Timeout' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(503);
      expect(result.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(result).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should prioritize message "not found" over 4xx status (400)', () => {
      const error = { status: 400, message: 'The resource does not exist' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should prioritize message "not found" over 5xx status (503)', () => {
      const error = { status: 503, message: 'Address has not been found' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should detect "no data found" as not found', () => {
      const error = { status: 200, message: 'No data found for this transaction' };
      const result = normalizeBackendError(error, 'koios');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should NOT classify provider-outage wording as 404 (would be breaker-exempt)', () => {
      // bare 'no data' / 'not available' also appear in outage messages;
      // a 404 would hide the 503 and exempt it from the breaker
      const outage = normalizeBackendError({ status: 503, message: 'Service temporarily not available' }, 'koios');
      expect(outage.statusCode).toBe(503);
      expect(outage).toBeInstanceOf(ProviderUnavailableError);
    });

    it('should classify "malformed address" on a read as 404, not as tx validation', () => {
      // 'malformed address' must win over the 'malformed' validation hint
      const result = normalizeBackendError({ status: 400, message: 'Malformed address provided' }, 'odatano');
      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should detect "empty result" as not found', () => {
      const error = { status: 500, message: 'Empty result set' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    it('should detect "invalid address" as not found', () => {
      const error = { status: 400, message: 'Invalid address for network' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result.statusCode).toBe(404);
      expect(result).toBeInstanceOf(NotFoundError);
    });

    // TypeError from an uninitialized backend
    it('should convert TypeError "Cannot read properties of null" to BackendInitError', () => {
      const error = new TypeError('Cannot read properties of null (reading "query")');
      const result = normalizeBackendError(error, 'koios');

      expect(result).toBeInstanceOf(BackendInitError);
      expect(result.backendName).toBe('koios');
      expect(((result as BackendInitError).originalError as Error | undefined)?.message).toContain('not initialized');
    });

    it('should convert TypeError "Cannot read properties of undefined" to BackendInitError', () => {
      const error = new TypeError('Cannot read properties of undefined (reading "fetch")');
      const result = normalizeBackendError(error, 'odatano');

      expect(result).toBeInstanceOf(BackendInitError);
      expect(result.backendName).toBe('odatano');
    });

    it('should convert TypeError "null is not an object" to BackendInitError', () => {
      const error = new TypeError('null is not an object (evaluating "this.client.request")');
      const result = normalizeBackendError(error, 'ogmios');

      expect(result).toBeInstanceOf(BackendInitError);
      expect(result.backendName).toBe('ogmios');
    });

    it('should convert TypeError "undefined is not an object" to BackendInitError', () => {
      const error = new TypeError('undefined is not an object (evaluating "api.get")');
      const result = normalizeBackendError(error, 'koios');

      expect(result).toBeInstanceOf(BackendInitError);
      expect(result.backendName).toBe('koios');
    });

    it('should use "unknown" as backend name when not provided for TypeError', () => {
      const error = new TypeError('Cannot read properties of null (reading "test")');
      const result = normalizeBackendError(error);

      expect(result).toBeInstanceOf(BackendInitError);
      expect(result.backendName).toBe('unknown');
    });

    it('should convert "already exists" message to TransactionAlreadySubmittedError', () => {
      const error = { status: 400, message: 'Transaction abc123def456 already exists in mempool' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result).toBeInstanceOf(TransactionAlreadySubmittedError);
      expect(result.statusCode).toBe(409);
    });

    it('should convert "already submitted" message to TransactionAlreadySubmittedError', () => {
      const error = { status: 500, message: 'Transaction already submitted' };
      const result = normalizeBackendError(error, 'koios');

      expect(result).toBeInstanceOf(TransactionAlreadySubmittedError);
    });

    it('should extract txHash from TransactionAlreadySubmittedError message', () => {
      const txHash = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const error = { message: `Transaction ${txHash} already known` };
      const result = normalizeBackendError(error, 'ogmios');

      expect(result).toBeInstanceOf(TransactionAlreadySubmittedError);
      expect((result as any).message).toContain(txHash);
    });

    it('should convert "duplicate" message to TransactionAlreadySubmittedError', () => {
      const error = { message: 'Duplicate transaction detected' };
      const result = normalizeBackendError(error, 'odatano');

      expect(result).toBeInstanceOf(TransactionAlreadySubmittedError);
    });

    it('should convert "in mempool" message to TransactionAlreadySubmittedError', () => {
      const error = { message: 'Transaction is already in mempool' };
      const result = normalizeBackendError(error, 'koios');

      expect(result).toBeInstanceOf(TransactionAlreadySubmittedError);
    });
  });

  describe('rejectInvalid', () => {
    it('should throw BackendError with invalid input error', () => {
      const mockReq = {} as any;

      
      expect(() => {
        rejectInvalid(mockReq, 'TestContext', 'Invalid value', 'fieldName');
      }).toThrow(BackendError);

      try {
        rejectInvalid(mockReq, 'TestContext', 'Invalid value', 'fieldName');
      } catch (error: any) {
        expect(error.statusCode).toBe(400);
        expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
        expect(error.message).toBe('TestContext: Invalid value');
        expect(error.target).toBe('fieldName');
      }
    });

    it('should throw BackendError without target', () => {
      const mockReq = {} as any;

      
      expect(() => {
        rejectInvalid(mockReq, 'TestContext', 'Invalid value');
      }).toThrow(BackendError);

      try {
        rejectInvalid(mockReq, 'TestContext', 'Invalid value');
      } catch (error: any) {
        expect(error.statusCode).toBe(400);
        expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
        expect(error.message).toBe('TestContext: Invalid value');
        expect(error.target).toBeUndefined();
      }
    });
  });

  describe('rejectMissing', () => {
    it('should throw BackendError for missing field', () => {
      const mockReq = {} as any;

      
      expect(() => {
        rejectMissing(mockReq, 'TestContext', 'requiredField');
      }).toThrow(BackendError);

      try {
        rejectMissing(mockReq, 'TestContext', 'requiredField');
      } catch (error: any) {
        expect(error.statusCode).toBe(400);
        expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
        expect(error.message).toBe('TestContext: requiredField is required');
        expect(error.target).toBe('requiredField');
      }
    });
  });
});

describe('isSubmitRejection', () => {
  const refusal = new TransactionValidationError('ValueNotConserved', undefined);
  const outage = new ProviderUnavailableError('node down', 'ogmios');

  it('is true for a refusal by the node', () => {
    expect(isSubmitRejection(refusal)).toBe(true);
    expect(isSubmitRejection(new ScriptValidationError('PlutusFailure'))).toBe(true);
    expect(isSubmitRejection(new AllBackendsFailedError([refusal, refusal]))).toBe(true);
  });

  it('is false for an outage, a rate limit and anything that is no backend answer', () => {
    expect(isSubmitRejection(outage)).toBe(false);
    expect(isSubmitRejection(new RateLimitError('slow down', 'koios'))).toBe(false);
    expect(isSubmitRejection(new BackendError('boom'))).toBe(false);
    expect(isSubmitRejection(new Error('socket hang up'))).toBe(false);
  });

  it('is false as soon as one asked backend gave no verdict, and when none was asked', () => {
    expect(isSubmitRejection(new AllBackendsFailedError([outage, refusal]))).toBe(false);
    expect(isSubmitRejection(new AllBackendsFailedError([], undefined, ['koios: circuit open']))).toBe(false);
  });
});

describe('isOperationFailure', () => {
  const httpError = (status: number, data: Record<string, unknown> = {}) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

  it('is true for a server error and a database error the provider answered with', () => {
    expect(isOperationFailure(normalizeBackendError(httpError(503), 'koios'))).toBe(true);
    expect(isOperationFailure(normalizeBackendError(httpError(502), 'koios'))).toBe(true);
    const sqlFault = normalizeBackendError(httpError(400, { code: '42804', message: 'structure of query does not match' }), 'koios');
    expect(sqlFault).toBeInstanceOf(ProviderUnavailableError);
    expect(isOperationFailure(sqlFault)).toBe(true);
  });

  it('is false without an answer: not reachable, a timeout of the call', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
    expect(isOperationFailure(normalizeBackendError(refused, 'koios'))).toBe(false);
    expect(isOperationFailure(new ProviderUnavailableError('Backend timeout', 'koios', 60_000))).toBe(false);
  });

  it('is false for a rate limit and a refused key, which concern every call', () => {
    expect(isOperationFailure(normalizeBackendError(httpError(429), 'koios'))).toBe(false);
    expect(isOperationFailure(normalizeBackendError(httpError(503, { error: 'rate limit reached' }), 'koios'))).toBe(false);
    for (const status of [401, 402, 403]) expect(isOperationFailure(normalizeBackendError(httpError(status), 'koios'))).toBe(false);
  });

  it('keeps the status of the answer out of the response body', () => {
    const err = normalizeBackendError(httpError(503), 'koios');
    expect(err.providerStatus).toBe(503);
    expect(Object.keys(err)).not.toContain('providerStatus');
  });
});

describe('SubmitOutcomeUnknownError', () => {
  it('is a 503 with its own code and carries the hash and the cause', () => {
    const cause = new ProviderUnavailableError('node down', 'ogmios');
    const err = new SubmitOutcomeUnknownError('ab'.repeat(32), cause);

    expect(err).toMatchObject({ statusCode: 503, code: ERROR_CODES.SUBMIT_OUTCOME_UNKNOWN, txHash: 'ab'.repeat(32) });
    expect(err.message).toContain('ab'.repeat(32));
    expect(err.originalError).toBe(cause);
  });
});

describe('BackendError on the wire', () => {
  it('exposes message, status, code and target, never the backend internals', () => {
    const err = new BackendError('Op: bad x', 400, ERROR_CODES.INVALID_INPUT, 'koios', new Error('socket'), 'x');
    // CAP copies the enumerable fields of a thrown error into the response body
    expect(Object.keys(err).sort()).toEqual(['code', 'statusCode', 'target']);
    expect(err.name).toBe('BackendError');
    expect(err.backendName).toBe('koios');
    expect((err.originalError as Error).message).toBe('socket');
  });
});

describe('the text of a 5xx answer', () => {
  it('names the backend and the kind of failure where the message quotes a provider', () => {
    const refused = normalizeBackendError(Object.assign(new Error('connect ECONNREFUSED 172.18.0.5:1337'), { code: 'ECONNREFUSED' }), 'ogmios');
    expect(refused.message).toContain('172.18.0.5:1337');
    expect(answerMessage(refused)).toBe('ogmios: not reachable (ECONNREFUSED)');

    const gateway = normalizeBackendError({ message: 'Bad Gateway from https://user:secret@host', response: { status: 502 } }, 'koios');
    expect(answerMessage(gateway)).toBe('koios: HTTP 502');

    const key = normalizeBackendError({ message: 'key abc is not valid', response: { status: 403 } }, 'koios');
    expect(answerMessage(key)).toBe('koios: provider authentication failed (403)');

    const sql = normalizeBackendError({ response: { status: 400, data: { code: '57014', message: 'canceling statement' } } }, 'koios');
    expect(answerMessage(sql)).toBe('koios: provider database error (57014)');

    expect(answerMessage(normalizeBackendError({ code: 3000, message: 'node says no' }))).toBe('backend: request failed');
  });

  it('keeps a message ODATANO wrote, and every 4xx message', () => {
    expect(answerMessage(new ProviderUnavailableError('Block at height 5 is not indexed here', 'odatano'))).toBe('Block at height 5 is not indexed here');
    const refused = normalizeBackendError({ message: 'witness missing', response: { status: 400 } }, 'koios');
    expect(refused.statusCode).toBe(400);
    expect(answerMessage(refused)).toBe('Transaction validation failed: witness missing');
  });

  it('carries through the errors that wrap a provider failure', () => {
    const cause = normalizeBackendError({ message: 'upstream at 10.0.0.9 died', response: { status: 502 } }, 'koios');
    expect(answerMessage(new AllBackendsFailedError([cause]))).toBe('All backends failed: koios: HTTP 502');
    expect(answerMessage(new AllBackendsFailedError([], undefined, ['koios: circuit open']))).toBe('All backends failed: no backend available (koios: circuit open)');

    const hash = 'ab'.repeat(32);
    const advice = 'It may still reach the chain: read its status before sending a replacement.';
    const unknown = new SubmitOutcomeUnknownError(hash, new AllBackendsFailedError([cause]));
    expect(unknown.message).toContain('10.0.0.9');
    expect(answerMessage(unknown)).toBe(`Submit of transaction ${hash} got no verdict (All backends failed: koios: HTTP 502). ${advice}`);
    // an error of unknown origin is not quoted; a refusal is, as its own 400 would say it
    expect(answerMessage(new SubmitOutcomeUnknownError(hash, new Error('socket hang up at node:1337')))).toBe(`Submit of transaction ${hash} got no verdict. ${advice}`);
    expect(answerMessage(new SubmitOutcomeUnknownError(hash, new TransactionValidationError('node rejected the transaction: BadInputsUTxO'))))
      .toBe(`Submit of transaction ${hash} got no verdict (node rejected the transaction: BadInputsUTxO). ${advice}`);
    expect(answerMessage(new SubmitOutcomeUnknownError(hash))).toBe(`Submit of transaction ${hash} got no verdict. ${advice}`);

    expect(answerMessage(new BackendInitError('ogmios', new Error('ws://user:secret@node:1337 refused')))).toBe('Failed to initialize backend: ogmios');
  });

  it('gives a stored field the text of the answer', () => {
    const cause = normalizeBackendError({ message: 'upstream at 10.0.0.9 died', response: { status: 502 } }, 'koios');
    expect(storedMessage(cause)).toBe('koios: HTTP 502');
    expect(storedMessage(new AllBackendsFailedError([cause]))).toBe('All backends failed: koios: HTTP 502');
    expect(storedMessage(new TransactionValidationError('node rejected the transaction: BadInputsUTxO'))).toBe('node rejected the transaction: BadInputsUTxO');
    expect(storedMessage(new Error('Transaction ab is not on chain yet and may still land'))).toBe('Transaction ab is not on chain yet and may still land');
    expect(storedMessage('lease lost')).toBe('lease lost');
  });

  it('stays out of the response body CAP builds from a thrown error', () => {
    const err = new ProviderUnavailableError('x', 'koios').answeredAs('koios: HTTP 502');
    expect(Object.keys(err)).not.toContain('publicMessage');
    expect(err.publicMessage).toBe('koios: HTTP 502');
  });
});

describe('error helpers', () => {
  it('errorText keeps the message of any thrown value within ERROR_TEXT_MAX', () => {
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText('plain')).toBe('plain');
    expect(errorText(new Error('x'.repeat(ERROR_TEXT_MAX + 50)))).toHaveLength(ERROR_TEXT_MAX);
  });

  it('nodeRejectionReason collects the error entries of a submit-api body', () => {
    expect(nodeRejectionReason({ contents: { error: ['BadInputsUTxO', 'ValueNotConservedUTxO'] } })).toBe('BadInputsUTxO; ValueNotConservedUTxO');
    expect(nodeRejectionReason('{"error":"FeeTooSmallUTxO"}')).toBe('FeeTooSmallUTxO');
    expect(nodeRejectionReason('plain text')).toBe('plain text');
  });

  it('submitRejection keeps the class of a known refusal and makes the rest a validation error', () => {
    expect(submitRejection('transaction already known', 'koios', null)).toBeInstanceOf(TransactionAlreadySubmittedError);
    expect(submitRejection('PlutusFailure in script', 'koios', null)).toBeInstanceOf(ScriptValidationError);
    const refused = submitRejection('BadInputsUTxO', 'odatano', null);
    expect(refused).toBeInstanceOf(TransactionValidationError);
    expect(refused.message).toBe('node rejected the transaction: BadInputsUTxO');
  });
});
