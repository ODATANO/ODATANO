/**
 * handleRequest: an error the API answers below 500 is logged at debug, since CAP writes its own
 * line for every rejected request; everything else stays an error line.
 */
import type { Request } from '@sap/cds';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@sap/cds', () => {
  const cds = { log: vi.fn(() => log), tx: vi.fn(() => ({})) };
  return { default: cds, ...cds };
});

import { handleRequest } from '../../srv/utils/backend-request-handler';
import { NotFoundError, ProviderUnavailableError } from '../../srv/utils/errors';

const request = (): Request => ({
  event: 'GetThing',
  reject: vi.fn((answer: { status: number }) => { throw Object.assign(new Error('rejected'), answer); }),
}) as unknown as Request;
const failing = (err: unknown) => handleRequest(request(), async () => { throw err; });

beforeEach(() => vi.clearAllMocks());

describe('handleRequest', () => {
  it('logs an answer below 500 at debug', async () => {
    const err = new NotFoundError('no such block');

    await expect(failing(err)).rejects.toMatchObject({ status: 404 });

    expect(log.debug).toHaveBeenCalledWith({ err }, 'GetThing error');
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs a 5xx and an unexpected error as an error', async () => {
    const unavailable = new ProviderUnavailableError('ogmios');
    await expect(failing(unavailable)).rejects.toMatchObject({ status: 503 });
    expect(log.error).toHaveBeenCalledWith({ err: unavailable }, 'GetThing error');

    const unexpected = new TypeError('boom');
    await expect(failing(unexpected)).rejects.toMatchObject({ status: 500 });
    expect(log.error).toHaveBeenCalledWith({ err: unexpected }, 'GetThing error');
    expect(log.debug).not.toHaveBeenCalled();
  });
});
