# Changelog

All notable changes to ODATANO will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [v2.1.7] - Reference scripts of stored inputs filled in chain order

### Changed

- `backfillReferenceScripts` fills stored inputs where they stand in the chain. After each batch of blocks
  it reads the stored inputs of those slots by their key. One that carries the script hash without the
  size or the type takes both from the stored output it names. Before, the inputs of every output with a
  script were read through the index on the outpoint, one table read per input, also for an output that
  lacked nothing.
- A slice fills the outputs created in it and the inputs that stand in it, so slices run in ascending
  order. The inputs of an output stored without the hash are still found through the outpoint, wherever
  they stand.
- `backfillReferenceScripts` no longer finds an input without the hash whose output has one.
  `backfillTransactions` fills such an input.
- The service handlers log a request answered below 500 through a `BackendError` (400, 404, 409, 429) at
  debug. It was an error line with a stack, next to the warning CAP writes for the same request. A 5xx and
  an unexpected error stay error lines.
- `$metadata` of the indexer service: the description of the action `backfillReferenceScripts`.

### Fixed

- `backfillMetadataPositions` on a database other than PostgreSQL and SQLite read the transactions of a
  window with a malformed range condition. It reads them with `between` now.

### Upgrade

- No schema change, no new setting. A range that `backfillReferenceScripts` of 2.1.6 finished needs no
  repeat. For the rest, run it from the first Babbage slot to the cursor, whole or in ascending slices.

## [v2.1.6] - Reference scripts of stored outputs and inputs as their own backfill

### Added

- `backfillReferenceScripts(fromSlot, toSlot)` on the indexer service (Admin): fills the reference-script
  hash, size and type of stored outputs, of every input that spends or references them and of their UTxO
  set rows, from a second chain-sync stream over the crawled range. It reads and writes no other field and
  fills empty fields only, so a repeat run writes nothing. The inputs of an output that lacks nothing are
  looked at too. Progress is in `getStatus().referenceScriptBackfill` (`scripts`, `outputs`, `inputs`,
  `ledgerUtxos`), and `cancelMaintenance` stops it.

### Changed

- Fields of an output are copied to the inputs that name it in steps: the keys of those inputs are read
  once through the index on the outpoint, then written 5,000 rows per transaction, and the output row is
  written last. Before, one statement per field covered every input of an output, which can be millions,
  inside the transaction of its batch. This holds for `backfillReferenceScripts`, `backfillTransactions`
  and `backfillOutputDatums`.
- `backfillTransactions` fills the fields of stored outputs after each batch, in transactions of their own.
  A batch whose fill `cancelMaintenance` cuts short does not move `atSlot`.
- `backfillTransactions`, `backfillOutputDatums` and `backfillReferenceScripts` do not run at the same
  time, and none of them next to `pruneInputAssetCopies` or `restoreInputAssetCopies`.
- `$metadata` of the indexer service: the action `backfillReferenceScripts`, the type
  `ReferenceScriptBackfillStatus` with the property `referenceScriptBackfill` of the status, and the value
  `referenceScriptBackfill` of `MaintenanceRun`.

### Upgrade

- No schema change, no new setting. An index crawled in part by a pre-release of 2.0 may hold outputs
  without their reference script, or with its hash alone, and inputs that copied them: run
  `backfillReferenceScripts` from the first Babbage slot to the cursor, whole or in slices. On mainnet
  that slot is 72316896.

## [v2.1.5] - Metadata of any nesting depth is read from its CBOR

### Fixed

- A metadata label nested thousands of levels deep is read from its CBOR like any other. The reader ran out
  of stack on it: the label was stored as the JSON Ogmios sends, which has no byte strings, a warning named
  it, and `backfillMetadataPayloads` counted it as `incomplete`. Preview holds labels of 16,053 nested lists.
- Two metadata payloads are compared by content at any depth, whatever the order of their keys.

### Upgrade

- No schema change, no new setting, `$metadata` unchanged. A label of that depth without byte strings is
  already stored right. One with byte strings gets them on the next `backfillMetadataPayloads` run over its
  slot.

## [v2.1.4] - Transaction backfill in batches bounded by inputs

### Changed

- `backfillTransactions` ends a batch after 5,000 inputs, also before its 200 blocks are reached. Blocks
  full of transactions with hundreds of inputs made one batch run for minutes; the status did not move
  and `cancelMaintenance` waited for its end.
- `backfillTransactions` reads the asset rows of a spent output only for a transaction with a stored input
  that lacks its outpoint or its address. It read them for every input. The stored lovelace of the inputs
  is read only where a row has no outpoint to match by.

### Upgrade

- No schema change, no new setting, `$metadata` unchanged.

## [v2.1.3] - Metadata payload repair as its own backfill

### Added

- `backfillMetadataPayloads(fromSlot, toSlot)` on the indexer service (Admin): replaces the stored payload of
  `TransactionMetadata` rows that is missing or differs from the chain, from a second chain-sync stream
  over the crawled range. It reads and writes that table only and writes only the rows that differ, so it
  is the repair for a large index crawled over Ogmios without `--include-metadata-cbor`. Progress is in
  `getStatus().metadataPayloadBackfill` (`labels`, `payloads`, `incomplete`), and `cancelMaintenance` stops
  it. A stream without any metadata CBOR ends the run as failed and names the Ogmios flag.

### Changed

- `backfillTransactions` writes a redeemer only where the stored row is missing or differs, and a witness
  datum only where it is missing. It wrote every row of the range again on each run. `redeemers` and
  `datums` of `getStatus().transactionBackfill` now count the rows written; a repeat run shows 0.
- `backfillTransactions` and `backfillMetadataPayloads` do not run at the same time.
- `$metadata` of the indexer service: the action `backfillMetadataPayloads`, the type
  `MetadataPayloadBackfillStatus` with the property `metadataPayloadBackfill` of the status, and the value
  `metadataPayloadBackfill` of `MaintenanceRun`.

### Upgrade

- No schema change. An index whose range `backfillTransactions` of 2.1.2 already covered needs no further
  run. For the rest, start Ogmios with `--include-metadata-cbor` and run `backfillMetadataPayloads` over the
  crawled range, whole or in slices.

## [v2.1.2] - A failing provider endpoint no longer stops the other reads, metadata bytes from Ogmios

### Fixed

- A crawl over Ogmios stored transaction metadata without its byte strings: a map lacked those entries, a
  list with one was missing, and a label that is a byte string had an empty payload. The crawler now reads
  each label from its CBOR, which Ogmios sends when started with `--include-metadata-cbor`. A byte string is
  stored as `0x` plus its hex, the form Koios answers with and `metadataJson` of the build actions reads.
  Without the flag the crawler stores the JSON of Ogmios as before and logs one warning.
- A provider endpoint that answered its calls with a server error stopped every read of that backend: five
  failures opened the circuit of the backend for 30 seconds, and until then reads the provider still served
  answered 503 `no backend available (koios: circuit open)`. With Koios as the only backend one address read
  was enough while `tx_info` answered 503. The circuit breaker now keeps one circuit per operation next to
  the one per backend. A failure the provider answered itself, a 5xx or a database error, counts for that
  operation only. No answer (not reachable, a timeout), a rate limit and a refused key count for the whole
  backend as before.

### Changed

- The 503 of a skipped backend names the circuit: `koios: circuit open` for the backend,
  `koios: circuit open for getTransaction` for one operation. A call that asks one backend only reads the
  same; it read `Circuit open for ogmios` before.
- A failed retry of a backend's init counts as a failure for every call that waited for it, no longer once
  for the retry.
- `backfillTransactions` replaces a stored metadata payload that is missing or differs from the chain and
  counts the rows in `getStatus().transactionBackfill.metadata`.
- `$metadata` of the indexer service: the property `metadata` of the transaction backfill status and the
  description of `backfillTransactions`.
- `docker-compose.yml` starts Ogmios with `--include-metadata-cbor`.

### Security

- `ws` 7.5.16 for the Ogmios client and 8.23.4 in the app router, the latter through an override because
  `@sap/approuter` 24.0.0 names 8.23.2 (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w,
  GHSA-25qv-j4h4-x525: a peer can exhaust memory, crash or block the process with WebSocket frames).

### Upgrade

- An instance that crawls over Ogmios starts Ogmios with `--include-metadata-cbor`, then runs
  `backfillTransactions` over the crawled range once. It repairs the stored payloads; a second run writes
  nothing. No schema change.
- A project that uses the package takes `ws` 7.5.16 into its own lockfile with `npm update ws`.

### Internal

- The audit of the development tree excepts the `ws` 8.23.3 bundled in `@sap/cds-dk` 10.2.2 until
  2027-02-28. It serves the live reload of `cds watch` and is in no tree that ships.

## [v2.1.1] - Transactions at protocol version 12, start retried until a backend answers

### Fixed

- Plutus mints and script spends were refused on a network at protocol version 12: a built transaction carried
  its redeemers as a list, the form a node no longer accepts there. Two patches, for
  `@harmoniclabs/cardano-ledger-ts` 0.6.1 and `@harmoniclabs/buildooor` 0.3.0, make a new witness set write its
  redeemers as a map and the script data hash cover it. A decoded witness set keeps the form it arrived in.
  The image and the BTP module apply the patches; a project that uses the package applies them itself, see
  Upgrade.
- Stake certificates of `BuildPlutusTransaction` (`certificatesJson`) were refused on a network at protocol
  version 12, whose ledger has no registration and no deregistration without a deposit. From protocol version
  12 the builder writes both with the deposit, which defaults to the stake deposit of the protocol parameters.
  Before protocol version 12 the certificates are built as before.
- A start at which no backend answered left the service uninitialized until a restart: every request answered
  503, and the crawler and the wallet worker never started, also after the backends were back. The start is
  now repeated in the background, 5 seconds after the first failure, then with a doubled wait up to one minute,
  without an end. Once a backend answers, crawler and wallet worker start as at a normal start. Standalone and
  plugin mode behave the same. A configuration error is not retried.
- `getStatus()` reported the cursor row of a crawler whose process had died as `running: false` next to
  `syncStatus: synced`, `syncProgress: 100.00` and `stalled: false`. Without a crawler that holds the lease,
  `syncStatus` now reads `stopped`, or `error` when the crawler halted on one, and `syncProgress` is `null`.
  A crawler that just started reported `syncing` next to `100.00`, computed from the tip of the crawler
  before it; `syncProgress` is `null` there until the crawler has read the tip, and reads at most `99.99`
  before the crawl is `synced` (near the tip the rounding showed `100.00` a few hundred blocks early).
  `stalled` is `true` whenever the crawl is not paused and stored no block for 10 minutes, with or without a
  crawler. `SyncState` shows the stored row as before.

### Added

- The package ships the folder `patches`. At its start the service builds a witness set with one redeemer and
  logs a warning when an installed library handles redeemers as a list only. The warning names the library
  and the command that applies the patches.

### Changed

- `@harmoniclabs/cardano-ledger-ts` is pinned to `0.6.1`, the version its patch is made for.
- When the protocol parameters name no protocol version, stake certificates are built with the deposit.
- `$metadata` of the transaction service: the description of `certificatesJson`.
- Without a backend that lists address transactions (Ogmios alone), an address read no longer writes an error line "indexAddressTransactions failed" per call; the line is at debug level there.
- `minimatch` 11.0.31 in the lockfile (transitive via the linter; closes a moderate advisory).
- The BTP module depends on `patch-package` and applies the patches in its `postinstall`.
- The log line of a request that arrives before the start succeeded names the cause and says whether the start
  is retried.
- A failed start closes the backend connections it opened.

### Upgrade

- A project that uses the package as a plugin adds `patch-package` to its dependencies and
  `"postinstall": "patch-package --patch-dir node_modules/@odatano/core/patches"` to its scripts. Without it,
  Plutus mints and script spends are refused from protocol version 12 on; reads and transactions without a
  Plutus script work.
- From protocol version 12 a `registerStake` certificate of a key credential needs the signature of its stake
  key. For a script credential it needs `stakingScript` or `referenceScript` and a redeemer; without them the
  build answers 400.
- A client that reads `getStatus().syncProgress` gets `null` while no crawler runs, and for the first
  seconds of a crawler that has not read the tip yet.
- A monitor of `getStatus().stalled` on an instance whose crawler was switched off by configuration sees `true`.
  `pauseCrawler` records that the crawl is meant to stand still.

### Internal

- The Koios tests (`test/integration/core.koios.test.ts`) are skipped as a whole while Koios does not serve a
  plain `tx_info` request.

## [v2.1.0] - Dijkstra era

Support for the Dijkstra era (protocol version 12). The schema gets a column and a table, both additive.

### Added

- Nested transactions: each is a row of `Transactions` with its own inputs, outputs, certificates and mint.
  `parentTxHash` names the transaction around it, `nestedTransactions` lists them. `txIndex` is the index of
  the outer transaction, and `txSeq` counts nested ones.
- `TransactionCredits`: what a transaction pays into reward accounts, with `CRAWLER_CERTIFICATES`. Koios does
  not fill it. `backfillCertificates` does.
- `plutusV4` as reference script type, `guard` as redeemer purpose.

### Changed

- `Transactions.deposit` and the mint derived for a crawl from another ODATANO balance a transaction together
  with its nested ones.
- `backfillCertificates` and `backfillTransactions` skip a block that is stored without its nested transactions.
- `docker-compose.yml` runs cardano-node 12.0.1 and an Ogmios that reads Dijkstra blocks, built from
  `docker/ogmios`. The first start on an existing `node-db` volume takes an hour or more.
- `GetBlockTransactions` answers from the database only for blocks the crawler stored, and asks the backend for
  the others. A block read on demand may lack nested transactions.

### Security

- `app/router`: `@sap/approuter` 24.0.0 with axios 1.22.0 and ws 8.23.2, without overrides. Its session cookie is
  now `__Host-JSESSIONID`, always `Secure`, and a request that did not arrive over HTTPS gets 403. Users log in
  once more after the deployment.

### Upgrade

- Dijkstra needs an Ogmios that reads the blocks of cardano-node 12. Ogmios 7.0.0 stops at them.
- An earlier version leaves nested transactions out. A database that crawled Dijkstra blocks with one is
  crawled again.
- With another ODATANO as backend, both run this version. An earlier remote leaves nested transactions out, and
  an earlier client refuses the blocks that hold some.

### Internal

- The tests on GitHub run against cardano-node 12.0.1. Four Koios tests are skipped while Koios answers a plain
  `block_info` request with a database error.
- `@sap/cds-dk` 10.2.2 brings the fixed tar and ws. The development tree has no advisory and no exception left.
- `app/wallet`: overrides for css-what, domutils, glob, minimatch, pacote and parse5 under `@ui5/cli`. The built app
  is the same. The exceptions for tar 7 stay, because pacote and cacache do not run with tar 8.

## [v2.0.1] - Node.js 26.15.1

### Security

- Docker image on `node:26.15.1-alpine`. Node.js 26.15.1 fixes CVE-2026-143945 in `JSON.parse()`: a malformed,
  deeply nested document can crash the process or run code.

### Internal

- The release workflow leaves the text of an existing GitHub release alone.
- Two more advisories of `tar` 7 in the development and build tooling get a dated exception; nothing from those
  trees ships.

## [v2.0.0] - CAP 10, chain crawler, wallet worker, agent grants

The 2.0 release. The code is that of v2.0.0-rc.66, and the schema and `$metadata` are unchanged. The
entries for v2.0.0-rc.1 to rc.66 below list every change since v1.11.0. [Upgrading to
2.0](docs/guides/UPGRADE_2.0.md) names what a 1.x deployment and its clients change.

### Changed

- The image tag `latest` carries 2.0.0. Release candidates never moved it.

### Documentation

- The version headers of the guides say v2.0.0.
- Developer Guide: what the image smoke test checks.

### Internal

- The image smoke test fails when the image holds `@sap/cds-dk`, `tar` or `better-sqlite3`. `@sap/cds-dk`
  is an optional peer of `@cap-js/postgres`, and the Dockerfile removes it before it installs the adapters.

## [v2.0.0-rc.66] - temporal tables read by index, $metadata in a test

No schema change and no change to `$metadata`. The dependency ranges of the package are unchanged.

### Fixed

- A read of a temporal entity set without a key filter read the whole table, because expired rows stay and
  no index held `validTo`. NetworkInformation, Pools, Dreps, Addresses, AddressAssets, AddressUTxOs,
  UTxOAssets, Accounts and TransactionBuilds get an index on `validTo`. It is created at start, like the
  other secondary indexes.
- The primary key of a temporal table starts with `validFrom`. A build read by its `id` (SubmitTransaction,
  GetBuildDetails, the sign service) and NetworkInformation read by `network` had no index. Both get one.

### Documentation

- Developer Guide: the indexes of the temporal entities, and the `$metadata` test.

### Internal

- `test/unit/odata-metadata.test.ts` compares the `$metadata` of all seven services with committed files.
- A unit test checks that every temporal table has an index on its business key, and one on `validTo`
  unless the read guard covers the table.

## [v2.0.0-rc.65] - current dependencies, Node 26 image

No schema change. The dependency ranges of the package are unchanged.

### Changed

- `$metadata` of the read service: `ParsedTransaction.requiredSigners` has the type
  `Collection(CardanoODataService.Blake2b224)`, was `Collection(Edm.String)`. The new type definition is
  `Edm.String` with MaxLength 56, a label and a description. `@sap/cds-compiler` 7.2 keeps the annotations
  of a type defined outside the service. The JSON answer is unchanged.
- Docker image: Node.js 26 (`node:26.14.0-alpine`, was 22). The package still runs on Node.js 22.5 or later.
- The image and the BTP module install the current releases: `@sap/cds` 10.2.2, `@cap-js/sqlite` and
  `@cap-js/postgres` 3.1.3, `@cap-js/hana` 3.2.0, `@sap/xssec` 4.16.0, axios 1.22.0,
  `@harmoniclabs/uplc` 2.0.9, `pkcs11js` 2.1.7.
- BTP module: Node.js `^22.12.0 || ^24.0.0 || ^26.0.0`. `@sap/cds` 10.2.2 needs 22.12.
- `app/router`: `@sap/approuter` 23.5.0.

### Documentation

- Developer Guide: release gate 3 audits the whole development tree.
- Production Deployment: the Node.js lines of the BTP module.

### Internal

- Tests run on Node.js 22, 24 and 26. The release workflow runs on 26.
- Release gate 3 audits the whole development tree (`scripts/audit-tree.mjs .`). The advisories of tar 7
  and ws 8.22, bundled in `@sap/cds-dk` 10.2.1, have exceptions until 2027-02-28; nothing from that tree ships.
- Development tooling: TypeScript 6 (`module` and `moduleResolution` `nodenext`), ESLint 10, vitest 5,
  nock 15, dotenv 18, `@cap-js/cds-test` 1, `@cap-js/cds-types` 0.20, `@cap-js/cds-typer` 0.41.
- `app/wallet`: `@ui5/cli` 4.1.0, one audit exception fewer.
- The integration tests read and write through the generated model types.

## [v2.0.0-rc.64] - Assets read by key, builds valid as long as their transaction

No schema change. `$metadata` changes only in the description of `TransactionBuilds.wasSubmitted`.

### Fixed

- A build was readable for `INDEX_TTL_MS` only (default one hour). A transaction built with a later
  `validityEndMs`, or on a server with a shorter `INDEX_TTL_MS`, could no longer be submitted with
  `SubmitTransaction` or signed through `CardanoSignService` once that time had passed: the build was not
  found. A build now stays readable until its transaction expires, and for at least `INDEX_TTL_MS`.
- PostgreSQL: `Assets` without a filter ran into the read timeout on a large catalogue. It lists only the
  rows valid now, and no index holds that filter.

### Changed

- `Assets` answers 400 `ODATANO_QUERY_NOT_INDEXED` without an `eq` filter on `unit`. The message points to
  the read by key, `Assets('<unit>')`, which fetches a unit that is missing or expired. A filter on
  `validFrom` alone is refused too.
- The 503 `ODATANO_QUERY_TIMEOUT` of an entity set without its own read handler names the set, as the other
  answers do: `[ODATANO_QUERY_TIMEOUT] CardanoODataService.<Set>: …`.
- `TransactionBuilds.wasSubmitted`: the description says that the submission may have failed, and that its
  status has the outcome. The value is unchanged.

### Documentation

- User Guide: how to read `Assets`, how long a build can be submitted, the set in the timeout message,
  paging a large set by a range instead of a deep `$skip`.
- Developer Guide: the expiry of a build, the read guard on temporal entity sets.

### Internal

- Read guard: a guarded temporal entity set needs an `eq` filter on a field other than `validFrom`. The
  refusal names no `validFrom` among the indexed fields.
- The build result carries `ttlSlot`, the expiry of its transaction.

## [v2.0.0-rc.63] - first page without a filter served by the index

No schema change and no change to `$metadata`.

### Fixed

- PostgreSQL: a read without `$filter` and `$orderby`, such as `LedgerUTxOs?$top=1`, sorted the whole
  table and ran into the read timeout on the entity sets that CAP reads itself, among them
  `LedgerUTxOs`, `LedgerUTxOAssets`, `LedgerAddressAssets`, `TransactionRedeemers`, `TransactionDatums`,
  `TransactionCertificates` and `TransactionWithdrawals`. CAP sorted their key in the collation of the
  request's language, and no index holds that order. Hashes, addresses, asset units, labels and codes now
  carry `@cds.collate: false`, so the primary key serves the order.

### Changed

- `TransactionInputAssets` answers 400 `ODATANO_QUERY_NOT_INDEXED` without an `eq` filter on `input_txSeq`.
  It is a view over two tables, and PostgreSQL sorted all its rows even for its key order; the read ran
  into the read timeout. The assets of one input stay at `TransactionInputs(txSeq=…,inputIndex=…)/assets`.
- Hashes, addresses, asset units, labels and codes sort in the collation of their database column instead
  of the request's language. The order can differ for values with upper and lower case, such as Byron
  addresses. On SQLite they no longer sort case-insensitively.

### Documentation

- Developer Guide: key and index columns sort without the request's language; a new service
  implementation starts with `answerNumbersAsText(srv)` and `answerServerErrors(srv)`.
- User Guide: the order of hashes, addresses and codes; the filter `TransactionInputAssets` needs.

### Internal

- Read guard: a view needs an `eq` filter, as no index of its own delivers an order.
- A test renders the order of every key and index column and the key order of every entity set as CAP
  writes it for a read it serves itself, and fails on a collation.

## [v2.0.0-rc.62] - error codes on 5xx, UTxO set vacuum, order on nullable fields

No schema change. On PostgreSQL the first start builds three indexes anew and sets vacuum options on
the UTxO set tables; see "Schema changes at start" in the Docker Deployment guide.

### Changed

- Read guard: `$orderby` without an `eq` filter passes only when an index delivers that order as
  PostgreSQL sorts it. That holds in both directions for key fields, for `height`, `slot` and `time` on
  `Blocks` and for `blockHeight` and `txSeq` on `Transactions`. An order on another field that can be
  empty, such as `epochNumber` on `Blocks` or `address` on `LedgerUTxOs`, is refused with 400
  `ODATANO_QUERY_NOT_INDEXED`. PostgreSQL sorted the whole table for it.
- A 503 made from a provider's failure names the backend and the kind of failure in its message, for
  example `koios: HTTP 502` or `ogmios: not reachable (ECONNREFUSED)`. The provider's own text, which can
  name a host or a URL, is in the server log only. The same holds for an HSM failure.
  `ODATANO_SUBMIT_OUTCOME_UNKNOWN` keeps the transaction hash and the advice and names its cause the same
  way: `got no verdict (All backends failed: koios: HTTP 503)`.
- A stored error text is the text of the answer: `errorMessage` of `TransactionSubmissions`,
  `SigningRequests` and `WalletJobs` and of the events `jobFailed` and `jobUnresolved`, `lastError` and
  `utxoSet.error` of the crawler status, and `error` of a maintenance run. They held the provider's own
  text. Rows written before keep theirs.
- PostgreSQL: the start sets `autovacuum_vacuum_scale_factor = 0`, `autovacuum_vacuum_threshold = 50000`
  and `vacuum_index_cleanup = on` on `LedgerUTxOs`, `LedgerUTxOAssets`, `LedgerAddresses`,
  `LedgerAddressAssets` and `LedgerAccounts`. A table with a vacuum option of its own keeps it.
- PostgreSQL: the indexes on `Transactions.blockHeight`, `Transactions.txSeq` and
  `TransactionMetadata (id, txSeq)` are built `NULLS FIRST` under new names. The earlier index is dropped
  once its successor exists.

### Fixed

- A 500 or 503 keeps its `ODATANO_*` code and its message in production. CAP replaced the body by
  `{"code": "503", "message": "Service Unavailable"}`, so a client could not tell a read timeout from a
  failed provider or a submit without a verdict.
- UTxO set on PostgreSQL: reads of an address with many spent outputs slowed down until they ran into the
  read timeout, because the default autovacuum removed the dead index entries too rarely. With the vacuum
  options above they are removed after 50,000 updated rows. On a set that is already in use run
  `VACUUM (PARALLEL 0) odatano_cardano_ledgerutxos` once.
- `$orderby=blockHeight desc` and `$orderby=txSeq desc` on `Transactions` are served by an index on
  PostgreSQL. The plain index could not deliver the order CAP writes for a field that can be empty.
- `GetMetadataByLabel` sorts as its index is built.

### Documentation

- Crawler Guide: `confirmationDepth` also decides when a crawl counts as `synced`; vacuum of the UTxO set.
- Error Handling: answers with status 500 and above.

### Internal

- Image smoke check: a 503 answers with its code and message.
- The read guard's order rule is compared with the `ORDER BY` `@cap-js/postgres` writes, for every indexed
  column of every guarded entity.

## [v2.0.0-rc.61] - crawler start

No schema change.

### Changed

- Chain-sync: a crawler whose cursor is at the tip turns `synced` when the stream opens. It waited for
  the next block.
- UTxO set total (`SyncState.utxoSetLovelace`): a crawler start compares it with the address sums while
  the crawl runs and adds the difference. It was recomputed before the first block, one scan of
  `LedgerAddresses` on every start. The log says `UTxO set total verified in N ms` or `UTxO set total
  corrected by D lovelace`. A missing total is still computed before the first block.
- `GetHsmStatus` refuses agent tokens, like the HSM signing actions.
- An unexpected error answers 500 with the code `ODATANO_INTERNAL_ERROR`, and its message starts with
  `[ODATANO_INTERNAL_ERROR]`. The answer carried no code and the tag `[INTERNAL_ERROR]`.
- Epoch snapshots read from another ODATANO carry `source: odatano`, also in
  `getStatus().epochSnapshots`. They were stored as `koios`.
- Image: a build without `VERSION` is labelled `dev`, and the compose file tags it `odatano:dev`. The
  unused `APP_VERSION` variable is gone.
- `Dreps.lastActiveEpoch` is empty where the backend reports no last activity, and `Accounts.activeEpoch`
  is empty from Koios. Both were `0`.
- Wallet worker: a job keeps the hash of the bytes it signed. It stored the hash the backend answered at
  the submit; an answer that differs is now logged as a warning.

### Fixed

- A crawler that starts sets `syncStatus` to `syncing` in the transaction that takes its lease. Until its
  first stored block the cursor showed the status of the crawler before it: `stopped` after a shutdown,
  `synced` after a process that died. With `synced` and the new lease the crawled data answered as the
  chain tip, although the crawl had not caught up. A status of `error` stays until a block is stored.
- `hsm.enabled: false` in the plugin configuration switches the HSM off also with `HSM_ENABLED=true`.
- Agent grants: a request that the model validation refuses while its budget unit is being charged gets
  the unit and the usage count back. The refund was registered after the charge and missed that refusal.

### Documentation

- Guides corrected: service and entity counts, status values, settings with their environment
  variables, error codes, roles, and query examples that the read guard refuses.
- Crawler Guide: the settings table with every `CRAWLER_*` variable, and the fields of `getStatus()`.
- User Guide: the actions of `CardanoBackendService`, the `Resolve*` actions and the two probes.
- `.env.example` lists every variable with its default.

### Internal

- `publish-guard.mjs` and the release workflow match a run to the commit themselves. GitHub's filter by
  commit can answer an empty list for a commit whose runs exist.
- Release check: with a final version a doc header that still carries `-rc` fails. The release workflow
  runs the version gates on the tag (`release-check.mjs --versions`: versions, tag, CHANGELOG heading,
  doc headers).
- `package.json`: the `sapux` entry and the `watch-odatano` script named a folder that does not exist.
  Both are gone.
- `TX_BUILDERS` is gone from the performance scripts. The two preview scripts for a parameterized Plutus
  mint and spend are named `plutus-param-mint-preview.ts` and `plutus-param-spend-preview.ts`.

## [v2.0.0-rc.60] - proposal deposits in the stake distribution

No schema change.

### Fixed

- Stake distribution of the crawler epoch snapshot: the open governance proposals are read at the
  snapshot block, not at the last block of the epoch before. The ledger refunds a proposal that ends at
  the boundary before it takes the snapshot, so its deposit is already account balance there and was
  taken off its pool a second time. The pool of each return account is still read at the last block of
  the epoch before. New rows carry `proposalsReadAt: snapshot`.
- `GetLatestTransactionsByAddress` with `waitMs`: the read after the final wait is the last one. A timer
  that fired a millisecond early started another backend read.

## [v2.0.0-rc.59] - open-job limits for the wallet worker

No schema change.

### Added

- `SubmitWalletJob` accepts at most `WALLET_WORKER_MAX_OPEN_JOBS_PER_WALLET` unfinished jobs per wallet
  (default 1000) and `WALLET_WORKER_MAX_OPEN_JOBS_PER_USER` per user on that wallet (default 100). Above a
  limit it answers 429 `ODATANO_JOB_QUEUE_FULL`. Unfinished means every status except `confirmed`,
  `failed` and `cancelled`. The check runs under a lock on the wallet row, so the limits hold across
  instances. A retry with the `idempotencyKey` of an existing job still gets that job.

### Documentation

- Security Guide: what ODATANO limits itself, and that a request rate per client belongs at the AppRouter,
  the reverse proxy or the API gateway.
- Upgrade Guide: the `blockfrost` backend is gone. Crawler Guide: run the crawler on PostgreSQL.

## [v2.0.0-rc.58] - Blockfrost backend removed

No schema change.

### Removed

- The `blockfrost` backend and the `@blockfrost/blockfrost-js` dependency. `BACKENDS` with `blockfrost`
  is refused at start; use `ogmios,koios` with your own node, `koios`, or `odatano`. Every operation is
  served without it.
- `BLOCKFROST_API_KEY`, `BLOCKFROST_CUSTOM_BACKEND` and the `blockfrostApiKey` / `blockfrostCustomBackend`
  settings are no longer read.

### Fixed

- `cross-spawn` 7.1.2 in the lockfiles of the package and the wallet app (GHSA-ghv9-86vm-4v8m).
- `ws` 7.5.14 for the Ogmios client and 8.23.1 in the app router (GHSA-37g9-w4hg-h9qr).

## [v2.0.0-rc.57] - epoch data and first activity

Additive schema change: the tables `EpochParameters`, `EpochStakeDistributions` and `EpochPoolStakes`.

### Added

- With Ogmios, the epoch snapshot stores the epoch nonce and the maximum transaction size
  (`EpochParameters`). It also stores the stake per pool that the next epoch uses
  (`EpochStakeDistributions`, `EpochPoolStakes`). That stake leaves pools without stake out, and it
  takes the deposit of an open governance proposal off the pool its return account delegates to. All
  are read from the same ledger state as the pool snapshot.
- `importEpochData(path)` (indexer service, Admin) loads both for older epochs from a JSON lines file, for
  example a cardano-db-sync export. Epochs the crawler stored keep its rows. Progress is in
  `getStatus().epochDataImport`.
- `GetEpochDataGaps(fromEpoch, toEpoch)` (read service) lists the epochs without parameters or without a
  stake distribution. Parameters count as missing only for epochs that have started.
- A pool snapshot stored without these rows gets them at the next crawler start, while its block is
  still inside the node's window.
- `GetFirstActivity(addresses, policies)` (read service) returns, per address, the first transaction with
  an output at it and, per policy, the first transaction that minted a unit of it. Each answer carries its
  block and the block before, a point to start a chain sync from. It reads the crawled chain only;
  `complete` tells whether the crawl reaches back to Shelley.

## [v2.0.0-rc.56] - registry fields on crawled assets

No schema change.

### Fixed

- `Assets` answered from the crawled chain keep the CIP-26 registry fields (name, ticker, decimals,
  description, URL, logo) of the newest stored slice that has them. Before, such a read wrote a slice
  without them, so a refresh lost what the lazy path or `backfillAssetRegistry` had stored.

## [v2.0.0-rc.55] - stored sums without blocking the start

No schema change.

### Fixed

- The crawler computes missing stored sums in the background before its first block. The server no
  longer waits for them at start, so the API answers during the computation.
- `CardanoSyncState.utxoSetLovelace` is summed in SQL. A sum read back through JavaScript lost
  precision above 2^53 lovelace. The total is now recomputed at every crawler start, which also corrects
  a drifted value.

## [v2.0.0-rc.54] - stored supply sums and a stricter read guard

Additive schema change: new columns and the `AssetSupply` table.

### Changed

- `Assets` from the crawled chain read supply and mint count from `AssetSupply`, one row per unit, instead of
  every `AssetHistory` row of the unit. The crawler keeps it per block up to
  `CardanoSyncState.assetSupplyHeight`; a reorg takes the rolled-back rows off. Computed once at the next
  crawler start; until then the backend answers. First and latest mint are read through the
  `(unit, blockHeight)` index.
- Read guard: `$count` needs an `eq` filter on an indexed field (`Blocks` also counts a range), and
  `$apply` with `aggregate` alone is refused. `LedgerAccounts`, `AccountEpochSnapshots`,
  `PoolEpochSnapshots` and `DrepEpochSnapshots` are guarded.
- `NetworkInformation.circulatingSupply` from the crawled UTxO set reads one stored total,
  `CardanoSyncState.utxoSetLovelace`, instead of summing `LedgerAddresses` on every refresh. The import
  sets it, every applied or rolled-back block moves it. A set imported earlier gets it once at the next
  crawler start; until then the backend's figure stays.

## [v2.0.0-rc.53] - read timeout and read guard for API reads

Additive schema change: new indexes only, built at start.

### Added

- Read timeout: on PostgreSQL every statement of an HTTP request to `CardanoODataService` or
  `CardanoBackendService` runs with `statement_timeout`, default 15000 ms (`readTimeoutMs` /
  `READ_TIMEOUT_MS`, 0 = off). A cancelled read answers 503 `ODATANO_QUERY_TIMEOUT`. Crawler, backfills
  and worker run without it.
- Read guard on the large entity sets (Blocks, Transactions and their inputs, outputs, assets, metadata,
  certificates, withdrawals, redeemers and datums, AssetHistory, Assets, Ledger UTxO and address sets):
  `$filter` only on fields that start an index or continue one after fields the filter fixes with `eq`,
  `$orderby` after an `eq` filter or in index order, `$count` only with a `$filter`; no `$search`,
  `$apply` or filter functions. Keyed reads, navigations and expands are not checked. A refused read
  answers 400 `ODATANO_QUERY_NOT_INDEXED` and names the indexed fields. `TransactionMetadata` filters by
  `id`, not `label`; `TransactionOutputAssets` by `output_txSeq`.
- Indexes on `PoolEpochSnapshots.epoch` and `DrepEpochSnapshots.epoch` for the snapshot of one epoch.

### Changed

- The slot index on `Blocks` is built `NULLS FIRST` on PostgreSQL (`odatano_cardano_blocks_slot_nf`,
  replaces `odatano_cardano_blocks_slot`). It serves `$orderby=slot` in both directions as CAP renders it.
- CI: the release workflow reuses the green Tests run of the tagged commit on `main` instead of running the
  suite a second time. It runs the suite only when that run is missing, cancelled or skipped.

## [v2.0.0-rc.52] - validity descriptions of the build actions

No schema change.

### Fixed

- The `validityStartMs` and `validityEndMs` descriptions of `BuildSimpleAdaTransaction` and
  `BuildMultiAssetTransaction` state the expiry: one hour ahead by default, at most 24 hours ahead.
  They no longer say the bounds stay unset.
- `validityEndMs` on `BuildMintTransaction`, `BuildPlutusSpendTransaction` and `BuildPlutusTransaction`
  names the 24-hour maximum and the later default when `validityStartMs` lies in the future.
- `BuildTransactionWithMetadata` states that the transaction expires one hour after the build.

## [v2.0.0-rc.51] - hardening: submit outcomes with proof, safe rollbacks, upgrade path, shipped artifacts

Schema: additive columns `Blocks.previousHash`, `Blocks.withdrawalsReported`, `Epochs.final`,
`Accounts.addressCount`, `Accounts.addressList`, `Assets.firstSeenSlot` and `CardanoSyncState.nodeBehindSince`
(`withdrawalsReported`, `addressList` and `firstSeenSlot` are not in the read projections), `resolution` on
`TransactionSubmissions`, `SigningRequests` and `CardanoWalletJobs`, and `invalidationTxHash`,
`invalidationTxCbor`, `invalidationSentAt` and `spendsNoWalletUtxo` on `CardanoWalletJobs`. The status enums of those three tables
gain `unresolved`. Two new migration steps: the unique constraint of `CardanoWalletJobs` moves from
`(walletId, kind, dedupKey)` to `(dedupKey)`, where a job still in flight keeps a shared key and else the
newest, and stored grant allow lists are rewritten to `Service.operation`. Five indexes are created at start:
`AddressUTxOs(hash)`, `UTxOAssets(utxo_hash)` and `snapshotSlot` on the three epoch snapshot tables. Needs
`@odatano/cap-auth` 0.2.0.

### Security

- The Docker image sets `NODE_ENV=production` and contains neither `.cdsrc.json` nor `app/`. The image of
  2.0.0-rc.50 accepted the users `admin`, `alice`, `bob` and `carol` with any password unless it was started
  with `NODE_ENV=production`, and served `app/` without a login. Replace an rc.50 image with this version; the
  npm package was not affected.
- The image keeps SQLite on one connection. With `NODE_ENV=production` the rc.50 image opened ten, and
  concurrent writes failed with "database is locked".
- `ODATANO_AUTH=dummy` starts only with `ODATANO_ALLOW_UNAUTHENTICATED=yes-anyone-who-reaches-the-port-is-admin`
  and logs an error on every start.
- `ODATANO_TRUST_PROXY` (0 to 10): the login throttle and the agent-token throttle key on the client before that
  many reverse proxies. The image refuses the variable when its `@odatano/cap-auth` cannot read it.
- A valid agent token is admitted while other clients from its address are locked out; only unknown tokens count.
- The start log names a PostgreSQL database as user, host, port and database. A password containing `@` no
  longer appears in part, and the `migrate` mode no longer puts the URL on the command line.
- The HSM actions sign only a build whose change goes back to the HSM address (build row, stored change
  outputs, unsigned body), and verify the signature against the build's required signers.
- A wallet job always sends its change to the worker wallet; a `changeAddress` in `requestJson` is replaced.

### Breaking

- The npm package's `cds` section holds only `log.mask_headers`. It no longer brings a database, the
  `[production]` profile (HANA, XSUAA, a pool of ten), build tasks or cds-typer settings into the host
  project. `@cap-js/hana` and `@sap/xssec` are no longer runtime dependencies.
- Every transaction ODATANO sends needs an expiry at most 24 hours ahead. A build without `validityEndMs`
  expires one hour ahead; a later `validityEndMs` is a 400. `SubmitSignedTransaction` and `submitSigned`
  worker jobs refuse a transaction without an expiry or with a later one.
- `idempotencyKey` names one job per user across all wallets and kinds. The same key on another wallet or kind
  is 409 `ODATANO_IDEMPOTENCY_KEY_CONFLICT`.
- Grant allow lists name `Service.operation`. A name without a service means the transaction or sign service.
  `allowedActions` and `GetGrantStatus()` answer qualified names. Grants stored before keep their meaning: a
  stored `SubmitTransaction` becomes the transaction and the backend service.
- `CardanoAgentService` answers 400 while `AGENT_GRANTS_ENABLED` is off.
- `Accounts` rows hold no addresses; read them through `Accounts('…')/Address`. On an account with more than 10
  addresses a page takes `$top` of at most 10, ordered by `address`, without `$filter`.
- `ExtractPaymentKeyHash` refuses an address with a script payment credential.
- A mint quantity of 0 and a mint `redeemer` that is not an integer are 400.
- `ParseTransactionCbor` and `DecodePlutusData` take at most 65536 hex characters.
- SignWithHsm and SignAndSubmitWithHsm without a connected HSM answer 503 `ODATANO_HSM_NOT_CONFIGURED`. The
  HSM and worker role refusals are 403 `ODATANO_FORBIDDEN` with the `[CODE] Action:` prefix.
- `scripts/deploy-schema.mjs` refuses unknown arguments.
- `SubmitTransaction`, `SubmitSignedTransaction`, `SubmitVerifiedTransaction` and `SignAndSubmitWithHsm`
  refuse with a 400 bytes marked `isValid` false, bytes without an expiry or with one more than 24 hours
  ahead, and bytes whose expiry has passed. A transaction is valid only while the slot is below its TTL.
- New status `unresolved` for wallet jobs, submissions and signing requests: the transaction can no longer
  land and nothing shows whether it did. The server stops reading and sending it; an Admin decides it.

### Fixed

- A transaction that landed with failing scripts ends as failed: worker job `SCRIPT_FAILED`, signing request and
  submission `failed`, with a submission record for the spent collateral.
- `failed` needs the expiry passed by the rollback horizon (3k/f slots) with an input still unspent; an indexer
  read adds 3600 slots. A refusal by Ogmios counts as final only by its JSON-RPC code, and 3116 no longer does.
  An Ogmios submit error without a node verdict answers 503. The `odatano` backend keeps the remote node's
  refusal code. Blockfrost reports a collateral output as not unspent.
- A stored transaction row counts as on chain only inside the crawled chain with its block stored.
- A transaction without an expiry, stored by an earlier version, is never ended by time: while every input is
  unspent it can still land. The worker ends such a job by sending a self-transfer, with an expiry, that spends
  one of those inputs the wallet holds, alone where it pays for itself; the stored self-transfer is sent again
  with a growing wait until it lands, and once it is k blocks deep the job fails as `INVALIDATED`. A job whose
  transaction spends no UTxO of the wallet stays open but no longer holds the wallet queue. When some inputs
  are spent and others not, past the rollback horizon, the transaction never lands. Other records of that kind
  are read once an hour and logged with their unspent inputs.
- Expired bytes are never sent again, by the reconciler, the worker or the tracker.
- With Ogmios alone, an inclusion holds only while an own output is unspent; a rollback with a conflicting spend
  no longer keeps it.
- The worker reconcile path emits `jobFailed` and `jobUnresolved`, and a job's submission record follows its
  outcome.
- Two instances settling one submission no longer overwrite each other: every write changes a row still pending.
- Landing evidence also reads a transaction's last output, where the builder puts the change.
- Submissions, signing requests and wallet jobs (`TX_DROPPED`, `SUBMIT_REJECTED`) that an earlier version
  marked failed although they landed: run `recheckFailedSubmits` once.
- Upgrading a PostgreSQL database from 1.x failed at the schema deploy (`prepared statement … already exists`),
  and every later start failed the same way.
- The 2.0 upgrade on a kept SQLite database: `scripts/deploy-schema.mjs` migrates and deploys with schema
  evolution. The rc.50 notes named a plain `cds deploy`, which drops and recreates every SQLite table.
- Two instances starting on one PostgreSQL database deploy the schema one after the other.
- A chain-sync rollback that is deeper than k blocks, goes to genesis, goes to a block that is not stored, or
  comes from a node whose tip is behind the cursor deletes nothing. A node behind the cursor is waited for
  (`nodeBehindSince`, `syncStatus` `syncing`); the other cases set `syncStatus` `error` and halt the crawler
  after five repeats.
- With `source: auto`, a chain-sync stream that cannot be reopened falls back to pagination.
- A rollback with more than 500 transactions took the UTxO-set sums back wrongly. The undo now subtracts what
  the rolled-back blocks added, in one consistent pass.
- A rollback no longer reads the whole `TransactionOutputAssets` table, and its deletes on `AddressUTxOs`,
  `UTxOAssets` and the snapshot tables use indexes.
- A transaction stored again at another chain position is removed at the old one.
- Epoch rows turn final once the epoch has ended and no rollback can reach it; a crawled epoch once the crawl
  has passed it. A row that is not final is read again.
- `creditedAmount` is null for an interval that holds a block stored without its withdrawals.
- A snapshot that times out closes its Ogmios ledger connection and writes no marker.
- Pagination checks each block's parent hash, and blocks keep the parent hash their source reports.
  `GetNextBlocks` serves the stored one.
- A crawler lease is taken over only when it has expired at the moment of the update.
- No backend call runs inside the block transaction.
- `failed`, `SUBMIT_REJECTED` and `TX_DROPPED` are written only with proof that a transaction can never land: a
  refusal that holds for its bytes in any ledger state, or an expiry passed with an input still unspent. Spent
  inputs, a lagging index, fee, validity-interval and value refusals no longer fail a record. Ogmios refusals are
  judged by their JSON-RPC code.
- A proven never-lands outcome answers 400 with the reason, not 500.
- With Ogmios alone, a worker job confirms only after one of its own outputs was seen unspent.
- Every worker instance follows the submitted jobs of the wallets it signs for. An overdue job is sent again with
  the same bytes after growing waits, and its chain read runs at most once a minute.
- A wallet job is checked like the matching `Build*` action; a `requestJson` that is not a JSON object is a 400.
  The worker verifies its own signature before it sends.
- `CreateSigningRequest` never returns an expired request. A malformed witness fails verification.
- A half-open circuit closes again when its probes answer with a verdict, and a verdict no longer resets the
  failure count of a backend that also fails.
- Blockfrost errors keep their HTTP status: a refused submit is a 400 with the node's reason, a 429 a rate
  limit. A refused provider key (401, 402, 403) is a 503 and fails over.
- `AllBackendsFailedError` is a 404 only when every backend answered 404.
- `AddressTransactions` net amounts no longer count reference inputs, or the collateral of a valid transaction,
  as spent.
- Koios lists are paged past 1000 rows with a stable order: UTxOs of an address or a credential, pools,
  DReps, registry entries. Koios address transactions are ordered by Koios.
- Koios DRep `deregistered` means retired; deposit, expiry epoch and delegator count are mapped.
- Blockfrost pool pledge is the certificate pledge.
- Koios UTxOs carry the reference-script hash in `scriptRef` and the bytes in `scriptRefCbor`.
- A block whose transaction list comes back shorter than its `txCount` is refused, and the crawler reads it
  again.
- A timed-out backend call stops its requests. The Blockfrost timeout applies, without SDK retries. Koios SQL
  errors are retried in one layer.
- `isRewardAccountRegistered` treats "cannot tell" from another ODATANO as an answer, not as a failure.
- `GetNextBlocks` answers 503 for a cursor outside the stored range.
- `getCredentialUtxos`, `getAssetHistory` and output lookups fail over and have a timeout.
- `GET /odata/v4/cardano/NetworkInformation` and `LedgerProtocolParameters` apply `$select`, `$filter` and
  `$count`. `LedgerProtocolParameters` refreshes by the same rule as `GetLedgerProtocolParameters` and returns
  the stored rows while the backend is down.
- Navigation reads and `$expand` index their parent first, also from an input or output to its address. With
  Ogmios alone `Addresses('…')/utxos` answers. All backend reads run before the first write.
- `Blocks('…')/epoch` answered 500.
- A valid address is no longer a 400 before the app context exists. A metadata label above 2^64−1 is a 400.
- `waitMs` below 5000 on `GetLatestTransactionsByAddress` waits as long as it says.
- The first `Get…` call answers the stored row.
- `GetMetadataByLabel` and the newest UTxO-set reads use their indexes on PostgreSQL.
- `backfillMetadataPositions()`, `pruneInputAssetCopies()`, `restoreInputAssetCopies()` and
  `backfillAssetSlices()` keep each window on index paths on a large PostgreSQL database.
- The maintenance walks let other requests through between their steps on SQLite; `cancelMaintenance` is served
  while they run.
- `backfillOutputDatums` and `backfillAssetDecimals` skipped the rest of a key that filled a whole page.
- Two starts of `backfillAssetRegistry` or `importUtxoSet` at the same moment could both run. A run that fails
  at its start no longer stays `running`.
- The BTP module shipped no JavaScript and could not start. It now runs the compiled service on CAP 10 with the
  locked HANA adapter, the root `overrides` and `pkcs11js`, installed with `npm ci` from its own lockfile.
- `docker-compose.yml` keeps the SQLite file in the volume `odatano-data`.
- `deploy-schema --dry-run` in the image is a dry run, creates no SQLite file, and reports a failed connect as an
  error.

### Changed

- Figures a backend does not report are null, not 0 (Ogmios account totals, lifetime rewards, saturation, active
  stake, blocks minted, epoch block statistics; Koios testnet supply).
- Every asset row carries policy id, hex name, decoded name and CIP-14 fingerprint in one form, and null for an
  asset without a name.
- A provider account read lists the account's addresses without their UTxOs. `GetAccount` answers them as
  `{ address }` objects, the form earlier versions read.
- On PostgreSQL the start builds missing indexes `CONCURRENTLY` in the background, on one instance at a time per
  schema, and rebuilds an index an interrupted build left invalid.
- The migration drops only the views of the CDS model, without CASCADE, and on SAP HANA refuses with the
  steps for a new HDI container.
- Prune and restore of input asset copies and `backfillTransactions` refuse to start while the other runs.
- `backfillCertificates` marks the blocks whose withdrawals are complete, and removes the rows of transactions
  whose script phase failed.
- `release:check` also checks the CHANGELOG heading and an existing tag, the `@odatano/cap-auth` range, the BTP
  module and, where docker runs, the image. `release.yml` pushes the image it tested and refuses a malformed tag.
  `npm publish` requires a green Release run for the tagged commit.
- The image no longer contains better-sqlite3.
- README reduced to the quick start, the service table and the guide index. New
  `docs/guides/CRAWLER_GUIDE.md`. All guides revised against the code.
- `.env.example` leaves `INDEX_TTL_MS` at its default of one hour.

### Added

- `scripts/deploy-schema.mjs` (shipped): migration, then deploy with schema evolution, with `--dry-run`.
- `cancelMaintenance(run)` on `CardanoIndexerService`, and the status value `cancelled`.
- `backfillAssetSlices()` with `getStatus().sliceBackfill`.
- `fromSlot` and `toSlot` on `backfillMetadataPositions`; `getStatus().nodeBehindSince`; `transactions` and
  `removed` in the certificate backfill status.
- `IsRewardAccountRegistered(stakeAddress)` and an optional `txCount` on `GetBlockTransactions` in
  `CardanoBackendService`.
- `BuildPlutusTransaction` returns `redeemers` (`tag`, `redeemerIndex`, `mem`, `steps`).
- `ResolveJob`, `ResolveSigningRequest` and `ResolveSubmission` (Admin): settle an unresolved record as
  `confirmed` or `failed`, with an optional `txHash` check and a note kept in `resolution`. `failed` is refused
  with 409 `ODATANO_OUTCOME_STILL_OPEN` while the bytes have not expired and every input of them is unspent; a
  second resolve is 409 `ODATANO_RESOLVED_CONCURRENTLY`. `ResolveJob` also sets the job's submission record.
- Event `jobUnresolved` on `CardanoWorkerService`; `GetWorkerStatus().unresolvedJobs`; `invalidationTxHash` in
  `GetJobStatus`. Job error codes
  `SCRIPT_FAILED`, `OUTCOME_UNRESOLVED`, `RESOLVED_FAILED` and `INVALIDATED`.
- `recheckFailedSubmits()` on `CardanoIndexerService` (Admin): reads every failed submission, signing request
  and wallet job failed as `TX_DROPPED` or `SUBMIT_REJECTED` against the chain, and moves one on chain with
  passing scripts back to `submitted`, with a `resolution` note; a job then confirms by depth. A transaction
  whose script validity no source reports stays failed. Status in `getStatus().failedRecheck` (with `jobs`);
  `cancelMaintenance` stops it.
- The wallet app shows `submitting` and `unresolved` signing requests.

## [v2.0.0-rc.50] - enforced roles, schema migration at start, input assets by reference, account snapshots

Schema: `CardanoAgentGrants` no longer has the columns `walletId` and `allowedJobKinds`;
`CardanoWorkerWallets` has the new column `requiresRole`, `TransactionMetadata` the new column `txSeq` with
an index on `(id, txSeq)`, `Pools` the new columns `metadataUrl`, `metadataHash`, `name`, `ticker`, `homepage` and
`description`, `TransactionInputs` the new column `spentTxSeq`, `EpochLedgerSnapshots` the new columns
`accountCount` and `accountSnapshotSlot`. New table `AccountEpochSnapshots`. Not additive: `Blocks.time` is a timestamp column,
`CardanoAgentGrants` loses `walletId` and `allowedJobKinds`, the table `TransactionInputAssets` is renamed to
`TransactionInputAssetCopies` and its old name is a view. `scripts/migrate-schema.mjs` applies these to an existing
PostgreSQL or SQLite database before the schema deploy; the Docker image runs it on every start.

### Added

- Input assets by reference. `TransactionInputAssets` keeps its name, keys and rows and is a view: an input reads
  its assets from a stored copy (`TransactionInputAssetCopies`) or from the output it spent
  (`TransactionInputs.spentTxSeq`), never from both. A crawled input whose spent output is stored gets the
  reference and no copy; `inputAssetCopies` (`CRAWLER_INPUT_ASSET_COPIES`, off) keeps a copy for every input.
  Rows stored earlier keep their copies.
- `pruneInputAssetCopies(fromSlot, toSlot, slotWindow)` and `restoreInputAssetCopies(fromSlot, toSlot,
  slotWindow)` on `CardanoIndexerService` (actions, Admin, both slots required, slot of the spending
  transaction): move the inputs of a slot range from copies to their output and back. The prune moves an input
  only when its output is stored and holds exactly the assets of the copy. One transaction per `slotWindow`
  slots (default 20000, at most 1000000); a window that would leave an input with copies and a reference is
  rolled back and ends the walk. PostgreSQL and SQLite. Progress in `getStatus().copyPrune` and
  `getStatus().copyRestore`.
- Account snapshots. `accountSnapshots` (`CRAWLER_ACCOUNT_SNAPSHOTS`, off, needs `epochSnapshots` and Ogmios)
  writes one `AccountEpochSnapshots` row per epoch for every reward account the node reports at the snapshot
  block: `withdrawableAmount`, `creditedAmount`, `deposit`, `poolId`, `drepId`. The accounts asked are the
  stake keys of the UTxO set and the stake addresses of crawled certificates. `creditedAmount` is the balance
  difference to the epoch before plus the withdrawals in between, and needs `certificates`.
  `getStatus().epochSnapshots` carries `accounts`, `lastAccountEpoch` and `lastAccountCount`.
- `backfillAssetRegistry(source, path)`: with `source: "file"` the CIP-26 registry fields come from the entry
  files of a checkout of the registry repository (`mappings` of `cardano-token-registry`, `registry` of
  `metadata-registry-testnet`), read from the folder `path` on the server. No backend. Units without an
  `Assets` row are counted (`registryBackfill.absent`), entries that describe a script are skipped
  (`registryBackfill.skipped`). Without parameters the action reads from Koios as before.
- `backfillEpochs()` on `CardanoIndexerService` (action, Admin): writes block count, transaction count, fees
  and the first and last block time of every epoch the crawl covers in full, from the stored blocks. An epoch
  without a row gets one; `output` and `activeStake` of an existing row stay. No backend. Progress in
  `getStatus().epochBackfill`.
- Index on `Blocks.time`.
- Docker image: an existing SQLite volume gets the schema of the new image at start, like PostgreSQL. A file
  created by an earlier image is given a record of its schema on the first start.
- `GetMetadataByLabel(label, fromSlot, limit, skip)` on `CardanoODataService`: the stored metadata of one
  label in chain order, oldest first, from the database only. Rows carry `txSeq`. Default limit 100, at most
  1000. Agent tokens may call it.
- `backfillMetadataPositions()` on `CardanoIndexerService` (action, Admin): writes `txSeq` to the
  `TransactionMetadata` rows stored before the column existed. No backend. Progress in
  `getStatus().metadataBackfill`.
- `GetLatestTransactionsByAddress` takes `sinceTime` (unix seconds, only transactions with a later block
  time) and `waitMs` (at most 30000, needs `sinceTime`): the call reads again every 5 seconds until a newer
  transaction appears or the time is up.
- `GetJobStatus(jobId, waitMs)`: with `waitMs` (at most 30000) the call answers as soon as the job is
  confirmed, failed or cancelled, or after that time with the state it has then. A waiting request holds no
  database connection. Without `waitMs` the call answers at once, as before.
- `backfillOutputDatums()` on `CardanoIndexerService` (action, Admin): reads the transactions again whose
  stored outputs hold a datum hash and no inline datum, and writes the inline datum and the reference-script
  fields to the output, to the inputs that spent it and to its `LedgerUTxOs` row. Only empty fields change.
  Needs a backend that serves transactions (Koios, Blockfrost, remote ODATANO). Progress in
  `getStatus().datumBackfill`.
- `backfillTransactions` fills the same output fields from the node (`transactionBackfill.outputs`).
- `getReadiness()` on `CardanoIndexerService` (function, no credentials): 200 with `status: "ready"`, or 503
  with the same body while the app context, the database or a configured HSM is missing. The body is
  `{ status, timestamp, context, database, hsm }`. Agent tokens may call it. The image's `HEALTHCHECK` stays
  on `getLiveness()`.
- Open submits are resolved at start and every 60 seconds: signing requests at `submitting` and
  submissions at `pending`. The stored transaction is sent again for 10 minutes after the submit, after
  that only the chain is read (on chain: `submitted`, not on chain: `failed`). With Ogmios as the only
  backend the node's answer to the repeated submit decides.
- `SigningRequests`: `signedTxCbor`, `signerType`, `signerInfo` and `signedAt` are stored when the request
  is claimed, on the synchronous path too. `errorMessage` carries the node's refusal.
- `Pools` carries `metadataUrl` and `metadataHash` from the registration, and `name`, `ticker`, `homepage` and
  `description` from the metadata file. Koios and Blockfrost deliver the four fields. With
  `poolMetadataFetch` (`POOL_METADATA_FETCH`, off by default) ODATANO loads the file itself, which Ogmios
  needs: at most 512 bytes, used only when it hashes to the registered hash, public hosts only, at most
  five redirects, 3 seconds. Blockfrost: one more request per pool read (`/pools/{id}/metadata`).
- Wallet job kind `payout`: several recipients in one transaction. `requestJson` takes `outputsJson` in the
  form of `BuildPlutusTransaction`, at most 150 outputs, plus `forceInputsJson`, `protectInputsJson` and the
  validity window. The outputs keep their order, the change returns to the wallet.
- `VerifyDataSignature` accepts a reward address (`stake1…`): the stake key signs for it. A payload the
  wallet hashed (`hashed: true`, hardware wallets) is checked against the blake2b-224 of `expectedPayload`.
  The answer carries `signedPayloadHex`, the payload bytes as signed.
- Worker wallets: a wallet entry in `walletWorker.wallets` (`WALLET_WORKER_WALLETS`) takes an optional
  `requiresRole`. `SubmitWalletJob` for that wallet answers 403 `ODATANO_FORBIDDEN` to a caller without the
  role, on an HSM wallet in addition to `hsm.requiresRole`. `WorkerWallets` shows the role. A wallet without
  it behaves as before.

### Breaking

- Roles are enforced. `CardanoODataService` and `CardanoBackendService` need `Read`,
  `CardanoTransactionService` and `CardanoWorkerService` need `Transact`, `CardanoSignService` needs `Sign`
  (not `VerifyDataSignature`), `SyncState`, `ReorgLog` and `getStatus()` need `Read`.
  `EvaluateTransaction` and `SubmitTransaction` on `CardanoBackendService` need `Transact` as well. A
  logged-in user without the role gets 403; a login alone was enough before.
  - XSUAA: the role template `CardanoAdmin` carries `Read`, `Transact`, `Sign` and `Admin`.
  - Docker image: `ODATANO_HTTP_ROLES` defaults to `Read,Transact,Sign,Admin` (was `Admin`).
  - Agent tokens hold `Read`, `Transact` and `Sign`; the grant decides per operation as before.
  - A CAP project that loads ODATANO as a plugin assigns the roles to its users.
- `Blocks.time` is `Edm.DateTimeOffset` (was `Edm.String`). The value keeps its form, and a `$filter` with a
  quoted text keeps working; `$filter=time gt 2026-01-01T00:00:00Z` and `year(time)` are new.
- A plugin project runs `node node_modules/@odatano/core/scripts/migrate-schema.mjs` before `cds deploy` on an
  existing database; `cds deploy` alone refuses the three changes that are not additive.
  `scripts/migrate-txseq.mjs` and the image mode `migrate-txseq` are gone, the key change is a step of the
  new script. Image modes: `migrate-schema` (these steps, `--dry-run` reports) and `deploy-schema` (these
  steps and the additive deployment, without starting the service).
- `TransactionInputs/assets` is an association, not a composition: deleting an input through CAP no longer
  deletes asset rows with it.
- `/odata/v4/cardano-odata` is gone. `CardanoODataService` answers at `/odata/v4/cardano` only.
- Agent tokens cannot use worker wallets: an agent signs its transactions itself. `SubmitWalletJob` and
  `CancelJob` are no longer grantable, and `CardanoWorkerService` answers every token request with 403,
  status and reads included.
- `CreateAgentGrant` and `UpdateAgentGrant` lose the parameters `walletId` and `allowedJobKinds`; a
  request that still sends one is a 400. `GetGrantStatus` and the issued grant lose the two fields. A stored
  grant that lists a wallet action keeps its other actions.
- `SubmitWalletJob`: a job that fails after its transaction may have been sent (`TX_DROPPED`,
  `SUBMIT_REJECTED`) keeps its `idempotencyKey`. A retry with that key returns the failed job; paying again
  needs a new key. A job that fails before the send, and a cancelled job, release the key as before.
- `SubmitWalletJob`: the same `idempotencyKey` with a different request is a 409
  `ODATANO_IDEMPOTENCY_KEY_CONFLICT`. The comparison ignores the order of JSON keys.
- `SubmitVerifiedTransaction`, `SignAndSubmitWithHsm`, `SubmitTransaction`, `SubmitSignedTransaction`: a
  submit without a verdict from the node (timeout, 5xx, rate limit, or a refusal whose chain lookup failed)
  answers 503 `ODATANO_SUBMIT_OUTCOME_UNKNOWN`. The signing request stays `submitting`, the submission
  `pending`. Both ended as `failed` before. `failed` now means: refused by the node and not on chain.
- Agent tokens: access is declared per operation in the service models (`@odatano.agent`: `read`, `grant`,
  `operator`; `closed` on a service) and checked per service. A token is refused an operation name on a
  service that does not declare it. The exports `AGENT_ALLOWLISTABLE_ACTIONS` and
  `AGENT_ALWAYS_ALLOWED_EVENTS` are gone; `agentGrantableActions()` and `agentAccessOf(service, event)`
  answer from the loaded model.
- The transaction builder is no setting: `CardanoClientConfig.transactionBuilders` and the type
  `TransactionBuilderName` are gone, `TX_BUILDERS` / `txBuilders` have no effect.
  `createTestContext(backends, protocolParams?)` takes no builder name.
- `VerifyDataSignature` follows CIP-30 strictly. `valid: false` for: a signed header without `alg` EdDSA or
  without the `address`, an `address` header that is not the given address, a COSE_Key that is not OKP,
  EdDSA, Ed25519, a label that occurs twice, key ids that differ, a signature that is not 64 bytes. The
  payload is compared with `expectedPayload` byte for byte; `signedPayload` is empty for bytes that are not
  UTF-8. `coseSignature` takes at most 65536 characters, `coseKey` 512, `expectedPayload` 16384 (400 above).
- A refused transaction that is on chain ends as `submitted` on the sign service and as 409
  `ODATANO_TX_ALREADY_SUBMITTED` on `SubmitTransaction` / `SubmitSignedTransaction`.
- `Int64` and `Decimal` are JSON text in every answer, whether the row was read from the database or built
  for the answer. JSON numbers until now: the counters of `getStatus()`, `blockHeight` and `tipHeight` of
  `GetTransactionConfirmations`, `createdAt` of a build, `submittedAt` of a submission, `slot` of
  `GetLatestBlock`, the times of `GetLatestEpoch`, `blockTime` of `GetAssetHistory`, and `slot`, `blockTime`,
  the epoch times and the pool and protocol parameter fractions on the first call for a row not yet stored.

### Fixed

- Transactions read through Koios carry the inline datum bytes and the reference scripts of their outputs
  (lazy path and pagination crawl): `/tx_info` is asked for scripts and bytecode. Rows stored by an earlier
  version are repaired with `backfillOutputDatums` or `backfillTransactions`.
- Koios asset info: a registry text field the entry does not carry is null, not an empty string
  (`registryTicker`, `registryName`, `registryDescription`, `registryUrl`, `registryLogo`). A rerun of
  `backfillAssetRegistry` rewrites stored rows.
- A Plutus build that fails local evaluation names the machine's error message next to the script logs.
- Two concurrent finalizations of one signing request write one submission record.
- Wallet worker: a job whose repeated submit was refused no longer stays `submitting` for good when no
  configured backend can look transactions up.
- Plugin mode serves `CardanoBackendService`. The plugin did not register its model, so a project that
  loads ODATANO as a plugin answered 404 on `/odata/v4/cardano-backend/`; only the standalone server and
  the image served it.
- Transactions crawled over Ogmios chain-sync carry their deposit: what the transaction locks, or gets back
  as a negative amount, derived from its inputs, withdrawals, outputs, fee and treasury donation. It was 0
  for every such transaction. `Transactions.deposit` is null for a transaction with certificates or
  proposals while one of its spent inputs is not indexed. Rows stored earlier keep their value.
- `Transactions.size` of a transaction crawled over Ogmios chain-sync is filled when Ogmios runs with
  `--include-transaction-cbor`. Without the flag it stays null.
- `Epochs.firstBlockTime` and `lastBlockTime` of an epoch the crawl covers in full hold the time of its
  first and last crawled block, taken from their slots. They were written empty, also over the values a
  backend had delivered. `backfillEpochs` rewrites the rows stored earlier.
- A start on SQLite no longer logs the PostgreSQL `ORDER BY` hook.
- Accounts read from the node: for an account without a pool delegation Ogmios 7.0 answers a reward balance
  of 0, whatever the account holds. `withdrawableAmount` and `rewardsSum` of such an account now come from a
  provider (Koios, Blockfrost, remote ODATANO) when one is configured, and are null with Ogmios alone.
  `AccountData.withdrawableAmount` and `rewardsSum` are `string | null`.
- Crawl over Ogmios chain-sync: a transaction whose script phase failed stores no certificates and no
  withdrawals, since the ledger applies neither. `backfillCertificates` removes the rows stored earlier in
  the range it replays and counts them in `certificateBackfill.removed`.
- Crawler: a chain-sync stream that delivers nothing for five minutes is closed and reopened at the
  cursor. A half-open socket, which sends neither blocks nor a close, no longer leaves the crawler waiting
  with a healthy lease.
- A build with a reward withdrawal above zero balances: the change carries the withdrawn amount. The node
  refused such a transaction before (value not conserved).
- Local script evaluation prices builtins by the protocol version of the chain (`protocolMajorVer` of the
  protocol parameters), and passes a finite upper validity bound to the script as exclusive, like a Conway
  node.

### Changed

- A read that misses the index holds no database connection while the backend answers. The lookup runs
  in a short transaction of its own, then the backend is asked, and the request transaction starts with
  the write. This covers the read service, `CardanoBackendService`, the build actions and the builds of
  the wallet worker. On SQLite, which has one connection, every other request, the crawler and the wallet
  worker waited for the backend call before. A request that already holds its connection, such as an
  in-process call from a handler that wrote first, reads on that connection as before.
- Two first reads of one key that overlap store it once: the later request keeps the row the earlier one
  wrote.
- Peer dependency `@sap/cds` is `^10` (was `>=10`). CAP 10 is the major the package is tested on.
- Configuration is read in one module (`srv/config.ts`): the section `cds.requires.odatano-core` first, then
  the environment, then the default. The exported loaders keep their names.
- `CardanoClient` built with an `indexTtlMs` that is not a positive number uses the default of one hour
  (was 60 seconds), the same default as `INDEX_TTL_MS`.
- `@harmoniclabs/buildooor` 0.3.0 and `@harmoniclabs/cardano-ledger-ts` 0.6.1, with `plutus-data` 2.1.1,
  `cbor` 2.1.0, `uplc` 2.0.8, `crypto` 0.3.2 and `cardano-costmodels-ts` 1.7.0. The reference-script fee,
  voting and proposing redeemers, and the bytes of a datum given as CBOR come from these libraries.
- Reference-script fee: the builder counts up to 16 bytes more per script than the ledger, which is 240
  lovelace per reference script on the inputs in the first price tier.
- Built transactions list the required signers in ascending order, each once, and leave out an empty mint,
  certificate or withdrawal field.
- `ParseTransactionCbor` answers 400 `ODATANO_TX_PARSE_FAILED` for a transaction whose voting or proposal
  procedures are malformed. They were counted without being decoded before.
- Wallet worker: a dispatch round reads one due job per wallet it signs for, without the job payloads,
  and filters `notBefore` in the database. It read every pending job with its payload before. Wallets are
  served in the order of their next job (priority, then age). Indexes on `CardanoWalletJobs`:
  `(walletId, status, priority, createdAt)` and `(status)` replace the two earlier ones.
- Agent grants: usage counters (`CardanoAgentGrantUsage`) older than 400 days are deleted once a day.
  `AGENT_GRANT_USAGE_RETENTION_DAYS` / `agentGrants.usageRetentionDays` sets the number of days, 0 keeps
  every row.
- A provider SDK loads with its backend: without `blockfrost` in `backends` the Blockfrost SDK is not read,
  without `ogmios` the Ogmios client is not. A start on Koios or a remote ODATANO alone reads neither.
- Image: built from `node:22.23.5-alpine` (Node security release of 2026-11-11). `@sap/cds-dk` and its
  dependency tree are no longer in the runtime image; the DB adapters are dependencies of the image's own
  manifest, and `npm ls` checks the tree at build time.
- `docker-compose.yml` publishes the ports 1337 and 4004 on `127.0.0.1` only.
- `app/router`: `@sap/approuter` 23.4.0 (was 22.0.3), without overrides.
- `backfillAssetRegistry` logs the units it could not fill, counted by error, at warn level.
- Docker image: the schema is brought up to date on every start, in two parts: the steps of
  `scripts/migrate-schema.mjs` that are still due, then CAP's additive deployment. `migrate` (SQLite to
  PostgreSQL) brings the SQLite file to the schema of the image before it copies.
- Release gates: the packed tarball is installed into an empty CAP project and served
  (`scripts/smoke-consumer.mjs`, `npm run smoke:consumer`, on Node 22 and 24), and the image is started
  and probed before the push (`scripts/smoke-image.mjs`). The consumer run also checks on the installed
  CAP that a transaction takes its database connection with its first statement.
- Docs: `docs/guides/UPGRADE_2.0.md` for the step from 1.x, `deferSubmit` in the User Guide, the
  authorization section of the Security Guide for all seven services, a database table in the
  Production Deployment guide.
- Release gates: the router's production tree and the wallet app's build tooling are audited
  (`scripts/audit-tree.mjs`, dated exceptions in `scripts/audit-exceptions.json`), and the release workflow
  audits the image's dependency tree before the push.

## [v2.0.0-rc.49] - CIP-26 registry fields for the asset catalogue

No schema change.

### Added

- `backfillAssetRegistry()` on `CardanoIndexerService` (Admin): fills `registryName`, `registryTicker`,
  `registryDecimals`, `registryDescription`, `registryUrl` and `registryLogo` on every slice of every
  `Assets` unit the CIP-26 token registry lists, and `decimals` where it is still empty. The registry is
  off-chain, so the units come from Koios `asset_token_registry` and each unit is read from the backend,
  rate limited to 4 per second; the crawler may keep running; a repeat refreshes the values. Progress in
  `getStatus().registryBackfill` (`units`, `processed`, `filled`, `failed`).
- Koios backend lists the token registry (`getTokenRegistryUnits`); `CardanoClient.getTokenRegistryBackend()`.

## [v2.0.0-rc.48] - transaction metadata at any nesting depth, exact integers on every path

No schema change.

### Fixed

- The crawler stores blocks with transaction metadata nested thousands of levels deep.
  The metadata payload and the CIP-25 on-chain metadata of an asset are written at any depth.
  Integers stay exact, including in chain-sync frames too deep for the Ogmios client's parser.
- A chain-sync frame with a `__proto__` metadata key, which the Ogmios client's parser refuses,
  is delivered instead of ending the process.
- `CardanoBackendService` answers and the `odatano` backend read such blocks the same way,
  so a remote ODATANO carries deep metadata and exact integers too.
- The cardano-cli UTxO dump import uses the same reader; quantities above 2^53 stay exact as before.

## [v2.0.0-rc.47] - reference-script fee for overlapping inputs, voting and proposing redeemers

No schema change.

### Fixed

- Reference-script fee: a UTxO that is both spent and referenced counts once, as the ledger counts it.
  The same script on two UTxOs still counts twice. Before, such a UTxO was charged twice.
- `ParseTransactionCbor` and the transaction builder read transactions with Voting or Proposing redeemers.
  Before, decoding such a transaction failed with `invalid redeemer tag`.
- CI: the sync and test workflows free runner disk space before they restore the node database cache.

## [v2.0.0-rc.46] - resubmit over Ogmios, Koios asset history page size, no credentials in the deploy log

No schema change.

### Changed

- Default setup without Blockfrost: `docker-compose.yml` runs `BACKENDS=ogmios,koios` (overridable with
  `BACKENDS`), `mta.yaml` and `prod.mtaext.example` use `koios`, and `.env.example` starts with `BACKENDS=koios`.
  Koios needs no account; `KOIOS_API_KEY` is an optional token. Blockfrost stays available as an optional backend.
- README and guides show the Koios setup with the optional token first.

### Fixed

- Ogmios: a resubmit the node rejects with spent inputs is a 409 `ODATANO_TX_ALREADY_SUBMITTED` when the
  transaction itself is in the node's mempool or on chain; spent inputs from another transaction stay a 400.
  `SubmitTransaction` then records the submission as `submitted`, or drops the new row when the transaction
  already has a submitted or confirmed one, so a resubmit leaves one row per transaction.
- Koios: `getAssetHistory` removes a transaction listed twice before it applies `limit`, so a page of
  `GetAssetHistory` holds `limit` distinct events when the provider has that many.
- Docker image: the schema deploy at start no longer prints the database credentials to the log.
  `@sap/cds/bin/deploy.js` logged its options including the password; the image now deploys through
  `docker/deploy-schema.mjs`, which does the same without the log line.
- Docker image: `@cap-js/sqlite` and `@cap-js/postgres` are installed at the versions in `package-lock.json`.
  The image took the newest `^3` release at build time, so it could ship other adapter versions than the
  ones tested.

## [v2.0.0-rc.45] - API contract, durable submissions, hardening

No schema change. New indexes are created at start.

### Breaking

- List operations take `limit` and `skip`, range-checked in the model: a value outside the range is a 400
  instead of being clamped. `GetAssetHistory` and `GetLatestTransactionsByAddress` allow `limit` 1–100 with
  `skip + limit` at most 100; `GetUTxOsByAddress`, `GetUTxOsByCredential`, `GetAssetsByAddress`,
  `GetMetadataByTxHash`, `GetTransactionBuildsByAddress` and `GetSigningRequestsByAddress` allow 1–5000,
  default 1000. Every list answers in a fixed order (table in docs/guides/USER_GUIDE.md).
- `CardanoBackendService`: `limit` of `GetAddressTransactions`, `GetAddressTransactionHashes` and
  `GetAssetHistory` is 1–100 (was clamped to 1000), `count` of `GetNextBlocks` 1–500; out of range is a 400.
- Heights, slots, epochs, output indexes and `priority` are range-checked (`≥ 0`, `priority` 0–10000).
  `network` (`SubmitSignedTransaction`, `DeriveScriptAddress`), `kind` (`SubmitWalletJob`) and `source`
  (`importUtxoSet`) are enums: an unknown value is a 400 from CAP's input validation.
- Error responses of operations carry the ODATANO error code in `error.code` (for example
  `ODATANO_INVALID_INPUT`) instead of the HTTP status. The message keeps its `[CODE] Operation:` prefix.
- An invalid PlutusData JSON (datum, redeemer, script parameter) is a 400 `ODATANO_TX_VALIDATION_FAILED`
  instead of a 500.

### Fixed

- `SubmitTransaction` and `SubmitSignedTransaction` record the submission as `pending` before the network call
  and the outcome (`submitted` or `failed`) in its own transaction, so a rejected submit leaves a `failed` row.
  The network call no longer runs inside an open DB transaction. An already-submitted transaction is recorded
  as `submitted` and still answers 409.
- Wallet-worker submissions are recorded as `submitted`, once per transaction, and marked `confirmed` with the
  job, so `CheckSubmissionStatus` accepts them.
- A detached bookkeeping transaction is bounded only while it waits for a connection; work that takes longer
  than the timeout no longer answers 503 after it committed, and a signing request is no longer left in
  `submitting` without its signed transaction.
- `GetLatestTransactionsByAddress` lists the newest hashes on every call and fetches only the transactions the
  address has no row for; new transactions appear instead of the stored rows being returned for good.
- CIP-68 `Assets.decimals` follows only the transaction that consumed the reference NFT; a transaction reading
  it as reference input, or holding it as collateral of a valid transaction, is skipped.
- A block row superseded at the same height is removed after the transactions of the new block moved to it, so
  a rolled-back lazily indexed tip no longer stays next to the canonical block.
- The `odatano` backend maps a remote 409 already-submitted to `TransactionAlreadySubmittedError`, so a signing
  request is finalized as submitted instead of failed.
- Agent-grant budget and usage are refunded for a request CAP rejects with several input errors at once.
- The wallet worker waits for a running dispatch round on stop and starts no job after stop began.
- Shutdown runs once when the plugin and the standalone hook both trigger it.
- `GetMetadataByTxHash` answers `[]` for a stored transaction without metadata instead of 404.
- `GetAssetHistory` no longer fails with 500 on Postgres when the provider lists one transaction twice.

### Added

- `getStatus().lastIndexedAt` and `getStatus().stalled`: true while the crawler holds its lease but committed
  no block for 10 minutes.
- Composite indexes `Transactions(blockHash, txIndex)` (replaces `(blockHash)`), `AssetHistory(unit,
  blockHeight desc)`, `LedgerUTxOs(address, createdSlot)` and `(address, spentSlot)`,
  `CardanoWalletJobs(status, priority, createdAt)` and `(walletId, status, createdAt)`.

### Changed

- `GetWorkerStatus` counts pending jobs instead of loading them.
- `@harmoniclabs/plutus-data` and `@harmoniclabs/uplc` are declared dependencies (same versions as before).
- `CheckSubmissionStatus` confirms a submission once its transaction is 3 blocks deep (own block included), read
  from the crawled chain when it holds the transaction, else from the backends; before, any inclusion confirmed.
- Handlers read their parameters through the generated cds-typer action types.
- Code comments shortened; em dashes in log and error messages replaced.
- `.dockerignore` keeps local notes, key and seed files, `.env*` files and build output out of the image
  context.
- Docs: `LOG_LEVEL` was never read and is replaced by `DEBUG` (cds.log); per-address data and ownership in
  docs/guides/SECURITY_GUIDE.md.

## [v2.0.0-rc.44] - CIP-68 decimals on Assets, credential backfill paged by key

Schema change: `decimals` on `Assets`. Run `cds deploy` on existing databases, then `backfillAssetDecimals` once.

### Added

- `Assets.decimals`: the token's decimal places. For a unit with CIP-68 label 333 or 444 it is the `decimals`
  field of the reference datum, read from the output that holds the reference NFT in the crawled chain (the NFT
  is followed from its latest mint through the spending transactions; a datum given by hash comes from
  `TransactionDatums`); for any other unit the CIP-26 registry value. Set when the lazy path or the crawler
  catalogue writes the row, and refreshed on every crawled block whose outputs carry a reference NFT.
- `backfillAssetDecimals()` on `CardanoIndexerService` (Admin): resolves every label-333/444 catalogue unit and
  writes all its slices; pages the catalogue by unit, no backend call; progress in `getStatus().decimalsBackfill`
  (`scanned`, `candidates`, `filled`). A repeat refreshes the values.

### Changed

- `backfillPaymentCredentials` pages each table by its primary key alone and skips filled rows in process. The
  page query no longer filters on the credential column, so its plan is a key range scan whatever the column
  statistics say. A second run reads the tables once more instead of being near-free.

## [v2.0.0-rc.43] - payment credential on UTxOs, witness datums, PlutusData as JSON

Schema change: `paymentCredential` on `TransactionOutputs.utxo`, `TransactionInputs.utxoData`,
`AddressUTxOs.utxodata` and `LedgerUTxOs.utxo`; new table `TransactionDatums`. Run `cds deploy` on existing
databases, then `backfillPaymentCredentials` once.

### Added

- `utxo_paymentCredential` (payment key or script hash of the address, 28 bytes hex) on every UTxO-shaped
  entity, decoded from the address when the row is written; null for Byron addresses. One filter covers every
  stake variant of a script address. Indexes `(utxo_paymentCredential, txSeq)` on `TransactionOutputs` and
  `TransactionInputs`, `(utxo_paymentCredential, spentTxHash)` on `LedgerUTxOs`.
- `TransactionDatums`: the witness-set datums of a transaction, keyed `(tx, dataHash)`, `datum` the CBOR bytes as
  the transaction carried them; composition `datums` on `Transactions`, index on `dataHash`. Written by the
  crawler on Ogmios chain-sync and by `backfillTransactions` (`transactionBackfill.datums`); a Blockfrost or
  Koios crawl leaves it empty. `CardanoBackendService` returns stored transactions with `datums`.
- `DecodePlutusData(cbor)` on `CardanoODataService`: PlutusData CBOR hex to the DetailedSchema JSON the build
  actions accept as `outputDatumJson` (`constructor` / `fields`, `int`, `bytes`, `list`, `map`); integers beyond
  2^53 as decimal strings. Pure, no backend call, 400 on malformed CBOR; allowed for agent tokens.
- `backfillPaymentCredentials()` on `CardanoIndexerService` (Admin): fills the credential of rows written before
  the column existed on `TransactionOutputs`, `TransactionInputs` and `LedgerUTxOs`, one pass per table in key
  order, bulk statements on Postgres and SQLite, no backend call; progress in `getStatus().credentialBackfill`.

### Changed

- Lockfile: `body-parser` 2.4.0 (closes GHSA-27r3-jxmh-p828, request-body decompression), `qs` 6.17.0,
  `fast-uri` 3.1.9 (transitive via express / ajv); no dependency range changed.

## [v2.0.0-rc.42] - reference scripts on UTxOs: size, type and fee

Schema change: `referenceScriptSize` + `referenceScriptType` on `TransactionOutputs.utxo`,
`TransactionInputs.utxoData`, `AddressUTxOs.utxodata` and `LedgerUTxOs.utxo`;
`minFeeRefScriptCostPerByte` on `LedgerProtocolParameters`. Run `cds deploy` on existing databases.

### Added

- `utxo_referenceScriptSize` (bytes as the ledger charges them) and `utxo_referenceScriptType`
  (`native` | `plutusV1` | `plutusV2` | `plutusV3`) next to `utxo_referenceScriptHash` on every UTxO-shaped
  entity. Filled by Ogmios (script bytes) and Koios (`reference_script.size` / `.type`); Blockfrost delivers the
  hash only, so both stay null there.
- `LedgerProtocolParameters.minFeeRefScriptCostPerByte` from Ogmios (`minFeeReferenceScripts.base`), Koios and
  Blockfrost; the transaction builder uses it instead of the library default.
- `importUtxoSet { source: "scripts", filePath? }`: fills the reference-script columns of `LedgerUTxOs` rows an
  earlier import left empty, from the same cardano-cli dump or, without `filePath`, from Ogmios for the unspent
  rows that hold a hash but no size. Crawler paused; the set stays `active`.

### Changed

- The cardano-cli dump import reads the `referenceScript` TextEnvelope: hash, size and type are written with the
  row instead of null. Native scripts given as JSON are hashed as well.
- Coin selection offers UTxOs carrying a reference script only when the other sender UTxOs run short (before:
  never, unless forced); their script bytes are then priced into the fee.
- Reference-script fee as the ledger computes it: scripts on spent inputs count, the price per byte rises by 1.2
  for every 25 600 bytes, exact rationals. Buildooor 0.2.9 priced reference inputs only, linearly; its
  `calcMinFee` is replaced at load (`srv/blockchain/transaction-building/buildooor-fee-patch.ts`). A UTxO known
  by hash and size only is priced through a placeholder of that size; one known by hash alone is logged as
  unpriceable.
- `backfillTransactions` fills the two new input columns as well.

## [v2.0.0-rc.41] - image on Node 22.23.4

No schema change.

### Changed

- `Dockerfile` builds from `node:22.23.4-alpine` (Node security release of 2026-10-21: Brotli decoder
  out-of-bounds write, TLS hostname checks, keep-alive response desync, dependency updates). The base image
  is pinned to the exact Node version instead of the floating `node:22-alpine`.
- `follow-redirects` 1.16.1 in the lockfile (transitive via axios; closes two credential-header advisories).

## [v2.0.0-rc.40] - read service at /odata/v4/cardano

No schema change.

### Changed

- `CardanoODataService` is served at `/odata/v4/cardano` (`@path` in `srv/cardano-service.cds`); the service
  name, the model and the handlers are unchanged. README, docs, the Postman collection, the wallet app and the
  scripts name the new path.

### Deprecated

- `/odata/v4/cardano-odata`: still answered, rewritten to `/odata/v4/cardano` before the services
  (`srv/utils/legacy-service-paths.ts`, registered by the standalone server and the plugin) and logged once per
  client address as deprecated. The old path goes with the 2.0.0 release.

## [v2.0.0-rc.39] - reward-account registration answered by the certificate history

No schema change.

### Fixed

- Reward-account registration check (`BuildPlutusTransaction` with `withdrawalsJson`): the node's
  `rewardAccountSummaries` lists only credentials delegated to a pool or a DRep, so a registered credential
  that never delegated (a withdraw-zero validator) was "not found" there and rejected as not
  registered since rc.37. "Not found" on the node now passes the question to Blockfrost and Koios,
  which answer from the certificate history; the first provider that knows the account decides, and
  the account is not registered when no provider knows it. With Ogmios alone the build goes on and
  the node decides at submit.
- Blockfrost `getAccount`: `active` is Blockfrost's delegation state, the registration state is
  `registered`. A registered account without delegation reported `Accounts.active = false` and
  failed the registration check. `@blockfrost/blockfrost-js` 6.2 carries the field.

### Added

- `test/integration/reward-accounts.test.ts`: registered key, registered undelegated script and
  never registered script credentials on Ogmios, Blockfrost and Koios, alone and together, with
  `BuildPlutusTransaction` withdraw-zero builds. `scripts/testing/withdraw-zero-preview.ts`:
  registers a script credential and withdraws zero from it end to end on preview.

## [v2.0.0-rc.38] - script stake addresses in the Ogmios reward-account lookup

No schema change.

### Fixed

- Ogmios `getAccount` for a script stake address (`stake17…`, `stake_test17…`) asks
  `rewardAccountSummaries` under `scripts`; under `keys` a script credential is never found. Before,
  `BuildPlutusTransaction` with `withdrawalsJson` from a script rejected every withdrawal as
  "not registered" (since rc.37), and `GetAccountByStakeAddress` answered 404 when Ogmios was the
  only backend.

## [v2.0.0-rc.37] - reward-account check answered by the node, secrets masked in the request log

No schema change.

### Fixed

- `BuildPlutusTransaction` with `withdrawalsJson`: the reward-account registration check asks the node
  first and takes the first answer; "not found" from Ogmios is "not registered" (400). Before, that
  "not found" fell through to the providers, and a Koios timeout there failed the build with 503.
- Request log (JSON format): `x-agent-token` and every header whose name contains `token`, `key`,
  `secret` or `project_id` is written as `***`, in addition to CAP's defaults (`authorization`,
  `cookie`, `cert`, `ssl`). Set via `cds.log.mask_headers`; a consumer's own list replaces it.

## [v2.0.0-rc.36] - address child sets fill on read

No schema change.

### Fixed

- `AddressUTxOs`, `AddressAssets`: a collection read that names the address, as `$filter` term
  `address_address eq '…'` (also `address/address`, `address_address in (…)`) or as navigation
  `Addresses('…')/utxos`, indexes the address on a cache miss before the query runs. It returned `[]`
  for every address no keyed read or action had indexed on that instance, or whose rows had expired.
  A read without an address still returns only what is cached. An invalid address in the filter, or
  more than 10 addresses in one read, is a 400.
- `GetUTxOsByAddress`: an address whose row is valid but holds no UTxO is no longer fetched again on
  every call; each call wrote a new `Addresses` slice.

### Documentation

- `AddressUTxOs` / `AddressAssets`: how the child sets fill and expire; `contains` on an inline datum
  matches byte strings only up to 64 bytes (Plutus data CBOR chunks longer ones).

## [v2.0.0-rc.35] - forced input as collateral, transaction confirmations for agent tokens

No schema change.

### Changed

- `BuildPlutusTransaction`, `BuildMintTransaction`, `BuildPlutusSpendTransaction`: a UTxO named in
  `forceInputsJson` is the collateral when no other sender UTxO of at least 5 ADA qualifies. It must belong to
  the sender, be ADA-only, carry no reference script and hold at least 5 ADA; the excess above 5 ADA comes back
  through the collateral return. A wallet with a single UTxO builds without a `SetCollateral` transaction first.
  Forced UTxOs of other addresses and forced UTxOs with assets are never collateral.

### Fixed

- Agent tokens: `GetTransactionConfirmations` is always allowed like the other chain reads; it answered 403
  "not allowed for this agent grant". A unit test now fails when an action or function of the service
  models is neither always allowed, allow-listable nor operator only.

## [v2.0.0-rc.34] - validity flag in parsed transactions

No schema change.

### Added

- `parseTransaction` / `ParseTransactionCbor`: `isValid`, the validity flag of the transaction. `false` means
  the transaction is flagged as failing its scripts; on chain it spends only the collateral and creates no
  outputs.

## [v2.0.0-rc.33] - Plutus builds without script inputs, collateral fallback, Koios accounts, witness sets on submit

No schema change.

### Added

- `BuildPlutusTransaction`: `scriptInputsJson` is optional (0..16 entries), so a mint by reference script, a
  withdraw-zero or a certificate builds alone. Collateral is added only when a script runs.

### Changed

- `SubmitTransaction`: `signedTxCbor` may be the witness set a CIP-30 wallet returns from `signTx`; it is
  added to the build's transaction before submitting, as `VerifySignature` and `SubmitVerifiedTransaction`
  already do.
- Wallet app: the CIP-30 sign result is named `witnessSetCbor`.
- Plutus builds: when the other sender UTxOs cannot pay the outputs, fee and change, the collateral UTxO is spent
  as an input as well instead of the build failing on the change output.
- A change output below min-ADA is reported as `Insufficient lovelace` naming the funding, not as an output the
  caller should raise; this covers all build actions.
- Witness sets from CIP-30 wallets: bootstrap witnesses (Byron addresses) are taken over as well, and a witness
  set without any signature is a 400 before submit.

### Fixed

- Koios `getAccount`: maps the `/account_info` schema (`status`, `total_balance`, `rewards`, `withdrawals`,
  `rewards_available`, `delegated_pool`, `delegated_drep`). A registered account was reported inactive, so every
  withdrawal build over Koios was refused, and balance, rewards and delegation were empty.
- Koios `getEpoch`: block count, output and fees come from `blk_count`, `out_sum` and `fees`; they were empty.
- Koios `getPool`: `activeSize` comes from `sigma`; `liveSize` is null, since `/pool_info` has no live share
  (`PoolData.liveSize` is `number | null`).
- Koios `getAddress`: `isScript` from `script_address`, the type decoded from the address; both were empty.
- `Addresses.type` is the CIP-19 kind (`base`, `pointer`, `enterprise`, `reward`, `byron`, `unknown`) on every
  backend; Blockfrost wrote `shelley`. Stored rows take the new value on their next refresh.
- Ogmios `getPool`: `liveSize` is null instead of 0; one pool's stake gives no live share.

- `parseTransaction`: `cborSize` reads the output bytes as received instead of relying on the library to
  return them; a re-encoding can be shorter.
- Transaction workflow guide: the CIP-30 example names the witness set and shows how to submit it.

## [v2.0.0-rc.32] - transaction checks for payment verifiers, confirmations

No schema change.

### Added

- `parseTransaction` / `ParseTransactionCbor`: `withdrawals`, `certificates` (index + ledger type),
  `referenceInputs`, `votingProcedures` (vote count), `proposalProcedures`, `treasuryDonation`,
  `currentTreasuryValue`, `networkId`, and `cborSize` per output (bytes as they stand in the transaction).
- `@odatano/core` exports `verifyTxWitnesses(signedTxCbor)`: every vkey signature checked against the body
  hash, returns `valid`, `txBodyHash`, `signerKeyHashes`, `errors`; pure, no `initialize()`.
- `@odatano/core` exports `posixToSlot(network, posixMs)` and `slotToPosixMs(network, slot)`; exact from the
  Shelley start on, `posixToSlot` throws a `RangeError` for an earlier time.
- `GetTransactionConfirmations(txHash)` and `getTransactionConfirmations(txHash)`: blocks on top of a
  transaction, its own block included, 0 while it is not on chain. A transaction in a crawled block counts
  against the synced crawler's tip; any other is looked up at the backends together with their tip.

### Fixed

- `parseTransaction`: voting procedures, proposals, treasury donation and treasury value are read from the
  transaction bytes; the ledger decoder drops body fields 19 to 22.

## [v2.0.0-rc.31] - witness datums byte for byte, quiet start without a database

No schema change.

### Fixed

- `BuildPlutusTransaction`: `scriptInputs[].datumCbor` for a UTxO locked by datum hash reaches the witness
  set byte for byte, and `scriptDataHash` covers those bytes; a re-encoded datum was missing to the ledger.
- `BuildPlutusTransaction` / `BuildPlutusSpendTransaction`: a witness datum that does not hash to the UTxO's
  datum hash is a 400 naming both hashes; for `datumJson` the message points to `datumCbor`.
- `initialize()` without a database: the re-drive of interrupted submissions is skipped instead of logging
  `db.begin is not a function`.
- Transaction builds without a database ask the node for the sender's UTxOs without a "Local UTxO lookup
  failed" warning.

## [v2.0.0-rc.30] - datum CBOR on transfers, byte-exact inline datums, script helpers

No schema change.

### Added

- `BuildSimpleAdaTransaction` / `BuildMultiAssetTransaction` (and `TxBuildRequest`): `outputDatumCbor`, the
  recipient's inline datum as PlutusData CBOR hex, written byte for byte; excludes `outputDatumJson`.
- `BuildSimpleAdaTransaction` / `BuildMultiAssetTransaction`: `ensureMinAda` raises `lovelaceAmount` to the
  recipient output's min-ADA; without it a lower amount is a 400 with the amount needed.
- `@odatano/core` exports `applyScriptParameters(scriptHex, params)` and
  `plutusScriptHash(scriptHex, 'plutusV2' | 'plutusV3')`; pure functions, no `initialize()`.

### Fixed

- `BuildPlutusTransaction`: `inlineDatumCbor` reaches the output byte for byte; definite lists and maps were
  re-encoded as indefinite, which changed the datum hash. The fee and min-ADA cover the given bytes.
- `parseTransaction`: `inlineDatumHex` is the datum as it stands in the transaction, not a re-encoding.

## [v2.0.0-rc.29] - index placeholders, mints by reference script, script failures on evaluation

No schema change.

### Added

- `BuildPlutusTransaction`: `__REF_IDX:<txHash>#<n>__` in any redeemer or datum JSON resolves to the index of
  that reference input in the sorted reference inputs (reference-script UTxOs added by the builder included).
- `BuildPlutusTransaction`: `__WDRL_IDX:<credential hash>__` resolves to the index of that credential's
  withdrawal in ledger order (script credentials first, then by hash).
- `BuildPlutusTransaction`: a `mintActionsJson` entry takes `referenceScript: {txHash, outputIndex}` instead of
  `mintingPolicyScript`; the asset unit must be under the policy of that script.

### Fixed

- `BuildPlutusTransaction`: a key-credential withdrawal that sorts before a scripted one by hash is refused
  with 400; the scripted withdrawal would otherwise run with the wrong redeemer index.
- `BuildPlutusTransaction`: an inline minting policy that a reference input already carries runs from the
  reference input.

- `EvaluateTransaction`: an Ogmios script failure (code 3010) is a 400 `ODATANO_SCRIPT_VALIDATION_FAILURE`
  with each failing validator (purpose, index, `validationError`, `traces`) instead of a 503; it no longer
  opens the Ogmios circuit breaker.
- Plutus builds: an Ogmios script failure is reported to the caller instead of falling back to local
  execution units ("no Ogmios evaluation is available").
- `EvaluateTransaction`: other Ogmios evaluation failures (3000-3099) are a 400 with their reason; 3003 (node
  still syncing) stays 503.
- `odatano` backend: a remote script failure stays a script validation error.

### Security

- `proxy-addr` 2.0.8 and `http-cache-semantics` 4.3.0 (lockfile).

## [v2.0.0-rc.28] - typed configuration, Koios row types

No schema change.

### Changed

- `cds.requires.odatano-core.backends` accepts a comma-separated string as well as an array
  (same form as `BACKENDS`).
- `cds.requires.odatano-core`: every section (`hsm`, `crawler`, `walletWorker`) is typed; a key the
  loader does not know is a compile error.

### Fixed

- Koios `/pool_info` rows with null `vrf_key_hash`, `block_count` or `reward_addr` (retired pools)
  map to `''` / `0` instead of null in `PoolData`.
- Koios pagination: an anchor block without a height reports the hash and cause instead of a
  generic not-found.

### Internal

- Lint runs at zero warnings; unused `eslint-disable` directives are errors; `local_docs/` is ignored.
- Koios retry helpers are generic with row interfaces per endpoint; `@UI.Hidden` annotations
  unescaped; test file counts in the docs corrected (87 = 69 unit + 18 integration).

## [v2.0.0-rc.27] - mainnet slot times, withdrawals, inputs of other parties

No schema change.

### Added

- `BuildPlutusTransaction`: `withdrawalsJson` (reward-account withdrawals with a staking script inline or by
  reference, redeemer under the Reward purpose, `lovelace` 0 for withdraw-zero oracles; without a script the
  stake key signs; unregistered reward accounts are refused before the build).
- `BuildPlutusTransaction`: `certificatesJson` (stake registration and deregistration of key and script
  credentials; witness-free legacy registration, deposit form with the staking script under the Certifying
  purpose; a credential registered in the transaction is withdrawable in it; deposits balanced).
- `BuildPlutusTransaction`: `forceInputsJson` takes UTxOs of other key addresses; the owner's payment key hash
  must be in `requiredSignersJson`, every unit they bring must be spent by `outputsJson`, never collateral.
- `protectInputsJson` on all four build actions: UTxOs left out of coin selection and collateral.

### Fixed

- Mainnet Shelley start in `GENESIS_INFOS_BY_NETWORK` was 2020-08-03 instead of 2020-07-29T21:44:51Z:
  every mainnet value derived from a slot was five days late (`Blocks.time`, `Transactions.blockTime`,
  `AssetHistory.blockTime` from the crawl, epoch `startTime`/`endTime`, `validityStartMs`/`validityEndMs`
  of built transactions). Preprod and preview were correct.
- Mainnet rows crawled before this release carry the offset: recompute `time`/`blockTime` from `slot`.

### Security

- `axios` 1.20.0, `fast-uri` 3.1.8 (lockfile).

## [v2.0.0-rc.26] - first address read returns the indexed rows

No schema change.

### Fixed

- `GetUTxOsByAddress` and `GetAssetsByAddress`: the first read of an address not indexed yet
  returns its UTxOs / assets (was `[]`, the rows only on the second call).

### Security

- `brace-expansion` 5.0.12 / 1.1.21 (lockfile).

## [v2.0.0-rc.25] - multi-script builds, redeemers, one ledger view per source

Several script inputs per build, redeemers of crawled transactions, the same rows from every source; run `cds deploy` (new `TransactionBuildRedeemers`, `TransactionRedeemers`; asset sums `Decimal(38,0)`).

### Added

- `BuildPlutusTransaction`: several script inputs (inline `validatorScript` or `referenceScript`),
  ordered `outputsJson`, mints, reference/forced inputs, required signers, validity bounds;
  PlutusData also as CBOR (`redeemerCbor`, `datumCbor`, `inlineDatumCbor`).
- `TransactionBuildRedeemers` (execution units per build) and `TransactionRedeemers` (crawled
  redeemers from Ogmios chain-sync, with redeemed input or policy); `redeemers` in the backend service.
- `backfillTransactions(fromSlot, toSlot)`: fills input outpoints, datums, addresses and redeemers of
  crawled transactions and rewrites rows stored in another shape; `getStatus().transactionBackfill`.
- `importUtxoSet { source: "aggregates" }`: rebuilds only the address sums.

### Changed

- Address, account, build and `SetCollateral` reads come from the crawled UTxO set, checked at the
  node by output reference; Ogmios address scans run on a second connection.
- Every source yields the same transaction rows (`ledgerView`): inputs in ledger order, phase-2
  partition applied, no unproduced collateral return.
- Crawler and Postgres: lease renewed with the cursor update, rows sent inline instead of `COPY`.
- PlutusData JSON may nest 64 levels.

### Fixed

- Coin selection skips reference inputs and UTxOs carrying a reference script; collateral and
  `SetCollateral` use one rule (ADA-only, no reference script).
- Builds right after a submit no longer reuse its inputs (pending transactions of this process).
- Min-ADA shortfall is a 400; reference scripts on outputs are `[language, bytes]`; datum-hash outputs build.
- Submit: a node rejection is final and carries the node's reason (Ogmios, Koios).
- Missing input outpoints are `null` (was `""`/`0`); stored transactions carry `spendsCollaterals`.
- `GetNextBlocks` on Postgres and orphaned cursor as 409; Koios asset history, protocol-parameter
  epoch; UTxO set sums overflow and import lock.

## [v2.0.0-rc.24] - another ODATANO as backend

ODATANO can run on another ODATANO (the public API) instead of Blockfrost or Koios; no schema change.

### Added

- Backend `odatano` (`ODATANO_URL`, `ODATANO_API_KEY`; `odatanoUrl`, `odatanoApiKey`): another
  ODATANO instance as backend, by default the public API of the network (mainnet needs the URL).
  Reads, crawler pagination, pool/DRep enumeration, credential UTxOs, script evaluation and
  submit go through it.
- `CardanoBackendService` (`/odata/v4/cardano-backend/`): the provider shape for such callers as
  JSON. Stored blocks and transactions come from the index (without the phase-2 flag), the rest
  from the instance's backends and crawled data; `GetNextBlocks` reports an orphaned cursor with
  `CHAIN_POINT_MISMATCH:`. Agent tokens may call the reads and `EvaluateTransaction`;
  `SubmitTransaction` needs the allow list.
- `npm publish` refuses an uncommitted tree or a HEAD without the `v<version>` tag (`prepublishOnly`).

### Changed

- Script evaluation for Plutus builds uses any evaluating backend (Ogmios, or `odatano`);
  `GetUTxOsByCredential` uses Koios or `odatano`.

## [v2.0.0-rc.23] - the crawled chain as the authority, assets without providers

Published from an uncommitted tree on top of rc.22 (no tag); deprecated in favour of rc.24, which contains it.

### Added

- `crawler.authoritative` (`CRAWLER_AUTHORITATIVE`, off): with a crawl that started at or before
  the first Shelley slot and runs at the tip, a block, transaction, metadata or asset lookup the
  database misses is answered 404 (`not in the crawled chain up to slot …`) instead of asking a
  provider. Without the knob the same applies when no configured backend can serve the lookup
  (Ogmios only: 404 instead of 503).
- Assets from the crawled chain in that mode: `Assets` / `GetAssetInfo` take supply (mints − burns),
  mint count, first mint and the CIP-25 payload (label 721) of the latest mint from `AssetHistory`
  and `TransactionMetadata`; registry fields stay empty. `GetAssetHistory` reads the crawled rows.
- `GetMetadataByTxHash` for a crawled transaction without metadata answers an empty list.

## [v2.0.0-rc.22] - Ogmios 7, epoch snapshots from the node, addresses from the crawled UTxO set

Ogmios 7 support, and epoch snapshots plus address reads without Koios or Blockfrost; additive schema change, no migration.

### Changed

- Crawler epoch snapshots (`crawler.epochSnapshots`) read the node's ledger state through Ogmios
  at the first crawled block of each epoch (`stakePools`, `stakePoolsPerformances`,
  `delegateRepresentatives`, `treasuryAndReserves`) while that block is within the node's last k
  blocks, so an epoch is recorded during a catch-up close to the tip too. Koios remains the
  fallback without Ogmios, still only in the tip's epoch. Ogmios snapshots leave the live `Pools` /
  `Dreps` rows untouched; `liveDelegators` and `blocksEpoch` stay empty, `blocksMinted` is counted
  from crawled blocks when the crawl started at or before Shelley. Active stake of epoch E is the
  live stake the snapshot of E-1 recorded; empty without that snapshot.
- `GetUTxOsByCredential` is served from the crawled UTxO set while it is active and the crawler is
  at the tip: the credential's addresses come from `LedgerAddresses`, their outputs from Ogmios at
  the tip (or the unspent `LedgerUTxOs` without Ogmios). Koios stays the fallback.
- A reorg removes the epoch snapshots taken at rolled-back blocks; the epoch is taken again.
- `PoolData.liveDelegators` may be null; Ogmios `getPool` reports null instead of 0.
- Addresses from the crawled UTxO set while it is active and the crawler is at the tip:
  `Addresses`, `GetAddressByBech32`, `GetAssetsByAddress` and `GetUTxOsByAddress` take the
  outputs from Ogmios at the tip (or the unspent `LedgerUTxOs`), type and stake address decoded
  from the address; an address the set has never seen is an empty address.
- `GetLatestTransactionsByAddress` / `AddressTransactions` from the crawled UTxO set: received
  (`LedgerUTxOs.txHash`) and spent (`spentTxHash`) outputs since the anchor, net amounts per
  transaction. Complete for addresses first seen after the anchor; older addresses ask a
  provider when the crawled history is shorter than `limit`, and keep the crawled rows when no
  provider has address history.
- `Pools.activeStake` / `activeSize` from the Ogmios snapshot of the running epoch when the
  backend reports none; `Accounts.withdrawalsSum` from crawled withdrawals when certificates
  are crawled since Shelley and the backend reports none.
- Chain-sync socket closed by the server: after delivered blocks the crawler reopens chain-sync
  at the cursor; without a delivered block it fetches the next block through the pagination
  backend and hands back to chain-sync (`lastError` names the block). The crawler no longer
  stops at a block the Ogmios server cannot decode.
- `getAddress`, `getAddressUtxos` and `getDrep` ask Ogmios first when it is configured (UTxOs at
  the tip). Ogmios reports the address `type` as `base` / `enterprise` / `pointer` / `reward` /
  `byron`, an address without UTxOs as an empty address instead of 404, and no DRep last
  activity; a DRep the ledger no longer lists is looked up at the providers.
- `@cardano-ogmios/client` 7.0.0; the Docker setup and CI use `cardanosolutions/ogmios:v7.0.0`.
  Ogmios 6.x cannot decode block headers announcing protocol version 12.

### Added

- `EpochLedgerSnapshots`: one row per snapshotted epoch with treasury, reserves, total supply,
  live and active stake, pool and DRep counts, always-abstain / always-no-confidence stake.
- `PoolEpochSnapshots` / `DrepEpochSnapshots`: `source` (`ogmios` | `koios`) and
  `snapshotHash`; DRep rows also `deposit`, `expiresEpoch`, `delegatorCount`.
- `LedgerAddresses.paymentCredential` (+ index), filled on write and, for existing rows and after
  an import, in the background.
- `getStatus().epochSnapshots`: enabled, next source, newest epoch with its source and slot.
- Ogmios `getAddress`: type, script flag and stake address decoded from the address, UTxOs and
  balance from the ledger at the tip.

## [v2.0.0-rc.21] - txSeq keys, ledger lookups and crawled data before the backend

Input/output tables are keyed by chain position; existing databases need `migrate-txseq` once before the first start.

### Breaking

- `TransactionInputs`, `TransactionOutputs`, `TransactionInputAssets` and
  `TransactionOutputAssets` are keyed by `Transactions.txSeq` (`slot * 65536 + txIndex`, new
  column) instead of the transaction hash. Inserts land at the end of the key index instead of at
  random positions, which keeps the crawl rate constant as the tables grow and shrinks their
  indexes by about half.
  - The rows no longer carry `tx_hash` (`input_tx_hash` / `output_tx_hash` on the asset rows).
    The transaction is reached through the `tx` navigation (`tx/hash`, `$expand=tx`), and a
    transaction's rows through `Transactions('<hash>')/inputs` and `/outputs`. Keyed reads use
    `TransactionInputs(txSeq=…,inputIndex=…)`.
  - An existing database needs `migrate-txseq` (image mode) or `scripts/migrate-txseq.mjs` once
    before the first start of this version; the additive schema deployment cannot change the
    keys of tables that hold rows.

### Changed

- `Blocks.slotLeader` is the bech32 pool id of the block producer on every backend. Koios
  (`/block_info` `pool`) and Ogmios chain-sync (blake2b-224 of the issuer key) delivered the
  VRF key and the issuer key before. `scripts/migrate-slot-leader.mjs` turns the old values of
  existing rows into an SQL update (issuer keys derived, VRF keys matched against an Ogmios
  `stakePools` response).
- Plutus spends, `forceInputs` and `referenceInputs` resolve output references outside the
  sender's UTxOs through the node ledger (Ogmios `queryLedgerState/utxo`) when Ogmios is
  configured: one lookup proves existence and spendability. Without Ogmios, or when the
  lookup fails, the producing transaction is fetched as before.
- `CheckSubmissionStatus` and the wallet worker's recovery of an interrupted submit look up the
  transaction in the local index (crawled transactions) before asking a backend.
- While the crawler runs at the tip, `Pools`, `Accounts` and `NetworkInformation` take values
  from crawled data over the backend's:
  - `Pools.blocksEpoch` counts crawled blocks of the current epoch (crawl covering the whole
    epoch); `Pools.blocksMinted` all crawled blocks (crawl starting at or before Shelley).
    New index on `Blocks(slotLeader, slot)`.
  - `Accounts.controlledAmount` = UTxOs under the stake key (`LedgerAccounts`) + reward
    balance, with the crawled UTxO set active.
  - `NetworkInformation.circulatingSupply` = total of `LedgerAddresses`, with the crawled UTxO
    set active.
- Crawled epoch rows carry `blockCount`, `txCount`, `fees`, `firstBlockTime` and
  `lastBlockTime` summed over the crawled blocks when the crawl started before the epoch. An
  Ogmios-only crawl no longer writes zero totals for the current epoch and now writes rows for
  past epochs too (bounds from the slots, `output` / `activeStake` empty).
- `getNetworkInformation` asks the providers first and falls back to Ogmios.

### Added

- Ogmios `getNetworkInformation` from `queryLedgerState/treasuryAndReserves`: treasury,
  reserves, total supply (max − reserves); circulating, locked and stake totals stay `'0'`.
- `Accounts.poolId` / `Accounts.drepId` associations are filled from the backend's delegation.

### Fixed

- `GetLatestBlock` no longer stores the header-only ledger tip Ogmios answers with (size, fees
  and slot leader unknown); it returns the stored row of that hash when there is one instead of
  overwriting it. The crawl removes other rows at a crawled height that no transaction references,
  which also clears a rolled-back tip stored from Blockfrost or Koios.
- `BackendInitError` names the cause (`Failed to initialize backend: ogmios (<reason>)`), and
  `AllBackendsFailedError` lists why backends were skipped when none was called.
- Ogmios `getPool`: `vrfKeyHash` is filled (was always empty); `blocksEpoch` is null instead of 0.
- Ogmios `getAccount`: `poolId` and `drepId` are filled from the reward-account summary
  (were always null); predefined DReps map to `drep_always_abstain` /
  `drep_always_no_confidence`.
- Ogmios UTxOs (`GetUTxOsByAddress`, UTxO-set import) carry the reference-script hash in
  `scriptRef` (was always empty); chain-sync outputs carry `referenceScriptHash`.

## [v2.0.0-rc.20] - certificate backfill over crawled blocks

Certificates and withdrawals can be filled in for blocks crawled before `crawler.certificates` was on.

### Added

- `backfillCertificates(fromSlot, toSlot)` on `CardanoIndexerService` (Admin): a second
  chain-sync stream (Ogmios) over the already crawled range writes `TransactionCertificates`
  and `TransactionWithdrawals` only, keyed as the crawl writes them, so a repeat is idempotent.
  `fromSlot` defaults to the crawl start, `toSlot` to the cursor; `toSlot` may not pass the
  cursor. The stream intersects at the newest crawled block below `fromSlot` (the crawl
  start point when there is none) and ends at the first block past `toSlot`. A block the
  index does not hold is skipped. The crawler may keep running; rows are written per 200
  blocks. Runs detached; `getStatus().certificateBackfill` reports `{status, fromSlot,
  toSlot, atSlot, blocks, certificates, withdrawals, startedAt, finishedAt, error}`,
  process-local (`none` after a restart). One backfill per process at a time.
- `srv/blockchain/crawler/certificate-backfill.ts` (`backfillCertificates`,
  `intersectionBefore`); unit tests for the range, the skipped block, the end condition and
  a stream error.

### Fixed

- Ogmios frame guard: every open chain-sync stream registers its own report callback and
  removes it on close. A second stream no longer replaces the crawler's callback, so an
  unparseable frame still halts the crawler's stream with an error.

## [v2.0.0-rc.19] - crawler-fed ledger state: certificates, outpoints, UTxO set

The crawl now carries certificates, withdrawals, input outpoints and, opt-in, a UTxO set of its own.

### Added

- `crawler.utxoSet` / `CRAWLER_UTXO_SET` (default `false`): the crawl maintains its own UTxO
  set in new non-temporal tables `LedgerUTxOs` (+`LedgerUTxOAssets`), `LedgerAddresses`
  (+`LedgerAddressAssets`), `LedgerAccounts`, exposed read-only on `CardanoODataService`.
  Unspent = `spentTxHash eq null`; running `totalLovelace` / `utxoCount` / asset balances per
  address, `controlledAmount` per stake key. Applied inside the block transaction.
- `importUtxoSet(source, filePath, anchorSlot, anchorHash)` on `CardanoIndexerService`
  (Admin): one-off anchor import, `source: ogmios` at the crawler cursor or `source: file`
  from a `cardano-cli query utxo --whole-utxo` dump (`.json`, or `.ndjson` via
  `jq -c 'to_entries[]'`). Crawler must be paused; cursor must not be past the anchor. Runs
  detached; `getStatus().utxoSet` reports `{enabled, status, anchorSlot, anchorHash,
  importedAt, error}`. Anchor and status persist in `CardanoSyncState.utxoSet*`.
- Only blocks after the anchor are applied; a reorg after it drops what the rolled-back
  blocks created, reopens what they spent and recounts the touched addresses; a reorg
  before it marks the set `invalid` (re-import). Without an active anchor the knob is inert
  and the crawler logs an error at start.
- Safety: the import holds the cursor lease for its duration and re-takes it inside every
  write transaction (crawler start and a second import are refused cluster-wide, a
  takeover aborts before the next commit and writes nothing further); the anchor is
  verified against the crawler cursor before the first apply (covers the configured start
  block); `CardanoSyncState.utxoAppliedSlot` tracks ledger progress, a reorg moves it back
  with the cursor and a cursor ahead of it invalidates the set at start; cardano-cli dumps
  are parsed losslessly (`parseJsonLossless`); the Ogmios whole-set query runs on its own
  WebSocket connection so live queries stay at the tip.
- Koios `/tx_info` mapper now carries `valid_contract`, `collateral_inputs`,
  `collateral_output` and `reference_inputs` (`spendsCollaterals`, `isCollateral`,
  `isReference`), so the collateral-fee, mint-delta and ledger paths are exact on Koios too.
  Certificates/withdrawals are requested from Koios only while `crawler.certificates` is on
  (`PaginatingBackend.configureCrawl`).
- Import lease read-back no longer requires `desiredRunning` (the cluster is paused during
  an import); a ledger invalidation decided inside a block transaction takes effect in
  memory only after that transaction committed; the reorg undo and the progress-marker
  reset run from the persisted set state, also in a process with the mode off.
- Known limitation (documented, pre-existing): `@cap-js/sqlite` stores every `Decimal` as
  a double, so amounts above 2^53 lovelace are rounded on SQLite in all tables; exact on
  PostgreSQL and HANA.
- `decodeShelleyAddress()` in `srv/utils/mappers.ts` (type, script flag, stake address from
  the address bytes); `LedgerStateBackend` (`queryUtxoSetAt`) on the Ogmios backend; five
  new secondary indexes on the ledger tables.

- `TransactionInputs.spentTxHash` / `spentOutputIndex`: the consumed outpoint on every
  input row, all paths, no knob. Null on rows written before this version.
- `TransactionCertificates` (key `tx, certIndex, kind`; `stakeAddress`, `poolId`, `drepId`,
  `deposit`, `epoch`) and `TransactionWithdrawals` (key `tx, stakeAddress`; `lovelace`),
  exposed read-only on `CardanoODataService`, compositions on `Transactions`.
- `crawler.certificates` / `CRAWLER_CERTIFICATES` (default `false`): writes both tables per
  block in the block transaction. Ogmios chain-sync and Koios `/tx_info` (`_certs`,
  `_withdrawals` on the batch call); Blockfrost reports none and the indexer warns once.
- Certificate kinds normalized across sources (`stake_registration`, `pool_delegation`,
  `vote_delegation`, `pool_retirement`, `drep_registration`, …); a Conway stake+vote
  delegation is two rows with one `certIndex`; unknown types keep the raw source name.
- `credentialToStakeAddress()` / `credentialToDrepId()` in `srv/utils/mappers.ts` for the
  bare Ogmios credentials.
- Reorg deletes the new rows with their transactions; five new secondary indexes
  (`spentTxHash, spentOutputIndex`; certificate `stakeAddress`, `poolId`, `drepId`;
  withdrawal `stakeAddress`).

## [v2.0.0-rc.18] - start-up fixes reach the standalone server

### Fixed

- `installPostgresOrderNulls()` and `ensureDbIndexes()` run in
  `initializeAppContext`, shared by the plugin path and the standalone served
  hook. rc.16 / rc.17 called them from `initializeFromConfig` only, so the
  standalone server (`cds serve`, the container image) never ran them.
- Standalone on Postgres: `$top` reads render `ORDER BY … ASC` and use the
  rc.16 indexes; start log shows `PgOrderNulls` and `18 indexes ensured`.
- No schema change, no new index, no config change.

## [v2.0.0-rc.17] - ORDER BY without NULLS on Postgres

### Fixed

- `$top` / `$orderby` reads on PostgreSQL use the indexes again. `@cap-js/postgres`
  renders every ordering term as `ASC NULLS FIRST` / `DESC NULLS LAST`, the opposite
  of a btree index, so every `$top` read sorted the whole table (`Blocks?$top=1`:
  0.8 to 7.6 s over 2M rows).
- `srv/utils/pg-order-nulls.ts` wraps the renderer's `_orderBy` once at start
  (`installPostgresOrderNulls`) and drops the clause for `key`, `not null` and
  temporal `validFrom` columns. Nullable columns and an explicit `nulls` keep it;
  the nullable `height` still needs its rc.16 `DESC NULLS LAST` index.
- A Postgres deployment whose driver no longer exposes the hook logs a warning
  and runs as before.
- No schema change, no new index. Rendered through the real driver in the unit test.

## [v2.0.0-rc.16] - secondary indexes

### Fixed

- The reads no longer scan their tables. `cds deploy` creates primary keys
  only, and the temporal entities (Assets, Pools, Accounts, Addresses,
  AddressUTxOs, AddressAssets, UTxOAssets, Dreps) carry `validFrom` FIRST in
  their key, so every lookup by unit, poolId, stakeAddress or address read the
  whole table; Blocks by height, slot and epoch, Transactions by block and
  height, TransactionMetadata by tx and AssetHistory by tx (crawler rollback)
  had no index at all. On the hosted preprod box (930k blocks, 1.4M
  transactions, 521k metadata rows) that was 200 ms for the latest block,
  1.0 s for `GetMetadataByTxHash`, 78 ms for `GetAssetInfo`, 168 ms for a
  block by height, 767 ms for one rollback lookup; with the indexes 0.2 ms
  each, the latest block through the OData layer 10 ms instead of 156.
- The buffered usage counters of rc.15: the flush timer no longer runs under
  the unit-test mode override (it raced the explicit flush of the test on a
  slow full-suite run), and a flush without a database service keeps its
  deltas instead of failing them one by one.
- `$orderby=height desc` on Blocks is rendered as `ORDER BY height DESC NULLS
  LAST`, which a plain index cannot serve backwards (still a 200 ms sort with
  the plain index in place). Blocks carry a second index `(height DESC NULLS
  LAST)` on PostgreSQL / HANA (`height DESC` on SQLite) for exactly that
  shape; the plain one stays for ascending order and equality.

### Changed

- The transport lane caches a resolved token (the grant row) for
  `AGENT_TOKEN_CACHE_MS` (`agentGrants.tokenCacheMs`, default 10 s, 0 = off)
  instead of one SELECT per request. Only positive results are cached, so an
  unknown, revoked or just-rotated token is never remembered; `validUntil`
  is checked per request against the cached row; the budget and usage
  counters never read the cached row for admission (their UPDATEs are
  conditional on the database). Revoke, rotate and update drop the entry on
  this process at once (a lookup in flight during the change does not
  re-cache its row); another replica honours them when its entry expires,
  at most 10 s later. Seconds, not minutes, on purpose.

### Added

- `srv/utils/db-indexes.ts`: the list (`DB_INDEXES`, 18 entries) and
  `ensureDbIndexes()`, run at every start from `initializeFromConfig` with
  `CREATE INDEX IF NOT EXISTS` (idempotent, plain SQL for SQLite and
  PostgreSQL, identifiers unquoted so Postgres folds them like the tables;
  a failing statement is logged and skipped; HANA is skipped altogether, its
  CREATE INDEX has no IF NOT EXISTS and the column store needs none). The
  agent token lane's lookup by `tokenHash` is on the list too.

### Notes

- No schema change for `cds deploy`. A plain CREATE INDEX locks the table
  against writes while it builds, so on a large live PostgreSQL create the
  set once beforehand with CONCURRENTLY under the same names; the start is
  then a no-op. On the hosted box the build took 1 to 7 s per index, 230 MB in
  all.

## [v2.0.0-rc.15] - buffered grant usage counters

### Changed

- The agent grant hook no longer writes the usage counter per request on
  PostgreSQL and HANA. Every admitted call was `calls + 1` on the row
  (grant, day, service, action), awaited before the handler ran, so all calls
  of one grant and action queued on that row's lock: 100 parallel reads
  through the gateway on one grant landed at 30 to 50 calls per second on
  the hosted preprod box while the reads themselves took milliseconds. The
  deltas are now summed in memory and written by one timer per second, one
  UPDATE (or INSERT) per touched key; a refund of a refused request goes to
  the same key. `GetGrantUsage` flushes the buffer before it reads, so its
  answer stays exact; a crash loses at most one second of counters, which is
  accounting, not admission. The daily budget (`maxJobsPerDay`) is untouched:
  its conditional UPDATE is the admission itself and stays synchronous.
- SQLite keeps the awaited per-request write: a timer writing on a second
  connection while a request transaction is open is the WAL snapshot race
  (`SQLITE_BUSY_SNAPSHOT`) this hook must never cause. A request inside its
  own changeset transaction keeps it on every database (its rollback is the
  refund).

### Added

- `flushGrantUsage()` and `pendingGrantUsageKeys()` in `srv/utils/agent-grants`
  (the flush also runs on `cds.on('shutdown')`).

### Notes

- No schema change, no migration. One replica per database is assumed for the
  buffer, as it already is for the rate limiters.

## [v2.0.0-rc.14] - crawler source recovery

### Fixed

- The crawler no longer stays on pagination for the rest of the process when
  no chain-sync backend was usable at start. On a box that restarts node and
  ODATANO together the node replays its ledger for minutes while ODATANO is
  up in seconds, so Ogmios refused its init and the crawl degraded to
  Blockfrost/Koios pagination — some fifty times slower — without ever looking
  back. With `source: auto` the crawler now retries the chain-sync backend
  every 30 seconds while on pagination — on its own timer, so neither an
  idle poll interval nor a slow batch delays the retry — and hands over as
  soon as it is usable: a pending poll sleep is cut short, a block in flight
  is completed first, and the rest of the batch is streamed instead.
- `blocksEpoch` is `null` instead of `0` on rows filled from Koios, which has
  no per-epoch block count. A consumer can now tell "unknown" from a real
  zero; Blockfrost rows are unchanged.
- `liveSaturation` widened from `Decimal(5, 4)` to `Decimal(9, 4)` on `Pools`
  and `PoolEpochSnapshots`. The value is a fraction, and on a test network a
  single pool can hold several times the saturation point: the first preprod
  snapshot already had a pool at 7.6 against a ceiling of 9.9999, and one pool
  past it fails the whole epoch's snapshot.

### Added

- `getStatus()` on `CardanoIndexerService` reports `source` — `chain-sync` or
  `pagination` for the crawler in this process, `null` when this instance is
  not the one crawling. A crawl degraded to pagination still advances the
  cursor, so this is how monitoring tells the two apart.

### Notes

- Schema change (column widening): a deployment coming from rc.13 needs a
  schema update (`cds deploy`).

## [v2.0.0-rc.13] - pool saturation unit

### Fixed

- Koios reports `live_saturation` in percent, Blockfrost as a fraction, and both
  values were passed through unchanged into a `Decimal(5, 4)` column. Every pool
  at or above 10 % saturation overflowed the column, and because a snapshot
  writes all pools in one statement, `CRAWLER_EPOCH_SNAPSHOTS` never wrote a
  single row on a Koios backend — it retried every 30 seconds instead. The Koios
  mapper now converts to the fraction the model expects (75.42 % -> 0.7542),
  which also corrects `Pools.liveSaturation` on the lazy read path.

### Notes

- `Pools` rows written from Koios before this release hold percent values until
  their temporal slice expires and is re-read. `PoolEpochSnapshots` was empty on
  those deployments, so nothing has to be corrected there.

## [v2.0.0-rc.12] - crawler coverage for analytics

### Added

- The crawler now fills the tables analytics needs, not only blocks and
  transactions:
  - `AssetHistory` — every mint and burn of the crawled range, taken from the
    ledger's mint field (Ogmios, Koios) or the output-minus-input delta
    (Blockfrost). On by default, no provider call (`CRAWLER_ASSET_HISTORY`).
  - `Assets` — one row per native-asset unit seen, derived from the unit itself:
    policyId, assetNameHex, decoded name, CIP-14 fingerprint. Supply and
    registry data are still filled in by the lazy path on first read. On by
    default, no provider call (`CRAWLER_ASSET_CATALOGUE=bare`); `enrich`
    resolves the registry in the background.
  - `PoolEpochSnapshots` / `DrepEpochSnapshots` — new read-only entities, one
    dated observation per pool and DRep per epoch, so stake and governance read
    as a time series instead of current state. Taken only while the crawl is at
    the chain tip, because the enumerating providers report the set as it is now
    and take no epoch parameter. Off by default (`CRAWLER_EPOCH_SNAPSHOTS`),
    requires Koios.
- `EnumeratingBackend` capability (full pool/DRep listing), implemented by Koios.

### Fixed

- Blockfrost inputs now carry `isCollateral` / `isReference`. The mapper filled
  two field names nothing reads, so a reference input was indistinguishable from
  a consumed one and `TransactionInputs.isReference` was always false.
- A phase-2 failure fetched through Blockfrost now reports the collateral the
  ledger charged as its fee, not the declared fee that was never collected —
  the correction the chain-sync path has had since rc.11.

### Notes

- Ranges crawled by an earlier build keep their empty `AssetHistory` and
  `Assets` tables until they are crawled again. `CRAWLER_ASSET_CATALOGUE=off`
  with `CRAWLER_ASSET_HISTORY=false` restores rc.11 behaviour.

## [v2.0.0-rc.11] - phase-2 fees, over-deep chain-sync frames

### Fixed

- Phase-2-invalid transactions carried the fee declared in the transaction body.
  The ledger charges the collateral instead, so `Transactions.fee` and the
  derived `Blocks.fees` understated every failed script transaction — 127 of
  them over a preprod backfill from 2026-01-01, 287 185 600 lovelace, and the
  only divergence in an otherwise byte-identical comparison against
  cardano-db-sync. `mapOgmiosTx` now takes the body's `total_collateral` where
  it declares one, and `CardanoIndexer.applyCollateralFees()` derives the rest
  from the resolved collateral inputs minus the collateral return. A collateral
  input that cannot be resolved (produced before the crawl start) keeps the
  declared fee and is logged, rather than summing short. Only the Ogmios
  chain-sync path was affected; Blockfrost and Koios pass through untouched.
- A chain-sync frame nested deeper than the client's parser can handle no longer
  ends the process. `@cardano-ogmios/client` parses every frame with a recursive
  descent parser plus an equally recursive `sanitize`; preprod block 5183974
  carries a native script nested 10 774 levels deep (205 kB as JSON), and the
  `RangeError` surfaced as an unhandled rejection from a socket handler nobody
  awaits — the server died, Docker restarted it, the crawler hit the same block
  again, 53 times in seven minutes, and `lastError` stayed empty throughout. The
  frame guard wraps `safeJSON.parse`: the fast path is unchanged, an overflowing
  frame has integers beyond 2^53 rewritten as strings and is parsed with V8's
  iterative `JSON.parse`, and the guard never throws. A frame that survives
  neither parser becomes a `ChainSyncFrameError` naming the block; with
  `source: 'auto'` the crawler fetches that block through the paginating backend
  and resumes chain-sync instead of halting. It still halts under
  `source: 'ogmios'`, without a paginating backend, or when the frame named no
  block.

### Notes

- Transactions indexed by an earlier build keep the declared fee; only blocks
  crawled from this version on carry the collateral. Re-crawl the affected
  blocks, or correct the rows in place — a phase-2 failure is the only
  transaction the crawler stores without a regular input, which identifies the
  set without consulting another indexer.

## [v2.0.0-rc.10] - PostgreSQL hardening

### Fixed

- PostgreSQL: asset names containing a NUL byte or invalid UTF-8 halted the
  crawler ("unsupported Unicode escape sequence"). `decodeAssetName()` now
  returns the hex form for such names (`assetNameHex` was always exact), and a
  db-level sanitizer strips U+0000 from every row this plugin writes — crawler
  and lazy paths alike.
- PostgreSQL: metadata labels >= 2^63 overflowed the int64 key
  `TransactionMetadata.id` and halted the crawler. Labels now map into int64
  exactly (two's complement, exact beyond 2^53); `label` keeps the original
  text. Non-numeric labels are skipped with a warning instead of producing an
  invalid key.
- Crawler restart loop: a block whose persist keeps failing no longer restarts
  the crawler every 5 s. The standby delay backs off (5 s → 5 min) after a local
  failure, and a block that PostgreSQL/HANA/SQLite deterministically rejects
  5 restarts in a row latches the crawler off with `lastError = "poison block
  …"`; `resumeCrawler()` continues once the cause is fixed. Transient failures
  (DB outage, timeouts) never latch.

### Notes

- Metadata rows for labels above 2^53 indexed by an earlier rc build carry a
  rounded `id`; re-indexing such a transaction writes the exact key beside it.
  Delete those rows before re-crawling if you need a clean table (they are
  rare: standard labels are far below 2^53).

## [v2.0.0-rc.1 to rc.9] - CAP 10, chain crawler / pre-sync, wallet worker

### Added (rc.9)

- PostgreSQL in the image: `ODATANO_DB_URL=postgres://user:pw@host:5432/db`
  (`sslmode=disable|require|verify-full`) selects `@cap-js/postgres`; the
  entrypoint waits for the listener and deploys the schema on every boot
  (CAP's additive evolution; `ODATANO_DB_DEPLOY=never` skips it). Without a
  URL the image stays on SQLite at `ODATANO_DB_PATH` (default
  `/data/db.sqlite`, seeded on the first boot). `migrate` mode copies a
  SQLite file into a freshly deployed PostgreSQL through CAP
  (`docker compose run --rm --no-deps odatano migrate --from /data/db.sqlite`;
  `scripts/migrate-sqlite-to-postgres.mjs`, row counts verified). The
  mapping is pinned in `test/unit/docker-cds-config.test.ts`.

### Changed (rc.8)

- Transport auth moves to `@odatano/cap-auth`. With agent grants enabled the
  plugin sets `cds.requires.auth.impl` to that package (a host's own impl is
  kept as its `delegateImpl`) and registers the `x-agent-token` lane from
  `srv/utils/agent-token-auth.ts`; the package runs its basic lane
  (timing-safe compare, failure throttle), the registered lanes, then CAP's
  own strategy for `kind`, and sends no terminal 401 of its own. The lane
  registry, delegate loader and `agentGrantsDelegate*` options leave this
  package; `registerTransportLane` and the lane types are re-exported from
  `@odatano/cap-auth`. The contract table runs against the real server
  (`test/integration/transport-auth-contract.test.ts`).
- The Docker image runs `NODE_ENV=production` with HTTP basic auth
  (`ODATANO_HTTP_PASSWORD`, `ODATANO_HTTP_USER` default `odatano`,
  `ODATANO_HTTP_ROLES` default `Admin`, `ODATANO_AUTH=dummy` for local
  testing) through `docker/cds-config.mjs` and `docker/entrypoint.sh` (node
  as PID 1). `getLiveness()` and `VerifyDataSignature` stay anonymous;
  everything else challenges. The compose file no longer sets
  `CDS_REQUIRES_AUTH=mocked`.

### Fixed (rc.8)

- `getLiveness()` and `VerifyDataSignature` were anonymous only under
  `NODE_ENV=development`. CAP treats a service WITHOUT a service-level
  `@requires` as `authenticated-user` in production before it looks at the
  operation, so the rc.7 element-level layout still answered 401 to anonymous
  probes on a production container (the hosted odatano-preprod runs in
  development mode, which is why it worked there). Both services now carry
  `@requires: 'any'` at the service level; every element keeps its own
  requirement, nothing else changes for callers. The model test pins it.

### Fixed (rc.7)

- **`getLiveness()` and `VerifyDataSignature` answered 401 under basic/XSUAA
  auth.** CAP checks a service-level `@requires` before the operation's own
  annotation, so an operation's `@requires: 'any'` never applied: the rc.6
  Docker `HEALTHCHECK` flagged the container unhealthy, and the anonymous
  CIP-30 verify behind wallet login only ever worked under mocked auth.
  `CardanoIndexerService` and `CardanoSignService` now carry the
  `authenticated-user` requirement on each entity and operation instead of on
  the service (pause/resume stay Admin, HSM actions keep `hsm.requiresRole`);
  auto-exposed entities remain unreachable directly (405) and guarded via
  navigation. Nothing else changes for callers.
- **SQLite busy timeout.** `cds.requires.db.client.timeout = 5000` (node:sqlite
  `DatabaseSync` option): a second connection on the same file — the previous
  test file's process still winding down, a detached write — now waits up to
  5 s instead of failing at once with `database is locked`.

### Added (rc.6) — agent-grant lifecycle, Ogmios DRep

- **Agent grants: rotate, update and usage history; grant admin rate limit
  configurable; unauthenticated liveness.** `CardanoAgentService` gains
  `RotateAgentGrantToken` (fresh token, old one unknown from the next request),
  `UpdateAgentGrant` (label, allow list, job kinds, daily budget, expiry;
  absent = untouched, explicit `null` = cleared; wallet binding immutable;
  `409 GRANT_REVOKED` on a revoked grant) and `GetGrantUsage(grantId, since,
  until)` (admitted calls per service and action over up to 366 days, from the
  new `CardanoAgentGrantUsage` counters — run `cds deploy`). Semantics match
  the gateway's peer services, so one client drives them all.
  `AGENT_GRANT_ADMIN_RATE_LIMIT` / `agentGrants.adminRateLimit` (default
  10/h per principal) now covers all four administration actions.
  `CardanoIndexerService.getLiveness()` answers without credentials
  (`@requires: 'any'`); the Docker `HEALTHCHECK` and compose probe use it.
- **DRep lookup via Ogmios.** `OgmiosBackend.getDrep` now queries the live
  ledger state (`queryLedgerState/delegateRepresentatives`, Ogmios ≥ 6.4)
  instead of declaring the method unsupported, so `GetDRepById` works on an
  Ogmios-only setup. Routing is unchanged (Blockfrost/Koios first). Ogmios only
  lists registered DReps: a retired DRep is a 404 there, `expired` is derived
  from the mandate epoch, `lastActiveEpoch` is 0.

### Added (rc.5) — agent grants

- **`CardanoAgentService`** (`/odata/v4/cardano-agent/`): scoped, budgeted bearer
  tokens for agents. `CreateAgentGrant` /
  `RevokeAgentGrant` are Admin-only; the token `odat_…` is returned once and
  stored as SHA-256. `AgentGrants` (Admin; a token sees its own row) and
  `GetGrantStatus()` (token self-service: allow list, wallet, remaining budget,
  expiry). New table `CardanoAgentGrants`.
- **Token principal.** A request with `x-agent-token` runs as `agent:<grantId>`
  with the single role `agent-grant`, never as the operator, so every
  `@requires: 'Admin'` surface refuses it. Reads and compute-only actions are
  always allowed; allow-listed actions (`Build*`, `SetCollateral`,
  `CreateSigningRequest`, `VerifySignature`, `Submit*`, `CheckSubmissionStatus`,
  `SubmitWalletJob`, `CancelJob`) cost one budget unit per UTC day; everything
  else is 403. Wallet jobs are pinned to the grant's wallet (`walletId`
  injected, `allowedJobKinds` narrowed) and scoped to the grant through
  `createdBy = agent:<grantId>`.
- **Transport lane** (`srv/utils/agent-token-auth.ts`), installed as
  `cds.requires.auth.impl` by `activateAgentGrants()` — called from the plugin
  (consumer apps) and from `srv/server.ts` (standalone `cds serve`) — when
  `cds.requires.odatano-core.agentGrants.enabled` / `AGENT_GRANTS_ENABLED=true`
  is set: admits the token header on the six service paths (unknown 401,
  expired 410, 20 failed attempts per client per 15 min → 429) and delegates
  every other request to the CAP strategy configured before
  (`agentGrants.delegate`, default: the configured `auth.kind`). Off by default:
  no behaviour change for existing consumers.
- **Public API** for other packages: `issueAgentGrant()`, `revokeAgentGrantById()`,
  `registerTransportLane()` (the seams `@odatano/x402` uses to sell grants and
  add its payment lane), plus `hashAgentToken`, `AGENT_TOKEN_HEADER`,
  `AGENT_ALLOWLISTABLE_ACTIONS`, `AGENT_ALWAYS_ALLOWED_EVENTS`.
- Tests: `test/unit/agent-grants.test.ts`, `test/unit/agent-token-auth.test.ts`,
  `test/integration/agent-grants.test.ts`. Verified live on the hosted preprod
  instance (Ogmios backend): 36 end-to-end checks — issue, self-service status,
  free reads, Admin gates, allow list, budget with refund and 429, revoke.

### Fixed (rc.5)

- **Dockerfile compiled into `dist/` but served from `srv/`.** `RUN npm run build`
  emitted to `dist/` (tsconfig.json), while `cds serve srv` resolves each
  service's `@impl` as `srv/<name>.js` and the runtime image has no TypeScript
  loader. The image only ever worked because stale in-place `.js` twins from a
  previous `build:plugin` sat in the build context; a clean checkout produced a
  container that crashed with `Cannot find module '/app/srv/…-service'`. Now
  `RUN npm run build:plugin` (in place, `tsconfig.build.json`).
- **Polling could confirm a rolled-back transaction (wallet worker).** Once a
  tx had been found at some height, the confirmation tracker stopped looking
  it up and confirmed on the tip alone; without the crawler there is no reorg
  signal, so a tx found at height 100, rolled back, with the tip reaching 102
  became `confirmed` at depth 3. The polling path now re-reads the tx before
  confirming any inclusion not seen in the current round: gone → the
  confirmation point is cleared (same-CBOR re-submit as after a crawler reorg)
  and the tip is re-learned; moved → re-anchored at the new height and judged
  there.
- **Repeated state transitions reported success (wallet worker).** The
  guarded transition ignored the UPDATE's affected rows and only checked the
  row's status afterwards, so `markConfirmed` twice returned `true` twice and
  two trackers bumped `jobsConfirmed` to 2 for one job. Transitions now report
  whether THIS call moved the row; the confirmation tracker emits the terminal
  event and the stats bump only from the winner.
- **Job deduplication crossed principal boundaries (wallet worker).** The
  idempotency claim was (walletId, kind, key) regardless of who submitted, so
  a second agent grant using `order-1` on the same wallet received the first
  agent's job id as a "deduplicated" success and never got its own job. The
  stored claim (`dedupKey`) is now scoped to the submitting principal
  (`dedupKeyFor(createdBy, key)`: a hash of owner + key, plain key for an
  owner-less caller); the caller-visible `idempotencyKey` is unchanged. Rows
  written before this change keep their plain claim; a retry by an owned
  principal creates a fresh job for them.
- **Enabling agent grants discarded a host's own `auth.impl`.** Activation
  replaced `cds.requires.auth.impl` and the lane then delegated to CAP's
  built-in strategy for `kind`, so a custom gate (a consumer's own auth
  middleware) stopped running for every non-token request, on every path. The
  original impl is now kept as `agentGrantsDelegateImpl` and resolved like CAP
  resolves it (relative to `cds.root`); the lane only adds the token path in
  front of it. `agentGrants.delegate` accepts `custom` for that case and
  defaults to it when a custom impl is configured.
- **Budgeted actions deadlocked inside a `$batch` changeset.** The hook charged
  the daily budget on a detached connection while the changeset's open
  transaction held SQLite's single pooled connection: two `SubmitWalletJob`
  parts in one atomicity group never returned. The hook now detects an
  already-begun request transaction (`ready`/`dbc` on `cds.tx(req)`) and
  charges on it; the changeset's rollback is then the refund. Plain requests
  keep the detached charge (spend sticks, no lock across backend calls).
- **A late refund reduced the wrong day's budget.** The refund selected the
  window by the current date; a request charged at 23:59 and refused after
  midnight gave its unit to the new day. `consumeDailyBudget` now returns the
  charged window and the refund names it.
- **Agent-grant hook wrote `lastUsedAt` fire-and-forget**, racing the request's
  own transaction: on SQLite in WAL mode the handler's first UPSERT then failed
  with `database is locked` (`SQLITE_BUSY_SNAPSHOT`), a 500 seen live on the
  second build within a minute. Every write the hook makes is now awaited before
  the handler runs; the budget refund on a refused request is deferred off the
  failing request's tick.

> Shipping first as **v2.0.0-rc.1**, published to npm as `latest` (14-08-2026) —
> a plain `npm i @odatano/core` installs the RC. `^2.0.0` does not match a
> pre-release, so pin `@odatano/core@2.0.0-rc.5` in `package.json`; consumers
> that need to stay on the 1.x line pin `@odatano/core@^1.11.0`.
>
> **v2.0.0-rc.2** (15-08-2026): keyed reads honour `$expand`/`$select`,
> `cds watch` startup fix. **v2.0.0-rc.3** (16-08-2026): keyed reads no longer
> answer with a row the query excludes. See *Fixed* below — no schema change,
> no `cds deploy` needed when coming from rc.1 or rc.2.
> **v2.0.0-rc.4** (20-08-2026): multi-policy mints (per-action
> `mintingPolicyScript` + `redeemerJson` in `mintActionsJson`) and
> `extraOutputsJson` on `BuildMintTransaction`. Additive; no schema change,
> no `cds deploy` needed when coming from rc.1-rc.3.
> **v2.0.0-rc.5** (07-09-2026): agent grants (`CardanoAgentService`, scoped
> bearer tokens for agents, off by default) and wallet-worker fixes. Adds the
> `CardanoAgentGrants` table: run `cds deploy` once when coming from rc.1-rc.4.

### ⚠ Breaking

- **SAP CAP 10** — peer dependency is now `@sap/cds >=10` (was `^9`). Consumer projects on CAP 9 must upgrade before adopting `@odatano/core@2`.
- **Node.js >= 22.5** — required by `@cap-js/sqlite` v3 (`node:sqlite` floor).
- **Numeric OData fields serialize as strings** — CAP 10 renders `Decimal`, `Int64` and `$count` values as JSON strings. API clients that parse these fields as JSON numbers must be adapted.
- **XSUAA role separation** — the `$XSAPPNAME.Admin` scope (crawler/worker control) is no longer part of the `CardanoUser` role template or the app authorities; assign the new `CardanoAdmin` template explicitly. Existing `CardanoUser` role collections lose crawler/worker control on redeploy (intentional least-privilege fix).
- **Database redeploy required** — 2.0 adds five tables (`CardanoSyncState`, `CardanoReorgLog`, `CardanoWorkerWallets`, `CardanoWalletJobs`, `CardanoAgentGrants` — the last one since rc.5) plus a `dedupKey` column and its unique constraint on the jobs table. Consumers upgrading from 1.x must run `cds deploy`; without it the new services answer `no such table` and `getStatus`/`GetWorkerStatus` return 500. (Verified against a real 1.10 consumer project.)

### Added

- **Chain crawler / pre-sync (opt-in)** — `CRAWLER_ENABLED` / `cds.requires.odatano-core.crawler`: streams the chain forward from a configured start block into `Blocks`/`Transactions` (+inputs/outputs/assets/metadata) so queries hit local data instead of a backend per request. Ogmios chain-sync (native rollForward/rollBackward) with Blockfrost/Koios pagination fallback, parent-hash reorg recovery, cursor (`CardanoSyncState`) + audit log (`CardanoReorgLog`), cluster-safe via DB lease. New **CardanoIndexerService** (`/odata/v4/cardano-indexer/`): SyncState + ReorgLog (read-only), `getStatus` / `pauseCrawler` / `resumeCrawler` (Admin).
- **Wallet worker (opt-in)** — `WALLET_WORKER_ENABLED` / `cds.requires.odatano-core.walletWorker`: asynchronous per-wallet transaction queue (build → sign → submit → confirm) with software/HSM signers, idempotency keys, exponential retry, per-wallet DB leases (multi-instance safe), and a confirmation tracker (crawler hook or polling) with rollback re-submit of the SAME signed CBOR. New **CardanoWorkerService** (`/odata/v4/cardano-worker/`): `SubmitWalletJob` / `CancelJob` / `GetJobStatus` / `GetWorkerStatus` / `PauseWorker` / `ResumeWorker`.
- **CAP events on both v2.0 services** — consumers can subscribe instead of polling.
  `CardanoIndexerService` publishes `blockIndexed` (hash, slot, height, txHashes, tip) and `reorg`
  (forkSlot, forkHeight, blocksRolledBack); `CardanoWorkerService` publishes the terminal
  `jobConfirmed` and `jobFailed` (jobId, walletId, kind, txHash, + errorCode/errorMessage).
  ODATANO runs in the consumer's process as a plugin, so this needs no broker and no
  `cds.requires.messaging`; configuring one later routes the same emits through it. All emits
  happen AFTER the corresponding commit, are fire-and-forget, and swallow subscriber failures so a
  broken observer cannot stall the crawler or a wallet job. Events are absent from `$metadata`
  (OData V4 has no event concept), so the change is additive for existing HTTP clients.
- **KoiosBackend.getDrep** with the new Koios schema.
- **Multi-policy mints** (rc.4) — `mintActionsJson` entries accept optional per-action `mintingPolicyScript` (CBOR hex, pre-applied) and `redeemerJson` (JSON-encoded PlutusData string); absent fields fall back to the top-level policy/redeemer. A bare asset name expands under the action's own policy id, and a full unit must carry it. Actions resolving to the same policy must carry the same redeemer. Applies to `BuildMintTransaction`, the combined spend+mint flow of `BuildPlutusSpendTransaction`, and the wallet-worker lane; per-action redeemers get `__INPUT_IDX__` placeholder resolution.
- **`extraOutputsJson` on `BuildMintTransaction`** (rc.4) — same entry shape as on `BuildPlutusSpendTransaction` (`address`, `lovelaceAmount`, `assets`, `inlineDatumJson`, `referenceScriptHex`, max 32, per-entry min-ADA check). When present, the extra outputs carry the minted assets and the primary recipient output stays ADA(+datum)-only; coin selection requests the extra outputs' lovelace plus, per asset unit, the output demand the transaction's own mints do not cover.

### Changed

- **Test suite migrated from Jest to Vitest 4** (unit + integration projects, coverage via `@vitest/coverage-v8`). 1983 tests across 62 files (46 unit + 16 integration).
- **Integration suites for both v2.0 subsystems** — `test/integration/wallet-worker.test.ts` (real CAP + real SQLite, backends stubbed: guards the deployed `UNIQUE(walletId, kind, dedupKey)`, real transactions and the OData layer; needs no network or funds) and `test/integration/crawler.test.ts` (real Ogmios: contiguous ingest, recovery from a fork staged while the crawler was down, `getStatus`; self-skips when Ogmios is unreachable or behind the tip, so it runs in both CI lanes).
- **HarmonicLabs stack bumped**: `buildooor` 0.2.9, `cardano-ledger-ts` ^0.5.6, `cardano-costmodels-ts` ~1.6.1 (Plutus V3 cost model at `N_COST_MODEL_PLUTUS_V3` = 350, post-Plomin²).
- **Vendored patches removed** — upstream releases contain both fixes: `keep-relevant.ts` (buildooor keepRelevant) and `auxiliary-data-patch.ts` (ledger-ts Conway tag-259 AuxiliaryData decode).
- Dependency security pass: `axios` ^1.17.1, `fast-uri` ^3.1.5, approuter `body-parser` override — `npm audit` clean (prod + dev).

### Fixed

- **Keyed reads no longer answer with a row the query excludes.** A keyed read whose query legitimately matched nothing — a composite key whose second value does not match (`TransactionMetadata(id=721,tx_hash='…')` for a label the transaction does not carry), or a `$filter` that excludes the row — fell back to the row found for the entity's main key and returned it with a 200. Such requests now return 404. Affects all keyed reads of `Blocks`, `Epochs`, `Pools`, `Accounts`, `Dreps`, `Assets`, `Addresses`, `Transactions` and `TransactionMetadata`.
- **Keyed reads honour `$expand` / `$select`.** `GET Transactions('<hash>')?$expand=inputs,outputs` (and every other keyed read of `Blocks`, `Epochs`, `Pools`, `Accounts`, `Dreps`, `Assets`, `Addresses`, `Transactions`, `TransactionMetadata`) returned the bare row and dropped the query options; only the collection form honoured them. Keyed reads now index on a miss and then run the client's own query, so they behave exactly like the collection form. For temporal entities the handler widens the request's validity window before its first DB statement so the slice written during the request is visible to that query (expired slices stay hidden). Composite-key reads (`TransactionMetadata(id=…,tx_hash=…)`) honour both keys.
- **`cds watch` no longer logs `ERR_MODULE_NOT_FOUND` at startup.** The boot-time re-drive of interrupted deferred submissions used an extensionless dynamic `import()` that tsx cannot resolve, so it never ran from TypeScript sources; compiled builds were unaffected. Now a lazy `require`.
- Hardening pass: wallet-worker request transformation for all job kinds (shared parsers in `srv/utils/tx-request-parsers.ts`), crawler reorg guards (null-slot fork point, Blockfrost `CHAIN_POINT_MISMATCH` signal, Koios partial-batch rejection), confirmation-depth correctness across rollbacks, multi-instance-safe crash recovery and lease CAS, idempotency-key release for cancelled jobs.

#### Wallet worker — payment safety

- **HSM-backed wallet jobs now require the configured signing role.** `SubmitWalletJob` was gated on `authenticated-user` only, so any authenticated account could queue a value transfer with an arbitrary recipient and amount that the server-held HSM key would sign — bypassing the `hsm.requiresRole` gate the synchronous `SignWithHsm` path enforces. The role is now checked against both the instance's wallet config and the registered wallet row (403, new `ODATANO_FORBIDDEN` code).
- **A crash around submit can no longer cause a duplicate payment.** New durable pre-submit state **`submitting`**: the signed CBOR and its hash are committed *before* the transaction can reach a backend, and the row stays non-terminal so it keeps holding its idempotency key. Interrupted submits are reconciled against the chain — the exact stored bytes are re-submitted, never a rebuild — instead of being failed as `PROCESS_RESTART`, which released the key and let the documented caller retry build and pay a *second* transaction.
- **The per-wallet lease survives long builds.** Only one renewal happened before the build, so a build+sign exceeding `WORKER_LEASE_TTL_MS` (15s — routine with a multi-backend build plus an HSM round-trip) let another instance adopt the wallet while the first kept working. A heartbeat now renews for the whole execution, and ownership is fenced again immediately before the irreversible submit.
- **Idempotency is enforced by the database, not by a lookup.** Unique constraint `(walletId, kind, dedupKey)` via `@assert.unique.dedup` — two concurrent retries of the same key could both read "no such job" and both insert. The loser of the race now returns the winner's job. `dedupKey` carries the caller key while the job owns it and the job's own ID otherwise, so keyless jobs never contend and terminal jobs release the key without depending on per-database NULL semantics.

#### Chain crawler — reorg across a restart

- **Chain-sync recovers from a fork it slept through.** Only a single intersection point (the cursor) was offered to Ogmios, so a cursor orphaned while the crawler was down produced `No intersection found` and killed the ingest pipeline. The crawler now offers a ladder of its own crawled ancestors — dense over the last 10 blocks, doubling out to −16384 — so the node intersects at the last common block and reports an ordinary `rollBackward`, which the existing reorg handling resolves. The dense head keeps shallow rollbacks (the common case) exact instead of rolling back further than necessary.
- **A crashed crawler no longer stays down across restarts.** Every terminal error cleared `desiredRunning`, which no restart undoes — a dropped chain-sync socket (a routine node restart) silently disabled the pre-sync until an operator called `resumeCrawler`. Only unrecoverable configuration failures latch the cluster now; runtime failures leave `syncStatus: error` with `desiredRunning: true` so coming back up resumes.

## [v1.11.0] - 08-08-2026: Coin-selection + error-handling improvements

### Changed

- Enhanced coin-selection logic and error handling in the Buildooor transaction path; Plutus V3 cost-model handling updated to the current parameter count (`N_COST_MODEL_PLUTUS_V3`).
- Vendored `keep-relevant.ts` removed — buildooor 0.2.9 ships the fixed `keepRelevant` upstream.

## [v1.10.0] - 16-07-2026: Deadlock guard + deferred submit

### Added

- **Deferred submit** for in-process consumers: `SubmitVerifiedTransaction`/HSM flows can persist the signed tx and hand the network submit to a detached transaction, with restart re-drive (`redriveInterruptedSubmissions`).
- **Nested-transaction deadlock guard** (`srv/utils/tx-utils.ts`): `detachedTx` with pool-timeout diagnosis and abort fencing; `runWithoutAmbientTx` for CAP ambient-tx isolation.

## [v1.9.2] - 26-06-2026: Typed script-parameter application

### Added

- **Typed script parameters in `applyScriptParameters`** (`srv/utils/tx-build-helper.ts`, new exported `encodeScriptParam` + `ScriptParamUplcType`). A parameter entry may now be `{ "uplc": "data" | "bytes" | "int" | "bool" | "unit", "value": … }`, applied to the parameterized script as a UPLC constant of that **native type** instead of always as `Data`:
  - `data` → `UPLCConst.data(jsonToPlutusData(value))` (value: PlutusData JSON)
  - `bytes` → `UPLCConst.byteString(value)` (value: even-length hex string)
  - `int` → `UPLCConst.int(value)` (value: number | numeric string)
  - `bool` → `UPLCConst.bool(value)` / `unit` → `UPLCConst.unit`

  **Why:** some compilers type scalar parameters natively rather than as `Data` — e.g. Pebble, where `param owner: PubKeyHash` expects a native `bytestring`; applying it as a `Data`-wrapped bytestring makes the validator reject (`case: expected constr or constant value`). The previous Data-only application could not parameterize such scripts. The off-chain side must know each param's UPLC type (which it does — it authors/consumes the contract), and can now mix native and Data params in one call (e.g. a native `PubKeyHash` plus a `Data` `TxOutRef`).

### Changed

- **`applyScriptParameters` is fully backward-compatible in effect.** A **bare PlutusData entry** (e.g. `{ "bytes": "ab.." }`, `{ "constructor": 0, … }`) is treated as shorthand for `{ "uplc": "data", … }` — the Aiken / CIP-57 blueprint convention where every parameter is `Data`. Existing `scriptParamsJson` inputs produce **byte-identical** applied scripts; no consumer or on-chain behavior changes.

## [v1.9.0] - 14-06-2026: Hardening pass — backend resilience, schema correctness, durable signing & tx-build robustness

A broad correctness-and-resilience pass across every layer (PR #60, `dev/general-improvements`). No new OData actions, but several **schema data-type changes**, **error-status changes**, and **public-surface tightenings** that consumers should be aware of. Highlights: all read entities are now `@readonly` (writes → 405), Epoch/Metadata time/label columns widened to avoid overflow/truncation, Ogmios stops fabricating placeholder data and is skipped for unsupported methods, the signing/submit flow is now crash-durable, and Buildooor protocol-param/datum/collateral/metadata handling is hardened.

### Added

- **UTxO-only indexing fallback for `GetUTxOsByAddress`** (`srv/blockchain/cardano-indexer.ts`, `srv/cardano-service.ts`). New `CardanoIndexer.indexAddressUtxos(tx, addr)` indexes only the live UTxO set via `getAddressUtxos` — no `getAddress` (address-aggregation) call and no parent `Addresses` row (same pattern as `indexCredentialUtxos`). `GetUTxOsByAddress` now falls back to it when **no** configured backend supports `getAddress` (detected as `AllBackendsFailedError` with zero collected errors — every backend skipped the method). Net effect: an **Ogmios-only deployment can now serve `GetUTxOsByAddress`** (Ogmios has the live UTxO set but not address aggregation) instead of failing.
- **`SigningInstructions.cardanoCliCommand`** (`srv/utils/types.ts`, `srv/cardano-sign-service.ts`): signing instructions now include a copy-pasteable `cardano-cli` signing recipe for CLI / hardware signers.
- **`extractPaymentCredential(address)`** (`srv/utils/validators.ts`): decodes a Shelley bech32 address to its 28-byte payment-credential hash + an `isScript` flag, or `null` for undecodable / stake addresses. Used to bind signature verification to the build's fee-payer key.
- **`getStatus().backends`** (`src/index.ts`): the programmatic status object now reports the configured backend list via `cardanoClient.listBackends()`.
- **`CardanoBackend.unsupportedMethods?: ReadonlySet<string>`** (`srv/blockchain/backends/cardano-backend.ts`): backends can declare methods they don't support; the orchestrator skips them without counting a circuit-breaker failure.

### Changed

- **All 20 read-service entity projections are now `@readonly`** (`srv/cardano-service.cds`). External `CREATE` / `UPDATE` / `DELETE` against `CardanoODataService` entities now return **HTTP 405** instead of mutating the cache that is served as authoritative blockchain data. Behavior change for any consumer that was (incorrectly) writing to these projections.
- **Schema data-type corrections** (`db/schema.cds`, `db/types.cds`) — these change the OData `$metadata` types consumers see:
  - `Epochs.startTime` / `endTime` / `firstBlockTime` / `lastBlockTime`, `Transactions.blockTime` / `slot`, `Assets.initialMintTime`, `AssetHistory.blockTime`: `Integer` → **`Integer64`** (32-bit Integer overflows for Unix-second timestamps after 2038-01-19).
  - `TransactionMetadata.id`: `Integer` → **`Integer64`** (the metadata label is a uint64; the 32-bit column overflowed for labels > 2³¹).
  - `MetadataLabel` type: `String(5)` → **`String(20)`** (a uint64 label is up to 20 digits; `String(5)` truncated any label above 5 digits).
  - `Assets.assetNameHex`: `HexBytes` (`String(5000)`) → **`String(64)`** (32-byte ledger cap = 64 hex).
  - Key columns `Pools.poolId`, `Dreps.drepId`, `Accounts.stakeAddress`, address fields: `String` → **`Bech32`** (bounded type).
  - `Pools`, `Dreps` and `Assets` entities are now **`temporal`**, so live pool/drep/asset stats refresh on TTL lapse instead of freezing on first index.
- **`ASSET_UNIT_REGEX` tightened to the 32-byte ledger cap** (`srv/utils/const.ts`): asset-name portion bounded to 0-64 hex. `GetAssetInfo` / `GetAssetHistory` descriptions updated from "0-128 hex" to "0-64 hex; ledger caps asset names at 32 bytes". Over-long asset names now reject with a clear 400.
- **`GetAssetHistory` `limit` is clamped to 1-100** (`srv/cardano-service.ts`, `srv/cardano-service.cds`): previously unbounded; now `Math.min(Math.max(limit, 1), 100)`.
- **`SubmitSignedTransaction` now verifies its `network` parameter** against the deployment network (previously silently ignored).
- **Error-status corrections** (consumer-visible HTTP codes):
  - Missing build / submission record → **404 `NotFoundError`**.
  - Malformed tx CBOR → **400 `TX_PARSE_FAILED`**.
  - Script-parameter application failures in `BuildMintTransaction` / `BuildPlutusSpendTransaction` → field-attributed **400**.
  - `AllBackendsFailedError` with no collected errors (every backend skipped the method) now surfaces **503** instead of **502**.
  - `normalizeBackendError`: address-shaped hints (`invalid address` / `malformed address`) now classify as **404** before the generic validation hints; removed `not available` / bare `no data` from the not-found hints so provider **outages** stay **503** (and circuit-breaker-eligible) instead of being mislabeled 404.
- **Durable, crash-safe signing/submit flow** (`srv/cardano-sign-service.ts`):
  - `SubmitVerifiedTransaction` now submits in **3 committed phases** (claim → `submitting`, network submit outside any open DB lock, finalize → `submitted`). A post-accept crash leaves a durable `submitting` record instead of silently reverting to `pending`/`verified` with no on-chain trace.
  - `VerifySignature` atomically claims `pending` → `signed` before verifying, fixing a concurrent-verify double-insert race.
  - Expiry transitions are now status-filtered (only `pending` requests may expire).
  - Signature verification is now **bound to the unsigned tx body's `required_signers` (extra_signatories) plus the build's fee-payer key**, not just any present witness.
- **HSM hardening** (`srv/blockchain/signing/hsm-signer.ts`): rejects on failed verification, fully clears the PIN across singleton + env + config, slot documented as an index.
- **Buildooor tx-build hardening** (`srv/blockchain/transaction-building/buildooor-tx.ts`, `srv/blockchain/cardano-tx-builder.ts`):
  - All protocol parameters mapped with null guards; backend cost-model **arrays converted to named-key form** (raw arrays crash Buildooor's CEK machine); the `TxBuilder` is rebuilt per request when the `network#epoch` fingerprint changes.
  - `datumHash` now carried into resolved `TxOut`s and fabricated script UTxOs so datum preimages reach the witness set (fixes `MissingRequiredDatums` on hash-locked spends).
  - **Collateral**: picks the smallest ADA-only UTxO covering the 5-ADA floor and returns the excess via explicit `collateralReturn`.
  - **Metadata**: text/bytes > 64 bytes are chunked (UTF-8-safe), `0x` byte strings supported, non-integer numbers and invalid labels/keys rejected with clear **400s**.
  - **UPLC 1.0.0 (Plutus V1/V2) scripts are now rejected** at build time instead of being silently hashed as V3 (which produced a wrong policy ID / unspendable address).
  - Force / reference / script UTxOs are verified unspent before building (clear **400** instead of a node-side rejection).
- **`TxBuildRequest.lovelaceAmount` is now typed `string`** (`srv/utils/types.ts`): OData `Lovelace` is `Decimal(20,0)` and arrives as a string at runtime (CAP preserves precision); validators accept `string | number | bigint`.
- **Backend pagination fixes** (`srv/blockchain/backends/*`):
  - Blockfrost: `getAddressUtxos` / account-addresses use the `...All` variants — the plain variants capped at 100 entries and **silently truncated larger wallets**.
  - Koios: `address_txs` sorted newest-first before limiting; transactions fetched via `getTransactionsBatch` instead of an unbounded `Promise.all`; extended `reference_script` object unwrapped.
- **Ogmios data-correctness fixes** (`srv/blockchain/backends/ogmios-backend.ts`):
  - Protocol-parameter **Ratio strings** (e.g. `"3/1000"`) parsed properly — `Number()` previously yielded `NaN` for `rho`, `tau`, `a0` and exec-unit prices; the `rho`/`tau` swap is fixed.
  - `getAccount` extracts lovelace from `{ ada: { lovelace } }` value objects (was rendering `"[object Object]"`).
  - Network-aware epoch geometry via new `EPOCH_CONFIG_BY_NETWORK` and Shelley-anchored slot times from the genesis infos the tx builder uses.
  - Ogmios **no longer fabricates `getAddress` / `getNetworkInformation` placeholder data** (which `preferLive` routing then preferred over correct historical data) and now maps inline datums onto UTxOs.
- **Backend capability routing & resilience** (`srv/blockchain/cardano-client.ts`, `srv/blockchain/circuit-breaker.ts`):
  - Orchestrator skips a backend for any method in its `unsupportedMethods` set without counting a circuit-breaker failure.
  - **All 4xx responses are exempted from the circuit breaker** — a definitive answer from a healthy backend must not take it out of rotation.
  - New `callWithResilience` wraps every single-backend path with a breaker gate + timeout — most importantly `evaluateTransaction`, which previously hung Plutus builds indefinitely on a dead Ogmios socket.
  - Lazy Ogmios reconnect on dead sockets, retryable client init, half-open probe cap.
- **Caching / lifecycle / config robustness** (`srv/server.ts`, `src/plugin.ts`, `srv/blockchain/cardano-indexer.ts`, `srv/blockchain/cardano-client.ts`):
  - `indexTtlMs` is now wired into the indexer's cache TTL (was hardcoded 60s).
  - Config loading moved inside the served-hook `try` (a malformed config previously crashed the **plugin-mode** bootstrap); `bootstrapError` is now set in plugin mode too.
  - Plugin mode now honors `SKIP_AUTO_INIT=true` (matches `srv/server.ts`), so consumer test suites can mount the plugin without opening real backend connections.

### Fixed

- **`mapBlock` stores a real `null` `slotLeader`** instead of a placeholder; BigInt asset-quantity fallback added (`srv/utils/mappers.ts`).
- **Hash-length-only `scriptRef` written into the `Blake2b256` column** for Koios CBOR-truncation cases (`srv/utils/mappers.ts`).
- **Falsy-key guard** in `indexOnMissRead` (`srv/cardano-service.ts`): `key &&` skipped validation for falsy keys like `epoch=0` or an empty string; now an explicit `null`/`undefined` check.
- **`READ AssetHistory` now runs through `handleRequest`** (was returning `req.query` raw, bypassing error handling).
- Malformed witness sets now produce a warning instead of an opaque failure during signing.

### Internal

- **Type-aware ESLint enabled** (`eslint.config.mjs`): `projectService` + curated typed rules, CAP lifecycle hooks exempted, generated/repro artifacts ignored; `src/**` added to `tsconfig.json` include.
- **Dead code removed**: unused exports/request fields (`parseOptionalJson*`, `containsIndexPlaceholder`, `feeLovelace`, `executionUnits`) and their tests; `ProtocolParameters` type imported from the package root; `__INPUT_IDX__` regex made case-insensitive.
- **Tx-building paths consolidated**: shared `_resolveInputRefs`, `_buildSimpleTransfer`, and `_buildMintEntries` across `cardano-tx-builder.ts` and `buildooor-tx.ts`.
- **Test additions**: `indexAddressUtxos` unit tests, OgmiosBackend `unsupportedMethods` cases, and updated error-handling expectations across the unit and integration suites. Suite total now **35 suites (25 unit + 10 integration)**, 1549 tests, 96.58% statement coverage.
- Version bumped `1.8.0` → `1.9.0`.


## [v1.8.0] - 09-06-2026: Drop CSL and make Buildooor the sole transaction builder

Removes the `@emurgo/cardano-serialization-lib-nodejs` (CSL) dependency entirely. Buildooor (`@harmoniclabs/buildooor`) becomes the single transaction-building engine, and all hashing / signature-verification work moves onto the HarmonicLabs raw-CBOR stack. Net effect: **−2806 lines**, one fewer native WASM dependency, and the long-standing Plutus V3 `PPViewHashesDontMatch` bug is resolved by construction.

### Changed

- **Buildooor is now the only transaction builder.** `TxBuilderRegistry` and the builder-factory indirection are gone — `CardanoTransactionBuilder` constructs `BuildooorTxBuilder` directly. `TransactionBuilderName` is narrowed to the single literal `'buildooor'`; the `TX_BUILDERS` env var / `txBuilders` config key is still accepted for backward compatibility but is effectively a no-op (any value resolves to Buildooor). No public read/write OData action signatures changed.
- **Transaction-body hash and Ed25519 signature verification ported off CSL** to `@harmoniclabs/cbor` + `@harmoniclabs/crypto` (`srv/blockchain/signing/signature-verifier.ts`, `srv/utils/tx-build-helper.ts`, `srv/utils/signing-helper.ts`). The body hash is now computed as `blake2b_256` over the **original** transaction-body bytes (`CborArray` index 0, via `subCborRef`) with no re-serialization — so the hash always matches what was signed, and operating at the raw-CBOR level also sidesteps the `@harmoniclabs/cardano-ledger-ts` `AuxiliaryData.fromCbor` bug on metadata-only `aux_data`.

### Fixed

- **CSL `PPViewHashesDontMatch` on Plutus V3 — resolved.** With CSL removed, Buildooor computes the correct `scriptDataHash` for both mint and spend builds (raw-CBOR, byte-preserving body hash), so Plutus V3 transactions no longer fail script-data-hash validation on submit.
- **Buildooor no longer aborts unsigned-tx builds on local script evaluation failure** (`srv/blockchain/transaction-building/buildooor-tx.ts`, commit `8a77cbf`). Buildooor evaluates every Plutus script locally inside `build()`; unlike CSL it would throw if that evaluation errored, turning script-bearing builds (e.g. parameterized validators applied via `scriptParamsJson` + `lockOnScript`) into HTTP 500s. A shared `SCRIPT_BUILD_OPTS` with an `onScriptInvalid` handler now downgrades a local evaluation failure to a warning and still returns the unsigned CBOR + fee estimate — restoring the pre-Buildooor contract where on-chain validation at submit time is authoritative. Validators that pass local evaluation are unaffected, so genuine failures surfaced by Ogmios (`ctx.evaluateTransaction`) are still reported. Fixes the two `tx-handler-validation` cases (`scriptParams + lockOnScript + fingerprint`, `BuildPlutusSpendTransaction — lockOnScript`).
- **`extractVkeyWitnesses` parses witness pairs defensively** (`signature-verifier.ts`): a malformed or unexpected witness structure previously threw a runtime `TypeError` via unchecked CBOR casts and surfaced as an opaque internal error. Entries that are not a `[vkey, signature]` pair of byte strings are now skipped via `instanceof` guards.
- **`getTxHashFromCbor` hex validation rejects odd-length input** (`tx-build-helper.ts`): a hex byte string must be even-length, so `"abc"` now fails with the clear `Invalid input: txCbor must be a valid hex string` instead of a confusing downstream `Failed to parse transaction CBOR`.

### Removed

- **Dependency `@emurgo/cardano-serialization-lib-nodejs`** dropped from `package.json` (it remains only as a transitive, never-imported dependency of `@blockfrost/blockfrost-js`).
- **Source**: `srv/blockchain/transaction-building/csl-tx.ts` (1064 lines) and `srv/blockchain/transaction-building/tx-builder-registry.ts` (69 lines).
- **Tests**: `test/unit/csl-tx-builder.test.ts` (767 lines), `test/unit/tx-builder-registry.test.ts` (172 lines), `test/integration/tx.csl.test.ts`.

### Added

- **Dependencies** promoted to direct: `@harmoniclabs/cbor`, `@harmoniclabs/crypto`, `@harmoniclabs/uint8array-utils` (previously transitive via Buildooor; now imported directly for hashing + signature verification).

### Internal

- **`scripts/testing/lock-ada-at-script-preview.ts`** ported off CSL — `deriveScriptAddress` now uses the same server path (`Script.fromCbor(...).hash` → `scriptHashToEnterpriseAddress`) so a fresh install with CSL removed still resolves all imports and derives an identical enterprise script address.
- **Docs** refreshed to reflect the single-builder architecture: `DEVELOPER_GUIDE.md` source tree (lists `cardano-tx.ts` interface + `buildooor-tx.ts`, registry line removed), plus `QUICK_START.md`, `BACKEND_CONFIGURATION.md`, `PRODUCTION_DEPLOYMENT.md`, `TRANSACTION_WORKFLOW.md`, `INDEXING.md`, and `README.md`.
- **Test suite** migrated off the CSL/registry fixtures across `tx-handler-validation`, `signing-services`, `signing`, `cardano-tx-builder`, `server`, and the shared `tx-test-suite` harness; CI workflows (`test.yaml`, `ogmios-sync.yaml`) updated.
- Version bumped `1.7.9` → `1.8.0`.


## [v1.7.9] - 15-05-2026: Koios getCurrentSlot — wire-shape fix + /tip simplification

### Fixed

- **Koios `/block_info` mapper read `slot_no` / `epoch_slot_no`** — fields that Koios has never returned. The real wire keys are `abs_slot` and `epoch_slot` (stable since Koios v1). Symptom: every call through `KoiosBackend.getLatestBlock()` produced a `BlockData` whose `.slot` and `.epochSlot` were `undefined`, which made the v1.7.8 `getCurrentSlot()` implementation throw `ProviderUnavailableError: koios: latest block has no slot` on every chain-tip query. Cascaded into anything ttl-bounded: x402 nonce checks, ttl-bounded tx builds, `getCurrentSlot`-routed paths on Koios-only deployments. One-line mapping correction at `srv/blockchain/backends/koios-backend.ts:214-216` (`epoch_no` was already correct). Direct `getBlock(hash)` callers also benefit — previously they received a `BlockData` with `undefined` slot fields silently.

### Changed

- **`KoiosBackend.getCurrentSlot()` rewritten to read `/tip` directly.** Previously it called `getLatestBlock()`, which fetched `/tip` and then `/block_info` for that tip's hash — two round-trips for a single integer. The new implementation reads `abs_slot` straight off `/tip`. Side benefits: avoids a real race where `/tip` returns a freshly-minted hash that `/block_info` then returns `[]` for several seconds while Koios's read replicas catch up (was surfacing as a spurious `NotFoundError` propagating out of `getCurrentSlot`), and removes the chain-tip-only path's dependency on `getLatestBlock`'s mapper. Negative-path behavior preserved: empty `/tip` → `NotFoundError`, `/tip` row missing `abs_slot` → `ProviderUnavailableError`.

### Internal

- **Test fixture corrected** in `test/unit/koios-backend.test.ts`: `getCurrentSlot` mock now uses the real Koios `/tip` shape (`abs_slot` / `epoch_slot`) instead of the never-real `slot_no` / `epoch_slot_no`, which is the reason the original mapper bug slipped through unit tests. Two new negative cases added (empty `/tip` returning `NotFoundError` after 3 retries; `/tip` row missing `abs_slot` returning `ProviderUnavailableError`).
- Version bumped `1.7.8` → `1.7.9`.




## [v1.7.8] - 13-05-2026: getCurrentSlot() and isUtxoUnspent() with Multi-Backend Implementations

### Added

- **`CardanoClient.getCurrentSlot(): Promise<number>`** — convenience wrapper over `getLatestBlock().slot` with a guaranteed non-null return. Throws `ProviderUnavailableError` when the backend's latest block reports a null slot (very early chain or backend lag). Centralizes the `null` → error translation that consumers were re-inventing per call site. Method routing: `preferLive: true`.
- **`CardanoClient.isUtxoUnspent(txHash, outputIndex): Promise<boolean>`** — checks whether a UTxO is still spendable. Returns `false` for both spent UTxOs and txs that never existed on chain; throws on transport/provider failure. Replaces x402's prior 3-arg shim (`(txHash, outputIndex, holdingAddress)`) which required a separate `getTransactionByHash` to resolve the address first — saves one chain round-trip per nonce check on the facilitator happy path. Method routing: `preferLive: true`.
- **Per-backend implementations** with edge-case parity across all three providers:
  - **Blockfrost** — `/txs/{hash}/utxos` → `outputs[].consumed_by_tx` (null ⇒ unspent, string ⇒ spent). Output entries are matched by `output_index` (not array position) for defensive ordering. `consumed_by_tx` is an optional field on the Blockfrost openapi type (added in server v0.1.59, mid-2024) — if absent, ODATANO throws `ProviderUnavailableError` so the router falls through to the next backend rather than silently lying with "always true".
  - **Koios** — `POST /utxo_info` with `_utxo_refs: ["<txHash>#<index>"]` and `_extended: false` → `is_spent === false`. Empty response array maps to `false` (nonexistent UTxO). `txHash` is lowercased before building the ref to match Koios's case-sensitive lookups.
  - **Ogmios** — `queryLedgerState/utxo` with `{ outputReferences: [{ transaction: { id: txHash }, index }] }` (schema-typed param shape). Non-empty result ⇒ unspent; empty ⇒ spent OR nonexistent (Ogmios can't distinguish).
- **Fast-path on invalid `outputIndex`** — negative or non-integer values short-circuit to `false` without a network round-trip on all three backends.

### Changed

- **Error semantics for unsupported / provider-down paths** (commit `af17b46`): generic `Error` throws upgraded to typed `ProviderUnavailableError` so callers can branch on the error class and the router's circuit breaker registers them as backend failures rather than uncategorized exceptions. Affected sites:
  - `OgmiosBackend.getDrep`, `getAssetInfo`, `ensureNotShutdown` — capability mismatch + shutdown guard now carry the `ogmios` backend name on the typed error.
  - `CardanoClient.evaluateTransaction` — missing evaluating backend now throws `ProviderUnavailableError` instead of bare `Error`.
- **Transaction-validation errors in tx builders** (commit `af17b46`): missing-script-UTxO throws in `CardanoTransactionBuilder._resolveReferenceInputs` and `BuildooorTxBuilder` are now `TransactionValidationError` instead of generic `Error`. Surfaces as HTTP 400 with a structured code through `handleRequest()` rather than a generic 500.

### Fixed

- **Test typecheck cleanups** (pre-existing on `main`, unblocking `tsc --noEmit`):
  - `test/unit/cardano-tx-builder.test.ts:298` — `ScriptValidator` requires `purpose`; mock validator object was missing it.
  - `test/unit/errors.test.ts:614` — `BackendInitError.originalError` is typed `unknown`; access narrowed via `as Error | undefined`.
  - `test/unit/ogmios-backend.test.ts:500` — `ScriptValidator` is `string | { purpose, index }`; structured branch narrowed via type assertion.
  - `test/unit/plugin.test.ts` — `cds.listeners` / `cds.emit` / `cds.removeAllListeners` are runtime EventEmitter methods not on the public typed `cds` import; single typed alias `cdsBus = cds as unknown as EventEmitter` added.

### Internal

- **`CardanoBackend` interface** (`srv/blockchain/backends/cardano-backend.ts`): two new required method signatures inserted after `getLatestBlock()`. All three backends implement them — no `?:` optional escape hatch.
- **`CardanoClient` routing**: two new `METHOD_ROUTING` entries (`getCurrentSlot`, `isUtxoUnspent`, both `preferLive: true`). No request-coalescing (consistent with other live-tip methods like `getLatestBlock`).
- **Test additions** (mocked, no live preprod): `test/unit/blockfrost-backend.test.ts` (+9 cases — slot null, consumed states, out-of-range/negative index, 404, missing field), `test/unit/koios-backend.test.ts` (+7 cases — is_spent true/false/empty, lowercasing, negative + non-integer index), `test/unit/ogmios-backend.test.ts` (+5 cases — non-empty/empty result, outputReferences shape assertion, negative index), `test/unit/cardano-client.test.ts` (+4 cases — Ogmios-preferred routing + historical fallback for both methods).
- Version bumped `1.7.7` → `1.7.8`.




## [v1.7.7] - 06-05-2026: Self-Hosted Blockfrost-Compatible Backends

### Added

- **`blockfrostCustomBackend` config + `BLOCKFROST_CUSTOM_BACKEND` env var**: optional base URL that redirects ODATANO's Blockfrost backend at a Blockfrost-wire-compatible self-hosted node — Dolos MiniBF, Demeter Self-Hosted, or any compatible proxy. Forwarded straight through to `@blockfrost/blockfrost-js`'s upstream `customBackend` option; the entire Blockfrost surface (blocks, txs, utxos, assets, governance, mint history) works against the self-hosted node with zero ODATANO-side mapping changes.
- **API key becomes optional** when `BLOCKFROST_CUSTOM_BACKEND` is set: the `BlockfrostBackend` constructor now accepts `(network, timeoutMs, projectId, customBackend?)` and requires only `projectId OR customBackend` (matching the upstream SDK validator at `@blockfrost/blockfrost-js/lib/utils/index.js`). When pointed at a customBackend without a key, ODATANO sends `self-hosted` as the `project_id` header — Dolos rejects empty header values even though it doesn't authenticate against them. Startup-log line `Blockfrost will use customBackend: <url>` makes the redirect visible to operators.
- **`CardanoClientConfig.blockfrostCustomBackend?: string`** added to the public TypeScript surface (re-exported from `src/index.ts`). Additive — non-breaking.

### Changed

- **`loadConfigFromEnv` warning** at `srv/server.ts`: the `BLOCKFROST_API_KEY is not set` warning now fires only when both `BLOCKFROST_API_KEY` AND `BLOCKFROST_CUSTOM_BACKEND` are empty — previously a confusing warning would appear for self-hosted setups that only set the URL.

### Internal

- **Light URL validation**: `loadConfigFromEnv` rejects `BLOCKFROST_CUSTOM_BACKEND` values that do not begin with `http://` or `https://` upfront, with a clear error message — matches the existing throw style used for timeout validation.
- **Test additions**: `test/unit/blockfrost-backend.test.ts` constructor describe block expanded to 6 cases (missing-both error path, projectId-only, customBackend-only, customBackend forwarded into SDK, dummy `'self-hosted'` substitution, customBackend omitted when absent). New `test/integration/blockfrost-custom-backend.test.ts` (4 cases) exercises the real SDK against `nock` — the only way to prove URL forwarding actually works end-to-end vs. just being stored on the options object.
- Version bumped `1.7.6` → `1.7.7`.


## [v1.7.6] - 02-05-2026: Inline Datums, Credential Queries, Asset Info, Mint/Burn History

Driven by CHAINFEED's Sprint-1 oracle-adapter integration feedback. Goal: every direct Koios/Blockfrost call CHAINFEED currently bypasses the bridge with should be routable through ODATANO instead.

### Added

- **Inline-datum hydration on `AddressUTxOs`**: `utxodata.inlineDatum` is now populated for every UTxO returned by `GetUTxOsByAddress` / `Addresses.utxos` / cached child rows. Previously the field existed in the schema but was discarded by the Blockfrost mapper, which forced consumers (e.g. Indigo CDP / Liqwid / Minswap V2 readers) to issue ~500 extra `GetTransactionByHash` calls per protocol-state read. New helper `inlineDatumToHex(datum)` in `srv/utils/tx-build-helper.ts` normalizes Blockfrost's CBOR-hex strings, Koios's `_extended` `{bytes, value}` wrapper, and raw `PlutusData` JSON forms to a single canonical lowercase hex CBOR — consistent regardless of which backend served the row.
- **`GetUTxOsByCredential` action** on `CardanoODataService`: returns UTxOs across **all** bech32 forms sharing a 28-byte payment credential (key hash or script hash). Solves the Indigo-style "two bech32 variants of the same script" problem (`addr1z…` with stake-cred vs `addr1w…` without) with a single round-trip. Always-fresh fetch (no cache check) — credential queries serve dApp state-read use cases that need current data. New backend method `getCredentialUtxos(credHash)`, new indexer method `indexCredentialUtxos`, new validator `isValidCredential(s)` (56-char lowercase hex) backed by `HEX_56_REGEX` in `srv/utils/const.ts`. **Koios-only** — `CardanoClient.getCredentialUtxos` throws `ProviderUnavailableError` on Blockfrost-/Ogmios-only deployments rather than silently returning incomplete results from a one-bech32 fallback. Concurrent calls for the same credential are deduplicated through a new `credCoalescer` (analogous to the existing `txCoalescer` / `addrCoalescer`).
- **`Assets` entity + `GetAssetInfo` action**: native-asset metadata lookup (total supply, mint/burn count, initial mint tx, CIP-25 on-chain metadata, CIP-26 off-chain Cardano-Foundation registry fields). Closes the gap that previously forced consumers to call Blockfrost / Minswap directly for supply telemetry. Multi-backend (Blockfrost via `assetsById`, Koios via `POST /asset_info`); Ogmios throws "not supported". Backend divergence is documented in the action description: Blockfrost lacks `initialMintTime` (would need an extra tx fetch), Koios provides it from `creation_time`. New `mapAsset(providerData, max_age)` mapper, new `indexAsset(tx, unit)` indexer method.
- **`AssetHistory` entity + `GetAssetHistory(unit, limit)` action**: paged mint/burn-event lookup for "supply growth rate" telemetry (CHAINFEED Sprint-2 use case for DJED / iUSD adapters). Free-standing (not a Composition) and `@readonly` because mint events are immutable on-chain — UPSERT keyed on `(unit, txHash)` is idempotent. **Koios-preferred routing** in `CardanoClient.getAssetHistory` (provides block timestamps via `block_time`); Blockfrost is the fallback and now backfills `blockTime` / `blockHeight` via concurrent `api.txs(...)` calls (cost: 1 extra API call per history entry, capped at `MAX_CONCURRENT = 10`; failed fetches leave the timestamp fields null rather than aborting the whole call). Both backends derive `action: 'mint' | 'burn'` and absolute `quantity`: Blockfrost from the `action: 'minted'/'burned'` enum, Koios from the sign of `quantity`.
- **`Addresses.utxoCount`**: pre-aggregated UTxO count on the `Addresses` entity. Removes the need for dashboard / health-check consumers to fetch and `.length` the full UTxO array client-side. Populated from the existing `getAddress` response — no extra API call.

### Changed

- **Inline-datum format harmonized across backends**. Previously `AddressUTxOs.utxodata.inlineDatum` and `TransactionInputs/Outputs.utxoData.inlineDatum` could carry hex CBOR (Blockfrost), JSON-stringified PlutusData (Koios `getAddressUtxos`), or a raw object wrapper (Koios `getTransaction`). All three paths now route through `inlineDatumToHex(...)` and produce hex CBOR or `null`. Cached rows from before this release have stale formats until their TTL expires.
- **`Buildooor _parseInlineDatum` removed** from `srv/blockchain/transaction-building/buildooor-tx.ts` — the JSON-string and raw-object branches became defensive dead code after the inline-datum normalization. The remaining call site at `_mapMultiAssetUtxoToLedgerUtxo` now invokes `dataFromCbor(utxo.inlineDatum)` directly. Corresponding branch-coverage tests removed from `test/unit/buildooor-tx-builder.test.ts`.
- **CDS using-clauses**: `db/schema.cds` now imports `Blake2b224` and `HexBytes` (used by the new `Assets` entity); `srv/cardano-service.cds` now imports `AssetUnit` (used as parameter type on the two new asset actions).

### Internal

- **CardanoClient routing matrix expanded** — `getAssetInfo` (preferLive: false, both Blockfrost + Koios), `getAssetHistory` (Koios-preferred, Blockfrost-fallback), `getCredentialUtxos` (Koios-required, throws otherwise). The Koios-/Blockfrost-/Ogmios-feature matrix is now documented in `.claude/CLAUDE.md` under "Backend-Specific Features (no fallback)".
- **Test additions**: `test/unit/tx-build-helper.test.ts` (12 cases for `inlineDatumToHex`), `test/unit/validators.test.ts` (5 cases for `isValidCredential`), `test/unit/blockfrost-backend.test.ts` (+8 cases: address-utxos hydration + asset-info + asset-history), `test/unit/koios-backend.test.ts` (+12 cases: credential-utxos + asset-info + asset-history), `test/unit/cardano-client.test.ts` (4 cases for credential-routing hard-fail), `test/unit/cardano-indexer.test.ts` (+8 cases for `indexCredentialUtxos` / `indexAsset` / `indexAssetHistory`), `test/unit/mappers.test.ts` (+5 cases for `mapAsset`, `mapAssetHistory`, `Address.utxoCount`).
- Version bumped `1.7.5` → `1.7.6`.

### Known limitations

- **Asset entity field availability differs per backend**: `initialMintTime` is null on Blockfrost (would require 1 extra tx fetch per asset); CIP-25 `onchainMetadata` shape varies per minter and is stored as a JSON-stringified `LargeString` (consumers parse it). The action `@description` calls this out.
- **`AddressUTxOs` rows from before this release**: `utxoCount` and the new normalized `inlineDatum` only appear after the parent address's TTL (`indexTtlMs`, default 1 h) lapses and `indexAddress` re-runs.
- **`AssetHistory` Blockfrost cost**: backfilling block metadata costs 1 extra `api.txs(...)` call per entry (see `Added`). For `limit=100`, that's ≤101 Blockfrost calls; consumers paying per-call should size `limit` appropriately. Concurrency capped at `MAX_CONCURRENT = 10`.


## [v1.7.5] - 27-04-2026 - CBOR Tx Parsing + Script Address Utilities + Validity Bounds

### Added

- **`ParseTransactionCbor` action** on `CardanoODataService`: decodes a hex-encoded transaction CBOR (signed or unsigned) into a structured representation (inputs/outputs/fee/witnesses/auxiliary data). Implementation lives in pure utilities at `srv/cbor/parse.ts` and is re-exported from `src/index.ts` for direct programmatic use.
- **CBOR hex validation** for `ParseTransactionCbor`: explicit length cap and hex-shape checks reject oversized payloads upfront (memory-exhaustion guard) and surface dedicated error codes from `srv/utils/error-codes.ts`.
- **`lockOnScript` flag** on `BuildPlutusSpendTransaction`: when `true`, change is sent back to the script address instead of the sender — required for stateful validators that must keep their UTxO under the script.
- **`DeriveScriptAddress` action**: derives the bech32 script address (network-aware) from a Plutus V3 validator hex, optionally applying script parameters first. Useful for clients that need the address before locking funds.
- **`ExtractPaymentKeyHash` action**: bech32-decodes a payment address and returns the 28-byte payment credential hash — convenience for building required-signers / datum fields client-side.
- **Validity-window bounds** (`validityStartMs` / `validityEndMs`): both Build endpoints accept Posix-ms validity bounds. Buildooor converts via `posixToSlot()` using `GENESIS_INFOS_BY_NETWORK` (const.ts); CSL still ignores them pending the PPViewHashesDontMatch fix.

### Changed

- **Buildooor validity-window passthrough**: when no explicit bounds are provided, Buildooor falls back to `DEFAULT_VALIDITY_START_OFFSET_MS` (-2 min) / `DEFAULT_VALIDITY_END_OFFSET_MS` (+1 h) to absorb clock skew while staying generous for human sign+submit latency.
- **`getTxHashFromCbor` parameter rename**: `signedTxCbor` → `txCbor`. The function accepts both signed and unsigned CBOR (hash is body-only). JSDoc and validation error messages updated accordingly.
- **`BlockfrostBackend` constructor**: network is now passed explicitly into `BlockFrostAPI` to fix preprod initialization, which previously fell back to mainnet under certain `cardanoNetwork` resolution paths.
- **Validity-bounds validation** added to `validateTransactionInputs()`: rejects non-numeric values, negative timestamps, more than `MAX_POSIX_MS_DIGITS` (13) digits, and `validityStartMs > validityEndMs`.

### Fixed

- **Forced/reference input UTxO synthesis**: `_resolveForceInputs` and `_resolveReferenceInputs` now copy `dataHash` and `referenceScriptHash` from `Transaction.outputs[]` into the synthesized `UTxO`'s `datumHash` / `scriptRef` fields. Previously dropped, which prevented Buildooor input-side ref-script preservation from seeing them on resolved (non-sender) UTxOs.
- **`forcedInputsUsed` accuracy** (CSL): mint and Plutus-spend paths now derive the count from the actual `_partitionForcedInputs` result instead of `req.forceInputs.length`. Eliminates over-count from request-side duplicates and refs not present in `ctx.utxos`. The Plutus-spend path additionally subtracts the script-UTxO ref so it never counts toward forced inputs.
- **`MAX_POSIX_MS_DIGITS` doc**: corrected the comment ("year 9999" → "Unix ms timestamps through ~Nov 2286"). The 13-digit cap itself is unchanged.

### Internal

- New `srv/cbor/` module: `parse.ts` (decoder) + `index.ts` (barrel). Pure utilities — no CSL or Buildooor dependency.
- Version bumped `1.6.1` → `1.7.5`. Intermediate `1.7.0`–`1.7.3` were not released externally.

## [v1.6.1] - 18-04-2026 - CIP-33 Reference Scripts + Buildooor 0.2.6 Upgrade

### Added

- **CIP-33 reference script deploy** (`referenceScriptHex` parameter): attach a Plutus V3 validator as a referenceScript on the primary output so consumers can deploy ref-scripts through ODATANO instead of bypassing it.
  - Available on `BuildSimpleAdaTransaction`, `BuildMultiAssetTransaction`, `BuildMintTransaction`, `BuildPlutusSpendTransaction`.
  - Supported by both Buildooor and CSL builders. CSL uses `PlutusScript.new_v3()` (CBOR-wrapped) per the v15 hashing rule.
  - Note: attaching a ref script inflates output min-ADA significantly (typically 15–30+ ADA depending on script size). Consumers must supply enough `lovelaceAmount` to cover it — a `TransactionValidationError` is thrown upfront with the required min-ADA if underfunded.
- **Per-extraOutput `referenceScriptHex`**: each entry in `extraOutputsJson` may now carry its own `referenceScriptHex`, enabling "spend + deploy ref-script on a dedicated extra output" flows in a single atomic transaction.
- **Input-side `refScript` preservation** (Buildooor only, Koios-sourced UTxOs): when a forced or reference input carries its ref-script bytes, the Buildooor UTxO mapper now passes them through for local Plutus evaluation. Blockfrost and Ogmios backends return hash-only `scriptRef` today — those UTxOs continue to resolve server-side at validation.

### Changed

- **Buildooor upgrade**: `@harmoniclabs/buildooor` bumped from `^0.1.28` to `^0.2.6`. Buildooor's public API is byte-identical between these versions; the migration is driven entirely by transitive deps.
- **Cardano ledger types**: `@harmoniclabs/cardano-ledger-ts` bumped from `^0.4.6` to `^0.5.1`.
- **Cost models**: `@harmoniclabs/cardano-costmodels-ts` bumped from `~1.3.0` to `~1.4.0`. The 1.4.0 API dropped `.toBuffer()` on `costModelsToLanguageViewCbor()` return values, now a raw `Uint8Array`.
- **CBOR / UPLC encoding sites**: removed `.toBuffer()` on nine call sites in `buildooor-tx.ts`, `csl-tx.ts`, `signing-helper.ts`, `hsm-signer.ts`, `tx-build-helper.ts`, and two integration test sites. The `@harmoniclabs/cbor` 2.x and `@harmoniclabs/uplc` 2.x packages now return `Uint8Array` directly, matching `toHex()` consumption.
- **`applyScriptParameters` (tx-build-helper.ts)**: rewritten for uplc 2.x — `compileUPLC()` now returns `Uint8Array` directly; output `toString()` replaced with `toHex()` (needed because `Uint8Array.toString()` returns a CSV of bytes, not hex).
- **Blockfrost-js pin**: `@blockfrost/blockfrost-js` narrowed from `^6.0.0` to `~6.0.0` to keep nock-based test mocks aligned with the 6.0.x HTTP behaviour (6.1.x retries trigger `times()` mock exhaustion).

### Fixed

- **Buildooor transaction build crashes** with `costModelsToLanguageViewCbor(...).toBuffer is not a function` — root cause was the v1.5.x `cardano-costmodels-ts` pin leaking 1.4.0 through the `^` range. The Buildooor upgrade + removed `.toBuffer()` calls close this permanently.
- **Test suite hygiene** (caused by transitive-dep drift, not production regressions):
  - `cardano-client.test.ts`: `setupBlockfrostHealthMock` was mocking `/api/health`, but `BlockfrostBackend.init()` hits `/api/v0/blocks/latest`. Corrected, plus added `.times(5)` on 500-response mocks to absorb got's default 5xx retries during init.
  - `koios-backend.test.ts`: `fetchWithRetryOnEmpty` performs 1 initial + 3 retries = 4 attempts. Two tests that mocked `.times(2)` were leaking unhandled async errors (via the 2000 ms retry `setTimeout`) into subsequent tests. Corrected to `.times(4)`.
  - `error-paths.test.ts` circuit-breaker test: `nock.pendingMocks()` counting was unreliable because got's internal retries consume multiple HTTP requests per backend-level call. Replaced with `jest.spyOn(backend, 'getNetworkInformation')` to count backend invocations directly.
  - `hsm-signer.test.ts`: `jest.mock('pkcs11js', ...)` now uses `{ virtual: true }` so the suite runs on machines without the optional `pkcs11js` native module installed.
  - `server.test.ts`: removed the stale "should rethrow served hook initialization errors" test — contradicts the served hook's intentional error-swallow (plugin contract: host app must not crash on plugin init failure).

### Internal

- CDS `extraOutputsJson` `@description` expanded to document the new per-entry `referenceScriptHex` field.
- Version bumped `1.5.2` → `1.6.1` (first 1.6.x release).

### Known limitations

- **Hash-only `scriptRef` resolution**: Blockfrost and Ogmios return `referenceScriptHash` only, not the script bytes. A future release may add a `/scripts/{hash}/cbor` resolver so hash-only UTxOs reach Koios parity for local Plutus evaluation.
- **CSL still rejects `__INPUT_IDX__` placeholders**: input-index placeholder substitution remains Buildooor-only (CSL's coin selection is opaque to enumeration).

### Follow-ups (deferred)

- `/scripts/{hash}/cbor` resolver across all three backends.
- Normalizing `UTxO.scriptRef` into separate `referenceScriptHash` and `referenceScript` fields (currently overloaded).
- Upgrading Buildooor beyond 0.2.6.

---

## [v1.0] - 12-03-2026 - Production Release

### Added

- **Request Coalescing**: Deduplicates concurrent backend requests for the same resource, reducing redundant API calls and improving performance under load
- **CardanoIndexer Unit Tests**: 19 new tests covering entity mapping, cache TTL validation, error handling, and metadata indexing edge cases
- **Request Coalescer Tests**: 3 new tests for concurrent deduplication, retry-after-failure, and key isolation
- **Expanded Test Coverage**: Additional branch coverage tests for validators, backends, transaction handlers, and builders

### Changed

- **Hardened Error Handling**: Improved null/undefined guards across service layer, address flags, and debug logging
- **Protocol Parameters Refresh**: Hardened refresh logic with improved input validation and datum mapping
- **Koios Backend Resilience**: Added retry-on-empty-array for block and epoch queries, null/array validation before array access
- **Service Layer Resilience**: Strengthened error propagation, edge case handling, and fallback behavior
- **Performance Optimizations**: Batch methods and request coalescing for transaction fetching (N+1 query elimination)
- **Authentication**: Added `@requires: 'authenticated-user'` on all 3 services with XSUAA production configf

### Fixed

- Type safety improvements across codebase
- Edge cases in protocol parameter parsing and cost model handling
- Plutus datum mapping errors for spend transactions with Koios/Buildooor combination
- Various small bugs in backend logic and service handlers

### Documentation

- Updated all documentation to v1.0
- Reworked performance report with raw benchmark result files
- Updated test statistics: 31 test suites (21 unit + 10 integration), 1285 tests, 99% statement coverage

### Stats

- **Test Suites**: 31 (21 unit + 10 integration)
- **Tests**: 1285 (all passing)
- **Statement Coverage**: 99%
- **CDS Entities**: 29
- **Actions**: 34 (15 read + 11 transaction + 8 signing)
- **Services**: 3 (CardanoODataService, CardanoTransactionService, CardanoSignService)
- **Backends**: 3 (Blockfrost, Koios, Ogmios)

---

## [v0.3-milestone3] - 26-02-2026 - Milestone 3: External Signing & SAP Integration

### Added

- **External Signing Module**: Complete external signing workflow with private key isolation
  - `ExternalSignerModule` - Signing request creation and workflow management
  - `SignatureVerifier` - Cryptographic signature verification
  - CIP-30 browser wallet support (Nami, Eternl, Yoroi, etc.)
  - Cardano CLI signing support
  - HSM signing support (PKCS#11 compatible hardware wallets)

- **CardanoSignService** (`/odata/v4/cardano-sign/`): New dedicated signing workflow service (3rd CDS service)

- **5 New Entities** for signing workflow:
  - `SigningRequests` - Unsigned transaction export with TTL-based expiration
  - `SignatureVerifications` - Cryptographic verification results and audit trail
  - `AddressSigningRequests` - Address-to-signing-request associations
  - `AddressTransactionBuilds` - Address-to-build associations
  - `AddressTransactions` - Address transaction history with net amounts

- **5 External Signing Actions** (OData POST endpoints on CardanoSignService):
  - `CreateSigningRequest` - Create signing request for external signing
  - `GetSigningRequest` - Retrieve signing request (auto-expires if TTL exceeded)
  - `VerifySignature` - Cryptographically verify signed transaction
  - `SubmitVerifiedTransaction` - Verify and submit in one step
  - `GetSigningRequestsByAddress` - Get signing requests for an address

- **Centralized App Context Architecture**: Refactored initialization in `server.ts`
  - `getAppContext()` - Get singleton application context
  - `getCardanoIndexer()` - Convenience function for services
  - `getCardanoClient()` - Convenience function for services
  - `createTestContext()` - Create isolated test contexts
  - `shutdownAppContext()` - Graceful connection cleanup

- **CIP-30 Wallet Integration**:
  - `combineTransactionWithWitnesses()` - Combine unsigned TX with CIP-30 witness set
  - `isWitnessSetCbor()` - Detect witness set vs full transaction
  - Automatic handling in SubmitVerifiedTransaction

- **HSM Signing Integration** (Hardware Security Module):
  - `SignWithHsm` - Sign transaction using configured HSM (PKCS#11)
  - `SignAndSubmitWithHsm` - Sign and submit transaction atomically via HSM
  - `GetHsmStatus` - Check HSM connection status, key info, and Cardano address

- **Signing Workflow States**: `SigningStatus` enum
  - `pending` - Request created, awaiting signing
  - `signed` - Transaction has been signed
  - `verified` - Signature verified, ready for submission
  - `submitted` - Transaction submitted to network
  - `expired` - Request expired (30 minute default TTL)
  - `failed` - Signing or verification failed

- **New Test Suites** (5 new test files):
  - `signing-services.test.ts` - External signing integration tests
  - `signing.test.ts` - SignatureVerifier and ExternalSignerModule unit tests
  - `hsm-signer.test.ts` - HSM signer unit tests
  - `cip14-fingerprint.test.ts` - CIP-14 asset fingerprint computation tests
  - `tx-build-helper.test.ts` - Transaction build helper utility tests

- **Production Deployment Guide**: `PRODUCTION_DEPLOYMENT.md` with deployment patterns (incl. BTP)

- **SAP Integration Examples**: New guide with detailed examples of SAP workflows integrated with ODATANO, including screenshots and ABAP code snippets for real-world use cases (e.g., invoice payment verification, tokenized asset management)

- **Security Guide**: `SECURITY.md` with best practices for secure deployment, key management, and external signing workflows

- **Postman Collection M3**: Pre-configured requests for all M3 endpoints (signing, Plutus, HSM)

- **2 New Transaction Actions** (Plutus Smart Contracts & Collateral):
  - `BuildPlutusSpendTransaction` - Spend UTxO locked at a Plutus validator script address (supports PlutusV3, redeemer/datum JSON, Ogmios execution unit evaluation, optional `inlineDatumJson` for state-machine continuing outputs)
  - `SetCollateral` - Ensure a dedicated ADA-only collateral UTxO exists for Plutus transactions (auto-checks address UTxOs, builds self-send if needed)

- **End-to-End Plutus Scripts**:
  - `lock-ada-at-script-preview.ts` - Lock ADA at a PlutusV3 script address with inline datum
  - `plutus-spend-preview.ts` - Spend locked UTxO with redeemer, verified on Preview testnet
  - `send-ada-hsm-preview.ts` - HSM signing workflow on Preview testnet
  - `sign-cbor.ts` - Offline CBOR signing (Cardano CLI pattern)

- **Plutus Parameterized Validator Support**:
  - `scriptParamsJson` on `BuildMintTransaction` and `BuildPlutusSpendTransaction` — apply UPLC parameters to unapplied validators, returns `scriptHash` (= policy ID)
  - `requiredSignersJson` — set `required_signers` in tx body for Plutus `extra_signatories` checks
  - `inlineDatumJson` on `BuildMintTransaction` — attach inline datum on minted token output (for spend validators that read `InlineDatum`)
  - `inlineDatumJson` on `BuildPlutusSpendTransaction` — attach inline datum on continuing output (state-machine patterns)
  - `mintRedeemerJson` — custom redeemer for minting policy (defaults to integer 0)
  - `fingerprint` — CIP-14 asset fingerprint (`asset1...`) returned in `BuildMintTransaction` response

- **`lockOnScript`** on `BuildMintTransaction` and `BuildPlutusSpendTransaction`:
  - When `true` and `scriptParamsJson` is provided, routes the output to the enterprise script address derived from the applied script hash
  - Returns `scriptAddress` (bech32) in the response — eliminates consumer-side script address computation
  - New `scriptAddress` field on `TransactionBuilds` entity

- **Extended Transaction Actions for Script Locking**:
  - `BuildSimpleAdaTransaction` now supports optional `outputDatumJson` and `assetsJson` — send ADA + native assets with inline datum to script addresses
  - `BuildMultiAssetTransaction` now supports optional `outputDatumJson` — attach inline datum when sending assets to script addresses

### Changed

- Architecture refactored to centralized App Context pattern
- Services now use `getCardanoIndexer()` instead of direct instantiation
- Test suite updated: 29 test files (19 unit + 10 integration), 1122 tests
- Enhanced error handling with signing-specific error cases

---

## [v0.2-milestone2] - 2025-01-25 - Milestone 2: Transaction Build & Submit

### Added

- **Transaction Builder Module**: Dual-builder architecture with CSL (Cardano Serialization Lib) and Buildooor engines
- **Transaction Types**: Support for 4 transaction types
  - Simple ADA transfers
  - Token minting with policy scripts
  - Multi-asset transfers (ADA + native tokens)
  - Transactions with metadata
- **6 Transaction Actions** (OData POST endpoints):
  - `BuildSimpleAdaTransaction` - Build simple ADA transfer
  - `BuildTransactionWithMetadata` - Build ADA transfer with metadata
  - `BuildMintTransaction` - Build token minting transaction
  - `BuildMultiAssetTransaction` - Build multi-asset transfer
  - `SubmitTransaction` - Submit signed transaction to Cardano
  - `SubmitSignedTransaction` - Submit externally built transaction
- **Ogmios Live Backend**: WebSocket-based real-time data access for protocol parameters, UTxO queries, and transaction submission
- **TX Builder Registry**: Factory pattern for runtime builder selection and initialization
- **End-to-End Example Scripts**:
  - `send-ada-preview.ts` - Simple ADA transfer workflow
  - `mint-token-preview.ts` - Token minting workflow
  - `send-ada-with-metadata-preview.ts` - Metadata transaction workflow
  - `send-multi-asset-preview.ts` - Multi-asset transfer workflow
- **Postman Collection M2**: Pre-configured requests for all transaction endpoints
- **Transaction Error Handling**: 5 specialized error scenarios
  - Insufficient funds (`ODATANO_INSUFFICIENT_FUNDS`)
  - Invalid input data (`ODATANO_INVALID_INPUT`)
  - Invalid signature (`ODATANO_TX_VALIDATION_FAILED`)
  - Network failure (`ODATANO_PROVIDER_UNAVAILABLE`)
  - Duplicate transaction (`ODATANO_TX_ALREADY_SUBMITTED`)
- **327 new tests** (6 new test suites): Ogmios Tests, Transaction builder tests (CSL, Buildooor), mocked submission tests, error handling tests
- **Transaction Workflow Documentation**: Build → Sign → Submit flow guide

### Changed

- Extended multi-provider architecture: Ogmios (live) + Blockfrost (primary historical) + Koios (fallback)
- Updated test suite: 692 tests across 19 test suites (from 340 tests / 11 suites)
- Enhanced error handling with 8 specialized error classes

### Technical Details

- UTXO selection: LargestFirstMultiAsset strategy
- Fee calculation: Based on current protocol parameters
- Output format: CBOR hex (unsigned transactions)
- External signing: Cardano CLI, browser wallets, hardware wallets supported

---

## [v0.1-milestone1] - 2024-12-29 - Milestone 1: OData Read Service

### Added

- **Project Infrastructure**
  - Public GitHub repository with Apache 2.0 license
  - SAP CAP project structure with complete scaffolding
  - CI/CD pipeline with automated tests on Node.js 20.x and 22.x
  - Code coverage reporting via Codecov (96%+ statement, 81%+ branch)
  - Docker deployment support

- **OData V4 Service** (`/odata/v4/cardano-odata`)
  - Full OData V4 query support: `$filter`, `$select`, `$expand`, `$top`, `$skip`, `$count`, `$orderby`
  - SAP Fiori UI annotations for rapid UI development
  - Multi-network support: mainnet, preview, preprod

- **18 Entities** defining Cardano Core Components:
  - `NetworkInformation` - Network statistics (supply, stake)
  - `Blocks` - Block headers
  - `Epochs` - Epoch summaries
  - `Transactions` - Transaction details with inputs/outputs
  - `TransactionInputs` - Inputs of a transaction
  - `TransactionOutputs` - Outputs of a transaction
  - `TransactionInputAssets` - Assets per transaction input
  - `TransactionOutputAssets` - Assets per transaction output
  - `TransactionMetadata` - Transaction metadata by tx + label
  - `Addresses` - Address balances and metadata
  - `AddressAssets` - Native assets at an address
  - `AddressUTxOs` - Unspent outputs at an address
  - `UTxOAssets` - Assets contained in a specific UTxO
  - `Pools` - Stake pools
  - `Accounts` - Stake accounts
  - `Dreps` - Delegated representatives
  - `AddressTransactions` - Address transaction history
  - `LedgerProtocolParameters` - Protocol parameters

- **15 Read Actions** (OData POST endpoints):
  - `GetNetworkInformation`
  - `GetBlockByHash`
  - `GetEpochByNumber`
  - `GetTransactionByHash`
  - `GetMetadataByTxHash`
  - `GetAddressByBech32`
  - `GetUTxOsByAddress`
  - `GetAssetsByAddress`
  - `GetPoolById`
  - `GetAccountByStakeAddress`
  - `GetDrepById`
  - `GetLatestTransactionsByAddress`
  - `GetLatestBlock`
  - `GetLatestEpoch`
  - `GetLedgerProtocolParameters`

- **Multi-Provider Architecture**
  - Blockfrost (primary, 8s timeout)
  - Koios (fallback, 10s timeout)
  - Automatic failover on timeout, network error, or backend error
  - Response normalization into canonical internal data model

- **Lazy On-Demand Indexing**
  - Data fetched from Cardano on first access
  - Persisted with TTL-based refresh (configurable via `INDEX_TTL_MS`)
  - Temporal entities: only currently valid rows returned
  - No background jobs; all refresh is request-driven

- **Input Validation**
  - Transaction/pool/drep IDs: 64-char hex validation
  - Addresses: network-aware bech32 validation
  - Stake addresses: network-aware bech32 stake HRP validation

- **340 Tests** across 11 test suites:
  - Integration tests for Blockfrost and Koios backends
  - OData query feature tests
  - Error handling and failover tests
  - Input validation tests

- **Documentation Package**
  - Quick Start Guide
  - Developer Guide (architecture, setup, development)
  - User Guide (deployment, querying, examples)
  - Docker Deployment Guide
  - Data Model Documentation
  - Indexing Concept Documentation
  - Error Handling Documentation
  - Postman Collection M1

### Technical Stack

- SAP CAP v9.x
- TypeScript v5.9
- Node.js v20.x / v22.x
- SQLite (persistent caching via @cap-js/sqlite)
- Jest v29.x (testing)

---

## Links

- [GitHub Repository](https://github.com/ODATANO/ODATANO)
- [v1.0 Release](https://github.com/ODATANO/ODATANO/releases/tag/v1.0)
- [Milestone 1 Release](https://github.com/ODATANO/ODATANO/releases/tag/v0.1-milestone1)
- [Milestone 2 Release](https://github.com/ODATANO/ODATANO/releases/tag/v0.2-milestone2)
- [Milestone 3 Release](https://github.com/ODATANO/ODATANO/releases/tag/v0.3-milestone3)
- [Catalyst Proposal](https://projectcatalyst.io/funds/14/sponsored-by-leftovers/sap-cardano-odata-v4-api-with-cap-and-sap-cardano-sdk)
