/**
 * GetFirstActivity on the real model in an in-memory SQLite (srv/blockchain/first-activity.ts).
 */
import cds from '@sap/cds';
import type { Transaction as CapTransaction } from '@sap/cds';
import path from 'path';
import { firstActivity } from '../../srv/blockchain/first-activity';
import { paymentCredentialOf, txSeqOf } from '../../srv/utils/mappers';

const { INSERT, DELETE } = cds.ql;
const T = (e: string) => `odatano.cardano.${e}`;
const ADDRESS = 'addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8';
const POLICY = 'ab'.repeat(28);
const h = (c: string) => c.repeat(64);
const SCOPE = { shelleyStartSlot: 0, assetHistory: true };
const db = () => cds.db as unknown as CapTransaction;

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const conn = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(conn);

  // blocks 1 <- 2 <- 3; the address receives in blocks 2 and 3, the policy mints in block 3
  await cds.run(INSERT.into(T('Blocks')).entries(
    { hash: h('1'), slot: 100, height: 1 },
    { hash: h('2'), slot: 200, height: 2, previousHash: h('1') },
    // stored by an older version without previousHash: the block before is found by height
    { hash: h('3'), slot: 300, height: 3 },
  ));
  await cds.run(INSERT.into(T('Transactions')).entries(
    { hash: h('a'), txSeq: txSeqOf(200, 0), slot: 200, blockHash: h('2'), blockHeight: 2, txIndex: 0 },
    { hash: h('b'), txSeq: txSeqOf(300, 1), slot: 300, blockHash: h('3'), blockHeight: 3, txIndex: 1 },
  ));
  const credential = paymentCredentialOf(ADDRESS);
  await cds.run(INSERT.into(T('TransactionOutputs')).entries(
    { txSeq: txSeqOf(300, 1), outputIndex: 0, address_address: ADDRESS, utxo_paymentCredential: credential },
    { txSeq: txSeqOf(200, 0), outputIndex: 1, address_address: ADDRESS, utxo_paymentCredential: credential },
  ));
  await cds.run(INSERT.into(T('AssetHistory')).entries(
    { unit: `${POLICY}01`, txHash: h('b'), action: 'mint', quantity: '1', blockHeight: 3 },
    { unit: `${POLICY}02`, txHash: h('a'), action: 'burn', quantity: '1', blockHeight: 2 },
    { unit: `${'ab'.repeat(27)}ac01`, txHash: h('a'), action: 'mint', quantity: '1', blockHeight: 2 },
  ));
});

beforeEach(async () => {
  await cds.run(DELETE.from(T('CardanoSyncState')));
  await cds.run(INSERT.into(T('CardanoSyncState')).entries({ ID: 'SINGLETON', startSlot: 0, lastSlot: 300, lastHeight: 3 }));
});

describe('firstActivity', () => {
  it('finds the first output at an address and the first mint of a policy, with the block before', async () => {
    const r = await firstActivity(db(), SCOPE, [ADDRESS], [POLICY]);
    expect(r.items).toEqual([
      { kind: 'address', value: ADDRESS, txHash: h('a'), slot: 200, blockHash: h('2'), blockHeight: 2, previousSlot: 100, previousBlockHash: h('1') },
      { kind: 'policy', value: POLICY, txHash: h('b'), slot: 300, blockHash: h('3'), blockHeight: 3, previousSlot: 200, previousBlockHash: h('2') },
    ]);
    expect(r).toMatchObject({ complete: true, crawlStartSlot: 0, crawledToSlot: 300, earliest: { kind: 'address', slot: 200 } });
  });

  it('answers null fields for a policy never minted and no earliest', async () => {
    const r = await firstActivity(db(), SCOPE, [], ['cd'.repeat(28)]);
    expect(r.items[0]).toMatchObject({ kind: 'policy', txHash: null, slot: null, previousBlockHash: null });
    expect(r.earliest).toBeNull();
  });

  it('is not complete when the crawl starts after Shelley, or policies are asked without asset history', async () => {
    expect((await firstActivity(db(), { ...SCOPE, assetHistory: false }, [ADDRESS], [])).complete).toBe(true);
    expect((await firstActivity(db(), { ...SCOPE, assetHistory: false }, [], [POLICY])).complete).toBe(false);
    await cds.run(DELETE.from(T('CardanoSyncState')));
    await cds.run(INSERT.into(T('CardanoSyncState')).entries({ ID: 'SINGLETON', startSlot: 150, lastSlot: 300, lastHeight: 3 }));
    expect((await firstActivity(db(), SCOPE, [ADDRESS], [])).complete).toBe(false);
  });
});
