import { concatUint8Array, fromHex, toHex, toUtf8 } from '@harmoniclabs/uint8array-utils';
import type { JSONValue } from '../utils/types';
import { stringifyJson } from '../utils/deep-json';

/** Prefix of a byte string in metadata JSON; the build actions read such a string as bytes. */
const BYTES_PREFIX = '0x';

/** The CBOR major types a metadatum is made of. */
const UINT = 0, NEGATIVE = 1, BYTES = 2, TEXT = 3, LIST = 4, MAP = 5;
/** Length marker of a string, list or map that ends with a break. */
const INDEFINITE = 31;
const BREAK = 0xff;

/** A list or map still being read. `left` counts the items to come, null when a break ends it. */
type Open =
  | { kind: 'list'; items: JSONValue[]; left: number | null }
  | { kind: 'map'; entries: Array<[string, JSONValue]>; left: number | null; key?: JSONValue };

/** A number in the safe range, a bigint beyond it. */
const exact = (n: bigint): number | bigint =>
  n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;

/** A map key as text: a number in decimal, bytes with the prefix, a list or a map as its JSON text. */
function keyText(key: JSONValue): string {
  if (typeof key === 'string') return key;
  return typeof key === 'number' || typeof key === 'bigint' ? key.toString() : stringifyJson(key);
}

// fromEntries makes "__proto__" an own key
const closed = (c: Open): JSONValue => (c.kind === 'list' ? c.items : Object.fromEntries(c.entries));

// A transaction metadatum as JSON in the no-schema form of cardano-db-sync, which Koios answers
// with: a byte string is "0x" plus its hex, an integer beyond the safe range a bigint. A loop
// reads it, so any nesting depth is read. Throws when the hex is not the CBOR of one metadatum.
export function metadatumJsonFromCbor(cborHex: string): JSONValue {
  const bytes = fromHex(cborHex);
  let at = 0;
  const fail = (): never => { throw new TypeError('not a transaction metadatum'); };
  const take = (n: number): Uint8Array => {
    if (at + n > bytes.length) fail();
    at += n;
    return bytes.subarray(at - n, at);
  };
  // What a header carries: its low bits below 24, else the 1, 2, 4 or 8 bytes after it.
  const argument = (info: number): number | bigint => {
    if (info < 24) return info;
    if (info > 27) return fail();
    const raw = take(1 << (info - 24));
    if (info < 27) return raw.reduce((n, b) => n * 256 + b, 0);
    return exact(raw.reduce((n, b) => (n << 8n) | BigInt(b), 0n));
  };
  const length = (info: number): number => {
    const n = argument(info);
    return typeof n === 'number' ? n : fail();
  };
  // A string in one piece, or in pieces of its own type up to the break.
  const string = (major: number, info: number): Uint8Array => {
    if (info !== INDEFINITE) return take(length(info));
    const pieces: Uint8Array[] = [];
    for (let head = take(1)[0]; head !== BREAK; head = take(1)[0]) {
      if (head >> 5 !== major || (head & 31) === INDEFINITE) fail();
      pieces.push(take(length(head & 31)));
    }
    return concatUint8Array(...pieces);
  };

  const open: Open[] = [];
  let result: JSONValue | undefined;
  // Hands a value to the list or map it belongs to, and on with every one it completes.
  const put = (value: JSONValue): void => {
    let v = value;
    for (;;) {
      const top = open[open.length - 1];
      if (!top) { result = v; return; }
      if (top.kind === 'list') top.items.push(v);
      else if (top.key === undefined) { top.key = v; return; }
      else { top.entries.push([keyText(top.key), v]); top.key = undefined; }
      if (top.left === null || --top.left > 0) return;
      open.pop();
      v = closed(top);
    }
  };

  while (result === undefined) {
    const head = take(1)[0];
    if (head === BREAK) {
      const top = open.pop();
      // a break ends only what has no length, and a map only after a whole entry
      if (!top || top.left !== null || (top.kind === 'map' && top.key !== undefined)) return fail();
      put(closed(top));
      continue;
    }
    const major = head >> 5, info = head & 31;
    if (major === UINT) put(argument(info));
    else if (major === NEGATIVE) put(exact(-1n - BigInt(argument(info))));
    else if (major === BYTES) put(BYTES_PREFIX + toHex(string(major, info)));
    else if (major === TEXT) put(toUtf8(string(major, info)));
    else if (major === LIST || major === MAP) {
      const left = info === INDEFINITE ? null : length(info);
      if (left === 0) put(major === LIST ? [] : {});
      else open.push(major === LIST ? { kind: 'list', items: [], left } : { kind: 'map', entries: [], left });
    } else fail();
  }
  if (at !== bytes.length) fail();
  return result;
}
