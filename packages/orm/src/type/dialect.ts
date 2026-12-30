import type { SelectTerm } from '../dialect/readSqlDialect.js';
import type { EntityMeta, EntityPredicate, EntityWrite, FieldKey, UpdatePayload } from './entity.js';
import type { EngineName } from './querier.js';
import type { Query, QueryPage, QueryRenderOptions, QuerySearch, QueryUpsert, RelationQuery } from './query.js';
import type { QueryAggregate, QueryAggregateOp } from './queryAggregate.js';
import type { QuerySqlRenderOptions } from './querySql.js';
import type { QueryWhere } from './queryWhere.js';
import type { AbstractType } from './utility.js';
import type { QueryVectorQuery } from './vector.js';

/** A write a statement of which can report the rows it wrote. */
export type ReportedWrite = 'insert' | 'update' | 'delete' | 'upsert';

/** The values the database computes that uql exports by name: `currentTimestamp`, `uuid`, ... */
export const SQL_VALUE_NAMES = ['currentTimestamp', 'currentDate', 'currentTime', 'uuid', 'uuidv7'] as const;

export type SqlValueName = (typeof SQL_VALUE_NAMES)[number];

/** An engine's SQL for each {@link SqlValueName}, `undefined` where it has none. */
export type SqlValues = Readonly<Record<SqlValueName, string | undefined>>;

/**
 * comparison options.
 */
export type QueryComparisonOptions = QueryRenderOptions & {
  /**
   * Whether this fragment is rendered as an operand of an enclosing `AND`/`OR`/`NOT`. An operand
   * parenthesizes itself when it emits more than one term, so no fragment ever depends on the
   * engine's operator precedence. Only the `WHERE` clause as a whole is not an operand.
   */
  operand?: boolean;
};

/**
 * query filter options.
 */
export type QueryWhereOptions = QueryComparisonOptions & {
  /**
   * clause to be used in the filter.
   */
  clause?: 'WHERE' | 'AND' | false;
};

/**
 * Emits a statement, or a fragment of one, into the context it is handed. What a caller passes when
 * it knows *what* to build but not *where*: the statement is assembled into whichever context the
 * receiver opens, so the two ends cannot disagree about which one it went into.
 */
export type QueryBuildFn = (ctx: QueryContext) => void;

export interface QueryContext {
  append(sql: string): this;
  addValue(value: unknown): this;
  pushValue(...values: unknown[]): this;
  /**
   * An alias for a table or row source the statement reads: `name`, or `name_2`, `name_3`... - the
   * first no other took, so a nested one never shadows what it correlates against, and never `parent`,
   * the one a correlated subquery compares against. Compared without case, as MySQL does on macOS.
   */
  claimAlias(name: string, parent?: string): string;
  /**
   * A context for a fragment of this same statement: it renders its own SQL in isolation while
   * sharing the bound values and the generated aliases, so both stay unique and correctly numbered
   * across the statement. See {@link AbstractSqlDialect.buildFragment}.
   */
  createFragment(): QueryContext;
  readonly sql: string;
  readonly values: unknown[];
  /** Whether a value is written as its literal rather than bound: DDL has no placeholder to bind into. */
  readonly inlineValues: boolean;
}

export type QueryContextOptions = {
  /** See {@link QueryContext.inlineValues}. */
  readonly inlineValues?: boolean;
};

/**
 * How a Postgres-wire driver binds a parameter, which is all its dialect's `driverCapabilities` option may
 * change: what the engine has is the dialect's own to state.
 */
export interface DriverCapabilities {
  /**
   * Whether JSON bind parameters are cast via text first (`($n::text)::jsonb`).
   * Bun SQL PostgreSQL uses this for reliable jsonb merge/push; `pg` does not.
   */
  readonly explicitJsonCast: boolean;
  /**
   * Whether the driver natively supports JS arrays for the underlying database type.
   * `PgQuerierPool` keeps this `true` for node-postgres; `BunSqlQuerierPool` sets `false` and binds
   * `pgArrayText` string literals instead.
   */
  readonly nativeArrays: boolean;
}

/** What a nested transaction asks of its savepoint: to open it, release it as it succeeds, or roll back to it. */
export type SavepointCommand = 'open' | 'release' | 'rollback';

/** How a dialect reports inserted ids: from the statement per row, or MySQL's first id, the rest inferred. */
export type InsertIdSource = 'returning' | 'firstId';

/**
 * Features of the database engine (SQL syntax layer).
 */
export interface DialectFeatures {
  readonly indexIfNotExists: boolean;
  /**
   * Whether a `$text` search reads an index of the table it searches, which a plain view, read as its query, has
   * none of: MySQL's and MariaDB's `MATCH`, SQLite's FTS5 table, MongoDB's text index.
   */
  readonly textSearchReadsIndex: boolean;
  /**
   * Whether the engine has namespaces a table can sit behind. `false` leaves every table
   * unqualified, whatever `schema` an entity or pool named: SQLite attaches database files and
   * MongoDB takes its database from the connection, so neither has one to name.
   */
  readonly schemas: boolean;
  readonly dropTableCascade: boolean;
  /**
   * Whether the engine changes a column, a key or a foreign key, or adds a stored generated column, only
   * by rebuilding the table, as SQLite does: a generated migration copies the table into a new one, and
   * the migration builder refuses the change by name.
   */
  readonly rebuildsTables: boolean;
  /**
   * Whether every column of a vector index has to be `NOT NULL`, which MariaDB 12.3 enforces ("All
   * parts of a VECTOR index must be NOT NULL") and CockroachDB 26.3 does not - so being indexed, not
   * the entity, decides the column's nullability there.
   */
  readonly vectorIndexRequiresNotNull: boolean;
  /** Whether the dialect requires/allows (n) length constraints on vector types. */
  readonly vectorSupportsLength: boolean;
  /**
   * Whether a vector binds as its packed little-endian float32 bytes, which a blob column holds and the
   * SQLite family and MariaDB read, rather than as `[1,2,3]` text they would reparse per row.
   */
  readonly vectorBytes: boolean;
  /** Whether the dialect natively supports the TIMESTAMPTZ alias/type. */
  readonly supportsTimestamptz: boolean;
  /**
   * How a string column is sized: always unbounded (`text`, SQLite), bounded where a length is given
   * (`boundedText`, the Postgres family), or always bounded, 255 by default (`varchar`).
   */
  readonly stringSizing: 'text' | 'boundedText' | 'varchar';
  /** Whether the engine has unsigned integers, so an unsigned column type reaches the database. */
  readonly supportsUnsigned: boolean;
  /**
   * Whether the engine has `DECLARE`/`FETCH FORWARD`/`CLOSE` cursors, which a querier with no stream of
   * its own pages a read through (`querier/cursorStream.ts`) instead of reading it whole. The engine's
   * answer, not the driver's: node-`pg` streams on its own and keeps doing so.
   */
  readonly serverSideCursors: boolean;
  /**
   * Whether an `UPDATE` or `DELETE` can read a relation in its filter. False on MongoDB, whose filter
   * hosts no lookup, and on Turso's engine, which cannot resolve the written table inside a subquery;
   * `'otherTables'` on MySQL, which reads any but the one it writes. Such a write reads the ids of the
   * rows it names first.
   */
  readonly correlatedWrites: boolean | 'otherTables';
  /**
   * The writes whose statement reports the rows it wrote, `RETURNING` or SQL Server's `OUTPUT`, so a write
   * `returning` them reads them off it. MySQL reports none, MariaDB every write but `UPDATE`, the others all four.
   */
  readonly reportsWrites: readonly ReportedWrite[];
  /**
   * What the engine's row locks can do, or `false` where it has none: the SQLite family locks the
   * database and MongoDB has no row lock at all, so both refuse `$lock` rather than ignoring it. One
   * value rather than a flag each, since the details mean nothing without a lock.
   */
  readonly rowLocks: RowLockFeatures | false;
  /**
   * Whether a sort without `NULLS FIRST/LAST` treats nulls as lower than every value, putting them first on
   * `asc`. True everywhere but Postgres, which treats them as higher. Cursor pagination reads it to know which
   * side of a value the nulls fall on.
   */
  readonly nullsSortLowest: boolean;
  /**
   * Whether the engine holds rows to an entity's policies itself, with `CREATE POLICY`, and whether a policy may read
   * another table (CockroachDB's may not), or `false` where the querier alone holds them. See
   * architecture/row-level-security.md.
   */
  readonly rowSecurity: { readonly subqueries: boolean } | false;
  /**
   * Whether the querier opens a transaction of its own around a write split in steps. Where not, its steps land one by
   * one, atomic only inside a transaction the caller opens (MongoDB), or none at all (D1).
   */
  readonly transactions: boolean;
}

/** How a dialect spells a row lock, once {@link DialectFeatures.rowLocks} says it has one. */
export interface RowLockFeatures {
  /** Whether a lock can be narrowed to one table of a join, `FOR UPDATE OF`, which MariaDB lacks. */
  readonly of: boolean;
  /** Whether the lock may share a statement with a window function, which the Postgres family refuses. */
  readonly withWindow: boolean;
  /**
   * Where the lock is spelled: after the statement (`FOR UPDATE`), or as a hint on the table it reads
   * (`WITH (UPDLOCK)`, SQL Server). A dialect's `lockHint` states the hint itself.
   */
  readonly placement: 'suffix' | 'tableHint';
}

/** What a SQL engine can do beyond {@link DialectFeatures}, read where a statement is built. */
export interface SqlDialectFeatures extends DialectFeatures {
  /**
   * How a `$sort` states where nulls land: the `NULLS FIRST/LAST` clause, or a leading `IS NULL` term
   * (MySQL, MariaDB, SQL Server).
   */
  readonly nullsOrdering: 'clause' | 'expression';
  /** Whether a read takes `COUNT(*) OVER ()` beside a relation's rows, or its total is counted apart. */
  readonly windowBesideRelations: boolean;
  /** Whether `SELECT DISTINCT` orders by where a selected column's nulls go, or refuses it as an expression not selected. */
  readonly distinctPlacesNulls: boolean;
  /**
   * Whether a fulltext index's heavier column needs a fulltext index of its own to be scored by, as
   * MySQL's `MATCH` does, which reads only an index over exactly its columns.
   */
  readonly textScoreIndexes: boolean;
  /**
   * Whether a JSON column reaches the querier decoded, as the drivers of an engine with a JSON type hand
   * it, inside a related row's JSON too. Elsewhere it is text, parsed on read; parsing a decoded string
   * again would read `'123'` as `123`.
   */
  readonly jsonArrivesDecoded: boolean;
  /** Whether a JSON aggregate takes an `ORDER BY` of its own; where not, a relation's rows keep their derived table's order. */
  readonly orderedJsonAggregates: boolean;
  /** Whether the engine has pgvector's `halfvec` and `sparsevec`; elsewhere both map onto `vector`. */
  readonly narrowVectorTypes: boolean;
  /** Whether an ANN index's tuning `SET` applies only inside a transaction, as `SET LOCAL` does. */
  readonly vectorTuningNeedsTransaction: boolean;
  /** Whether the serial column type states `PRIMARY KEY` itself, as SQLite's `AUTOINCREMENT` must. */
  readonly serialDeclaresPrimaryKey: boolean;
  /** How the engine spells a trigger. One value rather than a flag each, as {@link rowLocks} is. */
  readonly triggers: TriggerFeatures;
  /**
   * What holds the lock a migration run takes so a second waits for it: a session (Postgres, MySQL) or a transaction
   * kept open for the run (SQL Server), each freeing it as it ends; or a row in the journal (CockroachDB, the SQLite
   * family, and PGlite, whose queriers share one session), which a run that stops before releasing leaves.
   */
  readonly namedLocks: 'session' | 'transaction' | 'journal';
}

/**
 * What a trigger body calls the rows it reads. Row-based engines hand it a record on each side; SQL
 * Server hands it the two tables of the set it touched.
 */
export type TriggerRowName = 'NEW' | 'OLD' | 'inserted' | 'deleted';

/** How a dialect spells a trigger, once {@link SqlDialectFeatures.triggers} names its shape. */
export interface TriggerFeatures {
  /**
   * Where the body lives: a function of its own that the trigger names (the Postgres family), or inside
   * the `CREATE TRIGGER` itself (everywhere else).
   */
  readonly body: 'function' | 'inline';
  /**
   * How it fires, and so how it keeps to the rows `of` and `where` select: once per row, behind
   * `UPDATE OF` and a `WHEN` (`'eachRowWhen'`) or, with no usable `WHEN` (the MySQL family, CockroachDB),
   * an `IF c THEN ... END IF;` around the body (`'eachRowIf'`); or once per statement (`'eachStatement'`,
   * SQL Server), narrowing the `inserted` and `deleted` tables its writes read.
   */
  readonly fires: 'eachRowWhen' | 'eachRowIf' | 'eachStatement';
  /**
   * Where a trigger's name is unique, and so what a `DROP` has to name: per table on the Postgres
   * family, which spells `DROP TRIGGER x ON t`, and per schema everywhere else, which spells
   * `DROP TRIGGER x`. Two tables may carry the same trigger name only under `'table'`.
   */
  readonly scope: 'table' | 'schema';
  /**
   * Where the table sits in the statement: after the timing, `BEFORE UPDATE ON t`, or ahead of it and
   * behind an `AS`, `ON t AFTER UPDATE AS` - which is T-SQL's shape and nobody else's.
   */
  readonly layout: 'timingFirst' | 'tableFirst';
  /**
   * SQL that every trigger body starts with, if any. T-SQL wants `SET NOCOUNT ON`: a trigger running its own DML
   * otherwise sends a rowcount of its own back, and the client reads that as what the original statement
   * affected.
   */
  readonly preamble?: string;
  /**
   * SQL a stamp that restates its row runs first, to return early when its own write fired it; unset where not
   * needed. SQL Server fires a trigger once per statement, even for no rows, and reads its clock anew each time,
   * so two stamps on one table would otherwise keep firing each other up to the nesting limit.
   */
  readonly reentryGuard?: string;
  /**
   * Whether a body may assign to the row it was handed, `NEW."col" := ...`. SQLite forbids writing `NEW`
   * at all, and SQL Server is handed a set rather than a row, so on both a trigger that fills a column
   * has to restate the row as an `UPDATE` after the write instead.
   */
  readonly assignsRow: boolean;
  /**
   * Whether it can fire before the write, which is what a stamp needs. SQL Server has only `AFTER` and
   * `INSTEAD OF`, and `INSTEAD OF` would make the trigger responsible for performing the write itself,
   * so a `before*` event is refused there rather than silently made to mean something else.
   */
  readonly before: boolean;
  /** Whether it can be deferred to commit, as a Postgres constraint trigger is; nowhere else can. */
  readonly deferrable: boolean;
  /**
   * Whether a row-based engine can also fire once per statement, over transition tables it names: Postgres's
   * `REFERENCING NEW TABLE AS inserted`. A generated trigger that would otherwise write once per row - a stored
   * aggregate's - fires so where it can, as it always does under `'eachStatement'`.
   */
  readonly transitionTables: boolean;
}

/**
 * The rows a set-based trigger's writes read: the tables `from` names, `inserted` and the like, narrowed
 * by `where` to the ones the trigger selects.
 */
export type TriggerRows = { readonly from: string; readonly where?: string };

/** Where DDL's SQL sits: the row a trigger's predicate reads, as its prefix, and a set-based body's rows. */
export type DdlRenderOptions = Pick<QueryComparisonOptions, 'escapedPrefix' | 'operand'> &
  Pick<QuerySqlRenderOptions, 'rows'>;

/**
 * A write a trigger's body runs, as `insertInto`, `upsertInto`, `updateTable`, `deleteFrom` and `refuse` state
 * it. Held untyped here, past those helpers' typing, since the dialect renders it by the entity's metadata alone.
 */
export type TriggerWrite =
  | { readonly kind: 'insert'; readonly entity: AbstractType<object>; readonly row: Readonly<Record<string, unknown>> }
  | {
      readonly kind: 'upsert';
      readonly entity: AbstractType<object>;
      readonly q: QueryUpsert<object>;
      readonly row: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'update';
      readonly entity: AbstractType<object>;
      readonly set: Readonly<Record<string, unknown>>;
      readonly where: EntityPredicate<object>;
    }
  | { readonly kind: 'delete'; readonly entity: AbstractType<object>; readonly where: EntityPredicate<object> }
  | { readonly kind: 'refuse'; readonly message: string; readonly sqlState?: string };

/**
 * What a SQL statement is rendered through, as a `sql` callback and a query context see it:
 * `AbstractSqlDialect` is the one implementation.
 */
export interface SqlQueryDialect {
  /**
   * The SQL dialect name.
   */
  readonly dialectName: SqlDialectName;
  /**
   * The engine whose SQL this one also accepts, which is itself unless it is a fork: CockroachDB runs
   * Postgres's PL/pgSQL and MariaDB runs MySQL's. What lets a body, or any other hand-written SQL, be
   * declared once for a family rather than copied per member.
   */
  readonly dialectFamily: SqlDialectName;
  /** The engine as a message names it. */
  readonly engineName: EngineName;

  /**
   * the escape character for identifiers.
   */
  readonly escapeIdChar: '"' | '`';

  /** What the engine can do. */
  readonly features: SqlDialectFeatures;

  /**
   * Each {@link SqlValueName}'s SQL on this engine, `undefined` where it has none. `currentTimestamp` is UTC to
   * the millisecond in the form of a bound `Date`, which a bare `CURRENT_TIMESTAMP` is not on SQLite, MySQL
   * or SQL Server.
   */
  readonly sqlValues: SqlValues;

  /** A read; with `totalAlias`, every row also carries the unpaged match count under that alias. */
  find<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    opts?: QueryRenderOptions,
    totalAlias?: string,
  ): void;

  /** A count of the records matching the filter, or of those a page of it takes. */
  count<E>(ctx: QueryContext, entity: AbstractType<E>, q: QueryPage<E>, opts?: QueryRenderOptions): void;

  /**
   * Each write reports the fields `returning` names of the rows it writes, where {@link DialectFeatures.reportsWrites}
   * has it, answering the terms they read as; an insert naming none reports each id instead.
   */
  insert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[];

  /** An update of the records the query matches. */
  update<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    payload: UpdatePayload<E>,
    opts?: QueryRenderOptions,
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[];

  /** An upsert of one record or many as `q` names its rows, a conflicting row taking `q.$update` where given. */
  upsert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[];

  /** A write in a trigger's body; `rows` are what a set-based engine's body reads, narrowed to the ones it fires for. */
  triggerWrite(ctx: QueryContext, write: TriggerWrite, rows?: TriggerRows): void;

  /** A delete of the records the query matches, a soft delete where the entity has one. */
  delete<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    opts?: QueryRenderOptions,
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[];

  /**
   * escape an identifier.
   * @param val the value to be escaped
   * @param forbidQualified don't escape dots
   * @param addDot use a dot as suffix
   */
  escapeId(val: string | undefined, forbidQualified?: boolean, addDot?: boolean): string;

  /**
   * escape a value.
   * @param val the value to escape
   */
  escape(val: unknown): string;

  /**
   * The SQL `value` takes in `ctx`: a raw expression rendered in place, the literal where `ctx` inlines
   * values, and otherwise a placeholder for the value bound.
   */
  addValue(ctx: QueryContext, value: unknown): string;

  /**
   * normalizes a value according to the dialect.
   * @param value the value to normalize
   */
  normalizeValue(value: unknown): unknown;

  /**
   * create a new query context.
   */
  createContext(options?: QueryContextOptions): QueryContext;

  /**
   * The column a field of `meta` is stored in, named the way this dialect names columns.
   */
  columnOf<E>(meta: EntityMeta<E>, key: string): string;

  /** The alias a read of `meta` qualifies its columns by where it takes none of its own. */
  resolveTableAlias<E>(meta: EntityMeta<E>): string;

  /** The rows of `meta` as a FROM or JOIN reads them, appended: its table, or a plain view's query under `alias`. */
  appendRows<E>(ctx: QueryContext, meta: EntityMeta<E>, alias?: string): void;

  /**
   * Build an aggregate query.
   */
  aggregate<E>(ctx: QueryContext, entity: AbstractType<E>, q: QueryAggregate<E>, opts?: QueryRenderOptions): void;

  /**
   * Get the placeholder for a parameter at the given index (1-based).
   * Default: '?' for MySQL/MariaDB/SQLite, '$n' for PostgreSQL.
   */
  placeholder(index: number): string;

  /**
   * A relation aggregate as a correlated subquery, correlated to the row under `prefix`: what a field
   * declaring `computed: (user) => user.resources.count()` renders as, wherever a clause names it.
   */
  appendRelationAggregate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    aggregate: RelationAggregateSpec,
    prefix: string,
  ): void;
}

/**
 * The aggregates a relation reads, spelled as the query language spells them, so a `computed` field, an
 * aggregate query and MongoDB's own `$group` all name one the same way, and `$exists`, whether it holds a
 * row at all. `$count` and `$sum` are the two a row change turns into a delta.
 */
export type RelationAggregateOp = QueryAggregateOp | '$exists';

/**
 * One aggregate as every renderer reads it: its op, the field it reads - none counts the rows - and the
 * rows it reads, where not all of them. A statement's `$select` entry and a relation aggregate are each
 * this, beside what names the rows they aggregate over.
 */
export type AggregateCall<E = object> = {
  readonly op: QueryAggregateOp;
  readonly field?: string;
  readonly where?: QueryWhere<E>;
};

/**
 * What a relation aggregate reads: whether there is a row, how many, or one of the target's columns, or
 * its distance to `search`.
 */
export type RelationAggregateProjection =
  | { readonly op: '$exists'; readonly field?: never; readonly search?: never }
  | { readonly op: '$count'; readonly field?: never; readonly search?: never }
  | {
      readonly op: Exclude<QueryAggregateOp, '$count'>;
      readonly field: string;
      readonly search?: QueryVectorQuery;
    };

/**
 * A relation aggregate as a `computed` field holds it: an {@link AggregateCall} over the rows of the
 * relation it names, capped where it declared a page. A distance is a `$sort`'s, which pages nothing, and
 * one row answers an existence, which takes none.
 */
export type RelationAggregateSpec = RelationAggregateProjection &
  Pick<AggregateCall, 'where'> & { readonly relation: string } & (
    | { readonly page?: never }
    | {
        readonly page: RelationAggregatePage;
        readonly op: Exclude<RelationAggregateOp, '$exists'>;
        readonly search?: never;
      }
  );

/** The page of a relation's rows an aggregate reads, and the order picking them. */
export type RelationAggregatePage = Pick<RelationQuery, '$sort' | '$limit' | '$skip'>;

/**
 * Supported SQL dialect identifiers.
 */
export type SqlDialectName = 'postgres' | 'cockroachdb' | 'mysql' | 'mariadb' | 'sqlite' | 'mssql';

/**
 * An index capability some engines lack, named in the words an error reports it in. Introspectors use
 * the same vocabulary for what they can read back, a separate set: MySQL emits an expression index it
 * cannot describe again. The engines behind each are in the index guide.
 */
export const INDEX_FEATURE_LABELS = {
  expression: 'expression indexes',
  partial: 'partial indexes',
  prefixLength: 'index prefix lengths',
  nullsOrder: 'NULLS FIRST/LAST in an index',
  opsClass: 'index operator classes',
  include: 'covering indexes (INCLUDE)',
  jsonPath: 'indexes over a path inside a JSON column',
  jsonArray: 'multi-valued indexes over a JSON array',
  fulltextPath: 'fulltext indexes over a path inside a JSON column, which a search of whole columns never reads',
} as const;

/** Derived from the labels, so a feature cannot be added without the words an error reports it in. */
export type IndexFeature = keyof typeof INDEX_FEATURE_LABELS;
