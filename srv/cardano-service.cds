using {odatano.cardano as db} from '../db/schema';
using { Blake2b256, Bech32, AssetUnit, ParsedTransaction, TransactionConfirmations } from '../db/types';

// Read queries for Cardano chain data. Every operation needs an authenticated user;
// per-address ownership is not checked (docs/guides/SECURITY_GUIDE.md).
@requires: 'Read'
@path: '/odata/v4/cardano'
service CardanoODataService @(impl: './cardano-service') {

    // ---------------------------------------------------------------------------
    // Entity Projections
    // ---------------------------------------------------------------------------

    @readonly
    @title      : 'Network Information'
    @description: 'Projection for Network Information'
    entity NetworkInformation       as projection on db.NetworkInformation;

    @readonly
    @title      : 'Blocks'
    @description: 'Projection for Blocks'
    // withdrawalsReported is bookkeeping of the crawl, not chain data
    entity Blocks                   as projection on db.Blocks excluding { withdrawalsReported };

    @readonly
    @title      : 'Epochs'
    @description: 'Projection for Epochs'
    entity Epochs                   as projection on db.Epochs;

    @readonly
    @title      : 'Pools'
    @description: 'Projection for Pools'
    entity Pools                    as projection on db.Pools;

    @readonly
    @title      : 'Dreps'
    @description: 'Projection for Dreps'
    entity Dreps                    as projection on db.Dreps;

    @readonly
    @title      : 'Pool Epoch Snapshots'
    @description: 'Projection for per-epoch stake-pool snapshots written by the chain crawler'
    entity PoolEpochSnapshots       as projection on db.PoolEpochSnapshots;

    @readonly
    @title      : 'DRep Epoch Snapshots'
    @description: 'Projection for per-epoch DRep snapshots written by the chain crawler'
    entity DrepEpochSnapshots       as projection on db.DrepEpochSnapshots;

    @readonly
    @title      : 'Epoch Ledger Snapshots'
    @description: 'Projection for per-epoch network ledger figures written by the chain crawler'
    entity EpochLedgerSnapshots     as projection on db.EpochLedgerSnapshots;

    @readonly
    @title      : 'Epoch Parameters'
    @description: 'Projection for the epoch nonce and maximum transaction size per epoch'
    entity EpochParameters          as projection on db.EpochParameters;

    @readonly
    @title      : 'Epoch Stake Distributions'
    @description: 'Projection for the stake distribution an epoch uses, one row per epoch'
    entity EpochStakeDistributions  as projection on db.EpochStakeDistributions;

    @readonly
    @title      : 'Epoch Pool Stakes'
    @description: 'Projection for the stake per pool in the distribution of an epoch'
    entity EpochPoolStakes          as projection on db.EpochPoolStakes;

    @readonly
    @title      : 'Account Epoch Snapshots'
    @description: 'Projection for per-epoch reward account snapshots written by the chain crawler'
    entity AccountEpochSnapshots    as projection on db.AccountEpochSnapshots;

    @readonly
    @title      : 'Assets'
    @description: 'Projection for Native-Asset Information'
    // firstSeenSlot is bookkeeping of the crawl, not chain data
    entity Assets                   as projection on db.Assets excluding { firstSeenSlot };

    @readonly
    @title      : 'Asset History'
    @description: 'Projection for Native-Asset Mint/Burn History'
    entity AssetHistory             as projection on db.AssetHistory;

    @readonly
    @title      : 'Transactions'
    @description: 'Projection for Transactions'
    entity Transactions             as projection on db.Transactions;

    @readonly
    @title      : 'Transaction Inputs'
    @description: 'Projection for Transaction Inputs'
    entity TransactionInputs        as projection on db.TransactionInputs;

    @readonly
    @title      : 'Transaction Outputs'
    @description: 'Projection for Transaction Outputs'
    entity TransactionOutputs       as projection on db.TransactionOutputs;

    @readonly
    @title      : 'Transaction Input Assets'
    @description: 'Projection for Transaction Input Assets'
    entity TransactionInputAssets   as
        select from db.TransactionInputAssets
        mixin {
            input : Association to TransactionInputs
                        on  input.txSeq      = $projection.input_txSeq
                        and input.inputIndex = $projection.input_inputIndex;
        }
        into {
            *,
            input
        };

    @readonly
    @title      : 'Transaction Output Assets'
    @description: 'Projection for Transaction Output Assets'
    entity TransactionOutputAssets  as projection on db.TransactionOutputAssets;

    @readonly
    @title      : 'Transaction Certificates'
    @description: 'Projection for Transaction Certificates (crawler-fed, crawler.certificates)'
    entity TransactionCertificates  as projection on db.TransactionCertificates;

    @readonly
    @title      : 'Transaction Withdrawals'
    @description: 'Projection for Transaction Withdrawals (crawler-fed, crawler.certificates)'
    entity TransactionWithdrawals   as projection on db.TransactionWithdrawals;

    @readonly
    @title      : 'Transaction Credits'
    @description: 'Projection for Transaction Credits (crawler-fed, crawler.certificates)'
    entity TransactionCredits       as projection on db.TransactionCredits;

    @readonly
    @title      : 'Transaction Redeemers'
    @description: 'Projection for Transaction Redeemers (crawler-fed, Ogmios chain-sync)'
    entity TransactionRedeemers     as projection on db.TransactionRedeemers;

    @readonly
    @title      : 'Transaction Datums'
    @description: 'Projection for Transaction Datums (crawler-fed, Ogmios chain-sync): witness-set datums byte for byte'
    entity TransactionDatums        as projection on db.TransactionDatums;

    @readonly
    @title      : 'Ledger UTxOs'
    @description: 'Crawler-maintained UTxO set (crawler.utxoSet); unspent while spentTxHash is null'
    entity LedgerUTxOs              as projection on db.LedgerUTxOs;

    @readonly
    @title      : 'Ledger UTxO Assets'
    @description: 'Native assets of a LedgerUTxOs row'
    entity LedgerUTxOAssets         as projection on db.LedgerUTxOAssets;

    @readonly
    @title      : 'Ledger Addresses'
    @description: 'Per-address balances from the crawler-maintained UTxO set (crawler.utxoSet)'
    entity LedgerAddresses          as projection on db.LedgerAddresses;

    @readonly
    @title      : 'Ledger Address Assets'
    @description: 'Native-asset balances per address (crawler.utxoSet)'
    entity LedgerAddressAssets      as projection on db.LedgerAddressAssets;

    @readonly
    @title      : 'Ledger Accounts'
    @description: 'Per-stake-key balances from the crawler-maintained UTxO set (crawler.utxoSet)'
    entity LedgerAccounts           as projection on db.LedgerAccounts;

    @readonly
    @title      : 'Accounts'
    @description: 'Projection for Accounts'
    entity Accounts                 as projection on db.Accounts excluding { addressList };

    @readonly
    @title      : 'Addresses'
    @description: 'Projection for Addresses'
    entity Addresses                as projection on db.Addresses;

    @readonly
    @title      : 'Address Assets'
    @description: 'Projection for Address Assets'
    entity AddressAssets            as projection on db.AddressAssets;

    @readonly
    @title      : 'Address UTxOs'
    @description: 'Projection for Address UTxOs'
    entity AddressUTxOs             as projection on db.AddressUTxOs;

    @readonly
    @title : 'Address Transactions'
    @description: 'Projection for Address Transactions'
    entity AddressTransactions     as projection on db.AddressTransactions;

    @readonly
    @title      : 'UTxO Assets'
    @description: 'Projection for UTxO Assets'
    entity UTxOAssets               as projection on db.UTxOAssets;

    @readonly
    @title      : 'Transaction Metadata'
    @description: 'Projection for Transaction Metadata'
    entity TransactionMetadata      as projection on db.TransactionMetadata;

    @readonly
    @title      : 'Ledger Protocol Parameters'
    @description: 'Projection for Ledger Protocol Parameters'
    entity LedgerProtocolParameters as projection on db.LedgerProtocolParameters;

    // ---------------------------------------------------------------------------
    // Actions
    // ---------------------------------------------------------------------------
    @title      : 'Get Network Information'
    @description: 'Retrieve current network information including network type and genesis hash'
    @odatano.agent: 'read'
    action GetNetworkInformation()                           returns NetworkInformation;

    @title      : 'Get Blocks by Block Hash'
    @description: 'Retrieve block information using the Block Hash'
    @odatano.agent: 'read'
    action GetBlockByHash(
                          @title: 'Block Hash'
                          @description: 'The unique identifier of the block'
                          hash: Blake2b256)               returns Blocks;

    @title      : 'Get Epochs by Epoch Number'
    @description: 'Retrieve epoch information using the Epoch Number'
    @odatano.agent: 'read'
    action GetEpochByNumber(
                            @title: 'Epoch Number'
                            @description: 'The sequential number of the epoch'
                            @assert.range: [0, _]
                            epochNumber: Integer)            returns Epochs;

    @title      : 'Get Pools by Pool Id'
    @description: 'Retrieve pool information using the Pool Id'
    @odatano.agent: 'read'
    action GetPoolById(
                       @title: 'Pool Id'
                       @description: 'The unique identifier of the stake pool'
                       poolId: String)                       returns Pools;

    @title      : 'Get Dreps by Drep Id'
    @description: 'Retrieve drep information using the Drep Id'
    @odatano.agent: 'read'
    action GetDrepById(
                       @title: 'Drep Id'
                       @description: 'The unique identifier of the drep'
                       drepId: String)                       returns Dreps;

    @title      : 'Get Asset Info'
    @description: 'Retrieve native-asset information (supply, mint history, CIP-25 + CIP-26 metadata) by unit. Koios or a remote ODATANO.'
    @odatano.agent: 'read'
    action GetAssetInfo(
                        @title: 'Asset Unit'
                        @description: 'Concatenation of policyId (56 hex) and assetNameHex (0-64 hex; ledger caps asset names at 32 bytes)'
                        unit: AssetUnit)                     returns Assets;

    @title      : 'Get Asset Mint/Burn History'
    @description: 'Retrieve recent mint/burn events for a native asset, newest first. Koios is preferred, a remote ODATANO is the fallback. Always-fresh fetch, UPSERTs entries by (unit, txHash). skip + limit covers at most the newest 100 events; older events are read from the AssetHistory entity with $top/$skip.'
    @odatano.agent: 'read'
    action GetAssetHistory(
                           @title: 'Asset Unit'
                           @description: 'Concatenation of policyId (56 hex) and assetNameHex (0-64 hex; ledger caps asset names at 32 bytes)'
                           unit: AssetUnit,
                           @title: 'Limit'
                           @description: 'Maximum number of rows (default 100, at most 100)'
                           @assert.range: [1, 100]
                           limit: Integer,
                           @title: 'Skip'
                           @description: 'Number of rows to skip (default 0)'
                           @assert.range: [0, 99]
                           skip: Integer)                    returns many AssetHistory;

    @title      : 'Get Accounts by Stake Address'
    @description: 'Retrieve account information using the Bech32 Stake Address'
    @odatano.agent: 'read'
    action GetAccountByStakeAddress(
                                    @title: 'Stake Address'
                                    @description: 'The Bech32 encoded stake address'
                                    stakeAddress: Bech32) returns Accounts;

    @title      : 'Get Transactions by Tx Hash'
    @description: 'Retrieve transaction information using the Transaction Hash'
    @odatano.agent: 'read'
    action GetTransactionByHash(
                                @title: 'Transaction Hash'
                                @description: 'The unique identifier of the transaction'
                                hash: Blake2b256)         returns Transactions;

    @title      : 'Get Transaction Confirmations'
    @description: 'Number of blocks on top of a transaction, its own block included; 0 while it is not on chain. Uses the crawled chain when the crawler is synced, else the backends.'
    @odatano.agent: 'read'
    action GetTransactionConfirmations(
                                       @title: 'Transaction Hash'
                                       @description: 'The unique identifier of the transaction'
                                       txHash: Blake2b256) returns TransactionConfirmations;

    @title      : 'Get Transaction Metadata by Tx Hash'
    @description: 'Retrieve transaction metadata using the Transaction Hash'
    @odatano.agent: 'read'
    action GetMetadataByTxHash(
                               @title: 'Transaction Hash'
                               @description: 'The unique identifier of the transaction'
                               txHash: Blake2b256,
                               @title: 'Limit'
                               @description: 'Maximum number of rows (default 1000, at most 5000)'
                               @assert.range: [1, 5000]
                               limit: Integer,
                               @title: 'Skip'
                               @description: 'Number of rows to skip (default 0)'
                               @assert.range: [0, _]
                               skip: Integer)        returns many TransactionMetadata;

    @title      : 'Get Transaction Metadata by Label'
    @description: 'Stored transaction metadata of one label in chain order, oldest first: the metadata of crawled transactions and of transactions read earlier. No backend is asked. Each row carries txSeq (slot * 65536 + txIndex); read on from a slot with fromSlot, or page with skip.'
    @odatano.agent: 'read'
    action GetMetadataByLabel(
                              @title: 'Label'
                              @description: 'The metadata label, an unsigned 64-bit integer as string'
                              label: String(20),
                              @title: 'From Slot'
                              @description: 'Only transactions in this slot or later (default 0)'
                              @assert.range: [0, _]
                              fromSlot: Integer64,
                              @title: 'Limit'
                              @description: 'Maximum number of rows (default 100, at most 1000)'
                              @assert.range: [1, 1000]
                              limit: Integer,
                              @title: 'Skip'
                              @description: 'Number of rows to skip (default 0)'
                              @assert.range: [0, _]
                              skip: Integer)         returns many TransactionMetadata;

    @title      : 'Get Addresses by Bech32 Address'
    @description: 'Retrieve address information using the Bech32 Address'
    @odatano.agent: 'read'
    action GetAddressByBech32(
                              @title: 'Bech32 Address'
                              @description: 'The Bech32 encoded address'
                              address: Bech32)            returns Addresses;

    @title      : 'Get UTxOs by Bech32 Address'
    @description: 'Retrieve UTxO information using the Bech32 Address'
    @odatano.agent: 'read'
    action GetUTxOsByAddress(
                             @title: 'Bech32 Address'
                             @description: 'The Bech32 encoded address'
                             address: Bech32,
                             @title: 'Limit'
                             @description: 'Maximum number of rows (default 1000, at most 5000)'
                             @assert.range: [1, 5000]
                             limit: Integer,
                             @title: 'Skip'
                             @description: 'Number of rows to skip (default 0)'
                             @assert.range: [0, _]
                             skip: Integer)             returns many AddressUTxOs;

    @title      : 'Get UTxOs by Payment Credential'
    @description: 'Retrieve UTxOs across all bech32 addresses sharing the given 28-byte payment credential (key hash or script hash). Useful for protocols that write to multiple bech32 forms of the same script (e.g. Indigo CDPs, Liqwid positions). Served from the crawled UTxO set (crawler.utxoSet active and synced) with outputs read from the node at the tip, else from Koios; throws ProviderUnavailableError when neither is available. Always fresh, no cache check.'
    @odatano.agent: 'read'
    action GetUTxOsByCredential(
                                @title: 'Payment Credential'
                                @description: '28-byte payment credential hash as 56-char lowercase hex string'
                                credential: String,
                                @title: 'Limit'
                                @description: 'Maximum number of rows (default 1000, at most 5000)'
                                @assert.range: [1, 5000]
                                limit: Integer,
                                @title: 'Skip'
                                @description: 'Number of rows to skip (default 0)'
                                @assert.range: [0, _]
                                skip: Integer)       returns many AddressUTxOs;

    @title      : 'Get Assets by Bech32 Address'
    @description: 'Retrieve asset information using the Bech32 Address'
    @odatano.agent: 'read'
    action GetAssetsByAddress(
                              @title: 'Bech32 Address'
                              @description: 'The Bech32 encoded address'
                              address: Bech32,
                              @title: 'Limit'
                              @description: 'Maximum number of rows (default 1000, at most 5000)'
                              @assert.range: [1, 5000]
                              limit: Integer,
                              @title: 'Skip'
                              @description: 'Number of rows to skip (default 0)'
                              @assert.range: [0, _]
                              skip: Integer)            returns many AddressAssets;

    @title : 'Get latest Transactions by Bech32 Address'
    @description: 'Retrieve the latest transactions of the Bech32 Address, newest first. skip + limit covers at most the newest 100 transactions.'
    @odatano.agent: 'read'
    action GetLatestTransactionsByAddress(
                                    @title: 'Bech32 Address'
                                    @description: 'The Bech32 encoded address'
                                    address: Bech32,
                                    @title: 'Limit'
                                    @description: 'Maximum number of rows (default 10, at most 100)'
                                    @assert.range: [1, 100]
                                    limit: Integer,
                                    @title: 'Skip'
                                    @description: 'Number of rows to skip (default 0)'
                                    @assert.range: [0, 99]
                                    skip: Integer,
                                    @title: 'Since Time'
                                    @description: 'Only transactions with a block time after this unix time in seconds'
                                    @assert.range: [0, _]
                                    sinceTime: Integer64,
                                    @title: 'Wait (ms)'
                                    @description: 'With sinceTime: when no newer transaction is known, read again every 5 seconds until one appears or this time is up (at most 30000)'
                                    @assert.range: [0, 30000]
                                    waitMs: Integer)          returns many AddressTransactions;

    @title      : 'Get Latest Block'
    @description: 'Retrieve the latest block information'
    @odatano.agent: 'read'
    action GetLatestBlock()                                  returns Blocks;

    @title      : 'Get Latest Epoch'
    @description: 'Retrieve the latest epoch information'
    @odatano.agent: 'read'
    action GetLatestEpoch()                                  returns Epochs;

    @title      : 'Epoch Data Gaps'
    @description: 'Epochs of a range without stored parameters or without a stored stake distribution'
    type EpochDataGaps {
        fromEpoch         : Integer;
        toEpoch           : Integer;
        // started epochs without an EpochParameters row
        missingParameters : many Integer;
        // epochs without an EpochStakeDistributions row
        missingStake      : many Integer;
    }

    @title      : 'Get Epoch Data Gaps'
    @description: 'List the epochs from fromEpoch to toEpoch (default: the newest stored epoch) that have no EpochParameters or no EpochStakeDistributions row. Parameters are counted missing only for epochs that have started; the stake of the next epoch is known one epoch earlier. A longer range is cut after 2000 epochs; toEpoch in the answer is the last epoch checked. Reads the database only.'
    @odatano.agent: 'read'
    action GetEpochDataGaps(
                                @assert.range: [0, _] fromEpoch: Integer not null,
                                @assert.range: [0, _] toEpoch: Integer)  returns EpochDataGaps;

    @title      : 'First Activity Point'
    @description: 'First transaction with an output at one address or with one policy; the fields after value are null when the crawled chain holds none'
    type FirstActivityPoint {
        // address | policy
        kind              : String(10);
        value             : String(128);
        txHash            : Blake2b256;
        slot              : Integer64;
        blockHash         : Blake2b256;
        blockHeight       : Integer;
        // null = the block before is not stored
        previousSlot      : Integer64;
        previousBlockHash : Blake2b256;
    }

    @title      : 'First Activity'
    @description: 'First transactions of a list of addresses and policies in the crawled chain'
    type FirstActivity {
        // true when the crawl starts at or before the first Shelley slot, and with policies, asset history is crawled
        complete       : Boolean;
        crawlStartSlot : Integer64;
        crawledToSlot  : Integer64;
        // the item with the lowest slot; null when none was found
        earliest       : FirstActivityPoint;
        items          : many FirstActivityPoint;
    }

    @title      : 'Get First Activity'
    @description: 'For each address, the first transaction with an output at it; for each policy, the first transaction that minted a unit of it (no output holds the policy before). Each answer carries the slot and hash of its block and of the block before, a point to start a chain sync from. At most 100 addresses and policies together; Byron addresses are refused. Reads the crawled chain only: an answer is complete only when the crawl starts at Shelley or earlier.'
    @odatano.agent: 'read'
    action GetFirstActivity(
                                @title: 'Addresses'
                                @description: 'Bech32 addresses'
                                addresses: many String(128),
                                @title: 'Policies'
                                @description: 'Policy IDs, 56 hex characters'
                                policies: many String(56))  returns FirstActivity;

    @title      : 'Get Ledger Protocol Parameters'
    @description: 'Retrieve the current ledger protocol parameters'
    @odatano.agent: 'read'
    action GetLedgerProtocolParameters()                     returns LedgerProtocolParameters;

    @title      : 'Parse Transaction CBOR'
    @description: 'Parse hex-encoded transaction CBOR (signed or unsigned) into structured fields. Pure function, no network call, no DB write.'
    @odatano.agent: 'read'
    action ParseTransactionCbor(
                                @title: 'Transaction CBOR'
                                @description: 'Hex-encoded transaction CBOR; signed or unsigned. At most 65536 hex characters (32 KiB).'
                                cbor: LargeString)                    returns ParsedTransaction;

    @title      : 'Decode Plutus Data'
    @description: 'Decode PlutusData CBOR hex (an inline datum, a witness datum, a redeemer) into the JSON the build actions accept as outputDatumJson (DetailedSchema: constructor/fields, int, bytes, list, map). Integers beyond 2^53 are decimal strings. Pure function, no network call, no DB write.'
    @odatano.agent: 'read'
    action DecodePlutusData(
                                @title: 'PlutusData CBOR'
                                @description: 'Hex-encoded PlutusData CBOR. At most 65536 hex characters (32 KiB).'
                                cbor: LargeString)                    returns LargeString;
}
