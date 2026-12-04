// A BackendError thrown outside handleRequest reaches CAP as it is, and in production CAP replaces
// the body of a 5xx by its status text. The error hook gives it the answer mapError builds.
import cds from '@sap/cds';
import { BackendError, answerMessage } from './errors';

const logger = cds.log('ErrorAnswers');

/** Makes a 5xx BackendError answer with its code and the text ODATANO built; other errors stay. */
export function keepServerErrorAnswer(err: unknown): void {
  if (!(err instanceof BackendError) || err.statusCode < 500) return;
  const text = answerMessage(err);
  if (text !== err.message) {
    logger.error(`${err.code}: ${err.message}`);
    err.message = text;
  }
  err.$sanitize = false;
}

/** Registers the rule on `srv`; called once per service implementation. */
export function answerServerErrors(srv: Pick<cds.Service, 'on'>): void {
  srv.on('error', (err: Error) => keepServerErrorAnswer(err));
}
