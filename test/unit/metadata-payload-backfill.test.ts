/**
 * Metadata payload backfill: a second chain-sync stream over already crawled blocks that reads and
 * writes TransactionMetadata only. CQL is mocked; the fake backend replays scripted blocks.
 */
type Q = { _op: string; entity: string; _where?: any; entries?: unknown };
const { dbRun, fakeDb } = vi.hoisted(() => {
  const dbRun = vi.fn<(q: Q) => Promise<unknown>>();
  return { dbRun, fakeDb: { run: dbRun } };
});
vi.mock('@sap/cds', () => {
  const select = (op: string) => (entity: string) => {
    const q: any = { _op: op, entity, SELECT: {} };
    q.columns = () => q;
    q.where = (where: unknown) => { q._where = where; return q; };
    return q;
  };
  const cdsMock = {
    log: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    tx: (fn: (db: typeof fakeDb) => unknown) => fn(fakeDb),
    ql: {
      SELECT: Object.assign({ one: { from: select('SELECT.one') } }, { from: select('SELECT.many') }),
      UPSERT: { into: (entity: string) => ({ entries: (entries: unknown) => ({ _op: 'UPSERT', entity, entries }) }) },
      UPDATE: {}, DELETE: {},
    },
  };
  return { default: cdsMock, ...cdsMock };
});
vi.mock('#cds-models/odatano/cardano', () => ({
  Block: 'Blocks', Transactions: 'Transactions', TransactionMetadata: 'TransactionMetadata',
  TransactionCertificates: 'TransactionCertificates', TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
}));
vi.mock('../../srv/blockchain/crawler/sync-state', () => ({
  readCursor: vi.fn(async () => ({ startSlot: 100, startBlockHash: 'start', lastSlot: 900 })),
}));

import { backfillMetadataPayloads, samePayload } from '../../srv/blockchain/crawler/metadata-payload-backfill';
import type { ChainSyncCallbacks, ChainSyncHandle } from '../../srv/blockchain/backends/cardano-backend';
import type { MetadataLabelTx, Transaction } from '../../srv/utils/types';

const SEQ = (slot: number, index = 0) => slot * 65536 + index;
const hash = (c: string) => c.repeat(64);
const block = (slot: number, id: string) => ({ time: slot, height: slot, hash: id, slot, slotLeader: '' }) as any;
const label = (txHash: string, id: string, json: MetadataLabelTx['json'], incomplete?: boolean): MetadataLabelTx =>
  ({ txHash, label: id, json, ...(incomplete ? { incomplete } : {}) });
const chainTx = (txHash: string, slot: number, metadata?: MetadataLabelTx[]): Transaction => ({
  hash: txHash, blockHash: 'b', blockHeight: slot, slot, index: 0, fee: '0', deposit: '0', size: null, blockTime: 0,
  inputs: [], outputs: [], metadata,
});

type Row = Record<string, unknown>;
/** The index: its blocks by hash and the stored metadata rows. */
function fakeIndex(blocks: string[], stored: Row[] = []) {
  dbRun.mockImplementation(async (q: Q) => {
    if (q.entity === 'Blocks') return q._op === 'SELECT.one' ? { hash: 'start', slot: 100 } : blocks.map((h) => ({ hash: h }));
    if (q.entity === 'TransactionMetadata' && q._op === 'SELECT.many') return stored.filter((r) => q._where.tx_hash.in.includes(r.tx_hash));
    return [];
  });
}
function fakeClient(script: Array<[ReturnType<typeof block>, Transaction[]]>) {
  const backend = {
    openChainSync: vi.fn(async (_from: unknown, cb: ChainSyncCallbacks): Promise<ChainSyncHandle> => {
      void (async () => {
        await cb.rollBackward({ slot: 0, hash: 'x' });
        for (const [b, txs] of script) await cb.rollForward(b, txs);
      })();
      return { close: vi.fn(async () => undefined) };
    }),
  };
  return { getChainSyncBackend: () => backend } as any;
}
const statements = (op: string) => dbRun.mock.calls.map((c) => c[0]).filter((q) => q._op === op && q.entity === 'TransactionMetadata');

beforeEach(() => { dbRun.mockReset(); });

describe('backfillMetadataPayloads', () => {
  const A = hash('a'), B = hash('b'), C = hash('c');

  it('writes only the payloads that are missing or differ, and counts them', async () => {
    fakeIndex(['b1', 'b2'], [
      { id: '1155', tx_hash: A, payload: '{"v":1}' },
      { id: '674', tx_hash: A, payload: '{"n":1,"msg":["hi"]}' },
      { id: '7', tx_hash: B, payload: null },
    ]);
    const result = await backfillMetadataPayloads({
      client: fakeClient([
        [block(110, 'b1'), [chainTx(A, 110, [label(A, '1155', { v: 1, hash: '0xc8c8' }), label(A, '674', { msg: ['hi'], n: 1 })])]],
        [block(120, 'b2'), [chainTx(B, 120, [label(B, '7', '0xbeef')]), chainTx(C, 120)]],
      ]),
      fromSlot: 110, toSlot: 120,
    });

    expect(result).toMatchObject({ blocks: 2, transactions: 3, labels: 3, payloads: 2, incomplete: 0, atSlot: 120, fromSlot: 110, toSlot: 120 });
    expect(statements('UPSERT').flatMap((q) => q.entries)).toEqual([
      { id: 1155, tx_hash: A, label: '1155', payload: '{"v":1,"hash":"0xc8c8"}', txSeq: SEQ(110) },
      { id: 7, tx_hash: B, label: '7', payload: '"0xbeef"', txSeq: SEQ(120) },
    ]);
    // one read per batch, for the transactions that carry metadata
    expect(statements('SELECT.many').map((q) => q._where)).toEqual([{ tx_hash: { in: [A, B] } }]);
  });

  it('touches no statement on the metadata table for blocks without metadata', async () => {
    fakeIndex(['b1']);
    const result = await backfillMetadataPayloads({ client: fakeClient([[block(110, 'b1'), [chainTx(A, 110)]]]), fromSlot: 110, toSlot: 110 });
    expect(result).toMatchObject({ blocks: 1, transactions: 1, labels: 0, payloads: 0 });
    expect(dbRun.mock.calls.map((c) => c[0]).filter((q) => q.entity === 'TransactionMetadata')).toEqual([]);
  });

  it('leaves the stored payload of a label that came without readable CBOR, and counts it', async () => {
    fakeIndex(['b1'], [{ id: '1155', tx_hash: A, payload: '{"v":1,"hash":"0xc8c8"}' }, { id: '2', tx_hash: A, payload: '"old"' }]);
    const result = await backfillMetadataPayloads({
      client: fakeClient([[block(110, 'b1'), [chainTx(A, 110, [label(A, '1155', { v: 1 }, true), label(A, '2', 'new')])]]]),
      fromSlot: 110, toSlot: 110,
    });
    expect(result).toMatchObject({ labels: 1, payloads: 1, incomplete: 1 });
    expect(statements('UPSERT').flatMap((q) => q.entries)).toEqual([{ id: 2, tx_hash: A, label: '2', payload: '"new"', txSeq: SEQ(110) }]);
  });

  it('fails when no label of the range came with its CBOR', async () => {
    fakeIndex(['b1']);
    await expect(backfillMetadataPayloads({
      client: fakeClient([[block(110, 'b1'), [chainTx(A, 110, [label(A, '1', { v: 1 }, true)])]]]), fromSlot: 110, toSlot: 110,
    })).rejects.toThrow('None of the 1 metadata labels read from slot 110 on came with its CBOR. Start Ogmios with --include-metadata-cbor.');
    expect(statements('UPSERT')).toEqual([]);
  });

  it('ends a long stream without metadata CBOR after its first thousand labels', async () => {
    const slots = Array.from({ length: 6 }, (_, i) => 110 + i);
    fakeIndex(slots.map((s) => `b${s}`));
    const many = (slot: number) => chainTx(hash('d'), slot, Array.from({ length: 400 }, (_, i) => label(hash('d'), String(i), 1, true)));
    const progress: number[] = [];
    await expect(backfillMetadataPayloads({
      client: fakeClient(slots.map((s) => [block(s, `b${s}`), [many(s)]])), fromSlot: 110, toSlot: 115, batchBlocks: 1,
      onProgress: (p) => progress.push(p.blocks),
    })).rejects.toThrow(/None of the 1200 metadata labels/);
    // the third block passes the limit; its batch is not committed
    expect(progress).toEqual([1, 2]);
  });

  it('refuses without a chain-sync backend', async () => {
    await expect(backfillMetadataPayloads({ client: { getChainSyncBackend: () => null } as any, fromSlot: 110, toSlot: 120 }))
      .rejects.toThrow('No chain-sync backend available');
  });
});

describe('samePayload', () => {
  it('compares payloads by content', () => {
    expect(samePayload('{"a":1,"b":[1,2]}', '{"b":[1,2],"a":1}')).toBe(true);
    expect(samePayload('{"a":1,"b":[1,2]}', '{"a":1,"b":[2,1]}')).toBe(false);
    expect(samePayload('{"n":18446744073709551615}', '{"n":18446744073709551614}')).toBe(false);
    expect(samePayload(null, null)).toBe(true);
    expect(samePayload(null, '{}')).toBe(false);
    expect(samePayload('not json', '{}')).toBe(false);
    // any depth: 20,000 lists around a map whose keys come in another order
    const deep = (inner: string) => '['.repeat(20000) + inner + ']'.repeat(20000);
    expect(samePayload(deep('{"a":1,"b":"0x01"}'), deep('{"b":"0x01","a":1}'))).toBe(true);
    expect(samePayload(deep('{"a":1,"b":"0x01"}'), deep('{"a":1,"b":"0x02"}'))).toBe(false);
  });
});
