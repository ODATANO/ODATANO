/**
 * Error answers in production: CAP replaces the body of a 5xx by its status text unless the
 * error opts out. Our rejections run through CAP's real HTTP adapter here, so a CAP that
 * changes that rule fails this test instead of hiding our codes again.
 */
import cds from '@sap/cds';
import fs from 'fs';
import path from 'path';
import { mapError } from '../../srv/utils/mappers';
import { BackendError, ProviderUnavailableError, SubmitOutcomeUnknownError, normalizeBackendError } from '../../srv/utils/errors';
import { ERROR_CODES } from '../../srv/utils/error-codes';
import { QUERY_CANCELED, rewriteQueryTimeout } from '../../srv/utils/read-limits';
import { answerServerErrors, keepServerErrorAnswer } from '../../srv/utils/error-answers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const HttpAdapter = require('@sap/cds/lib/srv/protocols/http');

type Body = { code?: string; message?: string; target?: string };
const adapter = HttpAdapter.prototype as { normalized: (err: unknown) => unknown; response4: (outcome: { error: unknown }) => { error: Body } };

/** The error body CAP sends for `err`, built the way its error middleware does. */
const bodyOf = (err: unknown): Body => ({ ...adapter.response4({ error: adapter.normalized(err) }).error });

/** The error a handler ends with when it maps `err`. */
function rejected(err: unknown): unknown {
  try {
    return mapError(new cds.Request({ event: 'Op' }), err, 'Op');
  } catch (thrown) {
    return thrown;
  }
}

describe('error answers in production', () => {
  const previous = process.env.NODE_ENV;
  beforeAll(() => { process.env.NODE_ENV = 'production'; });
  afterAll(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });

  it('CAP replaces a 5xx that does not opt out', () => {
    expect(bodyOf(Object.assign(new Error('relation "x" does not exist'), { status: 500 }))).toEqual({ message: 'Internal Server Error', code: '500' });
  });

  it('a provider failure keeps its code and the text ODATANO built', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 172.18.0.5:1337'), { code: 'ECONNREFUSED' });
    expect(bodyOf(rejected(normalizeBackendError(refused, 'ogmios')))).toEqual({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: `[${ERROR_CODES.PROVIDER_UNAVAILABLE}] Op: ogmios: not reachable (ECONNREFUSED)`,
    });
  });

  it('a submit without a verdict keeps its code, the hash, the advice and the kind of failure', () => {
    const down = normalizeBackendError({ message: 'Service temporarily unavailable at https://node:1337', response: { status: 503 } }, 'koios');
    const body = bodyOf(rejected(new SubmitOutcomeUnknownError('ab'.repeat(32), down)));
    expect(body.code).toBe(ERROR_CODES.SUBMIT_OUTCOME_UNKNOWN);
    expect(body.message).toContain('ab'.repeat(32));
    expect(body.message).toContain('got no verdict (koios: HTTP 503)');
    expect(body.message).toContain('read its status');
    expect(body.message).not.toContain('node:1337');
  });

  it('an unexpected error answers ODATANO_INTERNAL_ERROR with a fixed text', () => {
    expect(bodyOf(rejected(new TypeError('x is not a function')))).toEqual({
      code: ERROR_CODES.INTERNAL_ERROR,
      message: `[${ERROR_CODES.INTERNAL_ERROR}] Op: An internal error occurred`,
    });
  });

  it('a read cancelled by the timeout keeps its code on both ways out', () => {
    const cancelled = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: QUERY_CANCELED });
    expect(bodyOf(rejected(cancelled())).code).toBe(ERROR_CODES.QUERY_TIMEOUT);
    // a generic read: the statement error itself reaches CAP, rewritten by the service's error hook
    const generic = cancelled();
    rewriteQueryTimeout(generic);
    const body = bodyOf(generic);
    expect(body.code).toBe(ERROR_CODES.QUERY_TIMEOUT);
    expect(body.message).toContain('read timeout');
  });

  it('a 4xx is answered as before, with its target', () => {
    expect(bodyOf(rejected(new BackendError('Op: x is required', 400, ERROR_CODES.INVALID_INPUT, undefined, undefined, 'x')))).toEqual({
      code: ERROR_CODES.INVALID_INPUT,
      message: `[${ERROR_CODES.INVALID_INPUT}] Op: Op: x is required`,
      target: 'x',
    });
  });

  describe('a BackendError thrown past mapError', () => {
    /** The error hook `answerServerErrors` registers, run on `err` as CAP runs it at the rollback. */
    const throughHook = <E>(err: E): E => {
      const hooks: Array<(err: Error) => void> = [];
      answerServerErrors({ on: (_event: string, hook: (err: Error) => void) => { hooks.push(hook); } } as never);
      for (const hook of hooks) hook(err as Error);
      return err;
    };

    it('loses code and message without the hook', () => {
      expect(bodyOf(new ProviderUnavailableError('Application not initialized', 'odatano-bootstrap'))).toEqual({ message: 'Service Unavailable', code: '503' });
    });

    it('keeps its code, and answers with the text ODATANO built', () => {
      const err = new ProviderUnavailableError('Application not initialized, the start failed: connect ECONNREFUSED 10.0.0.9:5432. The start is retried in the background.', 'odatano-bootstrap')
        .answeredAs('The service is not initialized');
      expect(bodyOf(throughHook(err))).toEqual({ code: ERROR_CODES.PROVIDER_UNAVAILABLE, message: 'The service is not initialized' });
    });

    it('keeps a message ODATANO wrote', () => {
      const err = new BackendError('HSM is not configured or not connected', 503, ERROR_CODES.HSM_NOT_CONFIGURED, undefined, undefined, 'hsm');
      expect(bodyOf(throughHook(err))).toEqual({ code: ERROR_CODES.HSM_NOT_CONFIGURED, message: 'HSM is not configured or not connected', target: 'hsm' });
    });

    it('leaves a 4xx and every other error as they are', () => {
      const refused = new BackendError('x is required', 400, ERROR_CODES.INVALID_INPUT);
      keepServerErrorAnswer(refused);
      expect(refused.$sanitize).toBeUndefined();
      const unexpected = Object.assign(new Error('relation "x" does not exist'), { status: 500 });
      expect(bodyOf(throughHook(unexpected))).toEqual({ message: 'Internal Server Error', code: '500' });
    });
  });
});

describe('every service implementation', () => {
  const SRV = path.resolve(__dirname, '../../srv');
  const files = fs.readdirSync(SRV).filter(f => f.endsWith('-service.cds')).map(f => f.replace(/\.cds$/, ''));

  it.each(files)('%s keeps the answer of a 5xx it throws', (file) => {
    const source = fs.readFileSync(path.join(SRV, `${file}.ts`), 'utf8');
    expect(source).toMatch(/\r?\n {2}answerNumbersAsText\(srv\);\r?\n {2}answerServerErrors\(srv\);/);
  });
});
