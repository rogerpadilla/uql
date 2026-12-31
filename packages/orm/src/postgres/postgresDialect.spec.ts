import { expect } from 'vitest';
import { JSON_UPDATE_PAYLOADS } from '../dialect/abstractSqlDialect-spec.js';
import { PgFamilySpec } from '../dialect/pgFamilyDialect-spec.js';
import { Entity, f, Field } from '../entity/index.js';
import { PgliteDialect } from '../pglite/pgliteDialect.js';
import { Company, createSpec, InventoryAdjustment, Item, ItemAdjustment, User } from '../test/index.js';
import { sql } from '../util/index.js';
import { PostgresDialect } from './postgresDialect.js';

/** What is Postgres' alone: pgvector's narrower vector types, its wire drivers, `pg_class` stats. */
class PostgresDialectSpec extends PgFamilySpec {
  /** A wire driver's binding, as `uql-orm/bun-sql` gives it: arrays as literals, JSON re-cast through text. */
  readonly wirePostgresDialect = new PostgresDialect({
    driverCapabilities: { nativeArrays: false, explicitJsonCast: true },
  });

  constructor() {
    super(new PostgresDialect({}));
  }

  /** The family's native array, then the wire clients' array literal (`pgArrayText`). */
  override shouldFind$nin() {
    super.shouldFind$nin();
    const values = ['1', '2'];
    const res = this.exec(
      (ctx) => this.wirePostgresDialect.find(ctx, User, { $select: { id: true }, $where: { id: { $nin: values } } }),
      this.wirePostgresDialect,
    );
    expect(res.sql).toBe('SELECT "id" FROM "User" WHERE "id" <> ALL($1)');
    expect(res.values).toEqual(['{"1","2"}']);
  }

  /** A wire driver binds the array as its literal, which is what DDL writes. */
  override shouldInterpolateAnArrayAlikeInAQueryAndInDdl() {
    super.shouldInterpolateAnArrayAlikeInAQueryAndInDdl();
    const res = this.exec(
      (ctx) => this.wirePostgresDialect.getRawValue(ctx, { value: this.arrayStatement }),
      this.wirePostgresDialect,
    );
    expect(res.values).toEqual(['{"a","o\'b"}']);
    expect(this.wirePostgresDialect.compileDdl(this.arrayStatement)).toBe(`kind = ANY('{"a","o''b"}')`);
  }

  shouldCastHalfvecSort() {
    @Entity({ name: 'HalfvecItem' })
    class HalfvecItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('halfvec').nullable()) vec!: number[] | null;
    }
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, HalfvecItem, {
        $select: { id: true },
        $sort: { vec: { $vector: [1, 2, 3] } },
        $limit: 5,
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "HalfvecItem" ORDER BY "vec" <=> $1 LIMIT 5');
    expect(values).toEqual(['[1,2,3]']);
  }

  /**
   * `sparsevec` takes pgvector's sparse literal, `{index:value,...}/dimensions` with the zeros left
   * out. Binding the dense `[0,0,1]` every other vector type takes fails with "invalid input syntax
   * for type sparsevec", so the dense array an entity declares is converted on the way out.
   */
  shouldBindSparsevecAsASparseLiteral() {
    @Entity({ name: 'SparsevecItem' })
    class SparsevecItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('sparsevec').nullable()) vec!: number[] | null;
    }
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, SparsevecItem, {
        $select: { id: true },
        $sort: { vec: { $vector: [0, 0, 1], $distance: 'l2' } },
        $limit: 5,
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "SparsevecItem" ORDER BY "vec" <-> $1 LIMIT 5');
    expect(values).toEqual(['{3:1}/3']);
  }

  shouldInsertSparsevecAsASparseLiteral() {
    @Entity({ name: 'SparsevecItem2' })
    class SparsevecItem2 {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('sparsevec').nullable()) vec!: number[] | null;
    }
    const { sql: statement, values } = this.exec((ctx) => this.dialect.insert(ctx, SparsevecItem2, { vec: [1, 0, 2] }));
    expect(statement).toBe('INSERT INTO "SparsevecItem2" ("vec") VALUES ($1) RETURNING "id" "id"');
    expect(values).toEqual(['{1:1,3:2}/3']);
  }

  shouldInsertASparsevecColumnWrittenAsSqlAsASparseLiteral() {
    @Entity({ name: 'SparsevecItem3' })
    class SparsevecItem3 {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(
        f
          .column('vector')
          .columnType(sql`public.SPARSEVEC(3)`)
          .nullable(),
      )
      vec!: number[] | null;
    }
    const { values } = this.exec((ctx) => this.dialect.insert(ctx, SparsevecItem3, { vec: [1, 0, 2] }));
    expect(values).toEqual(['{1:1,3:2}/3']);
  }

  /** Array text format (`{...}`) is distinct from scalar SQL string literals; see `pgArrayText`. */
  shouldNormalizeArrayToPostgresArrayTextFormatWhenNativeArraysFalse() {
    const d = new PostgresDialect({ driverCapabilities: { nativeArrays: false } });
    const tricky = 'b"\\'; // b, double-quote, one backslash
    const escaped = tricky.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    expect(d.normalizeValue(['a', tricky, null])).toBe(`{"a","${escaped}",NULL}`);
    expect(d.normalizeValue([[1, 2], 3])).toBe('{{"1","2"},"3"}');
  }

  /** Booleans go in unquoted: `{"true"}` would bind the *string* "true" to a `boolean[]`. */
  /** A native driver takes the array as is, each element at any depth bound as a scalar is: a date as UTC text. */
  shouldNormalizeANestedArrayElementByElementForANativeDriver() {
    const d = new Date(Date.UTC(2024, 0, 15, 12, 30, 45, 123));
    expect(this.dialect.normalizeValue([[d, 1], 'a'])).toEqual([['2024-01-15 12:30:45.123+00', 1], 'a']);
  }

  shouldNormalizeBooleanArrayToUnquotedPostgresLiterals() {
    const d = new PostgresDialect({ driverCapabilities: { nativeArrays: false } });
    expect(d.normalizeValue([true, false])).toBe('{true,false}');
  }

  /** `String(bytes)` would stringify a `bytea` element as comma-separated bytes; it needs hex. */
  shouldNormalizeBinaryArrayElementsToHexEscapes() {
    const d = new PostgresDialect({ driverCapabilities: { nativeArrays: false } });
    expect(d.normalizeValue([new Uint8Array([0x00, 0x0f, 0xff])])).toBe('{"\\\\x000fff"}');
  }

  /**
   * Bun SQL's `explicitJsonCast` wraps every bound JSON parameter in an extra `(::text)::jsonb`
   * cast - a driver-capability difference orthogonal to which operators are combined, so `$push`
   * alone (the simplest case) is enough to pin it without repeating the check per combination.
   */
  shouldUpdateWithJsonPushViaBunSql() {
    const { sql: statement, values } = this.exec(
      (ctx) =>
        this.wirePostgresDialect.update(
          ctx,
          Company,
          { $where: { id: '1' } },
          { kind: JSON_UPDATE_PAYLOADS.push, updatedAt: 123 },
        ),
      this.wirePostgresDialect,
    );
    expect(statement).toBe(
      `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"tags"}', COALESCE(CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' OR JSONB_TYPEOF(("kind"->'tags')) = 'array' THEN CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' THEN '[]'::jsonb ELSE ("kind"->'tags') END || JSONB_BUILD_ARRAY(($1::text)::jsonb) END, ("kind"->'tags'))), "updatedAt" = $2 WHERE "id" = $3`,
    );
    expect(values).toEqual(['"new-tag"', 123, '1']);
  }

  /** A path element is quoted: unquoted, a key named `null` is SQL NULL in a `text[]` literal. */
  shouldQuoteAJsonPathKey() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.update(ctx, Company, { $where: { id: '1' } }, { kind: { $push: { null: 'x' } } }),
    );
    expect(statement).toContain(`'{"null"}'`);
    expect(statement).not.toContain(`'{null}'`);
  }

  /**
   * `GREATEST` guards the `-1` Postgres carries for a table nothing has analyzed yet (its "no
   * statistic", verified live on PG 18), which raw would read as a negative row count.
   */
  override shouldEstimatedCount() {
    const { sql: statement, values } = this.exec((ctx) => this.dialect.estimatedCount(ctx, User));
    expect(statement).toBe(
      'SELECT GREATEST(reltuples, 0)::bigint "_uql_value" FROM pg_class WHERE oid = to_regclass($1)',
    );
    expect(values).toEqual(['"User"']);
  }
  /** PGlite runs Postgres, but every querier shares its one session, so a lock held there makes none wait. */
  shouldHaveNoNamedLockOnPglite() {
    expect(new PgliteDialect().features).toEqual({ ...this.dialect.features, namedLocks: 'journal' });
  }

  shouldFindWithARawExistsSubquery() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true, name: true },
        $where: {
          $exists: sql(({ ctx, dialect, escapedPrefix }) => {
            dialect.find(
              ctx,
              User,
              { $select: { id: true }, $where: { companyId: sql((o) => o.ctx.append(`${escapedPrefix}"companyId"`)) } },
              { autoPrefix: true },
            );
          }),
        },
      }),
    );

    expect(statement).toBe(
      'SELECT "id", "name" FROM "Item" WHERE EXISTS (SELECT "User"."id" FROM "User" WHERE "User"."companyId" = "Item"."companyId")',
    );
    expect(values).toEqual([]);
  }

  shouldFindWithARawNotExistsSubquery() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: {
          $nexists: sql(({ ctx, dialect, escapedPrefix }) => {
            dialect.find(
              ctx,
              User,
              { $select: { id: true }, $where: { companyId: sql((o) => o.ctx.append(`${escapedPrefix}"companyId"`)) } },
              { autoPrefix: true },
            );
          }),
        },
      }),
    );

    expect(statement).toBe(
      'SELECT "id" FROM "Item" WHERE NOT EXISTS (SELECT "User"."id" FROM "User" WHERE "User"."companyId" = "Item"."companyId")',
    );
    expect(values).toEqual([]);
  }

  /** Beside a filter of its own, whose value binds first. */
  shouldFindWithARawExistsSubqueryAndAFilter() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, InventoryAdjustment, {
        $select: { id: true, description: true },
        $where: {
          createdAt: { $gte: 1000 },
          $exists: sql(({ ctx, dialect, escapedPrefix }) => {
            dialect.find(
              ctx,
              ItemAdjustment,
              {
                $select: { id: true },
                $where: {
                  inventoryAdjustmentId: sql((o) => o.ctx.append(`${escapedPrefix}"id"`)),
                  buyPrice: { $gte: 100 },
                },
              },
              { autoPrefix: true },
            );
          }),
        },
      }),
    );

    expect(statement).toBe(
      'SELECT "id", "description" FROM "InventoryAdjustment" ' +
        'WHERE "createdAt" >= $1 AND EXISTS (SELECT "ItemAdjustment"."id" FROM "ItemAdjustment" ' +
        'WHERE "ItemAdjustment"."inventoryAdjustmentId" = "InventoryAdjustment"."id" AND "ItemAdjustment"."buyPrice" >= $2)',
    );
    expect(values).toEqual([1000, 100]);
  }

  /** The children are read inside the statement, so their filter binds before the parent's own. */
  shouldFilterAPopulatedOneToManyInsideTheStatement() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, InventoryAdjustment, {
        $select: { id: true, description: true },
        $populate: {
          itemAdjustments: { $select: { buyPrice: true, number: true }, $where: { buyPrice: { $gte: 100 } } },
        },
        $where: { createdAt: { $gte: 1000 } },
      }),
    );

    expect(statement).toBe(
      `SELECT "InventoryAdjustment"."id", "InventoryAdjustment"."description", (SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json)` +
        ' FROM (SELECT "itemAdjustments"."buyPrice"::text "buyPrice", "itemAdjustments"."number"::text "number"' +
        ' FROM "ItemAdjustment" "itemAdjustments" WHERE "itemAdjustments"."buyPrice" >= $1' +
        ' AND "itemAdjustments"."inventoryAdjustmentId" = "InventoryAdjustment"."id") "itemAdjustments"' +
        ' CROSS JOIN LATERAL (SELECT "itemAdjustments"."buyPrice", "itemAdjustments"."number") "_uql_row") "itemAdjustments"' +
        ' FROM "InventoryAdjustment" WHERE "InventoryAdjustment"."createdAt" >= $2',
    );
    expect(values).toEqual([100, 1000]);
  }

  /** A JSON path of a joined relation reads its column under the relation's alias. */
  shouldReadAJsonPathOfARelation() {
    const query = { $select: { id: true }, $populate: { company: { $select: { id: true } } } } as const;
    const where = this.exec((ctx) =>
      this.dialect.find(ctx, User, { ...query, $where: { company: { 'kind.private': 1 } } }),
    );
    const sort = this.exec((ctx) =>
      this.dialect.find(ctx, User, { ...query, $sort: { company: { 'kind.private': 1 } } }),
    );

    const read =
      'SELECT "User"."id", "company"."id" "company.id" FROM "User" LEFT JOIN "Company" "company" ON "company"."id" = "User"."companyId"';
    expect(where.sql).toBe(
      `${read} WHERE EXISTS (SELECT 1 FROM "Company" "company_2" WHERE "company_2"."id" = "User"."companyId" AND ` +
        `CASE WHEN JSONB_TYPEOF(("company_2"."kind"->'private')) = 'number' THEN (("company_2"."kind"->>'private'))::numeric END = ($1)::numeric)`,
    );
    expect(sort.sql).toBe(`${read} ORDER BY ("company"."kind"->'private')`);
  }

  /** A to-many's rows ordered by what they project, carried out under its own name rather than a second time. */
  shouldOrderAPopulatedToManyByTheRankItProjects() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $populate: {
          tags: {
            $select: { name: true },
            $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
            $sort: { $text: { $order: 'desc', $project: 'rank' } },
            $limit: 2,
          },
        },
      }),
    );

    expect(statement).toContain(`JSON_AGG("_uql_row" ORDER BY "tags"."rank" DESC)`);
    expect(statement).toContain(`WEBSEARCH_TO_TSQUERY($1)) "rank" FROM "Tag" "tags"`);
  }

  /** An empty name is refused as any other, rather than ordering by a column nothing selected. */
  shouldRejectAnEmptyTextProjection() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, {
          $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
          $sort: { $text: { $project: '' } },
        }),
      ),
    ).toThrow("$project '' is no plain name");
  }

  /** A to-one is joined, so its filter joins with it, binding before the parent's own. */
  shouldFilterAPopulatedManyToOneInItsJoin() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true, name: true },
        $populate: { tax: { $select: { name: true, percentage: true }, $where: { percentage: { $gte: 10 } } } },
        $where: { salePrice: { $gte: 50 } },
      }),
    );

    expect(statement).toBe(
      'SELECT "Item"."id", "Item"."name", "tax"."id" "tax.id", "tax"."name" "tax.name", "tax"."percentage" "tax.percentage" ' +
        'FROM "Item" LEFT JOIN "Tax" "tax" ON "tax"."id" = "Item"."taxId" AND "tax"."percentage" >= $1 ' +
        'WHERE "Item"."salePrice" >= $2',
    );
    expect(values).toEqual([10, 50]);
  }

  /** A conflict key the entity fills on every update stays out of the SET list: the upsert matched on it. */
  shouldKeepAConflictKeyAnUpdateFillsOutOfTheUpsertSet() {
    @Entity({ name: 'RefreshedCode' })
    class RefreshedCode {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().onUpdate(() => 'refreshed')) code!: string;
      @Field(f.string()) label!: string;
    }
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.upsert(ctx, RefreshedCode, { $conflict: { code: true } }, { code: 'a', label: 'x' }),
    );
    expect(statement).toBe(
      'INSERT INTO "RefreshedCode" ("code", "label") VALUES ($1, $2) ON CONFLICT ("code") DO UPDATE SET "label" = EXCLUDED."label"',
    );
  }
}

createSpec(new PostgresDialectSpec());
