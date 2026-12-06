/**
 * The $metadata of every service, rendered the way CAP serves it, against the committed file.
 * A change to the model, to an annotation or to the CDS compiler shows as a diff here.
 * After an intended change: `npx vitest run --project unit test/unit/odata-metadata.test.ts -u`.
 */
import cds from '@sap/cds';
import path from 'node:path';

// cds.localize and the service option of to.edmx are not in the published typings
const capi = cds as unknown as {
  compile: { to: { edmx: (model: unknown, options: { service: string }) => string } };
  localize: (model: unknown, locale: string, edmx: string) => string;
};

const root = path.join(__dirname, '..', '..');
let model: unknown;
let services: string[];

beforeAll(async () => {
  // the model the image serves: every file under srv/ and what they use
  model = cds.linked(cds.compile.for.nodejs(await cds.load(path.join(root, 'srv'))) as never);
  const definitions = (model as { definitions: Record<string, { kind: string }> }).definitions;
  services = Object.keys(definitions).filter((name) => definitions[name].kind === 'service').sort();
});

describe('$metadata', () => {
  it('knows the seven services', () => {
    expect(services).toEqual([
      'CardanoAgentService', 'CardanoBackendService', 'CardanoIndexerService', 'CardanoODataService',
      'CardanoSignService', 'CardanoTransactionService', 'CardanoWorkerService',
    ]);
  });

  it.each([
    'CardanoAgentService', 'CardanoBackendService', 'CardanoIndexerService', 'CardanoODataService',
    'CardanoSignService', 'CardanoTransactionService', 'CardanoWorkerService',
  ])('%s', async (service) => {
    // as CAP's $metadata endpoint renders it, in the default language
    const edmx = capi.localize(model, 'en', capi.compile.to.edmx(model, { service }));
    await expect(edmx).toMatchFileSnapshot(path.join(__dirname, '__snapshots__', 'metadata', `${service}.xml`));
  });
});
