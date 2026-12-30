/**
 * Asks Koios once per run whether it serves a plain tx_info request. A test file reads the answer
 * with inject() while its tests are collected, so a suite that cannot run is skipped with its hooks.
 */
import type { TestProject } from 'vitest/node';
import { koiosTxInfoError } from './test-fixtures';

export default async function setup(project: TestProject): Promise<void> {
  // Koios not reachable from here is no verdict: the suites run and report it.
  const failure = await koiosTxInfoError().catch(() => null);
  project.provide('koiosTxInfoError', failure);
  if (failure) {
    // eslint-disable-next-line no-console -- one-line run banner
    console.log(`[vitest] Koios answers a plain tx_info request with ${failure}: test/integration/core.koios.test.ts is skipped`);
  }
}

declare module 'vitest' {
  export interface ProvidedContext {
    koiosTxInfoError: string | null; // null = the request works; else the SQL error code or the HTTP status
  }
}
