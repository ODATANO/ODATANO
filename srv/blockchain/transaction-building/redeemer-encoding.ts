import { ExBudget, getScriptDataHash } from '@harmoniclabs/buildooor';
import { TxRedeemer, TxRedeemerTag, TxWitnessSet } from '@harmoniclabs/cardano-ledger-ts';
import { CborMap, CborUInt } from '@harmoniclabs/cbor';
import { DataI } from '@harmoniclabs/plutus-data';

export type RedeemerLibrary = '@harmoniclabs/cardano-ledger-ts' | '@harmoniclabs/buildooor';

// Language views of no script language, enough for a script data hash to exist.
const NO_LANGUAGE_VIEWS = new Uint8Array([0xa0]);

/**
 * Builds a witness set with one redeemer, the way the transaction builder does.
 * Names the installed library that still handles redeemers as a list only; null when a map is written and hashed.
 */
export function libraryWithoutRedeemerMap(): RedeemerLibrary | null {
  const witnesses = new TxWitnessSet({
    redeemers: [new TxRedeemer({ tag: TxRedeemerTag.Mint, index: 0, data: new DataI(0), execUnits: new ExBudget({ mem: 0, cpu: 0 }) })],
  });
  const cbor = witnesses.toCborObj();
  const redeemers = cbor instanceof CborMap
    ? cbor.map.find(({ k }) => k instanceof CborUInt && Number(k.num) === 5)?.v
    : undefined;
  if (!(redeemers instanceof CborMap)) return '@harmoniclabs/cardano-ledger-ts';
  return getScriptDataHash(witnesses, NO_LANGUAGE_VIEWS) ? null : '@harmoniclabs/buildooor';
}

/** The warning for the log at start; null when the installed libraries write and hash a redeemer map. */
export function redeemerPatchWarning(): string | null {
  const library = libraryWithoutRedeemerMap();
  if (!library) return null;
  return `The installed ${library} handles redeemers as a list only. From protocol version 12 a node refuses that form, `
    + 'so Plutus mints and script spends fail. Apply the patches that ship with @odatano/core: '
    + 'npx patch-package --patch-dir node_modules/@odatano/core/patches';
}
