import cds from '@sap/cds';
import type {Transaction as CapTransaction } from '@sap/cds';
import type { CardanoClient } from './cardano-client';
import type { CardanoTransactionBuilder } from './cardano-tx-builder';

import {
  Addresses,
  Transaction as CardanoTransaction,
  AddressAssets,
  AddressUTxOs,
  type AddressUTxO,
  Transactions,
  TransactionInputs,
  TransactionOutputs,
  TransactionOutputAssets,
  TransactionMetadata,
  TransactionCertificates,
  TransactionWithdrawals,
  TransactionCredits,
  TransactionRedeemers,
  TransactionDatums,
  NetworkInformation,
  UTxOAssets,
  Block,
  Blocks,
  Epoch,
  Pools,
  Dreps,
  PoolEpochSnapshots,
  DrepEpochSnapshots,
  EpochLedgerSnapshots,
  Assets,
  AssetHistory,
  Account,
  Drep,
  Pool,
  Asset,
  Address,
  LedgerProtocolParameter,
  AddressTransactions,
  type AddressTransaction,
  LedgerAddresses,
  LedgerAccounts,
} from '#cds-models/CardanoODataService';

import {
  TransactionBuild,
  TransactionBuilds,
  TransactionBuildInputs,
  TransactionBuildOutputs,
  TransactionBuildRedeemers,
  TransactionSubmission,
  TransactionSubmissions,
  AddressTransactionBuilds,
} from '#cds-models/CardanoTransactionService';

import {
  SigningRequests,
  SignatureVerifications,
  AddressSigningRequests,
} from '#cds-models/CardanoSignService';

// DB-level entity: the catalogue's existence check must bypass the temporal filter that the
// service projection carries (see ensureAssetRows).
import { Accounts as AccountsTable, Assets as AssetsTable, Blocks as BlocksTable, LedgerUTxOs, LedgerUTxOAssets, TransactionInputAssetCopies, type TransactionOutput } from '#cds-models/odatano/cardano';

import {
  mapTransaction,
  mapTransactionInputs,
  mapTransactionInputAssets,
  mapTransactionOutputs,
  mapTransactionOutputAssets,
  txSeqOf,
  transactionSeq,
  nestedBatches,
  mapTransactionCertificates,
  mapTransactionWithdrawals,
  mapTransactionCredits,
  mapTransactionRedeemers,
  mapTransactionDatums,
  sumUtxoAmounts,
  decodeShelleyAddress,
  assetSlice,
  computeCip14Fingerprint,
  mapAddress,
  mapAddressAssets,
  mapAddressUtxos,
  mapNetworkInfo,
  mapBlock,
  mapEpoch,
  mapAccount,
  mapAsset,
  mapBareAsset,
  mapAssetHistory,
  mapDrep,
  mapPool,
  mapPoolSnapshot,
  mapDrepSnapshot,
  mapTransactionMetadata,
  mapAddressUtxoAssets,
  mapBuildResult,
  mapBuildInputs,
  mapBuildOutputs,
  mapProtocolParameters,
  mapTransactionSubmission,
  mapAddressTransactions,
  mapAddressSigningRequest,
  mapAddressTransactionBuild,
  providerSnapshotSource,
  BARE_ASSET_STAMP,
  type SnapshotOrigin,
} from '../utils/mappers';

import { ProviderUnavailableError, AllBackendsFailedError, NotFoundError, isNotFoundOnAllBackends } from '../utils/errors';
import { TxBuildRequest, TxBuildPlutusRequest, AssetInfo, JSONValue, AccountData, PoolData, NetworkInformation as ProviderNetworkInformation, Address as ProviderAddress, Transaction as ProviderTransaction, UTxO as OdatanoUtxo, TxBuildResult, BlockData, Amount, TxInputLine, TxOutputLine, AssetHistoryEntry as AssetHistoryEntryProviderData, TransactionConfirmations, ReferenceScriptType } from '../utils/types';
import { chunk, IN_CHUNK } from '../utils/collections';
import { parseJson } from '../utils/deep-json';
import { readOutside } from '../utils/tx-utils';
import { deleteTransactionRows, readTxKeys, seqKey, type TxKey } from './transaction-rows';
import {
  applyBlockToLedger,
  backfillPaymentCredentials,
  ledgerRowAmount,
  readLedgerOutputs,
  type LedgerAnchor,
  type LedgerLookup,
} from './ledger-state';
import { readCursor, setUtxoSetState, isCrawlerLeaseActive } from './crawler/sync-state';
import { yieldToEventLoop } from './crawler/window-plan';
import { cip68Decimals, applyReferenceDatums, setAssetDecimals } from './asset-decimals';
import { cip68UserUnits } from '../cbor/cip68';
import { fetchPoolMetadata, type PoolMetadata } from './pool-metadata';
import { epochOfSlot, epochStartSlot, rollbackHorizonSlots, slotToPosixSeconds } from '../utils/epoch-slots';
import { CARDANO_DEFAULTS, EPOCH_CONFIG_BY_NETWORK, GENESIS_INFOS_BY_NETWORK, PROTOCOL_PARAMS_TTL_MS } from '../utils/const';
import type { EpochLedgerState, EpochStateBackend } from './backends/cardano-backend';
import { poolHashOf, withoutProposalDeposits, writeEpochParameters, writeStakeDistribution, type StakeDistribution } from './epoch-stake';
import { firstActivity, type FirstActivity } from './first-activity';
import type { EpochParameter } from '#cds-models/odatano/cardano';
import { applyBlockAssetSupply, assetSupplyHeight, readAssetSupply } from './asset-supply';
import type { TxCacheTargets } from '../utils/tx-build-helper';

const { UPSERT, INSERT, UPDATE, SELECT, DELETE } = cds.ql;

const logger = cds.log('CardanoIndexer');

/** Lovelace aggregate from the DB (string, number or null) as an integer string. */
/** TransactionOutputs columns resolveInputs copies onto a spending input. */
type StoredOutputRow = Pick<TransactionOutput, 'address_address' | 'utxo_dataHash' | 'utxo_inlineDatum' | 'utxo_referenceScriptHash' | 'utxo_referenceScriptSize'>
  & { txSeq: number | string; outputIndex: number; utxo_referenceScriptType: ReferenceScriptType | null };

/** Datum and reference-script columns of a spent output, in the shape the stored tables use. */
interface SpentUtxoData {
  utxo_dataHash?: string | null;
  utxo_inlineDatum?: string | null;
  utxo_referenceScriptHash?: string | null;
  utxo_referenceScriptSize?: number | null;
  utxo_referenceScriptType?: ReferenceScriptType | null;
}

/** Newest transactions of an address as read: the rows to answer with and what is not stored yet. */
export interface FetchedAddressTransactions {
  rows: AddressTransaction[];
  newRows: AddressTransaction[];
  transactions: Map<string, ProviderTransaction>;
}

/** An address as read; `transactions` is null when their read failed. */
export interface FetchedAddress {
  address: string;
  data: ProviderAddress;
  transactions: FetchedAddressTransactions | null;
}

/** An account as read, with the addresses it controls. */
export interface FetchedAccount {
  account: AccountData;
}

/** `Accounts.addressList`: the addresses under a stake key, unique and sorted. */
export type AccountAddressList = string[];

/** The address list of an account as stored: unique and sorted. */
export function accountAddressList(addresses: readonly string[]): AccountAddressList {
  return [...new Set(addresses)].sort();
}

/** Reads `Accounts.addressList`; null when the column is empty or not a list of addresses. */
export function parseAccountAddressList(json: unknown): AccountAddressList | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) && list.every((a) => typeof a === 'string') ? accountAddressList(list) : null;
  } catch {
    return null;
  }
}

/** A block as read; `epoch` is missing when the backend has no data for its epoch. */
export interface FetchedBlock {
  block: BlockData;
  epoch?: Epoch;
}

/** Metadata of a transaction as the backend reports it. */
export interface FetchedTransactionMetadata {
  txHash: string;
  metadata: Awaited<ReturnType<CardanoClient['getTransactionMetadata']>>;
}

/** Progress of backfillEpochs. */
export interface EpochBackfillProgress {
  atEpoch: number; // epoch the walk has reached
  toEpoch: number; // epoch of the crawler cursor
  updated: number; // rows whose totals were written
  created: number; // rows that did not exist
}

/** Protocol parameters; `fresh` is false when the stored row was still current. */
export interface FetchedProtocolParameters {
  row: LedgerProtocolParameter;
  fresh: boolean;
}

/** Newest first; the tx hash breaks ties inside one block. */
function sortAddressTransactions(rows: AddressTransaction[]): AddressTransaction[] {
  return rows.sort((a, b) => Number(b.blockTime ?? 0) - Number(a.blockTime ?? 0) || String(b.tx_hash).localeCompare(String(a.tx_hash)));
}

/** Datum hash, inline datum and reference script of the spent output onto its input. */
function copyUtxoData(input: TxInputLine, out: SpentUtxoData): void {
  input.dataHash = input.dataHash ?? out.utxo_dataHash ?? null;
  input.inlineDatum = input.inlineDatum ?? out.utxo_inlineDatum ?? null;
  input.referenceScriptHash = input.referenceScriptHash ?? out.utxo_referenceScriptHash ?? null;
  input.referenceScriptSize = input.referenceScriptSize ?? out.utxo_referenceScriptSize ?? null;
  input.referenceScriptType = input.referenceScriptType ?? out.utxo_referenceScriptType ?? null;
}

/** A provider output in the stored-column shape, for copyUtxoData. */
function utxoDataOf(o: TxOutputLine): SpentUtxoData {
  return {
    utxo_dataHash: o.dataHash,
    utxo_inlineDatum: o.inlineDatum,
    utxo_referenceScriptHash: o.referenceScriptHash,
    utxo_referenceScriptSize: o.referenceScriptSize,
    utxo_referenceScriptType: o.referenceScriptType,
  };
}

const REGISTRY_COLUMNS = ['registryName', 'registryTicker', 'registryDecimals', 'registryDescription', 'registryUrl', 'registryLogo'] as const;
type RegistryFields = Pick<AssetInfo, typeof REGISTRY_COLUMNS[number]>;

interface LocalCoverage {
  fromSlot: number;
  lastSlot: number;
  tipHeight: number | null;
  ledger: boolean;
  ledgerLovelace: string | null; // null = not computed yet; lovelace over the unspent ledger rows
}

function lovelaceSum(value: unknown): string {
  if (value === null || value === undefined || value === '') return '0';
  return typeof value === 'number' ? BigInt(Math.trunc(value)).toString() : String(value).split('.')[0];
}

/** Provider-shaped address from its unspent outputs: type and stake address decoded from the address. */
function addressFromUtxos(address: string, utxos: OdatanoUtxo[]): ProviderAddress {
  const decoded = decodeShelleyAddress(address);
  return { address, stakeAddress: decoded.stakeAddress, type: decoded.type, isScript: decoded.isScript, amount: sumUtxoAmounts(utxos), utxos };
}

/** Fetches chain data, maps it to entity rows and UPSERTs them in the caller's transaction. */
export class CardanoIndexer {
  private client: CardanoClient;
  private txBuilder: CardanoTransactionBuilder;
  private lastParamsFetchTime = 0;

  private static readonly CRAWL_EPOCH_REFRESH_MS = 5 * 60 * 1000;
  private static readonly CRAWL_EPOCH_RETRY_MS = 30 * 1000;

  // Crawler epoch memo for the current and previous epoch, refreshed while an epoch is live.
  // A row is UPSERTed again until a block transaction that wrote it has committed.
  private crawlEpochCache = new Map<number, {
    row?: Epoch;
    nextRefreshAt: number;
    finalized: boolean;
    /** null = the row carries no crawled totals; false = the crawl has not passed the epoch yet. */
    crawlComplete: boolean | null;
  }>();
  private crawlEpochCurrent: number | null = null;
  /** Committed epoch rows and the final flag they were written with; a refresh creates a new row object. */
  private crawlEpochWritten = new WeakMap<Epoch, boolean>();
  /** Memo updates of the running block transaction, applied only after its commit. */
  private pendingCommit: Array<() => void> = [];
  private crawlEpochPrevious: number | null = null;

  /** Analytics coverage of the crawl path; defaults mirror the crawler config defaults. */
  private crawlAssetHistory = true;
  private crawlAssetCatalogue: 'off' | 'bare' | 'enrich' = 'bare';
  /** Certificates + withdrawals per block (ledger-state coverage). Opt-in. */
  private crawlCertificates = false;
  /** Logged once per process: the active source reports no certificates. */
  private certificatesUnreportedWarned = false;
  /** Blocks after utxoAnchor are applied to the Ledger* tables. Without an anchor the mode is inactive. */
  private crawlUtxoSet = false;
  /** crawler.authoritative: misses in the crawled chain are 404, no provider call. */
  private crawlAuthoritative = false;
  /** crawler.inputAssetCopies: every crawled input keeps a copy of its assets and points at no output. */
  private crawlInputAssetCopies = false;
  private utxoAnchor: LedgerAnchor | null = null;
  /** `LedgerAddresses.paymentCredential` is complete; the running fill and its table generation. */
  private credentialsReady = false;
  private credentialFill: Promise<void> | null = null;
  private credentialGeneration = 0;
  /** The anchor block was found in the crawled chain (checked once, before the first apply). */
  private utxoAnchorVerified = false;
  /** Kept until the crawler confirms the block commit, so a rolled-back attempt changes nothing. */
  private ledgerInvalidation: string | null = null;

  /** Load pool metadata files from their registered URL. Off unless configured. */
  private poolMetadataFetch = false;
  private poolMetadataByHash = new Map<string, PoolMetadata>();
  private static readonly POOL_METADATA_MEMO_CAP = 10_000;

  /** Units known to have an `Assets` row, so a repeat sighting costs no DB round-trip. */
  private static readonly ASSET_MEMO_CAP = 200_000;
  /** Output references per node lookup when checking crawled UTxOs. */
  private static readonly OUTREF_CHUNK = 500;
  private assetMemo = new Set<string>();

  // Registry enrichment queue, drained at a fixed rate outside the block transaction.
  // Above the cap the oldest units are dropped and keep their bare row.
  private static readonly ENRICH_QUEUE_CAP = 50_000;
  private enrichQueue: string[] = [];
  private enrichTimer: ReturnType<typeof setInterval> | null = null;
  private enrichRate = 2;

  /** Adopt the crawler's coverage settings; the lazy request path never touches these. */
  configureCrawlCoverage(coverage: {
    assetHistory: boolean;
    assetCatalogue: 'off' | 'bare' | 'enrich';
    assetEnrichRate?: number;
    certificates?: boolean;
    utxoSet?: boolean;
    authoritative?: boolean;
    inputAssetCopies?: boolean;
  }): void {
    this.crawlAuthoritative = coverage.authoritative ?? false;
    this.crawlInputAssetCopies = coverage.inputAssetCopies ?? false;
    this.crawlAssetHistory = coverage.assetHistory;
    this.crawlAssetCatalogue = coverage.assetCatalogue;
    this.crawlCertificates = coverage.certificates ?? false;
    this.crawlUtxoSet = coverage.utxoSet ?? false;
    this.enrichRate = coverage.assetEnrichRate ?? this.enrichRate;
    if (coverage.assetCatalogue !== 'enrich') this.stopAssetEnrichment();
  }

  // Range the crawled data answers authoritatively, only while a live crawler is at the tip.
  // ledger is true when the crawled UTxO set is active.
  private async localCoverage(tx: CapTransaction): Promise<LocalCoverage | null> {
    const cursor = await readCursor(tx);
    if (!cursor || cursor.syncStatus !== 'synced' || cursor.nodeBehindSince != null || cursor.startSlot == null || !isCrawlerLeaseActive(cursor)) return null;
    const ledger = cursor.utxoSet.status === 'active';
    return {
      fromSlot: cursor.startSlot,
      lastSlot: cursor.lastSlot,
      tipHeight: cursor.tipHeight,
      ledger,
      ledgerLovelace: ledger ? cursor.utxoSet.lovelace : null,
    };
  }

  // Block counts of a pool from crawled blocks. The epoch count needs the whole current epoch
  // crawled, the lifetime count the whole chain since Shelley.
  private async localPoolBlocks(tx: CapTransaction, poolId: string): Promise<{ blocksEpoch?: number; blocksMinted?: number }> {
    const coverage = await this.localCoverage(tx);
    if (!coverage) return {};
    const network = this.client.network;
    const countSince = async (fromSlot: number): Promise<number> => {
      const row = await tx.run(
        SELECT.one.from(Blocks).columns('count(*) as n').where({ slotLeader: poolId, slot: { '>=': fromSlot } })
      ) as { n?: number | string } | undefined;
      return Number(row?.n ?? 0);
    };
    const counts: { blocksEpoch?: number; blocksMinted?: number } = {};
    const epochStart = epochStartSlot(network, epochOfSlot(network, coverage.lastSlot));
    if (coverage.fromSlot < epochStart) counts.blocksEpoch = await countSince(epochStart);
    if (coverage.fromSlot <= EPOCH_CONFIG_BY_NETWORK[network].shelleyStartSlot) counts.blocksMinted = await countSince(0);
    return counts;
  }

  // Non-null when the crawled chain answers method alone. Needs a live crawler at the tip, a crawl
  // from Shelley, and either crawler.authoritative or no backend that serves the method.
  private async crawlAnswers(tx: CapTransaction, method: string): Promise<{ lastSlot: number } | null> {
    const coverage = await this.localCoverage(tx);
    if (!coverage || coverage.fromSlot > EPOCH_CONFIG_BY_NETWORK[this.client.network].shelleyStartSlot) return null;
    if (!this.crawlAuthoritative && this.client.hasBackendFor(method)) return null;
    return { lastSlot: coverage.lastSlot };
  }

  /** 404 for a lookup the crawled chain answers on its own (the caller already missed in the DB). */
  async refuseOutsideCrawl(tx: CapTransaction, method: string, what: string): Promise<void> {
    const coverage = await this.crawlAnswers(tx, method);
    if (coverage) throw new NotFoundError(`${what} (not in the crawled chain up to slot ${coverage.lastSlot})`);
  }

  // Asset from the crawled supply sums and its first and latest mint, registry fields from the stored rows.
  // Null when the crawled chain does not answer or the sums are not computed yet.
  private async localAssetInfo(tx: CapTransaction, unit: string): Promise<AssetInfo | null> {
    if (!this.crawlAssetHistory || !(await this.crawlAnswers(tx, 'getAssetInfo'))) return null;
    if ((await assetSupplyHeight(tx)) == null) return null;
    const sums = await readAssetSupply(tx, unit);
    if (!sums) throw new NotFoundError(`Asset ${unit} (never minted in the crawled chain)`);
    const supply = BigInt(lovelaceSum(sums.totalSupply));

    // the (unit, blockHeight) index serves both ends; a row without a height counts as the oldest
    const mintAt = async (sort: 'asc' | 'desc') => {
      const q = SELECT.one.from(AssetHistory).columns('txHash', 'blockTime').where({ unit, action: 'mint' });
      q.SELECT.orderBy = [{ ref: ['blockHeight'], sort, nulls: sort === 'asc' ? 'first' : 'last' }];
      return await tx.run(q) as { txHash: string; blockTime?: number | string | null } | undefined;
    };
    const first = await mintAt('asc');
    const latest = await mintAt('desc');

    let onchainMetadata: JSONValue | null = null;
    if (latest) {
      const meta = await tx.run(
        SELECT.one.from(TransactionMetadata).columns('payload').where({ tx_hash: latest.txHash, label: '721' })
      ) as { payload?: string | null } | undefined;
      if (meta?.payload) {
        try { onchainMetadata = parseJson(meta.payload); } catch { /* unparseable payload: leave empty */ }
      }
    }

    const slice = assetSlice(unit, supply);
    return {
      unit,
      policyId: slice.asset_policyId ?? unit.slice(0, 56),
      assetNameHex: slice.asset_assetNameHex ?? unit.slice(56),
      assetName: slice.asset_assetName,
      fingerprint: slice.asset_fingerprint ?? computeCip14Fingerprint(unit.slice(0, 56), unit.slice(56)),
      totalSupply: supply.toString(),
      mintOrBurnCount: Number(sums.mintOrBurnCount ?? 0),
      initialMintTxHash: first?.txHash ?? null,
      initialMintTime: first?.blockTime == null ? null : Number(first.blockTime),
      onchainMetadata,
      ...(await this.storedRegistryFields(tx, unit)),
    };
  }

  // The chain holds no CIP-26 registry data, so a crawled asset keeps what the stored rows
  // carry: the newest slice with a registry value, else none.
  private async storedRegistryFields(tx: CapTransaction, unit: string): Promise<RegistryFields> {
    const q = SELECT.from(AssetsTable).columns(...REGISTRY_COLUMNS).where({ unit });
    q.SELECT.orderBy = [{ ref: ['validFrom'], sort: 'desc' }];
    const slices = await tx.run(q) as RegistryFields[] | undefined;
    const found = (slices ?? []).find(r => REGISTRY_COLUMNS.some(c => r[c] != null));
    return Object.fromEntries(REGISTRY_COLUMNS.map(c => [c, found?.[c] ?? null])) as unknown as RegistryFields;
  }

  /** Address from the crawled UTxO set when it answers, else from the backend. */
  async resolveAddress(tx: CapTransaction, addr: string): Promise<ProviderAddress> {
    return (await this.localAddress(tx, addr)) ?? await this.client.getAddress(addr);
  }

  /** UTxOs of an address: the crawled set (checked unspent at the node) when it answers, else the backend. */
  async resolveAddressUtxos(tx: CapTransaction, addr: string): Promise<OdatanoUtxo[]> {
    return (await this.localAddress(tx, addr))?.utxos ?? await this.client.getAddressUtxos(addr);
  }

  /** Asset from the crawled chain when it answers, else from the backend. */
  async resolveAssetInfo(tx: CapTransaction, unit: string): Promise<AssetInfo> {
    return (await readOutside(tx, (db) => this.localAssetInfo(db, unit))) ?? await this.client.getAssetInfo(unit);
  }

  /** Stored mint/burn rows, newest first. Null when the crawled chain does not answer for them. */
  private async crawledAssetHistory(tx: CapTransaction, unit: string, limit: number): Promise<AssetHistory[] | null> {
    if (!this.crawlAssetHistory || !(await this.crawlAnswers(tx, 'getAssetHistory'))) return null;
    const rows = await tx.run(
      SELECT.from(AssetHistory).where({ unit }).orderBy('blockHeight desc', 'txHash desc').limit(limit)
    ) as AssetHistory[] | undefined;
    return rows ?? [];
  }

  /** Mint/burn events, newest first: crawled rows when the crawled chain answers, else the backend. */
  async resolveAssetHistory(tx: CapTransaction, unit: string, limit: number): Promise<AssetHistoryEntryProviderData[]> {
    const rows = await readOutside(tx, (db) => this.crawledAssetHistory(db, unit, limit));
    if (!rows) return this.client.getAssetHistory(unit, limit);
    return rows.map(r => ({
      unit: String(r.unit),
      txHash: String(r.txHash),
      action: r.action === 'burn' ? 'burn' as const : 'mint' as const,
      quantity: String(r.quantity),
      blockTime: r.blockTime == null ? null : Number(r.blockTime),
      blockHeight: r.blockHeight == null ? null : Number(r.blockHeight),
    }));
  }

  /** UTxOs of a payment credential: the crawled set when it answers, else Koios. */
  async resolveCredentialUtxos(tx: CapTransaction, credHash: string): Promise<OdatanoUtxo[]> {
    return (await this.localCredentialUtxos(tx, credHash)) ?? await this.client.getCredentialUtxos(credHash);
  }

  /** Latest transaction hashes of an address: the crawled set when it has enough, else the backend. */
  async resolveAddressTransactionHashes(tx: CapTransaction, addr: string, limit: number): Promise<string[]> {
    const local = await readOutside(tx, (db) => this.localAddressTransactions(db, addr, limit));
    if (local && (local.complete || local.rows.length >= limit)) {
      return local.rows.map(r => String(r.tx_hash));
    }
    try {
      return await this.client.getAddressTransactionHashes(addr, limit);
    } catch (err) {
      if (local && (err instanceof ProviderUnavailableError || err instanceof AllBackendsFailedError)) {
        return local.rows.map(r => String(r.tx_hash));
      }
      throw err;
    }
  }

  /** True while the crawled UTxO set answers address queries (live crawler at the tip, set active). */
  async ledgerCoverageActive(tx: CapTransaction): Promise<boolean> {
    return Boolean((await this.localCoverage(tx))?.ledger);
  }

  // Address from the crawled UTxO set. An address the set never saw is empty, not an error.
  // Null when the set cannot answer.
  private async localAddress(tx: CapTransaction, addr: string): Promise<ProviderAddress | null> {
    const rows = await readOutside(tx, async (db) => (await this.localCoverage(db))?.ledger ? this.ledgerUtxosOf(db, [addr]) : null);
    if (!rows) return null;
    return addressFromUtxos(addr, await this.unspentAtNode(rows));
  }

  /** Addresses of a stake key in the crawled UTxO set, with their stored unspent outputs (one read for all). */
  private async ledgerAccountUtxos(tx: CapTransaction, stakeAddress: string): Promise<{ addresses: string[]; utxos: OdatanoUtxo[] }> {
    const rows = await tx.run(
      SELECT.from(LedgerAddresses).columns('address').where({ stakeAddress })
    ) as Array<{ address: string }>;
    const addresses = (rows ?? []).map(r => r.address);
    return { addresses, utxos: addresses.length ? await this.ledgerUtxosOf(tx, addresses) : [] };
  }

  // Transactions that paid to or spent from the address since the anchor. complete is true when the
  // address first appeared after the anchor, so nothing older exists. Null when the set cannot answer.
  private async localAddressTransactions(
    tx: CapTransaction,
    addr: string,
    limit: number,
  ): Promise<{ rows: AddressTransaction[]; complete: boolean } | null> {
    if (!(await this.localCoverage(tx))?.ledger) return null;
    const known = await tx.run(
      SELECT.one.from(LedgerAddresses).columns('firstSeenSlot').where({ address: addr })
    ) as { firstSeenSlot?: number | string | null } | undefined;
    if (!known) return { rows: [], complete: false };
    const complete = known.firstSeenSlot != null;

    // Candidate transactions by slot; a transaction can touch the address with several outputs.
    const scan = Math.min(limit * 20, 2000);
    // NULLS FIRST is the order a backward scan of the (address, slot) indexes delivers; the
    // filters exclude NULL anyway, and a plain DESC would make PostgreSQL sort every row.
    const createdQuery = SELECT.from(LedgerUTxOs).columns('txHash', 'createdSlot').where({ address: addr, createdSlot: { '>=': 0 } }).limit(scan);
    createdQuery.SELECT.orderBy = [{ ref: ['createdSlot'], sort: 'desc', nulls: 'first' }];
    const spentQuery = SELECT.from(LedgerUTxOs).columns('spentTxHash', 'spentSlot').where({ address: addr, spentSlot: { '>=': 0 } }).limit(scan);
    spentQuery.SELECT.orderBy = [{ ref: ['spentSlot'], sort: 'desc', nulls: 'first' }];
    const [created, spent] = await Promise.all([tx.run(createdQuery), tx.run(spentQuery)]) as [Array<{ txHash: string; createdSlot: number | string }>, Array<{ spentTxHash: string; spentSlot: number | string }>];
    const slotOf = new Map<string, number>();
    for (const r of created ?? []) slotOf.set(r.txHash, Number(r.createdSlot));
    for (const r of spent ?? []) slotOf.set(r.spentTxHash, Number(r.spentSlot));
    const selected = [...slotOf].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([hash]) => hash);
    if (selected.length === 0) return { rows: [], complete };

    const [outRows, inRows] = await Promise.all([
      tx.run(SELECT.from(LedgerUTxOs).where({ address: addr, txHash: { in: selected } })),
      tx.run(SELECT.from(LedgerUTxOs).where({ address: addr, spentTxHash: { in: selected } })),
    ]) as [Array<Record<string, unknown>>, Array<Record<string, unknown>>];
    const amounts = await this.ledgerAmounts(tx, [...(outRows ?? []), ...(inRows ?? [])]);
    const amountOf = (r: Record<string, unknown>) => amounts.get(`${r.txHash}#${Number(r.outputIndex)}`) ?? [];

    const txs = selected.map((hash) => ({
      hash,
      blockTime: slotToPosixSeconds(this.client.network, slotOf.get(hash)!),
      inputs: (inRows ?? []).filter(r => r.spentTxHash === hash).map(r => ({ address: addr, amount: amountOf(r) })),
      outputs: (outRows ?? []).filter(r => r.txHash === hash).map(r => ({ address: addr, amount: amountOf(r) })),
    }));
    const rows = mapAddressTransactions(addr, txs as unknown as ProviderTransaction[]);
    return { rows: sortAddressTransactions(rows), complete };
  }

  /** Amount lists (lovelace + assets) of `LedgerUTxOs` rows, keyed `txHash#outputIndex`. */
  private async ledgerAmounts(tx: CapTransaction, rows: Array<Record<string, unknown>>): Promise<Map<string, Amount[]>> {
    const out = new Map<string, Amount[]>();
    for (const r of rows) out.set(`${r.txHash}#${Number(r.outputIndex)}`, [{ unit: 'lovelace', quantity: String(r.lovelace ?? '0') }]);
    const withAssets = [...new Set(rows.filter(r => r.hasAssets).map(r => String(r.txHash)))];
    for (const hashChunk of chunk(withAssets, IN_CHUNK)) {
      const assetRows = await tx.run(
        SELECT.from(LedgerUTxOAssets).columns('utxo_txHash', 'utxo_outputIndex', 'unit', 'asset_quantity')
          .where({ utxo_txHash: { in: hashChunk } })
      ) as Array<{ utxo_txHash: string; utxo_outputIndex: number | string; unit: string; asset_quantity: unknown }>;
      for (const a of assetRows ?? []) {
        out.get(`${a.utxo_txHash}#${Number(a.utxo_outputIndex)}`)?.push({ unit: a.unit, quantity: String(a.asset_quantity) });
      }
    }
    return out;
  }

  // Active stake from the Ogmios snapshot of the running epoch.
  // Empty when the crawler is not at the tip or that snapshot is missing.
  private async snapshotActiveStake(tx: CapTransaction, poolId: string): Promise<{ activeStake?: string; activeSize?: number }> {
    const coverage = await this.localCoverage(tx);
    if (!coverage) return {};
    const epoch = epochOfSlot(this.client.network, coverage.lastSlot);
    const row = await tx.run(
      SELECT.one.from(PoolEpochSnapshots).columns('activeStake', 'activeSize').where({ poolId, epoch, source: 'ogmios' })
    ) as { activeStake?: unknown; activeSize?: unknown } | undefined;
    if (!row || row.activeStake == null) return {};
    return { activeStake: lovelaceSum(row.activeStake), activeSize: Number(row.activeSize ?? 0) };
  }

  // Lifetime withdrawals from crawled rows. Null unless certificates are crawled
  // and the crawl covers the chain since Shelley.
  private async localWithdrawalsSum(tx: CapTransaction, stakeAddress: string): Promise<string | null> {
    const coverage = await this.localCoverage(tx);
    if (!coverage || !this.crawlCertificates) return null;
    if (coverage.fromSlot > EPOCH_CONFIG_BY_NETWORK[this.client.network].shelleyStartSlot) return null;
    const row = await tx.run(
      SELECT.one.from(TransactionWithdrawals).columns('sum(lovelace) as total').where({ stakeAddress })
    ) as { total?: unknown } | undefined;
    return lovelaceSum(row?.total);
  }

  /** The anchor the imported UTxO set describes (null = ledger mode inactive). */
  setUtxoAnchor(anchor: LedgerAnchor | null): void {
    this.utxoAnchor = anchor;
    this.utxoAnchorVerified = false;
    this.ledgerInvalidation = null;
  }

  // The imported set describes the chain at the anchor block. Before the first block past it, the
  // cursor must equal the anchor, else the snapshot came from a fork. Skipped once a block applied.
  private async verifyUtxoAnchor(tx: CapTransaction, anchor: LedgerAnchor): Promise<boolean> {
    const cursor = await readCursor(tx);
    if (cursor?.utxoSet.appliedSlot != null) return true;
    if (cursor && cursor.lastSlot === anchor.slot && (cursor.lastBlockHash ?? '').toLowerCase() === anchor.hash.toLowerCase()) return true;
    const reason = cursor
      ? `anchor ${anchor.slot}/${anchor.hash} is not the block the crawler followed (cursor ${cursor.lastSlot}/${cursor.lastBlockHash})`
      : `no crawler cursor to verify the anchor ${anchor.slot}/${anchor.hash} against`;
    logger.error(`UTxO set invalidated: ${reason}. The snapshot describes a fork; re-import at the crawler cursor`);
    await setUtxoSetState(tx, { status: 'invalid', error: reason.slice(0, 500) });
    this.ledgerInvalidation = reason;
    return false;
  }

  /** Null while the mode is off, nothing is imported, or an invalidation awaits its commit. */
  getUtxoAnchor(): LedgerAnchor | null {
    return this.crawlUtxoSet && !this.ledgerInvalidation ? this.utxoAnchor : null;
  }

  /** Apply the memo updates of the block transaction that just committed. */
  confirmBlockCommit(): void {
    const pending = this.pendingCommit;
    this.pendingCommit = [];
    for (const apply of pending) apply();
  }

  /** Hand out a pending invalidation (dropping the anchor) exactly once after the block commit, or null. */
  takeLedgerInvalidation(): string | null {
    const reason = this.ledgerInvalidation;
    if (reason) {
      this.ledgerInvalidation = null;
      this.utxoAnchor = null;
      this.utxoAnchorVerified = false;
    }
    return reason;
  }

  // Drains the queue at enrichRate units per second, each in its own transaction.
  // A failing unit is dropped and its bare row stays for the lazy path.
  private startAssetEnrichment(): void {
    if (this.enrichTimer || this.crawlAssetCatalogue !== 'enrich') return;
    const intervalMs = Math.max(1, Math.round(1000 / Math.max(1, this.enrichRate)));
    this.enrichTimer = setInterval(() => {
      const unit = this.enrichQueue.shift();
      if (unit === undefined) {
        this.stopAssetEnrichment();
        return;
      }
      void cds.tx((tx) => this.indexAsset(tx as CapTransaction, unit)).catch((err: unknown) => {
        logger.debug(`asset enrichment for ${unit} failed (bare row kept):`, err);
      });
    }, intervalMs);
    this.enrichTimer.unref?.();
  }

  /** Stop the enrichment loop and forget what is still queued (shutdown, crawler halt, mode change). */
  stopAssetEnrichment(): void {
    if (this.enrichTimer) {
      clearInterval(this.enrichTimer);
      this.enrichTimer = null;
    }
    this.enrichQueue = [];
  }

  // Call before opening the block write transaction, so no backend round trip
  // runs under the DB write lock. Never throws.
  async prefetchCrawlEpoch(epochNumber: number): Promise<void> {
    const previousEpoch = this.crawlEpochCurrent;
    const enteringNewEpoch = previousEpoch !== null && previousEpoch !== epochNumber;

    // At an epoch boundary, refresh the completed epoch one last time. A failed
    // final refresh is retried with a short backoff on subsequent blocks.
    if (enteringNewEpoch && previousEpoch !== null) {
      await this.refreshCrawlEpoch(previousEpoch, true, true);
      this.crawlEpochPrevious = previousEpoch;
    } else if (previousEpoch === null && epochNumber > 0 && await this.storedOpenEpoch(epochNumber - 1)) {
      // After a start the epoch before is not in the memo; its stored row may still wait to turn final.
      await this.refreshCrawlEpoch(epochNumber - 1, true, true);
      this.crawlEpochPrevious = epochNumber - 1;
    } else {
      for (const [cachedEpoch, entry] of this.crawlEpochCache) {
        if (cachedEpoch !== epochNumber && !entry.finalized) {
          await this.refreshCrawlEpoch(cachedEpoch, false, true);
        }
      }
    }

    await this.refreshCrawlEpoch(epochNumber, false, false);
    this.crawlEpochCurrent = epochNumber;

    // Keep only the live epoch and its predecessor/final snapshot.
    for (const cachedEpoch of this.crawlEpochCache.keys()) {
      if (cachedEpoch !== epochNumber && cachedEpoch !== this.crawlEpochPrevious) {
        this.crawlEpochCache.delete(cachedEpoch);
      }
    }
  }

  /** True when the epoch has a stored row that is not final yet. Never throws. */
  private async storedOpenEpoch(epochNumber: number): Promise<boolean> {
    try {
      const row = await cds.db.run(SELECT.one.from(Epoch).columns('final').where({ epoch: epochNumber })) as { final?: boolean | null } | undefined;
      return row != null && !row.final;
    } catch {
      return false;
    }
  }

  private async refreshCrawlEpoch(
    epochNumber: number,
    force: boolean,
    finalized: boolean,
  ): Promise<void> {
    const now = Date.now();
    const existing = this.crawlEpochCache.get(epochNumber);
    if (existing?.finalized && finalized) return;
    if (!force && existing && now < existing.nextRefreshAt) return;

    const crawled = await this.crawledEpochTotals(epochNumber);
    try {
      const provided = mapEpoch(await this.client.getEpoch(epochNumber));
      this.crawlEpochCache.set(epochNumber, {
        row: crawled ? { ...provided, ...crawled.totals } : provided,
        nextRefreshAt: now + CardanoIndexer.CRAWL_EPOCH_REFRESH_MS,
        finalized,
        crawlComplete: crawled ? crawled.complete : null,
      });
    } catch {
      // Keep the last good snapshot (or the crawled totals alone), but retry transient/negative
      // results soon rather than suppressing enrichment for the rest of the five-day epoch.
      const base = existing?.row ?? (crawled ? this.bareEpochRow(epochNumber) : undefined);
      this.crawlEpochCache.set(epochNumber, {
        row: base && crawled ? { ...base, ...crawled.totals } : base,
        nextRefreshAt: now + CardanoIndexer.CRAWL_EPOCH_RETRY_MS,
        finalized: false,
        crawlComplete: crawled ? crawled.complete : (existing?.crawlComplete ?? null),
      });
    }
  }

  // Block, tx and fee totals from crawled blocks. Null unless the crawl started before the epoch;
  // complete once the cursor is past the epoch's last slot. Output and active stake come from the backend.
  // Before the epoch's first crawled block the totals are empty, but the epoch is still not complete.
  private async crawledEpochTotals(epochNumber: number): Promise<{ totals: Partial<Epoch>; complete: boolean } | null> {
    try {
      const cursor = await readCursor(cds.db as unknown as CapTransaction);
      if (cursor?.startSlot == null || cursor.startSlot >= epochStartSlot(this.client.network, epochNumber)) return null;
      const complete = cursor.lastSlot >= epochStartSlot(this.client.network, epochNumber + 1);
      const row = await cds.db.run(
        SELECT.one.from(Blocks)
          .columns('count(*) as blockCount', 'sum(txCount) as txCount', 'sum(fees) as fees', 'min(slot) as firstSlot', 'max(slot) as lastSlot')
          .where({ epochNumber })
      ) as { blockCount?: number | string; txCount?: number | string | null; fees?: unknown; firstSlot?: number | string | null; lastSlot?: number | string | null } | undefined;
      if (!row || Number(row.blockCount ?? 0) === 0) return { totals: {}, complete };
      // The slot gives the block time exactly; a time aggregate comes back in the database's own form.
      const timeOf = (slot: number | string | null | undefined) => slot == null ? null : slotToPosixSeconds(this.client.network, Number(slot));
      return {
        totals: {
          blockCount: Number(row.blockCount),
          txCount: Number(row.txCount ?? 0),
          fees: lovelaceSum(row.fees),
          firstBlockTime: timeOf(row.firstSlot),
          lastBlockTime: timeOf(row.lastSlot),
        },
        complete,
      };
    } catch (err) {
      logger.debug(`Crawled totals for epoch ${epochNumber} unavailable:`, err);
      return null;
    }
  }

  /** Epoch row with only the slot-derived bounds, for an epoch the backend cannot describe. */
  private bareEpochRow(epochNumber: number): Epoch {
    const network = this.client.network;
    const start = epochStartSlot(network, epochNumber);
    return {
      epoch: epochNumber,
      startTime: slotToPosixSeconds(network, start),
      endTime: slotToPosixSeconds(network, epochStartSlot(network, epochNumber + 1)),
      output: null,
      activeStake: null,
    };
  }

  // Writes block count, transaction count, fees and first and last block time of every epoch the
  // crawl covers in full, from the stored blocks. An epoch without a row gets one. No backend.
  async backfillEpochs(onProgress?: (p: EpochBackfillProgress) => void, shouldStop?: () => boolean): Promise<EpochBackfillProgress> {
    const progress: EpochBackfillProgress = { atEpoch: 0, toEpoch: 0, updated: 0, created: 0 };
    const cursor = await cds.tx((tx) => readCursor(tx as CapTransaction));
    if (cursor?.startSlot == null) return progress;
    const network = this.client.network;
    progress.toEpoch = epochOfSlot(network, cursor.lastSlot);
    for (let epoch = epochOfSlot(network, cursor.startSlot); epoch <= progress.toEpoch; epoch++) {
      await yieldToEventLoop();
      if (shouldStop?.()) break;
      const crawled = await this.crawledEpochTotals(epoch);
      if (crawled) {
        const totals = { ...crawled.totals, final: this.withFinal(this.bareEpochRow(epoch), Date.now(), crawled.complete).final };
        const outcome = await cds.tx(async (tx) => {
          const stored = await tx.run(SELECT.one.from(Epoch).columns('epoch', 'final').where({ epoch })) as { final?: boolean | null } | undefined;
          // partial crawled totals never replace a row that is already final
          if (stored?.final && !totals.final) return 'kept';
          if (stored) await tx.run(UPDATE.entity(Epoch).set(totals).where({ epoch }));
          else await tx.run(INSERT.into(Epoch).entries({ ...this.bareEpochRow(epoch), ...totals }));
          return stored ? 'updated' : 'created';
        });
        if (outcome === 'created') progress.created++;
        else if (outcome === 'updated') progress.updated++;
      }
      progress.atEpoch = epoch;
      onProgress?.({ ...progress });
    }
    logger.info(`epochs rebuilt from crawled blocks: ${progress.updated} updated, ${progress.created} created, up to epoch ${progress.toEpoch}`);
    return progress;
  }

  constructor(client: CardanoClient, txBuilder: CardanoTransactionBuilder) {
    this.client = client;
    this.txBuilder = txBuilder;
    txBuilder.setAddressUtxoSource?.((address) => this.localAddressUtxos(address));
    logger.info('CardanoIndexer instance created');
  }

  // Unspent outputs for the transaction builder. Null when the set cannot answer.
  // Reads through the running request's transaction, which stays idle unless it already holds its connection.
  private async localAddressUtxos(address: string): Promise<OdatanoUtxo[] | null> {
    if (!cds.db) return null;
    const tx = (cds.context ? cds.tx(cds.context) : cds.db) as unknown as CapTransaction;
    return (await this.localAddress(tx, address))?.utxos ?? null;
  }

  /** A transaction from the backend. 404 when the crawled chain answers for it alone. */
  async fetchTransaction(tx: CapTransaction, txHash: string): Promise<ProviderTransaction> {
    await readOutside(tx, (db) => this.refuseOutsideCrawl(db, 'getTransaction', `Transaction ${txHash}`));
    return this.client.getTransaction(txHash);
  }

  /** All UPSERTs run in the caller's transaction, so everything persists or nothing does. */
  async storeTransaction(tx: CapTransaction, providerTx: ProviderTransaction): Promise<CardanoTransaction> {
    const txRow = mapTransaction(providerTx);

    await tx.run(UPSERT.into(Transactions).entries(txRow))

    logger.debug(`indexTransaction: upserted transaction ${providerTx.hash}`);

    await this.writeTransactionChildren(tx, providerTx, txRow.txSeq as number);
    return txRow;
  }

  /** Reads a transaction from the backend and stores it. */
  async indexTransaction(tx: CapTransaction, txHash: string): Promise<CardanoTransaction> {
    return this.storeTransaction(tx, await this.fetchTransaction(tx, txHash));
  }

  /** Lazy path: inputs, outputs, their assets and metadata of one transaction. */
  private async writeTransactionChildren(tx: CapTransaction, providerTx: ProviderTransaction, txSeq: number): Promise<void> {
    if (providerTx.inputs) {
      const inputRows = mapTransactionInputs(txSeq, providerTx.inputs);
      const inputAssetRows = mapTransactionInputAssets(txSeq, providerTx.inputs);
      if (inputRows.length) await tx.run(UPSERT.into(TransactionInputs).entries(inputRows));
      if (inputAssetRows.length) await tx.run(UPSERT.into(TransactionInputAssetCopies).entries(inputAssetRows));
    }
    // outputs must not depend on the inputs branch
    if (providerTx.outputs) {
      const outputRows = mapTransactionOutputs(txSeq, providerTx.outputs);
      const outputAssetRows = mapTransactionOutputAssets(txSeq, providerTx.outputs);
      if (outputRows.length) await tx.run(UPSERT.into(TransactionOutputs).entries(outputRows));
      if (outputAssetRows.length) await tx.run(UPSERT.into(TransactionOutputAssets).entries(outputAssetRows));
    }
    const metadataRows = mapTransactionMetadata(providerTx.metadata || [], txSeq);
    if (metadataRows.length) await tx.run(UPSERT.into(TransactionMetadata).entries(metadataRows));
  }

  // An address and its ten newest transactions, read but not stored.
  // prefetched is address data the caller already fetched in a batch.
  async fetchAddress(tx: CapTransaction, addr: string, prefetched?: ProviderAddress): Promise<FetchedAddress> {
    const data = prefetched ?? await this.resolveAddress(tx, addr);
    logger.debug(`indexAddress: provider response for ${addr}: ${data.amount?.length ?? 0} amounts, ${data.utxos?.length ?? 0} utxos`);
    let transactions: FetchedAddressTransactions | null = null;
    try {
      transactions = await this.fetchAddressTransactions(tx, addr, 10);
    } catch (err) {
      const text = `indexAddressTransactions failed for address ${addr}: ${(err as Error).message}`;
      // No configured backend lists address transactions: that is the setup, not a failed read.
      if (this.client.supports('getAddressTransactions')) logger.error(text);
      else logger.debug(text);
    }
    return { address: addr, data, transactions };
  }

  /** Reads an address and its newest transactions, then stores them. */
  async indexAddress(tx: CapTransaction, addr: string, prefetched?: ProviderAddress): Promise<Address> {
    return this.storeAddress(tx, await this.fetchAddress(tx, addr, prefetched));
  }

  /** Stores what fetchAddress read: the address, its assets, UTxOs and newest transactions. */
  async storeAddress(tx: CapTransaction, fetched: FetchedAddress): Promise<Address> {
    const { address: addr, data: addrData } = fetched;
    const AddrEntity = mapAddress(addr, addrData, this.client.max_age_ms);
    const now = new Date().toISOString();
    const validFrom = AddrEntity.validFrom ?? now;
    const validTo = AddrEntity.validTo ?? now;

    await tx.run(UPSERT.into(Addresses).entries(AddrEntity));

    // Supplement address-level amounts with assets only present in UTxOs
    const addressAssetUnits = new Set(addrData.amount.filter(a => a.unit !== 'lovelace').map(a => a.unit));
    for (const utxo of addrData.utxos) {
      for (const amt of utxo.amount) {
        if (amt.unit === 'lovelace' || addressAssetUnits.has(amt.unit)) continue;
        addrData.amount.push(amt);
        addressAssetUnits.add(amt.unit);
      }
    }

    const assetEntities = mapAddressAssets(addr, validFrom, validTo, addrData.amount);

    logger.debug(`indexAddress: ${assetEntities.length} asset entities`);

    if (assetEntities.length > 0) {
      await tx.run(UPSERT.into(AddressAssets).entries(assetEntities));
    }

    // UTxOs are included in getAddress response
    const utxoEntities = mapAddressUtxos(addr, validFrom, validTo, addrData.utxos);

    logger.debug(`indexAddress: ${utxoEntities.length} utxo entities`);

    if (utxoEntities.length) {
      await tx.run(UPSERT.into(AddressUTxOs).entries(utxoEntities));
    }

    const utxoAssetEntities = mapAddressUtxoAssets(addrData.utxos, validFrom, validTo);
    logger.debug(`indexAddress: ${utxoAssetEntities.length} utxo asset entities`);

    if (utxoAssetEntities.length) {
      // Remove possible duplicates before upsert
      const seen = new Set<string>();
      const uniqueAssets = utxoAssetEntities.filter(asset => {
        const key = `${asset.utxo_address_address}|${asset.utxo_hash}|${asset.utxo_index}|${asset.unit}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      logger.debug(`indexAddress: ${utxoAssetEntities.length} assets, ${uniqueAssets.length} unique (removed ${utxoAssetEntities.length - uniqueAssets.length} duplicates)`);
      await tx.run(UPSERT.into(UTxOAssets).entries(uniqueAssets));
    }

    // Recent transactions are always stored with the address (regardless of asset presence)
    if (fetched.transactions) {
      try {
        const txEntities = await this.storeAddressTransactions(tx, fetched.transactions);
        if (txEntities.length > 0) {
          await tx.run(
            UPDATE.entity(Addresses).set({ hasTransactions: true }).where({ address: addr })
          );
          AddrEntity.hasTransactions = true;
        }
      } catch (err) {
        logger.error(`indexAddressTransactions failed for address ${addr}: ${(err as Error).message}`);
      }
    }

    return AddrEntity;
  }

  /** UTxOs of a payment credential, always fresh: the crawled set when it answers, else the backend. */
  async fetchCredentialUtxos(tx: CapTransaction, credHash: string): Promise<OdatanoUtxo[]> {
    const local = await this.localCredentialUtxos(tx, credHash);
    const utxos = local ?? await this.client.getCredentialUtxos(credHash);
    logger.debug(`indexCredentialUtxos: ${local ? 'crawled UTxO set' : 'provider'} returned ${utxos.length} utxos for credential ${credHash}`);
    return utxos;
  }

  /** Reads the UTxOs of a payment credential and stores them. */
  async indexCredentialUtxos(tx: CapTransaction, credHash: string): Promise<AddressUTxO[]> {
    return this.storeCredentialUtxos(tx, await this.fetchCredentialUtxos(tx, credHash));
  }

  /** Stores credential UTxOs. Rows are written without a parent Addresses row. */
  async storeCredentialUtxos(tx: CapTransaction, utxos: OdatanoUtxo[]): Promise<AddressUTxO[]> {
    if (utxos.length === 0) return [];

    // Koios returns UTxOs of every address form sharing the credential.
    // mapAddressUtxos keys rows by address, so group them first.
    const byAddress = new Map<string, OdatanoUtxo[]>();
    for (const u of utxos) {
      const list = byAddress.get(u.address) ?? [];
      list.push(u);
      byAddress.set(u.address, list);
    }

    const validFrom = new Date().toISOString();
    const validTo = new Date(Date.now() + this.client.max_age_ms).toISOString();
    const allRows: AddressUTxO[] = [];

    for (const [addr, group] of byAddress) {
      const utxoEntities = mapAddressUtxos(addr, validFrom, validTo, group);
      if (utxoEntities.length) {
        await tx.run(UPSERT.into(AddressUTxOs).entries(utxoEntities));
      }

      const utxoAssetEntities = mapAddressUtxoAssets(group, validFrom, validTo);
      if (utxoAssetEntities.length) {
        const seen = new Set<string>();
        const uniqueAssets = utxoAssetEntities.filter(asset => {
          const key = `${asset.utxo_address_address}|${asset.utxo_hash}|${asset.utxo_index}|${asset.unit}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        await tx.run(UPSERT.into(UTxOAssets).entries(uniqueAssets));
      }

      allRows.push(...(utxoEntities as AddressUTxO[]));
    }

    logger.debug(`indexCredentialUtxos: indexed ${allRows.length} utxos across ${byAddress.size} addresses`);
    return allRows;
  }

  // Credential UTxOs from the crawled set. Null when the set cannot answer yet.
  // An address first used in the last confirmationDepth blocks is not in the set yet.
  private async localCredentialUtxos(tx: CapTransaction, credHash: string): Promise<OdatanoUtxo[] | null> {
    const stored = await readOutside(tx, async (db) => {
      if (!(await this.localCoverage(db))?.ledger || !(await this.paymentCredentialsReady())) return null;
      const rows = await db.run(
        SELECT.from(LedgerAddresses).columns('address').where({ paymentCredential: credHash })
      ) as Array<{ address: string }>;
      const addresses = (rows ?? []).map(r => r.address);
      return addresses.length ? this.ledgerUtxosOf(db, addresses) : [];
    });
    if (!stored) return null;
    return this.unspentAtNode(stored);
  }

  // Crawled outputs checked against the node by output reference, to drop what was spent after
  // the cursor. The node's address query would scan its whole UTxO set. Falls back to the set as is.
  private async unspentAtNode(rows: OdatanoUtxo[]): Promise<OdatanoUtxo[]> {
    if (rows.length === 0) return rows;
    try {
      const unspent = new Map<string, OdatanoUtxo>();
      for (const refChunk of chunk(rows, CardanoIndexer.OUTREF_CHUNK)) {
        const live = await this.client.getUnspentOutputs(refChunk.map(u => ({ txHash: u.txHash, outputIndex: u.outputIndex })));
        if (live === null) return rows;
        for (const u of live) unspent.set(`${u.txHash}#${u.outputIndex}`, u);
      }
      // The node's answer names the reference script, which a snapshot row from a file import lacks
      return rows.flatMap(u => {
        const live = unspent.get(`${u.txHash}#${u.outputIndex}`);
        if (!live) return [];
        return [{ ...u, scriptRef: u.scriptRef ?? live.scriptRef ?? undefined, scriptRefCbor: live.scriptRefCbor ?? u.scriptRefCbor }];
      });
    } catch (err) {
      logger.warn(`unspent check of ${rows.length} crawled outputs failed, answering as of the cursor: ${(err as Error)?.message ?? err}`);
      return rows;
    }
  }

  /** Unspent `LedgerUTxOs` (+ assets) of the given addresses in the provider UTxO shape. */
  private async ledgerUtxosOf(tx: CapTransaction, addresses: string[]): Promise<OdatanoUtxo[]> {
    const out: OdatanoUtxo[] = [];
    for (const addrChunk of chunk(addresses, IN_CHUNK)) {
      const utxos = await tx.run(
        SELECT.from(LedgerUTxOs).where({ address: { in: addrChunk }, spentTxHash: null })
      ) as Array<Record<string, unknown>>;
      const amounts = await this.ledgerAmounts(tx, utxos ?? []);
      for (const u of utxos ?? []) {
        const txHash = String(u.txHash);
        const outputIndex = Number(u.outputIndex);
        out.push({
          txHash,
          outputIndex,
          address: String(u.address),
          amount: amounts.get(`${txHash}#${outputIndex}`) ?? [],
          blockHash: '',
          datumHash: (u.utxo_dataHash as string | null) ?? undefined,
          inlineDatum: (u.utxo_inlineDatum as string | null) ?? null,
          scriptRef: (u.utxo_referenceScriptHash as string | null) ?? undefined,
          scriptRefSize: u.utxo_referenceScriptSize == null ? null : Number(u.utxo_referenceScriptSize),
          scriptRefType: (u.utxo_referenceScriptType as ReferenceScriptType | null) ?? null,
        });
      }
    }
    return out;
  }

  // True once every Shelley address row has its payment credential.
  // Until then a background fill runs and callers use the provider.
  async paymentCredentialsReady(): Promise<boolean> {
    if (this.credentialsReady) return true;
    if (!this.credentialFill) {
      const generation = this.credentialGeneration;
      this.credentialFill = backfillPaymentCredentials()
        .then((n) => {
          if (generation !== this.credentialGeneration) return;
          this.credentialsReady = true;
          if (n > 0) logger.info(`payment credentials filled for ${n} ledger addresses`);
        })
        .catch((err: unknown) => logger.error('payment credential fill failed (retried on the next lookup):', err))
        .finally(() => { this.credentialFill = null; });
    }
    return false;
  }

  /** The ledger tables were replaced (re-import): the credential column has to be filled again. */
  resetPaymentCredentials(): void {
    this.credentialGeneration++;
    this.credentialsReady = false;
  }

  // Skips getAddress, so it works on backends without address aggregation such as Ogmios.
  async indexAddressUtxos(tx: CapTransaction, addr: string): Promise<AddressUTxO[]> {
    return this.storeAddressUtxos(tx, addr, await this.fetchAddressUtxos(addr));
  }

  /** The UTxOs of an address from the backend. */
  async fetchAddressUtxos(addr: string): Promise<OdatanoUtxo[]> {
    return this.client.getAddressUtxos(addr);
  }

  // Stores an address known only from its UTxOs, for backends without address aggregation such as
  // Ogmios: the Addresses row with balance and type, its assets and UTxOs, no transactions.
  async storeAddressFromUtxos(tx: CapTransaction, addr: string, utxos: OdatanoUtxo[]): Promise<Address> {
    return this.storeAddress(tx, { address: addr, data: addressFromUtxos(addr, utxos), transactions: null });
  }

  /** Stores the UTxOs of an address. Writes no parent Addresses row. */
  async storeAddressUtxos(tx: CapTransaction, addr: string, utxos: OdatanoUtxo[]): Promise<AddressUTxO[]> {
    logger.debug(`indexAddressUtxos: provider returned ${utxos.length} utxos for ${addr}`);

    const validFrom = new Date().toISOString();
    const validTo = new Date(Date.now() + this.client.max_age_ms).toISOString();

    const utxoEntities = mapAddressUtxos(addr, validFrom, validTo, utxos);
    if (utxoEntities.length) {
      await tx.run(UPSERT.into(AddressUTxOs).entries(utxoEntities));
    }

    const utxoAssetEntities = mapAddressUtxoAssets(utxos, validFrom, validTo);
    if (utxoAssetEntities.length) {
      const seen = new Set<string>();
      const uniqueAssets = utxoAssetEntities.filter(asset => {
        const key = `${asset.utxo_address_address}|${asset.utxo_hash}|${asset.utxo_index}|${asset.unit}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      await tx.run(UPSERT.into(UTxOAssets).entries(uniqueAssets));
    }

    return utxoEntities as AddressUTxO[];
  }

  // Evicts cached rows a submitted tx made stale: its spent inputs and its output addresses.
  // A lagging backend may still return the old state on refetch.
  async invalidateUtxoCacheForTx(
    tx: CapTransaction,
    targets: TxCacheTargets,
    extraAddresses: string[] = []
  ): Promise<void> {
    const addresses = [...new Set([...targets.outputAddresses, ...extraAddresses])];
    for (const address of addresses) {
      await tx.run(DELETE.from(UTxOAssets).where({ utxo_address_address: address }));
      await tx.run(DELETE.from(AddressUTxOs).where({ address_address: address }));
      await tx.run(DELETE.from(AddressAssets).where({ address_address: address }));
      await tx.run(DELETE.from(Addresses).where({ address }));
    }
    for (const input of targets.inputs) {
      await tx.run(DELETE.from(UTxOAssets).where({ utxo_hash: input.txHash, utxo_index: input.outputIndex }));
      await tx.run(DELETE.from(AddressUTxOs).where({ hash: input.txHash, index: input.outputIndex }));
    }
    if (addresses.length || targets.inputs.length) {
      logger.debug(`Invalidated UTxO cache: ${addresses.length} address(es), ${targets.inputs.length} spent input ref(s)`);
    }
  }

  /** Index address transactions (separate from indexAddress for lazy loading). */
  async indexAddressTransactions(tx: CapTransaction, addr: string, limit: number): Promise<AddressTransaction[]> {
    return this.storeAddressTransactions(tx, await this.fetchAddressTransactions(tx, addr, limit));
  }

  // The newest transactions of an address, read but not stored.
  // Rows this address already has stay as stored; only new hashes are fetched.
  async fetchAddressTransactions(tx: CapTransaction, addr: string, limit: number): Promise<FetchedAddressTransactions> {
    logger.debug(`indexAddressTransactions: fetching transactions for ${addr}`);

    const local = await readOutside(tx, (db) => this.localAddressTransactions(db, addr, limit));
    const keepLocal = (): FetchedAddressTransactions => ({ rows: local!.rows, newRows: local!.rows, transactions: new Map() });
    if (local && (local.complete || local.rows.length >= limit)) return keepLocal();

    // Hash-only listing (one API call)
    let txHashes: string[];
    try {
      txHashes = await this.client.getAddressTransactionHashes(addr, limit);
    } catch (err) {
      // No backend with address history: what the crawled set holds is the best answer there is.
      if (local && (err instanceof ProviderUnavailableError || err instanceof AllBackendsFailedError)) return keepLocal();
      throw err;
    }

    logger.debug(`indexAddressTransactions: found ${txHashes.length} tx hashes for ${addr}`);

    if (txHashes.length === 0) return { rows: [], newRows: [], transactions: new Map() };

    const stored = await readOutside(tx, async (db) => {
      const known = (await db.run(
        SELECT.from(AddressTransactions).where({ address_address: addr, tx_hash: { in: txHashes } })
      ) as AddressTransaction[] | undefined) ?? [];
      const knownHashes = new Set(known.map(r => r.tx_hash));
      const newHashes = txHashes.filter(h => !knownHashes.has(h));
      return { known, newHashes, unstored: newHashes.length ? await this.unstoredTransactionHashes(db, newHashes) : [] };
    });
    const { known, newHashes } = stored;
    if (!newHashes.length) return { rows: sortAddressTransactions(known), newRows: [], transactions: new Map() };

    const transactions = stored.unstored.length
      ? await this.client.getTransactionsBatch(stored.unstored)
      : new Map<string, ProviderTransaction>();

    // The net amounts need the inputs and outputs of every new transaction.
    // A transaction that is stored already is read again, but not written.
    const allTxData: ProviderTransaction[] = [];
    const missingFromBatch: string[] = [];

    for (const hash of newHashes) {
      const fromBatch = transactions.get(hash);
      if (fromBatch) {
        allTxData.push(fromBatch);
      } else {
        missingFromBatch.push(hash);
      }
    }

    if (missingFromBatch.length > 0) {
      const fetched = await this.client.getTransactionsBatch(missingFromBatch);
      for (const hash of missingFromBatch) {
        const providerTx = fetched.get(hash);
        if (providerTx) allTxData.push(providerTx);
      }
    }

    const newRows = mapAddressTransactions(addr, allTxData);
    logger.debug({ count: newRows.length }, 'indexAddressTransactions: transaction entities');

    return { rows: sortAddressTransactions([...known, ...newRows]), newRows, transactions };
  }

  // Stores what fetchAddressTransactions read and returns the rows to answer with.
  // No TTL, because a row per address and confirmed tx never changes.
  async storeAddressTransactions(tx: CapTransaction, fetched: FetchedAddressTransactions): Promise<AddressTransaction[]> {
    await this.storeTransactions(tx, fetched.transactions);
    if (fetched.newRows.length) await tx.run(UPSERT.into(AddressTransactions).entries(fetched.newRows));
    return fetched.rows;
  }

  /** Link an address to a signing request for address-based queries. */
  async indexAddressSigningRequests(tx: CapTransaction, addr: string, signingRequestId: string): Promise<void> {
    logger.debug(`indexAddressSigningRequests: linking address ${addr} to signing request ${signingRequestId}`);

    const addressSigningRequestEntity = mapAddressSigningRequest(addr, signingRequestId);

    await tx.run(UPSERT.into(AddressSigningRequests).entries(addressSigningRequestEntity));

    logger.debug(`indexAddressSigningRequests: linked address ${addr} to signing request ${signingRequestId}`);
  }

  /** Link an address to a transaction build for address-based queries. */
  async indexAddressTransactionBuilds(tx: CapTransaction, addr: string, buildId: string): Promise<void> {
    logger.debug(`indexAddressTransactionBuilds: linking address ${addr} to build ${buildId}`);

    const addressTransactionBuildEntity = mapAddressTransactionBuild(addr, buildId);

    await tx.run(UPSERT.into(AddressTransactionBuilds).entries(addressTransactionBuildEntity));

    logger.debug(`indexAddressTransactionBuilds: linked address ${addr} to build ${buildId}`);
  }

  /** Index the metadata rows of a transaction. */
  async indexTransactionMetadata(tx: CapTransaction, tx_hash: string): Promise<TransactionMetadata[]> {
    return this.storeTransactionMetadata(tx, await this.fetchTransactionMetadata(tx, tx_hash));
  }

  /** Metadata of a transaction from the backend. Null when the transaction is known to have none. */
  async fetchTransactionMetadata(tx: CapTransaction, tx_hash: string): Promise<FetchedTransactionMetadata | null> {
    const isStored = (db: CapTransaction) => db.run(SELECT.one.from(Transactions).columns('hash').where({ hash: tx_hash }));
    // A crawled transaction without metadata rows has no metadata.
    const crawledWithout = await readOutside(tx, async (db) => {
      if (!(await this.crawlAnswers(db, 'getTransactionMetadata'))) return false;
      if (await isStored(db)) return true;
      await this.refuseOutsideCrawl(db, 'getTransactionMetadata', `Transaction ${tx_hash}`);
      return false;
    });
    if (crawledWithout) return null;
    try {
      return { txHash: tx_hash, metadata: await this.client.getTransactionMetadata(tx_hash) };
    } catch (err) {
      // providers answer "not found" for a transaction without metadata; a stored transaction has none
      if (isNotFoundOnAllBackends(err) && await readOutside(tx, isStored)) return null;
      throw err;
    }
  }

  /** Stores the metadata rows of a transaction and returns them. */
  async storeTransactionMetadata(tx: CapTransaction, fetched: FetchedTransactionMetadata | null): Promise<TransactionMetadata[]> {
    if (!fetched) return [];
    const stored = await tx.run(SELECT.one.from(Transactions).columns('txSeq').where({ hash: fetched.txHash })) as { txSeq?: number | string | null } | undefined;
    const rows = mapTransactionMetadata(fetched.metadata, stored?.txSeq == null ? null : Number(stored.txSeq));
    if (rows.length) {
      await tx.run(UPSERT.into(TransactionMetadata).entries(rows))
    }
    return rows;
  }

  /** Index the network information; circulating supply comes from the crawled UTxO set when it is current. */
  async indexNetworkInformation(tx: CapTransaction): Promise<NetworkInformation> {
    return this.storeNetworkInformation(tx, await this.fetchNetworkInformation(tx));
  }

  /** The network information row, read but not stored. */
  async fetchNetworkInformation(tx: CapTransaction): Promise<NetworkInformation> {
    return mapNetworkInfo(await this.resolveNetworkInformation(tx), this.client.max_age_ms, this.client.network);
  }

  async storeNetworkInformation(tx: CapTransaction, netEntity: NetworkInformation): Promise<NetworkInformation> {
    await tx.run(UPSERT.into(NetworkInformation).entries(netEntity));
    return netEntity;
  }

  /** Network information from the backend; circulating supply from the crawled UTxO set when current. */
  async resolveNetworkInformation(tx: CapTransaction): Promise<ProviderNetworkInformation> {
    const netInfo = await this.client.getNetworkInformation();
    const total = (await this.localCoverage(tx))?.ledgerLovelace;
    const circulating = total == null ? null : lovelaceSum(total);
    return circulating === null ? netInfo : { ...netInfo, supply: { ...netInfo.supply, circulating } };
  }

  /** Index a block by hash, with best-effort epoch enrichment. */
  async indexBlock(tx: CapTransaction, blockHash: string): Promise<Block> {
    return this.storeBlock(tx, await this.fetchBlock(tx, blockHash));
  }

  /** A block and its epoch from the backend. 404 when the crawled chain answers for it alone. */
  async fetchBlock(tx: CapTransaction, blockHash: string): Promise<FetchedBlock> {
    await readOutside(tx, (db) => this.refuseOutsideCrawl(db, 'getBlock', `Block ${blockHash}`));
    return this.withEpoch(await this.client.getBlock(blockHash));
  }

  private async withEpoch(block: BlockData): Promise<FetchedBlock> {
    try {
      return { block, epoch: mapEpoch(await this.client.getEpoch(block.epoch!)) };
    } catch {
      // Epoch data may not be available (e.g., Koios drops old/in-progress epochs)
      return { block };
    }
  }

  // Writes the memo's epoch rows that are new, or that turn final with this block. Their totals were
  // read before the write, so a block in a later epoch completes them. A row already final keeps them.
  private async writeCrawlEpochs(tx: CapTransaction, slot: number): Promise<void> {
    const now = Date.now();
    const due: Array<{ entry: { row: Epoch; crawlComplete: boolean | null }; row: Epoch; complete: boolean | null }> = [];
    for (const [epochNo, entry] of this.crawlEpochCache) {
      if (!entry.row) continue;
      const complete = entry.crawlComplete === false && slot >= epochStartSlot(this.client.network, epochNo + 1) ? true : entry.crawlComplete;
      const row = this.withFinal(entry.row, now, complete ?? undefined);
      const written = this.crawlEpochWritten.get(entry.row);
      if (written !== undefined && (written || !row.final)) continue;
      due.push({ entry: entry as { row: Epoch; crawlComplete: boolean | null }, row, complete });
    }
    if (!due.length) return;
    const open = due.filter((d) => !d.row.final).map((d) => Number(d.row.epoch));
    const finalRows = open.length
      ? await tx.run(SELECT.from(Epoch).columns('epoch').where({ epoch: { in: open }, final: true })) as Array<{ epoch: number }> | undefined
      : [];
    const finalStored = new Set((finalRows ?? []).map((r) => Number(r.epoch)));
    const writable = due.filter((d) => d.row.final || !finalStored.has(Number(d.row.epoch))).map((d) => d.row);
    if (writable.length) await tx.run(UPSERT.into(Epoch).entries(writable));
    this.pendingCommit.push(() => {
      for (const d of due) {
        d.entry.crawlComplete = d.complete;
        this.crawlEpochWritten.set(d.entry.row, d.row.final === true);
      }
    });
  }

  /** Stores a block and, when it was read, its epoch. */
  async storeBlock(tx: CapTransaction, fetched: FetchedBlock): Promise<Block> {
    if (fetched.epoch) await this.storeEpoch(tx, fetched.epoch);
    const blockEntity = mapBlock(fetched.block, fetched.epoch);
    await tx.run(UPSERT.into(Block).entries(blockEntity));
    return blockEntity;
  }

  // Indexes a whole block for the crawler with one UPSERT per table in the caller's transaction.
  // The block persists atomically. resolveInputs() fills bare chain-sync inputs first.
  async indexBlockFull(tx: CapTransaction, blockData: BlockData, txs: ProviderTransaction[]): Promise<void> {
    // Memo updates of a rolled-back attempt must not survive into this one.
    this.pendingCommit = [];
    // Epoch from the memo prefetchCrawlEpoch filled before the transaction. No backend call runs
    // here: a block whose epoch is not cached is stored without it, the next prefetch fills it.
    let epoch: Epoch | undefined;
    if (blockData.epoch != null) {
      epoch = this.crawlEpochCache.get(blockData.epoch)?.row;
      await this.writeCrawlEpochs(tx, blockData.slot ?? 0);
    }
    // Ledger state (crawler.utxoSet): only blocks AFTER the anchor the imported set describes.
    // Decided up front so input resolution and the ledger apply share one read of the set.
    const ledgerDue = this.crawlUtxoSet && this.utxoAnchor != null && (blockData.slot ?? 0) > this.utxoAnchor.slot;
    const priorInvalidation = ledgerDue ? this.ledgerInvalidation : null;
    let anchorVerified = false;
    if (ledgerDue && !priorInvalidation) {
      anchorVerified = this.utxoAnchorVerified;
      if (!anchorVerified) {
        const anchor = this.utxoAnchor!;
        anchorVerified = await this.verifyUtxoAnchor(tx, anchor);
        // Remembered only once this transaction commits, like the other crawl memos.
        if (anchorVerified) this.pendingCommit.push(() => { if (this.utxoAnchor === anchor) this.utxoAnchorVerified = true; });
      }
    }
    const ledgerLookup: LedgerLookup | undefined = anchorVerified
      ? { hashes: new Set(), rows: new Map(), assets: new Map() }
      : undefined;

    // Backfill chain-sync inputs (empty address/amount) from local outputs, then settle
    // the fee of any phase-2 failure. Both run before the block row is written, because a
    // corrected fee changes the block's fee total.
    await this.resolveInputs(tx, txs, ledgerLookup);
    // an input without a copy reads its assets from its output, so every stored output must be found
    const byReference = !this.crawlInputAssetCopies;
    if (byReference) await this.referenceStoredOutputs(tx, txs);
    this.applyCollateralFees(blockData, txs);
    this.applyDeposits(txs);

    // The account snapshot derives credited amounts only over blocks whose withdrawals are stored.
    const withdrawalsReported = this.crawlCertificates && txs.every(t => t.withdrawals !== undefined);
    // the table itself: the read projection does not carry this bookkeeping column
    await tx.run(UPSERT.into(BlocksTable).entries({ ...mapBlock(blockData, epoch), withdrawalsReported }));
    await this.removeStaleTxSeqs(tx, txs);

    // One bulk UPSERT per table. NUL safety for PostgreSQL is enforced by the db-level hook in
    // srv/utils/db-sanitize.ts, not per call site.
    const txRows = txs.map(t => mapTransaction(t));
    const inputRows = txs.flatMap(t => mapTransactionInputs(transactionSeq(t), t.inputs ?? [], byReference));
    const inputAssetRows = txs.flatMap(t => mapTransactionInputAssets(transactionSeq(t), t.inputs ?? [], byReference));
    const outputRows = txs.flatMap(t => mapTransactionOutputs(transactionSeq(t), t.outputs ?? []));
    const outputAssetRows = txs.flatMap(t => mapTransactionOutputAssets(transactionSeq(t), t.outputs ?? []));
    const metadataRows = txs.flatMap(t => mapTransactionMetadata(t.metadata ?? [], transactionSeq(t)));
    // Certificates are keyed (tx, certIndex, kind), withdrawals and credits (tx, stakeAddress), so a
    // re-crawl is idempotent and a reorg removes them with their tx.
    const certificateRows = this.crawlCertificates
      ? txs.flatMap(t => mapTransactionCertificates(t.hash, t.certificates ?? []))
      : [];
    const withdrawalRows = this.crawlCertificates
      ? txs.flatMap(t => mapTransactionWithdrawals(t.hash, t.withdrawals ?? []))
      : [];
    const creditRows = this.crawlCertificates
      ? txs.flatMap(t => mapTransactionCredits(t.hash, t.credits ?? []))
      : [];
    if (this.crawlCertificates) this.warnIfCertificatesUnreported(txs);
    // Redeemers and witness datums come with the block on chain-sync; keyed by tx like the certificates.
    const redeemerRows = txs.flatMap(t => mapTransactionRedeemers(t.hash, t.redeemers ?? []));
    const datumRows = txs.flatMap(t => mapTransactionDatums(t.hash, t.datums ?? []));
    // Mint and burn rows are keyed by unit and tx, so a re-crawl is idempotent.
    // A reorg removes them with their transactions.
    const assetHistoryRows = this.crawlAssetHistory ? this.buildAssetHistoryRows(blockData, txs) : [];

    if (txRows.length) await tx.run(UPSERT.into(Transactions).entries(txRows));
    if (inputRows.length) await tx.run(UPSERT.into(TransactionInputs).entries(inputRows));
    if (inputAssetRows.length) await tx.run(UPSERT.into(TransactionInputAssetCopies).entries(inputAssetRows));
    if (outputRows.length) await tx.run(UPSERT.into(TransactionOutputs).entries(outputRows));
    if (outputAssetRows.length) await tx.run(UPSERT.into(TransactionOutputAssets).entries(outputAssetRows));
    if (metadataRows.length) await tx.run(UPSERT.into(TransactionMetadata).entries(metadataRows));
    if (certificateRows.length) await tx.run(UPSERT.into(TransactionCertificates).entries(certificateRows));
    if (withdrawalRows.length) await tx.run(UPSERT.into(TransactionWithdrawals).entries(withdrawalRows));
    if (creditRows.length) await tx.run(UPSERT.into(TransactionCredits).entries(creditRows));
    if (redeemerRows.length) await tx.run(UPSERT.into(TransactionRedeemers).entries(redeemerRows));
    if (datumRows.length) await tx.run(UPSERT.into(TransactionDatums).entries(datumRows));
    // after the transactions moved here, so a rolled-back block they pointed at is no longer kept
    await this.removeSupersededBlocks(tx, blockData);
    // Same transaction, so the UTxO set can never be a block ahead of or behind the cursor.
    if (ledgerDue) {
      if (priorInvalidation) {
        // Decided in an earlier attempt of this block whose transaction rolled back: re-write
        // the verdict so whichever attempt commits carries it; nothing is applied meanwhile.
        await setUtxoSetState(tx, { status: 'invalid', error: priorInvalidation.slice(0, 500) });
      } else if (ledgerLookup) {
        const ledger = await applyBlockToLedger(tx, blockData, txs, ledgerLookup);
        if (ledger.missing) {
          logger.warn(
            `ledger: block ${blockData.hash} consumed ${ledger.missing} outpoint(s) with no open row: ` +
            'the set is incomplete relative to the crawl (snapshot gap?); balances of those addresses drift'
          );
        }
      }
    }
    if (assetHistoryRows.length) {
      await tx.run(UPSERT.into(AssetHistory).entries(assetHistoryRows));
      if (blockData.height != null) await applyBlockAssetSupply(tx, assetHistoryRows, blockData.height);
    }

    // Catalogue last; collecting the units is skipped entirely when the catalogue is off.
    const newAssets = this.crawlAssetCatalogue === 'off'
      ? 0
      : await this.ensureAssetRows(tx, this.collectBlockUnits(txs, assetHistoryRows), blockData.slot);
    // A reference NFT moved or minted in this block carries the current CIP-68 metadata of its token.
    await applyReferenceDatums(tx, txs);

    logger.debug(
      `indexBlockFull: block ${blockData.hash}: ${txs.length} txs, ${outputRows.length} outputs, ` +
      `${assetHistoryRows.length} mint/burn, ${newAssets} new assets`
    );
  }

  // Drops unreferenced Block rows at the same height. They are lazily indexed tips
  // that were rolled back, which no crawler reorg covers.
  private async removeSupersededBlocks(tx: CapTransaction, blockData: BlockData): Promise<void> {
    if (blockData.height == null) return;
    const others = await tx.run(
      SELECT.from(Blocks).columns('hash').where({ height: blockData.height, hash: { '!=': blockData.hash } })
    ) as Array<{ hash: string }>;
    if (!others?.length) return;
    const hashes = others.map(r => r.hash);
    const referenced = await tx.run(
      SELECT.distinct.from(Transactions).columns('blockHash').where({ blockHash: { in: hashes } })
    ) as Array<{ blockHash: string }>;
    const keep = new Set((referenced ?? []).map(r => r.blockHash));
    const stale = hashes.filter(h => !keep.has(h));
    if (!stale.length) return;
    await tx.run(DELETE.from(Blocks).where({ hash: { in: stale } }));
    logger.info(`indexBlockFull: removed ${stale.length} superseded block row(s) at height ${blockData.height}`);
  }

  // Drops the rows of transactions that do not belong where this block puts them: another fork's
  // transactions in this block's slot, and this block's transactions stored at another position.
  // Their input and output rows would mix with ours or stay behind without a transaction.
  private async removeStaleTxSeqs(tx: CapTransaction, txs: ProviderTransaction[]): Promise<void> {
    if (!txs.length) return;
    const ours = new Map(txs.map(t => [t.hash, transactionSeq(t)]));
    const slot = txs[0].slot;
    const inSlot = await tx.run(
      SELECT.from(Transactions).columns('hash', 'txSeq')
        .where({ txSeq: { between: txSeqOf(slot, 0), and: txSeqOf(slot + 1, 0) - 1 } })
    ) as TxKey[];
    const stale = new Map<string, TxKey>();
    const note = (r: TxKey) => { if (Number(r.txSeq) !== ours.get(r.hash)) stale.set(`${r.hash}|${r.txSeq}`, r); };
    for (const r of inSlot ?? []) note(r);
    for (const hashChunk of chunk([...ours.keys()], IN_CHUNK)) {
      const stored = await tx.run(
        SELECT.from(Transactions).columns('hash', 'txSeq').where({ hash: { in: hashChunk } })
      ) as TxKey[];
      for (const r of stored ?? []) if (r.txSeq != null) note(r);
    }
    if (!stale.size) return;
    await deleteTransactionRows(tx, [...stale.values()]);
    logger.info(`indexBlockFull: removed ${stale.size} transaction(s) stored at another position than slot ${slot} gives them`);
  }

  // Warns once when certificates are on but the source does not report them.
  // An empty array means none and is no warning.
  private warnIfCertificatesUnreported(txs: ProviderTransaction[]): void {
    if (this.certificatesUnreportedWarned || !txs.length) return;
    if (txs.some(t => t.certificates !== undefined)) return;
    this.certificatesUnreportedWarned = true;
    logger.warn(
      'crawler.certificates is enabled but the active source reports no certificates/withdrawals. ' +
      'TransactionCertificates/TransactionWithdrawals stay empty until ' +
      'the crawl runs on Ogmios chain-sync or Koios'
    );
  }

  // Fills bare chain-sync inputs from this block's outputs, then the UTxO set, then the DB.
  // Inputs that already carry an address are skipped. Where `wantsAmount` says no for an input,
  // the asset rows of its spent output are not read and its amount stays as it is.
  async resolveInputs(
    tx: CapTransaction, txs: ProviderTransaction[], ledger?: LedgerLookup, wantsAmount?: (input: TxInputLine) => boolean,
  ): Promise<void> {
    const amountWanted = (input: TxInputLine): boolean => !wantsAmount || wantsAmount(input);
    // 1. In-memory index of this block's outputs (txHash#outputIndex -> output)
    const blockOutputs = new Map<string, TxOutputLine>();
    const blockSeqs = new Map<string, number>();
    for (const t of txs) {
      blockSeqs.set(t.hash, transactionSeq(t));
      for (const o of t.outputs ?? []) blockOutputs.set(`${t.hash}#${o.outputIndex}`, o);
    }

    // 2. Collect inputs still needing resolution after the same-block pass
    const unresolved: { input: TxInputLine; key: string }[] = [];
    for (const t of txs) {
      for (const input of t.inputs ?? []) {
        const key = `${input.txHash}#${input.outputIndex}`;
        const local = blockOutputs.get(key);
        // an output of this block is stored with it
        if (local) input.spentTxSeq = blockSeqs.get(input.txHash) ?? null;
        if (input.address) continue; // already resolved by the backend
        if (local) {
          input.address = local.address;
          input.amount = local.amount ?? [];
          copyUtxoData(input, utxoDataOf(local));
        } else {
          unresolved.push({ input, key });
        }
      }
    }
    if (!unresolved.length) return;

    // 3. With the ledger due for this block, its UTxO rows answer first; the ledger apply
    //    reuses the same lookup instead of reading these outpoints a second time.
    // source transactions of which an input needs its amount; all of them without the predicate
    const amountHashes = wantsAmount ? new Set(unresolved.filter(u => wantsAmount(u.input)).map(u => u.input.txHash)) : undefined;
    if (ledger) {
      await readLedgerOutputs(tx, unresolved.map(u => u.input.txHash), ledger, amountHashes);
      for (let i = unresolved.length - 1; i >= 0; i--) {
        const row = ledger.rows.get(unresolved[i].key);
        if (!row) continue;
        unresolved[i].input.address = row.address;
        if (amountWanted(unresolved[i].input)) unresolved[i].input.amount = ledgerRowAmount(row, ledger.assets.get(unresolved[i].key));
        copyUtxoData(unresolved[i].input, row);
        unresolved.splice(i, 1);
      }
      if (!unresolved.length) return;
    }

    // 4. Batch-read prior-block outputs from the DB, chunked so a dense block's input set
    //    never exceeds a driver's bind-variable cap
    const sourceHashes = [...new Set(unresolved.map(u => u.input.txHash))];
    const hashBySeq = new Map<string, string>();
    for (const k of await readTxKeys(tx, sourceHashes)) {
      if (k.txSeq != null) hashBySeq.set(seqKey(k.txSeq), k.hash);
    }
    const outByKey = new Map<string, StoredOutputRow>();
    const amtByKey = new Map<string, Amount[]>();
    for (const seqChunk of chunk([...hashBySeq.keys()].map(Number), IN_CHUNK)) {
      const assetSeqs = amountHashes ? seqChunk.filter(s => amountHashes.has(hashBySeq.get(seqKey(s))!)) : seqChunk;
      const [outRows, assetRows] = await Promise.all([
        tx.run(SELECT.from(TransactionOutputs).where({ txSeq: { in: seqChunk } })),
        assetSeqs.length ? tx.run(SELECT.from(TransactionOutputAssets).where({ output_txSeq: { in: assetSeqs } })) : [],
      ]);
      for (const r of outRows as StoredOutputRow[]) {
        outByKey.set(`${hashBySeq.get(seqKey(r.txSeq))}#${r.outputIndex}`, r);
      }
      for (const r of assetRows as Array<{ output_txSeq: number | string; output_outputIndex: number; unit: string; asset_quantity: unknown }>) {
        const k = `${hashBySeq.get(seqKey(r.output_txSeq))}#${r.output_outputIndex}`;
        const list = amtByKey.get(k) ?? [];
        list.push({ unit: r.unit, quantity: String(r.asset_quantity) });
        amtByKey.set(k, list);
      }
    }

    for (const { input, key } of unresolved) {
      const out = outByKey.get(key);
      if (out?.address_address != null) input.address = out.address_address;
      if (out) {
        copyUtxoData(input, out);
        input.spentTxSeq = Number(out.txSeq);
      }
      const amt = amtByKey.get(key);
      if (amt) input.amount = amt;
    }
  }

  // Marks the inputs whose spent output is stored from an earlier block, so they can point at it.
  private async referenceStoredOutputs(tx: CapTransaction, txs: ProviderTransaction[]): Promise<void> {
    const open = txs.flatMap(t => t.inputs ?? []).filter(i => i.spentTxSeq == null && i.txHash);
    if (!open.length) return;
    const seqByHash = new Map<string, number>();
    for (const k of await readTxKeys(tx, [...new Set(open.map(i => i.txHash))])) {
      if (k.txSeq != null) seqByHash.set(k.hash, Number(k.txSeq));
    }
    const stored = new Set<string>();
    for (const seqChunk of chunk([...new Set(seqByHash.values())], IN_CHUNK)) {
      const rows = await tx.run(
        SELECT.from(TransactionOutputs).columns('txSeq', 'outputIndex').where({ txSeq: { in: seqChunk } })
      ) as Array<{ txSeq: number | string; outputIndex: number }>;
      for (const r of rows ?? []) stored.add(`${seqKey(r.txSeq)}#${Number(r.outputIndex)}`);
    }
    for (const input of open) {
      const seq = seqByHash.get(input.txHash);
      if (seq != null && stored.has(`${seqKey(seq)}#${input.outputIndex}`)) input.spentTxSeq = seq;
    }
  }

  // Deposit of a transaction whose source left it open, from the ledger's balance: spent inputs plus
  // withdrawals, minus outputs, credits, fee and treasury donation, over a transaction and the ones
  // nested in it. Stays null with two open deposits or an input that is not indexed.
  private applyDeposits(txs: ProviderTransaction[]): void {
    const lovelaceOf = (amount: Amount[] | undefined): bigint =>
      BigInt(amount?.find(a => a.unit === 'lovelace')?.quantity ?? '0');
    const sum = (values: bigint[]): bigint => values.reduce((total, v) => total + v, 0n);

    for (const batch of nestedBatches(txs)) {
      const open = batch.filter(t => t.deposit == null);
      if (open.length !== 1) continue;
      const spent = batch.flatMap(t => t.inputs ?? []).filter(i => !i.isCollateral && !i.isReference);
      if (spent.some(i => !i.address)) continue;
      const consumed = sum(spent.map(i => lovelaceOf(i.amount)))
        + sum(batch.flatMap(t => t.withdrawals ?? []).map(w => BigInt(w.amount)));
      const produced = sum(batch.flatMap(t => t.outputs ?? []).filter(o => !o.isCollateral).map(o => lovelaceOf(o.amount)))
        + sum(batch.flatMap(t => t.credits ?? []).map(c => BigInt(c.amount)))
        + sum(batch.map(t => BigInt(t.fee) + BigInt(t.treasuryDonation ?? '0') + BigInt(t.deposit ?? '0')));
      open[0].deposit = (consumed - produced).toString();
    }
  }

  // Fee of a phase-2 failure is collateral inputs minus collateral return. The declared fee
  // stays when total_collateral set it or a collateral input is not indexed.
  private applyCollateralFees(blockData: BlockData, txs: ProviderTransaction[]): void {
    const lovelaceOf = (amount: Amount[] | undefined): bigint =>
      BigInt(amount?.find(a => a.unit === 'lovelace')?.quantity ?? '0');

    let corrected = false;
    for (const t of txs) {
      // totalCollateral set = the mapper already put the charged amount in `fee`
      if (!t.spendsCollaterals || t.totalCollateral != null) continue;

      const collateral = (t.inputs ?? []).filter(i => i.isCollateral);
      if (!collateral.length) continue; // nothing to derive from, keep the declared fee

      const unresolved = collateral.find(i => !i.address);
      if (unresolved) {
        logger.warn(
          `collateral fee for ${t.hash}: input ${unresolved.txHash}#${unresolved.outputIndex} is not indexed` +
          `, keeping the declared fee ${t.fee}, which understates what the ledger charged`
        );
        continue;
      }

      const consumed = collateral.reduce((sum, i) => sum + lovelaceOf(i.amount), 0n);
      const returned = (t.outputs ?? [])
        .filter(o => o.isCollateral)
        .reduce((sum, o) => sum + lovelaceOf(o.amount), 0n);
      const charged = consumed - returned;
      if (charged < 0n) {
        logger.warn(
          `collateral fee for ${t.hash}: return ${returned} exceeds collateral ${consumed}` +
          `, keeping the declared fee ${t.fee}`
        );
        continue;
      }

      t.fee = charged.toString();
      corrected = true;
    }

    if (corrected) {
      blockData.fees = txs.reduce((sum, t) => sum + BigInt(t.fee || 0), 0n).toString();
    }
  }

  // Uses the ledger's mint field when the source reports it, else outputs minus spent inputs per unit,
  // over a transaction and the ones nested in it. Skipped and logged when a spent input is not indexed
  // or more than one of them could have minted.
  private buildAssetHistoryRows(blockData: BlockData, txs: ProviderTransaction[]): AssetHistory[] {
    const entries: AssetHistoryEntryProviderData[] = [];
    let skipped = 0;

    const add = (net: Map<string, bigint>, amount: Amount[] | undefined, sign: bigint): void => {
      for (const a of amount ?? []) {
        if (a.unit === 'lovelace') continue;
        net.set(a.unit, (net.get(a.unit) ?? 0n) + sign * BigInt(a.quantity));
      }
    };
    const record = (t: ProviderTransaction, net: Map<string, bigint>): void => {
      for (const [unit, quantity] of net) {
        if (quantity === 0n) continue;
        entries.push({
          unit,
          txHash: t.hash,
          action: quantity > 0n ? 'mint' : 'burn',
          quantity: (quantity < 0n ? -quantity : quantity).toString(),
          blockTime: blockData.time ?? null,
          blockHeight: blockData.height ?? null,
        });
      }
    };

    for (const batch of nestedBatches(txs)) {
      for (const t of batch) {
        // A phase-2 failure never reaches here with a mint: the Ogmios mapper reports none.
        if (!t.mint) continue;
        const net = new Map<string, bigint>();
        add(net, t.mint, 1n);
        record(t, net);
      }
      const open = batch.filter(t => !t.mint && !t.spendsCollaterals); // a failed script phase mints nothing
      if (!open.length) continue;

      const consumed = batch.flatMap(t => t.inputs ?? []).filter(i => !i.isReference && !i.isCollateral);
      const unresolved = consumed.find(i => !i.address);
      if (unresolved) {
        logger.warn(
          `mint delta for ${batch[0].hash}: input ${unresolved.txHash}#${unresolved.outputIndex} is not indexed` +
          `, skipping, mint/burn of this transaction is not recorded`
        );
        skipped++;
        continue;
      }

      const net = new Map<string, bigint>();
      for (const o of batch.flatMap(t => t.outputs ?? []).filter(o => !o.isCollateral)) add(net, o.amount, 1n);
      for (const i of consumed) add(net, i.amount, -1n);
      for (const t of batch) add(net, t.mint, -1n);
      if (open.length === 1) {
        record(open[0], net);
      } else if ([...net.values()].some(q => q !== 0n)) {
        logger.warn(
          `mint delta for ${batch[0].hash}: the source does not say which of its nested transactions minted` +
          `, skipping, mint/burn of these transactions is not recorded`
        );
        skipped++;
      }
    }

    if (skipped) {
      logger.warn(`block ${blockData.hash}: mint/burn not recorded for ${skipped} transaction(s)`);
    }
    return mapAssetHistory(entries) as AssetHistory[];
  }

  // Adds a bare Assets row for every new unit, without provider calls. Its epoch-zero key never hits
  // an enriched row. The existence check reads the DB entity, because the service view hides such rows.
  private async ensureAssetRows(tx: CapTransaction, units: Set<string>, slot: number | null | undefined): Promise<number> {
    if (this.crawlAssetCatalogue === 'off' || !units.size) return 0;

    const unknown = [...units].filter(u => !this.assetMemo.has(u));
    if (!unknown.length) return 0;

    const missing: string[] = [];
    for (const unitChunk of chunk(unknown, IN_CHUNK)) {
      const rows = await tx.run(
        SELECT.from(AssetsTable).columns('unit').where({ unit: { in: unitChunk } })
      ) as Array<{ unit: string }>;
      const known = new Set(rows.map(r => r.unit));
      for (const unit of unitChunk) {
        if (known.has(unit)) this.noteAssetSeen(unit);
        else missing.push(unit);
      }
    }
    if (!missing.length) return 0;

    const rows = missing.map(mapBareAsset).filter((r): r is NonNullable<typeof r> => r !== null)
      .map((row) => ({ ...row, firstSeenSlot: slot ?? null }));
    for (const row of rows) row.decimals = await cip68Decimals(tx, row.unit!);
    // Chunked like the lookup: a mint-storm block can carry thousands of fresh units.
    for (const rowChunk of chunk(rows, IN_CHUNK)) {
      await tx.run(UPSERT.into(AssetsTable).entries(rowChunk));
    }
    // Memoize also the units mapBareAsset rejected, so they cost no SELECT per block. Only after
    // the commit: a rolled-back block must write its bare rows again.
    this.pendingCommit.push(() => { for (const unit of missing) this.noteAssetSeen(unit); });

    if (this.crawlAssetCatalogue === 'enrich' && rows.length) {
      for (const row of rows) {
        if (this.enrichQueue.length >= CardanoIndexer.ENRICH_QUEUE_CAP) this.enrichQueue.shift();
        this.enrichQueue.push(row.unit!);
      }
      this.startAssetEnrichment();
    }
    return rows.length;
  }

  // Oldest entries are evicted to keep memory flat. A lost entry costs one SELECT, never a wrong write.
  private noteAssetSeen(unit: string): void {
    if (this.assetMemo.has(unit)) return;
    if (this.assetMemo.size >= CardanoIndexer.ASSET_MEMO_CAP) {
      const oldest = this.assetMemo.values().next();
      if (!oldest.done) this.assetMemo.delete(oldest.value);
    }
    this.assetMemo.add(unit);
  }

  /** Forgets the epoch totals in memory. A rollback removed blocks they counted. */
  forgetCrawlEpochs(): void {
    this.crawlEpochCache.clear();
    this.crawlEpochCurrent = null;
    this.crawlEpochPrevious = null;
    this.crawlEpochWritten = new WeakMap<Epoch, boolean>();
  }

  // After a rollback in the caller's transaction: a bare catalogue row a rolled-back block wrote is
  // removed, found by its key. A CIP-68 token reads its decimals again from the reference datum
  // that is still stored. `units` are the units of the rolled-back outputs.
  async reconcileRolledBackAssets(tx: CapTransaction, units: string[], forkSlot: number): Promise<void> {
    for (const unitChunk of chunk(units, IN_CHUNK)) {
      await tx.run(DELETE.from(AssetsTable).where({ validFrom: BARE_ASSET_STAMP, unit: { in: unitChunk }, firstSeenSlot: { '>': forkSlot } }));
    }
    // A memo entry dropped too early costs one SELECT later, never a wrong write.
    for (const unit of units) this.assetMemo.delete(unit);
    const tokens = new Set(units.flatMap(unit => cip68UserUnits(unit) ?? []));
    for (const unit of tokens) {
      const decimals = await cip68Decimals(tx, unit);
      if (decimals != null) await setAssetDecimals(tx, unit, decimals);
      // without a reference datum the registry value applies, as when the row was written
      else await tx.run(UPDATE.entity(AssetsTable).set`decimals = registryDecimals`.where({ unit }));
    }
  }

  // Snapshots all pools and DReps of an epoch in its own transaction after the block commit.
  // Ogmios reads the ledger at the given block, Koios the current state. Source null means skipped.
  async snapshotEpoch(
    epoch: number,
    at: { slot: number; time: number; hash?: string | null },
    shouldStop: () => boolean = () => false,
  ): Promise<{ pools: number; dreps: number; source: SnapshotOrigin['source'] | null }> {
    const epochState = at.hash ? this.client.getEpochStateBackend() : null;
    if (epochState && at.hash) return this.snapshotEpochFromLedger(epochState, epoch, { ...at, hash: at.hash }, shouldStop);

    const backend = this.client.getEnumeratingBackend();
    if (!backend) {
      logger.warn(`epoch ${epoch} snapshot skipped: no backend can read pools/DReps (Ogmios, Koios or another ODATANO required)`);
      return { pools: 0, dreps: 0, source: null };
    }
    const source = providerSnapshotSource(backend);

    // Network first, DB second, so provider round trips never run under a write lock.
    const [poolData, drepData] = await Promise.all([
      backend.getPoolIds().then(ids => backend.getPools(ids)),
      backend.getDrepIds().then(ids => backend.getDreps(ids)),
    ]);

    const poolSnapshots = poolData.map(p => mapPoolSnapshot(p, epoch, at, { source }));
    const drepSnapshots = drepData.map(d => mapDrepSnapshot(d, epoch, at, { source }));
    const poolRows = poolData.map(p => mapPool(p, this.client.max_age_ms));
    const drepRows = drepData.map(d => mapDrep(d, this.client.max_age_ms));
    const ledgerRow = {
      epoch, snapshotSlot: at.slot, snapshotTime: at.time, snapshotHash: null, source,
      liveStake: poolData.reduce((sum, p) => sum + BigInt(p.liveStake || '0'), 0n).toString(),
      poolCount: poolData.length, drepCount: drepData.length,
    };

    if (shouldStop()) throw new Error(`epoch ${epoch} snapshot stopped before its write`);
    await cds.tx(async (tx) => {
      // Chunked so a mainnet-sized set cannot exceed a driver's bind-variable cap.
      for (const rows of chunk(poolSnapshots, IN_CHUNK)) await tx.run(UPSERT.into(PoolEpochSnapshots).entries(rows));
      for (const rows of chunk(drepSnapshots, IN_CHUNK)) await tx.run(UPSERT.into(DrepEpochSnapshots).entries(rows));
      for (const rows of chunk(poolRows, IN_CHUNK)) await tx.run(UPSERT.into(Pools).entries(rows));
      for (const rows of chunk(drepRows, IN_CHUNK)) await tx.run(UPSERT.into(Dreps).entries(rows));
      await tx.run(UPSERT.into(EpochLedgerSnapshots).entries(ledgerRow));
    });

    logger.info(`epoch ${epoch} snapshot (${source}): ${poolSnapshots.length} pools, ${drepSnapshots.length} DReps`);
    return { pools: poolSnapshots.length, dreps: drepSnapshots.length, source };
  }

  // Live Pools and Dreps rows are not refreshed, because the ledger state may be hours old.
  // blocksMinted is set only when the crawl covers the chain since Shelley.
  private async snapshotEpochFromLedger(
    backend: EpochStateBackend,
    epoch: number,
    at: { slot: number; time: number; hash: string },
    shouldStop: () => boolean,
  ): Promise<{ pools: number; dreps: number; source: 'ogmios' }> {
    const state = await backend.epochStateAt({ slot: at.slot, hash: at.hash });
    if (state.epoch !== epoch) {
      logger.warn(`epoch snapshot: ledger at slot ${at.slot} reports epoch ${state.epoch}, crawler dated it ${epoch}, stored as ${epoch}`);
    }
    const minted = await this.crawledBlocksByPool(at.slot);
    const previous = await this.previousLiveStake(epoch);
    const activeTotal = previous ? [...previous.values()].reduce((a, b) => a + b, 0n) : 0n;
    const origin = { source: 'ogmios' as const, hash: at.hash };
    const poolSnapshots = state.pools.map(p => {
      const active = previous?.get(p.poolId);
      return {
        ...mapPoolSnapshot(p, epoch, at, origin),
        blocksMinted: minted ? (minted.get(p.poolId) ?? 0) : null,
        activeStake: active == null ? null : active.toString(),
        activeSize: active == null || activeTotal === 0n ? null : Number((active * 1_000_000n) / activeTotal) / 1_000_000,
      };
    });
    const drepSnapshots = state.dreps.map(d => mapDrepSnapshot(d, epoch, at, origin));
    const reserves = state.reserves == null ? null : BigInt(state.reserves);
    const ledgerRow = {
      epoch, snapshotSlot: at.slot, snapshotTime: at.time, snapshotHash: at.hash, source: 'ogmios',
      treasury: state.treasury,
      reserves: state.reserves,
      totalSupply: reserves == null ? null : (BigInt(CARDANO_DEFAULTS.MAX_LOVELACE_SUPPLY) - reserves).toString(),
      liveStake: state.pools.reduce((sum, p) => sum + BigInt(p.liveStake || '0'), 0n).toString(),
      activeStake: previous ? activeTotal.toString() : null,
      poolCount: state.pools.length,
      drepCount: state.dreps.length,
      drepAbstainStake: state.drepAbstainStake,
      drepNoConfidenceStake: state.drepNoConfidenceStake,
    };

    const data = await this.epochDataOf(state, epoch, at);

    if (shouldStop()) throw new Error(`epoch ${epoch} snapshot stopped before its write`);
    await cds.tx(async (tx) => {
      for (const rows of chunk(poolSnapshots, IN_CHUNK)) await tx.run(UPSERT.into(PoolEpochSnapshots).entries(rows));
      for (const rows of chunk(drepSnapshots, IN_CHUNK)) await tx.run(UPSERT.into(DrepEpochSnapshots).entries(rows));
      await tx.run(UPSERT.into(EpochLedgerSnapshots).entries(ledgerRow));
      await this.writeEpochData(tx, data);
    });

    logger.info(`epoch ${epoch} snapshot (ogmios @ slot ${at.slot}): ${poolSnapshots.length} pools, ${drepSnapshots.length} DReps`);
    return { pools: poolSnapshots.length, dreps: drepSnapshots.length, source: 'ogmios' };
  }

  // Parameters and stake distribution of an epoch whose pool snapshot is stored without them.
  // Reads the ledger at the snapshot block again; false without a backend that can.
  async snapshotEpochData(
    epoch: number,
    at: { slot: number; hash?: string | null },
    shouldStop: () => boolean = () => false,
  ): Promise<boolean> {
    const backend = at.hash ? this.client.getEpochStateBackend() : null;
    if (!backend || !at.hash) return false;
    const point = { slot: at.slot, hash: at.hash };
    const data = await this.epochDataOf(await backend.epochStateAt(point), epoch, point);
    if (shouldStop()) throw new Error(`epoch ${epoch} data stopped before its write`);
    await cds.tx((tx) => this.writeEpochData(tx, data));
    return true;
  }

  // The nonce and maximum transaction size of the epoch, and the stake distribution of the next
  // epoch. A part the ledger does not give is null and stays a gap.
  private async epochDataOf(
    state: EpochLedgerState, epoch: number, at: { slot: number; hash: string },
  ): Promise<{ parameters: EpochParameter | null; stake: StakeDistribution | null }> {
    const parameters = state.epochNonce && state.maxTxSize != null
      ? { epoch, nonce: state.epochNonce, maxTxSize: state.maxTxSize, source: 'ogmios', snapshotSlot: at.slot, snapshotHash: at.hash }
      : null;
    if (!parameters) logger.warn(`epoch ${epoch}: the ledger gave no nonce or no maximum transaction size, the epoch stays without parameters`);

    const backend = this.client.getProposalDepositBackend();
    if (!backend) {
      logger.warn(`epoch ${epoch + 1}: no backend reads governance proposals (Ogmios), the stake distribution is not stored`);
      return { parameters, stake: null };
    }
    // The ledger refunds the proposals that end at the boundary before it takes the stake snapshot,
    // so the open ones are read at the snapshot block. Proposals made in the snapshot's epoch came later.
    const snapshot = { slot: at.slot, hash: at.hash };
    let readAt: 'snapshot' | 'tip' = 'snapshot';
    let proposals;
    try {
      proposals = await backend.governanceProposalsAt(snapshot);
    } catch (err) {
      logger.warn(`epoch ${epoch + 1}: proposals not readable at slot ${at.slot}, read at the tip: ${(err as Error)?.message ?? err}`);
      readAt = 'tip';
      proposals = await backend.governanceProposalsAt(null);
    }
    proposals = proposals.filter(p => p.sinceEpoch < epoch);
    // delegations as the snapshot saw them: at the last block of the epoch before
    const boundary = await (cds.db as unknown as CapTransaction).run(
      SELECT.one.from(BlocksTable).columns('slot', 'hash')
        .where({ slot: { '<': epochStartSlot(this.client.network, epoch) } }).orderBy('slot desc')
    ) as { slot?: number | string; hash?: string } | undefined;
    const delegationPoint = boundary?.hash ? { slot: Number(boundary.slot), hash: boundary.hash } : snapshot;
    const accounts = proposals.map(p => p.returnAccount);
    let delegations;
    try {
      delegations = await backend.poolDelegationsAt(delegationPoint, accounts);
    } catch (err) {
      logger.warn(`epoch ${epoch + 1}: delegations not readable at slot ${delegationPoint.slot}, read at the tip: ${(err as Error)?.message ?? err}`);
      delegations = await backend.poolDelegationsAt(null, accounts);
    }
    const live = state.pools.map(p => ({ poolHash: poolHashOf(p.poolId), amount: BigInt(p.liveStake || '0') }));
    try {
      const { pools, deposits: taken } = withoutProposalDeposits(live, { proposals, delegations });
      return {
        parameters,
        stake: { epoch: epoch + 1, pools, source: 'ogmios', proposalDeposits: taken, proposalsReadAt: readAt, snapshotSlot: at.slot, snapshotHash: at.hash },
      };
    } catch (err) {
      logger.error(`epoch ${epoch + 1}: stake distribution not stored: ${(err as Error)?.message ?? err}`);
      return { parameters, stake: null };
    }
  }

  private async writeEpochData(
    tx: CapTransaction, data: { parameters: EpochParameter | null; stake: StakeDistribution | null },
  ): Promise<void> {
    if (data.parameters) await writeEpochParameters(tx, data.parameters);
    if (data.stake) await writeStakeDistribution(tx, data.stake);
  }

  // Active stake of epoch E is the live stake in the snapshot of epoch E-1.
  // Null without that snapshot.
  private async previousLiveStake(epoch: number): Promise<Map<string, bigint> | null> {
    const rows = await (cds.db as unknown as CapTransaction).run(
      SELECT.from(PoolEpochSnapshots).columns('poolId', 'liveStake').where({ epoch: epoch - 1, source: 'ogmios' })
    ) as Array<{ poolId: string; liveStake: unknown }>;
    if (!rows?.length) return null;
    return new Map(rows.map(r => [r.poolId, BigInt(lovelaceSum(r.liveStake))]));
  }

  /** First transaction with an output at each address or with each policy in the crawled chain. */
  firstActivity(tx: CapTransaction, addresses: string[], policies: string[]): Promise<FirstActivity> {
    const shelleyStartSlot = EPOCH_CONFIG_BY_NETWORK[this.client.network].shelleyStartSlot;
    return firstActivity(tx, { shelleyStartSlot, assetHistory: this.crawlAssetHistory }, addresses, policies);
  }

  /** Crawled blocks per pool up to `slot`; null unless the crawl started at or before Shelley. */
  private async crawledBlocksByPool(slot: number): Promise<Map<string, number> | null> {
    const db = cds.db as unknown as CapTransaction;
    const cursor = await readCursor(db);
    const shelley = EPOCH_CONFIG_BY_NETWORK[this.client.network].shelleyStartSlot;
    if (cursor?.startSlot == null || cursor.startSlot > shelley) return null;
    const rows = await db.run(
      SELECT.from(Blocks).columns('slotLeader', 'count(*) as n').where({ slot: { '<=': slot } }).groupBy('slotLeader')
    ) as Array<{ slotLeader: string | null; n: number | string }>;
    const out = new Map<string, number>();
    for (const r of rows ?? []) if (r.slotLeader) out.set(r.slotLeader, Number(r.n));
    return out;
  }

  /** Every native-asset unit a block touches: outputs, consumed inputs and mint/burn rows. */
  private collectBlockUnits(txs: ProviderTransaction[], assetHistoryRows: AssetHistory[]): Set<string> {
    const units = new Set<string>();
    for (const t of txs) {
      for (const o of t.outputs ?? []) {
        for (const a of o.amount ?? []) if (a.unit !== 'lovelace') units.add(a.unit);
      }
      for (const i of t.inputs ?? []) {
        for (const a of i.amount ?? []) if (a.unit !== 'lovelace') units.add(a.unit);
      }
    }
    for (const row of assetHistoryRows) if (row.unit) units.add(row.unit);
    return units;
  }

  /** Index an epoch by number. */
  async indexEpoch(tx: CapTransaction, epochNumber: number): Promise<Epoch> {
    return this.storeEpoch(tx, await this.fetchEpoch(epochNumber));
  }

  /** An epoch row from the backend. */
  async fetchEpoch(epochNumber: number): Promise<Epoch> {
    return mapEpoch(await this.client.getEpoch(epochNumber));
  }

  async storeEpoch(tx: CapTransaction, epochEntity: Epoch): Promise<Epoch> {
    const row = this.withFinal(epochEntity);
    await tx.run(UPSERT.into(Epoch).entries([row]));
    return row;
  }

  // An epoch row is final once the epoch has ended and its last blocks are past the rollback
  // horizon. A row with crawled totals also needs the crawl past the epoch. Until then a read refreshes it.
  withFinal(epochEntity: Epoch, now: number = Date.now(), crawlComplete?: boolean): Epoch {
    const end = epochEntity.endTime == null ? null : Number(epochEntity.endTime);
    const network = this.client.network;
    const settle = (rollbackHorizonSlots(network) * GENESIS_INFOS_BY_NETWORK[network].slotLengthMs) / 1000;
    const settled = end != null && Number.isFinite(end) && now / 1000 >= end + settle;
    return { ...epochEntity, final: settled && crawlComplete !== false };
  }

  /** Index an account by stake address. Its addresses are read on their own. */
  async indexAccount(tx: CapTransaction, stakeAddress: string): Promise<Account> {
    return this.storeAccount(tx, await this.fetchAccount(tx, stakeAddress));
  }

  /** An account, read but not stored. */
  async fetchAccount(tx: CapTransaction, stakeAddress: string): Promise<FetchedAccount> {
    return { account: await this.resolveAccount(tx, stakeAddress) };
  }

  // Stores the account row with its address list. An account can hold thousands of addresses, so
  // they are indexed when a read names them, never as part of the account.
  async storeAccount(tx: CapTransaction, fetched: FetchedAccount): Promise<Account> {
    const addresses = accountAddressList(fetched.account.addresses);
    const accountEntity = { ...mapAccount(fetched.account, this.client.max_age_ms), addressCount: addresses.length };
    await tx.run(UPSERT.into(AccountsTable).entries({ ...accountEntity, addressList: JSON.stringify(addresses) }));
    return accountEntity;
  }

  /** Account from the backend with the crawled overlays (controlled amount, withdrawals). */
  async resolveAccount(tx: CapTransaction, stakeAddress: string): Promise<AccountData> {
    const accountInfo = { ...(await this.client.getAccount(stakeAddress)) };
    const local = await readOutside(tx, async (db) => {
      const ledger = Boolean((await this.localCoverage(db))?.ledger);
      const row = ledger
        ? await db.run(SELECT.one.from(LedgerAccounts).columns('controlledAmount').where({ stakeAddress })) as { controlledAmount?: unknown } | undefined
        : undefined;
      return {
        ledger,
        controlledAmount: row?.controlledAmount,
        held: ledger ? await this.ledgerAccountUtxos(db, stakeAddress) : { addresses: [], utxos: [] },
        withdrawalsSum: accountInfo.withdrawalsSum == null || accountInfo.withdrawalsSum === '0' ? await this.localWithdrawalsSum(db, stakeAddress) : null,
      };
    });
    // controlled amount = UTxOs under the stake key (crawled set, when current) + reward balance;
    // the addresses come from the set too (the node has no stake-key -> address index)
    if (local.ledger) {
      accountInfo.controlledAmount = (BigInt(lovelaceSum(local.controlledAmount)) + BigInt(accountInfo.withdrawableAmount || '0')).toString();
      accountInfo.addresses = local.held.addresses;
    }
    if (local.withdrawalsSum != null) accountInfo.withdrawalsSum = local.withdrawalsSum;
    return accountInfo;
  }

  /** Index a DRep by bech32 id. */
  async indexDrep(tx: CapTransaction, drepId: string): Promise<Drep> {
    return this.storeDrep(tx, await this.fetchDrep(drepId));
  }

  /** A DRep row from the backend. */
  async fetchDrep(drepId: string): Promise<Drep> {
    return mapDrep(await this.client.getDrep(drepId), this.client.max_age_ms);
  }

  async storeDrep(tx: CapTransaction, drepEntity: Drep): Promise<Drep> {
    await tx.run(UPSERT.into(Dreps).entries(drepEntity));
    return drepEntity;
  }

  /** Index a pool by id. */
  async indexPool(tx: CapTransaction, poolId: string): Promise<Pool> {
    return this.storePool(tx, await this.fetchPool(tx, poolId));
  }

  /** A pool row, read but not stored. */
  async fetchPool(tx: CapTransaction, poolId: string): Promise<Pool> {
    return mapPool(await this.resolvePool(tx, poolId), this.client.max_age_ms);
  }

  async storePool(tx: CapTransaction, poolEntity: Pool): Promise<Pool> {
    await tx.run(UPSERT.into(Pools).entries(poolEntity))
    return poolEntity;
  }

  /** Pool from the backend with crawled block counts, the snapshot's active stake and its metadata file. */
  async resolvePool(tx: CapTransaction, poolId: string): Promise<PoolData> {
    const backend = await this.client.getPool(poolId);
    const local = await readOutside(tx, async (db) => {
      const blocks = await this.localPoolBlocks(db, poolId);
      // The node's live pool view has no active stake; the epoch snapshot of the current epoch does.
      return backend.activeStake == null || backend.activeStake === '0' ? { ...blocks, ...(await this.snapshotActiveStake(db, poolId)) } : blocks;
    });
    const poolInfo = { ...backend, ...local };
    Object.assign(poolInfo, await this.poolMetadataOf(poolInfo));
    return poolInfo;
  }

  // Name, ticker, homepage and description of a pool whose backend gave only the file's URL and hash.
  // Loads the file when `poolMetadataFetch` is on. A file is memoized by its hash.
  private async poolMetadataOf(pool: PoolData): Promise<PoolMetadata | undefined> {
    if (!this.poolMetadataFetch || pool.name != null || !pool.metadataUrl || !pool.metadataHash) return undefined;
    const known = this.poolMetadataByHash.get(pool.metadataHash);
    if (known) return known;
    const metadata = await fetchPoolMetadata(pool.metadataUrl, pool.metadataHash);
    if (!metadata) return undefined;
    if (this.poolMetadataByHash.size >= CardanoIndexer.POOL_METADATA_MEMO_CAP) this.poolMetadataByHash.clear();
    this.poolMetadataByHash.set(pool.metadataHash, metadata);
    return metadata;
  }

  /** Turns the loading of pool metadata files on or off (`poolMetadataFetch`). */
  setPoolMetadataFetch(enabled: boolean): void {
    this.poolMetadataFetch = enabled;
  }

  /** Index an asset by unit (policyId + assetNameHex). */
  async indexAsset(tx: CapTransaction, unit: string): Promise<Asset> {
    return this.writeAsset(tx, unit, await this.resolveAssetInfo(tx, unit));
  }

  /** Stores an asset read with resolveAssetInfo. */
  async storeAsset(tx: CapTransaction, assetInfo: AssetInfo): Promise<Asset> {
    return this.writeAsset(tx, assetInfo.unit, assetInfo);
  }

  /** Like indexAsset, but always from the backend: the crawled chain has no CIP-26 registry fields. */
  async indexAssetFromBackend(tx: CapTransaction, unit: string): Promise<Asset> {
    return this.writeAsset(tx, unit, await this.client.getAssetInfo(unit));
  }

  private async writeAsset(tx: CapTransaction, unit: string, assetInfo: AssetInfo): Promise<Asset> {
    const assetEntity = mapAsset(assetInfo, this.client.max_age_ms);
    assetEntity.decimals = (await cip68Decimals(tx, unit, assetInfo.initialMintTxHash)) ?? assetInfo.registryDecimals;

    await tx.run(UPSERT.into(Assets).entries(assetEntity));

    return assetEntity;
  }

  /** Always fresh. Rows are keyed by unit and tx, so older cached entries persist. */
  async indexAssetHistory(tx: CapTransaction, unit: string, limit: number = 100): Promise<AssetHistory[]> {
    const crawled = await readOutside(tx, (db) => this.crawledAssetHistory(db, unit, limit));
    if (crawled) return crawled;
    const events = await this.client.getAssetHistory(unit, limit);
    if (events.length === 0) return [];

    // a provider can list one transaction twice; Postgres refuses an UPSERT that hits a key twice
    const rows = [...new Map(mapAssetHistory(events).map(r => [`${r.unit}|${r.txHash}`, r])).values()];
    await tx.run(UPSERT.into(AssetHistory).entries(rows));
    return rows as AssetHistory[];
  }

  /** Build a transaction and persist the build result with inputs/outputs/address association. */
  private async _indexBuildResult<R extends Pick<TxBuildRequest, 'senderAddress' | 'changeAddress'>>(
    tx: CapTransaction,
    buildreq: R,
    buildFn: (req: R, params: LedgerProtocolParameter) => Promise<TxBuildResult>
  ): Promise<TransactionBuild> {
    // The build talks to the backend: nothing is written before it returns.
    const protocolParams = await this.fetchProtocolParameters(tx);
    const txbuildResult = await buildFn(buildreq, protocolParams.row);
    const buildResult = mapBuildResult(txbuildResult, this.client.max_age_ms, this.client.network);

    await this.storeProtocolParameters(tx, protocolParams);

    await tx.run(UPSERT.into(TransactionBuild).entries(buildResult));

    if (buildResult.id && txbuildResult.inputs && txbuildResult.inputs.length > 0) {
      const inputRows = mapBuildInputs(buildResult.id, txbuildResult.inputs);
      await tx.run(UPSERT.into(TransactionBuildInputs).entries(inputRows));
    }

    if (buildResult.id && txbuildResult.outputs && txbuildResult.outputs.length > 0) {
      const outputRows = mapBuildOutputs(buildResult.id, txbuildResult.outputs, buildreq.changeAddress || buildreq.senderAddress);
      await tx.run(UPSERT.into(TransactionBuildOutputs).entries(outputRows));
    }

    if (buildResult.id && txbuildResult.redeemers && txbuildResult.redeemers.length > 0) {
      const buildId = buildResult.id;
      await tx.run(UPSERT.into(TransactionBuildRedeemers).entries(
        txbuildResult.redeemers.map(r => ({ build_id: buildId, tag: r.tag, redeemerIndex: r.index, mem: Number(r.mem), steps: Number(r.steps) }))
      ));
    }

    if (buildResult.id && buildreq.senderAddress) {
      await this.indexAddressTransactionBuilds(tx, buildreq.senderAddress, buildResult.id);
    }

    return buildResult;
  }

  async indexSimpleBuildResult(tx: CapTransaction, buildreq: TxBuildRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildSimpleAdaTransaction(req, params));
  }

  async indexMetadataBuildResult(tx: CapTransaction, buildreq: TxBuildRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildTransactionWithMetadata(req, params));
  }

  async indexMultiAssetBuildResult(tx: CapTransaction, buildreq: TxBuildRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildMultiAssetTransaction(req, params));
  }

  async indexMintBuildResult(tx: CapTransaction, buildreq: TxBuildRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildMintTransaction(req, params));
  }

  async indexPlutusSpendBuildResult(tx: CapTransaction, buildreq: TxBuildRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildPlutusSpendTransaction(req, params));
  }

  /** BuildPlutusTransaction: several script inputs; the redeemers are stored with the build. */
  async indexPlutusBuildResult(tx: CapTransaction, buildreq: TxBuildPlutusRequest): Promise<TransactionBuild> {
    return this._indexBuildResult(tx, buildreq, (req, params) => this.txBuilder.buildPlutusTransaction(req, params));
  }

  /** Protocol parameters, served from the DB row within a 5-minute TTL. */
  async indexProtocolParameters(tx: CapTransaction): Promise<LedgerProtocolParameter> {
    return this.storeProtocolParameters(tx, await this.fetchProtocolParameters(tx));
  }

  /** The stored row within its TTL, else the parameters from the backend. Nothing is written. */
  async fetchProtocolParameters(tx: CapTransaction): Promise<FetchedProtocolParameters> {
    const network = this.client.network;
    if (Date.now() - this.lastParamsFetchTime < PROTOCOL_PARAMS_TTL_MS) {
      // (network, epoch) is the key; order by epoch desc to get the latest row
      const existing = await readOutside(tx, (db) => db.run(
        SELECT.one.from(LedgerProtocolParameter).where({ network }).orderBy('epoch desc')
      )) as LedgerProtocolParameter | undefined;
      if (existing) return { row: existing, fresh: false };
    }
    return { row: mapProtocolParameters(await this.client.getProtocolParameters()), fresh: true };
  }

  /** Stores parameters that came from the backend and restarts their TTL. */
  async storeProtocolParameters(tx: CapTransaction, fetched: FetchedProtocolParameters): Promise<LedgerProtocolParameter> {
    if (fetched.fresh) {
      await tx.run(UPSERT.into(LedgerProtocolParameter).entries(fetched.row));
      this.lastParamsFetchTime = Date.now();
    }
    return fetched.row;
  }

  /** Persist a transaction submission and flag the build as submitted when linked. */
  async persistTransactionSubmission(
    tx: CapTransaction,
    params: {
      signedTxCbor: string;
      txHash: string;
      buildId?: string | null;
      status?: 'pending' | 'submitted';
    }
  ): Promise<TransactionSubmission> {
    const { signedTxCbor, txHash, buildId } = params;

    const indexSubmission = mapTransactionSubmission(signedTxCbor, txHash);

    const submissionRecord = {
      ...indexSubmission,
      build_id: buildId || null,
      backendResponse: 'Submitted successfully',
      status: params.status ?? 'pending',
    };

    await tx.run(INSERT.into(TransactionSubmissions).entries(submissionRecord));
    logger.debug({ submissionId: submissionRecord.id, txHash }, 'Persisted submission record');

    if (buildId) {
      await tx.run(
        UPDATE.entity(TransactionBuilds)
          .set({ wasSubmitted: true })
          .where({ id: buildId })
      );
      logger.debug({ buildId }, 'Updated build wasSubmitted flag');
    }

    return submissionRecord;
  }

  /** Update a submission's status. With onlyFrom the row changes only while it has that status. */
  async updateSubmissionStatus(
    tx: CapTransaction,
    submissionId: string,
    status: TransactionSubmission['status'],
    errorMessage?: string,
    onlyFrom?: TransactionSubmission['status']
  ): Promise<void> {
    const updateData: Pick<TransactionSubmission, 'status' | 'errorMessage'> = { status };
    if (errorMessage) {
      updateData.errorMessage = errorMessage;
    }
    await tx.run(
      UPDATE.entity(TransactionSubmissions)
        .set(updateData)
        .where(onlyFrom ? { id: submissionId, status: onlyFrom } : { id: submissionId })
    );
    logger.debug({ submissionId, status }, 'Updated submission status');
  }

  /** Deletes a resubmit's row when the transaction already has a submitted or confirmed row. */
  async dropDuplicateSubmission(tx: CapTransaction, submissionId: string, txHash: string): Promise<boolean> {
    const existing = await tx.run(
      SELECT.one.from(TransactionSubmissions).columns('id')
        .where({ txHash, status: { in: ['submitted', 'confirmed'] }, id: { '!=': submissionId } })
    ) as Pick<TransactionSubmission, 'id'> | undefined;
    if (!existing) return false;
    await tx.run(DELETE.from(TransactionSubmissions).where({ id: submissionId }));
    logger.debug({ submissionId, existingId: existing.id, txHash }, 'Dropped duplicate submission row');
    return true;
  }

  /** Persist a new signing request and link it to the build's sender address. */
  async persistSigningRequest(
    tx: CapTransaction,
    params: {
      buildId: string;
      signingPayload: {
        signingRequestId: string;
        txBodyHash: string;
        unsignedTxCbor: string;
        network: string;
        createdAt: string;
        expiresAt: string;
        signingInstructions: {
          cardanoCliCommand?: string;
          cip30SigningRequest?: { txCbor: string };
        };
      };
    }
  ) {
    const { buildId, signingPayload } = params;

    const signingRequestRecord = {
      id: signingPayload.signingRequestId,
      build_id: buildId,
      txBodyHash: signingPayload.txBodyHash,
      unsignedTxCbor: signingPayload.unsignedTxCbor,
      network: signingPayload.network,
      status: 'pending' as const,
      createdAt: signingPayload.createdAt,
      expiresAt: signingPayload.expiresAt,
      cardanoCliCommand: signingPayload.signingInstructions.cardanoCliCommand,
      cip30TxCbor: signingPayload.signingInstructions.cip30SigningRequest?.txCbor,
    };

    await tx.run(INSERT.into(SigningRequests).entries(signingRequestRecord));
    logger.debug({ signingRequestId: signingRequestRecord.id, buildId }, 'Persisted signing request');

    const build = await tx.run(SELECT.one.from(TransactionBuilds).where({ id: buildId }));
    if (build?.senderAddress) {
      await this.indexAddressSigningRequests(tx, build.senderAddress, signingRequestRecord.id);
    }

    return signingRequestRecord;
  }

  /** Persist a signature verification and update the signing request status. */
  async persistSignatureVerification(
    tx: CapTransaction,
    params: {
      signingRequestId: string;
      signedTxCbor: string;
      verificationResult: {
        isValid: boolean;
        txBodyHash: string;
        witnessCount: number;
        signerKeyHashes: string[];
        errorMessage?: string | null;
        warnings: string[];
      };
      signerType?: string;
      signerInfo?: string;
    }
  ) {
    const { signingRequestId, signedTxCbor, verificationResult, signerType, signerInfo } = params;

    const verificationRecord = {
      id: cds.utils.uuid(),
      signingRequest_id: signingRequestId,
      signedTxCbor: signedTxCbor,
      isValid: verificationResult.isValid,
      txBodyHash: verificationResult.txBodyHash,
      witnessCount: verificationResult.witnessCount,
      signerKeyHashes: JSON.stringify(verificationResult.signerKeyHashes),
      errorMessage: verificationResult.errorMessage || null,
      warnings: JSON.stringify(verificationResult.warnings),
      verifiedAt: new Date().toISOString(),
    };

    await tx.run(INSERT.into(SignatureVerifications).entries(verificationRecord));
    logger.debug({ verificationId: verificationRecord.id }, 'Persisted signature verification record');

    const newStatus = verificationResult.isValid ? 'verified' : 'failed';
    await tx.run(
      UPDATE.entity(SigningRequests)
        .set({
          status: newStatus,
          signerType: signerType || 'custom',
          signerInfo: signerInfo || null,
          signedAt: verificationResult.isValid ? new Date().toISOString() : null,
          errorMessage: verificationResult.isValid ? null : verificationResult.errorMessage,
        })
        .where({ id: signingRequestId })
    );
    logger.debug({ signingRequestId, newStatus }, 'Updated signing request status');

    return verificationRecord;
  }

  /** Persist a verified submission: verification, submission, signing request and build updates. */
  async indexVerifiedTransactionSubmission(
    tx: CapTransaction,
    params: {
      signingRequestId: string;
      buildId: string;
      fullSignedTxCbor: string;
      txHash: string;
      verificationResult: {
        txBodyHash: string;
        witnessCount: number;
        signerKeyHashes: string[];
        warnings: string[];
      };
      signerType?: string;
      signerInfo?: string;
    }
  ): Promise<TransactionSubmission> {
    const { signingRequestId, buildId, fullSignedTxCbor, txHash, verificationResult, signerType, signerInfo } = params;

    const verificationRecord = {
      id: cds.utils.uuid(),
      signingRequest_id: signingRequestId,
      signedTxCbor: fullSignedTxCbor,
      isValid: true,
      txBodyHash: verificationResult.txBodyHash,
      witnessCount: verificationResult.witnessCount,
      signerKeyHashes: JSON.stringify(verificationResult.signerKeyHashes),
      errorMessage: null,
      warnings: JSON.stringify(verificationResult.warnings),
      verifiedAt: new Date().toISOString(),
    };
    await tx.run(INSERT.into(SignatureVerifications).entries(verificationRecord));
    logger.debug({ verificationId: verificationRecord.id }, 'Persisted signature verification record');

    const indexSubmission = mapTransactionSubmission(fullSignedTxCbor, txHash);
    const submissionRecord = {
      ...indexSubmission,
      build_id: buildId,
      backendResponse: `Submitted successfully (verified: ${verificationResult.witnessCount} witness(es))`,
      status: 'submitted' as const,
    };
    await tx.run(INSERT.into(TransactionSubmissions).entries(submissionRecord));
    logger.debug({ submissionId: submissionRecord.id }, 'Persisted submission record');

    const now = new Date().toISOString();
    await tx.run(
      UPDATE.entity(SigningRequests)
        .set({
          status: 'submitted',
          signerType: signerType || 'custom',
          signerInfo: signerInfo || null,
          signedAt: now,
          submittedAt: now,
          submission_id: submissionRecord.id,
        })
        .where({ id: signingRequestId })
    );
    logger.debug({ signingRequestId }, 'Updated signing request status to submitted');

    await tx.run(
      UPDATE.entity(TransactionBuilds)
        .set({ wasSubmitted: true })
        .where({ id: buildId })
    );
    logger.debug({ buildId }, 'Updated build wasSubmitted flag');

    return submissionRecord;
  }

  /** Index the latest epoch. */
  async indexLatestEpoch(tx: CapTransaction): Promise<Epoch> {
    return this.storeEpoch(tx, mapEpoch(await this.client.getLatestEpoch()));
  }

  /** Index the latest block, with best-effort epoch enrichment. */
  async indexLatestBlock(tx: CapTransaction): Promise<Block> {
    const fetched = await this.withEpoch(await this.client.getLatestBlock());

    // A header-only tip is never persisted: its zeros would read as an empty block, overwrite a
    // crawled row of the same hash, or outlive the block when the tip is rolled back.
    if (fetched.block.headerOnly) {
      if (fetched.epoch) await this.storeEpoch(tx, fetched.epoch);
      const stored = await tx.run(SELECT.one.from(Block).where({ hash: fetched.block.hash })) as Block | undefined;
      return stored ?? mapBlock(fetched.block, fetched.epoch);
    }

    return this.storeBlock(tx, fetched);
  }

  //-----------------------------------------------------------------------------
  // Batch Methods (N+1 Optimization)
  //-----------------------------------------------------------------------------

  // Confirmations including the tx's own block, 0 while not on chain. A stored row counts only inside
  // the crawled chain, because the crawler removes those rows on a rollback.
  async resolveTransactionConfirmations(tx: CapTransaction, txHash: string): Promise<TransactionConfirmations> {
    const crawled = await readOutside(tx, (db) => this.crawledTransactionDepth(db, txHash));
    if (crawled) return { txHash, ...crawled, confirmations: crawled.tipHeight - crawled.blockHeight + 1 };

    let providerTx: ProviderTransaction | null = null;
    try {
      providerTx = await this.fetchTransaction(tx, txHash);
    } catch (err) {
      if (!isNotFoundOnAllBackends(err)) throw err;
    }
    const blockHeight = providerTx?.blockHeight == null ? null : Number(providerTx.blockHeight);
    // The tip is read before the transaction is stored, so no write is open during that call.
    const tip = blockHeight == null ? null : await this.client.getLatestBlock();
    if (providerTx) await this.storeTransaction(tx, providerTx);
    if (blockHeight == null || !tip) return { txHash, blockHeight: null, tipHeight: null, confirmations: 0 };

    if (tip.height == null) throw new ProviderUnavailableError('Chain tip height unknown');
    // a tip from a backend that lags the one that found the tx counts the tx block only
    const tipHeight = Math.max(tip.height, blockHeight);
    return { txHash, blockHeight, tipHeight, confirmations: tipHeight - blockHeight + 1 };
  }

  /** Height of a transaction in a crawled block and the crawler's tip; null when the crawl does not hold it. */
  private async crawledTransactionDepth(tx: CapTransaction, txHash: string): Promise<{ blockHeight: number; tipHeight: number } | null> {
    const crawled = await this.findCrawledTransaction(tx, txHash);
    return crawled ? { blockHeight: crawled.blockHeight, tipHeight: crawled.tipHeight } : null;
  }

  // A stored transaction that counts as on chain: inside the crawled chain with its block stored,
  // because the crawler removes those rows on a rollback. A row the lazy path stored proves nothing.
  // spendsCollaterals is true when it landed with failing scripts and spent only its collateral.
  async findCrawledTransaction(tx: CapTransaction, txHash: string): Promise<{
    slot: number; blockHeight: number; blockHash: string; tipHeight: number; spendsCollaterals: boolean; validityKnown: boolean;
  } | null> {
    const coverage = await this.localCoverage(tx);
    if (coverage?.tipHeight == null) return null;
    const stored = await tx.run(
      SELECT.one.from(Transactions).columns('slot', 'blockHeight', 'blockHash', 'txSeq').where({ hash: txHash })
    ) as { slot: number | null; blockHeight: number | null; blockHash: string | null; txSeq: number | string | null } | undefined;
    if (stored?.blockHeight == null || stored.slot == null || !stored.blockHash) return null;
    const slot = Number(stored.slot);
    if (slot < coverage.fromSlot || slot > coverage.lastSlot) return null;
    const block = await tx.run(SELECT.one.from(Blocks).columns('hash').where({ hash: stored.blockHash }));
    if (!block) return null;
    const inputs = stored.txSeq == null ? [] : await tx.run(
      SELECT.from(TransactionInputs).columns('isCollateral', 'isReference').where({ txSeq: stored.txSeq })
    ) as Array<{ isCollateral?: boolean | null; isReference?: boolean | null }>;
    // the stored chain keeps only collateral and reference inputs for a failed script phase
    const spendsCollaterals = inputs.some(i => i.isCollateral) && !inputs.some(i => !i.isCollateral && !i.isReference);
    // a passing phase with collateral looks like a source that reported no validity
    const validityKnown = spendsCollaterals || !inputs.some(i => i.isCollateral);
    const blockHeight = Number(stored.blockHeight);
    return { slot, blockHeight, blockHash: stored.blockHash, tipHeight: Math.max(coverage.tipHeight, blockHeight), spendsCollaterals, validityKnown };
  }

  /** Batch-fetches the missing ones, stores them and returns only those. */
  async ensureTransactionsIndexed(
    tx: CapTransaction,
    txHashes: string[]
  ): Promise<Map<string, ProviderTransaction>> {
    const missing = await readOutside(tx, (db) => this.unstoredTransactionHashes(db, txHashes));
    const fetched = missing.length ? await this.client.getTransactionsBatch(missing) : new Map<string, ProviderTransaction>();
    await this.storeTransactions(tx, fetched);
    return fetched;
  }

  /** The hashes among the given ones that have no stored transaction. */
  private async unstoredTransactionHashes(tx: CapTransaction, txHashes: string[]): Promise<string[]> {
    const unique = [...new Set(txHashes)];
    if (unique.length === 0) return [];

    const existingRows = await tx.run(
      SELECT.from(Transactions).columns('hash').where({ hash: { in: unique } })
    );
    const existingSet = new Set((existingRows as Array<{ hash: string }>).map((r) => r.hash));
    const missing = unique.filter(h => !existingSet.has(h));

    logger.debug(`ensureTransactionsIndexed: ${unique.length} unique, ${existingSet.size} cached, ${missing.length} to fetch`);
    return missing;
  }

  /** Stores transactions read from a backend, each with its inputs, outputs and metadata. */
  private async storeTransactions(tx: CapTransaction, fetched: Map<string, ProviderTransaction>): Promise<void> {
    for (const [, providerTx] of fetched) {
      const txRow = mapTransaction(providerTx);
      await tx.run(UPSERT.into(Transactions).entries(txRow));
      await this.writeTransactionChildren(tx, providerTx, txRow.txSeq as number);
    }
  }
}
