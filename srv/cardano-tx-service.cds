using { CardanoNetwork, ResolvedOutcome } from '../db/types';
using {odatano.cardano as db} from '../db/schema';
using {
    Bech32,
    Lovelace
} from '../db/types';


// Transaction building and submission, separate from the read service.
@requires: 'Transact'
service CardanoTransactionService @(impl: './cardano-tx-service') {
    // ---------------------------------------------------------------------------
    // Entity Projections - Transaction Building & Submission
    // ---------------------------------------------------------------------------

    @readonly
    @title      : 'Transaction Builds'
    @description: 'Projection for Transaction Builds'
    entity TransactionBuilds            as projection on db.TransactionBuilds;

    @readonly
    @title      : 'Transaction Build Inputs'
    @description: 'Projection for Transaction Build Inputs'
    entity TransactionBuildInputs       as projection on db.TransactionBuildInputs;

    @readonly
    @title      : 'Transaction Build Outputs'
    @description: 'Projection for Transaction Build Outputs'
    entity TransactionBuildOutputs      as projection on db.TransactionBuildOutputs;

    @readonly
    @title      : 'Transaction Build Redeemers'
    @description: 'Projection for the redeemers of a script build with their execution units'
    entity TransactionBuildRedeemers    as projection on db.TransactionBuildRedeemers;

    @readonly
    @title      : 'Transaction Build Input Assets'
    @description: 'Projection for Transaction Build Input Assets'
    entity TransactionBuildInputAssets  as projection on db.TransactionBuildInputAssets;

    @readonly
    @title      : 'Transaction Build Output Assets'
    @description: 'Projection for Transaction Build Output Assets'
    entity TransactionBuildOutputAssets as projection on db.TransactionBuildOutputAssets;

    @readonly
    @title      : 'Transaction Submissions'
    @description: 'Projection for Transaction Submissions'
    entity TransactionSubmissions       as projection on db.TransactionSubmissions
        actions {
            @title      : 'Check Submission Status'
            @description: 'Mark a submitted transaction confirmed once it is 3 blocks deep (its own block included); otherwise it stays submitted'
            @odatano.agent: 'grant'
            action CheckSubmissionStatus() returns TransactionSubmissions;
        };

    @title      : 'Resolve Submission'
    @description: 'Settle an unresolved submission after reading the chain: confirmed when its transaction is on chain with passing scripts (it is then submitted, and CheckSubmissionStatus counts its depth), failed when it is not and can no longer land; failed is refused with 409 while the transaction is not expired and an input of it is unspent. txHash, when given, must be the submission transaction.'
    @requires   : 'Admin'
    @odatano.agent: 'operator'
    action ResolveSubmission(
        @title: 'Submission ID' submissionId : UUID not null,
        @title: 'Outcome' @assert.range outcome : ResolvedOutcome not null,
        @title: 'Transaction Hash' txHash : String(64),
        @title: 'Note' note : String(300)
    ) returns TransactionSubmissions;

    // Status flow: pending, then submitted by SubmitTransaction, then confirmed by CheckSubmissionStatus at 3 blocks deep.
    // A blockchain error moves pending or submitted to failed.
    annotate CardanoTransactionService.TransactionSubmissions with @flow.status: status actions {
        CheckSubmissionStatus                                      @from       : [ #submitted];
    };

    @readonly
    @title      : 'Transaction Submission Errors'
    @description: 'Projection for Transaction Submission Errors'
    entity TransactionSubmissionErrors  as projection on db.TransactionSubmissionErrors;

    @readonly
    @title      : 'Address Transaction Builds'
    @description: 'Transaction builds of an address, ordered by build id'
    entity AddressTransactionBuilds     as projection on db.AddressTransactionBuilds;

    // ---------------------------------------------------------------------------
    // Transaction Building Actions
    // ---------------------------------------------------------------------------

    @title      : 'Build Simple ADA Transaction'
    @description: 'Build a simple ADA transfer transaction from sender to recipient with specified amount and change address'
    @odatano.agent: 'grant'
    action BuildSimpleAdaTransaction(
                                     @title: 'Sender Address'
                                     @description: 'The Bech32 encoded address of the sender'
                                     senderAddress: Bech32,
                                     @title: 'Recipient Address'
                                     @description: 'The Bech32 encoded address of the recipient'
                                     recipientAddress: Bech32,
                                     @title: 'Lovelace Amount'
                                     @description: 'The amount of ADA to send in lovelace'
                                     lovelaceAmount: Lovelace,
                                     @title: 'Change Address'
                                     @description: 'The Bech32 encoded address for returning change - defaults to sender address if not specified'
                                     changeAddress: Bech32,
                                     @title: 'Output Datum JSON'
                                     @description: 'Optional inline datum to attach to the recipient output (JSON, cardano-cli DetailedSchema format). Required when sending to a script address.'
                                     outputDatumJson: String,
                                     @title: 'Output Datum CBOR'
                                     @description: 'Optional inline datum for the recipient output as PlutusData CBOR hex, written byte for byte. Use instead of outputDatumJson when the datum bytes must match exactly.'
                                     outputDatumCbor: String,
                                     @title: 'Ensure Min-ADA'
                                     @description: 'Optional. When true, a lovelaceAmount below the recipient output min-ADA is raised to it; otherwise such a request is rejected with the required amount.'
                                     ensureMinAda: Boolean,
                                     @title: 'Assets JSON'
                                     @description: 'Optional JSON array of native assets to include in the output ([{"unit":"policyId+assetName","quantity":"amount"}]). Use when locking tokens at a script address.'
                                     assetsJson: String,
                                     @title: 'Force Inputs JSON'
                                     @description: 'Optional JSON array of {txHash, outputIndex} UTxOs that MUST be consumed as inputs. Added before coin selection. Use for one-shot minting seeds, token-carrying UTxOs, or deterministic input control.'
                                     forceInputsJson: String,
                                     @title: 'Protect Inputs JSON'
                                     @description: 'Optional JSON array of {txHash, outputIndex} UTxOs of the sender that must never be spent: left out of coin selection and collateral.'
                                     protectInputsJson: String,
                                     @title: 'Validator Script'
                                     @description: 'Optional Plutus validator CBOR hex. Required when lockOnScript=true. Used only to derive the target script address; the script itself is not attached to the transaction.'
                                     validatorScript: String,
                                     @title: 'Script Parameters JSON'
                                     @description: 'Optional JSON array of PlutusData parameters to apply to validatorScript before deriving the script address. For parameterized validators.'
                                     scriptParamsJson: String,
                                     @title: 'Lock on Script Address'
                                     @description: 'When true, validatorScript is required. Derives the enterprise script address from the (optionally param-applied) script and routes the output there instead of recipientAddress. Returns scriptAddress and scriptHash in the response.'
                                     lockOnScript: Boolean,
                                     @title: 'Reference Script Hex'
                                     @description: 'Optional Plutus V3 validator CBOR hex to attach as referenceScript on the primary recipient output (CIP-33 reference script deploy). Significantly increases the output min-ADA; lovelaceAmount must cover the inflated requirement.'
                                     referenceScriptHex: String,
                                     @title: 'Validity Start (Posix ms)'
                                     @description: 'Optional. Validity-interval start in Posix milliseconds. No start is set when omitted.'
                                     validityStartMs: String,
                                     @title: 'Validity End (Posix ms)'
                                     @description: 'Optional. Validity-interval end in Posix milliseconds. Defaults to now + 3 600 000 ms, or to validityStartMs + 3 600 000 ms when that start lies in the future. At most 24 hours ahead, else 400.'
                                     validityEndMs: String)   returns TransactionBuilds;

    @title      : 'Build Transaction with Metadata'
    @description: 'Build a transaction with custom metadata from sender to recipient with specified amount and change address. The transaction expires one hour after the build.'
    @odatano.agent: 'grant'
    action BuildTransactionWithMetadata(
                                        @title: 'Sender Address'
                                        @description: 'The Bech32 encoded address of the sender'
                                        senderAddress: Bech32,
                                        @title: 'Recipient Address'
                                        @description: 'The Bech32 encoded address of the recipient'
                                        recipientAddress: Bech32,
                                        @title: 'Lovelace Amount'
                                        @description: 'The amount of ADA to send in lovelace'
                                        lovelaceAmount: Lovelace,
                                        @title: 'Change Address'
                                        @description: 'The Bech32 encoded address for returning change -defaults to sender address if not specified'
                                        changeAddress: Bech32,
                                        @title: 'Metadata JSON'
                                        @description: 'The JSON representation of the transaction metadata as string'
                                        metadataJson: String) returns TransactionBuilds;

    @title      : 'Build Multi-Asset Transaction'
    @description: 'Build a transaction to send native assets (tokens) along with ADA'
    @odatano.agent: 'grant'
    action BuildMultiAssetTransaction(
                                      @title: 'Sender Address'
                                      @description: 'The Bech32 encoded address of the sender'
                                      senderAddress: Bech32,
                                      @title: 'Recipient Address'
                                      @description: 'The Bech32 encoded address of the recipient'
                                      recipientAddress: Bech32,
                                      @title: 'Lovelace Amount'
                                      @description: 'The amount of ADA to send in lovelace'
                                      lovelaceAmount: Lovelace,
                                      @title: 'Assets JSON'
                                      @description: 'JSON array of assets to send (format: [{"unit":"policyId+assetName","quantity":"amount"}])'
                                      assetsJson: String,
                                      @title: 'Change Address'
                                      @description: 'The Bech32 encoded address for returning change -defaults to sender address if not specified'
                                      changeAddress: Bech32,
                                      @title: 'Output Datum JSON'
                                      @description: 'Optional inline datum to attach to the recipient output (JSON, DetailedSchema). Required when sending to a script address.'
                                      outputDatumJson: String,
                                      @title: 'Output Datum CBOR'
                                      @description: 'Optional inline datum for the recipient output as PlutusData CBOR hex, written byte for byte. Use instead of outputDatumJson when the datum bytes must match exactly.'
                                      outputDatumCbor: String,
                                      @title: 'Ensure Min-ADA'
                                      @description: 'Optional. When true, a lovelaceAmount below the recipient output min-ADA is raised to it; otherwise such a request is rejected with the required amount.'
                                      ensureMinAda: Boolean,
                                      @title: 'Reference Script Hex'
                                      @description: 'Optional Plutus V3 validator CBOR hex to attach as referenceScript on the primary recipient output (CIP-33 reference script deploy). Significantly increases the output min-ADA; lovelaceAmount must cover the inflated requirement.'
                                      referenceScriptHex: String,
                                      @title: 'Validity Start (Posix ms)'
                                      @description: 'Optional. Validity-interval start in Posix milliseconds. No start is set when omitted.'
                                      validityStartMs: String,
                                      @title: 'Validity End (Posix ms)'
                                      @description: 'Optional. Validity-interval end in Posix milliseconds. Defaults to now + 3 600 000 ms, or to validityStartMs + 3 600 000 ms when that start lies in the future. At most 24 hours ahead, else 400.'
                                      validityEndMs: String)  returns TransactionBuilds;

    @title      : 'Build Minting Transaction'
    @description: 'Build a transaction to mint or burn native assets'
    @odatano.agent: 'grant'
    action BuildMintTransaction(
                                @title: 'Sender Address'
                                @description: 'The Bech32 encoded address of the sender (pays fees)'
                                senderAddress: Bech32,
                                @title: 'Recipient Address'
                                @description: 'The Bech32 encoded address to receive minted assets'
                                recipientAddress: Bech32,
                                @title: 'Lovelace Amount'
                                @description: 'The amount of ADA to send with minted assets in lovelace'
                                lovelaceAmount: Lovelace,
                                @title: 'Mint Actions JSON'
                                @description: 'JSON array of mint/burn actions (format: [{"assetUnit":"policyId+assetName","quantity":"amount"}]). Multi-policy mints: each action may additionally carry its own "mintingPolicyScript" (CBOR hex, pre-applied) and "redeemerJson" (JSON-encoded PlutusData string), overriding the top-level policy/redeemer for that action. Actions resolving to the same policy must agree on their redeemer (the ledger carries one redeemer per policy).'
                                mintActionsJson: String,
                                @title: 'Minting Policy Script'
                                @description: 'The minting policy script in CBOR hex format. Actions without a per-action mintingPolicyScript mint under this script.'
                                mintingPolicyScript: String,
                                @title: 'Change Address'
                                @description: 'The Bech32 encoded address for returning change -defaults to sender address if not specified'
                                changeAddress: Bech32,
                                @title: 'Required Signers JSON'
                                @description: 'Optional JSON array of Ed25519 key hashes (hex, 28 bytes each) that must sign the transaction. Required for Plutus validators checking extra_signatories.'
                                requiredSignersJson: String,
                                @title: 'Script Parameters JSON'
                                @description: 'Optional JSON array of PlutusData parameters to apply to the minting policy script before building. For parameterized validators.'
                                scriptParamsJson: String,
                                @title: 'Output Inline Datum JSON'
                                @description: 'Optional PlutusData JSON to attach as inline datum on the recipient output. Used when minted tokens must carry on-chain state.'
                                inlineDatumJson: String,
                                @title: 'Mint Redeemer JSON'
                                @description: 'Optional PlutusData JSON for the minting policy redeemer. Defaults to integer 0 if not specified.'
                                mintRedeemerJson: String,
                                @title: 'Lock on Script Address'
                                @description: 'When true and scriptParamsJson is provided, routes the output to the enterprise script address derived from the applied script hash instead of recipientAddress. Returns scriptAddress in the response.'
                                lockOnScript: Boolean,
                                @title: 'Force Inputs JSON'
                                @description: 'Optional JSON array of {txHash, outputIndex} UTxOs that MUST be consumed as inputs. Added before coin selection. Use for one-shot minting seeds, token-carrying UTxOs, or deterministic input control.'
                                forceInputsJson: String,
                                @title: 'Protect Inputs JSON'
                                @description: 'Optional JSON array of {txHash, outputIndex} UTxOs of the sender that must never be spent: left out of coin selection and collateral.'
                                protectInputsJson: String,
                                @title: 'Reference Inputs JSON'
                                @description: 'Optional JSON array of {txHash, outputIndex} UTxOs to include as CIP-31 reference inputs (read-only, not consumed). Use for oracle feeds, shared config UTxOs, or script reference UTxOs.'
                                referenceInputsJson: String,
                                @title: 'Extra Outputs JSON'
                                @description: 'Optional JSON array of additional outputs [{address, lovelaceAmount, assets?, inlineDatumJson?, referenceScriptHex?}] appended after the primary recipient output. When present, the extra outputs carry the minted assets (declare each minted unit in an entry''s assets) and the primary output stays ADA-only. This places each minted token on its own output with its own inline datum (e.g. datum-bound predicate tokens). Each entry is independently min-ADA checked.'
                                extraOutputsJson: String,
                                @title: 'Metadata JSON'
                                @description: 'Optional transaction metadata as JSON (CIP-20 / label-674 etc.). Object keyed by numeric label string. Attached as auxiliary_data to the mint tx so chain-watchers can correlate off-chain context (receipt IDs, free-form notes).'
                                metadataJson: String,
                                @title: 'Reference Script Hex'
                                @description: 'Optional Plutus V3 validator CBOR hex to attach as referenceScript on the primary recipient output (CIP-33 reference script deploy). Significantly increases the output min-ADA; lovelaceAmount must cover the inflated requirement.'
                                referenceScriptHex: String,
                                @title: 'Validity Start (Posix ms)'
                                @description: 'Optional. Sets the transaction validity-interval start in Posix milliseconds. Required finite value for Plutus validators that call expect Finite(lower) on tx.validity_range.lower_bound. Defaults to now − 120 000 ms when omitted.'
                                validityStartMs: String,
                                @title: 'Validity End (Posix ms)'
                                @description: 'Optional. Sets the transaction validity-interval end in Posix milliseconds. Required finite value for Plutus validators that call expect Finite(upper) on tx.validity_range.upper_bound. Defaults to now + 3 600 000 ms, or to validityStartMs + 3 600 000 ms when that start lies in the future. At most 24 hours ahead, else 400.'
                                validityEndMs: String)        returns TransactionBuilds;

    @title      : 'Get Build Details'
    @description: 'Retrieve transaction build details using the Build Id'
    @odatano.agent: 'read'
    action GetBuildDetails(
                           @title: 'Build Id'
                           @description: 'The unique identifier of the transaction build'
                           buildId: UUID)                     returns TransactionBuilds;

    @title      : 'Submit Transaction'
    @description: 'Submit a transaction to the Cardano network using a build ID and signed CBOR'
    @odatano.agent: 'grant'
    action SubmitTransaction(
                             @title: 'Build Id'
                             @description: 'The unique identifier of the transaction build'
                             buildId: UUID,
                             @title: 'Signed Transaction CBOR'
                             @description: 'The signed transaction, or the witness set a CIP-30 wallet returns from signTx; a witness set is added to the build transaction'
                             signedTxCbor: String)            returns TransactionSubmissions;

    @title      : 'Submit Signed Transaction'
    @description: 'Submit a signed transaction to the Cardano network'
    @odatano.agent: 'grant'
    action SubmitSignedTransaction(
                                   @title: 'Signed Transaction CBOR'
                                   @description: 'The CBOR of the signed transaction'
                                   signedTxCbor: String,
                                   @title: 'Network'
                                   @description: 'Optional network check (mainnet, preview, preprod); must match the configured network'
                                   @assert.range
                                   network: CardanoNetwork) returns TransactionSubmissions;

    @title      : 'Build Plutus Spend Transaction'
    @description: 'Build a transaction to spend a UTxO locked at a Plutus script address'
    @odatano.agent: 'grant'
    action BuildPlutusSpendTransaction(
                                       @title: 'Sender Address'
                                       @description: 'The Bech32 encoded address of the sender (pays fees)'
                                       senderAddress: Bech32,
                                       @title: 'Recipient Address'
                                       @description: 'The Bech32 encoded address to receive the unlocked funds'
                                       recipientAddress: Bech32,
                                       @title: 'Lovelace Amount'
                                       @description: 'The amount of ADA to send to the recipient in lovelace'
                                       lovelaceAmount: Lovelace,
                                       @title: 'Validator Script'
                                       @description: 'The Plutus validator script in CBOR hex format'
                                       validatorScript: String,
                                       @title: 'Script UTxO Transaction Hash'
                                       @description: 'The transaction hash of the UTxO locked at the script address (64-char hex)'
                                       scriptTxHash: String,
                                       @title: 'Script UTxO Output Index'
                                       @description: 'The output index of the UTxO locked at the script address'
                                       scriptOutputIndex: Integer,
                                       @title: 'Redeemer JSON'
                                       @description: 'The redeemer data as JSON string (will be converted to PlutusData)'
                                       redeemerJson: String,
                                       @title: 'Datum JSON'
                                       @description: 'The datum data as JSON string (optional, for hash-based datums)'
                                       datumJson: String,
                                       @title: 'Change Address'
                                       @description: 'The Bech32 encoded address for returning change - defaults to sender address if not specified'
                                       changeAddress: Bech32,
                                       @title: 'Required Signers JSON'
                                       @description: 'Optional JSON array of Ed25519 key hashes (hex, 28 bytes each) that must sign the transaction. Required for Plutus validators checking extra_signatories.'
                                       requiredSignersJson: String,
                                       @title: 'Script Parameters JSON'
                                       @description: 'Optional JSON array of PlutusData parameters to apply to the validator script before building. For parameterized validators.'
                                       scriptParamsJson: String,
                                       @title: 'Output Inline Datum JSON'
                                       @description: 'Optional PlutusData JSON to attach as inline datum on the recipient output. Used for state-machine validators that require continuing output datum.'
                                       inlineDatumJson: String,
                                       @title: 'Lock on Script Address'
                                       @description: 'When true and scriptParamsJson is provided, routes the output to the enterprise script address derived from the applied script hash instead of recipientAddress. Returns scriptAddress in the response.'
                                       lockOnScript: Boolean,
                                       @title: 'Force Inputs JSON'
                                       @description: 'Optional JSON array of {txHash, outputIndex} UTxOs that MUST be consumed as inputs. Added before coin selection. Use for one-shot minting seeds, token-carrying UTxOs, or deterministic input control.'
                                       forceInputsJson: String,
                                       @title: 'Protect Inputs JSON'
                                       @description: 'Optional JSON array of {txHash, outputIndex} UTxOs of the sender that must never be spent: left out of coin selection and collateral.'
                                       protectInputsJson: String,
                                       @title: 'Extra Outputs JSON'
                                       @description: 'Optional JSON array of additional outputs appended after the primary recipient output, before change. Each entry: {address, lovelaceAmount, assets?: [{unit, quantity}], inlineDatumJson?, referenceScriptHex?}. Use for multi-output state-machine transitions (counter updates + batch NFT outputs) or per-output CIP-33 ref-script deploy. Each extra output is independently min-ADA checked.'
                                       extraOutputsJson: String,
                                       @title: 'Mint Actions JSON'
                                       @description: 'Optional JSON array of mint/burn actions ([{"assetUnit", "quantity"}]). When provided, triggers a combined spend+mint transaction in a single atomic step. Required together with mintingPolicyScript.'
                                       mintActionsJson: String,
                                       @title: 'Minting Policy Script'
                                       @description: 'Optional Plutus minting policy CBOR hex. Required when mintActionsJson is provided. If byte-equal to validatorScript, scriptParamsJson is applied to it as well (multi-purpose script).'
                                       mintingPolicyScript: String,
                                       @title: 'Mint Redeemer JSON'
                                       @description: 'Optional PlutusData JSON for the minting policy redeemer. Defaults to integer 0 if not specified. Supports __INPUT_IDX:txHash#n__ placeholders (Buildooor only).'
                                       mintRedeemerJson: String,
                                       @title: 'Reference Inputs JSON'
                                       @description: 'Optional JSON array of {txHash, outputIndex} UTxOs to include as CIP-31 reference inputs (read-only, not consumed). Use for oracle feeds, shared config UTxOs, or script reference UTxOs.'
                                       referenceInputsJson: String,
                                       @title: 'Reference Script Hex'
                                       @description: 'Optional Plutus V3 validator CBOR hex to attach as referenceScript on the primary recipient output (CIP-33 reference script deploy). Combines with the spend in one atomic tx. Significantly increases the output min-ADA; lovelaceAmount must cover the inflated requirement.'
                                       referenceScriptHex: String,
                                       @title: 'Validity Start (Posix ms)'
                                       @description: 'Optional. Sets the transaction validity-interval start in Posix milliseconds. Required finite value for Plutus validators that call expect Finite(lower) on tx.validity_range.lower_bound. Defaults to now − 120 000 ms when omitted.'
                                       validityStartMs: String,
                                       @title: 'Validity End (Posix ms)'
                                       @description: 'Optional. Sets the transaction validity-interval end in Posix milliseconds. Required finite value for Plutus validators that call expect Finite(upper) on tx.validity_range.upper_bound. Defaults to now + 3 600 000 ms, or to validityStartMs + 3 600 000 ms when that start lies in the future. At most 24 hours ahead, else 400.'
                                       validityEndMs: String) returns TransactionBuilds;

    @title      : 'Build Plutus Transaction'
    @description: 'Spend script UTxOs, each with its own redeemer (inline validator or a reference-script UTxO), mint, withdraw and certify in one transaction; script inputs are optional, so a mint or a withdraw-zero alone works. Collateral is added only when a script runs. The outputs are built exactly in the given order, change comes after them. The execution units of every redeemer are returned under redeemers.'
    @odatano.agent: 'grant'
    action BuildPlutusTransaction(
                                  @title: 'Sender Address'
                                  @description: 'Pays the fee, funds the rest and provides the ADA-only collateral'
                                  senderAddress: Bech32,
                                  @title: 'Change Address'
                                  @description: 'Receives the change; defaults to senderAddress'
                                  changeAddress: Bech32,
                                  @title: 'Script Inputs JSON'
                                  @description: 'Optional JSON array, 0..16 entries: {txHash, outputIndex, validatorScript (CBOR hex) | referenceScript: {txHash, outputIndex}, scriptParamsJson?, redeemerJson | redeemerCbor, datumJson | datumCbor (hash datums only)}. The *Cbor forms take PlutusData CBOR hex byte for byte. In any redeemer or datum JSON, __INPUT_IDX:<txHash>#<n>__ resolves to the index in the final sorted inputs, __REF_IDX:<txHash>#<n>__ to the index in the sorted reference inputs (reference-script UTxOs included) and __WDRL_IDX:<credential hash>__ to the index in the withdrawals in ledger order.'
                                  scriptInputsJson: String,
                                  @title: 'Outputs JSON'
                                  @description: 'Required JSON array of outputs in this order: {address, lovelaceAmount, assets?: [{unit, quantity}], inlineDatumJson? | inlineDatumCbor? | datumHash?, referenceScriptHex?}. Each is min-ADA checked; change is appended after them and never merged into one.'
                                  outputsJson: String,
                                  @title: 'Reference Inputs JSON'
                                  @description: 'Optional JSON array of {txHash, outputIndex} read-only reference inputs; reference-script UTxOs of scriptInputsJson are added automatically.'
                                  referenceInputsJson: String,
                                  @title: 'Force Inputs JSON'
                                  @description: 'Optional JSON array of {txHash, outputIndex} UTxOs that must be consumed. A UTxO of another key address needs that address''s payment key hash in requiredSignersJson, and every unit it brings must be spent by outputsJson (nothing of it goes to the change); it is never collateral.'
                                  forceInputsJson: String,
                                  @title: 'Protect Inputs JSON'
                                  @description: 'Optional JSON array of {txHash, outputIndex} UTxOs of the sender that must never be spent: left out of coin selection and collateral.'
                                  protectInputsJson: String,
                                  @title: 'Withdrawals JSON'
                                  @description: 'Optional JSON array, 1..16 entries: {rewardAddress, lovelace (0 allowed), stakingScript (CBOR hex) | referenceScript: {txHash, outputIndex}, scriptParamsJson?, redeemerJson | redeemerCbor}. With a script the withdrawal runs it under the Reward purpose (withdraw-zero pattern), without one the stake key signs. The reward account must be registered on chain.'
                                  withdrawalsJson: String,
                                  @title: 'Certificates JSON'
                                  @description: 'Optional JSON array, 1..16 entries: {type: registerStake | deregisterStake, stakeAddress, deposit?, stakingScript (CBOR hex) | referenceScript: {txHash, outputIndex}, scriptParamsJson?, redeemerJson | redeemerCbor}. From protocol version 12 every certificate carries the deposit: a key credential needs the witness of its stake key, a script credential its script, which runs under the Certifying purpose. Before that, a registration without a script needs no witness (key or script credential), and a deregistration needs the key''s witness or the script. deposit defaults to the stake deposit of the protocol parameters. The deposit is balanced by the builder.'
                                  certificatesJson: String,
                                  @title: 'Required Signers JSON'
                                  @description: 'Optional JSON array of Ed25519 key hashes (hex, 28 bytes each) that must sign the transaction.'
                                  requiredSignersJson: String,
                                  @title: 'Mint Actions JSON'
                                  @description: 'Optional JSON array of [{assetUnit, quantity, mintingPolicyScript | referenceScript: {txHash, outputIndex}, redeemerJson?}]; every action names its own policy. With referenceScript the assetUnit is policyId+assetName and the policy id must be the hash of that script. Minted assets go where outputsJson puts them.'
                                  mintActionsJson: String,
                                  @title: 'Validity Start (Posix ms)'
                                  @description: 'Optional validity-interval start in Posix milliseconds; defaults to now - 120 000 ms.'
                                  validityStartMs: String,
                                  @title: 'Validity End (Posix ms)'
                                  @description: 'Optional validity-interval end in Posix milliseconds; defaults to now + 3 600 000 ms, or to validityStartMs + 3 600 000 ms when that start lies in the future. At most 24 hours ahead, else 400.'
                                  validityEndMs: String) returns TransactionBuilds;

    @title      : 'Set Collateral'
    @description: 'Ensure a dedicated ADA-only collateral UTxO exists for Plutus transactions. Checks if the address has an ADA-only UTxO of at least 5 ADA without a reference script, and a second UTxO. If not, builds a self-send transaction to create a 5 ADA collateral UTxO.'
    @odatano.agent: 'grant'
    action SetCollateral(
                         @title: 'Address'
                         @description: 'The Bech32 encoded address to check and set up collateral for'
                         address: Bech32)                     returns TransactionBuilds;

    @title      : 'Address Transaction Builds'
    @description: 'Projection for retrieving transaction builds by address'
    @odatano.agent: 'read'
    action GetTransactionBuildsByAddress(
                                         @title: 'Bech32 Address'
                                         @description: 'The Bech32 encoded address to retrieve transaction builds for'
                                         address: Bech32,
                                         @title: 'Limit'
                                         @description: 'Maximum number of rows (default 1000, at most 5000)'
                                         @assert.range: [1, 5000]
                                         limit: Integer,
                                         @title: 'Skip'
                                         @description: 'Number of rows to skip (default 0)'
                                         @assert.range: [0, _]
                                         skip: Integer)     returns array of AddressTransactionBuilds;

    @title      : 'Derive Script Address'
    @description: 'Utility: Apply optional PlutusData parameters to a validator script and return its enterprise script address (bech32) and script hash (28-byte hex). Pure derivation, no transaction built, no blockchain call.'
    @odatano.agent: 'read'
    action DeriveScriptAddress(
                               @title: 'Validator Script'
                               @description: 'The Plutus validator script in CBOR hex format'
                               validatorScript: String,
                               @title: 'Script Parameters JSON'
                               @description: 'Optional JSON array of PlutusData parameters to apply to the script before hashing. For parameterized validators.'
                               scriptParamsJson: String,
                               @title: 'Network'
                               @description: 'Optional network override (mainnet, preview, preprod). Defaults to the configured network.'
                               @assert.range
                               network: CardanoNetwork)    returns {
        scriptAddress : String(120);
        scriptHash    : String(56);
    };

    @title      : 'Extract Payment Key Hash'
    @description: 'Utility: Decode a Bech32 Cardano address and return its 28-byte payment credential hash (hex). Pure bech32 decoding, no blockchain call. Use to obtain the key hash for requiredSignersJson on Plutus actions.'
    @odatano.agent: 'read'
    action ExtractPaymentKeyHash(
                                 @title: 'Address'
                                 @description: 'The Bech32 encoded Cardano address (addr / addr_test)'
                                 address: Bech32)             returns {
        paymentKeyHash : String(56);
    };

}
