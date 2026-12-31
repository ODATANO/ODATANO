import cds from '@sap/cds';
import type { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import packageJson from '../../package.json';
import routerPackageJson from '../../app/router/package.json';
import security from '../../xs-security.json';

// At runtime `cds` is an EventEmitter, but its public TS type doesn't expose
// `listeners`/`emit`/`removeAllListeners`. Cast once for use in this suite.
const cdsBus = cds as unknown as EventEmitter;

/**
 * Plugin bootstrap contract: the `served` handler in src/plugin.ts must swallow (log only)
 * a failing start so a host CAP app never crashes. Exercised by mocking srv/server.
 */

describe('src/plugin.ts — bootstrap fault tolerance', () => {
  // Snapshot the cds listeners we'll mutate, so other suites in the same worker are unaffected.
  let originalServedListeners: Array<(...args: unknown[]) => unknown>;
  let originalShutdownListeners: Array<(...args: unknown[]) => unknown>;
  let originalLoadedListeners: Array<(...args: unknown[]) => unknown>;

  beforeEach(() => {
    vi.resetModules();
    originalServedListeners = cdsBus.listeners('served') as Array<(...args: unknown[]) => unknown>;
    originalShutdownListeners = cdsBus.listeners('shutdown') as Array<(...args: unknown[]) => unknown>;
    originalLoadedListeners = cdsBus.listeners('loaded') as Array<(...args: unknown[]) => unknown>;
    cdsBus.removeAllListeners('served');
    cdsBus.removeAllListeners('shutdown');
    cdsBus.removeAllListeners('loaded');
  });

  it('builds package artifacts during prepare without duplicate pack hooks', () => {
    expect(packageJson.scripts.prepare).toBe('patch-package && npm run build:package');
    expect((packageJson.scripts as Record<string, string | undefined>).prepack).toBeUndefined();
    // The library patches name exact versions. An install script of the package would run in every host project.
    expect(packageJson.dependencies['@harmoniclabs/cardano-ledger-ts']).toBe('0.6.1');
    expect(packageJson.dependencies['@harmoniclabs/buildooor']).toBe('0.3.0');
    expect(fs.readdirSync(path.resolve(__dirname, '../../patches')).sort()).toEqual([
      '@harmoniclabs+buildooor+0.3.0.patch', '@harmoniclabs+cardano-ledger-ts+0.6.1.patch',
    ]);
    expect(packageJson.files).toContain('patches/');
    const scripts = packageJson.scripts as Record<string, string | undefined>;
    expect([scripts.preinstall, scripts.install, scripts.postinstall]).toEqual([undefined, undefined, undefined]);
    expect(packageJson.overrides.esbuild).toBe('0.28.2');
    expect(packageJson.overrides.ws).toBe('7.5.16');
    expect(routerPackageJson.dependencies['@sap/approuter']).toBe('24.0.0');
    // The router must not depend on the root package: a `file:../..` dependency makes
    // the MTA production install run the root `prepare` build without devDependencies.
    expect((routerPackageJson.dependencies as Record<string, string | undefined>)['@odatano/core']).toBeUndefined();
    expect((routerPackageJson.dependencies as Record<string, string | undefined>).odatano).toBeUndefined();
    expect((routerPackageJson as Record<string, unknown>).overrides).toEqual({ ws: '8.23.4' });
  });

  it('gates crawler control actions with the XSUAA Admin scope', async () => {
    const model = await cds.load(path.resolve(__dirname, '../../srv/cardano-indexer-service.cds'));
    const definitions = model.definitions as Record<string, any>;
    const pause = definitions['CardanoIndexerService.pauseCrawler'];
    const resume = definitions['CardanoIndexerService.resumeCrawler'];

    expect(pause['@requires']).toBe('Admin');
    expect(resume['@requires']).toBe('Admin');
    expect(security.scopes).toContainEqual(expect.objectContaining({ name: '$XSAPPNAME.Admin' }));
    expect(security['role-templates']).toContainEqual(expect.objectContaining({
      name: 'CardanoAdmin',
      'scope-references': expect.arrayContaining(['$XSAPPNAME.Admin']),
    }));
    // Least privilege: CardanoUser must not carry the Admin scope — crawler/worker control is CardanoAdmin-only.
    const cardanoUser = (security['role-templates'] as Array<{ name: string; 'scope-references': string[] }>)
      .find((t) => t.name === 'CardanoUser');
    expect(cardanoUser).toBeDefined();
    expect(cardanoUser!['scope-references']).not.toContain('$XSAPPNAME.Admin');
    expect(security.authorities).not.toContain('$XSAPPNAME.Admin');
  });

  afterEach(() => {
    cdsBus.removeAllListeners('served');
    cdsBus.removeAllListeners('shutdown');
    cdsBus.removeAllListeners('loaded');
    for (const fn of originalServedListeners) cds.on('served', fn as never);
    for (const fn of originalShutdownListeners) cds.on('shutdown', fn as never);
    for (const fn of originalLoadedListeners) cds.on('loaded', fn as never);
  });

  it('does not throw when the start rejects', async () => {
    // Mock the dynamic `import('../srv/server')` target so the start throws.
    const startService = vi.fn().mockRejectedValue(new Error('synthetic start failure'));
    vi.doMock('../../srv/server', () => ({ startService }));

    // Loading plugin.ts registers its `served`/`shutdown`/`loaded` listeners.
    await import('../../src/plugin.js');

    // Emitting 'served' should not reject — the plugin must swallow start errors.
    let caught: unknown;
    try {
      await Promise.resolve(cdsBus.emit('served'));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeUndefined();
    expect(startService).toHaveBeenCalledTimes(1);
  });

  it('starts through the retrying start of the server module', async () => {
    const startService = vi.fn().mockResolvedValue(undefined);
    const shutdown = vi.fn().mockResolvedValue(undefined);
    vi.doMock('../../srv/server', () => ({ startService }));
    vi.doMock('../../src/index', () => ({ initialize: vi.fn(), shutdown }));
    await import('../../src/plugin.js');

    await Promise.resolve(cdsBus.emit('served'));
    await Promise.resolve(cdsBus.emit('served'));
    expect(startService).toHaveBeenCalledTimes(1);

    // A start that is still retrying is ended by the shutdown as well.
    cdsBus.emit('shutdown');
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1));
  });

  it('registers every service model of the package, so a consumer project serves all of them', async () => {
    vi.doMock('../../src/index', () => ({ initialize: vi.fn(), shutdown: vi.fn() }));
    await import('../../src/plugin.js');

    const srvDir = path.resolve(__dirname, '../../srv');
    const shipped = (await import('node:fs')).readdirSync(srvDir)
      .filter((file) => file.endsWith('-service.cds') || file === 'cardano-service.cds')
      .map((file) => `@odatano/core/srv/${file.replace(/\.cds$/, '')}`);
    const kinds = (cds.env.requires as unknown as { kinds: Record<string, { model: string[] }> }).kinds;
    const registered = kinds['odatano-core'].model;

    expect(shipped).toHaveLength(7);
    expect([...registered].sort()).toEqual(['@odatano/core/db/schema', ...shipped].sort());
  });

  it('does not throw on shutdown when never initialized', async () => {
    vi.doMock('../../src/index', () => ({
      initialize: vi.fn(),
      shutdown: vi.fn(),
    }));
    await import('../../src/plugin.js');

    // The shutdown handler short-circuits when never initialized. cds.emit may return
    // a non-Promise when no async handler runs, hence Promise.resolve.
    let caught: unknown;
    try {
      await Promise.resolve(cdsBus.emit('shutdown'));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeUndefined();
  });
});
