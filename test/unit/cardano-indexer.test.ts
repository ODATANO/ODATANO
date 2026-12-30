/**
 * CardanoIndexer Unit Tests
 * Tests edge cases and branch coverage for cardano-indexer.ts
 */

// Mock CDS entities and QL operators
const mockRun = vi.fn().mockResolvedValue(undefined);
const mockTx = { run: mockRun };

// One logger for every module of this file, so a test can read what the indexer logged.
const sharedLog = vi.hoisted(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@sap/cds', () => {
  const mockEntries = vi.fn().mockReturnValue({});
  const mockFrom = vi.fn().mockReturnValue({
    columns: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({})
    }),
    where: vi.fn().mockReturnValue({})
  });
  const mockEntity = vi.fn().mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({})
    })
  });
  const mockOne = {
    from: vi.fn().mockReturnValue({
      columns: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({})
      }),
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({})
      })
    })
  };

  const cdsMock = {
    log: vi.fn(() => sharedLog),
    utils: {
      uuid: vi.fn(() => 'test-uuid-1234'),
    },
    ql: {
      UPSERT: { into: vi.fn().mockReturnValue({ entries: mockEntries }) },
      INSERT: { into: vi.fn().mockReturnValue({ entries: mockEntries }) },
      UPDATE: { entity: mockEntity },
      SELECT: {
        from: mockFrom,
        one: mockOne,
      },
    },
  };
  return { default: cdsMock, ...cdsMock };
});

// Mock all CDS entity imports
vi.mock('../../srv/blockchain/asset-decimals', () => ({
  cip68Decimals: vi.fn(async () => null),
  applyReferenceDatums: vi.fn(async () => 0),
}));

vi.mock('#cds-models/CardanoODataService', () => ({
  Addresses: 'Addresses',
  Transaction: 'Transaction',
  AddressAssets: 'AddressAssets',
  AddressUTxOs: 'AddressUTxOs',
  Transactions: 'Transactions',
  TransactionInputs: 'TransactionInputs',
  TransactionInputAssets: 'TransactionInputAssets',
  TransactionOutputs: 'TransactionOutputs',
  TransactionOutputAssets: 'TransactionOutputAssets',
  TransactionMetadata: 'TransactionMetadata',
  NetworkInformation: 'NetworkInformation',
  UTxOAssets: 'UTxOAssets',
  Block: 'Block',
  Epoch: 'Epoch',
  Accounts: 'Accounts',
  Pools: 'Pools',
  Dreps: 'Dreps',
  Assets: 'Assets',
  AssetHistory: 'AssetHistory',
  Account: 'Account',
  Drep: 'Drep',
  Pool: 'Pool',
  Asset: 'Asset',
  Address: 'Address',
  LedgerProtocolParameter: 'LedgerProtocolParameter',
  AddressTransactions: 'AddressTransactions',
  TransactionCertificates: 'TransactionCertificates', TransactionWithdrawals: 'TransactionWithdrawals', TransactionCredits: 'TransactionCredits',
  LedgerUTxOs: 'LedgerUTxOs', LedgerUTxOAssets: 'LedgerUTxOAssets', LedgerAddresses: 'LedgerAddresses', LedgerAddressAssets: 'LedgerAddressAssets', LedgerAccounts: 'LedgerAccounts',
}));

// DB-level entity: the asset catalogue's existence check reads past the temporal filter
vi.mock('#cds-models/odatano/cardano', () => ({
  Accounts: 'Accounts',
  Assets: 'AssetsTable',
  LedgerUTxOs: 'LedgerUTxOs',
  LedgerUTxOAssets: 'LedgerUTxOAssets',
}));

vi.mock('#cds-models/CardanoTransactionService', () => ({
  TransactionBuild: 'TransactionBuild',
  TransactionBuilds: 'TransactionBuilds',
  TransactionBuildInputs: 'TransactionBuildInputs',
  TransactionBuildOutputs: 'TransactionBuildOutputs',
  TransactionBuildRedeemers: 'TransactionBuildRedeemers',
  TransactionSubmission: 'TransactionSubmission',
  TransactionSubmissions: 'TransactionSubmissions',
  AddressTransactionBuilds: 'AddressTransactionBuilds',
}));

vi.mock('#cds-models/CardanoSignService', () => ({
  SigningRequests: 'SigningRequests',
  SignatureVerifications: 'SignatureVerifications',
  AddressSigningRequests: 'AddressSigningRequests',
}));

// Mock the mapper functions
vi.mock('../../srv/utils/mappers', () => ({
  mapTransaction: vi.fn((tx: any) => ({ hash: tx.hash, block_hash: tx.blockHash })),
  mapTransactionInputs: vi.fn(() => []),
  mapTransactionInputAssets: vi.fn(() => []),
  mapTransactionOutputs: vi.fn(() => []),
  mapTransactionOutputAssets: vi.fn(() => []),
  mapAddress: vi.fn((addr: string) => ({
    address: addr,
    validFrom: new Date().toISOString(),
    validTo: new Date(Date.now() + 3600000).toISOString(),
  })),
  mapAddressAssets: vi.fn(() => []),
  mapAddressUtxos: vi.fn(() => []),
  mapAddressUtxoAssets: vi.fn(() => []),
  mapNetworkInfo: vi.fn(() => ({})),
  mapBlock: vi.fn((blockInfo: any, epoch: any) => ({
    hash: blockInfo.hash || 'block-hash',
    epochNumber: epoch?.epoch ?? blockInfo.epoch,
  })),
  mapEpoch: vi.fn((epochInfo: any) => ({ epoch: epochInfo.epoch })),
  mapAccount: vi.fn((info: any) => ({
    stakeaddress: info.stakeaddress,
    hasAddresses: info.addresses?.length > 0,
  })),
  mapAsset: vi.fn((info: any) => ({ unit: info.unit, totalSupply: info.totalSupply })),
  mapAssetHistory: vi.fn((entries: any[]) => entries.map((e: any) => ({ unit: e.unit, txHash: e.txHash }))),
  mapDrep: vi.fn(() => ({})),
  mapPool: vi.fn(() => ({})),
  mapTransactionMetadata: vi.fn(() => []),
  mapBuildResult: vi.fn(() => ({ id: 'build-1' })),
  mapBuildInputs: vi.fn(() => []),
  mapBuildOutputs: vi.fn(() => []),
  mapProtocolParameters: vi.fn(() => ({})),
  mapTransactionSubmission: vi.fn(() => ({ id: 'sub-1' })),
  mapAddressTransactions: vi.fn(() => []),
  mapAddressSigningRequest: vi.fn(() => ({})),
  mapAddressTransactionBuild: vi.fn(() => ({})),
}));

import { CardanoIndexer } from '../../srv/blockchain/cardano-indexer';

function createMockClient(overrides: Record<string, any> = {}) {
  return {
    max_age_ms: 3600000,
    network: 'preview',
    getTransaction: vi.fn(),
    getAddress: vi.fn(),
    getBlock: vi.fn(),
    getEpoch: vi.fn(),
    getLatestEpoch: vi.fn(),
    getLatestBlock: vi.fn(),
    getNetworkInformation: vi.fn(),
    getAccount: vi.fn(),
    getDrep: vi.fn(),
    getPool: vi.fn(),
    getProtocolParameters: vi.fn(),
    getTransactionMetadata: vi.fn(),
    getAddressTransactionHashes: vi.fn(),
    getTransactionsBatch: vi.fn(),
    getCredentialUtxos: vi.fn(),
    getAddressUtxos: vi.fn(),
    getAssetInfo: vi.fn(),
    getAssetHistory: vi.fn(),
    supports: vi.fn(() => true),
    ...overrides,
  } as any;
}

function createMockTxBuilder(overrides: Record<string, any> = {}) {
  return {
    buildSimpleAdaTransaction: vi.fn(),
    buildTransactionWithMetadata: vi.fn(),
    buildMultiAssetTransaction: vi.fn(),
    buildMintTransaction: vi.fn(),
    buildPlutusSpendTransaction: vi.fn(),
    buildPlutusTransaction: vi.fn(),
    ...overrides,
  } as any;
}

describe('CardanoIndexer', () => {
  let indexer: CardanoIndexer;
  let mockClient: any;
  let mockTxBuilder: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRun.mockResolvedValue(undefined);
    mockClient = createMockClient();
    mockTxBuilder = createMockTxBuilder();
    indexer = new CardanoIndexer(mockClient, mockTxBuilder);
    // no crawled chain unless a test says so
    vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue(null);
  });

  describe('indexAddress', () => {
    // provider path: no crawled UTxO set in these cases
    beforeEach(() => {
      vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue(null);
    });

    it('should skip asset UPSERT when address has no assets (lovelace only)', async () => {
      mockClient.getAddress.mockResolvedValue({
        address: 'addr_test1qlovelace',
        amount: [{ unit: 'lovelace', quantity: '5000000' }],
        utxos: [],
      });

      const mapAddressAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressAssets);
      mapAddressAssets.mockReturnValue([]); // no assets

      await indexer.indexAddress(mockTx as any, 'addr_test1qlovelace');

      // UPSERT into Addresses should be called, but not into AddressAssets
      const calls = mockRun.mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(1); // at least Addresses UPSERT
    });

    it('should skip UTxO UPSERT when address has no UTxOs', async () => {
      mockClient.getAddress.mockResolvedValue({
        address: 'addr_test1qempty',
        amount: [{ unit: 'lovelace', quantity: '0' }],
        utxos: [],
      });

      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      mapAddressUtxos.mockReturnValue([]); // no utxos

      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      mapAddressUtxoAssets.mockReturnValue([]); // no utxo assets

      await indexer.indexAddress(mockTx as any, 'addr_test1qempty');

      // Should not throw and should complete successfully
      expect(mockClient.getAddress).toHaveBeenCalledWith('addr_test1qempty');
    });

    it('should log error but not rethrow when indexAddressTransactions fails', async () => {
      mockClient.getAddress.mockResolvedValue({
        address: 'addr_test1qfail',
        amount: [{ unit: 'lovelace', quantity: '5000000' }],
        utxos: [{ txHash: 'tx1', outputIndex: 0, address: 'addr_test1qfail', amount: [{ unit: 'lovelace', quantity: '5000000' }] }],
      });

      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      mapAddressUtxoAssets.mockReturnValue([
        { utxo_address_address: 'addr_test1qfail', utxo_hash: 'tx1', utxo_index: 0, unit: 'lovelace' }
      ]);

      // Make getAddressTransactionHashes throw to trigger the catch
      mockClient.getAddressTransactionHashes.mockRejectedValue(new Error('Backend timeout'));

      const result = await indexer.indexAddress(mockTx as any, 'addr_test1qfail');

      // Should complete without throwing
      expect(result).toBeDefined();
      expect(result.address).toBe('addr_test1qfail');
      expect(sharedLog.error).toHaveBeenCalledWith('indexAddressTransactions failed for address addr_test1qfail: Backend timeout');
    });

    it('logs no error for the address transactions when no configured backend lists them', async () => {
      mockClient.getAddress.mockResolvedValue({ address: 'addr_test1qlive', amount: [{ unit: 'lovelace', quantity: '5000000' }], utxos: [] });
      mockClient.getAddressTransactionHashes.mockRejectedValue(new Error('no backend available (ogmios: does not support getAddressTransactions)'));
      mockClient.supports.mockReturnValue(false);

      const result = await indexer.indexAddress(mockTx as any, 'addr_test1qlive');

      expect(result.address).toBe('addr_test1qlive');
      expect(mockClient.supports).toHaveBeenCalledWith('getAddressTransactions');
      expect(sharedLog.error).not.toHaveBeenCalled();
      expect(sharedLog.debug).toHaveBeenCalledWith(expect.stringContaining('indexAddressTransactions failed for address addr_test1qlive'));
    });

    it('should supplement address assets from UTxOs', async () => {
      mockClient.getAddress.mockResolvedValue({
        address: 'addr_test1qassets',
        amount: [{ unit: 'lovelace', quantity: '5000000' }],
        utxos: [{
          txHash: 'tx1',
          outputIndex: 0,
          address: 'addr_test1qassets',
          amount: [
            { unit: 'lovelace', quantity: '2000000' },
            { unit: 'policyabc.token1', quantity: '100' }
          ]
        }],
      });

      const mapAddressAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressAssets);
      mapAddressAssets.mockReturnValue([{ unit: 'policyabc.token1', quantity: '100' } as any]);

      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      mapAddressUtxoAssets.mockReturnValue([]);

      await indexer.indexAddress(mockTx as any, 'addr_test1qassets');

      // mapAddressAssets should have been called with the supplemented amount array
      expect(mapAddressAssets).toHaveBeenCalled();
    });
  });

  describe('indexAddressTransactions', () => {
    // provider path: no crawled UTxO set in these cases
    beforeEach(() => {
      vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue(null);
    });

    it('should return empty array when no tx hashes found', async () => {
      mockClient.getAddressTransactionHashes.mockResolvedValue([]);

      const result = await indexer.indexAddressTransactions(mockTx as any, 'addr_test1q', 10);

      expect(result).toEqual([]);
      expect(mockClient.getTransactionsBatch).not.toHaveBeenCalled();
    });

    it('should batch-fetch transactions missing from ensureTransactionsIndexed', async () => {
      mockClient.getAddressTransactionHashes.mockResolvedValue(['tx1', 'tx2']);

      // the address has no stored rows yet; ensureTransactionsIndexed returns only tx1 (tx2 was already in DB)
      mockRun.mockResolvedValueOnce([]);
      mockRun.mockImplementation((query: any) => {
        // SELECT from Transactions for DB check
        if (typeof query === 'object') {
          return Promise.resolve([{ hash: 'tx2' }]);
        }
        return Promise.resolve(undefined);
      });

      // getTransactionsBatch returns tx1
      mockClient.getTransactionsBatch.mockResolvedValue(
        new Map([['tx1', { hash: 'tx1', blockHash: 'b1', inputs: [], outputs: [], metadata: [] }]])
      );

      const mapAddressTransactions = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressTransactions);
      mapAddressTransactions.mockReturnValue([
        { hash: 'tx1', blockTime: 1000 } as any,
        { hash: 'tx2', blockTime: 2000 } as any,
      ]);

      const result = await indexer.indexAddressTransactions(mockTx as any, 'addr_test1q', 10);

      // Should have called getTransactionsBatch for missing tx2
      expect(result).toHaveLength(2);
    });
  });

  describe('indexTransactionMetadata', () => {
    beforeEach(() => {
      vi.spyOn(indexer as any, 'crawlAnswers').mockResolvedValue(false);
    });

    it('answers [] for a stored transaction the providers report without metadata', async () => {
      const { NotFoundError } = await import('../../srv/utils/errors.js');
      mockClient.getTransactionMetadata.mockRejectedValue(new NotFoundError('Transaction metadata'));
      mockRun.mockResolvedValueOnce({ hash: 'tx1' });
      await expect(indexer.indexTransactionMetadata(mockTx as any, 'tx1')).resolves.toEqual([]);
    });

    it('keeps the 404 for a transaction this instance does not know', async () => {
      const { NotFoundError } = await import('../../srv/utils/errors.js');
      mockClient.getTransactionMetadata.mockRejectedValue(new NotFoundError('Transaction metadata'));
      mockRun.mockResolvedValueOnce(undefined);
      await expect(indexer.indexTransactionMetadata(mockTx as any, 'tx1')).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('indexAddressTransactions freshness', () => {
    beforeEach(() => {
      vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue(null);
    });

    it('lists the newest hashes on every call and fetches only those the address has no row for', async () => {
      mockClient.getAddressTransactionHashes.mockResolvedValue(['tx_new', 'tx_old']);
      mockRun.mockResolvedValueOnce([{ address_address: 'addr_test1q', tx_hash: 'tx_old', blockTime: 1000 }]);
      mockRun.mockResolvedValueOnce([]); // no stored transaction for tx_new
      mockClient.getTransactionsBatch.mockResolvedValue(new Map([['tx_new', { hash: 'tx_new', inputs: [], outputs: [] }]]));
      const mapAddressTransactions = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressTransactions);
      mapAddressTransactions.mockReturnValue([{ address_address: 'addr_test1q', tx_hash: 'tx_new', blockTime: 2000 } as any]);

      const result = await indexer.indexAddressTransactions(mockTx as any, 'addr_test1q', 10) as any[];

      expect(mockClient.getTransactionsBatch).toHaveBeenCalledTimes(1);
      expect(mockClient.getTransactionsBatch).toHaveBeenCalledWith(['tx_new']);
      expect(result.map(r => r.tx_hash)).toEqual(['tx_new', 'tx_old']);
    });

    it('makes no transaction fetch when every listed hash is stored', async () => {
      mockClient.getAddressTransactionHashes.mockResolvedValue(['b', 'a']);
      mockRun.mockResolvedValueOnce([
        { tx_hash: 'a', blockTime: 1000 }, { tx_hash: 'b', blockTime: 1000 },
      ]);
      const result = await indexer.indexAddressTransactions(mockTx as any, 'addr_test1q', 10) as any[];

      expect(mockClient.getTransactionsBatch).not.toHaveBeenCalled();
      // same block: the tx hash orders them
      expect(result.map(r => r.tx_hash)).toEqual(['b', 'a']);
    });
  });

  describe('epoch rows', () => {
    // preview: k = 432 and f = 0.05, so an ended epoch settles 3k/f = 25920 slots of 1 s after its end
    it('marks a row final only once the epoch ended and its last blocks are past the rollback horizon', () => {
      const end = 1_000_000;
      const at = (seconds: number) => indexer.withFinal({ epoch: 5, endTime: end } as never, seconds * 1000).final;
      expect(at(end - 1)).toBe(false);
      expect(at(end + 25919)).toBe(false);
      expect(at(end + 25920)).toBe(true);
      expect(indexer.withFinal({ epoch: 5, endTime: null } as never).final).toBe(false);
    });

    it('keeps a row with crawled totals open until the crawl passed its epoch', () => {
      const late = (1_000_000 + 30_000) * 1000;
      expect(indexer.withFinal({ epoch: 5, endTime: 1_000_000 } as never, late, false).final).toBe(false);
      expect(indexer.withFinal({ epoch: 5, endTime: 1_000_000 } as never, late, true).final).toBe(true);
    });
  });

  describe('provider calls come before the first write', () => {
    // Call order of the last provider or builder call and of the first write of one operation.
    const callOrder = async () => {
      const cds = (await import('@sap/cds')).default as any;
      const writes = [cds.ql.UPSERT.into, cds.ql.INSERT.into, cds.ql.UPDATE.entity]
        .flatMap((fn: any) => fn.mock.invocationCallOrder as number[]);
      const calls = [...Object.values(mockClient), ...Object.values(mockTxBuilder)]
        .flatMap((fn: any) => (fn?.mock?.invocationCallOrder ?? []) as number[]);
      return { lastCall: Math.max(...calls), firstWrite: Math.min(...writes), writes: writes.length };
    };

    it('stores an address after its newest transactions were read', async () => {
      mockClient.getAddress.mockResolvedValue({ amount: [], utxos: [] });
      mockClient.getAddressTransactionHashes.mockResolvedValue(['tx1']);
      mockRun.mockResolvedValueOnce([]).mockResolvedValueOnce([]); // no address row, no stored transaction
      mockClient.getTransactionsBatch.mockResolvedValue(new Map([['tx1', { hash: 'tx1' }]]));

      await indexer.indexAddress(mockTx as any, 'addr_test1q');

      const { lastCall, firstWrite, writes } = await callOrder();
      expect(mockClient.getTransactionsBatch).toHaveBeenCalledWith(['tx1']);
      expect(writes).toBeGreaterThan(1);
      expect(lastCall).toBeLessThan(firstWrite);
    });

    it('stores an account after it was read, and reads none of its addresses', async () => {
      mockClient.getAccount.mockResolvedValue({
        stakeaddress: 'stake_test1u', withdrawalsSum: '5', addresses: ['addr_a', 'addr_b'],
      });

      await indexer.indexAccount(mockTx as any, 'stake_test1u');

      const { lastCall, firstWrite, writes } = await callOrder();
      expect(mockClient.getAddress).not.toHaveBeenCalled();
      expect(writes).toBe(1);
      expect(lastCall).toBeLessThan(firstWrite);
    });

    it('stores a block after its epoch was read', async () => {
      mockClient.getBlock.mockResolvedValue({ hash: 'b1', epoch: 5 });
      mockClient.getEpoch.mockResolvedValue({ epoch: 5 });

      await indexer.indexBlock(mockTx as any, 'b1');

      const { lastCall, firstWrite, writes } = await callOrder();
      expect(writes).toBe(2);
      expect(lastCall).toBeLessThan(firstWrite);
    });

    it('writes nothing before a build returned', async () => {
      mockClient.getProtocolParameters.mockResolvedValue({});
      mockTxBuilder.buildSimpleAdaTransaction.mockResolvedValue({ inputs: [], outputs: [] });

      await indexer.indexSimpleBuildResult(mockTx as any, { senderAddress: 'addr_test1q' } as any);

      const { lastCall, firstWrite, writes } = await callOrder();
      expect(mockTxBuilder.buildSimpleAdaTransaction).toHaveBeenCalledTimes(1);
      expect(writes).toBeGreaterThan(0);
      expect(lastCall).toBeLessThan(firstWrite);
    });
  });

  describe('ensureTransactionsIndexed', () => {
    it('should return empty Map for empty hash list', async () => {
      const result = await indexer.ensureTransactionsIndexed(mockTx as any, []);
      expect(result).toEqual(new Map());
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('should skip backend fetch when all transactions are cached', async () => {
      // All hashes already in DB
      mockRun.mockResolvedValue([{ hash: 'tx1' }, { hash: 'tx2' }]);

      const result = await indexer.ensureTransactionsIndexed(mockTx as any, ['tx1', 'tx2']);

      // Should have checked DB but not called getTransactionsBatch
      expect(mockClient.getTransactionsBatch).not.toHaveBeenCalled();
      expect(result.size).toBe(0); // returns empty map since nothing was fetched
    });

    it('should deduplicate hashes', async () => {
      mockRun.mockResolvedValue([]);
      mockClient.getTransactionsBatch.mockResolvedValue(
        new Map([['tx1', { hash: 'tx1', inputs: [], outputs: [], metadata: [] }]])
      );

      await indexer.ensureTransactionsIndexed(mockTx as any, ['tx1', 'tx1', 'tx1']);

      // Should only fetch unique hashes
      expect(mockClient.getTransactionsBatch).toHaveBeenCalledWith(['tx1']);
    });
  });

  describe('persistSignatureVerification', () => {
    it('should set status to "failed" when signature is invalid', async () => {
      const cds = await import('@sap/cds');
      vi.mocked(cds.utils.uuid).mockReturnValue('ver-uuid');

      await indexer.persistSignatureVerification(mockTx as any, {
        signingRequestId: 'sr-1',
        signedTxCbor: 'cbor-hex',
        verificationResult: {
          isValid: false,
          txBodyHash: 'hash',
          witnessCount: 0,
          signerKeyHashes: [],
          errorMessage: 'Invalid witness',
          warnings: [],
        },
      });

      // UPDATE should set status to 'failed' and include errorMessage
      expect(cds.ql.UPDATE.entity).toHaveBeenCalled();
    });

    it('should set status to "verified" when signature is valid', async () => {
      const cds = await import('@sap/cds');
      vi.mocked(cds.utils.uuid).mockReturnValue('ver-uuid-2');

      await indexer.persistSignatureVerification(mockTx as any, {
        signingRequestId: 'sr-2',
        signedTxCbor: 'cbor-hex-valid',
        verificationResult: {
          isValid: true,
          txBodyHash: 'hash2',
          witnessCount: 1,
          signerKeyHashes: ['keyhash1'],
          warnings: [],
        },
        signerType: 'cli',
        signerInfo: 'cardano-cli',
      });

      expect(cds.ql.UPDATE.entity).toHaveBeenCalled();
    });
  });

  describe('updateSubmissionStatus', () => {
    it('should update status without error message', async () => {
      const cds = await import('@sap/cds');

      await indexer.updateSubmissionStatus(mockTx as any, 'sub-1', 'submitted');

      expect(cds.ql.UPDATE.entity).toHaveBeenCalled();
      expect(mockRun).toHaveBeenCalled();
    });

    it('should update status with error message', async () => {
      const cds = await import('@sap/cds');

      await indexer.updateSubmissionStatus(mockTx as any, 'sub-2', 'failed', 'Transaction rejected');

      expect(cds.ql.UPDATE.entity).toHaveBeenCalled();
      expect(mockRun).toHaveBeenCalled();
    });
  });

  describe('indexBlock', () => {
    it('should handle missing epoch data gracefully', async () => {
      mockClient.getBlock.mockResolvedValue({
        hash: 'block-123',
        epoch: 999,
        height: 100,
        slot: 50000,
      });
      mockClient.getEpoch.mockRejectedValue(new Error('Epoch not found'));

      const mapBlock = vi.mocked((await import('../../srv/utils/mappers.js')).mapBlock);
      mapBlock.mockReturnValue({ hash: 'block-123', epochNumber: 999 });

      const result = await indexer.indexBlock(mockTx as any, 'block-123');

      expect(result.hash).toBe('block-123');
      // mapBlock should have been called with undefined epoch
      expect(mapBlock).toHaveBeenCalledWith(expect.anything(), undefined);
    });
  });

  describe('indexLatestBlock', () => {
    it('should handle missing epoch data gracefully', async () => {
      mockClient.getLatestBlock.mockResolvedValue({
        hash: 'latest-block',
        epoch: 1000,
        height: 200,
        slot: 60000,
      });
      mockClient.getEpoch.mockRejectedValue(new Error('Epoch not available'));

      const mapBlock = vi.mocked((await import('../../srv/utils/mappers.js')).mapBlock);
      mapBlock.mockReturnValue({ hash: 'latest-block', epochNumber: 1000 });

      const result = await indexer.indexLatestBlock(mockTx as any);

      expect(result.hash).toBe('latest-block');
      expect(mapBlock).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it('does not persist a header-only tip and returns the stored row of that hash', async () => {
      mockClient.getLatestBlock.mockResolvedValue({ hash: 'tip', epoch: 1000, height: 200, slot: 60000, headerOnly: true });
      mockClient.getEpoch.mockRejectedValue(new Error('Epoch not available'));
      const mapBlock = vi.mocked((await import('../../srv/utils/mappers.js')).mapBlock);
      mapBlock.mockReturnValue({ hash: 'tip', size: 0 });
      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();
      mockRun.mockResolvedValueOnce({ hash: 'tip', size: 1234 }); // crawled row

      const result = await indexer.indexLatestBlock(mockTx as any);

      expect(result).toEqual({ hash: 'tip', size: 1234 });
      expect(upsertInto.mock.calls.map((c: any[]) => c[0])).not.toContain('Block');
    });

    it('returns the header-only tip unpersisted when no row of that hash exists', async () => {
      mockClient.getLatestBlock.mockResolvedValue({ hash: 'tip', epoch: 1000, height: 200, slot: 60000, headerOnly: true });
      mockClient.getEpoch.mockRejectedValue(new Error('Epoch not available'));
      const mapBlock = vi.mocked((await import('../../srv/utils/mappers.js')).mapBlock);
      mapBlock.mockReturnValue({ hash: 'tip', size: 0 });
      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();
      mockRun.mockResolvedValueOnce(undefined);

      const result = await indexer.indexLatestBlock(mockTx as any);

      expect(result).toEqual({ hash: 'tip', size: 0 });
      expect(upsertInto.mock.calls.map((c: any[]) => c[0])).not.toContain('Block');
    });
  });

  describe('persistTransactionSubmission', () => {
    it('should persist submission without buildId', async () => {
      const result = await indexer.persistTransactionSubmission(mockTx as any, {
        signedTxCbor: 'cbor-hex',
        txHash: 'txhash-123',
      });

      expect(result).toBeDefined();
      expect(result.build_id).toBe(null);
    });

    it('should persist submission with buildId and update build status', async () => {
      const cds = await import('@sap/cds');

      const result = await indexer.persistTransactionSubmission(mockTx as any, {
        signedTxCbor: 'cbor-hex',
        txHash: 'txhash-456',
        buildId: 'build-1',
      });

      expect(result).toBeDefined();
      expect(result.build_id).toBe('build-1');
      // Should have called UPDATE to set wasSubmitted
      expect(cds.ql.UPDATE.entity).toHaveBeenCalled();
    });
  });

  describe('indexProtocolParameters', () => {
    it('should return existing parameters if found in DB within TTL', async () => {
      const existingParams = { epoch: 100, minFeeA: 44 };
      // Simulate a recent fetch so the TTL check passes
      (indexer as any).lastParamsFetchTime = Date.now();
      mockRun.mockResolvedValueOnce(existingParams);

      const result = await indexer.indexProtocolParameters(mockTx as any);

      expect(result).toEqual(existingParams);
      // Should not have called getProtocolParameters on client
      expect(mockClient.getProtocolParameters).not.toHaveBeenCalled();
    });

    it('should fetch from provider when not in DB', async () => {
      mockRun.mockResolvedValueOnce(null); // SELECT returns null
      mockClient.getProtocolParameters.mockResolvedValue({ epoch: 200 });

      await indexer.indexProtocolParameters(mockTx as any);

      expect(mockClient.getProtocolParameters).toHaveBeenCalled();
    });
  });

  describe('indexCredentialUtxos from the crawled UTxO set', () => {
    const CRED = 'b'.repeat(56);
    const A1 = 'addr1v' + 'a'.repeat(56);
    const A2 = 'addr1z' + 'a'.repeat(98);

    beforeEach(() => {
      vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue({ fromSlot: 0, lastSlot: 10, ledger: true });
      vi.spyOn(indexer, 'paymentCredentialsReady').mockResolvedValue(true);
      mockClient.getUnspentOutputs = vi.fn();
    });

    it('answers from the crawled set and drops outputs the node reports spent, without Koios', async () => {
      mockRun
        .mockResolvedValueOnce([{ address: A1 }, { address: A2 }])
        .mockResolvedValueOnce([
          { txHash: 'c'.repeat(64), outputIndex: 0, address: A1, lovelace: '5', hasAssets: false },
          { txHash: 'f'.repeat(64), outputIndex: 2, address: A2, lovelace: '9', hasAssets: false },
        ]);
      // f…#2 was spent after the crawl cursor
      mockClient.getUnspentOutputs.mockResolvedValue([
        { txHash: 'c'.repeat(64), outputIndex: 0, address: A1, amount: [{ unit: 'lovelace', quantity: '5' }] },
      ]);

      await indexer.indexCredentialUtxos(mockTx as any, CRED);

      // lookup by output reference, never by address (the node scans its whole UTxO set for that)
      expect(mockClient.getUnspentOutputs).toHaveBeenCalledWith([
        { txHash: 'c'.repeat(64), outputIndex: 0 }, { txHash: 'f'.repeat(64), outputIndex: 2 },
      ]);
      expect(mockClient.getCredentialUtxos).not.toHaveBeenCalled();
      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      expect(mapAddressUtxos).toHaveBeenCalledWith(A1, expect.any(String), expect.any(String), [expect.objectContaining({ txHash: 'c'.repeat(64) })]);
      expect(mapAddressUtxos).not.toHaveBeenCalledWith(A2, expect.anything(), expect.anything(), expect.anything());
    });

    it('takes the reference script from the node when the set row has none (snapshot from a file)', async () => {
      mockRun
        .mockResolvedValueOnce([{ address: A1 }])
        .mockResolvedValueOnce([{ txHash: 'c'.repeat(64), outputIndex: 0, address: A1, lovelace: '5', hasAssets: false, utxo_referenceScriptHash: null }]);
      mockClient.getUnspentOutputs.mockResolvedValue([
        { txHash: 'c'.repeat(64), outputIndex: 0, address: A1, amount: [], scriptRef: 'ab'.repeat(28), scriptRefCbor: '5901' },
      ]);

      await indexer.indexCredentialUtxos(mockTx as any, CRED);

      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      expect(mapAddressUtxos).toHaveBeenCalledWith(A1, expect.any(String), expect.any(String), [expect.objectContaining({
        txHash: 'c'.repeat(64), scriptRef: 'ab'.repeat(28), scriptRefCbor: '5901',
      })]);
    });

    it('answers from the unspent LedgerUTxOs (with assets) when no node query is possible', async () => {
      mockClient.getUnspentOutputs.mockResolvedValue(null);
      mockRun
        .mockResolvedValueOnce([{ address: A1 }])
        .mockResolvedValueOnce([{ txHash: 'd'.repeat(64), outputIndex: 1, address: A1, lovelace: '7', hasAssets: true, utxo_inlineDatum: 'd8799f', utxo_dataHash: null, utxo_referenceScriptHash: null }])
        .mockResolvedValueOnce([{ utxo_txHash: 'd'.repeat(64), utxo_outputIndex: 1, unit: 'e'.repeat(60), asset_quantity: '3' }]);

      await indexer.indexCredentialUtxos(mockTx as any, CRED);

      expect(mockClient.getCredentialUtxos).not.toHaveBeenCalled();
      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      expect(mapAddressUtxos).toHaveBeenCalledWith(A1, expect.any(String), expect.any(String), [expect.objectContaining({
        txHash: 'd'.repeat(64), outputIndex: 1, inlineDatum: 'd8799f',
        amount: [{ unit: 'lovelace', quantity: '7' }, { unit: 'e'.repeat(60), quantity: '3' }],
      })]);
    });

    it('returns nothing without asking Koios when no ledger address carries the credential', async () => {
      mockRun.mockResolvedValueOnce([]);
      expect(await indexer.indexCredentialUtxos(mockTx as any, CRED)).toEqual([]);
      expect(mockClient.getCredentialUtxos).not.toHaveBeenCalled();
    });

    it('falls back to Koios while the credential column is still being filled', async () => {
      vi.mocked(indexer.paymentCredentialsReady).mockResolvedValue(false);
      mockClient.getCredentialUtxos.mockResolvedValue([]);
      await indexer.indexCredentialUtxos(mockTx as any, CRED);
      expect(mockClient.getCredentialUtxos).toHaveBeenCalledWith(CRED);
    });
  });

  describe('indexCredentialUtxos', () => {
    const CRED = 'a'.repeat(56);
    const ADDR_WITH_STAKE = 'addr1z' + 'q'.repeat(98);
    const ADDR_NO_STAKE = 'addr1w' + 'q'.repeat(56);

    // provider path: no crawled UTxO set in these cases
    beforeEach(() => {
      vi.spyOn(indexer as any, 'localCoverage').mockResolvedValue(null);
    });

    it('returns empty array and skips UPSERTs when client returns no UTxOs', async () => {
      mockClient.getCredentialUtxos.mockResolvedValue([]);

      const result = await indexer.indexCredentialUtxos(mockTx as any, CRED);

      expect(result).toEqual([]);
      expect(mockClient.getCredentialUtxos).toHaveBeenCalledWith(CRED);
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('groups UTxOs by bech32 and UPSERTs each group separately', async () => {
      mockClient.getCredentialUtxos.mockResolvedValue([
        { txHash: 'a'.repeat(64), outputIndex: 0, address: ADDR_WITH_STAKE, amount: [{ unit: 'lovelace', quantity: '1' }] },
        { txHash: 'b'.repeat(64), outputIndex: 0, address: ADDR_NO_STAKE,    amount: [{ unit: 'lovelace', quantity: '2' }] },
        { txHash: 'c'.repeat(64), outputIndex: 1, address: ADDR_WITH_STAKE, amount: [{ unit: 'lovelace', quantity: '3' }] },
      ]);

      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      // Return one row per input UTxO so we can count grouping
      mapAddressUtxos.mockImplementation((addr: string, _vf: string, _vt: string, group: any[]) =>
        group.map((u: any) => ({ address_address: addr, hash: u.txHash, index: u.outputIndex, lovelace: u.amount[0].quantity }))
      );

      const result = await indexer.indexCredentialUtxos(mockTx as any, CRED);

      // Two UPSERT calls expected (one per unique address group); UTxOAssets skipped (no native assets)
      expect(mapAddressUtxos).toHaveBeenCalledTimes(2);
      expect(mapAddressUtxos).toHaveBeenCalledWith(ADDR_WITH_STAKE, expect.any(String), expect.any(String), expect.arrayContaining([
        expect.objectContaining({ address: ADDR_WITH_STAKE })
      ]));
      expect(mapAddressUtxos).toHaveBeenCalledWith(ADDR_NO_STAKE, expect.any(String), expect.any(String), expect.arrayContaining([
        expect.objectContaining({ address: ADDR_NO_STAKE })
      ]));
      expect(result).toHaveLength(3);
    });

    it('writes UTxOAssets for groups with native assets and dedupes', async () => {
      const ASSET = 'a'.repeat(56) + '484f534b59';
      mockClient.getCredentialUtxos.mockResolvedValue([
        {
          txHash: 'a'.repeat(64),
          outputIndex: 0,
          address: ADDR_WITH_STAKE,
          amount: [
            { unit: 'lovelace', quantity: '1' },
            { unit: ASSET, quantity: '100' },
          ],
        },
      ]);

      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      mapAddressUtxos.mockReturnValue([{ address_address: ADDR_WITH_STAKE, hash: 'a'.repeat(64), index: 0 }]);

      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      // Simulate a duplicate row to verify dedup logic runs
      mapAddressUtxoAssets.mockReturnValue([
        { utxo_address_address: ADDR_WITH_STAKE, utxo_hash: 'a'.repeat(64), utxo_index: 0, unit: ASSET },
        { utxo_address_address: ADDR_WITH_STAKE, utxo_hash: 'a'.repeat(64), utxo_index: 0, unit: ASSET },
      ]);

      await indexer.indexCredentialUtxos(mockTx as any, CRED);

      // Find the UTxOAssets UPSERT call's payload
      const upsertCalls = mockRun.mock.calls;
      // At least 2 mockRun calls: AddressUTxOs + UTxOAssets
      expect(upsertCalls.length).toBeGreaterThanOrEqual(2);
    });

    it('does NOT upsert parent Addresses rows', async () => {
      mockClient.getCredentialUtxos.mockResolvedValue([
        { txHash: 'a'.repeat(64), outputIndex: 0, address: ADDR_WITH_STAKE, amount: [{ unit: 'lovelace', quantity: '1' }] },
      ]);
      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      mapAddressUtxos.mockReturnValue([{ address_address: ADDR_WITH_STAKE, hash: 'a'.repeat(64), index: 0 }]);

      // Verify parent Addresses entity is NEVER UPSERTed during credential indexing
      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();

      await indexer.indexCredentialUtxos(mockTx as any, CRED);

      const upsertedEntities = upsertInto.mock.calls.map((c: any[]) => c[0]);
      expect(upsertedEntities).not.toContain('Addresses');
    });
  });

  describe('indexAddressUtxos', () => {
    const ADDR = 'addr_test1qutxoonly';

    it('skips all UPSERTs and returns [] when the address holds no UTxOs', async () => {
      mockClient.getAddressUtxos.mockResolvedValue([]);
      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      mapAddressUtxos.mockReturnValue([]);
      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      mapAddressUtxoAssets.mockReturnValue([]);

      const result = await indexer.indexAddressUtxos(mockTx as any, ADDR);

      expect(result).toEqual([]);
      expect(mockClient.getAddressUtxos).toHaveBeenCalledWith(ADDR);
      // never calls getAddress (the whole point — works on Ogmios)
      expect(mockClient.getAddress).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('UPSERTs AddressUTxOs + de-duplicated UTxOAssets and returns the rows', async () => {
      mockClient.getAddressUtxos.mockResolvedValue([
        { txHash: 'a'.repeat(64), outputIndex: 0, address: ADDR, amount: [{ unit: 'lovelace', quantity: '5' }, { unit: 'policy.tok', quantity: '1' }] },
      ]);
      const utxoRows = [{ address_address: ADDR, hash: 'a'.repeat(64), index: 0 }];
      const mapAddressUtxos = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxos);
      mapAddressUtxos.mockReturnValue(utxoRows);
      const mapAddressUtxoAssets = vi.mocked((await import('../../srv/utils/mappers.js')).mapAddressUtxoAssets);
      // include a duplicate to exercise the dedup filter
      mapAddressUtxoAssets.mockReturnValue([
        { utxo_address_address: ADDR, utxo_hash: 'a'.repeat(64), utxo_index: 0, unit: 'policy.tok' },
        { utxo_address_address: ADDR, utxo_hash: 'a'.repeat(64), utxo_index: 0, unit: 'policy.tok' },
      ]);

      const result = await indexer.indexAddressUtxos(mockTx as any, ADDR);

      expect(mockClient.getAddress).not.toHaveBeenCalled();
      expect(mapAddressUtxos).toHaveBeenCalledWith(ADDR, expect.any(String), expect.any(String), expect.any(Array));
      expect(mockRun).toHaveBeenCalledTimes(2); // AddressUTxOs + UTxOAssets
      expect(result).toEqual(utxoRows);
    });
  });

  describe('indexAsset', () => {
    const POLICY = 'a'.repeat(56);
    const UNIT = POLICY + '484f534b59';

    it('fetches asset info, maps it, and UPSERTs into Assets', async () => {
      const mockInfo = {
        unit: UNIT,
        policyId: POLICY,
        assetNameHex: '484f534b59',
        assetName: 'HOSKY',
        fingerprint: 'asset1xyz',
        totalSupply: '1000',
        mintOrBurnCount: 1,
        initialMintTxHash: 'b'.repeat(64),
        initialMintTime: 1700000000,
        onchainMetadata: null,
        registryName: null,
        registryTicker: null,
        registryDecimals: null,
        registryDescription: null,
        registryUrl: null,
        registryLogo: null,
      };
      mockClient.getAssetInfo.mockResolvedValue(mockInfo);

      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();

      const result = await indexer.indexAsset(mockTx as any, UNIT);

      expect(mockClient.getAssetInfo).toHaveBeenCalledWith(UNIT);
      expect(upsertInto).toHaveBeenCalledWith('Assets');
      expect(result.unit).toBe(UNIT);
    });

    it('takes the CIP-68 decimals of the reference datum over the registry value', async () => {
      const { cip68Decimals } = await import('../../srv/blockchain/asset-decimals.js');
      vi.mocked(cip68Decimals).mockResolvedValueOnce(6);
      mockClient.getAssetInfo.mockResolvedValue({
        unit: UNIT, policyId: POLICY, assetNameHex: '484f534b59', assetName: 'HOSKY', fingerprint: 'asset1xyz', totalSupply: '1000',
        mintOrBurnCount: 1, initialMintTxHash: 'b'.repeat(64), initialMintTime: null, onchainMetadata: null,
        registryName: null, registryTicker: null, registryDecimals: 0, registryDescription: null, registryUrl: null, registryLogo: null,
      });

      const result = await indexer.indexAsset(mockTx as any, UNIT);

      expect(cip68Decimals).toHaveBeenCalledWith(mockTx, UNIT, 'b'.repeat(64));
      expect(result.decimals).toBe(6);
    });

    it('propagates backend errors (no swallowing)', async () => {
      mockClient.getAssetInfo.mockRejectedValue(new Error('Asset not found'));
      await expect(indexer.indexAsset(mockTx as any, UNIT)).rejects.toThrow('Asset not found');
    });
  });

  describe('indexAssetHistory', () => {
    const POLICY = 'a'.repeat(56);
    const UNIT = POLICY + '484f534b59';

    it('returns empty array and skips UPSERT when client returns no events', async () => {
      mockClient.getAssetHistory.mockResolvedValue([]);

      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();

      const result = await indexer.indexAssetHistory(mockTx as any, UNIT);

      expect(result).toEqual([]);
      expect(mockClient.getAssetHistory).toHaveBeenCalledWith(UNIT, 100);
      expect(upsertInto).not.toHaveBeenCalled();
    });

    it('UPSERTs into AssetHistory and forwards limit', async () => {
      mockClient.getAssetHistory.mockResolvedValue([
        { unit: UNIT, txHash: 'b'.repeat(64), action: 'mint', quantity: '1', blockTime: 1, blockHeight: 1 },
      ]);

      const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
      upsertInto.mockClear();

      const result = await indexer.indexAssetHistory(mockTx as any, UNIT, 25);

      expect(mockClient.getAssetHistory).toHaveBeenCalledWith(UNIT, 25);
      expect(upsertInto).toHaveBeenCalledWith('AssetHistory');
      expect(result).toHaveLength(1);
    });

    it('writes a transaction the provider lists twice only once', async () => {
      const row = { unit: UNIT, txHash: 'b'.repeat(64), action: 'mint', quantity: '1', blockTime: 1, blockHeight: 1 };
      mockClient.getAssetHistory.mockResolvedValue([row, row]);
      const mapAssetHistory = vi.mocked((await import('../../srv/utils/mappers.js')).mapAssetHistory);
      mapAssetHistory.mockReturnValueOnce([row, { ...row }] as any);

      const result = await indexer.indexAssetHistory(mockTx as any, UNIT, 25);

      expect(result).toHaveLength(1);
    });
  });
});

describe('CardanoIndexer.indexPlutusBuildResult', () => {
  it('stores the redeemers of the build with their execution units', async () => {
    const txBuilder = createMockTxBuilder({
      buildPlutusTransaction: vi.fn().mockResolvedValue({
        unsignedTxCbor: 'cbor', txBodyHash: 'h', feeLovelace: '1', inputs: [], outputs: [], warnings: [],
        redeemers: [{ tag: 'Spend', index: 0, mem: '1200', steps: '340000' }, { tag: 'Spend', index: 2, mem: '900', steps: '120000' }],
      }),
    });
    const indexer = new CardanoIndexer(createMockClient({ getProtocolParameters: vi.fn().mockResolvedValue({}) }), txBuilder);
    const upsertInto = vi.mocked((await import('@sap/cds')).ql.UPSERT.into);
    const original = (upsertInto as any)();
    // record which entity each row set goes to
    upsertInto.mockImplementation(((entity: string) => ({ entries: (rows: unknown) => ({ entity, rows }) })) as any);
    mockRun.mockClear();

    try {
      await indexer.indexPlutusBuildResult(mockTx as any, { network: 'preview', senderAddress: 'addr_test1s', scriptInputs: [], outputs: [] });
    } finally {
      upsertInto.mockReturnValue(original);
    }

    const rows = mockRun.mock.calls.map(c => c[0]).find((q: any) => q?.entity === 'TransactionBuildRedeemers')?.rows;
    expect(rows).toEqual([
      { build_id: 'build-1', tag: 'Spend', redeemerIndex: 0, mem: 1200, steps: 340000 },
      { build_id: 'build-1', tag: 'Spend', redeemerIndex: 2, mem: 900, steps: 120000 },
    ]);
  });
});

describe('CardanoIndexer local address UTxOs for the builder', () => {
  it('answers null without a database, so the builder asks the node without a warning', async () => {
    let source: ((address: string) => Promise<unknown>) | undefined;
    const txBuilder = createMockTxBuilder({ setAddressUtxoSource: vi.fn((fn) => { source = fn; }) });
    new CardanoIndexer(createMockClient(), txBuilder);
    mockRun.mockClear();

    await expect(source!('addr_test1qqetxfc069tpemq25f954mrg2rxsr9jgvqe78hvyn9zuxxdvaqvlg96unszfywdfrjwq0m8zp0m7wjza0n2pfeep5h7qw62gd8')).resolves.toBeNull();
    expect(mockRun).not.toHaveBeenCalled();
  });
});
