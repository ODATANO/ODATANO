/**
 * Redeemers of a new witness set are written as a map, the only form a node accepts from protocol
 * version 12. The released ledger and builder libraries write and hash a list; the files in patches/
 * change that. These tests fail on an unpatched install.
 */

import { getScriptDataHash, ExBudget } from '@harmoniclabs/buildooor';
import { Hash32, Signature, TxRedeemer, TxRedeemerTag, TxWitnessSet, VKeyWitness } from '@harmoniclabs/cardano-ledger-ts';
import { VKey } from '@harmoniclabs/cardano-ledger-ts/dist/tx/TxWitnessSet/VKey';
import { Cbor, CborArray, CborBytes, CborMap, CborUInt, type CborObj } from '@harmoniclabs/cbor';
import { blake2b_256 } from '@harmoniclabs/crypto';
import { DataI } from '@harmoniclabs/plutus-data';
import { toHex } from '@harmoniclabs/uint8array-utils';
import { libraryWithoutRedeemerMap, redeemerPatchWarning } from '../../srv/blockchain/transaction-building/redeemer-encoding';

const exUnits = (): CborArray => new CborArray([new CborUInt(1000), new CborUInt(2000)]);
// One mint redeemer with the datum 42, in both forms of the witness set field 5.
const AS_MAP = new CborMap([{ k: new CborArray([new CborUInt(1), new CborUInt(0)]), v: new CborArray([new CborUInt(42), exUnits()]) }]);
const AS_LIST = new CborArray([new CborArray([new CborUInt(1), new CborUInt(0), new CborUInt(42), exUnits()])]);
const LANGUAGE_VIEWS = new Uint8Array([0xa1, 0x02, 0x80]);

const mintRedeemer = (): TxRedeemer =>
  new TxRedeemer({ tag: TxRedeemerTag.Mint, index: 0, data: new DataI(42), execUnits: new ExBudget({ mem: 1000, cpu: 2000 }) });

function field(witnesses: TxWitnessSet, key: number): CborObj | undefined {
  const cbor = witnesses.toCborObj();
  if (!(cbor instanceof CborMap)) throw new Error('a witness set encodes as a map');
  return cbor.map.find(({ k }) => k instanceof CborUInt && Number(k.num) === key)?.v;
}

const hex = (cbor: CborObj | undefined): string => (cbor ? toHex(Cbor.encode(cbor)) : '');
const hashOf = (...parts: Uint8Array[]): string => toHex(Uint8Array.from(blake2b_256(Uint8Array.from(parts.flatMap((p) => Array.from(p))))));

describe('redeemers of a witness set', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('are written as a map when the witness set is built from scratch, and decode again', () => {
    const witnesses = new TxWitnessSet({ redeemers: [mintRedeemer()] });

    expect(hex(field(witnesses, 5))).toBe(hex(AS_MAP));
    const decoded = TxWitnessSet.fromCbor(witnesses.toCbor());
    expect(decoded.redeemers?.map((r) => r.toJson())).toEqual(witnesses.redeemers?.map((r) => r.toJson()));
  });

  it('are covered by the script data hash as the bytes the witness set writes', () => {
    const witnesses = new TxWitnessSet({ redeemers: [mintRedeemer()] });

    expect(getScriptDataHash(witnesses, LANGUAGE_VIEWS)?.toString()).toBe(hashOf(Cbor.encode(AS_MAP), LANGUAGE_VIEWS));
  });

  it('keep the list form of a decoded witness set when a signature is added', () => {
    const signature = new Uint8Array(64).fill(3);
    const bytes = toHex(Cbor.encode(new CborMap([
      { k: new CborUInt(0), v: new CborArray([new CborArray([new CborBytes(new Uint8Array(32).fill(1)), new CborBytes(signature)])]) },
      { k: new CborUInt(5), v: AS_LIST },
    ])));
    const witnesses = TxWitnessSet.fromCbor(bytes);
    expect(toHex(witnesses.toCborBytes())).toBe(bytes);

    witnesses.addVKeyWitness(new VKeyWitness({ vkey: new VKey(new Hash32(new Uint8Array(32).fill(2))), signature: new Signature(signature) }));

    expect(witnesses.vkeyWitnesses).toHaveLength(2);
    expect(hex(field(witnesses, 5))).toBe(hex(AS_LIST));
    expect(getScriptDataHash(witnesses, LANGUAGE_VIEWS)?.toString()).toBe(hashOf(Cbor.encode(AS_LIST), LANGUAGE_VIEWS));
  });
});

describe('libraryWithoutRedeemerMap', () => {
  const witnessSetWith = (redeemers: CborObj): CborMap => new CborMap([{ k: new CborUInt(5), v: redeemers }]);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('finds nothing to patch in this install', () => {
    expect(libraryWithoutRedeemerMap()).toBeNull();
    expect(redeemerPatchWarning()).toBeNull();
  });

  it('names the ledger library when a new witness set writes a list', () => {
    vi.spyOn(TxWitnessSet.prototype, 'toCborObj').mockReturnValue(witnessSetWith(AS_LIST));

    expect(libraryWithoutRedeemerMap()).toBe('@harmoniclabs/cardano-ledger-ts');
    expect(redeemerPatchWarning()).toContain('@harmoniclabs/cardano-ledger-ts handles redeemers as a list only');
    expect(redeemerPatchWarning()).toContain('npx patch-package --patch-dir node_modules/@odatano/core/patches');
  });

  it('names the builder when the redeemer map gets no script data hash', () => {
    // an empty map is the one map the builder leaves out of the hash
    vi.spyOn(TxWitnessSet.prototype, 'toCborObj').mockReturnValue(witnessSetWith(new CborMap([])));

    expect(libraryWithoutRedeemerMap()).toBe('@harmoniclabs/buildooor');
  });
});
