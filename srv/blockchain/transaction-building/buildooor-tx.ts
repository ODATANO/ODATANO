import type { CardanoTxBuilder } from "./cardano-tx";
import type { TxBuildRequest, TxBuildMintRequest, TxBuildPlutusSpendRequest, TxBuildPlutusRequest, PlutusTxOutput, TxBuildContext, TxBuildResult, UTxO as OdatanoUtxo, JSONValue, LedgerProtocolParameters, TxEvaluator, MintAction } from "../../utils/types";
import { TxBuilder, getScriptDataHash, costModelsToLanguageViewCbor, ExBudget, isCostModels, toCostModelV1, toCostModelV2, toCostModelV3, type CostModels, type ITxBuildArgs, type ITxBuildOptions, type ITxBuildWithdrawal, type ITxBuildCert } from "@harmoniclabs/buildooor";
import { toHex } from "@harmoniclabs/uint8array-utils";
import { blake2b_256 } from "@harmoniclabs/crypto";
import { assertAdaOnly, getLovelace, isCollateralCandidate, mapBuilderError, parseAssetUnit, jsonToPlutusData } from "../../utils/tx-build-helper";
import { ConfigError, InsufficientFundsError, TransactionValidationError, ScriptValidationError } from "../../utils/errors";
import { resolveIndexPlaceholders, sortInputsLikeBuildooor, sortWithdrawalsLikeLedger, type InputRef } from "../../utils/plutus-placeholders";
import { LedgerProtocolParameter } from "#cds-models/CardanoODataService";
import cds from "@sap/cds";
import {
  type ProtocolParameters,
  defaultProtocolParameters,
  Address,
  StakeAddress,
  Credential,
  CredentialType,
  CertStakeRegistration,
  CertStakeDeRegistration,
  CertRegistrationDeposit,
  CertUnRegistrationDeposit,
  UTxO as LedgerUTxO,
  Value,
  TxOut,
  TxOutRef,
  Script,
  Hash28,
  Hash32,
  Tx as LedgerTx,
  TxBody,
  TxWitnessSet,
  TxRedeemer,
  TxRedeemerTag,
  txRedeemerTagToString
} from "@harmoniclabs/cardano-ledger-ts";

// Metadata classes come from the dist paths on purpose. Buildooor's `instanceof` checks
// match these exact classes, not the package-root re-exports.
import { TxMetadata } from "@harmoniclabs/cardano-ledger-ts/dist/tx/metadata/TxMetadata";
import {
  type TxMetadatum,
  TxMetadatumInt,
  TxMetadatumText,
  TxMetadatumList,
  TxMetadatumMap,
  TxMetadatumBytes
} from "@harmoniclabs/cardano-ledger-ts/dist/tx/metadata/TxMetadatum";
import { DataI, dataFromCbor, dataToCbor, type Data } from "@harmoniclabs/plutus-data";
import { CardanoClient } from "../cardano-client";
import { EXECUTION_UNIT_BUFFER, ABS_CPU_BUFFER, ABS_MEM_BUFFER, MIN_CHANGE_LOVELACE, COLLATERAL_LOVELACE, FEE_BUFFER_LOVELACE, GENESIS_INFOS_BY_NETWORK, DEFAULT_VALIDITY_START_OFFSET_MS, DEFAULT_VALIDITY_END_OFFSET_MS, MAX_VALIDITY_MS } from '../../utils/const'
import { sizePlaceholderScript } from '../../utils/reference-script';

/** Policy of a mint action: the script itself, or the UTxO that carries it as reference script. */
type MintScriptSource = { inline: Script } | { ref: LedgerUTxO };

const logger = cds.log('BuildooorTxBuilder');

/** A redeemer whose script failed Buildooor's local CEK evaluation during build(). */
interface LocalEvalFailure {
  tag: TxRedeemerTag;
  index: number;
  logs: string[];
  /** The machine's own error message, null when it gave none. */
  error: string | null;
}

/** Execution units as bigints, like ExBudget. */
type ExUnitsBig = { mem: bigint; cpu: bigint };

/** Cost-model arrays exactly as served by the chain, keyed like Buildooor's CostModels. */
type RawCostModelArrays = Partial<Record<'PlutusScriptV1' | 'PlutusScriptV2' | 'PlutusScriptV3', number[]>>;

/**
 * Records local script failures instead of aborting, so `_buildScriptTx` can let Ogmios decide.
 */
function makeScriptBuildOpts(failures: LocalEvalFailure[]): ITxBuildOptions {
  // The machine's message comes with the result, which Buildooor reports before onScriptInvalid.
  const machineErrors = new Map<string, string>();
  return {
    onScriptResult: (rdmr: TxRedeemer, result: unknown): void => {
      const msg = (result as { msg?: unknown } | null)?.msg;
      if (typeof msg === 'string' && msg) machineErrors.set(redeemerKey(rdmr.tag, rdmr.index), msg);
    },
    onScriptInvalid: (rdmr: TxRedeemer, logs: string[]): void => {
      const error = machineErrors.get(redeemerKey(rdmr.tag, rdmr.index)) ?? null;
      failures.push({ tag: rdmr.tag, index: rdmr.index, logs: logs.slice(), error });
      logger.warn(
        `Plutus script failed local evaluation (redeemer ${txRedeemerTagToString(rdmr.tag)}:${rdmr.index}); ` +
        `deferring to Ogmios evaluation if available. Machine error: ${error ?? 'none reported'}. Logs: [${logs.join(', ')}]`
      );
    }
  };
}

const redeemerKey = (tag: TxRedeemerTag, index: number): string => `${tag}:${index}`;

/** Ogmios RedeemerPointer purpose → ledger TxRedeemerTag (Ogmios v6 wire names). */
const PURPOSE_TO_TAG: Record<string, TxRedeemerTag | undefined> = {
  spend: TxRedeemerTag.Spend,
  mint: TxRedeemerTag.Mint,
  publish: TxRedeemerTag.Cert,
  certificate: TxRedeemerTag.Cert,
  withdraw: TxRedeemerTag.Withdraw,
  withdrawal: TxRedeemerTag.Withdraw
};

/** CBOR-encoded length in bytes of an unsigned integer head + payload. */
function cborUIntLength(n: bigint): bigint {
  if (n < 24n) return 1n;
  if (n < 256n) return 2n;
  if (n < 65536n) return 3n;
  if (n < 4294967296n) return 5n;
  return 9n;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** Non-negative safe integer, or undefined so callers keep library defaults instead of 0. */
function toUInt(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Strictly positive finite number, else undefined. */
function toPositiveNumber(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Stable identity of a protocol-parameter set: network#epoch (params change per epoch), else full JSON. */
function protocolParamsFingerprint(p: LedgerProtocolParameter): string {
  if (p.network && p.epoch !== undefined && p.epoch !== null) return `${p.network}#${p.epoch}`;
  return JSON.stringify(p);
}

// The last protocol version whose ledger takes a stake certificate without a deposit.
const LAST_MAJOR_WITH_LEGACY_STAKE_CERTS = 11;

/** Ledger limit for one text or bytes metadatum, counted in bytes. */
const METADATA_BYTE_LIMIT = 64;

/** Split a string into pieces of at most maxBytes UTF-8 bytes without splitting a code point. */
function chunkUtf8(str: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);
  return chunks;
}

// Script.fromCbor keeps the compiler bytes, but an output's script_ref needs the ledger form.
// Rebuilding the script gives that form. The hash stays the same.
function ledgerScript(script: Script): Script {
  return new Script(script.type, script.bytes);
}

const hasRefScript = (u: OdatanoUtxo): boolean => Boolean(u.scriptRef || u.scriptRefCbor);

/** CardanoTxBuilder implementation on top of Buildooor. */
export class BuildooorTxBuilder implements CardanoTxBuilder {
  public readonly name = 'BuildooorTxBuilder';
  private txBuilder!: TxBuilder;
  private cardanoClient!: CardanoClient;
  private genesisInfos!: NonNullable<ConstructorParameters<typeof TxBuilder>[1]>;
  private paramsFingerprint: string | undefined;
  // undefined: the parameters name no protocol version
  private protocolMajor: number | undefined;
  /** Chain cost-model arrays kept verbatim for language-view hashing. */
  private rawCostModelArrays: RawCostModelArrays = {};

  /** Initialize the builder. Protocol parameters are fetched when omitted. */
  public async init(client: CardanoClient, protocolParams?: LedgerProtocolParameters): Promise<void> {
    this.cardanoClient = client;
    const params = protocolParams ?? await client.getProtocolParameters();
    const genesisInfos = GENESIS_INFOS_BY_NETWORK[client.network];
    if (!genesisInfos) {
      throw new ConfigError(`BuildooorTxBuilder: no genesis presets for network "${client.network}"`);
    }
    this.genesisInfos = genesisInfos;
    this._applyProtocolParameters(params, protocolParamsFingerprint(params));
    logger.debug(`Initialized with protocol parameters and ${client.network} genesis infos`);
  }

  /** TxBuilder has no setter, so it is rebuilt when the protocol parameters change. */
  private _ensureCurrentProtocolParameters(ctx: TxBuildContext): void {
    const params = ctx.protocolParameters;
    if (!params) return;
    const fingerprint = protocolParamsFingerprint(params);
    if (fingerprint === this.paramsFingerprint) return;
    this._applyProtocolParameters(params, fingerprint);
    logger.info(`Refreshed protocol parameters (${fingerprint})`);
  }

  private _applyProtocolParameters(params: LedgerProtocolParameter, fingerprint: string): void {
    this.txBuilder = new TxBuilder(this._mapLedgerParametersToBuildooorParams(params), this.genesisInfos);
    this.paramsFingerprint = fingerprint;
    this.protocolMajor = toUInt(params.protocolMajorVer) || undefined;
  }

  // The deposit forms are valid from Conway on, so an unknown protocol version takes them too.
  private _legacyStakeCertificates(): boolean {
    return this.protocolMajor !== undefined && this.protocolMajor <= LAST_MAJOR_WITH_LEGACY_STAKE_CERTS;
  }

  /** Build an unsigned transfer transaction (ADA-only or with native assets). */
  public buildUnsignedTransfer(req: TxBuildRequest, ctx: TxBuildContext): Promise<TxBuildResult> {
    return this._withRefScriptFallback(ctx.utxos, (include) => this._buildSimpleTransfer(req, ctx, 'transfer', include));
  }

  /** Build an unsigned transfer transaction with attached metadata. */
  public buildUnsignedTransactionWithMetadata(req: TxBuildRequest, ctx: TxBuildContext): Promise<TxBuildResult> {
    return this._withRefScriptFallback(ctx.utxos, (include) => this._buildSimpleTransfer(req, ctx, 'metadata transfer', include));
  }

  /** Shared non-script transfer build. */
  private async _buildSimpleTransfer(req: TxBuildRequest, ctx: TxBuildContext, label: string, includeRefScriptUtxos: boolean): Promise<TxBuildResult> {
    try {
      this._ensureCurrentProtocolParameters(ctx);
      if (!ctx.utxos || ctx.utxos.length === 0) {
        throw new InsufficientFundsError('lovelace', BigInt(req.lovelaceAmount || 0), 0n);
      }

      const recipientAddress = Address.fromString(req.recipientAddress);
      const changeAddress = Address.fromString(req.changeAddress ?? req.senderAddress);
      const amount = BigInt(String(req.lovelaceAmount));

      if (req.outputDatum !== undefined && req.outputDatumCbor !== undefined) {
        throw new TransactionValidationError('outputDatum and outputDatumCbor exclude each other; pass one');
      }
      // a datum given as CBOR keeps its bytes
      const datum = req.outputDatumCbor !== undefined ? dataFromCbor(req.outputDatumCbor) : undefined;
      const refScript = this._parseReferenceScript(req.referenceScript);
      const recipientOut = (lovelace: bigint): TxOut => {
        const value = this._buildLedgerValue(lovelace, req.assets);
        return datum
          ? new TxOut({ address: recipientAddress, value, datum, ...(refScript && { refScript }) })
          : this._buildTxOut(recipientAddress, value, req.outputDatum, refScript);
      };

      let recipient = recipientOut(amount);
      const minLovelace = this._minOutputLovelace(recipient);
      if (amount < minLovelace) {
        if (!req.ensureMinAda) {
          throw new TransactionValidationError(
            `recipient output needs at least ${minLovelace.toString()} lovelace (has ${amount.toString()}); raise lovelaceAmount or set ensureMinAda`
          );
        }
        recipient = recipientOut(this._minOutputLovelace(recipient, true));
      }
      const outputValue = recipient.value;
      const outputs = [recipient];

      // Partition: forced UTxOs become fixed inputs; rest is the coin-selection pool
      const { forced, rest } = this._partitionForcedInputs(ctx.utxos, req.forceInputs, this._referencedKeys(ctx, req.referenceInputs), req.protectInputs, includeRefScriptUtxos);
      const forcedInputs = forced.map(u => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(u) }));
      const candidateInputs = rest.map(u => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(u) }));

      // Coin selection on candidates only; forced inputs are prepended unconditionally
      const selected = this.txBuilder.keepRelevant(outputValue, candidateInputs);
      const inputs = [...forcedInputs, ...selected];
      logger.debug(`Coin selection: ${selected.length}/${candidateInputs.length} UTxOs selected (${forcedInputs.length} forced) for ${label}`);

      const metadata = req.metadataJson !== undefined && req.metadataJson !== null
        ? this._mapOdatanoMetadataToLedgerMetadata(req.metadataJson)
        : undefined;
      const validity = this._resolveValiditySlots(req, 'passthrough');
      const tx = await this.txBuilder.build({ inputs, outputs, changeAddress, ...(metadata && { metadata }), ...validity });

      logger.debug(`Built unsigned transaction successfully.`);
      return this._buildResult(req, ctx, this._extractTxDetails(tx), { forcedInputsUsed: forcedInputs.length });
    } catch (err: unknown) {
      // one requested output; Buildooor appends the change after it
      mapBuilderError(err, undefined, undefined, 1);
    }
  }

  public buildUnsignedMintTransaction(req: TxBuildMintRequest, ctx: TxBuildContext): Promise<TxBuildResult> {
    return this._withRefScriptFallback(ctx.utxos, (include) => this._buildMintTransaction(req, ctx, include));
  }

  private async _buildMintTransaction(req: TxBuildMintRequest, ctx: TxBuildContext, includeRefScriptUtxos: boolean): Promise<TxBuildResult> {
    // Set once the collateral partition is known: it explains insufficient-funds rejections
    // that the builder's own message cannot attribute.
    let coinSelectionContext: string | undefined;
    let requestedOutputs: number | undefined;
    try {
      this._ensureCurrentProtocolParameters(ctx);
      const recipientAddress = Address.fromString(req.recipientAddress);
      const changeAddress = Address.fromString(req.changeAddress ?? req.senderAddress);

      const script = this._parsePlutusV3Script(req.mintingPolicyScript, 'mintingPolicyScript');

      // Total mint value for the output (positive quantities only); each action mints under its own policy script.
      let mintValue = Value.lovelaces(0n);
      for (const [index, mintAction] of req.mintActions.entries()) {
        const quantity = BigInt(mintAction.quantity);
        if (quantity > 0n) {
          const actionScript = this._mintActionScript(mintAction, script, index);
          const { assetName } = parseAssetUnit(mintAction.assetUnit);
          mintValue = Value.add(mintValue, Value.singleAsset(actionScript.hash, Buffer.from(assetName, 'hex'), quantity));
        }
      }

      // Partition forced vs candidate UTxOs. Forced inputs are already committed;
      // coin selection operates on the remainder only.
      const { forced, rest } = this._partitionForcedInputs(ctx.utxos, req.forceInputs, this._referencedKeys(ctx, req.referenceInputs), req.protectInputs, includeRefScriptUtxos);
      const forcedInputs = forced.map(u => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(u) }));

      // Funding must cover the lovelace plus, for extra outputs, their lovelace and any asset
      // demand the mint itself does not cover.
      let requiredFundingValue = Value.lovelaces(BigInt(req.lovelaceAmount));
      if (req.extraOutputs && req.extraOutputs.length > 0) {
        const { lovelace, assets } = this._extraOutputsFundingAfterMint(req.mintActions, req.extraOutputs);
        requiredFundingValue = Value.add(
          requiredFundingValue,
          this._buildLedgerValue(lovelace, assets)
        );
      }

      // Collateral + funding separation from the candidates; a forced input is collateral only as a fallback
      const { collateralUtxos, fundingUtxos, collateralReturn } = this._setupCollateral(rest, requiredFundingValue.lovelaces, forced, req.senderAddress);
      coinSelectionContext = this._collateralPartitionContext(collateralUtxos, fundingUtxos, forced);
      const fundingLedgerUtxos: LedgerUTxO[] = fundingUtxos.map(utxo => this._mapMultiAssetUtxoToLedgerUtxo(utxo));
      const allFundingInputs = fundingLedgerUtxos.map(utxo => ({ utxo }));
      const selectedFunding = this.txBuilder.keepRelevant(requiredFundingValue, allFundingInputs);
      const inputs = [...forcedInputs, ...selectedFunding];
      logger.debug(`Coin selection: ${selectedFunding.length}/${allFundingInputs.length} UTxOs selected (${forcedInputs.length} forced) for mint`);

      // Resolve __INPUT_IDX__ placeholders in mintRedeemer + inlineDatum once the final input order is known.
      const sortedInputs = sortInputsLikeBuildooor([
        ...forced.map(u => ({ txHash: u.txHash, outputIndex: u.outputIndex })),
        ...this._extractFundingRefs(selectedFunding)
      ]);
      const resolveCtx = { sortedInputs };
      const resolvedMintRedeemer = req.mintRedeemer
        ? resolveIndexPlaceholders(req.mintRedeemer, resolveCtx)
        : undefined;
      const resolvedInlineDatum = req.inlineDatum
        ? resolveIndexPlaceholders(req.inlineDatum, resolveCtx)
        : undefined;
      const resolvedExtraOutputs = this._resolveExtraOutputPlaceholders(req.extraOutputs, resolveCtx);

      // Primary output: minted assets + min ADA. With extra outputs declared, those carry
      // the minted assets and the primary output stays ADA(+datum)-only.
      let outputValue = Value.lovelaces(BigInt(req.lovelaceAmount));
      if (!resolvedExtraOutputs || resolvedExtraOutputs.length === 0) {
        outputValue = Value.add(outputValue, mintValue);
      }
      const refScript = this._parseReferenceScript(req.referenceScript);
      const outputs = [this._buildTxOut(recipientAddress, outputValue, resolvedInlineDatum, refScript)];

      // Append extra outputs, each independently min-ADA checked.
      this._appendExtraOutputs(outputs, resolvedExtraOutputs);
      requestedOutputs = outputs.length;

      // Mint entries; Buildooor ignores caller-supplied execution units, the real ones are
      // stamped post-build by _buildScriptTx.
      const mints = this._buildMintEntries(req.mintActions, (a, i) => ({ inline: this._mintActionScript(a, script, i) }), resolvedMintRedeemer, resolveCtx);

      // CIP-31: map resolved reference input UTxOs to Buildooor LedgerUTxO format
      const readonlyRefInputs = this._mapReferenceInputs(ctx.referenceInputUtxos);

      // Both passes must share the validity bounds so redeemer ExUnits and fee stay consistent.
      const { invalidBefore, invalidAfter } = this._resolveValiditySlots(req, 'script');

      // Auxiliary metadata (CIP-20, label 674, ...) must be identical across eval + final passes:
      // it affects tx size (fee) and the script data hash.
      const mintMetadata = req.metadataJson
        ? this._mapOdatanoMetadataToLedgerMetadata(req.metadataJson)
        : undefined;

      // One set of build args shared by both internal passes and the Ogmios evaluation.
      const buildParams: ITxBuildArgs = {
        inputs, outputs, changeAddress, mints,
        collaterals: collateralUtxos, requiredSigners: req.requiredSigners,
        invalidBefore, invalidAfter,
        ...(collateralReturn && { collateralReturn }),
        ...(mintMetadata && { metadata: mintMetadata }),
        ...(readonlyRefInputs.length > 0 && { readonlyRefInputs })
      };
      const tx = await this._buildScriptTx(buildParams, ctx.evaluateTransaction);

      logger.debug(`Built unsigned minting transaction successfully with fee: ${tx.body.fee.toString()}`);
      return this._buildResult(req, ctx, this._extractTxDetails(tx), { scriptHash: script.hash.toString(), forcedInputsUsed: forcedInputs.length, referenceInputsUsed: readonlyRefInputs.length });
    } catch (err: unknown) {
      mapBuilderError(err, undefined, coinSelectionContext, requestedOutputs);
    }
  }

  public buildUnsignedPlutusSpendTransaction(req: TxBuildPlutusSpendRequest, ctx: TxBuildContext): Promise<TxBuildResult> {
    return this._withRefScriptFallback(ctx.utxos, (include) => this._buildPlutusSpendTransaction(req, ctx, include));
  }

  private async _buildPlutusSpendTransaction(req: TxBuildPlutusSpendRequest, ctx: TxBuildContext, includeRefScriptUtxos: boolean): Promise<TxBuildResult> {
    // Same collateral-partition context as in _buildMintTransaction.
    let coinSelectionContext: string | undefined;
    let requestedOutputs: number | undefined;
    try {
      this._ensureCurrentProtocolParameters(ctx);
      const { plutusScriptExecution } = req;

      const script = this._parsePlutusV3Script(plutusScriptExecution.validatorScript, 'plutusScriptExecution.validatorScript');

      if (!plutusScriptExecution.datum) {
        // Without an explicit datum the script UTxO must carry an inline datum.
        logger.debug('No datumJson provided, expecting inline datum on script UTxO');
      }

      const scriptUtxoRef = plutusScriptExecution.scriptUtxo;
      const scriptOdatanoUtxo = ctx.utxos.find(
        u => u.txHash === scriptUtxoRef.txHash && u.outputIndex === scriptUtxoRef.outputIndex
      );
      if (!scriptOdatanoUtxo) {
        throw new TransactionValidationError(`Script UTxO ${scriptUtxoRef.txHash}#${scriptUtxoRef.outputIndex} not found in provided UTxOs`);
      }

      const scriptLedgerUtxo = this._mapMultiAssetUtxoToLedgerUtxo(scriptOdatanoUtxo);

      // Map sender UTxOs (excluding the script UTxO) as regular inputs
      const senderUtxos = ctx.utxos.filter(
        u => !(u.txHash === scriptUtxoRef.txHash && u.outputIndex === scriptUtxoRef.outputIndex)
      );

      const recipientAddress = Address.fromString(req.recipientAddress);
      const changeAddress = Address.fromString(req.changeAddress ?? req.senderAddress);

      // A forced input that matches the script UTxO is silently ignored.
      const forceInputsFiltered = (req.forceInputs ?? []).filter(
        r => !(r.txHash === scriptUtxoRef.txHash && r.outputIndex === scriptUtxoRef.outputIndex)
      );
      const { forced, rest } = this._partitionForcedInputs(senderUtxos, forceInputsFiltered, this._referencedKeys(ctx, req.referenceInputs), req.protectInputs, includeRefScriptUtxos);
      const forcedInputs = forced.map(u => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(u) }));

      // Funding covers fee + min change (the script UTxO covers the output) plus extra outputs;
      // assets the script UTxO already provides net out, so over-requesting is harmless.
      let requiredFundingValue = Value.lovelaces(BigInt(req.lovelaceAmount || MIN_CHANGE_LOVELACE));
      if (req.extraOutputs && req.extraOutputs.length > 0) {
        for (const extra of req.extraOutputs) {
          requiredFundingValue = Value.add(
            requiredFundingValue,
            this._buildLedgerValue(BigInt(extra.lovelaceAmount), extra.assets)
          );
        }
      }

      // Collateral + funding separation from the candidates; a forced input is collateral only as a fallback.
      // The script UTxO pays its part of the outputs, so the collateral check counts only the rest.
      const fundingGap = requiredFundingValue.lovelaces - getLovelace(scriptOdatanoUtxo);
      const { collateralUtxos, fundingUtxos, collateralReturn } = this._setupCollateral(rest, fundingGap > 0n ? fundingGap : 0n, forced, req.senderAddress);
      coinSelectionContext = this._collateralPartitionContext(collateralUtxos, fundingUtxos, forced);
      const fundingLedgerUtxos: LedgerUTxO[] = fundingUtxos.map(utxo => this._mapMultiAssetUtxoToLedgerUtxo(utxo));
      const allFundingInputs = fundingLedgerUtxos.map(utxo => ({ utxo }));
      const selectedFundingInputs = this.txBuilder.keepRelevant(requiredFundingValue, allFundingInputs);
      logger.debug(`Coin selection: ${selectedFundingInputs.length}/${allFundingInputs.length} UTxOs selected (${forcedInputs.length} forced) for Plutus spend`);

      // Resolve __INPUT_IDX__ placeholders against Buildooor's input order before PlutusData encoding.
      const sortedInputs = this._computeSortedInputs([scriptUtxoRef], forced, this._extractFundingRefs(selectedFundingInputs));
      const resolveCtx = { sortedInputs };
      const resolvedRedeemer = resolveIndexPlaceholders(plutusScriptExecution.redeemer, resolveCtx);
      const redeemerData = jsonToPlutusData(resolvedRedeemer);
      const datum = plutusScriptExecution.datum
        ? jsonToPlutusData(resolveIndexPlaceholders(plutusScriptExecution.datum, resolveCtx))
        : "inline" as const;
      if (datum !== "inline") {
        this._checkWitnessDatum(scriptOdatanoUtxo, dataToCbor(datum), 'datumJson',
          '; BuildPlutusTransaction takes the datum as datumCbor with the bytes the UTxO was locked with');
      }
      const resolvedPrimaryInlineDatum = req.inlineDatum
        ? resolveIndexPlaceholders(req.inlineDatum, resolveCtx)
        : undefined;
      const resolvedExtraOutputs = this._resolveExtraOutputPlaceholders(req.extraOutputs, resolveCtx);
      const resolvedMintRedeemer = req.mintRedeemer
        ? resolveIndexPlaceholders(req.mintRedeemer, resolveCtx)
        : undefined;

      // Combined spend+mint: with mintActions present, mints are built alongside the spend input.
      const hasMint = !!(req.mintActions && req.mintActions.length > 0 && req.mintingPolicyScript);
      let mintScript: Script | undefined;
      let mintScriptHash: string | undefined;
      if (hasMint) {
        mintScript = this._parsePlutusV3Script(req.mintingPolicyScript!, 'mintingPolicyScript');
        mintScriptHash = mintScript.hash.toString();
      }

      // The continuing output carries the multi-assets of the script UTxO.
      const scriptNonAdaAssets = scriptOdatanoUtxo.amount.filter(
        a => a.unit.toLowerCase() !== 'lovelace' && BigInt(a.quantity) > 0n
      );
      let outputValue = Value.lovelaces(BigInt(req.lovelaceAmount || MIN_CHANGE_LOVELACE));
      if (scriptNonAdaAssets.length > 0) {
        outputValue = this._buildLedgerValue(BigInt(req.lovelaceAmount || MIN_CHANGE_LOVELACE), scriptOdatanoUtxo.amount);
      }
      // If mints are present and no extraOutputs handle the minted assets, attach positive mints to the primary output.
      if (hasMint && (!resolvedExtraOutputs || resolvedExtraOutputs.length === 0)) {
        for (const [index, action] of req.mintActions!.entries()) {
          const qty = BigInt(action.quantity);
          if (qty > 0n) {
            const actionScript = this._mintActionScript(action, mintScript!, index);
            const { assetName } = parseAssetUnit(action.assetUnit);
            outputValue = Value.add(outputValue, Value.singleAsset(actionScript.hash, Buffer.from(assetName, 'hex'), qty));
          }
        }
      }
      const primaryRefScript = this._parseReferenceScript(req.referenceScript);
      const outputs = [this._buildTxOut(recipientAddress, outputValue, resolvedPrimaryInlineDatum, primaryRefScript)];

      // Append extra outputs, each independently min-ADA checked.
      this._appendExtraOutputs(outputs, resolvedExtraOutputs);
      requestedOutputs = outputs.length;

      // Mint entries for the combined spend+mint; Buildooor ignores caller-supplied execution
      // units, the real ones are stamped post-build by _buildScriptTx.
      const mints = hasMint
        ? this._buildMintEntries(req.mintActions!, (a, i) => ({ inline: this._mintActionScript(a, mintScript!, i) }), resolvedMintRedeemer, resolveCtx)
        : undefined;

      const scriptInput = {
        utxo: scriptLedgerUtxo,
        inputScript: { script, datum, redeemer: redeemerData }
      };
      const inputs = [scriptInput, ...forcedInputs, ...selectedFundingInputs];

      // CIP-31: map resolved reference input UTxOs to Buildooor LedgerUTxO format
      const readonlyRefInputs = this._mapReferenceInputs(ctx.referenceInputUtxos);

      // Both passes must share the validity bounds so redeemer ExUnits and fee stay consistent.
      const { invalidBefore, invalidAfter } = this._resolveValiditySlots(req, 'script');

      // One set of build args shared by both internal passes and the Ogmios evaluation.
      const buildParams: ITxBuildArgs = {
        inputs, outputs, changeAddress,
        mints,
        collaterals: collateralUtxos, requiredSigners: req.requiredSigners,
        invalidBefore, invalidAfter,
        ...(collateralReturn && { collateralReturn }),
        ...(readonlyRefInputs.length > 0 && { readonlyRefInputs })
      };
      const tx = await this._buildScriptTx(buildParams, ctx.evaluateTransaction);

      logger.debug(`Built unsigned Plutus spending transaction successfully with fee: ${tx.body.fee.toString()}`);
      return this._buildResult(req, ctx, this._extractTxDetails(tx), {
        scriptHash: script.hash.toString(),
        mintScriptHash,
        forcedInputsUsed: forcedInputs.length,
        referenceInputsUsed: readonlyRefInputs.length
      });
    } catch (err: unknown) {
      mapBuilderError(err, undefined, coinSelectionContext, requestedOutputs);
    }
  }

  // Several script inputs, each with its own redeemer and an inline or referenced validator.
  // Outputs keep the given order, change comes after them.
  public buildUnsignedPlutusTransaction(req: TxBuildPlutusRequest, ctx: TxBuildContext): Promise<TxBuildResult> {
    return this._withRefScriptFallback(ctx.utxos, (include) => this._buildPlutusTransaction(req, ctx, include));
  }

  private async _buildPlutusTransaction(req: TxBuildPlutusRequest, ctx: TxBuildContext, includeRefScriptUtxos: boolean): Promise<TxBuildResult> {
    let coinSelectionContext: string | undefined;
    let requestedOutputs: number | undefined;
    try {
      this._ensureCurrentProtocolParameters(ctx);
      const keyOf = (r: { txHash: string; outputIndex: number }) => `${r.txHash.toLowerCase()}#${r.outputIndex}`;
      const utxoByKey = new Map(ctx.utxos.map(u => [keyOf(u), u]));
      const refUtxoByKey = new Map((ctx.referenceInputUtxos ?? []).map(u => [keyOf(u), u]));
      const scriptKeys = new Set(req.scriptInputs.map(keyOf));

      // Scripts the reference inputs already carry: the ledger rejects the same script again as a
      // witness (ExtraneousScriptWitnesses), so an inline validator with such a hash uses the reference.
      const referencedByHash = new Map<string, LedgerUTxO>();
      for (const u of ctx.referenceInputUtxos ?? []) {
        const ledgerUtxo = this._mapMultiAssetUtxoToLedgerUtxo(u);
        const hash = ledgerUtxo.resolved.refScript?.hash.toString();
        if (hash && !referencedByHash.has(hash)) referencedByHash.set(hash, ledgerUtxo);
      }

      // Script inputs: each UTxO with its script (inline, or the ledger UTxO carrying it)
      const scriptEntries = req.scriptInputs.map((si, i) => {
        const utxo = utxoByKey.get(keyOf(si));
        if (!utxo) throw new TransactionValidationError(`scriptInputs[${i}] ${keyOf(si)} not found on-chain or already spent`);
        if (si.validatorScript) {
          const script = this._parsePlutusV3Script(si.validatorScript, `scriptInputs[${i}].validatorScript`);
          const scriptHash = script.hash.toString();
          const referenced = referencedByHash.get(scriptHash);
          return referenced ? { si, utxo, refLedgerUtxo: referenced, scriptHash } : { si, utxo, script };
        }
        const refKey = keyOf(si.referenceScript!);
        const refUtxo = refUtxoByKey.get(refKey);
        if (!refUtxo) throw new TransactionValidationError(`scriptInputs[${i}].referenceScript ${refKey} not found on-chain or already spent`);
        const refLedgerUtxo = this._mapMultiAssetUtxoToLedgerUtxo(refUtxo);
        if (!refLedgerUtxo.resolved.refScript) {
          throw new TransactionValidationError(
            `scriptInputs[${i}].referenceScript ${refKey} carries no reference script, or its bytes are not available ` +
            `from the configured backends`
          );
        }
        return { si, utxo, refLedgerUtxo, scriptHash: refLedgerUtxo.resolved.refScript.hash.toString() };
      });

      // Withdrawals: the staking script inline, by reference, or the one a reference input carries
      const withdrawalEntries = (req.withdrawals ?? []).map((w, i) => ({
        w, rewardAccount: StakeAddress.fromString(w.rewardAddress),
        ...this._resolveScriptWitness({ script: w.stakingScript, referenceScript: w.referenceScript }, `withdrawals[${i}]`, referencedByHash, refUtxoByKey),
      }));

      // Certificates: the credential from the stake address; a script runs under the Certifying purpose
      const stakeDeposit = BigInt(String(this.txBuilder.protocolParamters.stakeAddressDeposit ?? defaultProtocolParameters.stakeAddressDeposit));
      const legacyCerts = this._legacyStakeCertificates();
      const certEntries = (req.certificates ?? []).map((c, i) => {
        const at = `certificates[${i}]`;
        const stake = StakeAddress.fromString(c.stakeAddress);
        const credentialHash = stake.credentials.toString().toLowerCase();
        const witness = this._resolveScriptWitness({ script: c.stakingScript, referenceScript: c.referenceScript }, at, referencedByHash, refUtxoByKey);
        const scripted = Boolean(witness.script || witness.refLedgerUtxo);
        const witnessHash = (witness.script?.hash ?? witness.refLedgerUtxo?.resolved.refScript?.hash)?.toString().toLowerCase();
        if (stake.type === 'script') {
          if (scripted && witnessHash !== credentialHash) {
            throw new TransactionValidationError(`${at} staking script hash ${witnessHash} is not the credential of ${c.stakeAddress} (${credentialHash})`);
          }
          if (!scripted && c.type === 'deregisterStake') {
            throw new TransactionValidationError(`${at} deregisters the script credential ${c.stakeAddress}; its staking script and redeemer are needed`);
          }
          if (!scripted && !legacyCerts) {
            throw new TransactionValidationError(
              `${at} registers the script credential ${c.stakeAddress}; from protocol version ${LAST_MAJOR_WITH_LEGACY_STAKE_CERTS + 1} its staking script and redeemer are needed`
            );
          }
        } else if (scripted) {
          throw new TransactionValidationError(`${at} ${c.stakeAddress} is a key credential; it takes no staking script`);
        }
        const stakeCredential = stake.type === 'script' ? Credential.script(stake.credentials) : Credential.keyHash(stake.credentials);
        const deposit = c.deposit ? BigInt(c.deposit) : stakeDeposit;
        // The legacy registration needs no witness. The deposit forms need the key's signature or the script.
        const withDeposit = !legacyCerts || (c.type === 'registerStake' ? scripted : Boolean(c.deposit));
        const cert = c.type === 'registerStake'
          ? (withDeposit ? new CertRegistrationDeposit({ stakeCredential, deposit }) : new CertStakeRegistration({ stakeCredential }))
          : (withDeposit ? new CertUnRegistrationDeposit({ stakeCredential, deposit }) : new CertStakeDeRegistration({ stakeCredential }));
        return { c, cert, deposit, ...witness };
      });

      // Mints: each policy inline, by reference, or the one a reference input carries
      const mintEntries = (req.mintActions ?? []).map((m, i) => {
        const at = `mintActions[${i}]`;
        const witness = this._resolveScriptWitness({ script: m.mintingPolicyScript, referenceScript: m.referenceScript },
          at, referencedByHash, refUtxoByKey, 'mintingPolicyScript');
        const policyId = (witness.script?.hash ?? witness.refLedgerUtxo!.resolved.refScript!.hash).toString().toLowerCase();
        if (!m.assetUnit.toLowerCase().startsWith(policyId)) {
          throw new TransactionValidationError(`${at}.assetUnit ${m.assetUnit} is not under the policy ${policyId} of its script`);
        }
        return { m, policyId, ...witness };
      });
      // one policy runs from one place: once any action of it uses a reference script, all do
      const mintRefByPolicy = new Map<string, LedgerUTxO>();
      for (const e of mintEntries) if (e.refLedgerUtxo && !mintRefByPolicy.has(e.policyId)) mintRefByPolicy.set(e.policyId, e.refLedgerUtxo);
      for (const e of mintEntries) {
        const ref = mintRefByPolicy.get(e.policyId);
        if (ref) { e.refLedgerUtxo = ref; e.script = undefined; }
      }

      const senderUtxos = ctx.utxos.filter(u => !scriptKeys.has(keyOf(u)));
      const changeAddress = Address.fromString(req.changeAddress ?? req.senderAddress);
      const scriptKeyClash = (req.protectInputs ?? []).map(keyOf).find(k => scriptKeys.has(k));
      if (scriptKeyClash) throw new TransactionValidationError(`protectInputs ${scriptKeyClash} is also a script input`);
      const { forced, rest } = this._partitionForcedInputs(senderUtxos, (req.forceInputs ?? []).filter(r => !scriptKeys.has(keyOf(r))),
        this._referencedKeys(ctx, req.referenceInputs, req.scriptInputs.flatMap(s => (s.referenceScript ? [s.referenceScript] : []))),
        req.protectInputs, includeRefScriptUtxos);
      this._checkForeignForcedInputs(forced, req);
      const forcedInputs = forced.map(u => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(u) }));

      // Funding covers only what the outputs need beyond the script inputs, forced inputs, mints and
      // withdrawals (keepRelevant adds its own lovelace margin for fee and change).
      const need = new Map<string, bigint>();
      const add = (unit: string, qty: bigint) => need.set(unit, (need.get(unit) ?? 0n) + qty);
      for (const o of req.outputs) {
        add('lovelace', BigInt(o.lovelaceAmount));
        for (const a of o.assets ?? []) add(a.unit, BigInt(a.quantity));
      }
      for (const u of [...scriptEntries.map(e => e.utxo), ...forced]) {
        for (const a of u.amount) add(a.unit.toLowerCase() === 'lovelace' ? 'lovelace' : a.unit, -BigInt(a.quantity));
      }
      for (const m of req.mintActions ?? []) add(m.assetUnit, -BigInt(m.quantity));
      for (const { w } of withdrawalEntries) add('lovelace', -BigInt(w.lovelace));
      // a registration locks the deposit, a deregistration refunds it
      for (const { c, deposit } of certEntries) add('lovelace', c.type === 'registerStake' ? deposit : -deposit);
      let requiredFundingValue = Value.lovelaces(0n);
      for (const [unit, qty] of need) {
        if (qty <= 0n) continue;
        requiredFundingValue = Value.add(requiredFundingValue, unit === 'lovelace'
          ? Value.lovelaces(qty)
          : this._buildLedgerValue(0n, [{ unit, quantity: qty.toString() }]));
      }

      // Collateral only when a Plutus script runs; Buildooor writes given collaterals into any body.
      const runsScript = scriptEntries.length > 0 || mintEntries.length > 0 ||
        [...withdrawalEntries, ...certEntries].some(e => e.script || e.refLedgerUtxo);
      const { collateralUtxos, fundingUtxos, collateralReturn } = runsScript
        ? this._setupCollateral(rest, requiredFundingValue.lovelaces, forced, req.senderAddress)
        : { collateralUtxos: [], fundingUtxos: rest, collateralReturn: undefined };
      coinSelectionContext = this._collateralPartitionContext(collateralUtxos, fundingUtxos, forced);
      const allFundingInputs = fundingUtxos.map(utxo => ({ utxo: this._mapMultiAssetUtxoToLedgerUtxo(utxo) }));
      const selectedFundingInputs = this.txBuilder.keepRelevant(requiredFundingValue, allFundingInputs);

      // Reference inputs: the caller's, minus the reference-script UTxOs Buildooor adds itself
      const refScriptKeys = new Set([...scriptEntries, ...withdrawalEntries, ...certEntries, ...mintEntries].filter(e => e.refLedgerUtxo).map(e =>
        keyOf({ txHash: e.refLedgerUtxo!.utxoRef.id.toString(), outputIndex: e.refLedgerUtxo!.utxoRef.index })));
      const callerRefUtxos = (ctx.referenceInputUtxos ?? []).filter(u =>
        !refScriptKeys.has(keyOf(u)) && (req.referenceInputs ?? []).some(r => keyOf(r) === keyOf(u)));
      const readonlyRefInputs = this._mapReferenceInputs(callerRefUtxos);
      const sortedReferenceInputs = sortInputsLikeBuildooor([
        ...callerRefUtxos.map(u => ({ txHash: u.txHash.toLowerCase(), outputIndex: u.outputIndex })),
        ...[...refScriptKeys].map(k => { const [txHash, idx] = k.split('#'); return { txHash, outputIndex: Number(idx) }; }),
      ]);

      // Placeholders resolve against the final input, reference-input and withdrawal order
      const sortedInputs = this._computeSortedInputs(req.scriptInputs, forced, this._extractFundingRefs(selectedFundingInputs));
      const sortedWithdrawals = this._ledgerWithdrawalOrder(withdrawalEntries);
      const resolveCtx = { sortedInputs, sortedReferenceInputs, sortedWithdrawals };

      const scriptInputs = scriptEntries.map(({ si, utxo, script, refLedgerUtxo }, i) => {
        const redeemer = si.redeemerCbor ? dataFromCbor(si.redeemerCbor) : jsonToPlutusData(resolveIndexPlaceholders(si.redeemer, resolveCtx));
        let datum: Data | "inline" = "inline";
        if (si.datumCbor) {
          const bytes = Buffer.from(si.datumCbor, 'hex');
          this._checkWitnessDatum(utxo, bytes, `scriptInputs[${i}].datumCbor`, '');
          datum = dataFromCbor(bytes);
        } else if (si.datum !== undefined) {
          datum = jsonToPlutusData(resolveIndexPlaceholders(si.datum, resolveCtx));
          this._checkWitnessDatum(utxo, dataToCbor(datum), `scriptInputs[${i}].datumJson`,
            '; pass datumCbor with the bytes the UTxO was locked with');
        }
        const ledgerUtxo = this._mapMultiAssetUtxoToLedgerUtxo(utxo);
        return script
          ? { utxo: ledgerUtxo, inputScript: { script, datum, redeemer } }
          : { utxo: ledgerUtxo, referenceScript: { refUtxo: refLedgerUtxo!, datum, redeemer } };
      });

      const outputs: TxOut[] = [];
      this._appendPlutusOutputs(outputs, req.outputs.map(o => ({
        ...o,
        inlineDatum: o.inlineDatum !== undefined ? resolveIndexPlaceholders(o.inlineDatum, resolveCtx) : undefined,
      })));
      requestedOutputs = outputs.length;

      const mints = mintEntries.length > 0
        ? this._buildMintEntries(mintEntries.map(e => e.m),
          (_a, i) => (mintEntries[i].script ? { inline: mintEntries[i].script! } : { ref: mintEntries[i].refLedgerUtxo! }), undefined, resolveCtx)
        : undefined;

      // Withdrawals: Buildooor sorts them by reward account and runs each script under the Reward purpose
      const withdrawals: ITxBuildWithdrawal[] = withdrawalEntries.map(({ w, script, refLedgerUtxo, rewardAccount }) => {
        const withdrawal = { rewardAccount, amount: BigInt(w.lovelace) };
        if (!script && !refLedgerUtxo) return { withdrawal };
        const redeemer = w.redeemerCbor ? dataFromCbor(w.redeemerCbor) : jsonToPlutusData(resolveIndexPlaceholders(w.redeemer ?? null, resolveCtx));
        return { withdrawal, script: script ? { inline: script, redeemer } : { ref: refLedgerUtxo!, redeemer } };
      });

      // Certificates in the given order; a scripted one carries its redeemer under the Cert purpose
      const certificates: ITxBuildCert[] = certEntries.map(({ c, cert, script, refLedgerUtxo }) => {
        if (!script && !refLedgerUtxo) return { cert };
        const redeemer = c.redeemerCbor ? dataFromCbor(c.redeemerCbor) : jsonToPlutusData(resolveIndexPlaceholders(c.redeemer ?? null, resolveCtx));
        return { cert, script: script ? { inline: script, redeemer } : { ref: refLedgerUtxo!, redeemer } };
      });

      const { invalidBefore, invalidAfter } = this._resolveValiditySlots(req, 'script');
      const buildParams: ITxBuildArgs = {
        inputs: [...scriptInputs, ...forcedInputs, ...selectedFundingInputs],
        outputs, changeAddress, mints,
        collaterals: collateralUtxos, requiredSigners: req.requiredSigners,
        invalidBefore, invalidAfter,
        ...(collateralReturn && { collateralReturn }),
        ...(readonlyRefInputs.length > 0 && { readonlyRefInputs }),
        ...(withdrawals.length > 0 && { withdrawals }),
        ...(certificates.length > 0 && { certificates })
      };
      const tx = await this._buildScriptTx(buildParams, ctx.evaluateTransaction);

      const details = this._extractTxDetails(tx);
      const maxTxSize = Number(this.txBuilder.protocolParamters.maxTxSize);
      if (details.sizeBytes > maxTxSize) {
        const inline = scriptEntries.filter(e => e.script).length;
        throw new TransactionValidationError(
          `transaction is ${details.sizeBytes} bytes, above the maximum of ${maxTxSize}` +
          (inline > 0 ? `; ${inline} script input(s) carry their validator inline, a referenceScript would move it out of the transaction` : '')
        );
      }
      // the first script that runs: a spend, else a mint policy, else a withdrawal or certificate script
      const scriptHashes = [
        ...scriptEntries.map(e => e.script ? e.script.hash.toString() : e.scriptHash!),
        ...mintEntries.map(e => e.policyId),
        ...[...withdrawalEntries, ...certEntries].flatMap(e => {
          const hash = e.script?.hash ?? e.refLedgerUtxo?.resolved.refScript?.hash;
          return hash ? [hash.toString()] : [];
        }),
      ];
      logger.debug(`Built unsigned Plutus transaction with ${scriptInputs.length} script input(s), fee ${details.feeLovelace}`);
      return this._buildResult(req, ctx, details, {
        scriptHash: scriptHashes[0],
        forcedInputsUsed: forcedInputs.length,
        referenceInputsUsed: readonlyRefInputs.length + refScriptKeys.size
      });
    } catch (err: unknown) {
      mapBuilderError(err, undefined, coinSelectionContext, requestedOutputs);
    }
  }

  /** Appends the outputs in order. A CBOR inline datum keeps its bytes. */
  private _appendPlutusOutputs(outputs: TxOut[], list: PlutusTxOutput[]): void {
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      const value = this._buildLedgerValue(BigInt(o.lovelaceAmount), o.assets);
      const refScript = this._parseReferenceScript(o.referenceScript);
      const datum = o.datumHash ? new Hash32(o.datumHash) : o.inlineDatumCbor ? dataFromCbor(o.inlineDatumCbor) : undefined;
      const txOut = datum
        ? new TxOut({ address: Address.fromString(o.address), value, datum, ...(refScript && { refScript }) })
        : this._buildTxOut(Address.fromString(o.address), value, o.inlineDatum, refScript);
      const minLovelaces = this._minOutputLovelace(txOut);
      if (BigInt(o.lovelaceAmount) < minLovelaces) {
        throw new TransactionValidationError(
          `outputs[${i}] needs at least ${minLovelaces.toString()} lovelace (has ${o.lovelaceAmount}); raise its lovelaceAmount`
        );
      }
      outputs.push(txOut);
    }
  }

  // `forAnyAmount` sizes the coin field for the largest amount, so the result holds for any amount.
  private _minOutputLovelace(txOut: TxOut, forAnyAmount = false): bigint {
    return forAnyAmount
      ? this.txBuilder.minimizeLovelaces(txOut).value.lovelaces
      : this.txBuilder.getMinimumOutputLovelaces(txOut);
  }

  //---------------------------------------------------------------------------
  // Shared Helper Methods
  //---------------------------------------------------------------------------

  /** Extract CBOR, hash, fee, size, inputs and outputs from a built Buildooor Tx */
  private _extractTxDetails(tx: LedgerTx): {
    unsignedTxCbor: string; txBodyHash: string; sizeBytes: number;
    feeLovelace: string;
    inputRefs: Array<{ txHash: string; index: number }>;
    outputs: Array<{ address: string; lovelace: string }>;
    redeemers: NonNullable<TxBuildResult['redeemers']>;
    ttlSlot?: number;
  } {
    const unsignedTxBytes = tx.toCbor();
    return {
      ...(tx.body.ttl === undefined ? {} : { ttlSlot: Number(tx.body.ttl) }),
      unsignedTxCbor: toHex(unsignedTxBytes),
      txBodyHash: tx.hash.toString(),
      sizeBytes: unsignedTxBytes.length,
      feeLovelace: tx.body.fee.toString(),
      inputRefs: tx.body.inputs.map((inp) => ({
        txHash: inp.utxoRef.id.toString(),
        index: inp.utxoRef.index
      })),
      outputs: tx.body.outputs.map((o) => ({
        address: o.address?.toString?.() ?? "",
        lovelace: o.value?.lovelaces?.toString?.() ?? "0"
      })),
      redeemers: (tx.witnesses.redeemers ?? []).map((r) => ({
        tag: txRedeemerTagToString(r.tag),
        index: r.index,
        mem: r.execUnits.mem.toString(),
        steps: r.execUnits.cpu.toString(),
      })),
    };
  }

  /** Build the standard TxBuildResult object */
  private _buildResult(
    req: Pick<TxBuildRequest, 'senderAddress' | 'changeAddress'>, ctx: TxBuildContext,
    txDetails: ReturnType<BuildooorTxBuilder['_extractTxDetails']>,
    extra?: { scriptHash?: string; mintScriptHash?: string; forcedInputsUsed?: number; referenceInputsUsed?: number }
  ): TxBuildResult {
    // Map actual tx inputs (from built CBOR) back to context UTxOs for lovelace amounts
    const inputs = txDetails.inputRefs.map(ref => {
      const ctxUtxo = ctx.utxos.find(u => u.txHash === ref.txHash && u.outputIndex === ref.index);
      return {
        txHash: ref.txHash,
        index: ref.index,
        lovelace: ctxUtxo ? getLovelace(ctxUtxo).toString() : "0"
      };
    });

    return {
      unsignedTxCbor: txDetails.unsignedTxCbor,
      txBodyHash: txDetails.txBodyHash,
      senderAddress: req.senderAddress,
      changeAddress: req.changeAddress ?? req.senderAddress,
      network: this.cardanoClient.network,
      builderEngine: this.name,
      sizeBytes: txDetails.sizeBytes,
      feeLovelace: txDetails.feeLovelace,
      inputs,
      outputs: txDetails.outputs,
      ...(txDetails.redeemers.length > 0 ? { redeemers: txDetails.redeemers } : {}),
      ...(txDetails.ttlSlot === undefined ? {} : { ttlSlot: txDetails.ttlSlot }),
      ...extra,
      warnings: [],
    };
  }

  // Buildooor stamps local CEK budgets and ignores caller units. So build once, evaluate via Ogmios,
  // rebuild with a fee floor for the target units, then stamp them and recompute scriptDataHash.
  private async _buildScriptTx(
    buildParams: ITxBuildArgs, evaluator?: TxEvaluator
  ): Promise<LedgerTx> {
    const pass1Failures: LocalEvalFailure[] = [];
    const tx1 = await this.txBuilder.build(buildParams, makeScriptBuildOpts(pass1Failures));
    if (!tx1) {
      throw new TransactionValidationError('Buildooor txBuilder.build() returned null; check inputs, datum, and collateral configuration');
    }
    const rdmrs1 = tx1.witnesses.redeemers ?? [];
    if (rdmrs1.length === 0) {
      // Defensive: callers always attach a script; nothing to evaluate or stamp.
      return tx1;
    }

    // The first-pass CBOR equals a dedicated evaluation build (passed ExUnits are ignored anyway).
    const evaluatedUnits = evaluator
      ? await this._evaluateExUnitsByRedeemer(toHex(tx1.toCbor()), evaluator)
      : undefined;
    if (!evaluator) {
      logger.debug('No evaluator available, falling back to buffered local execution units');
    }

    const targets1 = this._resolveTargetExUnits(rdmrs1, evaluatedUnits, pass1Failures);

    // Fee floor: Buildooor's fee already covers local budgets and future vkey witnesses; add the
    // price delta of the stamped units, their longer CBOR encoding, and a pad for change-size wobble.
    const feeFloor = BigInt(tx1.body.fee.toString())
      + this._exUnitsPriceDelta(rdmrs1, targets1)
      + this._exUnitsSizeDelta(rdmrs1, targets1) * this._txFeePerByte()
      + 10n * this._txFeePerByte();

    const pass2Failures: LocalEvalFailure[] = [];
    const tx2 = await this.txBuilder.build({ ...buildParams, fee: feeFloor }, makeScriptBuildOpts(pass2Failures));
    const rdmrs2 = tx2.witnesses.redeemers ?? [];
    const targets2 = this._resolveTargetExUnits(rdmrs2, evaluatedUnits, pass2Failures);
    return this._stampExecUnits(tx2, targets2);
  }

  // Cushioned Ogmios budgets keyed `tag:index`. Undefined when the evaluation is unusable.
  // Validation errors are rethrown.
  private async _evaluateExUnitsByRedeemer(
    evalTxCbor: string,
    evaluator: TxEvaluator
  ): Promise<Map<string, ExUnitsBig> | undefined> {
    try {
      const evalResults = await evaluator(evalTxCbor);
      logger.debug(`Evaluation results: ${JSON.stringify(evalResults)}`);
      if (!evalResults || evalResults.length === 0) return undefined;

      const byRedeemer = new Map<string, ExUnitsBig>();
      for (const result of evalResults) {
        const v = result.validator;
        let purpose: string;
        let index: number;
        if (typeof v === 'string') {
          // "purpose:index" string form
          const [p, i] = v.split(':');
          purpose = p;
          index = Number(i);
        } else {
          purpose = v.purpose;
          index = Number(v.index);
        }
        const tag = PURPOSE_TO_TAG[purpose];
        if (tag === undefined || !Number.isInteger(index)) {
          logger.warn(`Skipping evaluation result with unrecognized validator pointer: ${JSON.stringify(v)}`);
          continue;
        }
        byRedeemer.set(redeemerKey(tag, index), this._applyExUnitBuffer(result.budget.memory, result.budget.cpu));
      }
      return byRedeemer.size > 0 ? byRedeemer : undefined;
    } catch (evalError: unknown) {
      if (evalError instanceof TransactionValidationError || evalError instanceof ScriptValidationError) {
        // Authoritative: the ledger executed and rejected the script; falling back to local
        // units would hand back a transaction the node has already rejected.
        throw evalError;
      }
      const msg = evalError instanceof Error ? evalError.message : String(evalError);
      logger.warn(`Evaluation failed (transient), falling back to local execution units: ${msg}`);
      return undefined;
    }
  }

  // The multiplier covers drift on large validators, the absolute floor covers small ones.
  private _applyExUnitBuffer(mem: number | bigint, cpu: number | bigint): ExUnitsBig {
    return {
      mem: BigInt(Math.ceil(Number(mem) * EXECUTION_UNIT_BUFFER) + ABS_MEM_BUFFER),
      cpu: BigInt(Math.ceil(Number(cpu) * EXECUTION_UNIT_BUFFER) + ABS_CPU_BUFFER)
    };
  }

  // Per redeemer: max of local and Ogmios, else buffered local, else Ogmios after a local failure.
  // A local failure without Ogmios aborts, since unreliable units would forfeit the collateral.
  private _resolveTargetExUnits(
    rdmrs: readonly TxRedeemer[],
    evaluatedUnits: Map<string, ExUnitsBig> | undefined,
    failures: LocalEvalFailure[]
  ): ExUnitsBig[] {
    return rdmrs.map(r => {
      const local: ExUnitsBig = { mem: BigInt(r.execUnits.mem), cpu: BigInt(r.execUnits.cpu) };
      const evaluated = evaluatedUnits?.get(redeemerKey(r.tag, r.index));
      const failure = failures.find(f => f.tag === r.tag && f.index === r.index);
      if (failure) {
        if (!evaluated) {
          throw new TransactionValidationError(
            `Plutus script failed local evaluation (redeemer ${txRedeemerTagToString(r.tag)}:${r.index}) ` +
            `and no Ogmios evaluation is available to certify its execution units. Refusing to return a ` +
            `transaction with unreliable execution units. Signing and submitting it would forfeit the collateral. ` +
            `Configure an Ogmios backend for authoritative script evaluation, or fix the script/datum/redeemer. ` +
            `Machine error: ${failure.error ?? 'none reported'}. Script logs: [${failure.logs.join(', ')}]`
          );
        }
        return evaluated;
      }
      return evaluated
        ? { mem: maxBig(local.mem, evaluated.mem), cpu: maxBig(local.cpu, evaluated.cpu) }
        : this._applyExUnitBuffer(local.mem, local.cpu);
    });
  }

  /** Fee delta of the target vs local units, priced like Buildooor's own fee loop. */
  private _exUnitsPriceDelta(rdmrs: readonly TxRedeemer[], targets: ExUnitsBig[]): bigint {
    let deltaMem = 0n;
    let deltaCpu = 0n;
    rdmrs.forEach((r, i) => {
      const dMem = targets[i].mem - BigInt(r.execUnits.mem);
      const dCpu = targets[i].cpu - BigInt(r.execUnits.cpu);
      if (dMem > 0n) deltaMem += dMem;
      if (dCpu > 0n) deltaCpu += dCpu;
    });
    if (deltaMem === 0n && deltaCpu === 0n) return 0n;

    const prices = this.txBuilder.protocolParamters.executionUnitPrices;
    if (Array.isArray(prices)) {
      const [memRational, cpuRational] = prices;
      return ceilDiv(deltaMem * memRational.num, memRational.den)
        + ceilDiv(deltaCpu * cpuRational.num, cpuRational.den);
    }
    // Plain { priceMemory, priceSteps } number form (pre-normalization shape)
    const obj = prices as unknown as { priceMemory: number; priceSteps: number };
    return BigInt(Math.ceil(Number(deltaMem) * obj.priceMemory) + Math.ceil(Number(deltaCpu) * obj.priceSteps));
  }

  /** CBOR size growth (bytes) from stamping larger budgets into the redeemers. */
  private _exUnitsSizeDelta(rdmrs: readonly TxRedeemer[], targets: ExUnitsBig[]): bigint {
    return rdmrs.reduce((sum, r, i) => {
      const dMem = cborUIntLength(targets[i].mem) - cborUIntLength(BigInt(r.execUnits.mem));
      const dCpu = cborUIntLength(targets[i].cpu) - cborUIntLength(BigInt(r.execUnits.cpu));
      return sum + (dMem > 0n ? dMem : 0n) + (dCpu > 0n ? dCpu : 0n);
    }, 0n);
  }

  private _txFeePerByte(): bigint {
    return BigInt(this.txBuilder.protocolParamters.txFeePerByte);
  }

  // Recomputes scriptDataHash with the raw chain cost-model arrays, even when units match.
  // TxBuilder.overrideTxRedeemers hashes clamped models, which breaks once the chain model grows.
  private _stampExecUnits(tx: LedgerTx, targets: ExUnitsBig[]): LedgerTx {
    const rdmrs = tx.witnesses.redeemers ?? [];
    const unchanged = rdmrs.every((r, i) =>
      BigInt(r.execUnits.mem) === targets[i].mem && BigInt(r.execUnits.cpu) === targets[i].cpu
    );
    const stamped = unchanged ? [...rdmrs] : rdmrs.map((r, i) => new TxRedeemer({
      tag: r.tag,
      index: r.index,
      data: r.data,
      execUnits: new ExBudget({ mem: targets[i].mem, cpu: targets[i].cpu })
    }));
    const newWitnesses = new TxWitnessSet({ ...tx.witnesses, vkeyWitnesses: [], redeemers: stamped });
    const newBody = new TxBody({ ...tx.body, scriptDataHash: getScriptDataHash(newWitnesses, this._languageViews(tx)) });
    const finalTx = new LedgerTx({ ...tx, body: newBody, witnesses: newWitnesses });
    if (!unchanged) {
      logger.info(`Stamped execution units into ${stamped.length} redeemer(s): ` +
        stamped.map(s => `${txRedeemerTagToString(s.tag)}:${s.index} mem=${s.execUnits.mem} cpu=${s.execUnits.cpu}`).join('; '));
    }
    return finalTx;
  }

  /** Language views the scriptDataHash covers, from the chain's cost models. */
  private _languageViews(tx: LedgerTx): Uint8Array {
    return costModelsToLanguageViewCbor(this._languageViewCostModels(), this._usedLanguageViewOpts(tx));
  }

  // The ledger finds a witness datum by the hash of its bytes, so it must match the UTxO's datum hash.
  // Inline-datum UTxOs need no witness datum.
  private _checkWitnessDatum(utxo: OdatanoUtxo, datum: Uint8Array, field: string, hint: string): void {
    if (!utxo.datumHash || utxo.inlineDatum) return;
    const hash = toHex(blake2b_256(datum));
    if (hash !== utxo.datumHash.toLowerCase()) {
      throw new TransactionValidationError(
        `${field} hashes to ${hash}, but ${utxo.txHash}#${utxo.outputIndex} is locked with datum hash ${utxo.datumHash}${hint}`
      );
    }
  }

  // Mirrors Buildooor's initTxBuild, which flags the languages of executed scripts.
  // Scripts are attached inline here, so the witness set carries every executed script.
  private _usedLanguageViewOpts(tx: LedgerTx): { mustHaveV1: boolean; mustHaveV2: boolean; mustHaveV3: boolean } {
    const w = tx.witnesses;
    const opts = {
      mustHaveV1: (w.plutusV1Scripts?.length ?? 0) > 0,
      mustHaveV2: (w.plutusV2Scripts?.length ?? 0) > 0,
      mustHaveV3: (w.plutusV3Scripts?.length ?? 0) > 0
    };
    if (!opts.mustHaveV1 && !opts.mustHaveV2 && !opts.mustHaveV3) opts.mustHaveV3 = true;
    return opts;
  }

  // Named-key models are clamped to the parameter count the library knows.
  // The ledger hashes every served entry, so the raw chain arrays win where available.
  private _languageViewCostModels(): CostModels {
    const models = this.txBuilder.protocolParamters.costModels;
    if (Object.keys(this.rawCostModelArrays).length === 0) return models;
    return { ...models, ...this.rawCostModelArrays } as CostModels;
  }

  // Builds without the sender's reference-script UTxOs first, since their script bytes raise the fee.
  // When funds are short, builds again with them in the pool.
  private async _withRefScriptFallback(utxos: OdatanoUtxo[] | undefined, build: (includeRefScriptUtxos: boolean) => Promise<TxBuildResult>): Promise<TxBuildResult> {
    try {
      return await build(false);
    } catch (err: unknown) {
      if (!(err instanceof InsufficientFundsError) || !(utxos ?? []).some(hasRefScript)) throw err;
      logger.info('Funds short without the reference-script UTxOs, building again with them in the coin-selection pool');
      return build(true);
    }
  }

  // Forced inputs must be consumed. Refs absent from utxos are ignored, upstream validates them.
  private _partitionForcedInputs(
    utxos: OdatanoUtxo[],
    forceInputs?: Array<{ txHash: string; outputIndex: number }>,
    referenced: ReadonlySet<string> = new Set(),
    protectInputs?: Array<{ txHash: string; outputIndex: number }>,
    includeRefScriptUtxos = false
  ): { forced: OdatanoUtxo[]; rest: OdatanoUtxo[] } {
    const excluded = (u: OdatanoUtxo) => !includeRefScriptUtxos && hasRefScript(u);
    const key = (r: { txHash: string; outputIndex: number }) => `${r.txHash.toLowerCase()}#${r.outputIndex}`;
    const protectedKeys = new Set((protectInputs ?? []).map(key));
    if ((!forceInputs || forceInputs.length === 0) && referenced.size === 0 && protectedKeys.size === 0 && !utxos.some(excluded)) {
      return { forced: [], rest: utxos };
    }
    const forcedKeys = new Set((forceInputs ?? []).map(key));
    // a UTxO cannot be spent and referenced in one transaction
    const clash = [...forcedKeys].find(k => referenced.has(k));
    if (clash) throw new TransactionValidationError(`forceInputs ${clash} is also a reference input; a UTxO cannot be spent and referenced in one transaction`);
    const protectedClash = [...forcedKeys].find(k => protectedKeys.has(k));
    if (protectedClash) throw new TransactionValidationError(`forceInputs ${protectedClash} is also in protectInputs`);
    const forced: OdatanoUtxo[] = [];
    const rest: OdatanoUtxo[] = [];
    for (const u of utxos) {
      if (forcedKeys.has(key(u))) forced.push(u);
      // reference inputs and protected UTxOs stay out of coin selection; UTxOs carrying a reference
      // script too, until the other funds prove short (then their bytes are priced into the fee)
      else if (!referenced.has(key(u)) && !protectedKeys.has(key(u)) && !excluded(u)) rest.push(u);
    }
    return { forced, rest };
  }

  // Script of a withdrawal, certificate or mint. Inline scripts are swapped for a reference input
  // with the same hash. No script means a key witness.
  private _resolveScriptWitness(
    w: { script?: string; referenceScript?: { txHash: string; outputIndex: number } },
    at: string,
    referencedByHash: ReadonlyMap<string, LedgerUTxO>,
    refUtxoByKey: ReadonlyMap<string, OdatanoUtxo>,
    scriptField = 'stakingScript'
  ): { script?: Script; refLedgerUtxo?: LedgerUTxO } {
    if (w.script) {
      const script = this._parsePlutusV3Script(w.script, `${at}.${scriptField}`);
      const referenced = referencedByHash.get(script.hash.toString());
      return referenced ? { refLedgerUtxo: referenced } : { script };
    }
    if (!w.referenceScript) return {};
    const refKey = `${w.referenceScript.txHash.toLowerCase()}#${w.referenceScript.outputIndex}`;
    const refUtxo = refUtxoByKey.get(refKey);
    if (!refUtxo) throw new TransactionValidationError(`${at}.referenceScript ${refKey} not found on-chain or already spent`);
    const refLedgerUtxo = this._mapMultiAssetUtxoToLedgerUtxo(refUtxo);
    if (!refLedgerUtxo.resolved.refScript) {
      throw new TransactionValidationError(
        `${at}.referenceScript ${refKey} carries no reference script, or its bytes are not available ` +
        `from the configured backends`
      );
    }
    return { refLedgerUtxo };
  }

  // Ledger order of withdrawal credential hashes, used by `__WDRL_IDX__`. Buildooor numbers
  // withdrawal redeemers by hash alone, so a build where the two orders differ is refused.
  private _ledgerWithdrawalOrder(
    entries: ReadonlyArray<{ rewardAccount: StakeAddress; script?: Script; refLedgerUtxo?: LedgerUTxO }>
  ): string[] {
    const withHash = entries.map(e => ({
      credentialHash: e.rewardAccount.credentials.toString().toLowerCase(),
      isScript: e.rewardAccount.type === 'script',
      scripted: Boolean(e.script || e.refLedgerUtxo),
    }));
    const ledger = sortWithdrawalsLikeLedger(withHash).map(e => e.credentialHash);
    const buildooor = withHash.map(e => e.credentialHash).sort((a, b) => Buffer.compare(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')));
    const misplaced = withHash.find(e => e.scripted && ledger.indexOf(e.credentialHash) !== buildooor.indexOf(e.credentialHash));
    if (misplaced) {
      throw new TransactionValidationError(
        `withdrawals: the scripted withdrawal of credential ${misplaced.credentialHash} cannot be indexed correctly, ` +
        'because a key-credential withdrawal sorts before it by hash; move that key withdrawal into a separate transaction'
      );
    }
    return ledger;
  }

  // A forced input of another key address needs its owner as required signer, and the outputs
  // must spend all it brings so nothing lands in the sender's change. Script addresses are refused.
  private _checkForeignForcedInputs(forced: OdatanoUtxo[], req: TxBuildPlutusRequest): void {
    const sender = req.senderAddress.toLowerCase();
    const foreign = forced.filter(u => u.address.toLowerCase() !== sender);
    if (foreign.length === 0) return;
    const signers = new Set((req.requiredSigners ?? []).map(s => s.toLowerCase()));
    const keyOf = (u: OdatanoUtxo) => `${u.txHash}#${u.outputIndex}`;
    const byAddress = new Map<string, OdatanoUtxo[]>();
    for (const u of foreign) byAddress.set(u.address, [...(byAddress.get(u.address) ?? []), u]);
    for (const [address, utxos] of byAddress) {
      const creds = Address.fromString(address).paymentCreds;
      const refs = utxos.map(keyOf).join(', ');
      if (creds.type !== CredentialType.KeyHash) {
        throw new TransactionValidationError(`forceInputs ${refs} are at the script address ${address}; spend script UTxOs via scriptInputs`);
      }
      const keyHash = creds.hash.toString().toLowerCase();
      if (!signers.has(keyHash)) {
        throw new TransactionValidationError(
          `forceInputs ${refs} belong to ${address}; its payment key hash ${keyHash} must be in requiredSigners (the owner co-signs)`
        );
      }
    }
    const brought = new Map<string, bigint>();
    for (const u of foreign) {
      for (const a of u.amount) {
        const unit = a.unit.toLowerCase() === 'lovelace' ? 'lovelace' : a.unit;
        brought.set(unit, (brought.get(unit) ?? 0n) + BigInt(a.quantity));
      }
    }
    const spent = new Map<string, bigint>();
    for (const o of req.outputs) {
      spent.set('lovelace', (spent.get('lovelace') ?? 0n) + BigInt(o.lovelaceAmount));
      for (const a of o.assets ?? []) spent.set(a.unit, (spent.get(a.unit) ?? 0n) + BigInt(a.quantity));
    }
    for (const [unit, qty] of brought) {
      const out = spent.get(unit) ?? 0n;
      if (qty > out) {
        throw new TransactionValidationError(
          `forceInputs of other addresses bring ${qty} ${unit} but the outputs spend only ${out}; ` +
          `the difference would go to the sender's change, return it to its owner in outputs`
        );
      }
    }
  }

  /** Keys (`txhash#index`) of the reference inputs of a build, from the resolved UTxOs and the request refs. */
  private _referencedKeys(ctx: TxBuildContext, ...refs: Array<Array<{ txHash: string; outputIndex: number }> | undefined>): Set<string> {
    const keys = new Set<string>();
    for (const u of ctx.referenceInputUtxos ?? []) keys.add(`${u.txHash.toLowerCase()}#${u.outputIndex}`);
    for (const list of refs) for (const r of list ?? []) keys.add(`${r.txHash.toLowerCase()}#${r.outputIndex}`);
    return keys;
  }

  /** Map resolved CIP-31 reference input UTxOs to Buildooor LedgerUTxO; empty when none. */
  private _mapReferenceInputs(referenceInputUtxos?: OdatanoUtxo[]): LedgerUTxO[] {
    if (!referenceInputUtxos || referenceInputUtxos.length === 0) return [];
    return referenceInputUtxos.map(u => this._mapMultiAssetUtxoToLedgerUtxo(u));
  }

  // Extra outputs need their lovelace plus any asset amount the mints themselves do not cover.
  private _extraOutputsFundingAfterMint(
    mintActions: MintAction[],
    extraOutputs: NonNullable<TxBuildRequest['extraOutputs']>
  ): { lovelace: bigint; assets?: Array<{ unit: string; quantity: string }> } {
    const mintedByUnit = new Map<string, bigint>();
    for (const action of mintActions) {
      const quantity = BigInt(action.quantity);
      if (quantity > 0n) {
        const unit = action.assetUnit.toLowerCase();
        mintedByUnit.set(unit, (mintedByUnit.get(unit) ?? 0n) + quantity);
      }
    }
    const demandByUnit = new Map<string, bigint>();
    let lovelace = 0n;
    for (const extra of extraOutputs) {
      lovelace += BigInt(extra.lovelaceAmount);
      for (const asset of extra.assets ?? []) {
        const unit = asset.unit.toLowerCase();
        demandByUnit.set(unit, (demandByUnit.get(unit) ?? 0n) + BigInt(asset.quantity));
      }
    }
    const assets: Array<{ unit: string; quantity: string }> = [];
    for (const [unit, demand] of demandByUnit) {
      const uncovered = demand - (mintedByUnit.get(unit) ?? 0n);
      if (uncovered > 0n) assets.push({ unit, quantity: uncovered.toString() });
    }
    return { lovelace, ...(assets.length > 0 ? { assets } : {}) };
  }

  /** Per-action policy script when set, else the request's policy script. */
  private _mintActionScript(action: MintAction, defaultScript: Script, index: number): Script {
    if (!action.mintingPolicyScript) return defaultScript;
    return this._parsePlutusV3Script(action.mintingPolicyScript, `mintActions[${index}].mintingPolicyScript`);
  }

  // Mint entries for all mint flows. An action may carry its own redeemer, but the ledger holds
  // one redeemer per policy, so actions on the same policy must agree.
  private _buildMintEntries(
    mintActions: MintAction[],
    scriptFor: (action: MintAction, index: number) => MintScriptSource,
    resolvedMintRedeemer: JSONValue | undefined,
    resolveCtx?: Parameters<typeof resolveIndexPlaceholders>[1]
  ) {
    const redeemerByPolicy = new Map<string, string>();
    return mintActions.map((action, index) => {
      const source = scriptFor(action, index);
      const policyHash = 'inline' in source ? source.inline.hash : source.ref.resolved.refScript!.hash;
      const actionRedeemer = action.redeemerJson !== undefined
        ? (resolveCtx ? resolveIndexPlaceholders(action.redeemerJson, resolveCtx) : action.redeemerJson)
        : resolvedMintRedeemer;
      const redeemerData = actionRedeemer !== undefined
        ? jsonToPlutusData(actionRedeemer)
        : new DataI(action.redeemer ?? 0);
      const policyId = policyHash.toString();
      // Canonical comparison over the encoded PlutusData: JSON key order must
      // not matter, and a JSON {int:0} equals the DataI(0) fallback.
      const redeemerFingerprint = dataToCbor(redeemerData).toString();
      const seen = redeemerByPolicy.get(policyId);
      if (seen !== undefined && seen !== redeemerFingerprint) {
        throw new Error(
          `mint actions under policy ${policyId} carry different redeemers; the ledger allows one redeemer per policy; ` +
          'split them into separate transactions or align the redeemers'
        );
      }
      redeemerByPolicy.set(policyId, redeemerFingerprint);
      const { assetName } = parseAssetUnit(action.assetUnit);
      return {
        value: Value.singleAsset(policyHash, Buffer.from(assetName, 'hex'), BigInt(action.quantity)),
        script: { ...source, redeemer: redeemerData }
      };
    });
  }

  // The builder's insufficient-funds message counts only the funding pool.
  // This context makes the collateral reservation visible.
  private _collateralPartitionContext(collateralUtxos: LedgerUTxO[], fundingUtxos: OdatanoUtxo[], forced: OdatanoUtxo[] = []): string {
    const fundingLovelace = fundingUtxos.reduce((s, u) => s + getLovelace(u), 0n);
    if (collateralUtxos.length === 0) {
      return `no script runs, so no collateral; ${fundingUtxos.length} UTxO(s) with ${fundingLovelace} lovelace for coin selection`;
    }
    const collateralLovelace = collateralUtxos.reduce((s, u) => s + u.resolved.value.lovelaces, 0n);
    const collateralKeys = new Set(collateralUtxos.map(u => `${u.utxoRef.id.toString()}#${u.utxoRef.index}`));
    const isCollateral = (u: OdatanoUtxo) => collateralKeys.has(`${u.txHash}#${u.outputIndex}`);
    const alsoFunding = fundingUtxos.some(isCollateral);
    const alsoForced = forced.some(isCollateral);
    return `${collateralUtxos.length} UTxO(s) with ${collateralLovelace} lovelace reserved as collateral` +
      `${alsoFunding ? ' and also offered as funding' : alsoForced ? ' and also spent as a forced input' : ''}; ` +
      `${fundingUtxos.length} UTxO(s) with ${fundingLovelace} lovelace for coin selection`;
  }

  // Smallest ADA-only UTxO covering COLLATERAL_LOVELACE, else a forced sender input. Buildooor sets no
  // collateralReturn for it, so the excess is returned here. When funds are short the collateral
  // UTxO also funds the transaction, which the ledger allows.
  private _setupCollateral(utxos: OdatanoUtxo[], requiredLovelace: bigint, forced: OdatanoUtxo[] = [], senderAddress = ''): {
    collateralUtxos: LedgerUTxO[]; fundingUtxos: OdatanoUtxo[];
    collateralReturn?: { address: Address; value: Value };
  } {
    const byLovelace = (a: OdatanoUtxo, b: OdatanoUtxo) => {
      const diff = getLovelace(a) - getLovelace(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    };
    const coversFloor = (u: OdatanoUtxo) => getLovelace(u) >= COLLATERAL_LOVELACE;
    // ADA-only and without a reference script (a deployed script is not collateral); SetCollateral uses the same rule
    const sorted = utxos.filter(isCollateralCandidate).sort(byLovelace);
    const sender = senderAddress.toLowerCase();
    const forcedChoice = sorted.some(coversFloor)
      ? undefined
      : forced.filter(u => u.address.toLowerCase() === sender && isCollateralCandidate(u) && coversFloor(u)).sort(byLovelace)[0];
    if (sorted.length === 0 && !forcedChoice) {
      throw new TransactionValidationError('No ADA-only UTxO available for collateral. Plutus scripts require ADA-only collateral; create one with SetCollateral.');
    }

    // smallest sufficient; if none reaches the floor, the largest available is the best bet
    const chosen = forcedChoice ?? sorted.find(coversFloor) ?? sorted[sorted.length - 1];
    if (getLovelace(chosen) < COLLATERAL_LOVELACE) {
      logger.warn(
        `Largest ADA-only UTxO (${getLovelace(chosen)} lovelace) is below the ${COLLATERAL_LOVELACE} lovelace ` +
        `collateral floor; the node will reject the transaction if collateralPercentage × fee exceeds it`
      );
    }

    const collateralUtxos = [this._mapOdatanoUtxoToLedgerUtxo(chosen)];
    const rest = utxos.filter(
      u => !(u.txHash === chosen.txHash && u.outputIndex === chosen.outputIndex)
    );
    const restLovelace = rest.reduce((sum, u) => sum + getLovelace(u), 0n);
    // a forced input is already spent, so it is never offered to coin selection as well
    const fundingUtxos = forcedChoice || restLovelace >= requiredLovelace + FEE_BUFFER_LOVELACE + BigInt(MIN_CHANGE_LOVELACE)
      ? rest
      : [...rest, chosen];

    // Cap the at-risk amount at the floor: return the excess to the owner.
    let collateralReturn: { address: Address; value: Value } | undefined;
    const excess = getLovelace(chosen) - COLLATERAL_LOVELACE;
    if (excess > 0n) {
      const address = Address.fromString(chosen.address);
      const minAda = this.txBuilder.getMinimumOutputLovelaces(
        new TxOut({ address, value: Value.lovelaces(excess) })
      );
      if (excess >= minAda) {
        collateralReturn = { address, value: Value.lovelaces(excess) };
      }
      // excess below min-ADA: no return output possible, the whole UTxO stays at risk
    }

    return { collateralUtxos, fundingUtxos, collateralReturn };
  }

  /** Build a Ledger Value from lovelace + optional multi-asset array */
  private _buildLedgerValue(lovelace: bigint, assets?: Array<{ unit: string; quantity: string }>): Value {
    let value = Value.lovelaces(lovelace);
    if (assets) {
      for (const asset of assets) {
        if (asset.unit.toLowerCase() === 'lovelace') continue;
        if (BigInt(asset.quantity) <= 0n) continue;
        const { policyId, assetName } = parseAssetUnit(asset.unit);
        value = Value.add(value, Value.singleAsset(new Hash28(policyId), Buffer.from(assetName, 'hex'), BigInt(asset.quantity)));
      }
    }
    return value;
  }

  /** Build a TxOut with optional inline datum and optional reference script (CIP-33) */
  private _buildTxOut(address: Address, value: Value, datum?: JSONValue, refScript?: Script): TxOut {
    const params: ConstructorParameters<typeof TxOut>[0] = { address, value };
    if (datum) {
      params.datum = jsonToPlutusData(datum);
    }
    if (refScript) {
      params.refScript = refScript;
    }
    return new TxOut(params);
  }

  // Rejects UPLC 1.0.0 code. Script.fromCbor assumes V3 and would give a wrong script hash.
  // The UPLC version is the first three flat naturals of the unwrapped script.
  private _parsePlutusV3Script(hex: string, field: string): Script {
    let script: Script;
    try {
      script = Script.fromCbor(Buffer.from(hex, 'hex'));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransactionValidationError(`Invalid ${field} CBOR: ${msg}`);
    }
    const b = script.bytes;
    if (b.length >= 3 && b[0] === 1 && b[1] === 0 && b[2] === 0) {
      throw new TransactionValidationError(
        `${field} contains UPLC 1.0.0 code (PlutusV1/V2). ODATANO builds Plutus V3 transactions only. ` +
        `Hashing it as V3 would yield a different script hash (wrong policy ID / unspendable address).`
      );
    }
    return script;
  }

  /** Parse a Plutus V3 CBOR hex into a Buildooor Script for refScript attachment. */
  private _parseReferenceScript(hex: string | undefined): Script | undefined {
    if (!hex) return undefined;
    return ledgerScript(this._parsePlutusV3Script(hex, 'referenceScript'));
  }

  // Uses `scriptRefCbor`. With hash and size only, a placeholder of that size stands in so the
  // fee counts its bytes.
  private _buildInputRefScript(utxo: OdatanoUtxo): Script | undefined {
    const cbor = utxo.scriptRefCbor ?? undefined;
    if (!cbor) {
      if (utxo.scriptRef && utxo.scriptRefSize) {
        logger.debug(`UTxO ${utxo.txHash}#${utxo.outputIndex} carries scriptRef hash and size only; fee counts ${utxo.scriptRefSize} bytes, local Plutus eval will not see the script`);
        return sizePlaceholderScript(utxo.scriptRefSize);
      }
      if (utxo.scriptRef) logger.warn(`UTxO ${utxo.txHash}#${utxo.outputIndex} carries scriptRef hash only; its reference-script fee cannot be counted, the node may reject the transaction as underpaid`);
      return undefined;
    }
    try {
      const script = ledgerScript(Script.fromCbor(Buffer.from(cbor, 'hex')));
      // Chain data, not consumer input, so warn instead of rejecting.
      const b = script.bytes;
      if (b.length >= 3 && b[0] === 1 && b[1] === 0 && b[2] === 0) {
        logger.warn(`Input refScript on ${utxo.txHash}#${utxo.outputIndex} is UPLC 1.0.0 (PlutusV1/V2), treated as V3, local eval may misbehave`);
      }
      return script;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to parse input refScript for ${utxo.txHash}#${utxo.outputIndex}: ${msg}`);
      return undefined;
    }
  }

  // Buildooor sorts all inputs by txHash and outputIndex. __INPUT_IDX__ resolves against that order.
  private _computeSortedInputs(
    scriptUtxoRefs: Array<{ txHash: string; outputIndex: number }>,
    forcedUtxos: OdatanoUtxo[],
    fundingRefs: InputRef[]
  ): InputRef[] {
    const all: InputRef[] = [
      ...scriptUtxoRefs.map(r => ({ txHash: r.txHash, outputIndex: r.outputIndex })),
      ...forcedUtxos.map(u => ({ txHash: u.txHash, outputIndex: u.outputIndex })),
      ...fundingRefs
    ];
    return sortInputsLikeBuildooor(all);
  }

  /** Extract InputRef list from the Buildooor-shaped funding inputs returned by keepRelevant. */
  private _extractFundingRefs(fundingInputs: Array<{ utxo: { utxoRef: { id: { toString(): string }; index: number } } }>): InputRef[] {
    return fundingInputs.map(i => ({
      txHash: i.utxo.utxoRef.id.toString(),
      outputIndex: i.utxo.utxoRef.index
    }));
  }

  /** Resolve __INPUT_IDX__ placeholders inside each extraOutput.inlineDatum; other fields pass through. */
  private _resolveExtraOutputPlaceholders(
    extraOutputs: TxBuildRequest['extraOutputs'],
    resolveCtx: { sortedInputs: InputRef[] }
  ): TxBuildRequest['extraOutputs'] {
    if (!extraOutputs || extraOutputs.length === 0) return extraOutputs;
    return extraOutputs.map(extra => ({
      ...extra,
      inlineDatum: extra.inlineDatum
        ? resolveIndexPlaceholders(extra.inlineDatum, resolveCtx)
        : undefined
    }));
  }

  /** Appends extra outputs. A rejection names the required min-ADA. */
  private _appendExtraOutputs(
    outputs: TxOut[],
    extraOutputs?: TxBuildRequest['extraOutputs']
  ): void {
    if (!extraOutputs || extraOutputs.length === 0) return;
    for (let i = 0; i < extraOutputs.length; i++) {
      const extra = extraOutputs[i];
      const value = this._buildLedgerValue(BigInt(extra.lovelaceAmount), extra.assets);
      const refScript = this._parseReferenceScript(extra.referenceScript);
      const txOut = this._buildTxOut(Address.fromString(extra.address), value, extra.inlineDatum, refScript);
      const minLovelaces = this.txBuilder.getMinimumOutputLovelaces(txOut);
      if (BigInt(extra.lovelaceAmount) < minLovelaces) {
        throw new TransactionValidationError(
          `extraOutputs[${i}].lovelaceAmount (${extra.lovelaceAmount}) is below required min-ADA ${minLovelaces.toString()} for the given address/assets/datum`
        );
      }
      outputs.push(txOut);
    }
  }

  //---------------------------------------------------------------------------
  // UTxO Mapping & Configuration Helpers
  //---------------------------------------------------------------------------

  // Every build expires: without validityEndMs one hour ahead. Script builds also start two minutes
  // ago; plain transfers set a start only when the caller asks for one. The expiry is what lets a
  // submit that got no answer be called failed once the tip has passed it.
  private _resolveValiditySlots(req: Pick<TxBuildRequest, 'validityStartMs' | 'validityEndMs'>, mode: 'script' | 'passthrough'): { invalidBefore?: bigint; invalidAfter?: bigint } {
    const hasStart = req.validityStartMs !== undefined && req.validityStartMs !== null && req.validityStartMs !== '';
    const hasEnd = req.validityEndMs !== undefined && req.validityEndMs !== null && req.validityEndMs !== '';
    const nowMs = Date.now();
    // a start in the future moves the default expiry with it, so the range never inverts
    const endMs = hasEnd
      ? Number(req.validityEndMs)
      : Math.max(nowMs, hasStart ? Number(req.validityStartMs) : nowMs) + DEFAULT_VALIDITY_END_OFFSET_MS;
    if (endMs > nowMs + MAX_VALIDITY_MS) {
      throw new TransactionValidationError(`The transaction would expire more than ${MAX_VALIDITY_MS / 3_600_000} hours from now; choose an earlier validityEndMs or validityStartMs`);
    }

    if (mode === 'passthrough') {
      const result: { invalidBefore?: bigint; invalidAfter?: bigint } = { invalidAfter: BigInt(this.txBuilder.posixToSlot(endMs)) };
      if (hasStart) result.invalidBefore = BigInt(this.txBuilder.posixToSlot(Number(req.validityStartMs)));
      return result;
    }

    const startMs = hasStart ? Number(req.validityStartMs) : nowMs - DEFAULT_VALIDITY_START_OFFSET_MS;

    const startSlot = this.txBuilder.posixToSlot(startMs);
    const endSlot = this.txBuilder.posixToSlot(endMs);

    return {
      invalidBefore: BigInt(startSlot),
      invalidAfter: BigInt(endSlot),
    };
  }

  // A missing value keeps the library default instead of 0. For example, utxoCostPerByte = 0
  // would disable min-ADA.
  private _mapLedgerParametersToBuildooorParams(protocolParameters: LedgerProtocolParameter): ProtocolParameters {
    const pp = protocolParameters;
    const d = defaultProtocolParameters;
    const major = toUInt(pp.protocolMajorVer);
    const mapped: ProtocolParameters = {
      ...d,
      // Buildooor prices builtins by protocol version. Without one it takes the latest it knows.
      protocolVersion: major ? { major, minor: toUInt(pp.protocolMinorVer) ?? 0 } : undefined,
      txFeePerByte: toUInt(pp.minFeeA) ?? d.txFeePerByte,
      txFeeFixed: toUInt(pp.minFeeB) ?? d.txFeeFixed,
      utxoCostPerByte: toUInt(pp.coinsPerUtxoSize) ?? d.utxoCostPerByte,
      maxTxSize: toUInt(pp.maxTxSize) ?? d.maxTxSize,
      maxValueSize: toUInt(pp.maxValSize) ?? d.maxValueSize,
      maxBlockBodySize: toUInt(pp.maxBlockSize) ?? d.maxBlockBodySize,
      maxBlockHeaderSize: toUInt(pp.maxBlockHeaderSize) ?? d.maxBlockHeaderSize,
      stakeAddressDeposit: toUInt(pp.keyDeposit) ?? d.stakeAddressDeposit,
      stakePoolDeposit: toUInt(pp.poolDeposit) ?? d.stakePoolDeposit,
      minPoolCost: toUInt(pp.minPoolCost) ?? d.minPoolCost,
      poolRetireMaxEpoch: toUInt(pp.eMax) ?? d.poolRetireMaxEpoch,
      stakePoolTargetNum: toUInt(pp.nOpt) ?? d.stakePoolTargetNum,
      collateralPercentage: toUInt(pp.collateralPercent) ?? d.collateralPercentage,
      maxCollateralInputs: toUInt(pp.maxCollateralInputs) ?? d.maxCollateralInputs,
      minfeeRefScriptCostPerByte: pp.minFeeRefScriptCostPerByte != null && Number(pp.minFeeRefScriptCostPerByte) > 0
        ? Number(pp.minFeeRefScriptCostPerByte)
        : d.minfeeRefScriptCostPerByte,
    };

    const maxTxExMem = toUInt(pp.maxTxExMem);
    const maxTxExSteps = toUInt(pp.maxTxExSteps);
    if (maxTxExMem !== undefined && maxTxExSteps !== undefined) {
      mapped.maxTxExecutionUnits = { memory: maxTxExMem, steps: maxTxExSteps };
    }

    const maxBlockExMem = toUInt(pp.maxBlockExMem);
    const maxBlockExSteps = toUInt(pp.maxBlockExSteps);
    if (maxBlockExMem !== undefined && maxBlockExSteps !== undefined) {
      mapped.maxBlockExecutionUnits = { memory: maxBlockExMem, steps: maxBlockExSteps };
    }

    const priceMemory = toPositiveNumber(pp.priceMem);
    const priceSteps = toPositiveNumber(pp.priceStep);
    if (priceMemory !== undefined && priceSteps !== undefined) {
      mapped.executionUnitPrices = { priceMemory, priceSteps };
    }

    const costModels = this._mapCostModels(pp.costModels);
    if (costModels) {
      mapped.costModels = costModels;
    } else {
      logger.warn(
        'Protocol parameters carry no usable cost models; keeping library defaults. ' +
        'scriptDataHash of script transactions may not match the ledger (PPViewHashesDontMatch risk).'
      );
    }

    return mapped;
  }

  // Accepts the keys 'PlutusVN', 'plutus:vN' and 'PlutusScriptVN'. Also resets rawCostModelArrays,
  // since the scriptDataHash must cover the unclamped chain arrays.
  private _mapCostModels(costModelsJson: string | null | undefined): CostModels | undefined {
    this.rawCostModelArrays = {};
    if (!costModelsJson) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(costModelsJson);
    } catch {
      logger.warn('Failed to parse protocol-parameter cost models JSON');
      return undefined;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;

    const KEY_MAP: Record<string, 'PlutusScriptV1' | 'PlutusScriptV2' | 'PlutusScriptV3'> = {
      PlutusV1: 'PlutusScriptV1', 'plutus:v1': 'PlutusScriptV1', PlutusScriptV1: 'PlutusScriptV1',
      PlutusV2: 'PlutusScriptV2', 'plutus:v2': 'PlutusScriptV2', PlutusScriptV2: 'PlutusScriptV2',
      PlutusV3: 'PlutusScriptV3', 'plutus:v3': 'PlutusScriptV3', PlutusScriptV3: 'PlutusScriptV3',
    };
    // Buildooor's CEK machine rejects array-form cost models, so convert them to named-key objects.
    const result: Record<string, unknown> = {};
    const rawArrays: RawCostModelArrays = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const target = KEY_MAP[key];
      if (!target || !Array.isArray(value)) continue;
      const arr = (value as unknown[]).map(Number);
      try {
        if (target === 'PlutusScriptV1') result[target] = toCostModelV1(arr as Parameters<typeof toCostModelV1>[0]);
        else if (target === 'PlutusScriptV2') result[target] = toCostModelV2(arr as Parameters<typeof toCostModelV2>[0]);
        else result[target] = toCostModelV3(arr as Parameters<typeof toCostModelV3>[0]);
        // Non-finite entries would break the language-view CBOR; without a raw array
        // the hash falls back to the clamped named-key form for this version.
        if (arr.every(Number.isFinite)) rawArrays[target] = arr;
      } catch {
        logger.warn(`Cost-model array for ${key} has unexpected length (${value.length}), skipping`);
      }
    }
    if (Object.keys(result).length === 0) return undefined;
    if (!isCostModels(result)) {
      // Buildooor would silently substitute default cost models, so surface it instead.
      logger.warn('Mapped cost models failed Buildooor validation, keeping library defaults');
      return undefined;
    }
    this.rawCostModelArrays = rawArrays;
    return result as CostModels;
  }

  /** Map an ADA-only UTxO to a Ledger UTxO. */
  private _mapOdatanoUtxoToLedgerUtxo(utxos: OdatanoUtxo): LedgerUTxO {
    assertAdaOnly(utxos);

    return new LedgerUTxO({
      utxoRef: new TxOutRef({ id: utxos.txHash, index: utxos.outputIndex }),
      resolved: new TxOut({
        address: Address.fromString(utxos.address),
        value: Value.lovelaces(getLovelace(utxos)),
        datum: undefined,
        refScript: this._buildInputRefScript(utxos)
      })
    });
  }

  /** Map a UTxO (with multi-assets) to a Ledger UTxO. */
  private _mapMultiAssetUtxoToLedgerUtxo(utxo: OdatanoUtxo): LedgerUTxO {
    const value = this._buildLedgerValue(getLovelace(utxo), utxo.amount);
    // Inline datum wins; otherwise carry the datum HASH: Buildooor only puts a provided datum
    // preimage into the witness set when the spent output is marked with its Hash32.
    const datumValue = utxo.inlineDatum
      ? dataFromCbor(utxo.inlineDatum)
      : utxo.datumHash
        ? new Hash32(utxo.datumHash)
        : undefined;

    return new LedgerUTxO({
      utxoRef: new TxOutRef({ id: utxo.txHash, index: utxo.outputIndex }),
      resolved: new TxOut({
        address: Address.fromString(utxo.address),
        value,
        datum: datumValue,
        refScript: this._buildInputRefScript(utxo)
      })
    });
  }

  /** Map metadata JSON (label -> value) to Ledger TxMetadata. */
  private _mapOdatanoMetadataToLedgerMetadata(metadataJson: JSONValue | undefined): TxMetadata {
    if (!metadataJson) {
      return new TxMetadata({});
    }

    const metadata: { [label: number]: TxMetadatum } = {};

    for (const [label, value] of Object.entries(metadataJson)) {
      if (!/^\d+$/.test(label)) {
        throw new TransactionValidationError(
          `Invalid metadata label "${label}": labels must be non-negative integers`
        );
      }
      metadata[Number(label)] = this._jsonToTxMetadatum(value, label);
    }

    return new TxMetadata(metadata);
  }

  // Ledger rules: integers only, text over 64 bytes is chunked into a list, "0x" strings become bytes.
  // `path` is the position of `value`, for example "721.files[0].src", named in every rejection.
  private _jsonToTxMetadatum(value: JSONValue, path: string): TxMetadatum {
    if (typeof value === 'number' || typeof value === 'bigint') {
      if (typeof value === 'number' && !Number.isInteger(value)) {
        throw new TransactionValidationError(
          `Metadata numbers must be integers (got ${value} at ${path}); encode decimals as strings`
        );
      }
      return new TxMetadatumInt(BigInt(value));
    }

    if (typeof value === 'string') {
      if (/^0x([0-9a-fA-F]{2})+$/.test(value)) {
        const bytes = Buffer.from(value.slice(2), 'hex');
        if (bytes.length <= METADATA_BYTE_LIMIT) return new TxMetadatumBytes(bytes);
        const chunks: TxMetadatum[] = [];
        for (let i = 0; i < bytes.length; i += METADATA_BYTE_LIMIT) {
          chunks.push(new TxMetadatumBytes(bytes.subarray(i, i + METADATA_BYTE_LIMIT)));
        }
        return new TxMetadatumList(chunks);
      }
      const chunks = chunkUtf8(value, METADATA_BYTE_LIMIT);
      if (chunks.length === 1) return new TxMetadatumText(value);
      return new TxMetadatumList(chunks.map(c => new TxMetadatumText(c)));
    }

    if (Array.isArray(value)) {
      return new TxMetadatumList(value.map((v, i) => this._jsonToTxMetadatum(v, `${path}[${i}]`)));
    }

    if (typeof value === 'object' && value !== null) {
      const map: Array<{ k: TxMetadatum; v: TxMetadatum }> = [];
      for (const [k, v] of Object.entries(value)) {
        if (Buffer.byteLength(k, 'utf8') > METADATA_BYTE_LIMIT) {
          throw new TransactionValidationError(
            `Metadata map key exceeds ${METADATA_BYTE_LIMIT} bytes (UTF-8) at ${path}: "${k.slice(0, 32)}…"`
          );
        }
        map.push({
          k: new TxMetadatumText(k),
          v: this._jsonToTxMetadatum(v, `${path}.${k}`)
        });
      }
      return new TxMetadatumMap(map);
    }

    throw new TransactionValidationError(
      `Unsupported metadata value type: ${value === null ? 'null' : typeof value} at ${path}` +
      (typeof value === 'boolean' ? '; on-chain metadata has no boolean, encode as string or 0/1' : '')
    );
  }
}
