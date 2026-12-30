/**
 * Runs the shared CardanoService and error-handling suites against Koios only,
 * so no fallback can mask a failure.
 */

process.env.BACKENDS = 'koios';

// Koios /pool_info on the free preview tier regularly exceeds the 15s CI default;
// 60s keeps the pool reads of this suite from timing out.
process.env.PRIMARY_TIMEOUT_MS = '60000';
process.env.FALLBACK_TIMEOUT_MS = '60000';

import { inject } from 'vitest';
import { createBackendTestSuite } from './core-test-suite';
import { createErrorBackendSuite } from './error-handling.backend';
import { koiosUrl } from './test-fixtures';

process.env.KOIOS_API_URL = koiosUrl();

// Transactions, metadata and the transactions of an address come from tx_info. While Koios does
// not serve it, those reads fail and open the circuit of the only backend here, so every other
// read fails with them. Both suites are skipped then, with their hooks.
const skip = inject('koiosTxInfoError') !== null;

// Koios does not support metadata label queries.
createBackendTestSuite({
  backendName: 'koios',
  txBuilderName: 'buildooor',
  skip,
});

createErrorBackendSuite({
  backendName: 'koios',
  txBuilderName: 'buildooor',
  skip,
});
