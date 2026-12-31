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

  it('throws for CBOR that is no metadatum', () => {
    expect(() => metadatumJsonFromCbor(hex(new CborSimple(true)))).toThrow('not a transaction metadatum');
    expect(() => metadatumJsonFromCbor(hex(new CborMap([entry(new CborText('k'), new CborSimple(null))])))).toThrow('not a transaction metadatum');
  });
});
