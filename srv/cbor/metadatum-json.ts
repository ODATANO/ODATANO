import { Cbor, CborArray, CborBytes, CborMap, CborNegInt, CborText, CborUInt } from '@harmoniclabs/cbor';
import type { CborObj } from '@harmoniclabs/cbor';
import { fromHex, toHex } from '@harmoniclabs/uint8array-utils';
import type { JSONValue } from '../utils/types';
import { stringifyJson } from '../utils/deep-json';

/** Prefix of a byte string in metadata JSON; the build actions read such a string as bytes. */
const BYTES_PREFIX = '0x';

// A transaction metadatum as JSON in the no-schema form of cardano-db-sync, which Koios answers
// with: a byte string is "0x" plus its hex, an integer beyond the safe range a bigint.
export function metadatumToJson(node: CborObj): JSONValue {
  if (node instanceof CborUInt || node instanceof CborNegInt) {
    const n = node.num;
    return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
  }
  if (node instanceof CborBytes) return BYTES_PREFIX + toHex(node.bytes);
  if (node instanceof CborText) return node.text;
  if (node instanceof CborArray) return node.array.map(metadatumToJson);
  // fromEntries makes "__proto__" an own key
  if (node instanceof CborMap) return Object.fromEntries(node.map.map(({ k, v }) => [metadatumKey(k), metadatumToJson(v)]));
  throw new TypeError('not a transaction metadatum');
}

/** A map key as text: a number in decimal, bytes with the prefix, a list or a map as its JSON text. */
function metadatumKey(key: CborObj): string {
  const json = metadatumToJson(key);
  if (typeof json === 'string') return json;
  return typeof json === 'number' || typeof json === 'bigint' ? json.toString() : stringifyJson(json);
}

/** @throws when the hex is not the CBOR of one metadatum, or nests deeper than the stack allows. */
export function metadatumJsonFromCbor(cborHex: string): JSONValue {
  return metadatumToJson(Cbor.parse(fromHex(cborHex)));
}
