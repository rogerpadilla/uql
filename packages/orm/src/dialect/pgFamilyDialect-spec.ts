import { expect } from 'vitest';
import { Entity, f, Field } from '../entity/index.js';
import {
  anyUuid,
  Company,
  Item,
  ItemTag,
  JsonRecord,
  MeasureUnitCategory,
  Profile,
  Tax,
  TaxCategory,
  TypedRow,
  User,
  UserWithNonUpdatableId,
} from '../test/index.js';
import type { Json, UpdatePayload } from '../type/index.js';
import { refs, sql } from '../util/index.js';
import { AbstractSqlDialectSpec, type JsonUpdateCaseName } from './abstractSqlDialect-spec.js';

/**
 * Shared expectations for the Postgres-wire dialects (PostgreSQL, CockroachDB): `$n` placeholders,
 * `ON CONFLICT` upserts, `= ANY($1)` sets, the `jsonb` operators, `BEGIN [ISOLATION LEVEL ...]`.
 * `MySqlFamilySpec` is the same shape for MySQL and MariaDB.
 */
/** A uuid column beside a JSON one, which compare only as text: Postgres has no `text = uuid`. */
@Entity()
class OwnedDoc {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.uuid().nullable()) ownerId?: string | null;
  @Field(f.jsonb().nullable()) meta?: Json<{ owner?: string }> | null;
}

export abstract class PgFamilySpec extends AbstractSqlDialectSpec {
  protected override textRef(column: string): string {
    return `${column}::text`;
  }

  /** The array a query binds, DDL writes as the literal of the same array, which takes the type it is compared with. */
  override shouldInterpolateAnArrayAlikeInAQueryAndInDdl() {
    const res = this.exec((ctx) => this.dialect.getRawValue(ctx, { value: this.arrayStatement }));
    expect(res.sql).toBe('kind = ANY($1)');
    expect(res.values).toEqual([['a', "o'b"]]);
    expect(this.dialect.compileDdl(this.arrayStatement)).toBe(`kind = ANY('{"a","o''b"}')`);
  }

  /** A ref read as text beside a JSON path, which a typed column would refuse: `text = uuid` has no operator. */
  shouldCompareAJsonPathWithARefAsText() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, OwnedDoc, { $select: { id: true }, $where: { 'meta.owner': refs(OwnedDoc).ownerId } }),
    );
    expect(statement).toContain(`= "ownerId"::text`);
  }

  /** How this engine types a config literal, and the function reading a search's text. */
  protected readonly textConfigCast: string = '::regconfig';
  protected readonly textQueryFn: string = 'WEBSEARCH_TO_TSQUERY';

  /** The document over `columns`, and the search read under `config`, open for its value. */
  private textParts(columns: readonly string[], config?: string): { document: string; query: string } {
    const text = columns.map((column) => `COALESCE("${column}", '')`).join(` || ' ' || `);
    const arg = config === undefined ? '' : `'${config}'${this.textConfigCast}, `;
    return { document: `TO_TSVECTOR(${arg}${text})`, query: `${this.textQueryFn}(${arg}` };
  }

  /** A `$text` over `columns` as this engine spells it: the document, then the search read under `config`. */
  protected textSearch(columns: readonly string[], config?: string): string {
    const { document, query } = this.textParts(columns, config);
    return `${document} @@ ${query}`;
  }

  /** What a `$sort` by `$text` orders by: the document's rank against the same search. */
  protected textRank(columns: readonly string[], config?: string): string {
    const { document, query } = this.textParts(columns, config);
    return `TS_RANK(${document}, ${query}`;
  }

  /** One key's list binds as one array, so it never needs splitting. */
  shouldFitASingleKeyListInOneArray() {
    expect(this.dialect.keyListCapacity(1)).toBe(Infinity);
  }

  /** A composite key binds a value per column of each row, so its list splits within the bind budget. */
  shouldSplitACompositeKeyListWithinTheBindBudget() {
    const rows = this.dialect.keyListCapacity(2);
    expect(rows).toBeGreaterThan(1);
    expect(rows * 2).toBeLessThanOrEqual(this.dialect.maxBindValues);
  }

  /** The document itself at the empty path: as JSON the column, as text its root read out. */
  shouldReadTheRootOfAJsonDocument() {
    expect(this.dialect.jsonPathExpr('"doc"', '', 'json')).toBe('"doc"');
    expect(this.dialect.jsonPathExpr('"doc"', '', 'text')).toBe(`("doc" #>> '{}')`);
  }

  override shouldBeValidEscapeCharacter() {
    expect(this.dialect.escapeIdChar).toBe('"');
  }

  override shouldBeginTransaction() {
    expect(this.dialect.beginTransactionCommand).toBe('BEGIN');
  }

  override shouldGetBeginTransactionStatementsWithoutIsolationLevel() {
    expect(this.dialect.getBeginTransactionStatements()).toEqual(['BEGIN']);
  }

  /** Neither runs `FOR UPDATE` beside a window function, so a locked paged read takes two. */
  shouldNotRunAWindowUnderARowLock() {
    expect(this.dialect.features.rowLocks).toMatchObject({ withWindow: false });
  }

  shouldGetBeginTransactionStatementsWithIsolationLevel() {
    expect(this.dialect.getBeginTransactionStatements({ isolationLevel: 'read committed' })).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
    ]);
    expect(this.dialect.getBeginTransactionStatements({ isolationLevel: 'serializable' })).toEqual([
      'BEGIN ISOLATION LEVEL SERIALIZABLE',
    ]);
    expect(this.dialect.getBeginTransactionStatements({ isolationLevel: 'repeatable read' })).toEqual([
      'BEGIN ISOLATION LEVEL REPEATABLE READ',
    ]);
    expect(this.dialect.getBeginTransactionStatements({ isolationLevel: 'read uncommitted' })).toEqual([
      'BEGIN ISOLATION LEVEL READ UNCOMMITTED',
    ]);
  }

  shouldBeginAReadOnlyTransaction() {
    expect(this.dialect.getBeginTransactionStatements({ readOnly: true })).toEqual(['BEGIN READ ONLY']);
    expect(this.dialect.getBeginTransactionStatements({ readOnly: true, isolationLevel: 'serializable' })).toEqual([
      'BEGIN ISOLATION LEVEL SERIALIZABLE, READ ONLY',
    ]);
  }

  override shouldInsertMany() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, User, [
        {
          name: 'Some name 1',
          email: 'someemail1@example.com',
          createdAt: 123,
        },
        {
          name: 'Some name 2',
          email: 'someemail2@example.com',
          createdAt: 456,
        },
        {
          name: 'Some name 3',
          email: 'someemail3@example.com',
          createdAt: 789,
        },
      ]),
    );
    expect(statement).toBe(
      'INSERT INTO "User" ("name", "email", "createdAt", "id") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12) RETURNING "id" "id"',
    );
    expect(values).toEqual([
      'Some name 1',
      'someemail1@example.com',
      123,
      anyUuid,
      'Some name 2',
      'someemail2@example.com',
      456,
      anyUuid,
      'Some name 3',
      'someemail3@example.com',
      789,
      anyUuid,
    ]);
  }

  /**
   * A mixed batch: columns are the union across records (first-seen order), an explicit id is kept,
   * and any column a record omits (the missing id in row 2, the missing email in row 1) inserts its
   * database default.
   */

  /**
   * A mixed batch: columns are the union across records (first-seen order), an explicit id is kept,
   * and any column a record omits (the missing id in row 2, the missing email in row 1) inserts its
   * database default.
   */
  override shouldInsertManyWithHeterogeneousColumns() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, User, [
        { id: '5', name: 'Some name 1', createdAt: 123 },
        { name: 'Some name 2', email: 'someemail2@example.com', createdAt: 456 },
      ]),
    );
    expect(statement).toBe(
      'INSERT INTO "User" ("id", "name", "createdAt", "email") VALUES ($1, $2, $3, DEFAULT), ($4, $5, $6, $7) RETURNING "id" "id"',
    );
    expect(values).toEqual(['5', 'Some name 1', 123, anyUuid, 'Some name 2', 456, 'someemail2@example.com']);
  }

  protected override emptyRowInsert(): string {
    return 'INSERT INTO "InvoiceLine" DEFAULT VALUES RETURNING "id" "id"';
  }

  override shouldInsertOne() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, User, {
        name: 'Some Name',
        email: 'someemail@example.com',
        createdAt: 123,
      }),
    );
    expect(statement).toBe(
      'INSERT INTO "User" ("name", "email", "createdAt", "id") VALUES ($1, $2, $3, $4) RETURNING "id" "id"',
    );
    expect(values).toEqual(['Some Name', 'someemail@example.com', 123, anyUuid]);
  }

  override shouldInsertWithOnInsertId() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, TaxCategory, {
        name: 'Some Name',
        createdAt: 123,
      }),
    );
    expect(statement).toMatch(
      /^INSERT INTO "TaxCategory" \("name", "createdAt", "pk"\) VALUES \(\$1, \$2, \$3\) RETURNING "pk" "id"$/,
    );
    expect(values[0]).toBe('Some Name');
    expect(values[1]).toBe(123);
    expect(values[2]).toMatch(/.+/);
  }

  override shouldUpsert() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        User,
        { $conflict: { id: true } },
        {
          id: '1',
          name: 'Some Name',
          createdAt: 123,
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "User" ("id", "name", "createdAt") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name", "createdAt" = EXCLUDED."createdAt", "updatedAt" = $4`,
    );
    expect(values).toEqual(['1', 'Some Name', 123, expect.any(Number)]);
  }

  /** A found row takes the update only where `$where` holds of it, read through the table's name. */
  shouldUpsertOnlyWhereTheFoundRowMatches() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        Tax,
        { $conflict: { id: true }, $where: { percentage: { $lt: 20 } } },
        { id: 'a', name: 'x', percentage: 1 },
      ),
    );
    expect(statement).toBe(
      'INSERT INTO "Tax" ("id", "name", "percentage", "createdAt") VALUES ($1, $2, $3, $4) ON CONFLICT ("id") DO UPDATE SET ' +
        '"name" = EXCLUDED."name", "percentage" = EXCLUDED."percentage", "updatedAt" = $5 WHERE "Tax"."percentage" < $6',
    );
    expect(values).toEqual(['a', 'x', 1, expect.any(Number), expect.any(Number), 20]);
  }

  override shouldUpsertMany() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(ctx, User, { $conflict: { id: true } }, [
        {
          id: '1',
          name: 'Name A',
          createdAt: 100,
        },
        {
          id: '2',
          name: 'Name B',
          createdAt: 200,
        },
      ]),
    );
    expect(statement).toMatch(
      /^INSERT INTO "User" .*VALUES \(\$1, \$2, \$3\), \(\$4, \$5, \$6\) ON CONFLICT \("id"\) DO UPDATE SET /,
    );
    expect(values).toHaveLength(7);
  }

  /**
   * Each fallback (non-`EXCLUDED`) update column binds its own value, numbered after the rows: with two such
   * columns, each binds its own.
   */
  shouldUpsertWithTwoFallbackUpdateColumns() {
    @Entity({ name: 'UpsertFallbackWidget' })
    class UpsertFallbackWidget {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) email!: string | null;
      @Field(
        f
          .number()
          .nullable()
          .onUpdate(() => 111),
      )
      updatedAt?: number | null;
      @Field(
        f
          .string()
          .nullable()
          .onUpdate(() => 'v2'),
      )
      version?: string | null;
    }

    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(ctx, UpsertFallbackWidget, { $conflict: { email: true } }, { email: 'a@b.com' }),
    );
    expect(statement).toBe(
      `INSERT INTO "UpsertFallbackWidget" ("email") VALUES ($1) ON CONFLICT ("email") DO UPDATE SET "updatedAt" = $2, "version" = $3`,
    );
    expect(values).toEqual(['a@b.com', 111, 'v2']);
  }

  /** A RETURNING clause on every insert, unlike the base's `firstId` (MySQL) expectation. */

  /** A RETURNING clause on every insert, unlike the base's `firstId` (MySQL) expectation. */
  override shouldInsertManyWithSpecifiedIdsAndOnInsertIdAsDefault() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, TaxCategory, [
        { name: 'Some Name A' },
        { pk: '50', name: 'Some Name B' },
        { name: 'Some Name C' },
        { pk: '70', name: 'Some Name D' },
      ]),
    );
    expect(statement).toMatch(
      /^INSERT INTO "TaxCategory" \("name", "createdAt", "pk"\) VALUES \(\$1, \$2, \$3\), \(\$4, \$5, \$6\), \(\$7, \$8, \$9\), \(\$10, \$11, \$12\) RETURNING "pk" "id"$/,
    );
    expect(values[0]).toBe('Some Name A');
    expect(values[2]).toMatch(/.+/);
    expect(values[3]).toBe('Some Name B');
    expect(values[5]).toBe('50');
  }

  /** `$in`/array-membership binds as a single native array via `= ANY(...)`, not `IN (?, ?, ...)`. */
  override shouldFind$in() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: ['1', '2', '3'] },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(`SELECT "id" FROM "User" WHERE "name" = $1 AND "companyId" = ANY($2)${this.pgr(10)}`);
    expect(res.values).toEqual(['some', ['1', '2', '3']]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: { $in: ['1', '2', '3'] } },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(`SELECT "id" FROM "User" WHERE "name" = $1 AND "companyId" = ANY($2)${this.pgr(10)}`);
    expect(res.values).toEqual(['some', ['1', '2', '3']]);
  }

  /** Same `$or`/`$and` composition as the base, but `$in` shorthand binds via `= ANY(...)`. */

  /** Same `$or`/`$and` composition as the base, but `$in` shorthand binds via `= ANY(...)`. */
  override shouldFind$orAnd$and() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { creatorId: '1', $or: [{ name: ['a', 'b', 'c'] }, { email: 'abc@example.com' }], id: '1' },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "User" WHERE "creatorId" = $1 AND ("name" = ANY($2) OR "email" = $3) AND "id" = $4',
    );
    expect(res.values).toEqual(['1', ['a', 'b', 'c'], 'abc@example.com', '1']);

    const res2 = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: {
          creatorId: '1',
          $or: [{ name: ['a', 'b', 'c'] }, { email: 'abc@example.com' }],
          id: '1',
          email: 'e',
        },
      }),
    );
    expect(res2.sql).toBe(
      'SELECT "id" FROM "User" WHERE "creatorId" = $1' +
        ' AND ("name" = ANY($2) OR "email" = $3) AND "id" = $4 AND "email" = $5',
    );
    expect(res2.values).toEqual(['1', ['a', 'b', 'c'], 'abc@example.com', '1', 'e']);

    const res3 = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: {
          creatorId: '1',
          $or: [{ name: ['a', 'b', 'c'] }, { email: 'abc@example.com' }],
          id: '1',
          email: 'e',
        },
        $sort: { name: 1, createdAt: -1 },
        $skip: 50,
        $limit: 10,
      }),
    );
    expect(res3.sql).toBe(
      'SELECT "id" FROM "User" WHERE "creatorId" = $1' +
        ' AND ("name" = ANY($2) OR "email" = $3)' +
        ' AND "id" = $4 AND "email" = $5' +
        ` ORDER BY "name", "createdAt" DESC${this.pgr(10, 50, true)}`,
    );
    expect(res3.values).toEqual(['1', ['a', 'b', 'c'], 'abc@example.com', '1', 'e']);

    const res4 = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: {
          $or: [
            {
              creatorId: '1',
              id: '1',
              email: 'e',
            },
            { name: ['a', 'b', 'c'], email: 'abc@example.com' },
          ],
        },
        $sort: { name: 'asc', createdAt: 'desc' },
        $skip: 50,
        $limit: 10,
      }),
    );
    expect(res4.sql).toBe(
      'SELECT "id" FROM "User" WHERE ("creatorId" = $1 AND "id" = $2 AND "email" = $3)' +
        ' OR ("name" = ANY($4) AND "email" = $5)' +
        ` ORDER BY "name", "createdAt" DESC${this.pgr(10, 50, true)}`,
    );
    expect(res4.values).toEqual(['1', '1', 'e', ['a', 'b', 'c'], 'abc@example.com']);
  }

  /** The `$in` sub-case binds via `= ANY(...)`, unlike the base's `IN (?, ?)`. */

  /** The `$in` sub-case binds via `= ANY(...)`, unlike the base's `IN (?, ?)`. */
  override shouldFind$whereRaw() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { creatorId: true },
        $where: { $and: [{ companyId: '1' }, sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe('SELECT "creatorId" FROM "Item" WHERE "companyId" = $1 AND SUM(salePrice) > 500');
    expect(res.values).toEqual(['1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $or: [{ companyId: '1' }, { id: '5' }, sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Item" WHERE "companyId" = $1 OR "id" = $2 OR SUM(salePrice) > 500');
    expect(res.values).toEqual(['1', '5']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $or: [{ id: '1' }, sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Item" WHERE "id" = $1 OR SUM(salePrice) > 500');
    expect(res.values).toEqual(['1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $or: [sql`SUM(salePrice) > 500`, { id: '1' }, { companyId: '1' }] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Item" WHERE SUM(salePrice) > 500 OR "id" = $1 OR "companyId" = $2');
    expect(res.values).toEqual(['1', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $and: [sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Item" WHERE SUM(salePrice) > 500');

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { creatorId: true },
        $where: { $or: [{ id: { $in: ['1', '2'] } }, { code: 'abc' }] },
      }),
    );
    expect(res.sql).toBe('SELECT "creatorId" FROM "Item" WHERE "id" = ANY($1) OR "code" = $2');
    expect(res.values).toEqual([['1', '2'], 'abc']);
  }

  /** `$not` on an array value goes through the same `= ANY(...)` array binding as `$in`. */

  /** `$not` on an array value goes through the same `= ANY(...)` array binding as `$in`. */
  override shouldFind$not() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: 'Some' }] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "User" WHERE NOT "name" = $1');
    expect(res.values).toEqual(['Some']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: { $not: '123' } },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Company" WHERE NOT ("id" = $1)');
    expect(res.values).toEqual(['123']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: { $not: ['123', '456'] } },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Company" WHERE NOT ("id" = ANY($1))');
    expect(res.values).toEqual([['123', '456']]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: '123', name: { $not: { $startsWith: 'a' } } },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Company" WHERE "id" = $1 AND NOT ("name" LIKE $2 ESCAPE \'\\\')');
    expect(res.values).toEqual(['123', 'a%']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { name: { $not: { $startsWith: 'a', $endsWith: 'z' } } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "Company" WHERE NOT (("name" LIKE $1 ESCAPE \'\\\' AND "name" LIKE $2 ESCAPE \'\\\'))',
    );
    expect(res.values).toEqual(['a%', '%z']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: { $like: 'Some', $ne: 'Something' } }] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "User" WHERE NOT ("name" LIKE $1 ESCAPE \'\\\' AND "name" <> $2)');
    expect(res.values).toEqual(['Some', 'Something']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: 'abc' }, { creatorId: '1' }] },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "User" WHERE NOT ("name" = $1 AND "creatorId" = $2)');
    expect(res.values).toEqual(['abc', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Tax, {
        $select: { id: true },
        $where: { companyId: '1', name: { $not: { $startsWith: 'a' } } },
      }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "Tax" WHERE "companyId" = $1 AND NOT ("name" LIKE $2 ESCAPE \'\\\')');
    expect(res.values).toEqual(['1', 'a%']);
  }

  /** A JSONB column always binds with an explicit cast, even for `null`. */

  /** A JSONB column always binds with an explicit cast, even for `null`. */
  override shouldUpdateWithJsonNull() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          kind: null,
          updatedAt: 123,
        },
      ),
    );
    expect(statement).toBe('UPDATE "Company" SET "kind" = $1::jsonb, "updatedAt" = $2 WHERE "id" = $3');
    expect(values).toEqual([null, 123, '1']);
  }

  /** `$in`/`$nin` inside `$having` also bind as a native array via `= ANY`/`<> ALL`. */

  /** `$in`/`$nin` inside `$having` also bind as a native array via `= ANY`/`<> ALL`. */
  override shouldAggregateWithHavingIn() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $in: [1, 5, 10] } },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) = ANY(');
    expect(values).toEqual([[1, 5, 10]]);
  }

  override shouldAggregateWithHavingNin() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $nin: [0, 999] } },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) <> ALL(');
    expect(values).toEqual([[0, 999]]);
  }

  shouldUpsertWithDifferentColumnNames() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        Profile,
        { $conflict: { pk: true } },
        {
          pk: '1',
          picture: 'image.jpg',
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "user_profile" ("pk", "image", "createdAt") VALUES ($1, $2, $3) ON CONFLICT ("pk") DO UPDATE SET "image" = EXCLUDED."image", "updatedAt" = $4`,
    );
    expect(values).toEqual(['1', 'image.jpg', expect.any(Number), expect.any(Number)]);
  }

  shouldUpsertWithNonUpdatableFields() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        User,
        { $conflict: { id: true } },
        {
          id: '1',
          email: 'a@b.com',
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "User" ("id", "email", "createdAt") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "updatedAt" = $4`,
    );
    expect(values).toEqual(['1', 'a@b.com', expect.any(Number), expect.any(Number)]);
  }

  shouldUpsertWithNonUpdatableId() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        UserWithNonUpdatableId,
        { $conflict: { id: true } },
        {
          id: 1,
          name: 'Some Name',
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "UserWithNonUpdatableId" ("id", "name") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name"`,
    );
    expect(values).toEqual([1, 'Some Name']);
  }

  shouldUpsertWithDoNothing() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        ItemTag,
        { $conflict: { id: true }, $update: false },
        {
          id: '1',
        },
      ),
    );
    expect(statement).toBe(`INSERT INTO "ItemTag" ("id") VALUES ($1) ON CONFLICT ("id") DO NOTHING`);
    expect(values).toEqual(['1']);
  }

  shouldUpsertWithCompositeKeys() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        ItemTag,
        { $conflict: { itemId: true, tagId: true } },
        {
          itemId: '1',
          tagId: '2',
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "ItemTag" ("itemId", "tagId", "id") VALUES ($1, $2, $3) ON CONFLICT ("itemId", "tagId") DO UPDATE SET "itemId" = "ItemTag"."itemId"`,
    );
    expect(values).toEqual(['1', '2', anyUuid]);
  }

  shouldUpsertWithOnUpdateField() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        User,
        { $conflict: { id: true } },
        {
          id: '1',
          name: 'Some Name',
        },
      ),
    );
    expect(statement).toMatch(
      /^INSERT INTO "User" \(.*"id".*"name".*"createdAt".*\) VALUES \(.*\$1, \$2, \$3.*\) ON CONFLICT \("id"\) DO UPDATE SET .*"name" = EXCLUDED."name".*"updatedAt" = \$4.*$/,
    );
    expect(values).toEqual(['1', 'Some Name', expect.any(Number), expect.any(Number)]);
  }

  shouldUpsertWithComputedField() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        Item,
        { $conflict: { id: true } },
        {
          id: '1',
          name: 'Some Item',
          // @ts-expect-error: a computed field is read, never written
          tagsCount: 5,
        },
      ),
    );
    expect(statement).toBe(
      `INSERT INTO "Item" ("id", "name", "createdAt") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = $4`,
    );
    expect(values).toEqual(['1', 'Some Item', expect.any(Number), expect.any(Number)]);
  }

  override shouldFind$regex() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $regex: '^some' } },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "User" WHERE "name" ~ $1');
    expect(values).toEqual(['^some']);
  }

  override shouldFind$text() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true, description: true }, $value: 'some text' }, code: '1' },
        $limit: 30,
      }),
    );
    expect(res.sql).toBe(
      `SELECT "id" FROM "Item" WHERE ${this.textSearch(['name', 'description'])}$1) AND "code" = $2${this.pgr(30)}`,
    );
    expect(res.values).toEqual(['some text', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: {
          $text: { $fields: { name: true }, $value: 'something' },
          name: { $ne: 'other unwanted' },
          creatorId: '1',
        },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT "id" FROM "User" WHERE ${this.textSearch(['name'])}$1) AND "name" <> $2 AND "creatorId" = $3${this.pgr(10)}`,
    );
    expect(res.values).toEqual(['something', 'other unwanted', '1']);
  }

  protected override qualifiedTextSearchSql(): string {
    const text = `TO_TSVECTOR(${this.textConfigArg()}COALESCE("Item"."name", ''))`;
    const query = `${this.textQueryFn}(${this.textConfigArg()}`;
    return `SELECT "Item"."id", "tax"."id" "tax.id", "tax"."name" "tax.name" FROM "Item" LEFT JOIN "Tax" "tax" ON "tax"."id" = "Item"."taxId" WHERE ${text} @@ ${query}$1) ORDER BY TS_RANK(${text}, ${query}$2)) DESC`;
  }

  /** A config as the text-search functions' first argument, or nothing. */
  private textConfigArg(config?: string): string {
    return config === undefined ? '' : `'${config}'${this.textConfigCast}, `;
  }

  protected override projectedTextRelevance(): { sql: string; values: unknown[] } {
    const { document, query } = this.textParts(['name']);
    return {
      sql: `SELECT "id", TS_RANK(${document}, ${query}$1)) "score" FROM "Item" WHERE ${document} @@ ${query}$2) ORDER BY "score" DESC`,
      values: ['lamp', 'lamp'],
    };
  }

  override shouldSortBy$textRelevance() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
        $sort: { $text: 'desc', name: 'asc' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT "id" FROM "Item" WHERE ${this.textSearch(['name'])}$1) ORDER BY ${this.textRank(['name'])}$2)) DESC, "name"`,
    );
    expect(res.values).toEqual(['lamp', 'lamp']);
  }

  /**
   * Weights rank only, the match staying the document its index is over: a match counts its column's
   * weight, the score over every column times the lightest plus each heavier column's own times the rest.
   */
  shouldSearchAndRankByAWeightedFulltextIndex() {
    @Entity({
      indexes: (listing, index) => [
        index([{ column: listing.name, weight: 2 }, listing.description], { type: 'fulltext' }),
      ],
    })
    class Listing {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.string().nullable()) description?: string | null;
    }
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Listing, {
        $select: { id: true },
        $where: { $text: { $value: 'lamp' } },
        $sort: { $text: 'desc' },
      }),
    );
    const { document, query } = this.textParts(['name', 'description'], 'simple');
    const name = this.textParts(['name'], 'simple').document;
    expect(res.sql).toBe(
      `SELECT "id" FROM "Listing" WHERE ${document} @@ ${query}$1) ORDER BY (1 * TS_RANK(${document}, ${query}$2)) + 1 * TS_RANK(${name}, ${query}$3))) DESC`,
    );
    expect(res.values).toEqual(['lamp', 'lamp', 'lamp']);
  }

  /** A search over other fields than the weighted index's ranks them alike: the weights belong to that index. */
  shouldRankUnweightedWhereTheFieldsAreNotTheWeightedIndexs() {
    @Entity({
      indexes: (listing, index) => [
        index([{ column: listing.name, weight: 2 }, listing.description], { type: 'fulltext' }),
      ],
    })
    class Listing {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.string().nullable()) description?: string | null;
    }
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Listing, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
        $sort: { $text: 'desc' },
      }),
    );
    const { document, query } = this.textParts(['name']);
    expect(res.sql).toBe(
      `SELECT "id" FROM "Listing" WHERE ${document} @@ ${query}$1) ORDER BY TS_RANK(${document}, ${query}$2)) DESC`,
    );
  }

  override shouldUpdateWithRawString() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          kind: sql`jsonb_set(kind, '{open}', to_jsonb(1))`,
          updatedAt: 123,
        },
      ),
    );
    expect(statement).toBe(
      'UPDATE "Company" SET "kind" = jsonb_set(kind, \'{open}\', to_jsonb(1)), "updatedAt" = $1 WHERE "id" = $2',
    );
    expect(values).toEqual([123, '1']);
  }

  shouldFormatVector() {
    @Entity({ name: 'VectorItem' })
    class VectorItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, VectorItem, {
        vec: [1, 2, 3],
      }),
    );
    expect(statement).toBe('INSERT INTO "VectorItem" ("vec") VALUES ($1::vector) RETURNING "id" "id"');
    expect(values).toEqual(['[1,2,3]']);
  }

  shouldEscape() {
    expect(this.dialect.escape("it's")).toBe("'it''s'");
  }

  shouldFind$elemMatch() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { city: 'NYC', zip: '10001' } } },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "JsonRecord" WHERE "entries" @> $1::jsonb');
    expect(values).toEqual(['[{"city":"NYC","zip":"10001"}]']);
  }

  shouldFind$all() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $all: ['admin', 'user'] } },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "JsonRecord" WHERE "entries" @> $1::jsonb');
    expect(values).toEqual(['["admin","user"]']);
  }

  shouldFind$size() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $size: 3 } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) = $1',
    );
    expect(values).toEqual([3]);
  }

  shouldFind$sizeWithComparison() {
    // Single comparison operator
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $size: { $gte: 2 } } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) >= $1',
    );
    expect(res.values).toEqual([2]);

    // Multiple comparison operators
    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $size: { $gt: 0, $lte: 5 } } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE (JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) > $1 AND JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) <= $2)',
    );
    expect(res.values).toEqual([0, 5]);

    // $between
    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $size: { $between: [1, 10] } } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) BETWEEN $1 AND $2',
    );
    expect(res.values).toEqual([1, 10]);
  }

  /** A `$size` count numbers its placeholders in a fragment of its own, which has to start after the values before it. */
  shouldFind$sizeAfterAnotherBoundValue() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { id: 7, entries: { $size: 3 } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE "id" = $1 AND JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) = $2',
    );
    expect(res.values).toEqual([7, 3]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { id: 7, entries: { $size: { $gt: 0, $lte: 5 } } },
      }),
    );
    expect(res.sql).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE "id" = $1 AND (JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) > $2 AND JSONB_ARRAY_LENGTH(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) <= $3)',
    );
    expect(res.values).toEqual([7, 0, 5]);
  }

  shouldFind$elemMatchWithOperators() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { city: { $ilike: 'new%' } } } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE EXISTS (SELECT 1 FROM JSONB_ARRAY_ELEMENTS(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) AS _uql_elem WHERE (_uql_elem->>\'city\') ILIKE $1 ESCAPE \'\\\')',
    );
    expect(values).toEqual(['new%']);
  }

  shouldFind$elemMatchWithMultipleOperators() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { price: { $gt: 100 }, active: { $eq: true } } } },
      }),
    );
    expect(statement).toBe(
      "SELECT \"id\" FROM \"JsonRecord\" WHERE EXISTS (SELECT 1 FROM JSONB_ARRAY_ELEMENTS(CASE WHEN JSONB_TYPEOF(\"entries\") = 'array' THEN \"entries\" END) AS _uql_elem WHERE CASE WHEN JSONB_TYPEOF((_uql_elem->'price')) = 'number' THEN ((_uql_elem->>'price'))::numeric END > ($1)::numeric AND (_uql_elem->'active') = $2::jsonb)",
    );
    // The boolean compares as JSON: extracting it as text loses the type.
    expect(values).toEqual([100, 'true']);
  }

  shouldFind$elemMatchWithMixedConditions() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { name: 'exact', status: { $in: ['active', 'pending'] } } } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE EXISTS (SELECT 1 FROM JSONB_ARRAY_ELEMENTS(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) AS _uql_elem WHERE (_uql_elem->>\'name\') = $1 AND (_uql_elem->>\'status\') = ANY($2))',
    );
    expect(values).toEqual(['exact', ['active', 'pending']]);
  }

  shouldFind$elemMatchHoldingBesideAnOperator() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { tags: ['a'], meta: { size: 1 }, price: { $gt: 1 } } } },
      }),
    );
    expect(statement).toBe(
      "SELECT \"id\" FROM \"JsonRecord\" WHERE EXISTS (SELECT 1 FROM JSONB_ARRAY_ELEMENTS(CASE WHEN JSONB_TYPEOF(\"entries\") = 'array' THEN \"entries\" END) AS _uql_elem WHERE (_uql_elem->'tags') @> $1::jsonb AND CASE WHEN JSONB_TYPEOF(((_uql_elem->'meta')->'size')) = 'number' THEN (((_uql_elem->'meta')->>'size'))::numeric END = ($2)::numeric AND CASE WHEN JSONB_TYPEOF((_uql_elem->'price')) = 'number' THEN ((_uql_elem->>'price'))::numeric END > ($3)::numeric)",
    );
    expect(values).toEqual(['["a"]', 1, 1]);
  }

  shouldFind$elemMatchWithStringOperators() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { name: { $startsWith: 'Test' } } } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "JsonRecord" WHERE EXISTS (SELECT 1 FROM JSONB_ARRAY_ELEMENTS(CASE WHEN JSONB_TYPEOF("entries") = \'array\' THEN "entries" END) AS _uql_elem WHERE (_uql_elem->>\'name\') LIKE $1 ESCAPE \'\\\')',
    );
    expect(values).toEqual(['Test%']);
  }

  shouldFind$elemMatchWithAllOperators() {
    // Test $ne
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { status: { $ne: 'deleted' } } } },
      }),
    );
    expect(res.sql).toContain("(_uql_elem->>'status') <> $1");

    // Test $gte, $lt, $lte
    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { qty: { $gte: 10 }, price: { $lt: 50 }, discount: { $lte: 20 } } } },
      }),
    );
    expect(res.sql).toContain(
      "CASE WHEN JSONB_TYPEOF((_uql_elem->'qty')) = 'number' THEN ((_uql_elem->>'qty'))::numeric END >= ($1)::numeric",
    );
    expect(res.sql).toContain(
      "CASE WHEN JSONB_TYPEOF((_uql_elem->'price')) = 'number' THEN ((_uql_elem->>'price'))::numeric END < ($2)::numeric",
    );
    expect(res.sql).toContain(
      "CASE WHEN JSONB_TYPEOF((_uql_elem->'discount')) = 'number' THEN ((_uql_elem->>'discount'))::numeric END <= ($3)::numeric",
    );

    // Test $like, $endsWith, $iendsWith, $istartsWith, $includes, $iincludes
    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: {
          entries: {
            $elemMatch: {
              a: { $like: '%x%' },
              b: { $endsWith: '.pdf' },
              c: { $iendsWith: '.PDF' },
              d: { $istartsWith: 'Hi' },
              e: { $includes: 'mid' },
              f: { $iincludes: 'MID' },
            },
          },
        },
      }),
    );
    expect(res.sql).toContain("(_uql_elem->>'a') LIKE");
    expect(res.sql).toContain("(_uql_elem->>'b') LIKE");
    expect(res.sql).toContain("(_uql_elem->>'c') ILIKE");
    expect(res.sql).toContain("(_uql_elem->>'d') ILIKE");
    expect(res.sql).toContain("(_uql_elem->>'e') LIKE");
    expect(res.sql).toContain("(_uql_elem->>'f') ILIKE");

    // Test $regex, $nin
    res = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { code: { $regex: '^A' }, tag: { $nin: ['x', 'y'] } } } },
      }),
    );
    expect(res.sql).toContain("(_uql_elem->>'code') ~ $1");
    expect(res.sql).toContain("(_uql_elem->>'tag') <> ALL($2)");
  }

  shouldFindByJsonDotNotation() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { 'kind.public': 1 },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "Company" WHERE CASE WHEN JSONB_TYPEOF(("kind"->\'public\')) = \'number\' THEN (("kind"->>\'public\'))::numeric END = ($1)::numeric',
    );
    expect(values).toEqual([1]);
  }

  shouldFindByJsonDotNotationWithOperator() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { 'kind.private': { $ne: 0 } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "Company" WHERE CASE WHEN JSONB_TYPEOF(("kind"->\'private\')) = \'number\' THEN (("kind"->>\'private\'))::numeric END <> ($1)::numeric',
    );
    expect(values).toEqual([0]);
  }

  shouldFindByJsonDotNotationWithNumericCast() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { 'kind.public': { $gt: 0, $lte: 1 } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "Company" WHERE (CASE WHEN JSONB_TYPEOF(("kind"->\'public\')) = \'number\' THEN (("kind"->>\'public\'))::numeric END > ($1)::numeric AND CASE WHEN JSONB_TYPEOF(("kind"->\'public\')) = \'number\' THEN (("kind"->>\'public\'))::numeric END <= ($2)::numeric)',
    );
    expect(values).toEqual([0, 1]);
  }

  shouldFindByJsonDotNotationWithIlike() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { 'kind.description': { $ilike: '%active%' } },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "Company" WHERE ("kind"->>\'description\') ILIKE $1 ESCAPE \'\\\'');
    expect(values).toEqual(['%active%']);
  }

  shouldFindByManyToManyRelation() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { tags: { id: '5' } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "Item" WHERE EXISTS (SELECT 1 FROM "ItemTag" WHERE "ItemTag"."itemId" = "Item"."id" AND "ItemTag"."tagId" IN (SELECT "tags"."id" FROM "Tag" "tags" WHERE "tags"."id" = $1))',
    );
    expect(values).toEqual(['5']);
  }

  shouldFindByOneToManyRelation() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnitCategory, {
        $select: { id: true },
        $where: { measureUnits: { name: 'kg' } },
      }),
    );
    expect(statement).toBe(
      'SELECT "id" FROM "MeasureUnitCategory" WHERE EXISTS (SELECT 1 FROM "MeasureUnit" "measureUnits" WHERE "measureUnits"."categoryId" = "MeasureUnitCategory"."id" AND "measureUnits"."name" = $1 AND "measureUnits"."deletedAt" IS NULL) AND "deletedAt" IS NULL',
    );
    expect(values).toEqual(['kg']);
  }

  /**
   * A to-many is read inside its parent's statement: an ordinary read under the relation's name, each row
   * aggregated whole through a LATERAL projection of the columns it answers under, so a sort term carried
   * out for the aggregate stays out of the object. A number crosses as text: JSON would round a BIGINT.
   */
  shouldReadAToManyInsideItsParentStatement() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnitCategory, {
        $select: { name: true },
        $populate: { measureUnits: { $select: { name: true, createdAt: true }, $sort: { name: 1 }, $limit: 5 } },
      }),
    );

    expect(statement).toBe(
      `SELECT "MeasureUnitCategory"."name", (SELECT COALESCE(JSON_AGG("_uql_row" ORDER BY "measureUnits"."_uql_sort_name"), '[]'::json)` +
        ' FROM (SELECT "measureUnits"."name", "measureUnits"."createdAt"::text "createdAt", "measureUnits"."name" "_uql_sort_name"' +
        ' FROM "MeasureUnit" "measureUnits" WHERE "measureUnits"."categoryId" = "MeasureUnitCategory"."id"' +
        ' AND "measureUnits"."deletedAt" IS NULL ORDER BY "_uql_sort_name" LIMIT 5) "measureUnits"' +
        ' CROSS JOIN LATERAL (SELECT "measureUnits"."name", "measureUnits"."createdAt") "_uql_row") "measureUnits"' +
        ' FROM "MeasureUnitCategory" WHERE "MeasureUnitCategory"."deletedAt" IS NULL',
    );
    expect(values).toEqual([]);
  }

  /** A many-to-many reads its targets, each once, through the junction rows pairing them to the parent. */
  shouldReadAManyToManyInsideItsParentStatement() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { name: true }, $populate: { tags: { $select: { name: true } } } }),
    );

    expect(statement).toBe(
      `SELECT "Item"."name", (SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json)` +
        ' FROM (SELECT "tags"."name" FROM "Tag" "tags" WHERE "tags"."id" IN' +
        ' (SELECT "ItemTag"."tagId" FROM "ItemTag" WHERE "ItemTag"."itemId" = "Item"."id")) "tags"' +
        ' CROSS JOIN LATERAL (SELECT "tags"."name") "_uql_row") "tags" FROM "Item"',
    );
  }

  /** A `$count` is the subquery a relation filter already counts with, aliased where the row reads it. */
  shouldCountARelationInsideItsParentStatement() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnitCategory, {
        $select: { name: true },
        $count: { measureUnits: { $where: { name: 'kg' } } },
      }),
    );

    expect(statement).toBe(
      'SELECT "name", (SELECT COUNT(*) FROM "MeasureUnit" "measureUnits" WHERE "measureUnits"."categoryId" = "MeasureUnitCategory"."id"' +
        ' AND "measureUnits"."name" = $1 AND "measureUnits"."deletedAt" IS NULL) "_count.measureUnits"' +
        ' FROM "MeasureUnitCategory" WHERE "deletedAt" IS NULL',
    );
    expect(values).toEqual(['kg']);
  }

  /** The child reads under the relation's name, so a self-reference compares it with its parent. */
  shouldReadASelfReferenceAgainstItsParent() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { name: true }, $populate: { users: { $select: { name: true } } } }),
    );

    expect(statement).toBe(
      `SELECT "User"."name", (SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json)` +
        ' FROM (SELECT "users"."name" FROM "User" "users" WHERE "users"."creatorId" = "User"."id") "users"' +
        ' CROSS JOIN LATERAL (SELECT "users"."name") "_uql_row") "users" FROM "User"',
    );
  }

  /**
   * A child's to-one joins inside its own statement, and keeps its id there as a joined row always
   * does. Every table of the statement claims an alias of its own, so no join inside shadows the parent.
   */
  shouldJoinAToOneInsideAToMany() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnitCategory, {
        $select: { name: true },
        $populate: { measureUnits: { $select: { name: true }, $populate: { category: { $select: { name: true } } } } },
      }),
    );

    expect(statement).toBe(
      `SELECT "MeasureUnitCategory"."name", (SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json)` +
        ' FROM (SELECT "measureUnits"."name", "category"."id" "category.id", "category"."name" "category.name"' +
        ' FROM "MeasureUnit" "measureUnits" LEFT JOIN "MeasureUnitCategory" "category" ON "category"."id" = "measureUnits"."categoryId"' +
        ' AND "category"."deletedAt" IS NULL' +
        ' WHERE "measureUnits"."categoryId" = "MeasureUnitCategory"."id" AND "measureUnits"."deletedAt" IS NULL) "measureUnits"' +
        ' CROSS JOIN LATERAL (SELECT "measureUnits"."name", "measureUnits"."category.id", "measureUnits"."category.name") "_uql_row")' +
        ' "measureUnits" FROM "MeasureUnitCategory" WHERE "MeasureUnitCategory"."deletedAt" IS NULL',
    );
  }

  /** `json` has no equality, so a parent that deduplicates its rows compares the array as `jsonb`. */
  shouldCompareARelationAsJsonbUnderADistinctParent() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnitCategory, {
        $select: { name: true },
        $distinct: true,
        $populate: { measureUnits: { $select: { name: true } } },
      }),
    );

    expect(statement).toBe(
      `SELECT DISTINCT "MeasureUnitCategory"."name", (SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json)` +
        ' FROM (SELECT "measureUnits"."name" FROM "MeasureUnit" "measureUnits"' +
        ' WHERE "measureUnits"."categoryId" = "MeasureUnitCategory"."id" AND "measureUnits"."deletedAt" IS NULL) "measureUnits"' +
        ' CROSS JOIN LATERAL (SELECT "measureUnits"."name") "_uql_row")::jsonb "measureUnits"' +
        ' FROM "MeasureUnitCategory" WHERE "MeasureUnitCategory"."deletedAt" IS NULL',
    );
  }

  /**
   * The children correlate on the parent's key without selecting it, so the parent keeps only what the
   * query asked for, and each child crosses JSON with its numbers as text.
   */
  override shouldFindAFalsySelectBesideAToMany() {
    const children =
      `(SELECT COALESCE(JSON_AGG("_uql_row"), '[]'::json) FROM (SELECT "users"."id", "users"."companyId",` +
      ' "users"."creatorId", "users"."createdAt"::text "createdAt", "users"."updatedAt"::text "updatedAt",' +
      ' "users"."name", "users"."email" FROM "User" "users" WHERE "users"."creatorId" = "User"."id") "users"' +
      ' CROSS JOIN LATERAL (SELECT "users"."id", "users"."companyId", "users"."creatorId", "users"."createdAt",' +
      ' "users"."updatedAt", "users"."name", "users"."email") "_uql_row") "users"';
    const expected =
      'SELECT "User"."companyId", "User"."creatorId", "User"."createdAt", "User"."updatedAt",' +
      ` "User"."name", "User"."email", ${children} FROM "User"`;

    expect(
      this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: false }, $populate: { users: true } })).sql,
    ).toBe(expected);
    expect(
      this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: false }, $populate: { users: true } })).sql,
    ).toBe(expected);
  }

  /** The rows of each parent are ordered and paged inside their own subquery. */
  override shouldPageAToManyRelation() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $populate: { tags: { $select: { name: true }, $sort: { name: 1 }, $limit: 5, $skip: 1 } },
      }),
    );

    expect(statement).toBe(
      `SELECT "Item"."id", (SELECT COALESCE(JSON_AGG("_uql_row" ORDER BY "tags"."_uql_sort_name"), '[]'::json)` +
        ' FROM (SELECT "tags"."name", "tags"."name" "_uql_sort_name" FROM "Tag" "tags" WHERE "tags"."id" IN' +
        ' (SELECT "ItemTag"."tagId" FROM "ItemTag" WHERE "ItemTag"."itemId" = "Item"."id")' +
        ' ORDER BY "_uql_sort_name" LIMIT 5 OFFSET 1) "tags" CROSS JOIN LATERAL (SELECT "tags"."name") "_uql_row") "tags" FROM "Item"',
    );
  }

  /**
   * A hidden sort column would join what `$distinct` deduplicates on, so a relation deduplicating its
   * rows is sorted only by what it selects.
   */
  shouldRejectSortingADistinctRelationByWhatItDoesNotSelect() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, MeasureUnitCategory, {
          $populate: { measureUnits: { $select: { name: true }, $distinct: true, $sort: { createdAt: 1 } } },
        }),
      ),
    ).toThrow("cannot $sort the $distinct relation 'measureUnits' by 'createdAt', which it does not select");
  }

  shouldFindByJsonDotNotationDeepPath() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { 'kind.theme.color': 'red' },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "Company" WHERE (("kind"->\'theme\')->>\'color\') = $1');
    expect(values).toEqual(['red']);
  }

  protected override readonly jsonUpdateCases: Record<JsonUpdateCaseName, { sql: string; values: unknown[] }> = {
    set: {
      sql: `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"private"}', $1::jsonb), "updatedAt" = $2 WHERE "id" = $3`,
      values: ['1', 123, '1'],
    },
    unsetOnly: {
      sql: `UPDATE "Company" SET "kind" = (("kind") #- '{"public"}') #- '{"private"}', "updatedAt" = $1 WHERE "id" = $2`,
      values: [123, '1'],
    },
    push: {
      sql: `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"tags"}', COALESCE(CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' OR JSONB_TYPEOF(("kind"->'tags')) = 'array' THEN CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' THEN '[]'::jsonb ELSE ("kind"->'tags') END || JSONB_BUILD_ARRAY($1::jsonb) END, ("kind"->'tags'))), "updatedAt" = $2 WHERE "id" = $3`,
      values: ['"new-tag"', 123, '1'],
    },
    /** `create_if_missing => false` makes a `$pull` on an absent key a no-op. */
    pull: {
      sql: `UPDATE "Company" SET "kind" = JSONB_SET("kind", '{"tags"}', COALESCE(COALESCE(CASE WHEN JSONB_TYPEOF(("kind"->'tags')) = 'array' THEN COALESCE((SELECT JSONB_AGG(_uql_pull ORDER BY _uql_pull.ord) FROM JSONB_ARRAY_ELEMENTS(("kind"->'tags')) WITH ORDINALITY AS _uql_pull(_uql_pull, ord) WHERE NOT (_uql_pull = $1::jsonb)), '[]'::jsonb) END, ("kind"->'tags')), 'null'::jsonb), false), "updatedAt" = $2 WHERE "id" = $3`,
      values: ['"a"', 123, '1'],
    },
    addToSet: {
      sql: `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"tags"}', COALESCE(CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' OR JSONB_TYPEOF(("kind"->'tags')) = 'array' THEN CASE WHEN COALESCE(JSONB_TYPEOF(("kind"->'tags')), 'null') = 'null' THEN '[]'::jsonb ELSE ("kind"->'tags') END || CASE WHEN ("kind"->'tags') @> $1::jsonb THEN '[]'::jsonb ELSE JSONB_BUILD_ARRAY($2::jsonb) END END, ("kind"->'tags'))), "updatedAt" = $3 WHERE "id" = $4`,
      values: ['["x"]', '"x"', 123, '1'],
    },
  };

  /** Outside the types, which give a JSON key no `sql()`: evaluated in place, where stringified it was `{}`. */
  shouldSetAJsonKeyToARawExpression() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          // @ts-expect-error: a JSON key takes no `sql`
          kind: { $set: { private: sql`1 + ${1}` } },
        },
      ),
    );
    expect(statement).toBe(
      `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"private"}', JSONB_BUILD_OBJECT('v', 1 + $1)->'v'), "updatedAt" = $2 WHERE "id" = $3`,
    );
    expect(values).toEqual([1, expect.any(Number), '1']);
  }

  /** A `$set` value that would be falsy in JS (`false`), to confirm it isn't dropped like a missing key. */
  shouldUpdateWithJsonSetBooleanFalse() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        { kind: { $set: { isArchived: false } }, updatedAt: 1 },
      ),
    );
    expect(statement).toBe(
      `UPDATE "Company" SET "kind" = JSONB_SET(COALESCE("kind", '{}'::jsonb), '{"isArchived"}', $1::jsonb), "updatedAt" = $2 WHERE "id" = $3`,
    );
    expect(values).toEqual(['false', 1, '1']);
  }

  /**
   * Bun SQL's `explicitJsonCast` wraps every bound JSON parameter in an extra `(::text)::jsonb`
   * cast - a driver-capability difference orthogonal to which operators are combined, so `$push`
   * alone (the simplest case) is enough to pin it without repeating the check per combination.
   */

  shouldSortByJsonDotNotation() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $sort: { 'kind.public': 1 },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "Company" ORDER BY ("kind"->\'public\')');
  }

  shouldSortByJsonDotNotationDeep() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $sort: { 'kind.theme.color': -1 },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "Company" ORDER BY (("kind"->\'theme\')->\'color\') DESC');
  }

  shouldFormatPgArrayWithBinary() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, TypedRow, {
        $select: { id: true },
        $where: { bytes: { $in: [new Uint8Array([1, 2, 3])] } },
      }),
    );
    expect(statement).toBe('SELECT "id" FROM "TypedRow" WHERE "bytes" = ANY($1)');
    expect(values).toEqual([[new Uint8Array([1, 2, 3])]]);
  }

  /**
   * `GREATEST` guards the `-1` Postgres carries for a table nothing has analyzed yet (its "no
   * statistic", verified live on PG 18), which raw would read as a negative row count.
   */

  override shouldFind$nin() {
    const values = ['1', '2'];
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { id: { $nin: values } } }),
    );
    expect(res.sql).toBe('SELECT "id" FROM "User" WHERE "id" <> ALL($1)');
    expect(res.values).toEqual([values]);
  }

  override shouldUpdateWithJsonbField() {
    const payload: UpdatePayload<Company>['kind'] = { private: 1 };
    const res = this.exec((ctx) =>
      this.dialect.update(ctx, Company, { $where: { id: '1' } }, { kind: payload, updatedAt: 123 }),
    );
    expect(res.sql).toBe('UPDATE "Company" SET "kind" = $1::jsonb, "updatedAt" = $2 WHERE "id" = $3');
    expect(res.values).toEqual(['{"private":1}', 123, '1']);
  }

  /** The config is a literal, as the fulltext index it may be served by is built over, and the same in both calls. */
  shouldSearchTextUnderAConfiguration() {
    const res = this.exec((ctx) =>
      this.dialect.where(ctx, Item, { $text: { $fields: { name: true }, $value: 'lamp', $config: 'english' } }),
    );
    expect(res.sql).toBe(` WHERE ${this.textSearch(['name'], 'english')}$1)`);
    expect(res.values).toEqual(['lamp']);
  }

  shouldQuoteAConfigurationSpelledAsALiteral() {
    const res = this.exec((ctx) =>
      this.dialect.where(ctx, Item, { $text: { $fields: { name: true }, $value: 'lamp', $config: "en'glish" } }),
    );
    expect(res.sql).toContain("'en''glish'");
  }

  /** With no `$fields`, the search runs over the columns of the fulltext index the entity declares, and under its config. */
  shouldSearchTheFulltextIndexWhereTextNamesNoFields() {
    @Entity({ indexes: (listing, index) => [index([listing.name, listing.description], { type: 'fulltext' })] })
    class Listing {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.string().nullable()) description?: string | null;
    }
    const res = this.exec((ctx) => this.dialect.where(ctx, Listing, { $text: { $value: 'lamp' } }));
    expect(res.sql).toBe(` WHERE ${this.textSearch(['name', 'description'], 'simple')}$1)`);
    expect(res.values).toEqual(['lamp']);
  }

  shouldReduceAnEmptySetToAConstant() {
    expect(this.exec((ctx) => this.dialect.where(ctx, Item, { name: { $in: [] } })).sql).toContain(' WHERE 1 = 0');
    expect(this.exec((ctx) => this.dialect.where(ctx, Item, { name: { $nin: [] } })).sql).toContain(' WHERE 1 = 1');
  }

  /** Outside the types, which give a JSON array no `sql()`: rendered in place rather than bound as an object. */
  shouldPushARawExpressionOntoAJsonArray() {
    const res = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          // @ts-expect-error: a JSON key takes no `sql`
          kind: { $push: { tags: sql`to_jsonb(${'new'}::text)` } },
        },
      ),
    );
    expect(res.sql).toContain('JSONB_BUILD_ARRAY(to_jsonb($1::text))');
    expect(res.values).toEqual(['new', expect.any(Number), '1']);
  }
}
