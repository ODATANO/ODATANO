/**
 * Read guard: reads on the large tables pass only when an index answers them. The queries are
 * parsed from OData URLs, so the CQN has the shape the adapter hands the service.
 */
import cds from '@sap/cds';
import path from 'node:path';
import { GUARDED_ENTITIES, guardLargeReads, indexColumnLists, indexOrders, keyColumns, notNullColumns, readOrder, unindexedReason } from '../../srv/utils/read-guard';
import { ERROR_CODES } from '../../srv/utils/error-codes';
import { DB_INDEXES } from '../../srv/utils/db-indexes';
import { installPostgresOrderNulls } from '../../srv/utils/pg-order-nulls';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PostgresService = require('@cap-js/postgres/lib/PostgresService');

type Def = Parameters<typeof keyColumns>[0];
// cds.odata is not in the published typings; the parser turns an OData URL into the adapter's CQN
const odata = (cds as unknown as { odata: { parse: (url: string) => unknown } }).odata;
const defOf = (name: string) => (cds.model as unknown as { definitions: Record<string, Def> }).definitions[`odatano.cardano.${name}`];

const reasonFor = (url: string): string | null => {
  const query = odata.parse(url) as { SELECT: Parameters<typeof unindexedReason>[1] & { from: { ref: Array<{ id?: string } | string> } } };
  const head = query.SELECT.from.ref[0];
  const name = typeof head === 'string' ? head : String(head.id);
  return unindexedReason(name, query.SELECT, defOf(name));
};

beforeAll(async () => {
  (cds as unknown as { model: unknown }).model = cds.linked(cds.compile.for.nodejs(await cds.load(path.join(__dirname, '..', '..', 'srv'))) as never);
});

describe('index columns', () => {
  it('expands association keys to their foreign keys in table order', () => {
    expect(keyColumns(defOf('TransactionMetadata'))).toEqual(['id', 'tx_hash']);
    expect(keyColumns(defOf('LedgerUTxOAssets'))).toEqual(['utxo_txHash', 'utxo_outputIndex', 'unit']);
    expect(keyColumns(defOf('Assets'))).toEqual(['validFrom', 'unit']);
    expect(keyColumns(defOf('TransactionInputAssets'))).toEqual(['input_txSeq', 'input_inputIndex', 'unit']);
  });

  it('reads the secondary indexes without their sort direction', () => {
    expect(indexColumnLists('AssetHistory', defOf('AssetHistory'))).toContainEqual(['unit', 'blockheight']);
  });

  it('reads each index column with the direction and NULL position PostgreSQL builds it in', () => {
    expect(indexOrders('AssetHistory', defOf('AssetHistory'))).toContainEqual([
      { name: 'unit', desc: false, nullsFirst: false }, { name: 'blockheight', desc: true, nullsFirst: false },
    ]);
    expect(indexOrders('Transactions', defOf('Transactions'))).toContainEqual([{ name: 'txseq', desc: false, nullsFirst: true }]);
    // the primary key is plain: ascending, NULL last
    expect(indexOrders('Transactions', defOf('Transactions'))[0]).toEqual([{ name: 'hash', desc: false, nullsFirst: false }]);
  });

  it('knows the columns without NULL: keys, their foreign keys, not null and validFrom', () => {
    expect([...notNullColumns(defOf('TransactionMetadata'))].sort()).toEqual(['id', 'tx_hash']);
    expect(notNullColumns(defOf('Assets')).has('validfrom')).toBe(true);
    expect(notNullColumns(defOf('Transactions')).has('blockheight')).toBe(false);
  });

  it('knows every guarded entity in the model', () => {
    for (const name of GUARDED_ENTITIES) expect(keyColumns(defOf(name)).length).toBeGreaterThan(0);
  });
});

describe('indexes of the temporal tables', () => {
  type TemporalDef = { kind?: string; query?: unknown; projection?: unknown; elements?: Record<string, { '@cds.valid.from'?: boolean }> };
  const temporal = (): string[] => Object.entries((cds.model as unknown as { definitions: Record<string, TemporalDef> }).definitions)
    .filter(([name, d]) => name.startsWith('odatano.cardano.') && d.kind === 'entity' && !d.query && !d.projection
      && Object.values(d.elements ?? {}).some(e => e['@cds.valid.from']))
    .map(([name]) => name.replace('odatano.cardano.', ''));
  const indexesOf = (name: string): string[][] => DB_INDEXES.filter(i => i.table === `odatano_cardano_${name}`)
    .map(i => i.columns.split(',').map(c => c.trim().split(' ')[0]));

  it('finds the temporal tables', () => {
    expect(temporal()).toEqual(expect.arrayContaining(['AddressUTxOs', 'AddressAssets', 'Assets', 'TransactionBuilds']));
  });

  // the primary key starts with validFrom and cannot serve a lookup by the business key
  it('has an index that starts with the business key of every temporal table', () => {
    for (const name of temporal()) {
      const first = keyColumns(defOf(name)).find(c => !/validfrom$/i.test(c));
      expect(indexesOf(name).map(columns => columns[0]), name).toContain(first);
    }
  });

  it('has an index on validTo for every temporal table the guard lets clients list without a key filter', () => {
    const unguarded = temporal().filter(name => !GUARDED_ENTITIES.includes(name));
    expect(unguarded.length).toBeGreaterThan(5);
    for (const name of unguarded) expect(indexesOf(name), name).toContainEqual(['validTo']);
  });
});

describe('the order the guard expects', () => {
  // every column of the primary key and of a secondary index, spelled as the model spells it
  const indexedColumns = (name: string): string[] => {
    const table = `odatano_cardano_${name}`.toLowerCase();
    const own = DB_INDEXES.filter(i => i.table.toLowerCase() === table).flatMap(i => i.columns.split(',').map(c => c.trim().split(' ')[0]));
    return [...new Set([...keyColumns(defOf(name)), ...own])];
  };

  it('is the ORDER BY @cap-js/postgres writes, for every indexed column of every guarded entity', () => {
    expect(installPostgresOrderNulls()).toBe(true);
    const db = new PostgresService('db', cds.model, { kind: 'postgres', credentials: {} });
    const { SELECT } = cds.ql;
    let checked = 0;
    for (const name of GUARDED_ENTITIES) {
      const notNull = notNullColumns(defOf(name));
      for (const column of indexedColumns(name)) {
        for (const sort of ['asc', 'desc']) {
          const sql = String(db.cqn2sql(SELECT.from(`odatano.cardano.${name}`).orderBy(`${column} ${sort}`).limit(1)).sql);
          const written = / ORDER BY [^ ,]+ (ASC|DESC)( NULLS (FIRST|LAST))? LIMIT /.exec(sql);
          expect(written, `${name}.${column} ${sort}: ${sql}`).not.toBeNull();
          const desc = written![1] === 'DESC';
          const nullsFirst = written![3] ? written![3] === 'FIRST' : desc;
          expect(readOrder([{ ref: [column], sort }], notNull)[0], `${name}.${column} ${sort}`).toEqual({ name: column.toLowerCase(), desc, nullsFirst });
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe('reads that pass', () => {
  it.each([
    '/PoolEpochSnapshots?$filter=poolId eq \'pool1x\'&$orderby=epoch desc',
    '/DrepEpochSnapshots?$filter=drepId eq \'drep1x\'&$orderby=epoch desc',
    '/EpochLedgerSnapshots?$filter=epoch eq 316',
    '/AccountEpochSnapshots?$top=1',
    '/TransactionCertificates?$filter=poolId eq \'pool1x\'',
    '/TransactionCertificates?$filter=stakeAddress eq \'stake_test1x\'&$orderby=tx/slot desc',
    '/TransactionWithdrawals?$filter=tx_hash eq \'ab\'',
    '/TransactionCredits?$filter=stakeAddress eq \'stake_test1x\'',
    '/TransactionRedeemers?$filter=tx_hash eq \'ab\'',
    '/TransactionDatums?$top=1',
    '/LedgerUTxOs?$filter=address eq \'addr_test1x\' and spentTxHash eq null',
    '/LedgerAddressAssets?$filter=unit eq \'ab\'',
    '/Transactions(\'ab\')?$expand=inputs,outputs,metadata',
    '/Blocks(\'ab\')',
    '/Transactions(\'ab\')/outputs',
    '/Blocks?$orderby=height desc&$top=1',
    '/Blocks?$filter=time ge 2025-01-01T00:00:00Z&$orderby=time&$top=1',
    '/Blocks?$filter=slot ge 100&$orderby=slot&$top=1',
    // the DESC NULLS LAST index read backwards
    '/Blocks?$orderby=height&$top=1',
    '/Transactions?$orderby=blockHeight desc&$top=1',
    '/Transactions?$orderby=txSeq desc&$top=10',
    '/Transactions?$filter=blockHeight ge 100&$orderby=blockHeight&$top=10',
    // a key column is sorted without a NULLS clause, so the primary key serves both directions
    '/Transactions?$orderby=hash desc&$top=10',
    '/TransactionMetadata?$filter=id ge 674&$orderby=id,txSeq&$top=10',
    '/TransactionMetadata?$filter=id ge 674&$orderby=id desc,txSeq desc&$top=10',
    "/AssetHistory?$filter=unit ge 'ab'&$orderby=unit,blockHeight desc&$top=10",
    '/TransactionMetadata?$filter=id eq 674&$orderby=txSeq',
    '/AssetHistory?$filter=unit eq \'ab\'&$orderby=blockTime desc',
    '/Transactions?$filter=blockHash eq \'ab\'&$count=true',
    '/TransactionOutputAssets?$filter=output_txSeq eq 5',
    '/TransactionInputAssets?$filter=input_txSeq eq 5',
    '/TransactionInputAssets?$filter=input_txSeq eq 5 and input_inputIndex eq 0&$orderby=unit',
    '/TransactionInputs(txSeq=5,inputIndex=0)/assets',
    "/Assets('ab')",
    "/Assets?$filter=unit eq 'ab'",
    "/Assets?$filter=unit eq 'ab' and validFrom ge 2025-01-01T00:00:00Z&$orderby=validFrom desc",
    '/Blocks/$count?$filter=slot ge 0',
    '/PoolEpochSnapshots?$filter=epoch eq 316&$orderby=liveStake desc&$count=true',
    '/AccountEpochSnapshots?$filter=stakeAddress eq \'stake_test1x\'&$orderby=epoch desc',
    '/LedgerAccounts(\'stake_test1x\')',
  ])('%s', (url) => {
    expect(reasonFor(url)).toBeNull();
  });
});

describe('reads that would scan the table', () => {
  it.each([
    ['/TransactionMetadata?$filter=label eq \'674\'', 'label is not indexed'],
    ['/TransactionCertificates?$filter=stakeAddress eq \'stake_test1x\' and kind eq \'pool_delegation\'', 'kind is not indexed'],
    ['/LedgerUTxOs?$filter=address eq \'addr_test1x\' and contains(utxo_inlineDatum,\'ab\')', 'function contains'],
    ['/TransactionOutputAssets?$filter=unit eq \'ab\'', 'unit is not indexed'],
    ['/TransactionOutputAssets?$filter=output_outputIndex eq 0', 'output_outputindex is not indexed'],
    // a view: its key is no index, so even its key order sorts every row
    ['/TransactionInputAssets?$top=1', 'is a view and needs an eq $filter'],
    ['/TransactionInputAssets?$filter=input_txSeq ge 5&$top=1', 'is a view and needs an eq $filter'],
    ['/TransactionInputAssets?$orderby=input_txSeq desc&$top=1', 'is a view and needs an eq $filter'],
    ["/TransactionInputAssets?$filter=unit eq 'ab'", 'unit is not indexed'],
    // temporal: the time filter is in no index, so the walk may pass every row before one is valid now
    ['/Assets?$top=1', 'is temporal and lists only rows valid now'],
    ["/Assets?$filter=unit ge 'ab'&$top=1", 'is temporal and lists only rows valid now'],
    ['/Assets?$orderby=unit&$top=1', 'is temporal and lists only rows valid now'],
    // every bare catalogue row carries the same validFrom
    ['/Assets?$filter=validFrom eq 1970-01-01T00:00:00Z', 'other than validFrom'],
    ["/Assets?$filter=policyId eq 'ab'", 'policyid is not indexed'],
    ['/Transactions?$count=true', '$count needs a $filter'],
    ['/Transactions/$count', '$count needs a $filter'],
    ['/Transactions?$filter=fees gt 0', 'fees is not indexed'],
    ['/Transactions?$orderby=fees desc&$top=10', '$orderby on fees'],
    ['/Blocks?$filter=height gt 100&$orderby=size', '$orderby on size'],
    ['/Blocks?$filter=contains(hash,\'ab\')', 'function contains'],
    ['/Transactions?$search=abc', '$search'],
    ['/TransactionOutputs/$count?$filter=txSeq gt 0', '$count needs an eq $filter'],
    ['/Transactions?$filter=blockHash ne \'ab\'&$count=true', '$count needs an eq $filter'],
    ['/AccountEpochSnapshots/$count', '$count needs a $filter'],
    ['/AccountEpochSnapshots?$filter=epoch ge 500&$count=true', '$count needs an eq $filter'],
    ['/LedgerAccounts?$orderby=controlledAmount desc&$top=10', '$orderby on controlledamount'],
    // a nullable column behind a plain index: PostgreSQL would sort the whole table
    ['/Blocks?$orderby=epochNumber&$top=1', '$orderby on epochnumber'],
    ['/Transactions?$orderby=blockHash&$top=10', '$orderby on blockhash'],
    ['/LedgerUTxOs?$orderby=address&$top=10', '$orderby on address'],
    ['/LedgerAddresses?$orderby=stakeAddress desc&$top=10', '$orderby on stakeaddress'],
    // one column against the direction of the index
    ['/TransactionMetadata?$filter=id ge 674&$orderby=id desc,txSeq&$top=10', '$orderby on id, txseq'],
    ["/AssetHistory?$filter=unit ge 'ab'&$orderby=unit,blockHeight&$top=10", '$orderby on unit, blockheight'],
    ['/PoolEpochSnapshots?$apply=aggregate(liveStake with sum as total)', '$apply'],
    ['/TransactionOutputs?$apply=aggregate(lovelace with sum as total)', '$apply'],
  ])('%s', (url, reason) => {
    expect(reasonFor(url)).toContain(reason);
  });
});

describe('guardLargeReads', () => {
  type Handler = (req: unknown) => void;
  const register = () => {
    const before: Handler[] = [];
    const srv = { prepend: (fn: () => void) => fn(), before: (_e: string, h: Handler) => before.push(h) };
    guardLargeReads(srv as never);
    return before[0];
  };
  const reqFor = (url: string, target: string, http: unknown = {}) => ({ query: odata.parse(url), target: { name: `CardanoODataService.${target}` }, context: { http } });

  it('refuses with 400 ODATANO_QUERY_NOT_INDEXED and names the indexed fields', () => {
    const guard = register();
    try {
      guard(reqFor('/TransactionMetadata?$filter=label eq \'674\'', 'TransactionMetadata'));
      throw new Error('no refusal');
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 400, code: ERROR_CODES.QUERY_NOT_INDEXED });
      expect((err as Error).message).toContain('indexed: id, tx_hash');
    }
  });

  it('points a temporal set to the read by key and names no validFrom', () => {
    const guard = register();
    expect(() => guard(reqFor('/Assets?$top=1', 'Assets'))).toThrow(/Read a row by key, which fetches it.*\(indexed: unit\)$/);
  });

  it('passes an indexed read and an unguarded entity', () => {
    const guard = register();
    expect(() => guard(reqFor('/TransactionMetadata?$filter=id eq 674', 'TransactionMetadata'))).not.toThrow();
    expect(() => guard(reqFor('/Pools?$count=true', 'Pools'))).not.toThrow();
  });

  it('leaves in-process reads without an HTTP request alone', () => {
    const guard = register();
    expect(() => guard(reqFor('/Transactions?$count=true', 'Transactions', null))).not.toThrow();
  });
});
