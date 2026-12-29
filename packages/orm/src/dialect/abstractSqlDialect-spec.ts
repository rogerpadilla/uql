import { expect } from 'vitest';
import { withContext } from '../context/context.js';
import { Entity, f, Field, getMeta, OneToMany } from '../entity/index.js';
import { parseWireQuery } from '../http/wireQuery.js';
import {
  anyUuid,
  Company,
  Reading,
  InventoryAdjustment,
  InvoiceLine,
  Item,
  ItemAdjustment,
  JsonRecord,
  MeasureUnit,
  MeasureUnitCategory,
  Profile,
  type Spec,
  type SpecRequirements,
  Tag,
  Tax,
  TaxCategory,
  User,
} from '../test/index.js';
import { SecureCollection, SecureParent } from '../test/secureEntityMock.js';
import type { Query, QueryContext, QueryLockWait, QueryWhere, AbstractType, UpdatePayload } from '../type/index.js';
import { OperandSql } from '../type/querySql.js';
import { sql, refs } from '../util/index.js';
import type { AbstractSqlDialect } from './abstractSqlDialect.js';

/** Each field of a tag left out, which a relation reads all the same. */
const EVERY_TAG_FIELD = {
  id: false,
  companyId: false,
  creatorId: false,
  createdAt: false,
  updatedAt: false,
  name: false,
  itemsCount: false,
} as const;

/** Exercises a soft-delete stamp whose value is a raw SQL expression. */
@Entity()
class SoftDeleteRaw {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(
    f
      .date()
      .nullable()
      .softDelete(() => sql(() => 'NOW()')),
  )
  deletedAt?: Date | null;
}

/** A column of each literal kind an inline context writes. */
@Entity()
class InlineRow {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.string().nullable())
  name?: string | null;
  @Field(f.boolean().nullable())
  active?: boolean | null;
  @Field(f.number().nullable())
  rank?: number | null;
}

/** Renamed PK/FK columns: a subquery must correlate on the columns, not the field keys. */
@Entity()
class RenamedParent {
  @Field(f.number().autoIncrement().name('parent_pk'))
  id?: number;
  @OneToMany(() => RenamedChild, { mappedBy: (renamedChild) => renamedChild.parentId })
  children?: RenamedChild[];
}

@Entity()
class RenamedChild {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(
    f
      .references(() => RenamedParent)
      .nullable()
      .name('parent_fk'),
  )
  parentId?: number | null;
}

export type JsonUpdateCaseName = 'set' | 'unsetOnly' | 'push' | 'pull' | 'addToSet';

/** The `kind` payload for each {@link JsonUpdateCaseName} - identical across every dialect. */
export const JSON_UPDATE_PAYLOADS: Record<JsonUpdateCaseName, UpdatePayload<Company>['kind']> = {
  set: { $set: { private: 1 } },
  unsetOnly: { $unset: ['public', 'private'] },
  push: { $push: { tags: 'new-tag' } },
  pull: { $pull: { tags: 'a' } },
  addToSet: { $addToSet: { tags: 'x' } },
};

/** The suffix each wait policy adds to `FOR UPDATE`. */
const LOCK_WAITS: Readonly<Record<QueryLockWait, string>> = { block: '', skip: ' SKIP LOCKED', nowait: ' NOWAIT' };

export abstract class AbstractSqlDialectSpec implements Spec {
  constructor(readonly dialect: AbstractSqlDialect) {}

  protected exec(
    fn: (ctx: QueryContext) => void,
    dialect: AbstractSqlDialect = this.dialect,
  ): { sql: string; values: unknown[] } {
    return dialect.compile(fn);
  }

  /** The `n`th bound-parameter placeholder: `?` for MySQL-family dialects, `$n` for Postgres-wire ones. */
  protected ph(n: number): string {
    return this.dialect.placeholder(n);
  }

  /** `it's` and `true` as this engine writes them inline: ANSI quoting and a native boolean by default. */
  protected inlineLiterals(): { readonly quoted: string; readonly truth: string } {
    return { quoted: "'it''s'", truth: 'true' };
  }

  /**
   * The pager clause this dialect emits: `LIMIT`/`OFFSET`, or `OFFSET ... FETCH NEXT` on SQL Server and
   * Oracle, which need an `ORDER BY` (`sorted` says one is already there). Asked of the dialect, so a
   * new pager syntax changes no assertion.
   */
  protected pgr(limit?: number, skip?: number, sorted = false): string {
    const ctx = this.dialect.createContext();
    this.dialect.pager(ctx, { $limit: limit, $skip: skip }, sorted);
    return ctx.sql;
  }

  protected readonly arrayStatement = sql`kind = ANY(${['a', "o'b"]})`;

  /** An interpolated array is one array value, so an engine with no array type refuses it in a query and in DDL alike. */
  shouldInterpolateAnArrayAlikeInAQueryAndInDdl() {
    const refusal = `${this.dialect.engineName} has no array type`;
    expect(() => this.exec((ctx) => this.dialect.getRawValue(ctx, { value: this.arrayStatement }))).toThrow(refusal);
    expect(() => this.dialect.compileDdl(this.arrayStatement)).toThrow(refusal);
  }

  /** `sql.join` writes values as a list on every engine, each bound in a query and inlined in DDL. */
  shouldJoinValuesAsAListAlikeInAQueryAndInDdl() {
    const statement = sql`kind IN (${sql.join(['a', 1])})`;
    const res = this.exec((ctx) => this.dialect.getRawValue(ctx, { value: statement }));
    expect(res.sql).toBe(`kind IN (${this.ph(1)}, ${this.ph(2)})`);
    expect(res.values).toEqual(['a', 1]);
    expect(this.dialect.compileDdl(statement)).toBe(`kind IN (${this.dialect.escape('a')}, 1)`);
  }

  /**
   * A `$i*` comparison and the pattern it binds, asserted together because they are one decision:
   * Postgres has a native `ILIKE` and SQLite's `LIKE` already ignores (ASCII) case, so both take the
   * pattern as written, while the MySQL family lowers the column and so must lower the pattern too.
   */
  protected ilikeSql(field: string, pattern: string, n = 1): { sql: string; value: string } {
    switch (this.dialect.dialectName) {
      case 'postgres':
      case 'cockroachdb':
        return { sql: `${field} ${this.likeSql(n, 'ILIKE')}`, value: pattern };
      case 'sqlite':
        return { sql: `${field} ${this.likeSql(n)}`, value: pattern };
      default:
        return { sql: `LOWER(${field}) ${this.likeSql(n)}`, value: pattern.toLowerCase() };
    }
  }

  /** `op` and its placeholder, naming `\` as the escape. */
  protected likeSql(n = 1, op = 'LIKE'): string {
    return `${op} ${this.ph(n)} ESCAPE ${this.dialect.escape('\\')}`;
  }

  /** What ends an insert that reads its generated id back from the statement; nothing where the driver reports it. */
  protected returningClause<E>(entity: AbstractType<E>): string {
    const { insertIdSource, returningPosition } = this.dialect;
    return insertIdSource === 'returning' && returningPosition === 'suffix'
      ? ` ${this.dialect.returningId(getMeta(entity))}`
      : '';
  }

  requirements(): SpecRequirements<this> {
    const { rowLocks } = this.dialect.features;
    const locks = !!rowLocks;
    return {
      shouldFindWithLock: locks,
      shouldFindWithLockSkipLocked: locks,
      shouldFindWithLockNoWait: locks,
      shouldPlaceLockAfterLimitAndOffset: locks,
      shouldRefuseALockTheEngineLacks: !locks,
      shouldNarrowLockToRootTableWhenPopulating: locks && rowLocks.of,
      shouldRefuseToNarrowALockItCannot: locks && !rowLocks.of,
    };
  }

  /** The lock this dialect writes, `target` being the ` OF <table>` a joined read narrows it with. */
  protected lockClause(wait: QueryLockWait = 'block', target = ''): string {
    return ` FOR UPDATE${target}${LOCK_WAITS[wait]}`;
  }

  private lockedSql(q: Query<User>): string {
    return this.exec((ctx) => this.dialect.find(ctx, User, q)).sql;
  }

  shouldFindWithLock() {
    expect(this.lockedSql({ $select: { id: true }, $lock: true })).toContain(this.lockClause());
  }

  shouldFindWithLockSkipLocked() {
    expect(this.lockedSql({ $select: { id: true }, $lock: { $wait: 'skip' } })).toContain(this.lockClause('skip'));
  }

  shouldFindWithLockNoWait() {
    expect(this.lockedSql({ $select: { id: true }, $lock: { $wait: 'nowait' } })).toContain(this.lockClause('nowait'));
  }

  shouldRefuseALockTheEngineLacks() {
    expect(() => this.lockedSql({ $select: { id: true }, $lock: true })).toThrow(
      `${this.dialect.engineName} does not support row-level locking`,
    );
  }

  /** `false` is for queries built conditionally: it must emit nothing at all. */
  shouldEmitNoLockWhenFalse() {
    expect(this.lockedSql({ $select: { id: true }, $lock: false })).not.toContain('FOR UPDATE');
  }

  /** Every engine wants the lock after `LIMIT`/`OFFSET`, which `pager` emits. */
  shouldPlaceLockAfterLimitAndOffset() {
    const statement = this.lockedSql({ $select: { id: true }, $limit: 10, $skip: 5, $lock: true });
    expect(statement.endsWith(this.lockClause())).toBe(true);
    expect(statement.indexOf('LIMIT')).toBeLessThan(statement.indexOf('FOR UPDATE'));
  }

  /** A lock belongs to a SELECT: `search` is shared, so these must stay clean. */
  shouldNotEmitLockOnCount() {
    const q = { $where: { id: 1 }, $lock: true };
    // @ts-expect-error: a count takes no lock
    expect(this.exec((ctx) => this.dialect.count(ctx, User, q)).sql).not.toContain('FOR UPDATE');
  }

  /**
   * The statistic each engine keeps, or the refusal where it keeps none. Overridden by every family
   * that has one; the default asserts the throw, which is what SQLite inherits - and what it must
   * do, since falling back to `COUNT(*)` would run the scan `estimatedCount` exists to avoid.
   */
  shouldEstimatedCount() {
    expect(() => this.exec((ctx) => this.dialect.estimatedCount(ctx, User))).toThrow(
      `${this.dialect.engineName} does not support estimatedCount`,
    );
  }
  shouldNotEmitLockOnUpdate() {
    const q = { $where: { id: 1 }, $lock: true };
    // @ts-expect-error: an update takes no lock
    expect(this.exec((ctx) => this.dialect.update(ctx, User, q, { name: 'x' })).sql).not.toContain('FOR UPDATE');
  }

  shouldNotEmitLockOnDelete() {
    const q = { $where: { id: 1 }, $lock: true };
    // @ts-expect-error: a delete takes no lock
    expect(this.exec((ctx) => this.dialect.delete(ctx, User, q)).sql).not.toContain('FOR UPDATE');
  }

  shouldRejectUnknownLockWait() {
    expect(() =>
      // @ts-expect-error: no such wait
      this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $lock: { $wait: 'soon' } })),
    ).toThrow('unknown $lock wait policy: soon');
  }

  /**
   * A bare lock over a join is an error on Postgres and over-locks elsewhere, so a joined read narrows
   * it to its own table.
   */
  shouldNarrowLockToRootTableWhenPopulating() {
    const e = this.dialect.escapeIdChar;
    const statement = this.lockedSql({ $select: { id: true }, $populate: { company: true }, $lock: true });
    expect(statement).toContain(this.lockClause('block', ` OF ${e}User${e}`));
  }

  /** MariaDB has no `OF`, so it refuses a lock over a join rather than lock the joined rows too. */
  shouldRefuseToNarrowALockItCannot() {
    expect(() => this.lockedSql({ $select: { id: true }, $populate: { company: true }, $lock: true })).toThrow(
      'cannot narrow a row lock to one table',
    );
  }

  /** A chain past 16 operands splits in halves, so its depth grows with the log of its length. */
  shouldNestALongOrInHalves() {
    const $or = Array.from({ length: 20 }, (_, at) => ({ name: `n${at}` }));
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $or } }),
    );
    const name = this.dialect.escapeId('name');
    const half = (from: number) =>
      Array.from({ length: 10 }, (_, at) => `${name} = ${this.ph(from + at)}`).join(' OR ');
    expect(statement).toBe(
      `SELECT ${this.dialect.escapeId('id')} FROM ${this.dialect.escapeId('User')} WHERE (${half(1)}) OR (${half(11)})`,
    );
  }

  shouldBeValidEscapeCharacter() {
    expect(this.dialect.escapeIdChar).toBe('`');
  }

  shouldBeginTransaction() {
    expect(this.dialect.beginTransactionCommand).toBe('START TRANSACTION');
  }

  shouldGetBeginTransactionStatementsWithoutIsolationLevel() {
    expect(this.dialect.getBeginTransactionStatements()).toEqual([this.dialect.beginTransactionCommand]);
  }

  shouldInsertMany() {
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
      'INSERT INTO `User` (`name`, `email`, `createdAt`, `id`) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)' +
        this.returningClause(User),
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
  shouldInsertManyWithHeterogeneousColumns() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, User, [
        { id: '5', name: 'Some name 1', createdAt: 123 },
        { name: 'Some name 2', email: 'someemail2@example.com', createdAt: 456 },
      ]),
    );
    expect(statement).toBe(
      'INSERT INTO `User` (`id`, `name`, `createdAt`, `email`) VALUES (?, ?, ?, DEFAULT), (?, ?, ?, ?)' +
        this.returningClause(User),
    );
    expect(values).toEqual(['5', 'Some name 1', 123, anyUuid, 'Some name 2', 456, 'someemail2@example.com']);
  }

  shouldInsertOne() {
    let res = this.exec((ctx) =>
      this.dialect.insert(ctx, User, {
        name: 'Some Name',
        email: 'someemail@example.com',
        createdAt: 123,
      }),
    );
    expect(res.sql).toBe(
      'INSERT INTO `User` (`name`, `email`, `createdAt`, `id`) VALUES (?, ?, ?, ?)' + this.returningClause(User),
    );
    expect(res.values).toEqual(['Some Name', 'someemail@example.com', 123, anyUuid]);

    res = this.exec((ctx) =>
      this.dialect.insert(ctx, InventoryAdjustment, {
        date: new Date(Date.UTC(2021, 11, 31, 23, 59, 59, 999)),
        createdAt: 123,
      }),
    );
    expect(res.sql).toBe(
      'INSERT INTO `InventoryAdjustment` (`date`, `createdAt`, `id`) VALUES (?, ?, ?)' +
        this.returningClause(InventoryAdjustment),
    );
    expect(res.values[0]).toBe('2021-12-31 23:59:59.999');
    expect(res.values[1]).toBe(123);
  }

  /** Every column the key or its default, so the statement names none. */
  shouldInsertARowWithNothingToWrite() {
    const { sql: statement, values } = this.exec((ctx) => this.dialect.insert(ctx, InvoiceLine, {}));
    expect(statement).toBe(this.emptyRowInsert());
    expect(values).toEqual([]);
  }

  /** `DEFAULT VALUES` writes one row, so two in one statement would silently write one. */
  shouldRefuseSeveralRowsWithNothingToWriteInOneStatement() {
    expect(() => this.exec((ctx) => this.dialect.insert(ctx, InvoiceLine, [{}, {}]))).toThrow(
      'a row with nothing to write is inserted in a statement of its own',
    );
  }

  /** How the dialect inserts {@link InvoiceLine} with nothing to write. */
  protected emptyRowInsert(): string {
    return 'INSERT INTO `InvoiceLine` DEFAULT VALUES' + this.returningClause(InvoiceLine);
  }

  shouldInsertWithOnInsertId() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, TaxCategory, {
        name: 'Some Name',
        createdAt: 123,
      }),
    );
    expect(statement).toBe(
      'INSERT INTO `TaxCategory` (`name`, `createdAt`, `pk`) VALUES (?, ?, ?)' + this.returningClause(TaxCategory),
    );
    expect(values[0]).toBe('Some Name');
    expect(values[1]).toBe(123);
    expect(values[2]).toMatch(/.+/);
  }

  shouldUpdateWithRawString() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          kind: sql`'value'`,
          updatedAt: 123,
        },
      ),
    );
    const e = this.dialect.escapeIdChar;
    expect(statement).toBe(
      `UPDATE ${e}Company${e} SET ${e}kind${e} = 'value', ${e}updatedAt${e} = ${this.ph(1)} WHERE ${e}id${e} = ${this.ph(2)}`,
    );
    expect(values).toEqual([123, '1']);
  }

  /** `$inc` adds in the statement, so no read races it, and a NULL counts as 0, as MongoDB's does. */
  shouldUpdateWithIncrement() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(ctx, Item, { $where: { id: '1' } }, { salePrice: { $inc: -2 }, updatedAt: 123 }),
    );
    expect(statement).toBe(
      `UPDATE ${e}Item${e} SET ${e}salePrice${e} = COALESCE(${e}salePrice${e}, 0) + ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}id${e} = ${this.ph(3)}`,
    );
    expect(values).toEqual([-2, 123, '1']);
  }

  /** A step in SQL is parenthesized, so the operator applies to the whole of it. */
  shouldUpdateWithARawIncrement() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.update(ctx, Item, { $where: { id: '1' } }, { salePrice: { $inc: sql`2 - 1` }, updatedAt: 123 }),
    );
    expect(statement).toBe(
      `UPDATE ${e}Item${e} SET ${e}salePrice${e} = COALESCE(${e}salePrice${e}, 0) + (2 - 1), ${e}updatedAt${e} = ${this.ph(1)} WHERE ${e}id${e} = ${this.ph(2)}`,
    );
  }

  /** Their order would change the result, so a field takes one; an untyped payload naming both is refused, not halved. */
  shouldRefuseTwoUpdateOperatorsOnOneField() {
    expect(() =>
      this.exec((ctx) =>
        // @ts-expect-error: a field takes one update operator
        this.dialect.update(ctx, Item, { $where: { id: '1' } }, { salePrice: { $inc: 1, $mul: 2 } }),
      ),
    ).toThrow("'salePrice' takes one of $inc and $mul");
  }

  shouldUpdateWithMultiply() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(ctx, Item, { $where: { id: '1' } }, { salePrice: { $mul: 1.5 }, updatedAt: 123 }),
    );
    expect(statement).toBe(
      `UPDATE ${e}Item${e} SET ${e}salePrice${e} = COALESCE(${e}salePrice${e}, 0) * ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}id${e} = ${this.ph(3)}`,
    );
    expect(values).toEqual([1.5, 123, '1']);
  }

  shouldUpdateWithJsonbField() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Company,
        { $where: { id: '1' } },
        {
          kind: { private: 1 },
          updatedAt: 123,
        },
      ),
    );
    expect(statement).toBe(
      `UPDATE ${e}Company${e} SET ${e}kind${e} = ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}id${e} = ${this.ph(3)}`,
    );
    expect(values).toEqual(['{"private":1}', 123, '1']);
  }

  /**
   * The four single-operator and combined `$set`/`$push`/`$pull`/`$unset` shapes every dialect must render, run through
   * one body per case below: only the expected `{ sql, values }` differs per dialect.
   */
  protected abstract readonly jsonUpdateCases: Record<JsonUpdateCaseName, { sql: string; values: unknown[] }>;

  private assertJsonUpdate(name: JsonUpdateCaseName): void {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(ctx, Company, { $where: { id: '1' } }, { kind: JSON_UPDATE_PAYLOADS[name], updatedAt: 123 }),
    );
    const expected = this.jsonUpdateCases[name];
    expect(statement).toBe(expected.sql);
    expect(values).toEqual(expected.values);
  }

  shouldUpdateWithJsonSet() {
    this.assertJsonUpdate('set');
  }

  shouldUpdateWithJsonUnsetOnly() {
    this.assertJsonUpdate('unsetOnly');
  }

  shouldUpdateWithJsonPush() {
    this.assertJsonUpdate('push');
  }

  /**
   * Elements are read back through each dialect's own per-element accessor, which preserves the
   * element's JSON type - a naive `value`/`v` column would flatten booleans to 0/1 and stringify
   * objects (see each dialect's `jsonKept`).
   */
  shouldUpdateWithJsonPull() {
    this.assertJsonUpdate('pull');
  }

  /** Each `$addToSet` append is guarded in line by its own containment test, so the statement stays linear. */
  shouldUpdateWithJsonAddToSet() {
    this.assertJsonUpdate('addToSet');
  }

  shouldInsertManyWithSpecifiedIdsAndOnInsertIdAsDefault() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.insert(ctx, TaxCategory, [
        {
          name: 'Some Name A',
        },
        {
          pk: '50',
          name: 'Some Name B',
        },
        {
          name: 'Some Name C',
        },
        {
          pk: '70',
          name: 'Some Name D',
        },
      ]),
    );
    expect(statement).toBe(
      'INSERT INTO `TaxCategory` (`name`, `createdAt`, `pk`) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)' +
        this.returningClause(TaxCategory),
    );
    expect(values[0]).toBe('Some Name A');
    expect(values[2]).toMatch(/.+/);
    expect(values[3]).toBe('Some Name B');
    expect(values[5]).toBe('50');
  }

  shouldUpsert() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(
        ctx,
        User,
        { $conflict: { email: true } },
        {
          name: 'Some Name',
          email: 'someemail@example.com',
          createdAt: 123,
        },
      ),
    );
    expect(statement).toMatch(
      /^INSERT INTO `User` \(.*`name`.*`email`.*`createdAt`.*`id`.*\) VALUES \(\?, \?, \?, \?\).+ON DUPLICATE KEY UPDATE .*`name` = VALUE\(`name`\).*`createdAt` = VALUE\(`createdAt`\).*`updatedAt` = \?.*$/,
    );
    expect(values).toEqual(['Some Name', 'someemail@example.com', 123, anyUuid, expect.any(Number)]);
  }

  shouldUpsertMany() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.upsert(ctx, User, { $conflict: { email: true } }, [
        {
          name: 'Name A',
          email: 'a@example.com',
          createdAt: 100,
        },
        {
          name: 'Name B',
          email: 'b@example.com',
          createdAt: 200,
        },
      ]),
    );
    expect(statement).toMatch(
      /^INSERT INTO `User` .*VALUES \(\?, \?, \?, \?\), \(\?, \?, \?, \?\).+ON DUPLICATE KEY UPDATE/,
    );
    expect(values).toHaveLength(9);
  }

  shouldUpdate() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        User,
        { $where: { name: 'some', creatorId: '123' } },
        {
          name: 'Some Text',
          email: 'this field should not be updated',
          updatedAt: 321,
        },
      ),
    );
    expect(statement).toBe(
      `UPDATE ${e}User${e} SET ${e}name${e} = ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}name${e} = ${this.ph(3)} AND ${e}creatorId${e} = ${this.ph(4)}`,
    );
    expect(values).toEqual(['Some Text', 321, 'some', '123']);
  }

  shouldUpdateWithAlias() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        Profile,
        { $where: { pk: '123' } },
        {
          picture: 'a base64 image',
          updatedAt: 321,
        },
      ),
    );
    expect(statement).toBe(
      `UPDATE ${e}user_profile${e} SET ${e}image${e} = ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}pk${e} = ${this.ph(3)}`,
    );
    expect(values).toEqual(['a base64 image', 321, '123']);
  }

  shouldSoftDelete() {
    // MeasureUnit stamps `() => Date.now()`; delete becomes an UPDATE that only touches live rows.
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.delete(ctx, MeasureUnit, { $where: { id: '1' } }),
    );
    const deletedAt = this.dialect.escapeId('deletedAt');
    expect(statement).toContain(`UPDATE ${this.dialect.escapeId('MeasureUnit')} SET ${deletedAt} = `);
    expect(statement).toContain(`${deletedAt} IS NULL`);
    expect(typeof values[0]).toBe('number');
    expect(values).toContain('1');
  }

  shouldSoftDeleteWithRawValue() {
    // A raw stamp is emitted inline, not bound as a parameter.
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.delete(ctx, SoftDeleteRaw, { $where: { id: 1 } }),
    );
    expect(statement).toContain(`SET ${this.dialect.escapeId('deletedAt')} = NOW()`);
    expect(values).toEqual([1]);
  }

  shouldReadWithDeleted() {
    const deletedAtIsNull = `${this.dialect.escapeId('deletedAt')} IS NULL`;
    // default read applies the soft-delete filter
    let res = this.exec((ctx) => this.dialect.find(ctx, MeasureUnit, { $select: { id: true } }));
    expect(res.sql).toContain(deletedAtIsNull);
    // bypass by name
    res = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnit, { $select: { id: true } }, { filters: { softDelete: false } }),
    );
    expect(res.sql).not.toContain(deletedAtIsNull);
    // bypass all filters
    res = this.exec((ctx) => this.dialect.find(ctx, MeasureUnit, { $select: { id: true } }, { filters: false }));
    expect(res.sql).not.toContain(deletedAtIsNull);
  }

  shouldGenerateRestoreUpdate() {
    // Restore = UPDATE set the soft-delete field to null, with the soft-delete read filter disabled.
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.update(
        ctx,
        MeasureUnit,
        { $where: { id: '1', deletedAt: { $ne: null } } },
        { deletedAt: null },
        {
          filters: { softDelete: false },
        },
      ),
    );
    const deletedAt = this.dialect.escapeId('deletedAt');
    expect(statement).toContain(`SET ${deletedAt} = ${this.ph(1)}`);
    expect(statement).not.toContain(`${deletedAt} IS NULL`); // soft-delete read filter disabled
    expect(values).toContain('1');
  }

  shouldFind() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { id: '123', name: { $ne: 'abc' } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} <> ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Profile, {
        $select: { pk: true, picture: true, companyId: true },
        $where: { pk: '123', picture: 'abc' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}pk${e}, ${e}image${e} ${e}picture${e}, ${e}companyId${e} FROM ${e}user_profile${e} WHERE ${e}pk${e} = ${this.ph(1)} AND ${e}image${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnit, {
        $select: { id: true },
        $where: { id: '123', name: 'abc' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}MeasureUnit${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} = ${this.ph(2)} AND ${e}deletedAt${e} IS NULL`,
    );
    expect(res.values).toEqual(['123', 'abc']);
  }

  shouldFindWithPopulateOnly() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $populate: {
          profile: {
            $select: { picture: true },
          },
        },
        $where: { id: '123' },
      }),
    );
    expect(res.sql).toContain(
      `LEFT JOIN ${e}user_profile${e} ${e}profile${e} ON ${e}profile${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e}`,
    );
    expect(res.sql).toContain(`${e}profile${e}.${e}image${e} ${e}profile.picture${e}`);
    expect(res.values).toEqual(['123']);
  }

  /** A key that is no field is refused wherever a query names it, a hidden column's own name included; a row's is dropped. */
  shouldBeSecure() {
    const e = this.dialect.escapeIdChar;
    const refused = "'User' has no field 'something'";
    const find = (query: object) => () => this.exec((ctx) => this.dialect.find(ctx, User, query));
    expect(find({ $select: { something: true } })).toThrow(refused);
    expect(find({ $select: { something: false } })).toThrow(refused);
    expect(find({ $select: { name: true, company: true } })).toThrow("'User' has no field 'company'");
    expect(find({ $where: { something: 1 } })).toThrow(refused);
    expect(find({ $where: { $or: [{ id: '1' }, { something: { $startsWith: 'a' } }] } })).toThrow(refused);
    expect(find({ $sort: { something: 1 } })).toThrow(refused);
    expect(find({ $where: { constructor: 1 } })).toThrow("'User' has no field 'constructor'");
    expect(find({ $populate: { company: true }, $sort: { 'company.name': 1 } })).toThrow(
      "'User' has no field 'company.name'",
    );

    const res = this.exec((ctx) =>
      // @ts-expect-error: not a field of `User`
      this.dialect.insert(ctx, User, { name: 'Some Name', something: 'anything', createdAt: 1 }),
    );
    expect(res.sql).toBe(
      `INSERT INTO ${e}User${e} (${e}name${e}, ${e}createdAt${e}, ${e}id${e}) VALUES (${this.ph(1)}, ${this.ph(2)}, ${this.ph(3)})` +
        this.returningClause(User),
    );
    expect(res.values).toEqual(['Some Name', 1, anyUuid]);

    const $where: object = { something: 'anything' };
    expect(() => this.exec((ctx) => this.dialect.update(ctx, User, { $where }, { name: 'Some Name' }))).toThrow(
      refused,
    );
    expect(() => this.exec((ctx) => this.dialect.delete(ctx, User, { $where }))).toThrow(refused);
  }

  /** A driver expands a bound object into SQL, or takes it for named parameters, so none is bound. */
  shouldRefuseToBindAnObject() {
    this.expectAnObjectBound();
  }

  /** What an engine makes of an object sent as a value: refused, but where its driver sends one as JSON. */
  protected expectAnObjectBound() {
    const title: object = { id: 1 };
    const refused = 'cannot bind an object as a value: got one with keys [id]';
    expect(() =>
      this.exec((ctx) => this.dialect.find(ctx, User, { $where: { name: { $ne: title as never } } })),
    ).toThrow(refused);
    expect(() => this.exec((ctx) => this.dialect.insert(ctx, User, { name: title as never }))).toThrow(refused);
  }

  /** A name the statement projects is ordered by as it is, being no column. */
  shouldSortByAProjectedAlias() {
    const e = this.dialect.escapeIdChar;
    const $sort: object = { hotness: -1 };
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: [sql`LOG10(3)`.as('hotness')], $sort }),
    );
    expect(statement).toMatch(new RegExp(`ORDER BY .*\\${e}hotness\\${e} DESC`));
  }

  /** An empty condition is none, negated or not. */
  shouldRenderNothingForAnEmptyNegation() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { id: { $not: {} } } }),
    );
    expect(statement).toBe(`SELECT ${e}id${e} FROM ${e}User${e}`);
  }

  /** Terms uql joins by `AND` go unbracketed beside others, but not under a negation, which would take the first alone. */
  shouldBracketOwnTermsUnderANegation() {
    const terms = new OperandSql(() => 'a = 1 AND b = 2');
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $not: [terms] } }),
    );
    expect(statement).toContain('NOT (a = 1 AND b = 2)');
  }

  /** SQL a caller wrote is bracketed beside other terms, so an `OR` in it cannot reach past them. */
  shouldBracketRawSqlBesideOtherTerms() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { id: '1', $and: [sql`a = 1 OR a = 2`] } }),
    );
    expect(statement).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND (a = 1 OR a = 2)`);
  }

  shouldFind$and() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $and: [{ id: '123', name: 'abc' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1 },
        $where: { $and: [{ id: '123' }], name: 'abc' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);
  }

  shouldFind$or() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $or: [{ id: '123' }, { name: 'abc' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} OR ${e}name${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $or: [{ id: '123' }] },
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['123']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1 },
        $where: { $or: [{ id: '123', name: 'abc' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $or: [{ id: '123' }], name: 'abc' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)} AND ${e}name${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['123', 'abc']);
  }

  shouldFind$not() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: 'Some' }] },
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT ${e}name${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['Some']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: { $not: '123' } },
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}Company${e} WHERE NOT (${e}id${e} = ${this.ph(1)})`);
    expect(res.values).toEqual(['123']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: { $not: ['123', '456'] } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Company${e} WHERE NOT (${e}id${e} IN (${this.ph(1)}, ${this.ph(2)}))`,
    );
    expect(res.values).toEqual(['123', '456']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { id: '123', name: { $not: { $startsWith: 'a' } } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Company${e} WHERE ${e}id${e} = ${this.ph(1)} AND NOT (${e}name${e} ${this.likeSql(2)})`,
    );
    expect(res.values).toEqual(['123', 'a%']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Company, {
        $select: { id: true },
        $where: { name: { $not: { $startsWith: 'a', $endsWith: 'z' } } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Company${e} WHERE NOT ((${e}name${e} ${this.likeSql(1)} AND ${e}name${e} ${this.likeSql(2)}))`,
    );
    expect(res.values).toEqual(['a%', '%z']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: { $like: 'Some', $ne: 'Something' } }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)})`,
    );
    expect(res.values).toEqual(['Some', 'Something']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $not: [{ name: 'abc' }, { creatorId: '1' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT (${e}name${e} = ${this.ph(1)} AND ${e}creatorId${e} = ${this.ph(2)})`,
    );
    expect(res.values).toEqual(['abc', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Tax, {
        $select: { id: true },
        $where: { companyId: '1', name: { $not: { $startsWith: 'a' } } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Tax${e} WHERE ${e}companyId${e} = ${this.ph(1)} AND NOT (${e}name${e} ${this.likeSql(2)})`,
    );
    expect(res.values).toEqual(['1', 'a%']);
  }

  shouldFind$nor() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $nor: [{ name: 'Some' }] },
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT ${e}name${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['Some']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $nor: [{ name: { $like: 'Some', $ne: 'Something' } }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)})`,
    );
    expect(res.values).toEqual(['Some', 'Something']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $nor: [{ name: 'abc' }, { creatorId: '1' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT (${e}name${e} = ${this.ph(1)} OR ${e}creatorId${e} = ${this.ph(2)})`,
    );
    expect(res.values).toEqual(['abc', '1']);
  }

  /**
   * A group with nothing to render contributes no term, so it must leave behind neither a `WHERE`
   * with no condition after it - which is a syntax error - nor a dangling separator beside the
   * conditions that did render.
   */
  shouldFindWithAnEmptyLogicalOperator() {
    const e = this.dialect.escapeIdChar;
    const select = `SELECT ${e}id${e} FROM ${e}User${e}`;
    const sqlOf = ($where: QueryWhere<User>) =>
      this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $where }));

    expect(sqlOf({ $and: [] })).toMatchObject({ sql: select, values: [] });
    expect(sqlOf({ $or: [] })).toMatchObject({ sql: select, values: [] });
    expect(sqlOf({ $nor: [] })).toMatchObject({ sql: select, values: [] });
    // A clause that renders nothing counts the same as no clause at all.
    expect(sqlOf({ $and: [{}] })).toMatchObject({ sql: select, values: [] });

    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { name: 'abc', $and: [] } }),
    );
    expect(res.sql).toBe(`${select} WHERE ${e}name${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['abc']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $or: [{ name: 'abc' }, {}] } }),
    );
    expect(res.sql).toBe(`${select} WHERE ${e}name${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['abc']);
  }

  shouldFind$orAnd$and() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { creatorId: '1', $or: [{ name: ['a', 'b', 'c'] }, { email: 'abc@example.com' }], id: '1' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}creatorId${e} = ${this.ph(1)} AND (${e}name${e} IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)}) OR ${e}email${e} = ${this.ph(5)}) AND ${e}id${e} = ${this.ph(6)}`,
    );
    expect(res.values).toEqual(['1', 'a', 'b', 'c', 'abc@example.com', '1']);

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
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}creatorId${e} = ${this.ph(1)}` +
        ` AND (${e}name${e} IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)}) OR ${e}email${e} = ${this.ph(5)}) AND ${e}id${e} = ${this.ph(6)} AND ${e}email${e} = ${this.ph(7)}`,
    );
    expect(res2.values).toEqual(['1', 'a', 'b', 'c', 'abc@example.com', '1', 'e']);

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
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}creatorId${e} = ${this.ph(1)}` +
        ` AND (${e}name${e} IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)}) OR ${e}email${e} = ${this.ph(5)})` +
        ` AND ${e}id${e} = ${this.ph(6)} AND ${e}email${e} = ${this.ph(7)}` +
        ` ORDER BY ${e}name${e}, ${e}createdAt${e} DESC${this.pgr(10, 50, true)}`,
    );
    expect(res3.values).toEqual(['1', 'a', 'b', 'c', 'abc@example.com', '1', 'e']);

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
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}creatorId${e} = ${this.ph(1)} AND ${e}id${e} = ${this.ph(2)} AND ${e}email${e} = ${this.ph(3)})` +
        ` OR (${e}name${e} IN (${this.ph(4)}, ${this.ph(5)}, ${this.ph(6)}) AND ${e}email${e} = ${this.ph(7)})` +
        ` ORDER BY ${e}name${e}, ${e}createdAt${e} DESC${this.pgr(10, 50, true)}`,
    );
    expect(res4.values).toEqual(['1', '1', 'e', 'a', 'b', 'c', 'abc@example.com']);
  }

  shouldFindSingle$where() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some' },
        $limit: 3,
      }),
    );
    expect(statement).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)}${this.pgr(3)}`);
    expect(values).toEqual(['some']);
  }

  /**
   * A bare `Date` is a value to compare against, not a map of operators to iterate. Reading its
   * (nonexistent) own keys as operators emitted `WHERE ` and dropped the condition entirely.
   */
  shouldFind$whereByBareDate() {
    const e = this.dialect.escapeIdChar;
    const date = new Date('2020-01-01T00:00:00.000Z');
    const byDate = this.exec((ctx) =>
      this.dialect.find(ctx, InventoryAdjustment, { $select: { id: true }, $where: { date } }),
    );
    expect(byDate.sql).toBe(`SELECT ${e}id${e} FROM ${e}InventoryAdjustment${e} WHERE ${e}date${e} = ${this.ph(1)}`);
    // The bound representation is the dialect's own (SQLite stores epoch millis); that it binds is the point.
    expect(byDate.values).toHaveLength(1);

    // and the same value under an explicit `$eq` renders identically
    const byEq = this.exec((ctx) =>
      this.dialect.find(ctx, InventoryAdjustment, { $select: { id: true }, $where: { date: { $eq: date } } }),
    );
    expect(byEq.sql).toBe(byDate.sql);
  }

  shouldFindMultipleComparisonOperators() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { $or: [{ name: { $eq: 'other', $ne: 'other unwanted' } }, { companyId: '1' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}name${e} = ${this.ph(1)} AND ${e}name${e} <> ${this.ph(2)}) OR ${e}companyId${e} = ${this.ph(3)}`,
    );
    expect(res.values).toEqual(['other', 'other unwanted', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { createdAt: { $gte: 123, $lte: 999 } },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}createdAt${e} >= ${this.ph(1)} AND ${e}createdAt${e} <= ${this.ph(2)})${this.pgr(10)}`,
    );
    expect(res.values).toEqual([123, 999]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { createdAt: { $gt: 123, $lt: 999 } },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}createdAt${e} > ${this.ph(1)} AND ${e}createdAt${e} < ${this.ph(2)})${this.pgr(10)}`,
    );
    expect(res.values).toEqual([123, 999]);
  }

  /**
   * A dotted key is only a JSON path when its root is a JSON column. Rooted anywhere else it is a
   * typo (or an injection attempt from dynamic query data) and must fail loudly instead of being
   * emitted as an identifier that silently matches nothing.
   */
  shouldRejectDottedPathOnNonJsonField() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, User, {
          $select: { id: true },
          // @ts-expect-error: `name` is no JSON field
          $where: { 'name.first': 'some' },
        }),
      ),
    ).toThrow("'User' has no field 'name.first'");
  }

  /** A relevance ranks the rows the search reads, which are the queried entity's, never a joined one's. */
  shouldRejectSortBy$textOnARelation() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, User, {
          $select: { id: true },
          $populate: { company: true },
          // @ts-expect-error: a relation sorts by its own fields, and `$text` is none
          $sort: { company: { $text: 'desc' } },
        }),
      ),
    ).toThrow("$sort by $text is only supported on the queried entity, not on relation 'company'");
  }

  /** A subquery reading the statement's own table takes an alias of its own, so the two stay apart. */
  shouldAliasARawSubqueryReadingItsStatementTable() {
    const q = (id: string) => this.dialect.escapeId(id);
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: {
          $exists: sql(({ ctx, dialect, escapedPrefix }) =>
            dialect.find(
              ctx,
              User,
              { $select: { id: true }, $where: { creatorId: sql((o) => o.ctx.append(`${escapedPrefix}${q('id')}`)) } },
              { autoPrefix: true },
            ),
          ),
        },
      }),
    );
    expect(statement).toBe(
      `SELECT ${q('id')} FROM ${q('User')} WHERE EXISTS (SELECT ${q('User_2')}.${q('id')} FROM ${q('User')} ${q('User_2')}` +
        ` WHERE ${q('User_2')}.${q('creatorId')} = ${q('User')}.${q('id')})`,
    );
  }

  shouldRejectDottedPathOnUnknownRoot() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, User, {
          $select: { id: true },
          // @ts-expect-error: no such field
          $where: { 'nope.first': 'some' },
        }),
      ),
    ).toThrow("'User' has no field 'nope.first'");
  }

  /**
   * `$elemMatch` matches either the elements themselves (operators) or their properties (field
   * names). One expression cannot be both shapes at once, so a mixed object is rejected rather
   * than having half of it silently dropped.
   */
  shouldRejectElemMatchMixingOperatorsAndFieldNames() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Company, {
          $select: { id: true },
          // @ts-expect-error: operators and field names mixed
          $where: { kind: { $elemMatch: { $eq: 5, name: 'some' } } },
        }),
      ),
    ).toThrow('$elemMatch cannot mix operators with field names: $eq, name');
  }

  shouldFind$ne() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: { $ne: '5' } },
        $limit: 20,
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)} AND ${e}companyId${e} <> ${this.ph(2)}${this.pgr(20)}`,
    );
    expect(values).toEqual(['some', '5']);
  }

  shouldFindIsNull() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { creatorId: '123', companyId: null },
        $limit: 5,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}creatorId${e} = ${this.ph(1)} AND ${e}companyId${e} IS NULL${this.pgr(5)}`,
    );
    expect(res.values).toEqual(['123']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { creatorId: '123', companyId: { $ne: null } },
        $limit: 5,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}creatorId${e} = ${this.ph(1)} AND ${e}companyId${e} IS NOT NULL${this.pgr(5)}`,
    );
    expect(res.values).toEqual(['123']);
  }

  shouldFind$in() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: ['1', '2', '3'] },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)} AND ${e}companyId${e} IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)})${this.pgr(10)}`,
    );
    expect(res.values).toEqual(['some', '1', '2', '3']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: { $in: ['1', '2', '3'] } },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)} AND ${e}companyId${e} IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)})${this.pgr(10)}`,
    );
    expect(res.values).toEqual(['some', '1', '2', '3']);
  }

  /**
   * A non-array `$in` throws rather than matching nothing, which would read as an empty result. The
   * types forbid it, but `/http` passes client JSON on as a `Query`.
   */
  shouldRejectNonArray$in() {
    for (const operand of [null, 'abc', 5, {}]) {
      expect(() =>
        this.exec((ctx) =>
          this.dialect.find(ctx, User, {
            $select: { id: true },
            // @ts-expect-error: `/http` passes client JSON on as it came
            $where: { companyId: { $in: operand } },
          }),
        ),
      ).toThrow(/\$in expects an array/);
    }

    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, User, {
          $select: { id: true },
          // @ts-expect-error: `$nin` takes a list
          $where: { companyId: { $nin: 'abc' } },
        }),
      ),
    ).toThrow(/\$nin expects an array/);
  }

  /** A `$between` is two bounds, or it binds `undefined` for the missing one. */
  shouldRejectAMalformed$between() {
    for (const operand of [null, 5, 'ab', {}, [1], [1, 2, 3]]) {
      expect(() =>
        this.exec((ctx) =>
          this.dialect.find(ctx, User, {
            $select: { id: true },
            // @ts-expect-error: `/http` passes client JSON on as it came
            $where: { createdAt: { $between: operand } },
          }),
        ),
      ).toThrow('$between expects [min, max]');
    }
  }

  shouldFind$nin() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'some', companyId: { $nin: ['1', '2', '3'] } },
        $limit: 10,
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)} AND ${e}companyId${e} NOT IN (${this.ph(2)}, ${this.ph(3)}, ${this.ph(4)})${this.pgr(10)}`,
    );
    expect(values).toEqual(['some', '1', '2', '3']);
  }

  shouldFind$selectFields() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $populate: { company: true } }),
    );
    expect(statement).toBe(
      `SELECT ${e}User${e}.${e}id${e}, ${e}company${e}.${e}id${e} ${e}company.id${e}, ${e}company${e}.${e}companyId${e} ${e}company.companyId${e}, ${e}company${e}.${e}creatorId${e} ${e}company.creatorId${e}, ${e}company${e}.${e}createdAt${e} ${e}company.createdAt${e}, ${e}company${e}.${e}updatedAt${e} ${e}company.updatedAt${e}, ${e}company${e}.${e}name${e} ${e}company.name${e}, ${e}company${e}.${e}description${e} ${e}company.description${e}, ${e}company${e}.${e}kind${e} ${e}company.kind${e} FROM ${e}User${e} LEFT JOIN ${e}Company${e} ${e}company${e} ON ${e}company${e}.${e}id${e} = ${e}User${e}.${e}companyId${e}`,
    );
  }

  shouldFind$selectOneToOne() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true, name: true },
        $populate: { profile: { $select: { pk: true, picture: true } } },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}User${e}.${e}id${e}, ${e}User${e}.${e}name${e}, ${e}profile${e}.${e}pk${e} ${e}profile.pk${e}, ${e}profile${e}.${e}image${e} ${e}profile.picture${e} FROM ${e}User${e} LEFT JOIN ${e}user_profile${e} ${e}profile${e} ON ${e}profile${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e}`,
    );

    res = this.exec((ctx) => this.dialect.find(ctx, User, { $populate: { profile: true } }));
    expect(res.sql).toBe(
      `SELECT ${e}User${e}.${e}id${e}, ${e}User${e}.${e}companyId${e}, ${e}User${e}.${e}creatorId${e}, ${e}User${e}.${e}createdAt${e}, ${e}User${e}.${e}updatedAt${e}, ${e}User${e}.${e}name${e}, ${e}User${e}.${e}email${e}, ${e}profile${e}.${e}companyId${e} ${e}profile.companyId${e}, ${e}profile${e}.${e}creatorId${e} ${e}profile.creatorId${e}, ${e}profile${e}.${e}createdAt${e} ${e}profile.createdAt${e}, ${e}profile${e}.${e}updatedAt${e} ${e}profile.updatedAt${e}, ${e}profile${e}.${e}pk${e} ${e}profile.pk${e}, ${e}profile${e}.${e}image${e} ${e}profile.picture${e} FROM ${e}User${e} LEFT JOIN ${e}user_profile${e} ${e}profile${e} ON ${e}profile${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e}`,
    );
  }

  /**
   * The children correlate on the parent's key without selecting it, so the parent keeps only what the
   * query asked for after a falsy `$select`, and the relation joins nothing.
   */
  shouldFindAFalsySelectBesideAToMany() {
    const e = this.dialect.escapeIdChar;
    const excluded = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: false }, $populate: { users: true } }),
    ).sql;

    expect(excluded).toContain(` ${e}User${e}.${e}companyId${e}, `);
    expect(excluded).not.toContain(`${e}User${e}.${e}id${e}, `);
    expect(excluded).not.toContain(' JOIN ');
  }

  /** A read left no field is refused, a relation's too: reading every one instead answers what the caller left out. */
  shouldRefuseASelectLeavingNoField() {
    const refused = "a read of 'Tag' is left no field: name one in $select";
    expect(() => this.exec((ctx) => this.dialect.find(ctx, Tag, { $select: EVERY_TAG_FIELD }))).toThrow(refused);
    expect(() => this.exec((ctx) => this.dialect.find(ctx, Tag, { $select: [] }))).toThrow(refused);
    expect(() =>
      this.exec((ctx) => this.dialect.find(ctx, Item, { $populate: { tags: { $select: EVERY_TAG_FIELD } } })),
    ).toThrow(refused);
  }

  /** A raw projection reaches a populated relation qualified by its alias, as it reaches a read of its own. */
  shouldPopulateARawSelect() {
    const e = this.dialect.escapeIdChar;
    const tax = { $select: [sql`UPPER(${refs(Tax).name})`.as('label')] };
    const tags = { $select: [sql`UPPER(${refs(Tag).name})`.as('label')] };
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: true }, $populate: { tax, tags } }),
    );

    expect(statement).toContain(`UPPER(${e}tax${e}.${e}name${e}) ${e}tax.label${e}`);
    expect(statement).toContain(`UPPER(${e}tags${e}.${e}name${e})`);
  }

  /** A relation's row answers under keys, so a raw projection inside one needs the alias it lands under. */
  shouldRefuseAnUnaliasedRawSelectInARelation() {
    const $select = [sql`1`];
    expect(() => this.exec((ctx) => this.dialect.find(ctx, Item, { $populate: { tax: { $select } } }))).toThrow(
      'a raw $select in a populated relation needs an alias',
    );
    expect(() => this.exec((ctx) => this.dialect.find(ctx, Item, { $populate: { tags: { $select } } }))).toThrow(
      'a raw $select in a populated relation needs an alias',
    );
  }

  /** A to-many under a to-one hangs off the joined row: correlated to its alias, keyed under its path. */
  shouldPopulateAToManyUnderAToOne() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, MeasureUnit, {
        $select: { name: true },
        $populate: { category: { $populate: { measureUnits: { $select: { name: true } } } } },
      }),
    );

    expect(statement).toContain(`${e}measureUnits${e}.${e}categoryId${e} = ${e}category${e}.${e}id${e}`);
    expect(statement).toContain(`${e}category.measureUnits${e}`);
  }

  shouldFindAFalsySelectOnAJoinedRelation() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $populate: { profile: { $select: { picture: false } } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}User${e}.${e}id${e}, ${e}profile${e}.${e}companyId${e} ${e}profile.companyId${e}, ${e}profile${e}.${e}creatorId${e} ${e}profile.creatorId${e}, ${e}profile${e}.${e}createdAt${e} ${e}profile.createdAt${e}, ${e}profile${e}.${e}updatedAt${e} ${e}profile.updatedAt${e}, ${e}profile${e}.${e}pk${e} ${e}profile.pk${e} FROM ${e}User${e} LEFT JOIN ${e}user_profile${e} ${e}profile${e} ON ${e}profile${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e}`,
    );
  }

  /** Same rule one level down: the joined row is keyed by `profile.pk`, so subtracting it is refused. */
  shouldFindAFalsySelectKeepsTheIdOfAJoinedRelation() {
    const e = this.dialect.escapeIdChar;
    const expected = `SELECT ${e}User${e}.${e}id${e}, ${e}profile${e}.${e}pk${e} ${e}profile.pk${e}, ${e}profile${e}.${e}companyId${e} ${e}profile.companyId${e}, ${e}profile${e}.${e}creatorId${e} ${e}profile.creatorId${e}, ${e}profile${e}.${e}createdAt${e} ${e}profile.createdAt${e}, ${e}profile${e}.${e}updatedAt${e} ${e}profile.updatedAt${e}, ${e}profile${e}.${e}image${e} ${e}profile.picture${e} FROM ${e}User${e} LEFT JOIN ${e}user_profile${e} ${e}profile${e} ON ${e}profile${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e}`;

    expect(
      this.exec((ctx) =>
        this.dialect.find(ctx, User, {
          $select: { id: true },
          $populate: { profile: { $select: { pk: false } } },
        }),
      ).sql,
    ).toBe(expected);
  }

  shouldFind$selectManyToOne() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: true,
          name: true,
          code: true,
        },
        $populate: {
          tax: { $select: { id: true, name: true }, $required: true },
          measureUnit: { $select: { id: true, name: true, categoryId: true } },
        },
        $limit: 100,
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}Item${e}.${e}name${e}, ${e}Item${e}.${e}code${e}, ${e}tax${e}.${e}id${e} ${e}tax.id${e}, ${e}tax${e}.${e}name${e} ${e}tax.name${e}, ${e}measureUnit${e}.${e}id${e} ${e}measureUnit.id${e}, ${e}measureUnit${e}.${e}name${e} ${e}measureUnit.name${e}, ${e}measureUnit${e}.${e}categoryId${e} ${e}measureUnit.categoryId${e} FROM ${e}Item${e} INNER JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e} LEFT JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL${this.pgr(100)}`,
    );
  }

  /** A policy on a joined to-one applies to a bare `$populate`, with no `$where` of its own. */
  shouldApplySecurityFilterToJoinedPopulateWithoutExplicitWhere() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = withContext({ secureTenantId: 5 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureParent, {
          $select: { id: true },
          $populate: { related: { $select: { id: true, name: true } } },
        }),
      ),
    );
    expect(statement).toBe(
      `SELECT ${e}SecureParent${e}.${e}id${e}, ${e}related${e}.${e}id${e} ${e}related.id${e}, ${e}related${e}.${e}name${e} ${e}related.name${e} FROM ${e}SecureParent${e} LEFT JOIN ${e}SecureRelated${e} ${e}related${e} ON ${e}related${e}.${e}id${e} = ${e}SecureParent${e}.${e}relatedId${e} AND ${e}related${e}.${e}tenantId${e} = ${this.ph(1)}`,
    );
  }

  /** A joined to-one whose policy reads a key the context lacks joins no row, as the database would. */
  shouldJoinNoRowForAPopulateWhoseContextIsMissing() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, SecureParent, {
        $select: { id: true },
        $populate: { related: { $select: { id: true, name: true } } },
      }),
    );
    expect(statement).toContain('1 = 0');
  }

  /** A `$size` count is a client-supplied threshold over rows it never sees: the target's filters must scope it. */
  shouldApplyTargetFiltersToOneToManySizeCount() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureCollection, {
          $select: { id: true },
          $where: { children: { $size: { $gte: 2 } } },
        }),
      ),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE (SELECT COUNT(*) FROM ${e}SecureChild${e} ${e}children${e} WHERE ${e}children${e}.${e}collectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}children${e}.${e}deletedAt${e} IS NULL AND ${e}children${e}.${e}tenantId${e} = ${this.ph(1)}) >= ${this.ph(2)}`,
    );
    expect(values).toEqual([7, 2]);
  }

  /** A single-valued relation counts on the parent's FK, not its PK - the join side the `EXISTS` form uses. */
  shouldJoinManyToOneSizeCountOnTheParentForeignKey() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureParent, { $select: { id: true }, $where: { related: { $size: 1 } } }),
      ),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureParent${e} WHERE (SELECT COUNT(*) FROM ${e}SecureRelated${e} ${e}related${e} WHERE ${e}related${e}.${e}id${e} = ${e}SecureParent${e}.${e}relatedId${e} AND ${e}related${e}.${e}tenantId${e} = ${this.ph(1)}) = ${this.ph(2)}`,
    );
    expect(values).toEqual([7, 1]);
  }

  /** The junction cannot be scoped by a target filter, so the counted rows narrow to the ids satisfying it. */
  shouldApplyTargetFiltersToManyToManySizeCount() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureCollection, {
          $select: { id: true },
          $where: { taggedChildren: { $size: { $gte: 2 } } },
        }),
      ),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE (SELECT COUNT(*) FROM ${e}SecureCollectionChild${e} WHERE ${e}SecureCollectionChild${e}.${e}secureCollectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}SecureCollectionChild${e}.${e}secureChildId${e} IN (SELECT ${e}taggedChildren${e}.${e}id${e} FROM ${e}SecureChild${e} ${e}taggedChildren${e} WHERE ${e}taggedChildren${e}.${e}deletedAt${e} IS NULL AND ${e}taggedChildren${e}.${e}tenantId${e} = ${this.ph(1)})) >= ${this.ph(2)}`,
    );
    expect(values).toEqual([7, 2]);
  }

  /** A renamed PK/FK correlates on the column, not the field key. One query pins both projections. */
  shouldCorrelateRelationSubqueryOnMappedColumnNames() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, RenamedParent, {
        $select: { id: true },
        $where: { children: { id: 3 }, $and: [{ children: { $size: 1 } }] },
      }),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}parent_pk${e} ${e}id${e} FROM ${e}RenamedParent${e} WHERE EXISTS (SELECT 1 FROM ${e}RenamedChild${e} ${e}children${e} WHERE ${e}children${e}.${e}parent_fk${e} = ${e}RenamedParent${e}.${e}parent_pk${e} AND ${e}children${e}.${e}id${e} = ${this.ph(1)}) AND (SELECT COUNT(*) FROM ${e}RenamedChild${e} ${e}children_2${e} WHERE ${e}children_2${e}.${e}parent_fk${e} = ${e}RenamedParent${e}.${e}parent_pk${e}) = ${this.ph(2)}`,
    );
    expect(values).toEqual([3, 1]);
  }

  /** The junction's own FK columns are resolved the same way. */
  shouldCorrelateManyToManySubqueryOnMappedJunctionColumnNames() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { renamedChildren: { id: 5 } } }),
      ),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE EXISTS (SELECT 1 FROM ${e}SecureCollectionRenamed${e} WHERE ${e}SecureCollectionRenamed${e}.${e}renamed_collection${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}SecureCollectionRenamed${e}.${e}renamed_child${e} IN (SELECT ${e}renamedChildren${e}.${e}id${e} FROM ${e}SecureChild${e} ${e}renamedChildren${e} WHERE ${e}renamedChildren${e}.${e}id${e} = ${this.ph(1)} AND ${e}renamedChildren${e}.${e}deletedAt${e} IS NULL AND ${e}renamedChildren${e}.${e}tenantId${e} = ${this.ph(2)}))`,
    );
    expect(values).toEqual([5, 7]);
  }

  /** The junction is a row being read too, so its own filters scope the count. */
  shouldApplyJunctionFiltersToManyToManySizeCount() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { linkedChildren: { $size: 2 } } }),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE (SELECT COUNT(*) FROM ${e}SecureCollectionLink${e} WHERE ${e}SecureCollectionLink${e}.${e}secureCollectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}SecureCollectionLink${e}.${e}deletedAt${e} IS NULL) = ${this.ph(1)}`,
    );
    expect(values).toEqual([2]);
  }

  /** Both levels scope the `EXISTS` form: the junction's own filters and the target's. */
  shouldApplyJunctionAndTargetFiltersToManyToManyRelationFilter() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { linkedChildren: { id: 5 } } }),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE EXISTS (SELECT 1 FROM ${e}SecureCollectionLink${e} WHERE ${e}SecureCollectionLink${e}.${e}secureCollectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}SecureCollectionLink${e}.${e}deletedAt${e} IS NULL AND ${e}SecureCollectionLink${e}.${e}plainChildId${e} IN (SELECT ${e}linkedChildren${e}.${e}id${e} FROM ${e}PlainChild${e} ${e}linkedChildren${e} WHERE ${e}linkedChildren${e}.${e}id${e} = ${this.ph(1)}))`,
    );
    expect(values).toEqual([5]);
  }

  /** An unfiltered target contributes nothing, so the mm count stays junction-only. */
  shouldKeepManyToManySizeCountJunctionOnlyForUnfilteredTarget() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { plainChildren: { $size: 3 } } }),
    );
    expect(statement).toBe(
      /*sql*/ `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE (SELECT COUNT(*) FROM ${e}SecureCollectionPlain${e} WHERE ${e}SecureCollectionPlain${e}.${e}secureCollectionId${e} = ${e}SecureCollection${e}.${e}id${e}) = ${this.ph(1)}`,
    );
    expect(values).toEqual([3]);
  }

  /** A `$size` count over children whose policy reads a key the context lacks counts none of them. */
  shouldCountNoRowForASizeWhoseContextIsMissing() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { children: { $size: 1 } } }),
    );
    expect(statement).toContain('1 = 0');
  }

  /**
   * The `EXISTS` counterpart: a relation filter must not match a parent through a trashed or
   * out-of-scope child, the same rows a joined `$populate` on that relation would see.
   */
  shouldApplyTargetFiltersToOneToManyRelationFilter() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { children: { id: 3 } } }),
      ),
    );
    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE EXISTS (SELECT 1 FROM ${e}SecureChild${e} ${e}children${e} WHERE ${e}children${e}.${e}collectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}children${e}.${e}id${e} = ${this.ph(1)} AND ${e}children${e}.${e}deletedAt${e} IS NULL AND ${e}children${e}.${e}tenantId${e} = ${this.ph(2)})`,
    );
    expect(values).toEqual([3, 7]);
  }

  /** Same for mm, where the target is reached through the junction's `IN` sub-select. */
  shouldApplyTargetFiltersToManyToManyRelationFilter() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = withContext({ secureTenantId: 7 }, () =>
      this.exec((ctx) =>
        this.dialect.find(ctx, SecureCollection, { $select: { id: true }, $where: { taggedChildren: { id: 3 } } }),
      ),
    );
    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}SecureCollection${e} WHERE EXISTS (SELECT 1 FROM ${e}SecureCollectionChild${e} WHERE ${e}SecureCollectionChild${e}.${e}secureCollectionId${e} = ${e}SecureCollection${e}.${e}id${e} AND ${e}SecureCollectionChild${e}.${e}secureChildId${e} IN (SELECT ${e}taggedChildren${e}.${e}id${e} FROM ${e}SecureChild${e} ${e}taggedChildren${e} WHERE ${e}taggedChildren${e}.${e}id${e} = ${this.ph(1)} AND ${e}taggedChildren${e}.${e}deletedAt${e} IS NULL AND ${e}taggedChildren${e}.${e}tenantId${e} = ${this.ph(2)}))`,
    );
    expect(values).toEqual([3, 7]);
  }

  shouldFind$selectWithAllFieldsAndSpecificFieldsAndWhere() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: true,
          name: true,
        },
        $populate: {
          measureUnit: { $select: { id: true, name: true }, $where: { name: { $ne: 'unidad' } }, $required: true },
          tax: { $select: { id: true, name: true } },
        },
        $where: { salePrice: { $gte: 1000 }, name: { $startsWith: 'A' } },
        $sort: { tax: { name: 1 }, measureUnit: { name: 1 }, createdAt: -1 },
        $limit: 100,
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}Item${e}.${e}name${e}` +
        `, ${e}measureUnit${e}.${e}id${e} ${e}measureUnit.id${e}, ${e}measureUnit${e}.${e}name${e} ${e}measureUnit.name${e}` +
        `, ${e}tax${e}.${e}id${e} ${e}tax.id${e}, ${e}tax${e}.${e}name${e} ${e}tax.name${e}` +
        ` FROM ${e}Item${e}` +
        ` INNER JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}name${e} <> ${this.ph(1)} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL` +
        ` LEFT JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e}` +
        ` WHERE ${e}Item${e}.${e}salePrice${e} >= ${this.ph(2)} AND ${e}Item${e}.${e}name${e} ${this.likeSql(3)}` +
        ` ORDER BY ${e}tax${e}.${e}name${e}, ${e}measureUnit${e}.${e}name${e}, ${e}Item${e}.${e}createdAt${e} DESC${this.pgr(100, undefined, true)}`,
    );
    expect(values).toEqual(['unidad', 1000, 'A%']);
  }

  /**
   * A renamed column answers under its key, like any other: only a joined row's carries its path. It
   * carried the table's name whenever a relation was joined, so `picture` came back under `user_profile`.
   */
  shouldAliasARenamedColumnByItsKeyBesideAJoin() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Profile, {
        $select: { picture: true },
        $populate: { creator: { $select: { name: true } } },
      }),
    );

    expect(statement).toContain(`${e}user_profile${e}.${e}image${e} ${e}picture${e}`);
  }

  /**
   * The related table reads through an alias of its own, so a relation of an entity to itself compares
   * the child against its parent. Unaliased, both sides named the inner table and every row matched.
   */
  shouldCorrelateASelfReferencingRelationAgainstItsParent() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { users: { name: 'x' } } }),
    );

    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE EXISTS (SELECT 1 FROM ${e}User${e} ${e}users${e}` +
        ` WHERE ${e}users${e}.${e}creatorId${e} = ${e}User${e}.${e}id${e} AND ${e}users${e}.${e}name${e} = ${this.ph(1)})`,
    );
    expect(values).toEqual(['x']);
  }

  /** A `$sort` reaching into a relation joins it, exactly as populating it would - filters included. */
  shouldSortByRelationWithoutPopulate() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: true }, $sort: { measureUnit: { name: 1 } } }),
    );
    expect(statement).toBe(
      `SELECT ${e}Item${e}.${e}id${e} FROM ${e}Item${e}` +
        ` LEFT JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL` +
        ` ORDER BY ${e}measureUnit${e}.${e}name${e}`,
    );
  }

  /**
   * The `ORDER BY` a null placement writes: the clause where the engine has one, a leading term where
   * it does not. Overridden by the families that emulate it.
   */
  protected expectedNullsOrdering(column: string): string {
    return `${column} DESC NULLS FIRST`;
  }

  /** Where nulls land is asked for, and reads the same on every engine. */
  shouldSortByNullPlacement() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: true }, $sort: { code: 'descNullsFirst' } }),
    );
    expect(statement).toBe(
      `SELECT ${e}id${e} FROM ${e}Item${e} ORDER BY ${this.expectedNullsOrdering(`${e}code${e}`)}`,
    );
  }

  /** A nested path is one alias (`"tax.category"`), and every level it crosses has to be joined. */
  shouldSortByNestedRelation() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: true }, $sort: { tax: { category: { name: -1 } } } }),
    );
    expect(statement).toBe(
      `SELECT ${e}Item${e}.${e}id${e} FROM ${e}Item${e}` +
        ` LEFT JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e}` +
        ` LEFT JOIN ${e}TaxCategory${e} ${e}tax.category${e} ON ${e}tax.category${e}.${e}pk${e} = ${e}tax${e}.${e}categoryId${e}` +
        ` ORDER BY ${e}tax.category${e}.${e}name${e} DESC`,
    );
  }

  /** A related column resolves through its own entity, so `@Field({ name })` is honoured. */
  shouldSortByRenamedRelationColumn() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $sort: { profile: { picture: 1 } } }),
    );
    expect(statement).toContain(` ORDER BY ${e}profile${e}.${e}image${e}`);
  }

  /** One join, whether `$populate` or `$sort` asked for it first - and it keeps its columns. */
  shouldReuseThePopulatedJoinWhenSorting() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $populate: { tax: { $select: { name: true }, $required: true } },
        $sort: { tax: { name: 1 } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}tax${e}.${e}id${e} ${e}tax.id${e}, ${e}tax${e}.${e}name${e} ${e}tax.name${e}` +
        ` FROM ${e}Item${e}` +
        ` INNER JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e}` +
        ` ORDER BY ${e}tax${e}.${e}name${e}`,
    );
  }

  /**
   * The keys only a to-many's own query can carry. They reach a real `find`, so this covers the
   * rejection surfacing through the query path rather than only from the parser.
   */
  shouldRejectPagingAJoinedRelation() {
    expect(() =>
      this.exec((ctx) =>
        // @ts-expect-error: a to-one takes no `$limit`
        this.dialect.find(ctx, Item, { $select: { id: true }, $populate: { tax: { $limit: 5 } } }),
      ),
    ).toThrow("'$limit' is not supported inside $populate of the to-one relation 'tax'");

    // Nested joins are read the same way, so the level it sits at makes no difference.
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, {
          $select: { id: true },
          // @ts-expect-error: a to-one takes no `$sort`
          $populate: { tax: { $populate: { category: { $sort: { name: 1 } } } } },
        }),
      ),
    ).toThrow("'$sort' is not supported inside $populate of the to-one relation 'category'");
  }

  /**
   * The keys a joined relation rejects order and page a to-many's own rows, so they stay valid there:
   * each parent's rows are paged by the engine's own pager, inside the parent's statement.
   */
  shouldPageAToManyRelation() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $populate: { tags: { $select: { name: true }, $sort: { name: 1 }, $limit: 5, $skip: 1 } },
      }),
    );

    expect(statement).toContain(this.pgr(5, 1, true));
    expect(statement).not.toContain(' JOIN ');
  }

  /** Every statement that cannot join says so, rather than emitting an alias nothing defines. */
  shouldRejectAnUnorderableRelationSort() {
    expect(() =>
      this.exec((ctx) =>
        // @ts-expect-error: a to-many sorts by `$count` alone
        this.dialect.find(ctx, Item, { $select: { id: true }, $sort: { tags: { name: 1 } } }),
      ),
    ).toThrow("cannot $sort by 'tags'");

    expect(() =>
      this.exec((ctx) => this.dialect.update(ctx, Item, { $sort: { tax: { name: 1 } } }, { name: 'x' })),
    ).toThrow("cannot $sort by relation 'tax': this statement joins no relations");

    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, { $select: { id: true }, $distinct: true, $sort: { tax: { name: 1 } } }),
      ),
    ).toThrow("cannot $sort by relation 'tax' with $distinct");

    expect(
      () =>
        this.exec((ctx) =>
          // @ts-expect-error: an aggregate sorts by its own columns
          this.dialect.aggregate(ctx, Item, { $group: { taxId: true }, $sort: { tax: { name: 1 } } }),
        ),
      // a relation is not a column the aggregate emits, so the general rule already covers it
    ).toThrow("cannot $sort by 'tax': it is neither a $group column nor a $select alias");
  }

  shouldComputedField() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: 1,
        },
        $where: {
          tagsCount: { $gte: 10 },
        },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Item${e} WHERE (SELECT COUNT(*) FROM ${e}ItemTag${e} WHERE ${e}ItemTag${e}.${e}itemId${e} = ${e}Item${e}.${e}id${e}) >= ${this.ph(1)}`,
    );
    expect(res.values).toEqual([10]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: 1,
          name: 1,
          code: 1,
          tagsCount: 1,
        },
        $populate: {
          measureUnit: {
            $select: { id: 1, name: 1, categoryId: 1 },
            $populate: { category: { $select: { name: 1 } } },
          },
        },
        $limit: 100,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}Item${e}.${e}name${e}, ${e}Item${e}.${e}code${e}, (SELECT COUNT(*) FROM ${e}ItemTag${e} WHERE ${e}ItemTag${e}.${e}itemId${e} = ${e}Item${e}.${e}id${e}) ${e}tagsCount${e}, ${e}measureUnit${e}.${e}id${e} ${e}measureUnit.id${e}, ${e}measureUnit${e}.${e}name${e} ${e}measureUnit.name${e}, ${e}measureUnit${e}.${e}categoryId${e} ${e}measureUnit.categoryId${e}, ${e}measureUnit.category${e}.${e}id${e} ${e}measureUnit.category.id${e}, ${e}measureUnit.category${e}.${e}name${e} ${e}measureUnit.category.name${e} FROM ${e}Item${e} LEFT JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL LEFT JOIN ${e}MeasureUnitCategory${e} ${e}measureUnit.category${e} ON ${e}measureUnit.category${e}.${e}id${e} = ${e}measureUnit${e}.${e}categoryId${e} AND ${e}measureUnit.category${e}.${e}deletedAt${e} IS NULL${this.pgr(100)}`,
    );
  }

  /** A relation's existence is a field: the `EXISTS` a relation filter reads, wherever the field is named. */
  shouldComputeARelationExistence() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: 1, tagged: 1 }, $sort: { tagged: -1 } }),
    );
    const selected = this.expectedPredicateValue(
      `EXISTS (SELECT 1 FROM ${e}ItemTag${e} WHERE ${e}ItemTag${e}.${e}itemId${e} = ${e}Item${e}.${e}id${e})`,
    );
    // The ordering's subquery claims an alias of its own, as a count's does.
    const ordered = this.expectedPredicateValue(
      `EXISTS (SELECT 1 FROM ${e}ItemTag${e} ${e}ItemTag_2${e} WHERE ${e}ItemTag_2${e}.${e}itemId${e} = ${e}Item${e}.${e}id${e})`,
    );
    expect(res.sql).toBe(`SELECT ${e}id${e}, ${selected} ${e}tagged${e} FROM ${e}Item${e} ORDER BY ${ordered} DESC`);
  }

  /** How a predicate reads as a value: itself, where the engine has a boolean type. */
  protected expectedPredicateValue(predicate: string): string {
    return predicate;
  }

  shouldFind$selectDeep() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: 1,
          name: 1,
          code: 1,
        },
        $populate: {
          measureUnit: {
            $select: { id: 1, name: 1, categoryId: 1 },
            $populate: { category: { $select: { name: 1 } } },
          },
        },
        $limit: 100,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}Item${e}.${e}name${e}, ${e}Item${e}.${e}code${e}, ${e}measureUnit${e}.${e}id${e} ${e}measureUnit.id${e}, ${e}measureUnit${e}.${e}name${e} ${e}measureUnit.name${e}, ${e}measureUnit${e}.${e}categoryId${e} ${e}measureUnit.categoryId${e}, ${e}measureUnit.category${e}.${e}id${e} ${e}measureUnit.category.id${e}, ${e}measureUnit.category${e}.${e}name${e} ${e}measureUnit.category.name${e} FROM ${e}Item${e} LEFT JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL LEFT JOIN ${e}MeasureUnitCategory${e} ${e}measureUnit.category${e} ON ${e}measureUnit.category${e}.${e}id${e} = ${e}measureUnit${e}.${e}categoryId${e} AND ${e}measureUnit.category${e}.${e}deletedAt${e} IS NULL${this.pgr(100)}`,
    );

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: {
          id: true,
          name: true,
          code: true,
        },
        $populate: {
          measureUnit: {
            $select: { id: true, name: true },
            $populate: { category: { $select: { id: true, name: true } } },
          },
        },
        $limit: 100,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}Item${e}.${e}id${e}, ${e}Item${e}.${e}name${e}, ${e}Item${e}.${e}code${e}, ${e}measureUnit${e}.${e}id${e} ${e}measureUnit.id${e}, ${e}measureUnit${e}.${e}name${e} ${e}measureUnit.name${e}, ${e}measureUnit.category${e}.${e}id${e} ${e}measureUnit.category.id${e}, ${e}measureUnit.category${e}.${e}name${e} ${e}measureUnit.category.name${e} FROM ${e}Item${e} LEFT JOIN ${e}MeasureUnit${e} ${e}measureUnit${e} ON ${e}measureUnit${e}.${e}id${e} = ${e}Item${e}.${e}measureUnitId${e} AND ${e}measureUnit${e}.${e}deletedAt${e} IS NULL LEFT JOIN ${e}MeasureUnitCategory${e} ${e}measureUnit.category${e} ON ${e}measureUnit.category${e}.${e}id${e} = ${e}measureUnit${e}.${e}categoryId${e} AND ${e}measureUnit.category${e}.${e}deletedAt${e} IS NULL${this.pgr(100)}`,
    );

    res = this.exec((ctx) =>
      this.dialect.find(ctx, ItemAdjustment, {
        $select: {
          id: true,
          buyPrice: true,
          number: true,
        },
        $populate: {
          item: {
            $select: {
              id: true,
              name: true,
            },
            $populate: {
              measureUnit: {
                $select: { id: true, name: true },
                $populate: { category: { $select: { id: true, name: true } } },
              },
            },
            $required: true,
          },
        },
        $limit: 100,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}ItemAdjustment${e}.${e}id${e}, ${e}ItemAdjustment${e}.${e}buyPrice${e}, ${e}ItemAdjustment${e}.${e}number${e}, ${e}item${e}.${e}id${e} ${e}item.id${e}, ${e}item${e}.${e}name${e} ${e}item.name${e}, ${e}item.measureUnit${e}.${e}id${e} ${e}item.measureUnit.id${e}, ${e}item.measureUnit${e}.${e}name${e} ${e}item.measureUnit.name${e}, ${e}item.measureUnit.category${e}.${e}id${e} ${e}item.measureUnit.category.id${e}, ${e}item.measureUnit.category${e}.${e}name${e} ${e}item.measureUnit.category.name${e} FROM ${e}ItemAdjustment${e} INNER JOIN ${e}Item${e} ${e}item${e} ON ${e}item${e}.${e}id${e} = ${e}ItemAdjustment${e}.${e}itemId${e} LEFT JOIN ${e}MeasureUnit${e} ${e}item.measureUnit${e} ON ${e}item.measureUnit${e}.${e}id${e} = ${e}item${e}.${e}measureUnitId${e} AND ${e}item.measureUnit${e}.${e}deletedAt${e} IS NULL LEFT JOIN ${e}MeasureUnitCategory${e} ${e}item.measureUnit.category${e} ON ${e}item.measureUnit.category${e}.${e}id${e} = ${e}item.measureUnit${e}.${e}categoryId${e} AND ${e}item.measureUnit.category${e}.${e}deletedAt${e} IS NULL${this.pgr(100)}`,
    );
  }

  shouldFind$limit() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { id: '9' },
        $limit: 1,
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)}${this.pgr(1)}`);
    expect(res.values).toEqual(['9']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1, name: 1, creatorId: 1 },
        $where: { id: '9' },
        $limit: 1,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e}, ${e}name${e}, ${e}creatorId${e} FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)}${this.pgr(1)}`,
    );
    expect(res.values).toEqual(['9']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: 'something', creatorId: '123' },
        $limit: 1,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)} AND ${e}creatorId${e} = ${this.ph(2)}${this.pgr(1)}`,
    );
    expect(res.values).toEqual(['something', '123']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true, name: true, creatorId: true },
        $limit: 25,
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e}, ${e}name${e}, ${e}creatorId${e} FROM ${e}User${e}${this.pgr(25)}`);
  }

  /** Zero rows is a page like any other; read as "unset" it returned the whole table instead. */
  shouldFind$limitZero() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $limit: 0 }));
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e}${this.pgr(0)}`);
  }

  /** A page arrives from arithmetic and from REST query strings, so it is checked before it is emitted. */
  shouldRejectAnUnusablePage() {
    for (const $limit of [-1, 1.5, Number.NaN]) {
      expect(() => this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $limit }))).toThrow(
        `$limit must be a non-negative integer, got ${$limit}`,
      );
    }
    expect(() => this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $skip: -2 }))).toThrow(
      '$skip must be a non-negative integer, got -2',
    );
  }

  /** The clause a bare `$skip` produces, minus the leading space its call site already writes. */
  protected expected$skipClause(): string {
    return this.pgr(undefined, 30).trimStart();
  }

  shouldFind$skip() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1, name: 1, creatorId: 1 },
        $skip: 30,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e}, ${e}name${e}, ${e}creatorId${e} FROM ${e}User${e} ${this.expected$skipClause()}`,
    );
  }

  /** A list is the raw form, which JSON cannot carry: a name in one arrives from an untyped client. */
  shouldRefuseAFieldNameInA$selectList() {
    const query = parseWireQuery<User>({ $select: ['password'] });
    expect(() => this.exec((ctx) => this.dialect.find(ctx, User, query))).toThrow(
      'a $select list takes sql() expressions only, not a string: name fields in its map form, { field: true }',
    );
  }

  shouldFind$select() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) => this.dialect.find(ctx, User, { $select: { password: false } }));
    expect(res.sql).toBe(
      `SELECT ${e}id${e}, ${e}companyId${e}, ${e}creatorId${e}, ${e}createdAt${e}, ${e}updatedAt${e}, ${e}name${e}, ${e}email${e} FROM ${e}User${e}`,
    );

    res = this.exec((ctx) => this.dialect.find(ctx, User, { $select: { name: 0, password: 0 } }));
    expect(res.sql).toBe(
      `SELECT ${e}id${e}, ${e}companyId${e}, ${e}creatorId${e}, ${e}createdAt${e}, ${e}updatedAt${e}, ${e}email${e} FROM ${e}User${e}`,
    );

    res = this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: 1, name: 1, password: 0 } }));
    expect(res.sql).toBe(`SELECT ${e}id${e}, ${e}name${e} FROM ${e}User${e}`);

    res = this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: 1, name: 0, password: 0 } }));
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e}`);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: [sql`*`, sql`LOG10(numberOfVotes + 1) * 287014.5873982681 + createdAt`.as('hotness')],
        $where: { name: 'something' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT *, LOG10(numberOfVotes + 1) * 287014.5873982681 + createdAt ${e}hotness${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)}`,
    );
    expect(res.values).toEqual(['something']);
  }

  /** `/http` casts client JSON straight to `Query`, so a logical operator can arrive shape. */
  shouldRejectANonArrayLogicalOperator() {
    for (const [where, got] of [
      [{ $and: 'foo' }, 'string'],
      [{ $or: { name: 'a' } }, 'object'],
      [{ $not: null }, 'null'],
    ] as const) {
      expect(() =>
        // @ts-expect-error: `/http` passes client JSON on as it came
        this.exec((ctx) => this.dialect.find(ctx, User, { $select: { id: true }, $where: where })),
      ).toThrow(`expects an array, got ${got}`);
    }
  }

  /**
   * A group nested in another is parenthesized, so no clause depends on the engine's precedence and
   * the two spellings of one query - explicit `$and`, or several keys of one object - agree.
   */
  shouldGroupNestedLogicalOperators() {
    const e = this.dialect.escapeIdChar;
    const or = [{ name: 'a' }, { name: 'b' }];
    const expected =
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}companyId${e} = ${this.ph(1)}` +
      ` AND (${e}name${e} = ${this.ph(2)} OR ${e}name${e} = ${this.ph(3)})`;

    const explicit = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $and: [{ companyId: '1' }, { $or: or }] } }),
    );
    const implicit = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { companyId: '1', $or: or } }),
    );
    expect(explicit.sql).toBe(expected);
    expect(implicit.sql).toBe(expected);
    expect(explicit.values).toEqual(['1', 'a', 'b']);

    // A negation applies to the whole group, not just to its first term.
    const negated = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $not: [{ $or: or }] } }),
    );
    expect(negated.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE NOT (${e}name${e} = ${this.ph(1)} OR ${e}name${e} = ${this.ph(2)})`,
    );

    // An entry that renders nothing leaves no dangling operator behind.
    const empty = this.exec((ctx) =>
      this.dialect.find(ctx, User, { $select: { id: true }, $where: { $and: [{}, { name: 'a' }] } }),
    );
    expect(empty.sql).toBe(`SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)}`);
  }

  shouldDelete() {
    const e = this.dialect.escapeIdChar;
    // Entity without a soft-delete field: always a plain DELETE.
    let res = this.exec((ctx) => this.dialect.delete(ctx, User, { $where: { id: '123' } }));
    expect(res.sql).toBe(`DELETE FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['123']);

    // `hardDelete` on a non-soft-deletable entity is still a plain DELETE (e.g. a cascade onto one).
    res = this.exec((ctx) => this.dialect.delete(ctx, User, { $where: { id: '123' } }, { hardDelete: true }));
    expect(res.sql).toBe(`DELETE FROM ${e}User${e} WHERE ${e}id${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['123']);

    // Soft-deletable entity: UPDATE stamping only live rows.
    res = this.exec((ctx) => this.dialect.delete(ctx, MeasureUnit, { $where: { id: '123' } }));
    expect(res.sql).toBe(
      `UPDATE ${e}MeasureUnit${e} SET ${e}deletedAt${e} = ${this.ph(1)} WHERE ${e}id${e} = ${this.ph(2)} AND ${e}deletedAt${e} IS NULL`,
    );
    expect(res.values).toEqual([expect.any(Number), '123']);

    // `hardDelete` removes the row regardless of soft-delete state (no `IS NULL` filter).
    res = this.exec((ctx) => this.dialect.delete(ctx, MeasureUnit, { $where: { id: '123' } }, { hardDelete: true }));
    expect(res.sql).toBe(`DELETE FROM ${e}MeasureUnit${e} WHERE ${e}id${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['123']);
  }

  shouldFind$selectRaw() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: [sql(() => 'createdAt').as('hotness')],
        $where: { name: 'something' },
      }),
    );
    expect(res.sql).toBe(`SELECT createdAt ${e}hotness${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)}`);
    expect(res.values).toEqual(['something']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: [sql`*`, sql`LOG10(numberOfVotes + 1) * 287014.5873982681 + createdAt`.as('hotness')],
        $where: { name: 'something' },
      }),
    );
    expect(res.sql).toBe(
      `SELECT *, LOG10(numberOfVotes + 1) * 287014.5873982681 + createdAt ${e}hotness${e} FROM ${e}User${e} WHERE ${e}name${e} = ${this.ph(1)}`,
    );
    expect(res.values).toEqual(['something']);
  }

  /** Every operator a value goes to takes SQL in its place, a ref to another column of the row most often. */
  /** A ref of another entity has no table in scope to read: refused, as MongoDB refuses it, never read off this one's. */
  shouldRefuseARefOfAnotherEntity() {
    expect(() =>
      this.exec((ctx) => this.dialect.find(ctx, Item, { $select: { id: true }, $where: { name: refs(Tax).name } })),
    ).toThrow("a ref of 'Tax' cannot render against 'Item'");
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, { $select: { id: true }, $where: { tax: { name: refs(Item).name } } }),
      ),
    ).toThrow("a ref of 'Item' cannot render against 'Tax'");
  }

  shouldCompareAFieldWithAnotherColumn() {
    const e = this.dialect.escapeIdChar;
    const item = refs(Item);
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: {
          salePrice: { $gt: item.createdAt, $lte: sql`${item.createdAt} * 2` },
          updatedAt: { $between: [0, item.createdAt], $ne: item.createdAt },
          createdAt: { $in: [1, item.updatedAt] },
        },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Item${e} WHERE (${e}salePrice${e} > ${e}createdAt${e} AND ${e}salePrice${e} <= ${e}createdAt${e} * 2)` +
        ` AND (${e}updatedAt${e} BETWEEN ${this.ph(1)} AND ${e}createdAt${e} AND ${e}updatedAt${e} <> ${e}createdAt${e})` +
        ` AND ${e}createdAt${e} IN (${this.ph(2)}, ${e}updatedAt${e})`,
    );
    expect(res.values).toEqual([0, 1]);
  }

  /** A ref compared with names its column the way the field beside it is named, in a joined read and a relation's subquery. */
  shouldQualifyAColumnComparedWithLikeTheFieldItQualifies() {
    const e = this.dialect.escapeIdChar;
    const tax = refs(Tax);
    const { sql: joined } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $populate: { tax: { $select: { id: true }, $required: true, $where: { percentage: { $gt: tax.createdAt } } } },
      }),
    );
    expect(joined).toContain(`${e}tax${e}.${e}percentage${e} > ${e}tax${e}.${e}createdAt${e}`);

    const { sql: related } = this.exec((ctx) =>
      this.dialect.find(ctx, Item, { $select: { id: true }, $where: { tax: { percentage: { $gt: tax.createdAt } } } }),
    );
    expect(related).toMatch(new RegExp(`(\\S+)\\.${e}percentage${e} > \\1\\.${e}createdAt${e}`));
  }

  /** A column as a JSON path's text is compared with it: as it is, where the engine converts it. */
  protected textRef(column: string): string {
    return column;
  }

  /** A JSON path compared with a column reads the path the way it reads it compared with a value of the column's type. */
  shouldReadAJsonPathByTheTypeOfTheColumnItIsComparedWith() {
    const e = this.dialect.escapeIdChar;
    const row = refs(Reading);
    /** The path read and what it is compared with, either side of the last ` = `. */
    const sides = (where: QueryWhere<Reading>) => {
      const ctx = this.dialect.createContext();
      this.dialect.where(ctx, Reading, where);
      const at = ctx.sql.lastIndexOf(' = ');
      return [ctx.sql.slice(0, at), ctx.sql.slice(at + 3)];
    };
    const [score] = sides({ 'doc.score': { $eq: 1 } });
    const [name] = sides({ 'doc.name': { $eq: 'x' } });
    const [open] = sides({ 'doc.open': { $eq: true } });

    expect(sides({ 'doc.score': { $eq: row.low } })).toEqual([score, `${e}low${e}`]);
    expect(sides({ 'doc.name': { $eq: row.name } })).toEqual([name, this.textRef(`${e}name${e}`)]);
    expect(sides({ 'doc.open': { $eq: row.open } })).toEqual([
      open,
      expect.stringMatching(new RegExp(`^CASE ${e}open${e} WHEN .+ THEN .+ WHEN .+ THEN .+ END$`)),
    ]);
  }

  shouldFind$whereRaw() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { creatorId: true },
        $where: { $and: [{ companyId: '1' }, sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}creatorId${e} FROM ${e}Item${e} WHERE ${e}companyId${e} = ${this.ph(1)} AND (SUM(salePrice) > 500)`,
    );
    expect(res.values).toEqual(['1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $or: [{ companyId: '1' }, { id: '5' }, sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Item${e} WHERE ${e}companyId${e} = ${this.ph(1)} OR ${e}id${e} = ${this.ph(2)} OR (SUM(salePrice) > 500)`,
    );
    expect(res.values).toEqual(['1', '5']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $or: [sql`SUM(salePrice) > 500`, { id: '1' }, { companyId: '1' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}Item${e} WHERE (SUM(salePrice) > 500) OR ${e}id${e} = ${this.ph(1)} OR ${e}companyId${e} = ${this.ph(2)}`,
    );
    expect(res.values).toEqual(['1', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $and: [sql`SUM(salePrice) > 500`] },
      }),
    );
    expect(res.sql).toBe(`SELECT ${e}id${e} FROM ${e}Item${e} WHERE SUM(salePrice) > 500`);
  }

  shouldFind$inUnder$or() {
    const e = this.dialect.escapeIdChar;
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { creatorId: true },
        $where: { $or: [{ id: { $in: ['1', '2'] } }, { code: 'abc' }] },
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}creatorId${e} FROM ${e}Item${e} WHERE ${e}id${e} IN (${this.ph(1)}, ${this.ph(2)}) OR ${e}code${e} = ${this.ph(3)}`,
    );
    expect(res.values).toEqual(['1', '2', 'abc']);
  }

  shouldFind$startsWith() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $startsWith: 'Some' } },
        $sort: { name: 'asc', createdAt: 'desc' },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} ${this.likeSql(1)} ORDER BY ${e}name${e}, ${e}createdAt${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['Some%']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $startsWith: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['Some%', 'Something']);
  }

  shouldFind$istartsWith() {
    const e = this.dialect.escapeIdChar;
    const one = this.ilikeSql(`${e}name${e}`, 'Some%');
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $istartsWith: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${one.sql} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $istartsWith: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${one.sql} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value, 'Something']);
  }

  shouldFind$endsWith() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $endsWith: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} ${this.likeSql(1)} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['%Some']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $endsWith: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['%Some', 'Something']);
  }

  shouldFind$iendsWith() {
    const e = this.dialect.escapeIdChar;
    const one = this.ilikeSql(`${e}name${e}`, '%Some');
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $iendsWith: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${one.sql} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $iendsWith: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${one.sql} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value, 'Something']);
  }

  shouldFind$includes() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $includes: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} ${this.likeSql(1)} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['%Some%']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $includes: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['%Some%', 'Something']);
  }

  shouldFind$iincludes() {
    const e = this.dialect.escapeIdChar;
    const one = this.ilikeSql(`${e}name${e}`, '%Some%');
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $iincludes: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${one.sql} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $iincludes: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${one.sql} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value, 'Something']);
  }

  shouldFind$like() {
    const e = this.dialect.escapeIdChar;
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $like: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${e}name${e} ${this.likeSql(1)} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['Some']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $like: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${e}name${e} ${this.likeSql(1)} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual(['Some', 'Something']);
  }

  shouldFind$ilike() {
    const e = this.dialect.escapeIdChar;
    const one = this.ilikeSql(`${e}name${e}`, 'Some');
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $ilike: 'Some' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE ${one.sql} ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value]);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1 },
        $where: { name: { $ilike: 'Some', $ne: 'Something' } },
        $sort: { name: 1, id: -1 },
        $skip: 0,
        $limit: 50,
      }),
    );
    expect(res.sql).toBe(
      `SELECT ${e}id${e} FROM ${e}User${e} WHERE (${one.sql} AND ${e}name${e} <> ${this.ph(2)}) ORDER BY ${e}name${e}, ${e}id${e} DESC${this.pgr(50, 0, true)}`,
    );
    expect(res.values).toEqual([one.value, 'Something']);
  }

  shouldFind$regex() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: true },
        $where: { name: { $regex: '^some' } },
      }),
    );
    expect(res.sql).toBe('SELECT `id` FROM `User` WHERE `name` REGEXP ?');
    expect(res.values).toEqual(['^some']);
  }

  shouldFind$text() {
    let res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true, description: true }, $value: 'some text' }, companyId: '1' },
        $limit: 30,
      }),
    );
    expect(res.sql).toBe(
      `SELECT \`id\` FROM \`Item\` WHERE MATCH(\`name\`, \`description\`) AGAINST(?) AND \`companyId\` = ?${this.pgr(30)}`,
    );
    expect(res.values).toEqual(['some text', '1']);

    res = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { id: 1 },
        $where: {
          $text: { $fields: { name: true }, $value: 'something' },
          name: { $ne: 'other unwanted' },
          companyId: '1',
        },
        $limit: 10,
      }),
    );
    expect(res.sql).toBe(
      `SELECT \`id\` FROM \`User\` WHERE MATCH(\`name\`) AGAINST(?) AND \`name\` <> ? AND \`companyId\` = ?${this.pgr(10)}`,
    );
    expect(res.values).toEqual(['something', 'other unwanted', '1']);
  }

  /** `$sort: { $text }` orders by each row's relevance to the root `$where` search, most relevant first. */
  shouldSortBy$textRelevance() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
        $sort: { $text: 'desc', name: 'asc' },
      }),
    );
    expect(res.sql).toBe(
      'SELECT `id` FROM `Item` WHERE MATCH(`name`) AGAINST(?) ORDER BY MATCH(`name`) AGAINST(?) DESC, `name`',
    );
    expect(res.values).toEqual(['lamp', 'lamp']);
  }

  /** The relevance answered under the name `$project` gives it, and ordered by that name, as a vector distance is. */
  shouldProject$textRelevance() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
        $sort: { $text: { $project: 'score' } },
      }),
    );
    expect(res).toEqual(this.projectedTextRelevance());
  }

  /** What {@link shouldProject$textRelevance} renders on this engine. */
  protected projectedTextRelevance(): { sql: string; values: unknown[] } {
    return {
      sql: 'SELECT `id`, MATCH(`name`) AGAINST(?) `score` FROM `Item` WHERE MATCH(`name`) AGAINST(?) ORDER BY `score` DESC',
      values: ['lamp', 'lamp'],
    };
  }

  /** Under a join, a searched column is qualified as any other is: `Tax` has a `name` of its own. */
  shouldQualify$textColumnsUnderAJoin() {
    const res = this.exec((ctx) =>
      this.dialect.find(ctx, Item, {
        $select: { id: true },
        $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
        $populate: { tax: { $select: { name: true } } },
        $sort: { $text: 'desc' },
      }),
    );
    expect(res.sql).toBe(this.qualifiedTextSearchSql());
  }

  /** What {@link shouldQualify$textColumnsUnderAJoin} renders on this engine. */
  protected qualifiedTextSearchSql(): string {
    return 'SELECT `Item`.`id`, `tax`.`id` `tax.id`, `tax`.`name` `tax.name` FROM `Item` LEFT JOIN `Tax` `tax` ON `tax`.`id` = `Item`.`taxId` WHERE MATCH(`Item`.`name`) AGAINST(?) ORDER BY MATCH(`Item`.`name`) AGAINST(?) DESC';
  }

  /** A projected name is a new column, so one the entity has would come back twice under it. */
  shouldRefuseToProject$textRelevanceOverAField() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, {
          $where: { $text: { $fields: { name: true }, $value: 'lamp' } },
          $sort: { $text: { $project: 'name' } },
        }),
      ),
    ).toThrow("$project 'name' collides with a field of 'Item'");
  }

  /** Only a search at the root of `$where` is one the rows can be ranked by: a nested or negated one is not. */
  shouldRefuseToSortBy$textWithoutARootSearch() {
    const search = { $fields: { name: true }, $value: 'lamp' } as const;
    const message = '$sort by $text ranks by the $text at the root of $where, which this query has none of';
    expect(() => this.exec((ctx) => this.dialect.find(ctx, Item, { $sort: { $text: 'desc' } }))).toThrow(message);
    expect(() =>
      this.exec((ctx) =>
        this.dialect.find(ctx, Item, { $where: { $or: [{ $text: search }, { code: 'x' }] }, $sort: { $text: 'desc' } }),
      ),
    ).toThrow(message);
  }

  shouldUpdateWithJsonNull() {
    const e = this.dialect.escapeIdChar;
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
    expect(statement).toBe(
      `UPDATE ${e}Company${e} SET ${e}kind${e} = ${this.ph(1)}, ${e}updatedAt${e} = ${this.ph(2)} WHERE ${e}id${e} = ${this.ph(3)}`,
    );
    expect(values).toEqual([null, 123, '1']);
  }

  shouldHandleRawFalsyValues() {
    const ctx = this.dialect.createContext();

    expect(this.dialect.selectTerms(ctx, User, [sql(() => 0).as('zero')])).toEqual([{ sql: '0', key: 'zero' }]);
    expect(this.dialect.selectTerms(ctx, User, [sql(() => '').as('empty')])).toEqual([{ sql: '', key: 'empty' }]);
  }

  shouldHandleEmptyAppend() {
    const ctx = this.dialect.createContext();
    ctx.append('SELECT ').append('').append('*');
    expect(ctx.sql).toBe('SELECT *');
  }

  /**
   * A context that inlines writes each value as the literal its engine reads and binds nothing, which
   * is what DDL needs: a `CREATE` statement has no placeholder to bind into.
   */
  shouldWriteEachValueAsALiteralInAnInlineContext() {
    const e = this.dialect.escapeIdChar;
    const { quoted, truth } = this.inlineLiterals();
    const ctx = this.dialect.createContext({ inlineValues: true });
    this.dialect.where(ctx, InlineRow, { name: "it's", active: true, rank: { $gte: 1 }, id: [2, 3] });
    expect(ctx.sql).toBe(
      ` WHERE ${e}name${e} = ${quoted} AND ${e}active${e} = ${truth} AND ${e}rank${e} >= 1 AND ${e}id${e} IN (2, 3)`,
    );
    expect(ctx.values).toEqual([]);
  }

  /** Every binding site routes through `addValue`, so across the operator families nothing binds inline. */
  shouldBindNothingInAnInlineContext() {
    const ctx = this.dialect.createContext({ inlineValues: true });
    this.dialect.where(ctx, Company, {
      name: { $nin: ['a'], $startsWith: 'b', $ne: 'c', $between: ['d', 'm'] },
      description: { $lt: 'z' },
      'kind.tags': { $all: ['f'] },
      'kind.items': { $elemMatch: { name: 'g', count: { $gt: 4 } } },
    });
    expect(ctx.values).toEqual([]);
  }

  // Aggregate tests - shared across all SQL dialects
  shouldAggregateGroupByWithCount() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
      }),
    );
    expect(statement).toBe(`SELECT ${e}name${e}, COUNT(*) ${e}count${e} FROM ${e}User${e} GROUP BY ${e}name${e}`);
    expect(values).toEqual([]);
  }

  /** A group key reaches a to-one relation's field through an `INNER JOIN`, and every column is qualified once one joins. */
  shouldAggregateGroupedByARelationsField() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, Item, {
        $where: { code: 'a' },
        $group: { taxName: { tax: { name: true } } },
        $select: { total: { $sum: { salePrice: true } } },
        $sort: { total: -1 },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}tax${e}.${e}name${e} ${e}taxName${e}, SUM(${e}Item${e}.${e}salePrice${e}) ${e}total${e} FROM ${e}Item${e} INNER JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e} WHERE ${e}Item${e}.${e}code${e} = ${this.ph(1)} GROUP BY ${e}tax${e}.${e}name${e} ORDER BY SUM(${e}Item${e}.${e}salePrice${e}) DESC`,
    );
    expect(values).toEqual(['a']);
  }

  /**
   * A filter on the relation the group key already joins reads that join, rather than the relation's table
   * a second time in an `EXISTS`: the join keeps a row whose one related row matches, which is what it asks.
   */
  shouldFilterAGroupedRelationThroughItsJoin() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, Item, {
        $where: { code: 'a', tax: { name: 'vat' } },
        $group: { taxName: { tax: { name: true } } },
        $select: { total: { $sum: { salePrice: true } } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}tax${e}.${e}name${e} ${e}taxName${e}, SUM(${e}Item${e}.${e}salePrice${e}) ${e}total${e} FROM ${e}Item${e} INNER JOIN ${e}Tax${e} ${e}tax${e} ON ${e}tax${e}.${e}id${e} = ${e}Item${e}.${e}taxId${e} AND ${e}tax${e}.${e}name${e} = ${this.ph(1)} WHERE ${e}Item${e}.${e}code${e} = ${this.ph(2)} GROUP BY ${e}tax${e}.${e}name${e}`,
    );
    expect(values).toEqual(['vat', 'a']);
  }

  /** A negated one stays a `NOT EXISTS`, which the join cannot say. */
  shouldKeepANegatedGroupedRelationFilterAsASubquery() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, Item, {
        $where: { $not: [{ tax: { name: 'vat' } }] },
        $group: { taxName: { tax: { name: true } } },
        $select: { total: { $sum: { salePrice: true } } },
      }),
    );
    expect(statement).toContain('NOT EXISTS');
  }

  /**
   * An aggregate's own `$where` is a `CASE WHEN` read from a derived table, where `HAVING` names it by
   * alias: repeating the expression would repeat its bound values.
   */
  shouldAggregateOnlyTheRowsItsOwnWherePasses() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, Item, {
        $group: { code: true },
        $select: {
          sold: { $sum: { salePrice: true }, $where: { name: 'a' } },
          n: { $count: '*' },
          named: { $count: '*', $where: { name: { $isNotNull: true } } },
        },
        $having: { sold: { $gt: 5 } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}code${e}, SUM(${e}sold${e}) ${e}sold${e}, COUNT(*) ${e}n${e}, COUNT(${e}named${e}) ${e}named${e} FROM (SELECT ${e}code${e}, CASE WHEN ${e}name${e} = ${this.ph(1)} THEN ${e}salePrice${e} END ${e}sold${e}, CASE WHEN ${e}name${e} IS NOT NULL THEN 1 END ${e}named${e} FROM ${e}Item${e}) ${e}_uql_rows${e} GROUP BY ${e}code${e} HAVING SUM(${e}sold${e}) > ${this.ph(2)}`,
    );
    expect(values).toEqual(['a', 5]);
  }

  /**
   * An aggregate's own `$where` reads a relation as the `EXISTS` it is everywhere else, in the rows it
   * aggregates: never inside the aggregate, which SQL Server refuses (Msg 130).
   */
  shouldFilterAnAggregateByARelationInTheRowsItReads() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, MeasureUnitCategory, {
        $select: { kg: { $count: '*', $where: { measureUnits: { name: 'kg' } } } },
      }),
    );
    expect(statement).toBe(
      `SELECT COUNT(${e}kg${e}) ${e}kg${e} FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM ${e}MeasureUnit${e} ${e}measureUnits${e} WHERE ${e}measureUnits${e}.${e}categoryId${e} = ${e}MeasureUnitCategory${e}.${e}id${e} AND ${e}measureUnits${e}.${e}name${e} = ${this.ph(1)} AND ${e}measureUnits${e}.${e}deletedAt${e} IS NULL) THEN 1 END ${e}kg${e} FROM ${e}MeasureUnitCategory${e} WHERE ${e}deletedAt${e} IS NULL) ${e}_uql_rows${e}`,
    );
    expect(values).toEqual(['kg']);
  }

  /** A joined row's relation aggregate is a subquery, so the rows computing it are read first, the join inside. */
  shouldAggregateGroupedByAJoinedRowsRelationAggregate() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, MeasureUnit, {
        $group: { units: { category: { unitCount: true } } },
        $select: { n: { $count: '*' } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}units${e}, COUNT(*) ${e}n${e} FROM (SELECT (SELECT COUNT(*) FROM ${e}MeasureUnit${e} ${e}measureUnits${e} WHERE ${e}measureUnits${e}.${e}categoryId${e} = ${e}category${e}.${e}id${e} AND ${e}measureUnits${e}.${e}deletedAt${e} IS NULL) ${e}units${e} FROM ${e}MeasureUnit${e} INNER JOIN ${e}MeasureUnitCategory${e} ${e}category${e} ON ${e}category${e}.${e}id${e} = ${e}MeasureUnit${e}.${e}categoryId${e} AND ${e}category${e}.${e}deletedAt${e} IS NULL WHERE ${e}MeasureUnit${e}.${e}deletedAt${e} IS NULL) ${e}_uql_rows${e} GROUP BY ${e}units${e}`,
    );
  }

  /** A to-many multiplies the rows it joins, and every total with them, so it is refused by name. */
  shouldRefuseToGroupByAToManysField() {
    expect(() =>
      this.exec((ctx) =>
        // @ts-expect-error a to-many multiplies the rows it joins
        this.dialect.aggregate(ctx, Item, { $group: { tagName: { tags: { name: true } } } }),
      ),
    ).toThrow("cannot $group by 'tags.name': only a to-one relation's field groups");
  }

  /**
   * A `$having` value that is not an operator map is a value to compare against. Iterating its own
   * keys as operators emitted a dangling `HAVING ` for a `Date` (it has none) and threw on an
   * array's indices.
   */
  shouldAggregate$havingByBareValue() {
    const e = this.dialect.escapeIdChar;
    const byDate = this.exec((ctx) =>
      this.dialect.aggregate(ctx, InventoryAdjustment, {
        $select: { oldest: { $min: { date: true } } },
        $having: { oldest: new Date('2020-01-01T00:00:00.000Z') },
      }),
    );
    expect(byDate.sql).toBe(
      `SELECT MIN(${e}date${e}) ${e}oldest${e} FROM ${e}InventoryAdjustment${e} HAVING MIN(${e}date${e}) = ${this.ph(1)}`,
    );
    expect(byDate.values).toHaveLength(1);

    // an array is the implicit `$in` it is everywhere else, not a map keyed by its indices. How the
    // membership renders is the dialect's own (`IN (?, ?)` against `= ANY($1)`), so only the
    // comparison it hangs off is asserted here.
    const byList = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, { $select: { n: { $count: '*' } }, $having: { n: [1, 2] } }),
    );
    expect(byList.sql).toContain('HAVING COUNT(*) ');
  }

  /** A raw `$having` operand is SQL rendered in place: bound, the driver received the object itself. */
  shouldAggregate$havingByARawOperand() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: sql`1 + 1` },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}name${e}, COUNT(*) ${e}count${e} FROM ${e}User${e} GROUP BY ${e}name${e} HAVING COUNT(*) = 1 + 1`,
    );
    expect(values).toEqual([]);
  }

  /**
   * An aggregate emits its `$group` columns and its `$select` aliases, and `$having`/`$sort` may name
   * those and nothing else. Falling back to the bare key emitted `HAVING "status" = ?` with no
   * GROUP BY, and an ORDER BY over a column the statement never produced.
   */
  shouldRejectAggregateClausesNamingAColumnItDoesNotEmit() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.aggregate(ctx, User, { $select: { total: { $count: '*' } }, $having: { name: 'x' } }),
      ),
    ).toThrow("cannot $having by 'name': it is neither a $group column nor a $select alias");

    expect(() =>
      this.exec((ctx) =>
        this.dialect.aggregate(ctx, User, {
          $group: { name: true },
          $select: { total: { $count: '*' } },
          $sort: { createdAt: -1 },
        }),
      ),
    ).toThrow("cannot $sort by 'createdAt': it is neither a $group column nor a $select alias");

    // a grouped column and an alias are both legal in either clause
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { total: { $count: '*' } },
        $having: { total: { $gt: 1 } },
        $sort: { name: 1, total: -1 },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) >');
    expect(statement).toContain('ORDER BY');
  }

  shouldAggregateCountDistinct() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { emails: { $countDistinct: { email: true } } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}name${e}, COUNT(DISTINCT ${e}email${e}) ${e}emails${e} FROM ${e}User${e} GROUP BY ${e}name${e}`,
    );
    expect(values).toEqual([]);
  }

  shouldAggregateCountField() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { emails: { $count: { email: true } } },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}name${e}, COUNT(${e}email${e}) ${e}emails${e} FROM ${e}User${e} GROUP BY ${e}name${e}`,
    );
    expect(values).toEqual([]);
  }

  shouldAggregateGroupByWithMultipleFunctions() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: {
          count: { $count: '*' },
          avgCreated: { $avg: { createdAt: true } },
          maxCreated: { $max: { createdAt: true } },
          minCreated: { $min: { createdAt: true } },
        },
      }),
    );
    expect(statement).toBe(
      `SELECT ${e}name${e}, COUNT(*) ${e}count${e}, AVG(${e}createdAt${e}) ${e}avgCreated${e}, MAX(${e}createdAt${e}) ${e}maxCreated${e}, MIN(${e}createdAt${e}) ${e}minCreated${e} FROM ${e}User${e} GROUP BY ${e}name${e}`,
    );
    expect(values).toEqual([]);
  }

  shouldAggregateWithHaving() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $gt: 5 } },
      }),
    );
    expect(statement).toContain(`GROUP BY ${e}name${e} HAVING COUNT(*) > `);
    expect(values).toEqual([5]);
  }

  shouldAggregateWithHavingMultipleConditions() {
    const { values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' }, total: { $sum: { createdAt: true } } },
        $having: {
          count: { $gte: 2 },
          total: { $lt: 1000 },
        },
      }),
    );
    expect(values).toEqual([2, 1000]);
  }

  shouldAggregateWithWhereAndSort() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $where: { name: { $ne: null } },
        $sort: { count: -1 },
        $limit: 10,
      }),
    );
    expect(statement).toContain(`${e}name${e} IS NOT NULL`);
    expect(statement).toContain(`ORDER BY COUNT(*) DESC${this.pgr(10, undefined, true)}`);
    expect(values).toEqual([]);
  }

  shouldAggregateTotalWithoutGroupBy() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $select: {
          total: { $count: '*' },
          maxCreated: { $max: { createdAt: true } },
        },
      }),
    );
    expect(statement).toBe(
      `SELECT COUNT(*) ${e}total${e}, MAX(${e}createdAt${e}) ${e}maxCreated${e} FROM ${e}User${e}`,
    );
    expect(values).toEqual([]);
  }

  shouldAggregateWithHavingBetween() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $between: [2, 10] } },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) BETWEEN ');
    expect(values).toEqual([2, 10]);
  }

  shouldAggregateWithHavingExactValue() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: 5 },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) = ');
    expect(values).toEqual([5]);
  }

  /** `$having` takes every operator its type offers, a text one on a `$min`/`$max` included. */
  shouldAggregateWithHavingTextOperator() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { companyId: true },
        $select: { biggest: { $max: { name: true } } },
        $having: { biggest: { $startsWith: 'A' } },
      }),
    );
    expect(statement).toContain('HAVING MAX(');
    expect(statement).toContain('LIKE ');
    expect(values).toEqual(['A%']);
  }

  /** And it compares against null the way every other operand does, rather than emitting `= NULL`. */
  shouldAggregateWithHavingNullComparison() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { companyId: true },
        $select: { biggest: { $max: { name: true } } },
        $having: { biggest: { $eq: null } },
      }),
    );
    expect(statement).toContain('IS NULL');
    expect(values).toEqual([]);
  }

  shouldAggregateSortByAliasInsteadOfField() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' }, total: { $sum: { createdAt: true } } },
        $sort: { count: -1, name: 1 },
      }),
    );
    // `count` should resolve to the aggregate expression COUNT(*), not a column name
    expect(statement).toContain('ORDER BY COUNT(*) DESC');
    expect(statement).toContain('GROUP BY');
  }

  // $distinct tests - shared across all SQL dialects
  shouldFindDistinct() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { name: true },
        $distinct: true,
      }),
    );
    expect(statement).toBe(`SELECT DISTINCT ${e}name${e} FROM ${e}User${e}`);
    expect(values).toEqual([]);
  }

  shouldFindDistinctWithWhereAndSort() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.find(ctx, User, {
        $select: { name: true, email: true },
        $distinct: true,
        $where: { name: { $ne: null } },
        $sort: { name: 1 },
        $limit: 50,
      }),
    );
    expect(statement).toContain('SELECT DISTINCT');
    expect(statement).toContain('IS NOT NULL');
    expect(statement).toContain(`${this.pgr(50, undefined, true)}`.trimStart());
    expect(values).toEqual([]);
  }

  shouldAggregateWithHavingIn() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $in: [1, 5, 10] } },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) IN (');
    expect(values).toEqual([1, 5, 10]);
  }

  shouldAggregateWithHavingNin() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $nin: [0, 999] } },
      }),
    );
    expect(statement).toContain('HAVING COUNT(*) NOT IN (');
    expect(values).toEqual([0, 999]);
  }

  shouldAggregateWithHavingInEmpty() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $in: [] } },
      }),
    );
    expect(statement).toContain('HAVING 1 = 0');
  }

  shouldAggregateWithHavingIsNull() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { maxVal: { $max: { createdAt: true } } },
        $having: { maxVal: { $isNull: true } },
      }),
    );
    expect(statement).toContain('HAVING MAX(');
    expect(statement).toContain(' IS NULL');
    expect(values).toEqual([]);
  }

  shouldAggregateWithHavingIsNotNull() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { maxVal: { $max: { createdAt: true } } },
        $having: { maxVal: { $isNotNull: true } },
      }),
    );
    expect(statement).toContain('HAVING MAX(');
    expect(statement).toContain(' IS NOT NULL');
    expect(values).toEqual([]);
  }

  /** `$isNull: false` is the negation of `$isNull: true`, not a no-op. */
  shouldAggregateWithHavingIsNullFalse() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { maxVal: { $max: { createdAt: true } } },
        $having: { maxVal: { $isNull: false } },
      }),
    );
    expect(statement).toContain(' IS NOT NULL');
    expect(values).toEqual([]);
  }

  shouldAggregateWithHavingIsNotNullFalse() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { maxVal: { $max: { createdAt: true } } },
        $having: { maxVal: { $isNotNull: false } },
      }),
    );
    expect(statement).toContain(' IS NULL');
    expect(statement).not.toContain(' IS NOT NULL');
    expect(values).toEqual([]);
  }

  /** `$ne` in `HAVING` uses the same null-safe inequality the `WHERE` builder does. */
  shouldAggregateWithHavingNe() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $ne: 5 } },
      }),
    );
    expect(statement).toContain(`HAVING COUNT(*) <> ${this.ph(1)}`);
    expect(values).toEqual([5]);
  }

  /** Several operators on one alias AND together, each repeating the aggregate expression. */
  shouldAggregateWithHavingMultipleOperatorsOnSameAlias() {
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { count: { $gt: 2, $lte: 10 } },
      }),
    );
    expect(statement).toContain(`HAVING COUNT(*) > ${this.ph(1)} AND COUNT(*) <= ${this.ph(2)}`);
    expect(values).toEqual([2, 10]);
  }

  /** A `$having` alias that is not an aggregate falls back to the grouped column. */
  shouldAggregateWithHavingOnGroupedColumn() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $having: { name: 'maz' },
      }),
    );
    expect(statement).toContain(`HAVING ${e}name${e} = ${this.ph(1)}`);
    expect(values).toEqual(['maz']);
  }

  shouldRejectUnsupportedHavingOperator() {
    expect(() =>
      this.exec((ctx) =>
        this.dialect.aggregate(ctx, User, {
          $group: { name: true },
          $select: { count: { $count: '*' } },
          $having: { count: { $bogus: 5 } },
        }),
      ),
    ).toThrow('unsupported HAVING operator: $bogus');
  }

  shouldAggregateSortWithNumericNegativeOne() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $sort: { count: -1 },
      }),
    );
    expect(statement).toContain('ORDER BY COUNT(*) DESC');
  }

  shouldAggregateSortWithMixedDirections() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' }, total: { $sum: { createdAt: true } } },
        $sort: { count: 'desc', name: 'asc', total: 1 },
      }),
    );
    expect(statement).toContain('ORDER BY COUNT(*) DESC');
    expect(statement).toContain('SUM(');
    expect(statement).not.toContain(
      'SUM(' + this.dialect.escapeIdChar + 'createdAt' + this.dialect.escapeIdChar + ') DESC',
    );
  }

  shouldAggregateWithPagination() {
    const e = this.dialect.escapeIdChar;
    const { sql: statement, values } = this.exec((ctx) =>
      this.dialect.aggregate(ctx, User, {
        $group: { name: true },
        $select: { count: { $count: '*' } },
        $sort: { count: -1 },
        $skip: 20,
        $limit: 10,
      }),
    );
    expect(statement).toContain(`GROUP BY ${e}name${e}`);
    expect(statement).toContain('ORDER BY COUNT(*) DESC');
    expect(statement).toContain(`${this.pgr(10, 20, true)}`.trimStart());
    expect(statement).toContain('OFFSET 20');
    expect(values).toEqual([]);
  }

  shouldThrowOnEmptyAggregate() {
    expect(() => this.exec((ctx) => this.dialect.aggregate(ctx, User, {}))).toThrow(
      'aggregate requires at least one $group column or $select function',
    );
  }

  /**
   * An array of arrays explodes into a derived table per level, each claiming its own alias: a shared
   * one lets the inner level shadow the outer it correlates against, which matches no row.
   */
  shouldGenerateDistinctAliasesForNestedElemMatch() {
    const { sql: statement } = this.exec((ctx) =>
      this.dialect.find(ctx, JsonRecord, {
        $select: { id: true },
        $where: { entries: { $elemMatch: { $elemMatch: { $gt: 5 } } } },
      }),
    );
    const aliases = new Set(statement.match(/_uql_elem(?:_\d+)?/g));
    expect(aliases.size).toBe(2);
  }
}
