import { LedgerProtocolParameter } from "#cds-models/odatano/cardano";
import type { ReferenceScriptType } from "./reference-script";
import type { SigningStatus } from '../../@cds-models';

export type { ReferenceScriptType };

/** Hex-encoded string (case depends on source) */
export type Hex = string;

/** Lovelace amount; a string preserves precision above Number.MAX_SAFE_INTEGER (max supply is 4.5e16). */
export type Lovelace = number | string;

/** Any JSON value; an integer literal too long for a double is read as bigint */
export type JSONValue = | string | number | bigint | boolean | { [key: string]: JSONValue } | JSONValue[] | null;

/** Multi-asset amount line as returned by common Cardano APIs */
export interface Amount {
  unit: string;
  quantity: string;
}

/** Transaction input */
export interface TxInputLine {
  address: string;
  amount: Amount[];
  txHash: Hex;
  outputIndex: number;
  spentTxSeq?: number | null; // optional; null = the spent output is not stored here; txSeq of the transaction that created it
  dataHash?: Hex | null;
  inlineDatum?: string | null;
  referenceScriptHash?: Hex | null;
  referenceScriptSize?: number | null;
  referenceScriptType?: ReferenceScriptType | null;
  isCollateral?: boolean;
  isReference?: boolean;
}

/** Transaction output */
export interface TxOutputLine {
  address: string;
  amount: Amount[];
  txHash: Hex;
  outputIndex: number;
  dataHash: string | null;
  inlineDatum: string | null;
  isCollateral: boolean;
  referenceScriptHash?: Hex | null;
  referenceScriptSize?: number | null;
  referenceScriptType?: ReferenceScriptType | null;
}

// Unknown types pass through as the raw source string. A Conway stake and vote delegation
// becomes two rows, pool_delegation and vote_delegation, with one certIndex.
export type CertificateKind =
  | 'stake_registration'
  | 'stake_deregistration'
  | 'pool_delegation'
  | 'vote_delegation'
  | 'pool_registration'
  | 'pool_retirement'
  | 'drep_registration'
  | 'drep_update'
  | 'drep_retirement'
  | 'committee_hot_auth'
  | 'committee_resign'
  | 'genesis_delegation'
  | 'treasury_mir'
  | 'reserve_mir'
  | 'pot_transfer'
  | 'param_proposal'
  | (string & {});

/** One certificate of a transaction (crawler ledger-state coverage). */
export interface TxCertificate {
  /** Position in the transaction's certificate list as the source reports it. */
  certIndex: number;
  kind: CertificateKind;
  /** Reward account (bech32) the certificate concerns, when it has one. */
  stakeAddress?: string | null;
  /** Stake pool (bech32) for delegation / registration / retirement. */
  poolId?: string | null;
  /** DRep (CIP-129 bech32), or `drep_always_abstain` / `drep_always_no_confidence`. */
  drepId?: string | null;
  /** Deposit paid or refunded, lovelace as string. */
  deposit?: Lovelace | string | null;
  /** Retirement epoch of a pool retirement. */
  epoch?: number | null;
}

/** One payment of a transaction into a reward account. */
export interface TxCredit {
  stakeAddress: string;
  /** Lovelace as string. */
  amount: Lovelace | string;
}

/** One reward-account withdrawal of a transaction. */
export interface TxWithdrawal {
  stakeAddress: string;
  /** Lovelace as string. */
  amount: Lovelace | string;
}

/** One redeemer of a transaction. */
export interface TxRedeemer {
  /** spend | mint | publish | withdraw | vote | propose */
  purpose: string;
  /** Index within its purpose, as the ledger counts it. */
  index: number;
  /** PlutusData CBOR hex. */
  data: string;
  mem: string;
  steps: string;
  /** spend: the redeemed input. */
  txHash?: Hex | null;
  outputIndex?: number | null;
  /** mint: the policy. */
  policyId?: Hex | null;
}

/** One datum of a transaction witness set. */
export interface TxDatum {
  /** Blake2b-256 of the datum bytes. */
  hash: Hex;
  /** PlutusData CBOR hex, the original bytes. */
  cbor: string;
}

/** Normalized transaction */
export interface Transaction {
  hash: Hex;
  blockHash: Hex;
  blockHeight: number;
  slot: number;
  /** Index in the block; a nested transaction has the index of the transaction around it. */
  index: number;
  /** Place among all transactions of the block, nested ones counted. Unset where it equals `index`. */
  position?: number;
  /** Hash of the transaction this one is nested in. */
  parentTxHash?: Hex | null;
  /** What the ledger charged: the declared fee, or on a phase-2 failure the collateral consumed. */
  fee: Lovelace | string;
  /** Deposits locked minus deposits refunded; null while the source could not tell. */
  deposit: Lovelace | string | null;
  /** Lovelace donated to the treasury; only set by sources that report it. */
  treasuryDonation?: string | null;
  /** True when phase 2 failed and only collateral was consumed. Undefined when the source does not report it. */
  spendsCollaterals?: boolean;
  // null = not declared, the charge is then collateral inputs minus the return.
  // Equals the collateral consumed on a phase-2 failure.
  totalCollateral?: Lovelace | string | null;
  // Net mint per unit, negative for a burn, never lovelace.
  // Undefined when the source lacks it, then the indexer derives it from inputs and outputs.
  mint?: Amount[];
  /** Tx size in bytes; null when the source cannot provide it (Ogmios chain-sync). */
  size: number | null;
  blockTime: number;
  outputAmount?: Amount[];
  inputs: TxInputLine[];
  outputs: TxOutputLine[];
  metadata?: MetadataLabelTx[];
  /** Certificates; `[]` when the tx has none, undefined when the source does not report them. */
  certificates?: TxCertificate[];
  /** Reward-account withdrawals; same `[]` vs undefined convention as `certificates`. */
  withdrawals?: TxWithdrawal[];
  /** Lovelace paid into reward accounts; same `[]` vs undefined convention as `certificates`. */
  credits?: TxCredit[];
  /** Redeemers; `[]` when the tx has none, undefined when the source does not report them (Koios). */
  redeemers?: TxRedeemer[];
  /** Witness-set datums; same `[]` vs undefined convention as `redeemers`. */
  datums?: TxDatum[];
}

/** Address view with current value and known UTxOs */
export interface Address {
  address: string;
  stakeAddress: string | null;
  type: string;
  isScript: boolean;
  amount: Amount[];
  utxos: UTxO[];
  transactions?: Transaction[]; // loaded separately via getAddressTransactions()
}

/** Unspent transaction output */
export interface UTxO {
  txHash: Hex;
  outputIndex: number;
  address: string;
  amount: Amount[];
  blockHash?: Hex;
  datumHash?: Hex | null;
  scriptRef?: Hex | null;
  /** Full CBOR of the reference script (Plutus) when the source delivers it; builder use only. */
  scriptRefCbor?: Hex | null;
  /** Bytes the ledger charges for the reference script; null when the source reports the hash only. */
  scriptRefSize?: number | null;
  scriptRefType?: ReferenceScriptType | null;
  inlineDatum?: string | null;
}

/** Basic block information */
export interface BlockData {
  time: number;
  height: number | null;
  hash: string;
  slot: number | null;
  slotLeader: string;
  epoch: number | null;
  epochSlot: number | null;
  size: number;
  txCount: number;
  fees?: string | null;
  /** Hash of the block before this one; undefined when the source does not report it. */
  previousHash?: string | null;
  /** Header fields only (ledger tip): size, txCount, fees and slotLeader are placeholders, not block data. */
  headerOnly?: boolean;
}

/** Network supply */
/** Network supply in lovelace; null = the backend does not report the figure. */
export interface Supply {
  max: string;
  total: string | null;
  circulating: string | null;
  locked: string | null;
  treasury: string | null;
  reserves: string | null;
}

/** Network stake in lovelace; null = the backend does not report the figure. */
export interface Stake {
  live: string | null;
  active: string | null;
}

/** Network supply and stake */
export interface NetworkInformation {
  supply: Supply;
  stake: Stake;
}

/** Epoch information */
export interface EpochData {
  epoch: number;
  start_time: number;
  end_time: number;
  // null = the backend does not report the figure (the node's ledger state has no block statistics)
  first_block_time: number | null;
  last_block_time: number;
  block_count: number | null;
  tx_count: number | null;
  output: string | null;
  fees: string | null;
  active_stake: string | null;
}

/** Transaction metadata under one label */
export interface MetadataLabelTx {
  txHash: Hex;
  label: number | string;
  json?: JSONValue;
  incomplete?: boolean; // default false; true = the source may have left byte strings out of json
}

/** Stake account information */
export interface AccountData {
  stakeaddress: string;
  active: boolean;
  activeEpoch: number | null; // null = the backend does not report it for this account
  controlledAmount: string | null; // null = the backend does not report it for this account
  rewardsSum: string | null; // null = the backend does not report it for this account
  withdrawalsSum: string | null; // null = the backend does not report it for this account
  reservesSum: string | null; // null = the backend does not report it for this account
  treasurySum: string | null; // null = the backend does not report it for this account
  withdrawableAmount: string | null; // null = the backend does not report it for this account
  poolId: string | null;
  drepId: string | null;
  /** Bech32 addresses under the stake key, as the backend lists them; their UTxOs are read separately. */
  addresses: string[];
}

/** Pool information */
export interface PoolData {
  poolId: string;
  vrfKeyHash: string;
  /** Null when the source does not count blocks (Ogmios ledger state). */
  blocksMinted: number | null;
  /** Blocks minted in the current epoch; null when the backend has no such figure (Koios). */
  blocksEpoch: number | null;
  liveStake: string;
  /** Share of the total live stake; null when the backend has no such figure (Koios). */
  liveSize: number | null;
  /** Fraction of the ideal (saturated) pool size, NOT percent: 0.7542 = 75.42 %. Null when unknown. */
  liveSaturation: number | null;
  /** Null when the source cannot count delegators (Ogmios ledger state). */
  liveDelegators: number | null;
  /** Null when the source has no active stake (the node's live pool view). */
  activeStake: string | null;
  activeSize: number | null;
  pledge: string;
  margin: number;
  fixedCost: string;
  rewardAccount: string;
  /** URL of the metadata file as registered; null without one. */
  metadataUrl?: string | null;
  /** hex; blake2b-256 the registration names for that file */
  metadataHash?: string | null;
  /** From the metadata file; null while it is unknown or failed its checks. */
  name?: string | null;
  ticker?: string | null;
  homepage?: string | null;
  description?: string | null;
}

/** DRep information */
export interface DrepData {
  drepId: string;
  hex: string;
  amount: string;
  hasScript: boolean;
  lastActiveEpoch: number | null; // null = the source reports no last-activity epoch
  retired: boolean;
  expired: boolean;
  /** Registration deposit (lovelace); only set by sources that report it. */
  deposit?: string | null;
  /** Epoch the mandate runs out; only set by sources that report it. */
  expiresEpoch?: number | null;
  /** Stake credentials delegated to the DRep; only set by sources that report it. */
  delegatorCount?: number | null;
}

/** Normalized native-asset metadata and supply; fields a backend does not expose are null. */
export interface AssetInfo {
  unit: string;
  policyId: string;
  assetNameHex: string;
  assetName: string | null;          // UTF-8 when decodable
  fingerprint: string;
  totalSupply: string;                // BigInt-safe decimal string
  mintOrBurnCount: number;
  initialMintTxHash: string | null;
  initialMintTime: number | null;     // Unix seconds; null when the source has none
  onchainMetadata: JSONValue | null;  // CIP-25 on-chain metadata (any shape)
  registryName: string | null;
  registryTicker: string | null;
  registryDecimals: number | null;
  registryDescription: string | null;
  registryUrl: string | null;
  registryLogo: string | null;
}

/** One mint or burn event; `quantity` is absolute, the sign lives in `action`. */
export interface AssetHistoryEntry {
  unit: string;
  txHash: string;
  action: 'mint' | 'burn';
  quantity: string;                   // BigInt-safe decimal string; always positive
  blockTime: number | null;           // Unix seconds; null when the source has none
  blockHeight: number | null;
}

/** Current protocol parameters */
export type LedgerProtocolParameters = {
  network: string;     // mainnet | preprod | preview
  epoch: number;
  // --- Fees / Sizes ---
  minFeeA: number;       // txFeePerByte Mapping
  minFeeB: number;       // txFeeFixed Mapping
  maxBlockSize: number;
  maxTxSize: number;
  maxBlockHeaderSize: number;
  // --- Deposits / Pools ---
  keyDeposit: string;           // Lovelace
  poolDeposit: string;           // Lovelace
  eMax: number;              // poolRetireMaxEpoch Mapping
  nOpt: number;              // stakePoolTargetNum Mapping
  a0: number;      // poolPledgeInfluence Mapping
  rho: number;      // monetaryExpansion Mapping
  tau: number;      // treasuryCut Mapping
  minPoolCost: string;
  // --- Legacy / Misc ---
  decentralisationParam: number; // legacy / pre-conway
  extraEntropy: string | null;
  protocolMajorVer: number;
  protocolMinorVer: number;
  minUtxo: string;      // legacy
  nonce: string;
  // --- Plutus / Execution units ---
  costModels: string;        // JSON blob (map)
  priceMem: number | null;
  priceStep: number | null;
  maxTxExMem: string | null;
  maxTxExSteps: string | null;
  maxBlockExMem: string | null;
  maxBlockExSteps: string | null;
  // --- Babbage+ UTxO cost / Collateral ---
  maxValSize: string | null;
  collateralPercent: number | null;
  maxCollateralInputs: number | null;
  coinsPerUtxoSize: string | null;  // babbage+
  minFeeRefScriptCostPerByte: number | null; // lovelace per reference-script byte (conway); null when the source has none
  // --- Housekeeping ---
  fetchedAt: string;
  source: string;              // backend name, e.g. "koios"
}

/** Mint/burn action */
export type MintAction = {
  /** Asset unit to mint/burn (policyId + assetName) */
  assetUnit: string;
  /** Positive to mint, negative to burn */
  quantity: bigint;
  /** Optional integer redeemer, default 0 */
  redeemer?: number;
  // CBOR hex; optional; policy for this action, overrides mintingPolicyScript.
  // The assetUnit must carry this script's policyId.
  mintingPolicyScript?: string;
  /** BuildPlutusTransaction only: UTxO that carries the policy as reference script; exclusive with mintingPolicyScript. */
  referenceScript?: { txHash: string; outputIndex: number };
  // PlutusData JSON; default mintRedeemer; needs mintingPolicyScript or referenceScript.
  // Actions on one policy must agree, because the ledger has one redeemer per policy.
  redeemerJson?: JSONValue;
};

/** Plutus script execution for spending from a script address */
export type PlutusScriptExecution = {
  /** Validator script (CBOR hex) */
  validatorScript: string;
  /** The UTxO at the script address to consume */
  scriptUtxo: {
    txHash: string;
    outputIndex: number;
  };
  /** Redeemer data (JSON value that will be converted to PlutusData) */
  redeemer: JSONValue;
  /** Datum (JSON value), required for hash-based datums */
  datum?: JSONValue;
};

/** Parameters for building a transaction, with optional minting and Plutus execution */
export type TxBuildRequest = {
  network: 'mainnet' | 'preprod' | 'preview';
  senderAddress: string;
  recipientAddress: string;
  // OData Decimal(20,0) arrives as a string at runtime
  lovelaceAmount: string;
  changeAddress?: string;
  metadataJson?: JSONValue;
  /** Multi-asset amounts to send (optional) */
  assets?: Amount[];
  /** Mint/Burn actions (optional) */
  mintActions?: MintAction[];
  /** Minting policy script (CBOR hex, required if mintActions specified) */
  mintingPolicyScript?: string;
  /** Plutus script execution (optional) - for spending from script addresses */
  plutusScriptExecution?: PlutusScriptExecution;
  /** Inline datum to attach to the recipient output (optional) - for locking at script addresses */
  outputDatum?: JSONValue;
  /** PlutusData CBOR hex; optional; inline datum on the recipient output, written byte for byte. Excludes outputDatum. */
  outputDatumCbor?: string;
  /** Raise lovelaceAmount to the recipient output's min-ADA instead of rejecting the request. */
  ensureMinAda?: boolean;
  /** Required signers - Ed25519 key hashes (hex, 28 bytes each) */
  requiredSigners?: string[];
  /** Script parameters (PlutusData JSON array) applied to the script before building */
  scriptParams?: JSONValue[];
  /** Optional inline datum for minted token output (PlutusData JSON, parsed) */
  inlineDatum?: JSONValue;
  /** Optional custom redeemer for the minting policy (PlutusData JSON, parsed) */
  mintRedeemer?: JSONValue;
  /** When true, route output to enterprise script address derived from applied script hash */
  lockOnScript?: boolean;
  /** UTxOs that must be spent, such as one-shot minting seeds. Added before coin selection. */
  forceInputs?: Array<{ txHash: string; outputIndex: number }>;
  /** UTxOs the build must never spend: left out of coin selection and collateral. */
  protectInputs?: Array<{ txHash: string; outputIndex: number }>;
  /** CIP-31 reference inputs (read-only, not consumed), passed as readonlyRefInputs to Buildooor. */
  referenceInputs?: Array<{ txHash: string; outputIndex: number }>;
  /** Additional outputs after the primary recipient output, before change; each min-ADA checked. */
  extraOutputs?: Array<{
    address: string;
    lovelaceAmount: string;
    assets?: Array<{ unit: string; quantity: string }>;
    inlineDatum?: JSONValue;
    referenceScript?: string;
  }>;
  /** Plutus V3 validator CBOR hex attached as CIP-33 reference script on the recipient output; raises its min-ADA. */
  referenceScript?: string;
  /** Validity start in Posix ms (`invalidBefore`); builder default `now - 120_000` for script builds. */
  validityStartMs?: string;
  /** Validity end in Posix ms (`invalidAfter`, ledger TTL); builder default `now + 3_600_000`, at most 24 h ahead. */
  validityEndMs?: string;
};

/** Mint/burn build request: mintActions and mintingPolicyScript required */
export type TxBuildMintRequest = TxBuildRequest & {
  mintActions: MintAction[];
  mintingPolicyScript: string;
};

/** Plutus spend build request: plutusScriptExecution required */
export type TxBuildPlutusSpendRequest = TxBuildRequest & {
  plutusScriptExecution: PlutusScriptExecution;
};

/** One script UTxO spent by a BuildPlutusTransaction: an inline validator or a UTxO carrying the script. */
export type ScriptInput = {
  txHash: string;
  outputIndex: number;
  /** Validator CBOR hex (script params already applied); exclusive with referenceScript. */
  validatorScript?: string;
  /** UTxO that carries the validator as reference script; added as reference input. */
  referenceScript?: { txHash: string; outputIndex: number };
  /** Redeemer (PlutusData JSON); `__INPUT_IDX__` placeholders resolve against the final inputs. */
  redeemer: JSONValue;
  /** Redeemer as PlutusData CBOR hex; wins over `redeemer`, no placeholders. */
  redeemerCbor?: string;
  /** Datum preimage (PlutusData JSON) for a hash-datum UTxO; inline datums are read from the UTxO. */
  datum?: JSONValue;
  /** Datum preimage as PlutusData CBOR hex; wins over `datum`. */
  datumCbor?: string;
};

/** Output of a BuildPlutusTransaction, kept in the given order. */
export type PlutusTxOutput = NonNullable<TxBuildRequest['extraOutputs']>[number] & {
  /** Datum hash to lock the output with (hex); exclusive with inlineDatum. */
  datumHash?: string;
  /** Inline datum as PlutusData CBOR hex, taken byte for byte; exclusive with inlineDatum. */
  inlineDatumCbor?: string;
};

// Withdrawal for BuildPlutusTransaction. A staking script runs with the redeemer.
// Without a script the stake key signs.
export type WithdrawalInput = {
  /** Bech32 reward account (stake address). */
  rewardAddress: string;
  /** Withdrawn lovelace; 0 for the withdraw-zero pattern. */
  lovelace: string;
  /** Staking script CBOR hex (script params already applied); exclusive with referenceScript. */
  stakingScript?: string;
  /** UTxO that carries the staking script as reference script; added as reference input. */
  referenceScript?: { txHash: string; outputIndex: number };
  /** Redeemer (PlutusData JSON); `__INPUT_IDX__` placeholders resolve against the final inputs. */
  redeemer?: JSONValue;
  /** Redeemer as PlutusData CBOR hex; wins over `redeemer`, no placeholders. */
  redeemerCbor?: string;
};

// Stake certificate for BuildPlutusTransaction. From protocol version 12 both types carry the deposit and need
// the key's witness or the script. Before that, a registration without a script is the witness-free legacy form.
export type CertificateInput = {
  type: 'registerStake' | 'deregisterStake';
  /** Bech32 stake address of the credential. */
  stakeAddress: string;
  /** Deposit (lovelace) of the deposit forms; defaults to the protocol's stake deposit. */
  deposit?: string;
  stakingScript?: string;
  referenceScript?: { txHash: string; outputIndex: number };
  redeemer?: JSONValue;
  redeemerCbor?: string;
};

/** BuildPlutusTransaction: several script inputs, the outputs as given, change after them. */
export type TxBuildPlutusRequest = Pick<TxBuildRequest,
  'network' | 'senderAddress' | 'changeAddress' | 'requiredSigners' | 'forceInputs' | 'protectInputs'
  | 'referenceInputs' | 'mintActions' | 'validityStartMs' | 'validityEndMs'> & {
  scriptInputs: ScriptInput[];
  outputs: PlutusTxOutput[];
  /** Reward-account withdrawals, with or without a staking script. */
  withdrawals?: WithdrawalInput[];
  /** Stake-credential registrations and deregistrations. */
  certificates?: CertificateInput[];
};

/** Execution budget for Plutus scripts */
export type ExecutionBudget = {
  memory: number;
  cpu: number;
};

/** Ogmios validator descriptor: `purpose:index` (e.g. "spend:0") or `{ purpose, index }` depending on version */
export type ScriptValidator =
  | string
  | { purpose: string; index: number };

export type ScriptEvaluationResult = {
  validator: ScriptValidator;
  budget: ExecutionBudget;
};

/** Evaluates script execution units of an unsigned tx */
export type TxEvaluator = (unsignedTxCbor: string) => Promise<ScriptEvaluationResult[]>;

/** Context for building a transaction */
export type TxBuildContext = {
  utxos: UTxO[];
  protocolParameters: LedgerProtocolParameter;
  /** Optional evaluator for dynamic script execution unit calculation (requires Ogmios) */
  evaluateTransaction?: TxEvaluator;
  /** CIP-31 reference input UTxOs (read-only, not consumed). Resolved from referenceInputs refs. */
  referenceInputUtxos?: UTxO[];
};

/** Transaction build result */
export type TxBuildResult = {
  senderAddress?: string;
  network?: 'mainnet' | 'preprod' | 'preview';
  builderEngine?: string;
  unsignedTxCbor: string;
  txBodyHash: string;
  feeLovelace: string;
  sizeBytes?: number;
  inputs: Array<{ txHash: string; index: number; lovelace: string }>;
  outputs: Array<{ address: string; lovelace: string }>;
  metaDataCborHex?: string;
  /** Address the builder sent the change to: the request's changeAddress, else the sender. */
  changeAddress?: string;
  warnings: string[];
  /** Blake2b-224 hash of the script (= policy ID for minting), if a script was provided */
  scriptHash?: string;
  /** Blake2b-224 hash of the minting policy script (= policy ID), set in combined spend+mint transactions. */
  mintScriptHash?: string;
  /** Enterprise script address derived from applied script hash (bech32). Set when lockOnScript=true. */
  scriptAddress?: string;
  /** Number of forced inputs actually included in the built transaction (0 if forceInputs was not used). */
  forcedInputsUsed?: number;
  /** Number of CIP-31 reference inputs included in the built transaction (0 if referenceInputs was not used). */
  referenceInputsUsed?: number;
  /** Execution units stamped on each redeemer (script builds). */
  redeemers?: Array<{ tag: string; index: number; mem: string; steps: string }>;
  /** First slot in which the transaction is no longer valid (body key 3). */
  ttlSlot?: number;
};

/** Supported external signer types */
export enum ExternalSignerType {
  /** Cardano CLI - Reference implementation for signing */
  CARDANO_CLI = 'cardano-cli',
  /** Browser wallets (Nami, Eternl, Flint, etc.) */
  BROWSER_WALLET = 'browser-wallet',
  /** Hardware wallets (Ledger, Trezor) */
  HARDWARE_WALLET = 'hardware-wallet',
  /** Custom/Unknown signer */
  CUSTOM = 'custom',
  /** Hardware Security Module (server-side PKCS#11) */
  HSM = 'hsm',
}

/** Signing request status: the generated enum type of the model. */
export type { SigningStatus } from '../../@cds-models';

/** Instructions for external signers */
export interface SigningInstructions {
  /** Signer type hint (which tool/wallet to use) */
  signerTypeHint: ExternalSignerType;
  /** Human-readable message to display */
  message: string;
  /** Cardano network */
  network: string;
  /** CIP-30 signing request format (for browser wallets) */
  cip30SigningRequest?: {
    /** Transaction CBOR to sign */
    txCbor: string;
    /** Whether to include partial witnesses */
    partialSign: boolean;
  };
  /** Copy-pasteable cardano-cli signing recipe (for CLI/hardware signers) */
  cardanoCliCommand?: string;
}

/** Unsigned transaction payload returned by the Build actions for external signers */
export interface UnsignedTxExportPayload {
  /** Unique identifier for this signing request */
  signingRequestId: string;
  /** Deterministic reference ID linking to the build */
  buildId: string;
  /** Transaction body hash (the data to be signed) */
  txBodyHash: string;
  /** Unsigned transaction CBOR in hex format */
  unsignedTxCbor: string;
  /** Cardano network (mainnet | preprod | preview) */
  network: string;
  /** Timestamp when the request was created (ISO 8601) */
  createdAt: string;
  /** Timestamp when the request expires (ISO 8601) */
  expiresAt: string;
  /** Required signers (public key hashes) if known */
  requiredSigners?: string[];
  /** Signing instructions for the external signer */
  signingInstructions: SigningInstructions;
}

/** Signed transaction submission payload */
export interface SignedTxPayload {
  /** Original signing request ID */
  signingRequestId: string;
  /** Build ID from the original build */
  buildId: string;
  /** Signed transaction CBOR */
  signedTxCbor: string;
  /** Signer type used */
  signerType: ExternalSignerType;
  /** Optional: Signer identification (wallet name, etc.) */
  signerInfo?: string;
}

/** Signing workflow state */
export interface SigningWorkflowState {
  /** Current status of the signing workflow */
  status: SigningStatus;
  /** Signing request details */
  request: UnsignedTxExportPayload;
  /** Signed transaction (if available) */
  signedTxCbor?: string;
  /** Verification result (if verified) */
  verificationResult?: SignatureVerificationResult;
  /** Transaction hash after submission */
  txHash?: string;
  /** Error message if failed */
  errorMessage?: string;
  /** Timestamps for tracking */
  timestamps: {
    created: string;
    signed?: string;
    verified?: string;
    submitted?: string;
    failed?: string;
  };
}

/** Depth of a transaction in the chain. Depth 1 means it sits in the tip block. */
export interface TransactionConfirmations {
  txHash: string;
  /** null while the tx is not on chain. */
  blockHeight: number | null;
  tipHeight: number | null;
  /** 0 while the tx is not on chain. */
  confirmations: number;
}

/** Result of verifyTxWitnesses: every vkey signature checked against the body hash. */
export interface TxWitnessVerification {
  valid: boolean;
  /** null when the CBOR could not be read. */
  txBodyHash: string | null;
  /** blake2b-224 of each vkey whose signature verifies. */
  signerKeyHashes: string[];
  errors: string[];
}

/** Result of signature verification */
export interface SignatureVerificationResult {
  /** Whether the signature is valid */
  isValid: boolean;
  /** Transaction body hash from the signed transaction */
  txBodyHash: string;
  /** Number of witnesses (signatures) found */
  witnessCount: number;
  /** List of public key hashes that signed the transaction */
  signerKeyHashes: string[];
  /** Any warnings during verification */
  warnings: string[];
  /** Error message if verification failed */
  errorMessage?: string;
}

/** Options for signature verification */
export interface VerificationOptions {
  /** Expected transaction body hash (from the build) */
  expectedTxBodyHash?: string;
  /** Whether to require at least one signature */
  requireSignature?: boolean;
  /** List of required signer key hashes (public key hashes) */
  requiredSigners?: string[];
}

/** HSM configuration for PKCS#11 integration */
export interface HsmConfig {
  /** Whether HSM signing is enabled */
  enabled: boolean;
  /** Path to the PKCS#11 shared library (.so/.dll) */
  pkcs11Module: string;
  /** PKCS#11 slot index */
  slot: number;
  /** PKCS#11 user PIN */
  pin: string;
  /** Key identifier (hex string, e.g., "0x0001") */
  keyId?: string;
  /** Key label for CKA_LABEL lookup */
  keyLabel?: string;
  /** CDS role required for the HSM actions (SignWithHsm, SignAndSubmitWithHsm, GetHsmStatus) */
  requiresRole?: string;
}

/** HSM signing result */
export interface HsmSignResult {
  /** Ed25519 signature (64 bytes, hex) */
  signatureHex: string;
  /** Ed25519 public key (32 bytes, hex) */
  publicKeyHex: string;
  /** Public key hash (blake2b-224, 28 bytes, hex) */
  publicKeyHash: string;
}