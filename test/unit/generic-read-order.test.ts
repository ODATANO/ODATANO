/**
 * A read that CAP serves itself sorts a String column in the collation of the request's locale,
 * unless the column carries @cds.collate: false. No index holds that order, so PostgreSQL would
 * sort the whole table. Every key and index column must therefore sort in its own collation.
 */
import cds from '@sap/cds';
import path from 'node:path';
import { DB_INDEXES } from '../../srv/utils/db-indexes';
import { installPostgresOrderNulls } from '../../srv/utils/pg-order-nulls';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PostgresService = require('@cap-js/postgres/lib/PostgresService');

interface Entity {
  kind: string;
  query?: unknown;
  projection?: unknown;
  '@cds.persistence.skip'?: boolean;
  keys?: Record<string, { name: string; isAssociation?: boolean }>;
  elements?: Record<string, unknown>;
}

/** The driver on a database with ICU collations, as on the deployed PostgreSQL. */
class IcuPostgres extends PostgresService {
  static CQN2SQL = class extends PostgresService.CQN2SQL {
    orderBy(orderBy: unknown, localized: unknown): unknown {
      return this.orderByICU(orderBy, localized);
    }
  };

  constructor(...args: unknown[]) {
    super(...args);
  }
}

let definitions: Record<string, Entity>;
let orderOf: (entity: string, columns: string[]) => string;

beforeAll(async () => {
  const model = cds.linked(cds.compile.for.nodejs(await cds.load(path.join(__dirname, '..', '..', 'srv'))) as never);
  definitions = (model as unknown as { definitions: Record<string, Entity> }).definitions;
  expect(installPostgresOrderNulls()).toBe(true);
  // a request in English, as the generic READ handler gets it
  const reader = Object.create(new IcuPostgres('db', model, { kind: 'postgres', credentials: {} }), { context: { value: { locale: 'en' } } });
  orderOf = (entity, columns) => {
    const query = cds.ql.SELECT.from(entity).orderBy(...columns.map((c) => `${c} asc`)).limit(1);
    (query.SELECT as { localized?: boolean }).localized = true;
    return / ORDER BY (.*) LIMIT /.exec(String(reader.cqn2sql(query).sql))![1];
  };
});

const persisted = (def: Entity) => def.kind === 'entity' && !def.query && !def.projection && !def['@cds.persistence.skip'];
const keyColumns = (def: Entity) => Object.values(def.keys ?? {}).filter((k) => !k.isAssociation).map((k) => k.name);

describe('the order of a read CAP serves itself', () => {
  it('sorts a text column in the collation of the locale', () => {
    expect(orderOf('odatano.cardano.Pools', ['name'])).toContain('COLLATE "en-x-icu"');
  });

  it('sorts every key and index column in its own collation', () => {
    let checked = 0;
    for (const [name, def] of Object.entries(definitions)) {
      if (!name.startsWith('odatano.cardano.') || !persisted(def)) continue;
      const table = name.replace(/\./g, '_').toLowerCase();
      const indexed = DB_INDEXES.filter((i) => i.table.toLowerCase() === table)
        .flatMap((i) => i.columns.split(',').map((c) => c.trim().split(' ')[0]));
      const elements = Object.keys(def.elements ?? {});
      for (const column of new Set([...keyColumns(def), ...indexed])) {
        const element = elements.find((e) => e.toLowerCase() === column.toLowerCase());
        expect(element, `${name}: index column ${column}`).toBeDefined();
        expect(orderOf(name, [element!]), `${name}.${element}`).not.toContain('COLLATE');
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(120);
  });

  it('serves the key order of every entity set from its index', () => {
    let checked = 0;
    for (const [name, def] of Object.entries(definitions)) {
      if (!/^Cardano\w+Service\./.test(name) || def.kind !== 'entity' || def['@cds.persistence.skip']) continue;
      const keys = keyColumns(def);
      if (!keys.length) continue;
      expect(orderOf(name, keys), name).not.toContain('COLLATE');
      checked++;
    }
    expect(checked).toBeGreaterThan(60);
  });
});
