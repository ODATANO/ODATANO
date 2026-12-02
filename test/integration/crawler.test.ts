/**
 * Chain crawler against a real Ogmios and real SQLite: contiguous chain-sync ingest with
 * hashes matching the backend, recovery from a fork slept through (intersection ladder →
 * rollBackward) and the analytics by-products. Self-skips without a synced node.
 */

import cds from '@sap/cds';
// Native require: shares the module graph with the booted CAP server.
const { createTestContext, resetAppContext } =
  require('../../srv/server') as typeof import('../../srv/server');
const { startCrawler, stopCrawler } =
  require('../../srv/blockchain/crawler') as typeof import('../../srv/blockchain/crawler');

const { SELECT, UPDATE, DELETE } = cds.ql;

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 });

process.env.SKIP_AUTO_INIT = 'true';
process.env.BACKENDS = 'ogmios,koios';
process.env.OGMIOS_URL = process.env.OGMIOS_URL || 'ws://localhost:1337';

const BLOCKS = 20;                       // enough to prove contiguity, fast over chain-sync
const FORK = 3;                          // blocks to orphan in the recovery test
const NETWORK = process.env.NETWORK || 'preview';
const KOIOS = NETWORK === 'mainnet' ? 'https://api.koios.rest/api/v1' : `https://${NETWORK}.koios.rest/api/v1`;

type Ctx = { skip: () => void };
type RefBlock = { hash: string; slot: number; height: number };

async function koios(path: string): Promise<Array<Record<string, any>>> {
  const headers: Record<string, string> = process.env.KOIOS_API_KEY ? { Authorization: `Bearer ${process.env.KOIOS_API_KEY}` } : {};
  const res = await fetch(`${KOIOS}${path}`, { headers });
  if (!res.ok) throw new Error(`koios ${path} → ${res.status}`);
  return res.json() as Promise<Array<Record<string, any>>>;
}

/** Reference block from Koios, independent of the crawler under test. */
async function refBlock(height: number): Promise<RefBlock> {
  const [b] = await koios(`/blocks?block_height=eq.${height}&select=hash,abs_slot,block_height`);
  if (!b) throw new Error(`koios knows no block at height ${height}`);
  return { hash: b.hash, slot: Number(b.abs_slot), height: Number(b.block_height) };
}

/** Ogmios must be connected AND at the tip — a syncing node cannot serve a recent point. */
async function ogmiosReady(): Promise<boolean> {
  const url = (process.env.OGMIOS_URL as string).replace(/^ws/, 'http') + '/health';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return false;
    const h = await res.json() as { connectionStatus?: string; networkSynchronization?: number };
    return h.connectionStatus === 'connected' && (h.networkSynchronization ?? 0) > 0.99;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rows = async <T = Record<string, any>>(q: unknown): Promise<T[]> =>
  (await cds.tx((tx) => tx.run(q as never))) as T[];

describe('chain crawler (integration: real Ogmios + real SQLite)', () => {
  const test = cds.test(__dirname + '/../../');
  const expect = test.expect;

  let ready = false;
  let start: RefBlock;
  let target = 0;

  beforeAll(async () => {
    ready = await ogmiosReady();
    if (!ready) return;
    const ctx = await createTestContext(['ogmios', 'koios']);
    resetAppContext(ctx);
    const [tip] = await koios('/tip');
    target = Number(tip.block_no);
    start = await refBlock(target - BLOCKS);
  });

  afterEach(async () => {
    await stopCrawler();
    await cds.tx(async (tx) => {
      await tx.run(DELETE.from('odatano.cardano.CardanoSyncState'));
      await tx.run(DELETE.from('odatano.cardano.CardanoReorgLog'));
    });
  });

  /** Boot the crawler over chain-sync from the shared start point. */
  async function crawl(): Promise<void> {
    const { getCardanoClient, getCardanoIndexer } = require('../../srv/server') as typeof import('../../srv/server');
    await startCrawler({
      client: getCardanoClient(),
      indexer: getCardanoIndexer(),
      network: NETWORK,
      config: {
        enabled: true,
        startSlot: start.slot,
        startBlockHash: start.hash,
        source: 'ogmios',
        batchSize: 20,
        confirmationDepth: 3,
        pollIntervalMs: 20000,
        // analytics coverage: the free by-products on, the provider-billed ones off
        assetHistory: true,
        assetCatalogue: 'bare',
        assetEnrichRate: 2,
        epochSnapshots: false,
        certificates: false,
        utxoSet: false,
      },
    }, true);
  }

  /** Wait until the cursor reaches `height`, or give up. */
  async function waitForHeight(height: number, timeoutMs = 60_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let last = 0;
    while (Date.now() < deadline) {
      const [cursor] = await rows(SELECT.from('odatano.cardano.CardanoSyncState'));
      last = Number(cursor?.lastHeight ?? 0);
      if (last >= height) return last;
      await sleep(500);
    }
    return last;
  }

  it('ingests a contiguous range over chain-sync that matches the chain', async (ctx: Ctx) => {
    if (!ready) return ctx.skip();

    await crawl();
    const reached = await waitForHeight(target);
    expect(reached, 'crawler did not reach the target tip').to.be.at.least(target);

    const blocks = await rows(
      SELECT.from('odatano.cardano.Blocks').columns('height', 'hash', 'slot').orderBy('height'),
    );
    const crawled = blocks.filter((b) => Number(b.height) > start.height);
    expect(crawled.length, 'expected the whole requested range').to.be.at.least(BLOCKS);

    // Contiguous: a gap means a lost block, which no row count would reveal.
    const heights = crawled.map((b) => Number(b.height));
    for (let i = 1; i < heights.length; i++) {
      expect(heights[i], `gap after height ${heights[i - 1]}`).to.equal(heights[i - 1] + 1);
    }

    // And the data is right, not merely present.
    const sample = crawled[Math.floor(crawled.length / 2)];
    const ref = await refBlock(Number(sample.height));
    expect(sample.hash).to.equal(ref.hash);
    expect(Number(sample.slot)).to.equal(Number(ref.slot));
  });

  it('catalogues every native asset it sees and records the range\'s mint/burn events', async (ctx: Ctx) => {
    if (!ready) return ctx.skip();

    await crawl();
    const reached = await waitForHeight(target);
    expect(reached, 'crawler did not reach the target tip').to.be.at.least(target);

    // Every native-asset unit on an output needs a catalogue row. TransactionOutputAssets
    // also carries `lovelace`, which is never an Assets row.
    const outputUnits = await rows(
      SELECT.from('odatano.cardano.TransactionOutputAssets').columns('unit'),
    );
    const distinct = [...new Set(outputUnits.map((r) => String(r.unit)))].filter((u) => u !== 'lovelace');
    if (distinct.length === 0) return ctx.skip(); // an asset-free range proves nothing

    const assets = await rows(SELECT.from('odatano.cardano.Assets').columns('unit', 'policyId', 'fingerprint'));
    const catalogued = new Set(assets.map((a) => String(a.unit)));
    for (const unit of distinct) {
      expect(catalogued.has(unit), `no Assets row for ${unit}`).to.equal(true);
    }
    // the bare row is derived, not empty
    const sample = assets.find((a) => String(a.unit) === distinct[0])!;
    expect(String(sample.policyId)).to.equal(distinct[0].slice(0, 56));
    expect(String(sample.fingerprint)).to.match(/^asset1/);

    // Mint/burn: every recorded event must belong to a transaction of the crawled
    // range, and its quantity must be a positive amount with the sign in `action`.
    const history = await rows(
      SELECT.from('odatano.cardano.AssetHistory').columns('unit', 'txHash', 'action', 'quantity'),
    );
    for (const row of history) {
      expect(['mint', 'burn']).to.contain(String(row.action));
      expect(BigInt(String(row.quantity)) > 0n, `non-positive quantity for ${row.unit}`).to.equal(true);
      const tx = await rows(
        SELECT.from('odatano.cardano.Transactions').columns('hash').where({ hash: row.txHash }),
      );
      expect(tx.length, `AssetHistory row for an unknown tx ${row.txHash}`).to.equal(1);
    }
  });

  it('recovers from a fork it slept through instead of dying on "No intersection found"', async (ctx: Ctx) => {
    if (!ready) return ctx.skip();

    await crawl();
    const reached = await waitForHeight(target);
    expect(reached).to.be.at.least(target);
    await stopCrawler();

    // Stage an orphaned chain: the last crawled blocks get off-chain hashes and the
    // cursor points at that dead tip.
    const tail = (await rows(
      SELECT.from('odatano.cardano.Blocks').columns('height', 'hash').orderBy('height'),
    )).slice(-FORK);
    const forkHash = (real: string) => 'dead' + real.slice(4);
    await cds.tx(async (tx) => {
      for (const b of tail) {
        await tx.run(UPDATE.entity('odatano.cardano.Blocks')
          .set({ hash: forkHash(String(b.hash)) }).where({ height: b.height }));
      }
      await tx.run(UPDATE.entity('odatano.cardano.CardanoSyncState')
        .set({ lastBlockHash: forkHash(String(tail[tail.length - 1].hash)) }));
    });

    await crawl();

    // The ladder of ancestors lets the node intersect at the last common block and
    // report a rollBackward, which the reorg handling resolves.
    const deadline = Date.now() + 60_000;
    let reorgs: Record<string, any>[] = [];
    while (Date.now() < deadline) {
      reorgs = await rows(SELECT.from('odatano.cardano.CardanoReorgLog'));
      if (reorgs.length) break;
      await sleep(500);
    }
    expect(reorgs.length, 'the fork was never detected — the pipeline likely died').to.be.at.least(1);
    expect(Number(reorgs[0].blocksRolledBack)).to.be.at.least(1);

    // The synthetic blocks are gone and the canonical chain is back.
    const synthetic = await rows(
      SELECT.from('odatano.cardano.Blocks').columns('hash').where({ hash: { like: 'dead%' } }),
    );
    expect(synthetic, 'orphaned rows survived the rollback').to.have.length(0);

    const [cursor] = await rows(SELECT.from('odatano.cardano.CardanoSyncState'));
    expect(cursor.syncStatus, 'a recoverable fork must not latch the cluster off')
      .to.not.equal('error');
    expect(cursor.desiredRunning).to.not.equal(false);
  });

  it('exposes the cursor through CardanoIndexerService.getStatus()', async (ctx: Ctx) => {
    if (!ready) return ctx.skip();

    await crawl();
    await waitForHeight(start.height + 1, 30_000);

    const res = await test.get('/odata/v4/cardano-indexer/getStatus()', {
      auth: { username: 'alice', password: '' },
    });
    expect(res.data.running).to.equal(true);
    // CAP 10 serializes Int64/Decimal as strings — the contract consumers see.
    expect(res.data.lastHeight).to.be.a('string');
    expect(Number(res.data.lastHeight)).to.be.greaterThan(0);
  });
});
