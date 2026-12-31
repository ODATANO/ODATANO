/**
 * Transaction metadata as JSON, decoded from the CBOR of one label: the no-schema form of
 * cardano-db-sync, with byte strings as "0x" plus hex.
 */
import { Cbor, CborArray, CborBytes, CborMap, CborNegInt, CborSimple, CborText, CborUInt } from '@harmoniclabs/cbor';
import type { CborObj } from '@harmoniclabs/cbor';
import { BuildooorTxBuilder } from '../../srv/blockchain/transaction-building/buildooor-tx';
import { metadatumJsonFromCbor } from '../../srv/cbor/metadatum-json';
import { stringifyJson } from '../../srv/utils/deep-json';

const hex = (node: CborObj): string => Buffer.from(Cbor.encode(node)).toString('hex');

/** What the CBOR library and a walk by recursion make of a metadatum: the reference for ordinary depth. */
function byLibrary(node: CborObj): unknown {
  if (node instanceof CborUInt || node instanceof CborNegInt) {
    return node.num >= BigInt(Number.MIN_SAFE_INTEGER) && node.num <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(node.num) : node.num;
  }
  if (node instanceof CborBytes) return '0x' + Buffer.from(node.bytes).toString('hex');
  if (node instanceof CborText) return node.text;
  if (node instanceof CborArray) return node.array.map(byLibrary);
  if (node instanceof CborMap) {
    return Object.fromEntries(node.map.map(({ k, v }) => {
      const key = byLibrary(k);
      return [typeof key === 'string' ? key : typeof key === 'object' ? stringifyJson(key) : String(key), byLibrary(v)];
    }));
  }
  throw new TypeError('not a transaction metadatum');
}

/** A metadatum tree from a seeded generator, so a failure names its seed. */
function randomMetadatum(next: () => number, depth: number): CborObj {
  const kind = Math.floor(next() * (depth > 4 ? 4 : 6));
  if (kind === 0) return new CborUInt(BigInt(Math.floor(next() * 2 ** 40)) * (next() < 0.2 ? 70000n : 1n));
  if (kind === 1) return new CborNegInt(-1n - BigInt(Math.floor(next() * 2 ** 40)) * (next() < 0.2 ? 70000n : 1n));
  if (kind === 2) return new CborBytes(Buffer.from(Array.from({ length: Math.floor(next() * 40) }, () => Math.floor(next() * 256))));
  if (kind === 3) return new CborText(['', 'a', 'schema', 'ü€𝄞', '__proto__', 'x'.repeat(64)][Math.floor(next() * 6)]);
  const size = Math.floor(next() * 5);
  if (kind === 4) return new CborArray(Array.from({ length: size }, () => randomMetadatum(next, depth + 1)));
  return new CborMap(Array.from({ length: size }, () => ({ k: randomMetadatum(next, depth + 3), v: randomMetadatum(next, depth + 1) })));
}
const seeded = (seed: number) => () => {
  // mulberry32
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const bytes = (text: string): CborBytes => new CborBytes(Buffer.from(text, 'hex'));
const entry = (k: CborObj, v: CborObj) => ({ k, v });

describe('metadatumJsonFromCbor', () => {
  it('renders a byte string as "0x" plus its hex, at the top, in a map and in a list', () => {
    expect(metadatumJsonFromCbor(hex(bytes('deadbeef')))).toBe('0xdeadbeef');
    const label = new CborMap([
      entry(new CborText('schema'), new CborText('anchor/v1')),
      entry(new CborText('payloadHash'), bytes('c8'.repeat(32))),
      entry(new CborText('parts'), new CborArray([bytes('01'), new CborText('two'), new CborUInt(3)])),
    ]);
    expect(metadatumJsonFromCbor(hex(label))).toEqual({
      schema: 'anchor/v1',
      payloadHash: '0x' + 'c8'.repeat(32),
      parts: ['0x01', 'two', 3],
    });
  });

  it('writes a map key as text: a number in decimal, bytes with the prefix, a list or a map as JSON', () => {
    const label = new CborMap([
      entry(new CborUInt(5), new CborText('uint')),
      entry(new CborNegInt(-1), new CborText('negative')),
      entry(bytes('beef'), new CborText('bytes')),
      entry(new CborArray([new CborText('a'), new CborUInt(1)]), new CborText('list')),
      entry(new CborMap([entry(new CborText('k'), bytes('01'))]), new CborText('map')),
    ]);
    expect(metadatumJsonFromCbor(hex(label))).toEqual({
      '5': 'uint',
      '-1': 'negative',
      '0xbeef': 'bytes',
      '["a",1]': 'list',
      '{"k":"0x01"}': 'map',
    });
  });

  it('keeps an integer exact: a number in the safe range, a bigint beyond it', () => {
    expect(metadatumJsonFromCbor(hex(new CborUInt(432500)))).toBe(432500);
    expect(metadatumJsonFromCbor(hex(new CborNegInt(-7)))).toBe(-7);
    const big = metadatumJsonFromCbor(hex(new CborUInt(18446744073709551615n)));
    expect(big).toBe(18446744073709551615n);
    expect(stringifyJson({ big })).toBe('{"big":18446744073709551615}');
  });

  it('keeps a key named __proto__ as a key of its own', () => {
    const json = metadatumJsonFromCbor(hex(new CborMap([entry(new CborText('__proto__'), new CborText('x'))])));
    expect(Object.keys(json as object)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(json)).toBe(Object.prototype);
  });

  it('reads back the "0x" values the builder writes as bytes', () => {
    const written = {
      schema: 'anchor/v1',
      v: 1,
      payloadHash: '0x' + 'c8'.repeat(32),
      point: { weightGrams: 432500, parts: ['0xdead', 'text', 7] },
    };
    const builder = new BuildooorTxBuilder();
    const metadatum = (builder as unknown as { _jsonToTxMetadatum(value: unknown, path: string): { toCborObj(): CborObj } })
      ._jsonToTxMetadatum(written, '1155');
    expect(metadatumJsonFromCbor(hex(metadatum.toCborObj()))).toEqual(written);
  });

  it('reads what the CBOR library reads, for 500 generated labels', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const node = randomMetadatum(seeded(seed), 0);
      expect(stringifyJson(metadatumJsonFromCbor(hex(node))), `seed ${seed}`).toBe(stringifyJson(byLibrary(node)));
    }
  });

  it('reads a label nested far deeper than a walk by recursion can go', () => {
    // preview transaction ede279c9…, label 1: 16,053 lists around the integer 0
    const onChain = metadatumJsonFromCbor('81'.repeat(16053) + '00');
    expect(stringifyJson(onChain)).toBe('['.repeat(16053) + '0' + ']'.repeat(16053));

    // the same shape 200,000 deep, with a byte string at the bottom
    let node = metadatumJsonFromCbor('81'.repeat(200000) + '42beef');
    let depth = 0;
    while (Array.isArray(node)) { expect(node).toHaveLength(1); node = node[0]; depth++; }
    expect([depth, node]).toEqual([200000, '0xbeef']);

    // maps in maps, and a deep list as a map key
    let map = metadatumJsonFromCbor('a100'.repeat(50000) + '01');
    let levels = 0;
    while (typeof map === 'object' && map !== null) { expect(Object.keys(map)).toEqual(['0']); map = (map as Record<string, typeof map>)['0']; levels++; }
    expect([levels, map]).toEqual([50000, 1]);
    expect(metadatumJsonFromCbor('a1' + '81'.repeat(20000) + '00' + '01')).toEqual({ ['['.repeat(20000) + '0' + ']'.repeat(20000)]: 1 });
  });

  it('reads a string, a list and a map that end with a break', () => {
    expect(metadatumJsonFromCbor('9f0102ff')).toEqual([1, 2]);
    expect(metadatumJsonFromCbor('9fff')).toEqual([]);
    expect(metadatumJsonFromCbor('bf616101ff')).toEqual({ a: 1 });
    expect(metadatumJsonFromCbor('bfff')).toEqual({});
    expect(metadatumJsonFromCbor('5f42dead41beff')).toBe('0xdeadbe');
    expect(metadatumJsonFromCbor('7f61616162ff')).toBe('ab');
    expect(metadatumJsonFromCbor('829f9f01ffff80')).toEqual([[[1]], []]);
  });

  it('throws for CBOR that is no metadatum', () => {
    expect(() => metadatumJsonFromCbor(hex(new CborSimple(true)))).toThrow('not a transaction metadatum');
    expect(() => metadatumJsonFromCbor(hex(new CborMap([entry(new CborText('k'), new CborSimple(null))])))).toThrow('not a transaction metadatum');
    const bad: Record<string, string> = {
      'nothing': '',
      'a list cut short': '8201',
      'bytes after the value': '0000',
      'a break outside a list': 'ff',
      'a break inside a list with a length': '8201ff',
      'a break between key and value': 'bf6161ff',
      'a tag': 'c24101',
      'a float': 'f90000',
      'a reserved length': '1c',
      'an integer without a length': '1f',
      'a text piece in a byte string': '5f6161ff',
      'a piece that has pieces itself': '5f5f4101ffff',
      'a string longer than the bytes': '5903e801',
    };
    for (const [what, cbor] of Object.entries(bad)) expect(() => metadatumJsonFromCbor(cbor), what).toThrow('not a transaction metadatum');
  });
});
