import { describe, expect, it } from 'vitest';
import { CockroachDialect } from '../../cockroachdb/cockroachDialect.js';
import { defineEntity, f } from '../../entity/index.js';
import { PostgresDialect } from '../../postgres/postgresDialect.js';
import { SqlExpression } from '../../schema/sqlExpression.js';
import { sqlTypeOf } from '../../test/index.js';
import { sql } from '../../util/sql.js';
import { tableDdlFor } from '../ddl/index.js';
import { reverseDiff } from '../schemaChange.js';
import { SqlSchemaGenerator } from '../schemaGenerator.js';

describe('PostgresSchemaGenerator Specifics', () => {
  const dialect = new PostgresDialect();
  const generator = new SqlSchemaGenerator(dialect);
  const tableDdl = tableDdlFor(new PostgresDialect());

  it('should map column types correctly', () => {
    expect(sqlTypeOf(dialect, { type: String, length: 100 })).toBe('VARCHAR(100)');
    expect(sqlTypeOf(dialect, { type: String })).toBe('TEXT');
    expect(sqlTypeOf(dialect, { columnType: 'varchar', length: 100 })).toBe('VARCHAR(100)');
    expect(sqlTypeOf(dialect, { columnType: 'varchar' })).toBe('TEXT');
    expect(sqlTypeOf(dialect, { columnType: 'text' })).toBe('TEXT');
    expect(sqlTypeOf(dialect, { columnType: 'int' })).toBe('INTEGER');
    expect(sqlTypeOf(dialect, { columnType: 'bigint' })).toBe('BIGINT');
    expect(sqlTypeOf(dialect, { type: Boolean })).toBe('BOOLEAN');
    expect(sqlTypeOf(dialect, { columnType: 'decimal', precision: 10, scale: 2 })).toBe('NUMERIC(10, 2)');
  });

  it('should generate DROP INDEX statement', () => {
    expect(generator.generateOperation({ type: 'dropIndex', tableName: 'users', indexName: 'test_idx' })).toEqual([
      'DROP INDEX IF EXISTS "test_idx";',
    ]);
  });

  it('should generate ALTER COLUMN statements', () => {
    const col = {
      name: 'age',
      type: 'INTEGER',
      nullable: false,
      defaultValue: 18,
      isPrimaryKey: false,
      isAutoIncrement: false,
      isUnique: false,
    };
    expect(tableDdl.alterColumns('users', [{ to: col }])).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "age" TYPE INTEGER USING "age"::INTEGER, ALTER COLUMN "age" SET NOT NULL, ' +
        'ALTER COLUMN "age" SET DEFAULT 18;',
    ]);
  });

  /** Postgres alters each part apart, so a part unchanged as the engine reprints it is not restated. */
  it('should alter only what changed in a column, both ways', () => {
    const from = {
      name: 'createdAt',
      type: 'TIMESTAMP',
      nullable: true,
      defaultValue: SqlExpression.named('currentTimestamp'),
      isPrimaryKey: false,
      isAutoIncrement: false,
      isUnique: false,
    };
    const diff = {
      tableName: 'users',
      type: 'alter' as const,
      columns: [{ from, to: { ...from, type: 'TIMESTAMPTZ', defaultValue: SqlExpression.named('currentTimestamp') } }],
    };

    expect(generator.generateAlterTable(diff)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ USING "createdAt"::TIMESTAMPTZ;',
    ]);
    expect(generator.generateAlterTable(reverseDiff(diff))).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "createdAt" TYPE TIMESTAMP USING "createdAt"::TIMESTAMP;',
    ]);
  });

  /** Postgres casts text to integer only when told to, so a retype without `USING` fails on any row. */
  it('should cast the values of a retyped column', () => {
    const from = {
      name: 'age',
      type: 'TEXT',
      nullable: true,
      isPrimaryKey: false,
      isAutoIncrement: false,
      isUnique: false,
    };
    const diff = { tableName: 'users', type: 'alter' as const, columns: [{ from, to: { ...from, type: 'INTEGER' } }] };

    expect(generator.generateAlterTable(diff)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "age" TYPE INTEGER USING "age"::INTEGER;',
    ]);
  });

  /** Postgres rewrites the table once a statement, so one statement for a table's alters is one rewrite. */
  it("should alter a table's columns in one statement", () => {
    const age = {
      name: 'age',
      type: 'TEXT',
      nullable: true,
      isPrimaryKey: false,
      isAutoIncrement: false,
      isUnique: false,
    };
    const rank = { ...age, name: 'rank' };
    const diff = {
      tableName: 'users',
      type: 'alter' as const,
      columns: [
        { from: age, to: { ...age, type: 'INTEGER' } },
        { from: rank, to: { ...rank, type: 'INTEGER', nullable: false } },
      ],
    };

    expect(generator.generateAlterTable(diff)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "age" TYPE INTEGER USING "age"::INTEGER, ' +
        'ALTER COLUMN "rank" TYPE INTEGER USING "rank"::INTEGER, ALTER COLUMN "rank" SET NOT NULL;',
    ]);
    // CockroachDB refuses a rewriting retype beside any other clause, and changes a schema online anyway.
    expect(new SqlSchemaGenerator(new CockroachDialect()).generateAlterTable(diff)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "age" TYPE INTEGER USING "age"::INTEGER;',
      'ALTER TABLE "users" ALTER COLUMN "rank" TYPE INTEGER USING "rank"::INTEGER;',
      'ALTER TABLE "users" ALTER COLUMN "rank" SET NOT NULL;',
    ]);
  });
});

/** ParadeDB's search index: its tokenized fields as `sql` casts, its plain columns and vector beside them, on the rows a search reads. */
const ListingStyle = defineEntity({
  name: 'listing_style',
  fields: {
    id: f.uuid(),
    title: f.text(),
    description: f.text().nullable(),
    attributes: f.jsonb(),
    in_stock: f.jsonb(),
    category_slug: f.string(),
    condition: f.string(),
    city_code: f.string(),
    price_amount: f.number(),
    discount_until: f.column('timestamptz').nullable(),
    listed_at: f.column('timestamptz'),
    turn: f.number(),
    free_shipping: f.boolean(),
    lead: f.boolean(),
    embedding: f.vector(3).nullable(),
    standing: f.string(),
    listed: f.boolean(),
  },
}).indexes((style, index) => {
  const spanish = sql`'stemmer=spanish', 'ascii_folding=true'`;
  const words = sql`::pdb.simple(${spanish}, 'stopwords_language=spanish', 'pnorms=true')`;
  const facet = sql`::pdb.literal_normalized('columnar=true')`;
  return [
    index(
      [
        sql`${style.title}${words}`,
        sql`${style.title}::pdb.edge_ngram('min=2', 'max=20', 'ascii_folding=true', 'lowercase=true', 'alias=title_prefix')`,
        sql`${style.description}${words}`,
        sql`(JSONB_PATH_QUERY_ARRAY(${style.attributes}, 'strict $.** ? (@.type() == "string" || @.type() == "number")')::TEXT)::pdb.simple(${spanish}, 'alias=attributes_text', 'pnorms=true')`,
        sql`${style.attributes}${facet}`,
        sql`${style.in_stock}${facet}`,
        sql`${style.category_slug}${facet}`,
        sql`${style.condition}${facet}`,
        sql`${style.city_code}${facet}`,
        style.price_amount,
        style.discount_until,
        style.listed_at,
        style.turn,
        style.id,
        style.free_shipping,
        style.lead,
        { column: style.embedding, opsClass: 'vector_cosine_ops' },
      ],
      { name: 'listing_style__search_idx', type: 'paradedb', where: { standing: 'active', listed: true } },
    ),
  ];
});

describe('ParadeDB search index', () => {
  it('should build it as ParadeDB takes it, each tokenizer cast an expression of its own', () => {
    expect(new SqlSchemaGenerator(new PostgresDialect()).generateCreateSchema([ListingStyle])).toContain(
      `CREATE INDEX "listing_style__search_idx" ON "listing_style" USING paradedb (` +
        `("title"::pdb.simple('stemmer=spanish', 'ascii_folding=true', 'stopwords_language=spanish', 'pnorms=true')), ` +
        `("title"::pdb.edge_ngram('min=2', 'max=20', 'ascii_folding=true', 'lowercase=true', 'alias=title_prefix')), ` +
        `("description"::pdb.simple('stemmer=spanish', 'ascii_folding=true', 'stopwords_language=spanish', 'pnorms=true')), ` +
        `((JSONB_PATH_QUERY_ARRAY("attributes", 'strict $.** ? (@.type() == "string" || @.type() == "number")')::TEXT)::pdb.simple('stemmer=spanish', 'ascii_folding=true', 'alias=attributes_text', 'pnorms=true')), ` +
        `("attributes"::pdb.literal_normalized('columnar=true')), ` +
        `("in_stock"::pdb.literal_normalized('columnar=true')), ` +
        `("category_slug"::pdb.literal_normalized('columnar=true')), ` +
        `("condition"::pdb.literal_normalized('columnar=true')), ` +
        `("city_code"::pdb.literal_normalized('columnar=true')), ` +
        `"price_amount", "discount_until", "listed_at", "turn", "id", "free_shipping", "lead", ` +
        `"embedding" vector_cosine_ops` +
        `) WHERE "standing" = 'active' AND "listed" = true;`,
    );
  });

  it('should refuse it on CockroachDB, which has no ParadeDB', () => {
    expect(() => new SqlSchemaGenerator(new CockroachDialect()).generateCreateSchema([ListingStyle])).toThrow(
      'CockroachDB has no paradedb index (index "listing_style__search_idx")',
    );
  });
});
