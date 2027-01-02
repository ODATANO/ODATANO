# ODATANO Crawler Guide

**Version:** v2.1.7

How to run the chain crawler: its settings, what it stores, the backfills for older rows, the UTxO set,
input assets and the crawled chain as the authority. The API a client calls is in the
[User Guide](USER_GUIDE.md).

## Contents

- [Enable the crawler](#enable-the-crawler)
- [What the crawl fills beyond blocks and transactions](#what-the-crawl-fills-beyond-blocks-and-transactions)
- [Epoch snapshots](#epoch-snapshots)
- [Epoch parameters and stake distribution](#epoch-parameters-and-stake-distribution)
- [Account snapshots](#account-snapshots)
- [Certificates and withdrawals](#certificates-and-withdrawals)
- [Inputs, redeemers and datums](#inputs-redeemers-and-datums)
- [Backfills](#backfills)
- [Asset decimals and registry fields](#asset-decimals-and-registry-fields)
- [Crawler-fed UTxO set: balances without a provider](#crawler-fed-utxo-set-balances-without-a-provider)
- [Crawled data before the backend](#crawled-data-before-the-backend)
- [Input assets](#input-assets)
- [The crawled chain as the authority](#the-crawled-chain-as-the-authority)

## Enable the crawler

By default ODATANO indexes lazily: it asks a backend when the database misses a row. The crawler reads the
chain forward from a start block and stores `Blocks` and `Transactions` with their inputs, outputs, assets
and metadata. A query on that range is answered from the database.

Run the crawler on PostgreSQL. It has not been tested on SAP HANA, and SQLite is meant for development
(see [Which database for what](PRODUCTION_DEPLOYMENT.md#which-database-for-what)).

**Enable it** in the plugin configuration or with the `CRAWLER_*` environment variables:

```jsonc
"cds": { "requires": { "odatano-core": {
  "crawler": {
    "enabled": true,
    "startSlot": 12345678,
    "startBlockHash": "abc...",
    "source": "auto",            // "ogmios" = chain-sync, "pagination" = Koios or another ODATANO, "auto" = chain-sync when available
    "confirmationDepth": 3        // pagination stays this many blocks behind the tip
  }
}}}
```

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `enabled` | `CRAWLER_ENABLED` | `false` | Run the crawler |
| `startSlot` | `CRAWLER_START_SLOT` | none | Slot of the start block. Required when enabled |
| `startBlockHash` | `CRAWLER_START_HASH` | none | Hash of the start block, 64 hex characters. Required when enabled |
| `startHeight` | `CRAWLER_START_HEIGHT` | none | Height of the start block. Optional. With it, progress and rollback depth are known from the first block on |
| `source` | `CRAWLER_SOURCE` | `auto` | `ogmios`, `pagination` or `auto` |
| `confirmationDepth` | `CRAWLER_CONFIRMATION_DEPTH` | `3` | Blocks a crawl on pagination stays behind the tip, 0 to 2160. Chain-sync follows the tip and rolls back on a fork. On both sources a crawl at most this many blocks behind the tip counts as `synced` |
| `batchSize` | `CRAWLER_BATCH_SIZE` | `20` | Blocks a crawl on pagination asks for per round, 1 to 100 |
| `pollIntervalMs` | `CRAWLER_POLL_INTERVAL_MS` | `20000` | Wait of a crawl on pagination at the tip and after a failed round, 1000 to 3600000 |

A key in the plugin configuration wins over its environment variable. The settings of the sections below
are named with theirs.

- The crawler starts with the server and resumes at its cursor after a restart. The start block is used
  only while the database holds no cursor.
- When no backend answers at the start of the server, the crawler starts as soon as one does. No restart
  is needed.
- A crawler that starts sets `syncStatus` to `syncing`. On chain-sync it turns `synced` as soon as the
  stream is open and the cursor is at most `confirmationDepth` blocks behind the node's tip. Otherwise it
  turns `synced` once a stored block is that close to the tip. A status of `error` stays until a block is
  stored.
- Ogmios chain-sync is the preferred source: it reports rollbacks itself. Pagination over Koios or another
  ODATANO is the fallback.
- With `source: auto`, a crawl on pagination retries chain-sync every 30 seconds and hands over when it
  is usable. That covers a start while Ogmios is not reachable, and a chain-sync stream that cannot be
  reopened during a run. With `source: ogmios` the crawler halts there instead.
- Pagination checks each block's parent hash against the cursor and runs fork recovery on a mismatch.

**Rollbacks.** A chain-sync rollback deletes the blocks above the fork point. The crawler refuses it and
deletes nothing in these cases:

- The node's tip is behind the cursor, for example after its database was restored from an older
  snapshot. The crawler waits for the node: `SyncState.nodeBehindSince` is set, `syncStatus` is `syncing`,
  and the crawled chain does not answer in place of the backends. With `source: auto` it crawls on
  pagination meanwhile. The next chain-sync block clears `nodeBehindSince`.
- The rollback goes to genesis, to a block that is not stored, or more than k blocks deep (2160 on mainnet
  and preprod, 432 on preview). That is an inconsistency, not a fork: `syncStatus` turns `error` with the
  reason in `lastError`. After 5 such refusals in a row the crawler halts; `resumeCrawler` starts it again.

**Epochs.** A crawled epoch row is `final` once the crawl has passed the epoch and its rollback horizon
(3k/f slots: 36 hours on mainnet and preprod, 7.2 hours on preview) has passed. Until then a read asks the
backend again.

Control and status are at `/odata/v4/cardano-indexer/`:

```http
GET  /odata/v4/cardano-indexer/SyncState        # cursor: lastSlot, lastHeight, tip, syncStatus, errors
GET  /odata/v4/cardano-indexer/ReorgLog         # the rollbacks the crawler handled
GET  /odata/v4/cardano-indexer/getStatus()      # run state; source = chain-sync, pagination or null; nodeBehindSince
POST /odata/v4/cardano-indexer/pauseCrawler     # Admin
POST /odata/v4/cardano-indexer/resumeCrawler    # Admin
```

`getStatus()` is a function: call it with GET. Numbers come back as text.

| Field | Meaning |
|---|---|
| `running` | A crawler holds the lease, in this process or another instance |
| `syncStatus` | `stopped`, `syncing`, `synced` or `error`. `syncing` and `synced` are reported only while a crawler runs; without one the status reads `stopped`, or `error` when the crawler halted on one |
| `source` | `chain-sync` or `pagination` for the crawler of this process, `null` when it does not crawl |
| `lastSlot`, `lastHeight` | The cursor: the last block stored |
| `tipHeight`, `syncProgress` | The chain tip the crawler last saw, and the cursor height as a percentage of it. `syncProgress` is `null` while no crawler runs, because the tip is then as old as `lastIndexedAt`. It is also `null` for the first seconds of a crawler that has not read the tip yet, and reads `100.00` only next to `syncStatus: synced` |
| `consecutiveErrors` | Failed rounds in a row. The crawler halts at 10 |
| `lastIndexedAt` | When the last block was stored |
| `stalled` | `true` when the crawl is not paused and no block was stored for 10 minutes. That covers a crawler that holds the lease and stands still, and a crawl no process runs any more. `pauseCrawler` clears it |
| `nodeBehindSince` | Since when chain-sync waits for a node behind the cursor, else `null` |
| `utxoSet` | `enabled`, `status`, `anchorSlot`, `anchorHash`, `importedAt`, `error` |
| `epochSnapshots` | `enabled`, `source`, `lastEpoch`, `lastSource`, `lastSlot`, `accounts`, `lastAccountEpoch`, `lastAccountCount` |
| one entry per backfill | See [Backfills](#backfills) |

## What the crawl fills beyond blocks and transactions

The crawler also fills the tables an analysis needs:

| Table | What lands there | Default |
|---|---|---|
| `AssetHistory` | every mint and burn in the range, one row per unit and transaction | on |
| `Assets` | one row per native-asset unit seen: policyId, assetNameHex, decoded name, CIP-14 fingerprint, `decimals` from the CIP-68 reference datum for units with label 333 or 444 | on (`bare`) |
| `PoolEpochSnapshots`, `DrepEpochSnapshots`, `EpochLedgerSnapshots` | every pool and DRep once per epoch, plus treasury, reserves and stake totals | off |
| `AccountEpochSnapshots` | the reward accounts the node reports, once per epoch: balance, amount credited, pool, DRep | off |
| `TransactionCertificates`, `TransactionWithdrawals` | every certificate (stake, pool, DRep) and reward withdrawal in the range | off |
| `TransactionCredits` | every payment of a transaction into a reward account, possible from Dijkstra on | off; not filled from Koios |
| `TransactionRedeemers` | every redeemer: purpose, index, data (CBOR hex), execution units, the redeemed input or minted policy | on with Ogmios chain-sync |
| `TransactionDatums` | every witness-set datum: hash and the original CBOR bytes. Outputs with a datum hash and no inline datum refer to it | on with Ogmios chain-sync |

```jsonc
"crawler": {
  "assetHistory": true,        // mint and burn rows, derived from the block, no backend call
  "assetCatalogue": "bare",    // "off", "bare" (no backend call) or "enrich" (adds registry name, ticker, decimals)
  "assetEnrichRate": 2,        // units per second, "enrich" only
  "epochSnapshots": false,     // pool and DRep snapshots: Ogmios (node ledger), Koios or another ODATANO
  "accountSnapshots": false,   // reward accounts with the epoch snapshot: Ogmios, needs epochSnapshots
  "certificates": false        // certificates and withdrawals: Ogmios chain-sync or Koios
}
```

The environment variables are `CRAWLER_ASSET_HISTORY`, `CRAWLER_ASSET_CATALOGUE`,
`CRAWLER_ASSET_ENRICH_RATE` (1 to 20), `CRAWLER_EPOCH_SNAPSHOTS`, `CRAWLER_ACCOUNT_SNAPSHOTS` and
`CRAWLER_CERTIFICATES`.

- The two defaults cost no backend call. Both are derived from data the crawler already holds.
- `"enrich"` and `epochSnapshots` ask a backend and are therefore off by default.
- A catalogue row written by the crawl carries what the unit itself encodes. Supply and registry fields
  arrive on the first read of the asset through the API, or continuously with `"enrich"`.
- `assetCatalogue: "off"` and `assetHistory: false` switch both off.

## Epoch snapshots

`epochSnapshots` (`CRAWLER_EPOCH_SNAPSHOTS`, off) needs a backend that can list every pool and DRep:
Ogmios, Koios or another ODATANO. Ogmios is used when it is configured.

With Ogmios:

- The snapshot of an epoch is read from the node's ledger state at the first crawled block of that epoch.
- It holds the pool parameters, live and active stake, saturation, and the DReps with deposit, mandate and
  delegator count.
- One `EpochLedgerSnapshots` row holds treasury, reserves, total supply, live and active stake, and the
  always-abstain and always-no-confidence stake.
- The node keeps ledger state for its last k blocks only: 2160 on mainnet and preprod, 432 on preview. A
  block further behind the tip is skipped. A later block of the same epoch that is close enough still
  records the snapshot.
- Rows carry `source` (`ogmios`) and `snapshotHash`. The live `Pools` and `Dreps` rows are not touched.
- `liveDelegators` and `blocksEpoch` are not in the ledger state and stay empty. `blocksMinted` is counted
  from crawled blocks when the crawl started at or before Shelley.
- The node's live view has no active stake. `activeStake` of epoch E is the live stake that the snapshot of
  epoch E-1 recorded at its first block. The first Ogmios snapshot therefore leaves it empty.

With Koios or another ODATANO, and no Ogmios:

- The provider reports the pool and DRep set as it is now. An epoch is recorded only while the crawl is in
  the epoch of the chain tip.
- An epoch the crawler passes while it catches up is skipped. It is not filled with today's numbers.
- Rows carry `source` `koios` or `odatano`.

On both:

- Snapshots of a past range cannot be rebuilt. Run the crawler live from the point you care about.
- A reorg removes the snapshots taken at rolled-back blocks, and the epoch is taken again.
- `getStatus().epochSnapshots` shows the source the next snapshot would use and the newest snapshotted
  epoch.

## Epoch parameters and stake distribution

With Ogmios, the epoch snapshot also stores two things per epoch. Both come from the same ledger state as
the pool snapshot.

- `EpochParameters`: the epoch nonce and the maximum transaction size of epoch E. A neutral nonce is not
  stored.
- `EpochStakeDistributions` with `EpochPoolStakes`: the stake per pool that epoch E+1 uses. The ledger
  takes this snapshot at the start of epoch E, so the rows are written under E+1.
  - Pools without stake are left out. cardano-db-sync also lists a pool whose accounts in the snapshot
    all hold 0 ada, with amount 0. Ogmios cannot tell such a pool from one without accounts, so these
    rows are missing here. An imported epoch keeps them.
  - The deposit of an open governance proposal counts in the ledger toward the pool its return account
    delegates to. It is taken off that pool here; `liveStake` in `PoolEpochSnapshots` keeps the ledger
    figure.
  - The proposals are read at the snapshot block, and only proposals made before epoch E count. The
    ledger refunds a proposal that ends at the boundary before it takes the snapshot, so its deposit is
    already account balance there. When the snapshot block is out of reach, the proposals are read at
    the tip. `proposalsReadAt` says which.
  - The pool of each return account is read at the last crawled block of epoch E-1, as the snapshot saw
    it. Without that block it is read at the snapshot block, and when that fails, at the tip.
  - When the deposits do not fit the pools, the epoch gets no distribution and an error is logged.
- A pool snapshot stored without these rows gets them at the next crawler start, while its block is still
  inside the node's window.
- A reorg removes the rows read at rolled-back blocks.

Ogmios cannot read an epoch that has passed. Older epochs come from a cardano-db-sync database, once:

```sql
-- psql -At -v from_epoch=<epoch> -f export-epochs.sql > epochs.jsonl
SELECT json_build_object('epoch', epoch_no, 'maxTxSize', max_tx_size, 'nonce', encode(nonce, 'hex'))
  FROM epoch_param WHERE epoch_no >= :from_epoch AND nonce IS NOT NULL ORDER BY epoch_no;
SELECT json_build_object('epoch', es.epoch_no, 'pool', encode(ph.hash_raw, 'hex'), 'amount', sum(es.amount)::text)
  FROM epoch_stake es JOIN pool_hash ph ON ph.id = es.pool_id
 WHERE es.epoch_no >= :from_epoch GROUP BY es.epoch_no, ph.hash_raw ORDER BY es.epoch_no, ph.hash_raw;
```

```bash
# the file lies on the server; progress in getStatus().epochDataImport
curl -X POST .../odata/v4/cardano-indexer/importEpochData -H 'Content-Type: application/json'   -d '{"path":"/data/epochs.jsonl"}'
```

- An epoch the crawler stored keeps its rows. A repeat replaces imported epochs.
- Stake lines of one epoch must stand together, as the query sorts them.
- `GetEpochDataGaps(fromEpoch, toEpoch)` in the read service lists the epochs without parameters or without
  a stake distribution. Parameters count as missing only for epochs that have started. The stake of the next
  epoch is already stored, so it is checked one epoch further.

## Account snapshots

`accountSnapshots` (`CRAWLER_ACCOUNT_SNAPSHOTS`, off) adds the reward accounts to the epoch snapshot,
read from the node at the same block. It needs `epochSnapshots` and Ogmios. One row per account and
epoch in `AccountEpochSnapshots`:

| Field | Meaning |
|---|---|
| `withdrawableAmount` | balance of the reward account at the snapshot block |
| `creditedAmount` | what the ledger added since the snapshot of the epoch before: the balance difference plus the withdrawals in between |
| `deposit`, `poolId`, `drepId` | key deposit and the delegations at that block |

The block of an epoch's snapshot is `EpochLedgerSnapshots.accountSnapshotSlot`.

- **Which accounts.** The crawler asks the node about every account it knows: the stake keys of the
  UTxO set (`utxoSet`) and the stake addresses of crawled certificates (`certificates`). With neither
  switched on there is nothing to ask. The node answers for an account that is delegated to a pool or
  to a DRep. A registered account without a delegation gets no row.
- **Balance.** Ogmios 7.0 reports the balance only for an account delegated to a pool. For an account
  delegated to a DRep alone `withdrawableAmount` is empty.
- **Credited amount.** It is the staking reward of the epoch boundary, and also a treasury withdrawal
  or a refunded proposal deposit paid to the account. It needs `certificates`, which stores the
  withdrawals, and the snapshot of the epoch before. It is empty when one of them is missing, when a block
  of the interval was stored without its withdrawals (`Blocks.withdrawalsReported`), and when the result
  would be below zero. The first epoch after the upgrade has it empty, because older blocks carry no
  marker until `backfillCertificates` ran over them.
- **Volume and time.** One row per reported account per epoch, about 1.3 million on mainnet. The node
  is asked in requests of 2000 accounts. 5000 accounts took half a second on preview.
- `getStatus().epochSnapshots` shows `accounts`, `lastAccountEpoch` and `lastAccountCount`.

```http
GET /AccountEpochSnapshots?$filter=stakeAddress eq 'stake1...'&$orderby=epoch desc
```

## Certificates and withdrawals

`certificates` (`CRAWLER_CERTIFICATES`, off) writes:

- one `TransactionCertificates` row per certificate and kind, with `stakeAddress`, `poolId`, `drepId`,
  `deposit` and the retirement `epoch` where the kind carries them
- one `TransactionWithdrawals` row per reward account withdrawn from
- one `TransactionCredits` row per reward account a transaction pays into; not filled from Koios

The kinds include `stake_registration`, `stake_deregistration`, `pool_delegation`, `vote_delegation`,
`pool_registration`, `pool_retirement`, `drep_registration`, `drep_update` and `drep_retirement`.

- A Conway certificate that delegates stake and vote becomes a `pool_delegation` row and a
  `vote_delegation` row with the same `certIndex`. Ogmios and Koios therefore produce the same rows.
- The knob costs no extra request. Ogmios chain-sync delivers certificates with the block, and Koios
  returns them in the `/tx_info` call the crawl makes anyway.
- On a crawl whose source reports neither, the tables stay empty and the crawler logs a warning once.
- The current pool or DRep of a stake key is its newest `pool_delegation` or `vote_delegation` row. The
  filter names the stake key alone, because `kind` is not indexed. A stake key has few rows; take the
  first one of the wanted kind:

```
GET /odata/v4/cardano/TransactionCertificates?$filter=stakeAddress eq 'stake_test1…'&$orderby=tx/slot desc
```

## Nested transactions

From the Dijkstra era on a transaction can hold others. Each nested transaction has its own hash, inputs,
outputs, certificates and mint. The crawler stores it like any other, with these differences:

- `Transactions.parentTxHash` names the transaction around it, and `nestedTransactions` lists the nested ones
  of a transaction.
- `txIndex` is the block index of the transaction around it. `txSeq` counts nested transactions too, each
  directly after the transaction around it.
- `fee` is 0, because the transaction around it pays. `Blocks.txCount` does not count it.
- Value balances only over a transaction together with its nested ones. A single one can spend more or less
  than it creates.
- When the scripts of the outer transaction fail, the ledger applies none of the nested ones, and none is
  stored.

```http
GET /Transactions('<hash>')?$expand=nestedTransactions
```

A crawl through Dijkstra needs an Ogmios that reads the blocks of cardano-node 12. Ogmios 7.0.0 stops at them.

## Inputs, redeemers and datums

These need no knob:

- Every `TransactionInputs` row carries the outpoint it consumed (`spentTxHash`, `spentOutputIndex`) and
  the `utxoData` of the spent output: datum hash, inline datum, reference-script hash. A UTxO can be
  followed from the output that created it to the input that spent it.
- `TransactionRedeemers` holds one row per redeemer, keyed `(tx, purpose, redeemerIndex)`. `data` is the
  PlutusData as CBOR hex, `mem` and `steps` are the execution units. A `spend` redeemer names the input it
  unlocks (`spentTxHash`, `spentOutputIndex`), a `mint` redeemer its `policyId`.
- `TransactionDatums` holds one row per witness-set datum, keyed `(tx, dataHash)`. `datum` is the CBOR as
  the transaction carried it.
- An output with `utxo_dataHash` and no inline datum is resolved through the datum the spending
  transaction supplied: `GET /TransactionDatums?$filter=dataHash eq '<hash>'`, or `$expand=datums` on
  `Transactions`.
- Redeemers and datums come with Ogmios chain-sync. A crawl on Koios leaves both tables
  empty. Koios reports datums as JSON, not as the bytes.

Transaction rows hold the same ledger view whichever source the crawl used:

- Inputs are in ledger order: regular, collateral, reference, each by transaction hash and output index.
- After a failed script (phase 2) a transaction has only its collateral and reference inputs and the
  collateral return. Otherwise it has no collateral return.

`CardanoBackendService` returns stored transactions with `redeemers` and `datums`. An input whose outpoint
is not recorded comes back with `txHash` and `outputIndex` `null`. `GetTransaction` and
`GetTransactionsBatch` then take the transaction from a backend that can serve it.

## Backfills

A backfill completes rows that were stored before a field or a knob existed. All need `Admin` and run
detached. Progress is in `getStatus()` under the key in the last column. It is kept in memory and reads
`none` after a restart.

- Each kind runs once per process at a time. `backfillTransactions`, `backfillOutputDatums` and
  `backfillReferenceScripts` write the same outputs and inputs, so one of the three runs at a time.
  `pruneInputAssetCopies` and `restoreInputAssetCopies` never run together, and neither runs next to one
  of those three. `backfillMetadataPayloads` and `backfillTransactions` never run together.
- `cancelMaintenance(run)` stops a running backfill or walk at its next window, page or batch. `run` is the
  `getStatus()` key, for example `metadataBackfill`. What it wrote stays, and the status turns `cancelled`.
  A new start begins again at its first slot or key.
- The walks let other requests through between their steps, also on SQLite.

| Action | Fills | Backend | `getStatus()` key |
|---|---|---|---|
| `backfillCertificates(fromSlot, toSlot)` | `TransactionCertificates`, `TransactionWithdrawals` and `TransactionCredits` of blocks crawled without `certificates` | Ogmios | `certificateBackfill` |
| `backfillTransactions(fromSlot, toSlot)` | empty input and output fields, `TransactionRedeemers`, `TransactionDatums`, metadata payloads that differ from the chain; brings rows to the ledger view | Ogmios | `transactionBackfill` |
| `backfillMetadataPayloads(fromSlot, toSlot)` | metadata payloads that are missing or differ from the chain, and nothing else | Ogmios | `metadataPayloadBackfill` |
| `backfillReferenceScripts(fromSlot, toSlot)` | reference-script hash, size and type of outputs and of their UTxO set rows, size and type of inputs that carry the hash, and nothing else | Ogmios | `referenceScriptBackfill` |
| `backfillOutputDatums()` | inline datum and reference script of outputs stored with a datum hash alone | Koios or another ODATANO | `datumBackfill` |
| `backfillPaymentCredentials()` | `paymentCredential` of rows that lack it | none | `credentialBackfill` |
| `backfillAssetDecimals()` | `Assets.decimals` | none | `decimalsBackfill` |
| `backfillAssetRegistry(source, path)` | the CIP-26 registry fields of `Assets` | Koios, or none with `source: "file"` | `registryBackfill` |
| `backfillMetadataPositions(fromSlot, toSlot)` | `txSeq` of `TransactionMetadata` rows whose position is empty or differs | none | `metadataBackfill` |
| `backfillEpochs()` | block count, transaction count, fees, block times and `final` of crawled epochs | none | `epochBackfill` |
| `backfillAssetSlices()` | policy id, hex name, decoded name and fingerprint of every stored asset row | none | `sliceBackfill` |
| `recheckFailedSubmits()` | `submitted` again for a failed submission, signing request or wallet job whose transaction is on chain with passing scripts, with a `resolution` note. Of the wallet jobs it reads those failed as `TX_DROPPED` or `SUBMIT_REJECTED` | the crawled chain, then a transaction lookup | `failedRecheck` |

**`backfillCertificates`.** Turn `certificates` on first, so new blocks carry the rows. Then run the
backfill once for the range crawled before:

```
POST /odata/v4/cardano-indexer/backfillCertificates   { "fromSlot": "…", "toSlot": "…" }
GET  /odata/v4/cardano-indexer/getStatus()            # → certificateBackfill.status: running, done or failed
```

- Both slots are optional. `fromSlot` defaults to the crawl start, `toSlot` to the crawler cursor. A
  `toSlot` past the cursor is refused.
- The backfill opens a second Ogmios chain-sync stream. It starts at the newest crawled block below
  `fromSlot` and ends at the first block past `toSlot`.
- It writes `TransactionCertificates`, `TransactionWithdrawals` and `TransactionCredits`, keyed like the
  crawl, and removes the rows of a transaction whose script phase failed (`removed`). A repeat changes nothing.
- It marks each block whose transactions all report their withdrawals (`Blocks.withdrawalsReported`), so
  account snapshots derive `creditedAmount` over it.
- A block the database does not hold, for example one rolled back since, is skipped. So is a block stored
  without its nested transactions; both are logged.
- The crawler may keep running. Rows are committed per 200 blocks.
- `getStatus().certificateBackfill` reports the range, `atSlot`, `transactions`, `removed`, counts and
  timestamps.

**`backfillTransactions`.** Same range rules and lifecycle as `backfillCertificates`:

```
POST /odata/v4/cardano-indexer/backfillTransactions   { "fromSlot": "…", "toSlot": "…" }
GET  /odata/v4/cardano-indexer/getStatus()            # → transactionBackfill.status: running, done or failed
```

- It fills empty input fields only: the outpoint, `utxoData`, a missing address with its assets.
- It fills the empty datum and reference-script fields of stored outputs (`transactionBackfill.outputs`),
  and of every input that names such an output and of its UTxO set row. That follows each batch in
  transactions of its own, 5,000 input rows each, and the output row is written last.
- It writes the `TransactionRedeemers` rows that are missing or differ and the `TransactionDatums` rows that
  are missing. `transactionBackfill.redeemers` and `.datums` count the rows written, so a repeat run shows 0.
- It replaces a stored metadata payload that is missing or differs from the chain, and stores a label the
  index lacks (`transactionBackfill.metadata`). Two payloads with the same content in another key order count
  as equal. This needs Ogmios started with `--include-metadata-cbor`; a label that arrives without its CBOR
  is left as stored.
- It rewrites rows that an earlier pagination crawl stored differently to the ledger view. Inputs
  are moved by their outpoint. The regular inputs of a failed script and outputs that were never produced
  are removed (`transactionBackfill.rewritten`).
- A transaction whose stored inputs cannot be matched is left as it is and counted in
  `transactionBackfill.skipped`. That is the case with another count, other flags, another address or
  lovelace amount per position, or no outpoint to move by.
- Rows are committed per 200 blocks, and sooner where blocks hold many inputs: a batch ends after 5,000
  inputs. The status moves and `cancelMaintenance` takes effect at the end of a batch.

**`backfillMetadataPayloads`.** The repair for an index crawled over Ogmios without
`--include-metadata-cbor`: its metadata payloads lack the byte strings. Same range rules and lifecycle as
`backfillCertificates`, and Ogmios must run with the flag:

```
POST /odata/v4/cardano-indexer/backfillMetadataPayloads   { "fromSlot": "…", "toSlot": "…" }
GET  /odata/v4/cardano-indexer/getStatus()            # → metadataPayloadBackfill: status, atSlot, labels, payloads, incomplete, error
```

- It reads and writes `TransactionMetadata` only: one read per batch of blocks, and a write for the payloads
  that are missing or differ (`payloads`). A repeat run writes nothing. On a large index it is the faster
  way; `backfillTransactions` does the same next to its other work.
- `labels` counts the labels read from their CBOR, `incomplete` those that came without readable CBOR and
  stay as stored.
- A stream without any metadata CBOR ends the run as `failed`: Ogmios runs without the flag.

**`backfillReferenceScripts`.** The repair for an index whose outputs or inputs lack the hash, the size or
the type of a reference script: rows an earlier version stored, and inputs that copied them. Same range
rules and lifecycle as `backfillCertificates`:

```
POST /odata/v4/cardano-indexer/backfillReferenceScripts   { "fromSlot": "…", "toSlot": "…" }
GET  /odata/v4/cardano-indexer/getStatus()            # → referenceScriptBackfill: status, atSlot, scripts, outputs, inputs, ledgerUtxos, error
```

- It looks at the outputs of the stream that carry a reference script (`scripts`) and writes the three
  fields where they are empty: on the stored output (`outputs`) and on its `LedgerUTxOs` row
  (`ledgerUtxos`). No other field is read or written, and a repeat run writes nothing.
- Inputs (`inputs`) are filled where they stand in the chain. After each batch of blocks the stored inputs
  of those slots are read by their key. One that carries the script hash without the size or the type
  takes both from the stored output it names. It stays as it is when that output is not stored, lacks the
  fields or holds another hash.
- Run slices in ascending order, so an input finds its output complete. A slice fills the outputs created
  in it and the inputs that stand in it.
- An output stored without the hash is the one case read the other way: the inputs that name it are found
  through the index on the outpoint, wherever they stand, and get all three fields. Their keys are read
  once, then written 5,000 rows per transaction, and the output row is written last. A run that ends in
  between finds the output incomplete and goes on with the inputs that are left.
- An input without the hash whose output has one is not found here. `backfillTransactions` fills it, since
  it reads the spent output of every input.
- `cancelMaintenance` takes effect between two steps. `atSlot` then stays at the last batch that was
  written whole.
- Reference scripts exist from the Babbage era on, on mainnet from slot 72316896. An earlier `fromSlot`
  only costs time.
- On PostgreSQL every filled row is written anew, so the tables grow by those rows until a vacuum frees
  the old ones.

**`backfillOutputDatums`.** An output read through Koios by an earlier version has its `utxo_dataHash` but
an empty `utxo_inlineDatum`, also where the datum is inline. Without Ogmios, this backfill repairs such rows
by reading the transactions again from the backend:

```
POST /odata/v4/cardano-indexer/backfillOutputDatums
GET  /odata/v4/cardano-indexer/getStatus()            # → datumBackfill: status, scanned, candidates, transactions, outputs, inputs, ledgerUtxos
```

- It walks `TransactionOutputs` in key order and reads every transaction that holds an output with a datum
  hash and no inline datum.
- It writes the inline datum and the reference-script fields to the inputs that name the output and to its
  `LedgerUTxOs` row, then to the output. Only empty fields change.
- An output whose datum is given by hash alone stays as it is and is read again on a repeat.

**`backfillPaymentCredentials`.** Walks `TransactionOutputs`, `TransactionInputs` and `LedgerUTxOs` once in
key order and decodes the stored address. Rows that carry a credential are left alone, so a repeat changes
nothing. `AddressUTxOs` is a cache and refills itself.

```
POST /odata/v4/cardano-indexer/backfillPaymentCredentials
GET  /odata/v4/cardano-indexer/getStatus()            # → credentialBackfill: status, table, outputs, inputs, ledgerUtxos
```

**`backfillMetadataPositions`.** Walks the stored transactions by slot window and writes `txSeq` to the
metadata rows whose position is empty or differs. `GetMetadataByLabel` returns a row only once it has its
`txSeq`. Both slots are optional and default to the stored range.

```
POST /odata/v4/cardano-indexer/backfillMetadataPositions   { "fromSlot": "…", "toSlot": "…" }
GET  /odata/v4/cardano-indexer/getStatus()            # → metadataBackfill: status, atSlot, toSlot, rows
```

**`backfillAssetSlices`.** Brings every stored asset row to one form: policy id, hex name, decoded name
(null for an asset without a name) and CIP-14 fingerprint. It covers `TransactionOutputAssets`,
`TransactionInputAssetCopies`, `LedgerUTxOAssets`, `LedgerAddressAssets`, `UTxOAssets` and
`AddressAssets`, and changes only rows that differ, so a repeat changes nothing.

```
POST /odata/v4/cardano-indexer/backfillAssetSlices
GET  /odata/v4/cardano-indexer/getStatus()            # → sliceBackfill: status, table, outputs, inputs, ledgerUtxos, ledgerAddresses, utxoSlices, addressSlices
```

`backfillAssetDecimals` and `backfillAssetRegistry` are described in the next section, `backfillEpochs`
under [Crawled data before the backend](#crawled-data-before-the-backend).

## Asset decimals and registry fields

`Assets.decimals` is the number of decimal places of a token.

- For a unit with CIP-68 label 333 or 444 it is the `decimals` field of the reference datum. The datum is
  read from the output that holds the reference NFT in the crawled chain.
- The NFT is followed from its latest mint through the spending transactions, so a metadata update shows
  up. A datum given by hash is taken from `TransactionDatums`.
- For any other unit it is the CIP-26 registry value (`registryDecimals`).
- The crawler sets it when it writes the catalogue row, and again on every block whose outputs carry a
  reference NFT. The lazy path sets it when it writes the row.
- `backfillAssetDecimals` pages the catalogue by unit and fills older rows. A repeat refreshes the values.

```
POST /odata/v4/cardano-indexer/backfillAssetDecimals
GET  /odata/v4/cardano-indexer/getStatus()            # → decimalsBackfill: status, scanned, candidates, filled
```

The CIP-26 registry fields are off-chain data: `registryName`, `registryTicker`, `registryDecimals`,
`registryDescription`, `registryUrl`, `registryLogo`. The lazy path takes them from the backend when it
writes a row. The crawler's catalogue rows carry none. `backfillAssetRegistry` fills them from one of two
sources.

**From the registry's repository** (`source: "file"`):

```bash
# mainnet: cardano-token-registry, folder mappings. preview and preprod: metadata-registry-testnet, folder registry
git clone --depth 1 https://github.com/cardano-foundation/cardano-token-registry /data/token-registry
```
```
POST /odata/v4/cardano-indexer/backfillAssetRegistry
{"source": "file", "path": "/data/token-registry/mappings"}
```

- `path` is a folder the server can read, in the image a mounted volume.
- Every entry file is read once and written to the `Assets` rows of its unit. No backend and no network is
  involved.
- `absent` counts registry units the database has no `Assets` row for. The import does not create rows.
- `skipped` counts entries that describe a script, not an asset.
- Pull the repository and run it again to pick up new entries.

**From Koios** (`source: "koios"`, the default):

```
POST /odata/v4/cardano-indexer/backfillAssetRegistry
```

- It fills every unit the registry lists (Koios `asset_token_registry`), about 8,000 on mainnet.
- Each unit is read from the backend, 4 per second. Every slice of the unit receives the values, `decimals`
  only where it is still empty.
- The crawler may keep running. A repeat refreshes the values.

```
GET  /odata/v4/cardano-indexer/getStatus()            # → registryBackfill: status, units, processed, filled, absent, skipped, failed
```

## Crawler-fed UTxO set: balances without a provider

`utxoSet` (`CRAWLER_UTXO_SET`, off) makes the crawl keep a UTxO set of its own. It lives in separate tables
without a TTL. The provider-fed `Addresses` and `AddressUTxOs` keep their one-hour TTL.

| Table | What lands there |
|---|---|
| `LedgerUTxOs` with `LedgerUTxOAssets` | Every output since the anchor. A row is unspent while `spentTxHash eq null`; `spentTxHash` and `spentSlot` name the spending transaction. `utxo_referenceScriptHash`, `utxo_referenceScriptSize` (bytes) and `utxo_referenceScriptType` (`native`, `plutusV1` to `plutusV3`) describe a reference script on the output |
| `LedgerAddresses` with `LedgerAddressAssets` | Running `totalLovelace`, `utxoCount` and asset balances per address, as of the crawl tip |
| `LedgerAccounts` | `controlledAmount`, `addressCount`, `utxoCount` per stake key, summed over its base addresses |

- With the reference-script fields a consumer can leave such outputs out of its coin selection, or price
  the Conway reference-script fee.
- Delegation stays a query over `TransactionCertificates`, so turn `certificates` on as well.
- Rewards are ledger state and still come from a backend.

The set needs an **anchor**: a one-off import of the UTxO set at a recent block. The node hands out its
UTxO set only for a recent point, never for the start slot of the crawl. The crawler then applies only the
blocks after the anchor. Until the import has run, the knob does nothing and the crawler logs an error at
start.

```
# 1. crawl to the tip, then pause
POST /odata/v4/cardano-indexer/pauseCrawler

# 2a. a small chain, such as a local test network: acquire the set at the crawler cursor from the node
POST /odata/v4/cardano-indexer/importUtxoSet   { "source": "ogmios" }

# 2b. preview, preprod and mainnet: dump with cardano-cli, because the whole-set Ogmios query needs
#     too much memory there. On a test network pass --testnet-magic <n> in place of --mainnet.
cardano-cli query tip --mainnet                        # note slot + hash
cardano-cli query utxo --mainnet --whole-utxo --out-file utxo.json
cardano-cli query tip --mainnet                        # same hash? then the anchor is valid
jq -c 'to_entries[]' utxo.json > utxo.ndjson           # streamable, one entry per line
POST /odata/v4/cardano-indexer/importUtxoSet
     { "source": "file", "filePath": "/data/utxo.ndjson", "anchorSlot": "…", "anchorHash": "…" }

# 3. poll until status is "active", then resume
GET  /odata/v4/cardano-indexer/getStatus()             # → utxoSet.status
POST /odata/v4/cardano-indexer/resumeCrawler
```

**Repairing an import**

- The import loads the rows first and derives the sums at the end: `LedgerAddresses`,
  `LedgerAddressAssets`, `LedgerAccounts`.
- If only that last phase fails, rebuild the sums from the loaded rows, crawler paused:
  `importUtxoSet { "source": "aggregates" }`. It uses the stored anchor. A cursor that moved past the
  anchor is set back to it, and the blocks after it are crawled again. It refuses once blocks have been
  applied to the set.
- Rows imported from a dump carry the reference script of their output (hash, size, type) as the dump
  prints it.
- A set imported without those columns is completed in place, crawler paused:
  `importUtxoSet { "source": "scripts", "filePath": "/data/utxo.ndjson" }` reads the same dump again and
  writes only the rows that carry a script. Without `filePath`, the unspent rows that hold a hash but no
  size are asked at the node (Ogmios). The set stays `active` throughout.

**Locks**

- The import refuses to start while the crawler holds its lease, or when the cursor is already past the
  anchor.
- It holds the cursor lease for its whole duration and takes it again inside every write transaction.
  `resumeCrawler` on any instance and a second import wait until it has finished. A takeover stops it
  before the next batch commits.

**Anchor check and reorgs**

- Before the first block after the anchor is applied, the crawler checks that the anchor is exactly the
  block it followed last. That also covers an anchor at the configured start block. A snapshot taken on a
  fork that was dropped invalidates the set.
- A reorg that reaches behind the anchor invalidates the set too (`utxoSet.status = invalid`). Run the
  import again.
- A reorg after the anchor is undone in place. Rows the rolled-back blocks created are dropped, rows they
  spent are reopened, and the address and account sums are taken back by the amounts those blocks added.
  The progress marker follows the cursor back.
- Switching `utxoSet` off while the crawler keeps running leaves the set behind. On the next start with the
  knob on, a cursor ahead of the last applied slot marks the set `invalid`.
- Rows that came with the snapshot carry `createdSlot = null`.

**Vacuum on PostgreSQL**

- Every spend updates its row in `LedgerUTxOs`. The old row version stays in the indexes until a vacuum
  removes it, and a read of a busy address walks over all of them.
- At start ODATANO sets `autovacuum_vacuum_scale_factor = 0`, `autovacuum_vacuum_threshold = 50000` and
  `vacuum_index_cleanup = on` on the five `Ledger*` tables. A vacuum then runs after 50,000 updated or
  deleted rows, whatever the size of the table, and always cleans the indexes.
- A table that carries an `autovacuum_*` or `vacuum_index_cleanup` option of its own keeps it. Set your
  own values with `ALTER TABLE … SET (…)`.
- `VACUUM (PARALLEL 0) odatano_cardano_ledgerutxos` removes the dead entries at once, for example when
  reads of a busy address have become slow.

**SQLite precision.** SQLite stores every `Decimal` of this project as a double (`@cap-js/sqlite`). An
amount above 2^53 keeps about 16 significant digits there. In lovelace that is about 9.0 billion ADA, which
only supply totals reach. For a token it is a quantity above 9.007e15 units, a fraction of one token with
18 decimals. This holds for the ledger tables as for `Epochs` and `NetworkInformation`. PostgreSQL and HANA
hold the exact values, and the dump is parsed without loss.

```
GET /odata/v4/cardano/LedgerAddresses('addr_test1…')?$expand=assets
GET /odata/v4/cardano/LedgerUTxOs?$filter=address eq 'addr_test1…' and spentTxHash eq null&$expand=assets
GET /odata/v4/cardano/LedgerAccounts('stake_test1…')?$expand=addresses
```

- The set is as fresh as the crawl: at the tip on chain-sync, `confirmationDepth` blocks behind it on
  pagination. A caller who needs the mempool view keeps using `GetUTxOsByAddress`.
- Ogmios and Koios report whether a script failed (phase 2): Ogmios through `spends`, Koios through
  `valid_contract` with its collateral inputs and output. A transaction with a failed script
  consumes its collateral and produces only the collateral return, on every path.

## Crawled data before the backend

Some values come from the crawled tables and not from a backend, but only while the crawled data is
complete for them. For a value that depends on the current chain state this needs a live crawler at the
tip: `SyncState.syncStatus` is `synced` and the crawler holds its lease. Otherwise the backend's value
stays.

| Value | From | Condition |
|---|---|---|
| `Pools.blocksEpoch` | crawled `Blocks` of the current epoch with `slotLeader` = the pool | crawler at the tip, crawl started before the epoch |
| `Pools.blocksMinted` | all crawled `Blocks` of the pool | crawler at the tip, crawl started at or before the first Shelley slot |
| `Accounts.controlledAmount` | `LedgerAccounts.controlledAmount` + the reward balance | crawler at the tip, UTxO set `active` |
| `Accounts` → `Address` | `LedgerAddresses` of the stake key with their unspent `LedgerUTxOs`. Also on Ogmios alone, whose account has no address list | crawler at the tip, UTxO set `active` |
| `NetworkInformation.circulatingSupply` | `SyncState.utxoSetLovelace`: the lovelace over the unspent `LedgerUTxOs`, set by the import and moved by every applied or rolled-back block. Every crawler start compares it with the address sums while the crawl runs and corrects a difference | crawler at the tip, UTxO set `active`, `utxoSetLovelace` not null |
| `GetUTxOsByCredential` | addresses from `LedgerAddresses.paymentCredential`, their unspent `LedgerUTxOs` checked at the node by output reference | crawler at the tip, UTxO set `active`, credential column filled |
| `Addresses`, `GetAddressByBech32`, `GetAssetsByAddress`, `GetUTxOsByAddress` | the unspent `LedgerUTxOs` of the address checked at the node by output reference, balance summed over them, type and stake address decoded from the address | crawler at the tip, UTxO set `active` |
| `GetLatestTransactionsByAddress`, `AddressTransactions` | outputs the address received and spent since the anchor, net amounts per transaction | crawler at the tip, UTxO set `active`; addresses older than the anchor ask a provider when fewer than `limit` crawled transactions exist |
| `Pools.activeStake`, `activeSize` | `PoolEpochSnapshots` of the running epoch (source `ogmios`) | crawler at the tip, backend reports no active stake |
| `Accounts.withdrawalsSum` | sum of `TransactionWithdrawals` | crawler at the tip, certificates crawled since Shelley, backend reports none |
| `Epochs.blockCount`, `txCount`, `fees`, `firstBlockTime`, `lastBlockTime` of crawled epochs | crawled `Blocks` of the epoch | crawl started before the epoch |

**`GetUTxOsByCredential`** needs no Koios this way.

- `LedgerAddresses.paymentCredential` is filled in the background after an import. Until it is complete,
  the action keeps using Koios.
- The node check is a keyed lookup: Ogmios `queryLedgerState/utxo` by output reference. It drops outputs
  spent after the crawler cursor. Without Ogmios the answer is the set as of the cursor.
- Outputs created after the cursor are missing. On chain-sync that is the block being written, on
  pagination the last `confirmationDepth` blocks.
- The node's address query is not used here: it scans the whole UTxO set on every call. That scan is what
  an address read costs on an instance without an active set.

**Epoch totals** let a crawl on Ogmios alone describe its epochs.

- Ogmios serves no past epoch, so the crawler writes the row from its own blocks. Start and end time are
  derived from the slots. `output` and `activeStake` stay empty.
- With a provider, the provider's row is kept and only the totals are replaced.
- The crawler writes the totals when it passes an epoch.
- `backfillEpochs` writes them again for every epoch the crawl covers in full, and creates the row of an
  epoch that has none. It reads the stored blocks only and may be repeated. Requires Admin.

```
POST /odata/v4/cardano-indexer/backfillEpochs
GET  /odata/v4/cardano-indexer/getStatus()            # → epochBackfill: status, atEpoch, toEpoch, updated, created
```

**`Blocks.slotLeader`** is the bech32 id of the pool that produced the block, on every backend. A database
crawled by an earlier version can hold the Ogmios issuer key (64 hex characters) or the Koios VRF key
(`vrf_vk1…`), which the pool counts above do not match. `scripts/migrate-slot-leader.mjs` in the repository
turns those values into one SQL update. It derives the pool id from an issuer key and matches a VRF key
against the registered pools of an Ogmios `stakePools` response:

```bash
psql -Atc "SELECT DISTINCT slotLeader FROM odatano_cardano_Blocks WHERE slotLeader NOT LIKE 'pool1%'" \
  | node scripts/migrate-slot-leader.mjs --stake-pools stake-pools.json > slot-leader.sql
psql -f slot-leader.sql
```

A VRF key of a pool that is no longer registered is listed as unmapped and left as it is.
`--extra-map` takes such values as `<old value> <pool id>` lines.

## Input assets

The assets of a transaction input (`TransactionInputs/assets`, `TransactionInputAssets`) are the assets
of the output it spent. An input reads them from one of two places, never from both:

- a stored copy of them, kept with the input (`TransactionInputAssetCopies`), or
- the spent output itself, which the input points at (`TransactionInputs.spentTxSeq`).

The answer is the same either way; the cost differs:

| | Copy | Reference to the output |
|---|---|---|
| Storage | Every asset of every spent output is stored twice | Stored once |
| Reading one transaction | One lookup | One lookup per input |
| Reading the inputs of many transactions in a row | One contiguous range | One lookup per input, scattered over the chain |

Measured on a mainnet database (PostgreSQL, 1.5 billion copy rows, 402 GB): the input assets of 400
transactions read in 7 to 36 ms from the copies, and in 0.5 to 0.8 s from the outputs when the pages are
not cached. At the tip the difference is small.

What decides which place an input uses:

- **New blocks.** `inputAssetCopies` (`CRAWLER_INPUT_ASSET_COPIES`, off): off points an input at its
  spent output when that output is stored, and keeps a copy otherwise. On keeps a copy for every input.
- **Transactions indexed on demand** and blocks stored by an earlier version have copies.
- **`pruneInputAssetCopies(fromSlot, toSlot, slotWindow)`** (Admin) moves the inputs of a slot range from
  copies to their output.
- **`restoreInputAssetCopies(fromSlot, toSlot, slotWindow)`** (Admin) is the way back: it writes the copies
  again from the outputs.

`pruneInputAssetCopies` in detail:

- The slots are those of the spending transaction, and both are required.
- An input moves only when its spent output is stored and holds exactly the assets of the copy. Then the
  copy is deleted.
- An input is left when its spent output is not stored, such as an output from before the start of the
  crawl, or when the output differs from the copy.
- Progress is in `getStatus().copyPrune`: `referenced` inputs moved, `kept` inputs left as they were,
  `deleted` copy rows. `restoreInputAssetCopies` reports in `getStatus().copyRestore`.

Disk space on PostgreSQL:

- The space of the deleted copies is free once the table is rewritten:
  `VACUUM FULL odatano_cardano_transactioninputassetcopies`, which locks the table while it runs.
- The walk also rewrites every input it moves. Run `VACUUM (PARALLEL 0) odatano_cardano_transactioninputs`
  between slot ranges, so the next range reuses that space. Without it the inputs table and two of its
  indexes grow by the rows rewritten.
- A plain `VACUUM` uses parallel workers on this table and is faster. In a container it needs a `shm_size`
  above `maintenance_work_mem`, else it ends with `could not resize shared memory segment`.

Both walks:

- run on PostgreSQL and SQLite, detached, one transaction per window of slots (`slotWindow`, 20 000 unless
  given). The crawler may keep running.
- report progress once per window. A larger window does not make the walk faster.
- roll back and end when a window would leave an input with copies and a reference.

A consumer that reads long ranges of inputs, such as an analytics job that recomputes history, wants copies
for the range it reads. Older history can be pruned.

## The crawled chain as the authority

With a crawl that started at or before the first Shelley slot and runs at the tip, the database
holds every block and transaction since Shelley. `authoritative` (`CRAWLER_AUTHORITATIVE`, off)
then answers a lookup the database misses with 404 and does not ask Koios or another ODATANO:

| Lookup | Answer from the crawled chain |
|---|---|
| `Blocks`, `GetBlockByHash` | 404 `not in the crawled chain up to slot …` |
| `Transactions`, `GetTransactionByHash` | same |
| `GetMetadataByTxHash` | empty list for a crawled transaction without metadata; 404 for an unknown one |
| `Assets`, `GetAssetInfo` | supply = mints − burns and the mint count from `AssetSupply`, which the crawler keeps per block (computed once at the first crawler start, in the background before the first block; until then the backend answers), first mint (transaction and time), CIP-25 payload (label 721) of the latest mint; registry fields from the stored `Assets` rows (filled by the lazy path or `backfillAssetRegistry`), `decimals` from the CIP-68 reference datum when the chain holds one. 404 for a unit never minted. Needs `assetHistory` crawled since Shelley |
| `GetAssetHistory` | the crawled `AssetHistory` rows, newest first |

- The same answers apply without the knob when no configured backend can serve the lookup at all, as on a
  deployment with Ogmios alone. A miss is then a 404 and not a 503.
- Two gaps remain. Blocks and transactions of the Byron era, on mainnet and preprod before Shelley, are not
  in the database. Neither are those of the last `confirmationDepth` blocks of a crawl on pagination. Both
  answer 404.

**Notes.** Ogmios needs a synced cardano-node; a
[Mithril](https://docs.cardano.org/developer-resources/scalability-solutions/mithril) bootstrap shortens
the sync. A crawl of the whole mainnet history is large. Start from a recent block unless you need the
history.
