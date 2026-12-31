/**
 * The metadata rewrite of backfillTransactions against the real model on an in-memory SQLite:
 * stored rows are matched by transaction and label, and a second run writes nothing.
 */
import cds from '@sap/cds';
import path from 'path';
import { rewriteMetadata } from '../../srv/blockchain/crawler/transaction-backfill';
import type { MetadataLabelTx, Transaction } from '../../srv/utils/types';

const { SELECT, INSERT, DELETE } = cds.ql;
const METADATA = 'odatano.cardano.TransactionMetadata';
const T = 'c'.repeat(64);
const SLOT = 110;
const SEQ = SLOT * 65536;
/** The largest label: its key is -1. */
const MAX_LABEL = '18446744073709551615';

const chainTx = (metadata: MetadataLabelTx[]): Transaction => ({
  hash: T, blockHash: 'b1', blockHeight: SLOT, slot: SLOT, index: 0, fee: '0', deposit: '0', size: null, blockTime: 0,
  inputs: [], outputs: [], redeemers: [], metadata,
});
const label = (id: string, json: MetadataLabelTx['json'], incomplete?: boolean): MetadataLabelTx =>
  ({ txHash: T, label: id, json, ...(incomplete ? { incomplete } : {}) });
const stored = async (): Promise<Record<string, string | null>> => {
  const rows = (await cds.run(SELECT.from(METADATA).columns('label', 'payload'))) as Array<{ label: string; payload: string | null }>;
  return Object.fromEntries(rows.map((r) => [r.label, r.payload]));
};

beforeAll(async () => {
  const csn = await cds.load(path.resolve(__dirname, '../../db'));
  cds.model = cds.compile.for.nodejs(csn) as typeof cds.model;
  const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
  // cds.deploy is not part of the published typings
  await (cds as unknown as { deploy: (model: unknown) => { to: (db: unknown) => Promise<unknown> } }).deploy(csn).to(db);
});

beforeEach(async () => {
  await cds.run(DELETE.from(METADATA));
});

describe('rewriteMetadata', () => {
  it('replaces what differs, keeps what says the same, and writes nothing the second time', async () => {
    await cds.run(INSERT.into(METADATA).entries([
      { id: 1155, tx_hash: T, label: '1155', payload: '{"v":1}', txSeq: SEQ },
      { id: 674, tx_hash: T, label: '674', payload: '{"n":1,"msg":["hi"]}', txSeq: SEQ },
      { id: -1, tx_hash: T, label: MAX_LABEL, payload: null, txSeq: SEQ },
      { id: 7, tx_hash: T, label: '7', payload: '{"v":1,"hash":"0x01"}', txSeq: SEQ },
    ]));
    const txs = [chainTx([
      label('1155', { v: 1, hash: '0xc8c8' }),
      label('674', { msg: ['hi'], n: 1 }),
      label(MAX_LABEL, '0xbeef'),
      label('7', { v: 1 }, true),
      label('721', { name: 'new' }),
    ])];

    expect(await cds.tx((tx) => rewriteMetadata(tx, txs))).toBe(3);
    expect(await stored()).toEqual({
      '1155': '{"v":1,"hash":"0xc8c8"}',
      '674': '{"n":1,"msg":["hi"]}',
      [MAX_LABEL]: '"0xbeef"',
      '7': '{"v":1,"hash":"0x01"}',
      '721': '{"name":"new"}',
    });

    expect(await cds.tx((tx) => rewriteMetadata(tx, txs))).toBe(0);
  });
});
