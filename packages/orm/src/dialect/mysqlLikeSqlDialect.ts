import { getMeta } from '../entity/index.js';
import { namesRows } from '../query/operators.js';
import { aggregatesRelations } from '../query/queryJoins.js';
import { textSearchFields } from '../query/search.js';
import { fieldsRead } from '../query/whereReads.js';
import { keepsFoundRow, type WriteScope } from '../query/writtenRow.js';
import type {
  FieldKey,
  EntityMeta,
  EntityWrite,
  InsertIdSource,
  Query,
  QueryConflictKeys,
  QueryContext,
  QueryOptions,
  QueryTextSearchOptions,
  QueryUpsert,
  QueryWhere,
  RowLockFeatures,
  SqlDialectFeatures,
  SqlDialectName,
  SqlValues,
  AbstractType,
  TransactionOptions,
} from '../type/index.js';
import { getKeys } from '../util/index.js';
import { escapeMysqlSqlLiteral } from '../util/sqlLiteral.js';
import { UqlUsageError } from '../util/uqlError.js';
import { AbstractSqlDialect, type ConflictUpdate } from './abstractSqlDialect.js';
import { AGGREGATE_VALUE_ALIAS } from './aliases.js';
import { BYTES_PREFIX } from './hydrateColumn.js';
import { type JsonContainer, jsonPath, type JsonSlot, unlessThen } from './jsonSql.js';
import { type CarriedFields, type DerivedRelation, type RelationRows, type SelectTerm } from './readSqlDialect.js';
import { ANSI_SQL_VALUES, isolationSetBefore } from './syntaxSqlDialect.js';

/**
 * The largest `BIGINT UNSIGNED`: the row count MySQL's manual gives for "all rows from the offset on",
 * and the largest `group_concat_max_len` either engine takes.
 */
const MAX_LIMIT = BigInt.asUintN(64, -1n);

/** Declared apart so MariaDB, which has no `FOR UPDATE OF`, can restate that one part of it. */
export const MYSQL_ROW_LOCKS: RowLockFeatures = { of: true, withWindow: true, placement: 'suffix' };

/** The features of MySQL, which MariaDB starts from. */
export const MYSQL_FEATURES: SqlDialectFeatures = {
  indexIfNotExists: false,
  schemas: true,
  dropTableCascade: false,
  rebuildsTables: false,
  vectorIndexRequiresNotNull: false,
  vectorSupportsLength: false,
  vectorBytes: false,
  supportsTimestamptz: false,
  stringSizing: 'varchar',
  supportsUnsigned: true,
  jsonArrivesDecoded: true,
  serverSideCursors: false,
  correlatedWrites: 'otherTables',
  rowLocks: MYSQL_ROW_LOCKS,
  reportsWrites: [],
  nullsSortLowest: true,
  nullsOrdering: 'expression',
  windowBesideRelations: true,
  distinctPlacesNulls: true,
  textSearchReadsIndex: true,
  textScoreIndexes: true,
  orderedJsonAggregates: true,
  narrowVectorTypes: false,
  vectorTuningNeedsTransaction: false,
  serialDeclaresPrimaryKey: false,
  triggers: {
    assignsRow: true,
    body: 'inline',
    fires: 'eachRowIf',
    layout: 'timingFirst',
    scope: 'schema',
    before: true,
    deferrable: false,
    transitionTables: false,
  },
  namedLocks: 'session',
  rowSecurity: false,
  transactions: true,
};

/** The one `JSON_TABLE` column an exploded array reads each element through, as a JSON document. */
const ELEM_COLUMN = 'v';

/** `(3)` keeps milliseconds, where a bare `CURRENT_TIMESTAMP` has whole seconds; `UUID()` is a version 1. */
export const MYSQL_SQL_VALUES: SqlValues = {
  ...ANSI_SQL_VALUES,
  currentTimestamp: 'CURRENT_TIMESTAMP(3)',
  uuid: 'UUID()',
};

/** What MySQL and MariaDB share, their JSON functions above all: `JSON_LENGTH`, `JSON_CONTAINS`, `JSON_TABLE`, `JSON_SET`. */
export abstract class MysqlLikeSqlDialect extends AbstractSqlDialect {
  /** Every member of this family runs the same SQL, so a body written once serves them all. */
  override get dialectFamily(): SqlDialectName {
    return 'mysql';
  }

  override readonly features: SqlDialectFeatures = MYSQL_FEATURES;

  /**
   * `information_schema` keeps InnoDB's own row estimate, which is live enough to answer before
   * anything has been analyzed. `DATABASE()` where the entity names no schema, so the estimate comes
   * from the connection's own database rather than a same-named table in another one.
   */
  override estimatedCount<E>(ctx: QueryContext, entity: AbstractType<E>): void {
    const meta = getMeta(entity);
    const schema = this.resolveSchema(meta);
    ctx.append(
      `SELECT TABLE_ROWS ${this.escapeId(AGGREGATE_VALUE_ALIAS, true)} FROM information_schema.TABLES WHERE TABLE_SCHEMA = `,
    );
    if (schema) {
      ctx.addValue(schema);
    } else {
      ctx.append('DATABASE()');
    }
    ctx.append(' AND TABLE_NAME = ');
    ctx.addValue(this.resolveTableAlias(meta));
  }
  protected override readonly unboundedLimit = String(MAX_LIMIT);

  /** Case-sensitive, as on every other engine, where the column's collation would fold it. */
  protected override regexCondition(operand: string, placeholder: string): string {
    return `${operand} REGEXP CONCAT('(?-i)', ${placeholder})`;
  }

  /** A signed key, so a foreign key taking its type from it matches, as MySQL refuses an `UNSIGNED` mismatch. */
  override readonly autoIncrementSuffix = 'AUTO_INCREMENT';

  override readonly escapeIdChar = '`';

  override readonly beginTransactionCommand = 'START TRANSACTION';

  override getBeginTransactionStatements({ isolationLevel, readOnly }: TransactionOptions = {}): string[] {
    return isolationSetBefore(isolationLevel, `${this.beginTransactionCommand}${readOnly ? ' READ ONLY' : ''}`);
  }

  override readonly booleanLiteral = 'integer';

  override readonly sqlValues: SqlValues = MYSQL_SQL_VALUES;

  // No `RETURNING` support, so multi-row insert IDs are inferred from the header - see the
  // `innodb_autoinc_lock_mode` caveat on `buildUpdateResult` in `util/sql.util.ts`.
  override readonly insertIdSource: InsertIdSource = 'firstId';

  /** `INSERT ... ON DUPLICATE KEY UPDATE`, its rows written before what a found row takes, as a `?` reads them. */
  override upsert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const entries = this.conflictEntries(meta, q, payload);
    const insert = this.buildFragment(ctx, (fragment) => this.appendInsertValues(fragment, entity, payload));
    const { assignments } = this.foundRowUpdate(ctx, entity, entries, q.$where);
    const rows = Array.isArray(payload) ? payload.length : 1;
    const headerId = this.upsertReportedKey(meta, rows);
    // Qualified: where the rows name the key, the new row's alias carries a column of the same name.
    const key = headerId ? `${this.escapedTableName(meta)}.${this.escapedColumnName(meta, headerId)}` : '';
    const assigned = key ? `${key} = LAST_INSERT_ID(${key}), ${assignments}` : assignments;
    return this.reportedWrite(ctx, entity, returning, 'upsert', () => {
      ctx.append(this.onDuplicateKey(insert, assigned));
    });
  }

  /**
   * `ON DUPLICATE KEY UPDATE` takes no `WHERE`, so each assignment holds `where` itself, a `CASE WHEN`. MySQL assigns
   * left to right, a later assignment reading a column as already set: the one column the condition reads is set
   * last, and a condition reading two the update sets is refused, since no order reads both as found.
   */
  protected override foundRowUpdate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entries: readonly [string, unknown][],
    where: QueryWhere<E> | undefined,
  ): ConflictUpdate {
    if (!where || !namesRows(where)) {
      return super.foundRowUpdate(ctx, entity, entries, undefined);
    }
    const fields = fieldsRead(getMeta(entity), where);
    const reads = ([key]: readonly [string, unknown]) => !fields || fields.has(key);
    const read = entries.filter(reads);
    if (read.length > 1) {
      throw new UqlUsageError(
        `an upsert's $where on ${this.engineName} ${fields ? 'reads' : 'may read, through its SQL,'} ` +
          `${read.map(([key]) => `'${key}'`).join(', ')}, which its update sets too: the engine sets them one by one, ` +
          'each later one reading the others as already set',
      );
    }
    const guard = (fragment: QueryContext) => this.foundRowCondition(fragment, entity, where);
    const ordered = [...entries.filter((entry) => !reads(entry)), ...read];
    return { assignments: this.foundRowAssignments(ctx, entity, ordered, guard), condition: '' };
  }

  protected override appendTriggerUpsert<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    _conflictKeys: QueryConflictKeys<E>,
    entries: readonly [string, unknown][],
    { assignments }: ConflictUpdate,
  ): void {
    const insert = this.buildFragment(ctx, (fragmentCtx) => this.appendTriggerInsert(fragmentCtx, meta, entries));
    ctx.append(`${this.onDuplicateKey(insert, assignments)};`);
  }

  /**
   * A kept row assigned a conflict key to itself: MySQL has no `DO NOTHING`, and `INSERT IGNORE` turns every error
   * of the insert into a warning, storing `''` for a `NULL` a `NOT NULL` column refuses. Its update triggers fire.
   */
  protected override conflictEntries<E>(
    meta: EntityMeta<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    scope?: WriteScope,
  ): [string, unknown][] {
    return keepsFoundRow(q)
      ? this.assigning(meta, [], getKeys(q.$conflict))
      : super.conflictEntries(meta, q, payload, scope);
  }

  /** `insert` on a duplicate key, the new row named. MySQL matches on any unique key, not just the conflict keys. */
  private onDuplicateKey(insert: string, assignments: string): string {
    const alias = this.upsertNewRowAlias && ` AS ${this.escapeId(this.upsertNewRowAlias, true)}`;
    return `${insert}${alias ?? ''} ON DUPLICATE KEY UPDATE ${assignments}`;
  }

  /** The new row through the alias it is given, or `VALUE(col)` where the dialect has no such syntax. */
  protected override upsertIncoming(column: string): string {
    return this.upsertNewRowAlias ? `${this.escapeId(this.upsertNewRowAlias, true)}.${column}` : `VALUE(${column})`;
  }

  /**
   * The alias the inserted row is given after the values list, and read back by the assignments.
   * Undefined where the dialect has no such syntax - MariaDB, which reads that row through
   * `VALUE(col)` instead: it renamed `VALUES()` in 10.3.3, the old name clashing with the standard
   * table value constructors, where MySQL deprecated the function outright in favour of the alias.
   */
  protected readonly upsertNewRowAlias: string | undefined = undefined;

  override readonly maxBindValues: number = 65535;

  protected override readonly emptyRowValues = '() VALUES ()';

  /**
   * An ordered `GROUP_CONCAT` of each row's object, which reads as a JSON array: MySQL's `JSON_ARRAYAGG`
   * takes no `ORDER BY`, and as a window over the rows it rebuilds the array for every one of them.
   */
  protected override appendRelationArray(ctx: QueryContext, rows: RelationRows): readonly SelectTerm[] {
    const { terms, from, pairs, order } = this.derivedRelation(ctx, rows);
    const objects = `${this.jsonObject(pairs)}${order ? ` ORDER BY ${order}` : ''} SEPARATOR ','`;
    ctx.append(`(SELECT COALESCE(CONCAT('[', GROUP_CONCAT(${objects}), ']'), '[]') FROM ${from})`);
    return terms;
  }

  /** A read's statement, with the settings it needs applied to it alone. */
  override find<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E> = {},
    opts?: QueryOptions,
    totalAlias?: string,
  ) {
    return this.settled(ctx, entity, q, (statement) => super.find(statement, entity, q, opts, totalAlias));
  }

  /** A read's count, which reads the relations the read does. */
  override countRead<E>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, opts?: QueryOptions) {
    this.settled(ctx, entity, q, (statement) => super.countRead(statement, entity, q, opts));
  }

  private settled<E, T>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, build: (ctx: QueryContext) => T): T {
    const settings = this.statementSettings(entity, q);
    if (!settings.length) {
      return build(ctx);
    }
    const statement = ctx.createFragment();
    const built = build(statement);
    ctx.append(this.applySettings(statement.sql, settings));
    return built;
  }

  /**
   * `name=value` for each variable a read's statement sets for itself alone. `GROUP_CONCAT`, and
   * MariaDB's `JSON_ARRAYAGG` built on it, cut a relation's array at `group_concat_max_len`.
   */
  protected statementSettings<E>(entity: AbstractType<E>, q: Query<E>): string[] {
    return aggregatesRelations(getMeta(entity), q) ? [`group_concat_max_len=${MAX_LIMIT}`] : [];
  }

  /** `sql` with `settings` scoped to it, in this engine's spelling. */
  protected abstract applySettings(sql: string, settings: readonly string[]): string;

  /** `JSON_OBJECT` of each key and its value. */
  protected jsonObject(pairs: DerivedRelation['pairs']): string {
    return `JSON_OBJECT(${this.jsonObjectArgs(pairs)})`;
  }

  /**
   * A number and bytes cross JSON as text, where JSON would round the one and spell the other as base64,
   * and a vector as the engine reads one back: its packed bytes on MariaDB.
   */
  protected override readonly carriedFields = {
    numeric: (expr) => `CAST(${expr} AS CHAR)`,
    blob: (expr) => this.bytesAsText(expr),
    vector: (expr, field) => this.selectFieldExpr(expr, field),
  } satisfies CarriedFields;

  /** Bytes as the hex text `DECODERS.bytes` reads back, whole. */
  protected bytesAsText(expr: string): string {
    return `CONCAT(${this.escape(BYTES_PREFIX)}, HEX(${expr}))`;
  }

  override escape(value: unknown): string {
    return escapeMysqlSqlLiteral(value);
  }

  /** A date as UTC text, which a `DATETIME` stores as is, where a driver would convert it to its own zone. */
  protected override readonly dateZone = '';

  /**
   * `MATCH(cols) AGAINST(?)`, which needs a `FULLTEXT` index over exactly those columns: without one
   * the server answers "Can't find FULLTEXT index matching the column list". Declare it with
   * `{ columns: (post) => [...], type: 'fulltext' }` in `indexes`.
   */
  protected override appendTextSearch<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    search: QueryTextSearchOptions<E>,
    prefix: string | undefined,
  ): void {
    this.appendTextScore(ctx, meta, search, textSearchFields(meta, search), prefix);
  }

  /**
   * `MATCH ... AGAINST` is the relevance itself, a match being any row it scores above zero. Over `keys`
   * alone, it needs a `FULLTEXT` index of exactly those: a weighted index declares one per heavier column.
   */
  protected override appendTextScore<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    search: QueryTextSearchOptions<E>,
    keys: readonly string[],
    prefix: string | undefined,
  ): void {
    ctx.append(`MATCH(${this.textSearchTarget(this.textColumns(meta, keys, prefix))}) AGAINST(`);
    ctx.addValue(search.$value);
    ctx.append(')');
  }

  /** `DOUBLE`, never a bare `DECIMAL`, which is `DECIMAL(10,0)` and rounds `1.4` to `1`. */
  protected override numericCast(expr: string): string {
    return `CAST(${expr} AS DOUBLE)`;
  }

  override neExpr(field: string, ph: string): string {
    // MySQL/MariaDB null-safe inequality: true when values differ or one side is NULL.
    return `NOT (${field} <=> ${ph})`;
  }

  /** A guarded one merges an array of it or of nothing, since MariaDB answers `JSON_ARRAY_APPEND` at a skipping path with NULL. */
  protected override jsonAppended(ctx: QueryContext, array: string, value: unknown, unless?: string): string {
    if (unless === undefined) {
      return `JSON_ARRAY_APPEND(${array}, '$', ${this.jsonScalarParam(ctx, value)})`;
    }
    const added = unlessThen(unless, this.jsonEmptyArray, `JSON_ARRAY(${this.jsonScalarParam(ctx, value)})`);
    return `JSON_MERGE_PRESERVE(${array}, ${added})`;
  }

  /**
   * `->` for the value and `->>` for its text, each taking the whole path (`'$.a.b'`): a bare key, as
   * Postgres chains them, is "Invalid JSON path expression" here.
   */
  protected override jsonPathReading(escapedColumn: string, path: string, mode: 'json' | 'text'): string {
    return mode === 'json' ? `${escapedColumn}->${jsonPath(path)}` : `(${escapedColumn}->>${jsonPath(path)})`;
  }

  /** `JSON_CONTAINS` of the array as the path reads it, which is what a multi-valued index is matched by. */
  protected override jsonContains(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[]): string {
    return `JSON_CONTAINS(${this.jsonValue(slot)}, ${this.addValue(ctx, JSON.stringify(values))})`;
  }

  /** Only an array's, where `JSON_LENGTH` counts a scalar as 1 and an object by its keys. */
  protected override jsonLength(slot: JsonSlot): string {
    return `CASE WHEN ${this.jsonIs(slot, 'array')} THEN JSON_LENGTH(${this.jsonValue(slot)}) END`;
  }

  protected override jsonIs(slot: JsonSlot, kind: JsonContainer): string {
    return `JSON_TYPE(${this.jsonValue(slot)}) = '${kind.toUpperCase()}'`;
  }

  protected override jsonIsNull(slot: JsonSlot): string {
    return `COALESCE(JSON_TYPE(${this.jsonValue(slot)}), 'NULL') = 'NULL'`;
  }

  /**
   * Each element of the array at the path as one `JSON` column, which any path then reads the way it reads
   * a column's document.
   */
  protected override jsonElemFrom(slot: JsonSlot, alias: string): string {
    return `JSON_TABLE(${slot.base}, ${jsonPath(slot.path, '[*]')} COLUMNS (${ELEM_COLUMN} JSON PATH '$')) AS ${alias}`;
  }

  protected override jsonElemDoc(alias: string): string {
    return `${alias}.${ELEM_COLUMN}`;
  }
}
