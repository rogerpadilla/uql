import { underNoCaller } from '../context/context.js';
import { fieldOf, getMeta, relationOf } from '../entity/index.js';
import {
  generatedKeyOf,
  type KeyedRow,
  soleId,
  valueFieldOf,
  codecOf,
  fieldCodecOf,
  aggregatedFieldOf,
} from '../entity/metadata/definition.js';
import { materializedView, queriedView } from '../entity/metadata/lookup.js';
import {
  type AggregateCall,
  type ColumnFamily,
  type SavepointCommand,
  type DdlRenderOptions,
  COUNT_RESULT_KEY,
  type IdKey,
  type EntityMeta,
  type EntityWhereMeta,
  type EntityWrite,
  type FieldKey,
  type FieldMeta,
  type FieldOptions,
  type FieldUpdateOp,
  type IsolationLevel,
  type TransactionOptions,
  type JsonColumnType,
  type JsonArrayUpdateOp,
  type BoundStatement,
  type JsonUpdateOp,
  parseQueryLock,
  type Query,
  type QueryAggregate,
  type ViewMeta,
  type QueryAggregateOp,
  type QueryBuildFn,
  type QueryComparisonOptions,
  type QueryConflictKeys,
  type QueryUpsert,
  type QueryContext,
  type QueryContextOptions,
  type QueryCount,
  type QueryGroupOp,
  type QueryHavingMap,
  type QueryRenderOptions,
  type QueryPage,
  type QueryPager,
  type QueryPopulate,
  QuerySql,
  REF_ENTITY,
  REF_KEY,
  ColumnRef,
  renderSql,
  type QuerySqlFnOptions,
  type QuerySearch,
  type QuerySelectValue,
  type QueryOrderedOp,
  type QuerySizeComparisonOps,
  type QuerySortMap,
  type QueryTextSearchOptions,
  type QueryWhere,
  type QueryWhereArray,
  type QueryWhereFieldOp,
  type QueryWhereOptions,
  RAW_ALIAS,
  type RelationKey,
  type RelationAggregateProjection,
  type RelationAggregateSpec,
  type RelationMeta,
  type RelationQuery,
  type SqlDialectName,
  type SqlQueryDialect,
  type SqlValues,
  type TriggerRows,
  type TriggerWrite,
  type AbstractType,
  type UpdatePayload,
  type ReportedWrite,
} from '../type/index.js';
import { utcTimestamp } from '../util/date.js';
import {
  AGGREGATE_OPS,
  aggregateOwnAnswer,
  ancestorPaths,
  fieldKeys,
  isDatabaseWritten,
  isExactDecimal,
  isInlinedExpression,
  jsonPathKeys,
  lacksValueOnInsert,
} from '../util/field.util.js';
import {
  RETURNED_ID,
  isSelectList,
  assertNonNegativeInteger,
  assertNoUndefined,
  assertWhere,
  definedEntries,
  escapeSqlId,
  fillOnFields,
  hasTriggers,
  type WriteScope,
  foundRowAssigned,
  keepsFoundRow,
  filterFieldKeys,
  getInsertFieldKeys,
  getKeys,
  getRelationRequestSummary,
  deletionOf,
  hasKeys,
  idOnlyQuery,
  keySet,
  whereAnd,
  columnFamily,
  fieldFamily,
  countedRelations,
  fieldUpdateOf,
  fulltextIndexOver,
  fulltextWeights,
  isFieldUpdateOp,
  isJsonObject,
  isJsonUpdateOp,
  foldJson,
  type JsonArrayWrites,
  writesKeys,
  isPlainObject,
  isOperatorKey,
  isVectorSearch,
  type KeyJoin,
  normalizeScalarFieldSelection,
  parentJoins,
  rankedTextSearch,
  targetJoins,
  textSearchFields,
  textSortOf,
  textWeightSteps,
  type ParsedGroupEntry,
  parseGroupMap,
  parseRelationAtKey,
  parseRelationSize,
  parseSortDirection,
  populatesRelations,
  type SortDirection,
  subqueryAggregateOf,
  sql,
  columnRef,
  refOwner,
  throwUnknownAggregateColumn,
} from '../util/index.js';
import { cachedIn, isJsonScalar } from '../util/object.util.js';
import { escapeAnsiSqlLiteral } from '../util/sqlLiteral.js';
import { kindOf, UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import {
  AGGREGATE_PAGE_ALIAS,
  AGGREGATE_VALUE_ALIAS,
  ROWS_ALIAS,
  VIEW_ROWS_ALIAS,
  JSON_ELEM_ALIAS,
  JSON_PULL_ALIAS,
  relationSortColumn,
} from './aliases.js';
import { type Decoder, DECODERS, type HydrateKind } from './hydrateColumn.js';
import {
  holdsOperator,
  type JsonAccessMode,
  type JsonContainer,
  type JsonKeyWrite,
  chainedCall,
  jsonCompareMode,
  literalMode,
  jsonTypeMode,
  jsonElemExists,
  jsonPath,
  jsonRemoveCall,
  jsonSetCall,
  jsonSetTarget,
  type JsonSlot,
  unlessThen,
} from './jsonSql.js';
import {
  betweenBounds,
  EQUALITY_OPS,
  GROUP_OPS,
  groupClauses,
  inOperands,
  isGroupOp,
  isOrderedOp,
  isVectorQuery,
  LIKE_OPS,
  mapCompared,
  namesRows,
  ORDERED_OPS,
  ORDERED_SYMBOLS,
  sizeComparisons,
  VECTOR_QUERY_KEY_SET,
  whereOperators,
} from './operators.js';
import { SqlQueryContext } from './queryContext.js';
import {
  groupPathField,
  NO_JOINS,
  type QueryJoins,
  type QuerySortOptions,
  aggregateCodecs,
  aggregateColumnField,
  resolveGroupJoins,
  resolveQueryJoins,
  relationSortTerms,
  resolveSortableJoin,
} from './queryJoins.js';
import { resolveVectorCast } from './vectorCast.js';
import { VectorSqlDialect } from './vectorSqlDialect.js';

/** A scalar field's operator as the SQL arithmetic computing it. */
const SQL_ARITHMETIC = { $inc: '+', $mul: '*' } as const satisfies Record<keyof FieldUpdateOp, string>;

/** A column's decoder: its family's decode, then the value type's `from` where it has one. */
function composeDecoder(kind: HydrateKind | undefined, codec: FieldCodec | undefined): Decoder | undefined {
  const base = kind ? DECODERS[kind] : undefined;
  if (codec) {
    return base ? (value) => codec.from(base(value)) : codec.from;
  }
  return base;
}

/**
 * Refuses a trigger's update, an `updateTable` or an `upsertInto`'s `$update`, setting an `updatable(false)` field. Its
 * types refuse it already; a body is a definition, never a row passed back, so an untyped one naming it is a mistake.
 */
function refuseFixed<E>(meta: EntityMeta<E>, set: object): void {
  const fixed = getKeys(set).filter((key) => meta.fields[key]?.updatable === false);
  if (fixed.length) {
    const named = fixed.map((key) => `'${key}'`).join(', ');
    throw new UqlUsageError(`a trigger's update of '${meta.name}' names ${named}, which an update cannot change`);
  }
}

/** How a column's values are bound: see {@link AbstractSqlDialect.persistKind}. */
type PersistKind = 'plain' | 'json' | 'vector';

/** What {@link AbstractSqlDialect.insertShape} resolves once for a write, indexed in step. */
type InsertShape<E> = {
  readonly meta: EntityMeta<E>;
  readonly payloads: KeyedRow<E>[];
  readonly keys: FieldKey<E>[];
  readonly fields: (FieldMeta | undefined)[];
  readonly columns: string[];
  readonly kinds: PersistKind[];
  readonly codecs: (FieldCodec | undefined)[];
};

/** A column read by its flat key, and the decoder its value reads back through. */
type HydratableField = readonly [key: string, decode: Decoder];

/**
 * A JSON value a condition compares: `read` spells it the way each operator reads it, and `slot` is
 * where an array operator finds it. A path of a column, an array element, or a field of one.
 */
type JsonTarget = { readonly read: (mode: JsonAccessMode) => string; readonly slot: JsonSlot };

/** A junction's rows of one parent, and the SQL column holding each key column of a target. */
type JunctionRows = { readonly from: string; readonly targets: readonly KeyJoin[] };

/** A sort term's direction. A vector distance has none: it always ranks nearest first. */
type SortOrder = Partial<SortDirection>;

/**
 * One `ORDER BY` term, taken apart: `key` is the path it sorts by, and `output` says `expr` already
 * names a column of the result.
 */
type SortTerm = SortOrder & {
  readonly key: string;
  readonly expr: string;
  readonly output: boolean;
};

/** A `$sort` walk's options: {@link QuerySortOptions}, and what the sorted query settles for every level of it. */
type SortWalk = QuerySortOptions & { readonly distinct?: boolean; readonly rankText: QueryBuildFn };

/** A sort term of a relation's rows as their aggregate orders by it: the column carrying it out. */
export type SortRef = SortOrder & { readonly ref: string };

/** What a row an upsert finds takes: its `SET` list, empty for none, and the condition it takes it under, or empty. */
export type ConflictUpdate = { readonly assignments: string; readonly condition: string };

/**
 * One column of a read's projection: the key its row answers under, none for a raw expression written
 * without an alias, and whether `sql` already answers under it, being a column of that very name. The rest
 * is how the row reads back, fixed as its SQL is written: see `querier/rowReader.ts`.
 */
export type SelectTerm = {
  readonly sql: string;
  readonly key?: string;
  readonly bare?: boolean;
  /** How its value reads back, where it needs decoding. */
  readonly decode?: Decoder;
  /** Columns read by their flat key, each with its decoder: a `*`'s fields, or an aggregate's aliases. */
  readonly decodes?: readonly HydratableField[];
  /** A to-many's rows, each answering under these terms. */
  readonly rows?: readonly SelectTerm[];
  /** A joined row's key, whose `NULL` says the join matched no row. */
  readonly joinedKey?: boolean;
};

/** What an aggregate reads for one entry, and whether a bare column it can name inline. */
type AggregateValue = { readonly sql: string; readonly bare: boolean };

/** What a read selected, and for a relation's rows, the columns carrying their sort terms out. */
export type ReadProjection = { readonly terms: readonly SelectTerm[]; readonly order?: readonly SortRef[] };

/**
 * A read's options as its statement takes them: the caller's and the alias its table reads as. A
 * relation's rows read inside the parent's statement cross JSON, and where their aggregate orders them,
 * carry their sort terms out as columns.
 */
type ReadOptions = QueryRenderOptions & {
  readonly alias?: string;
  readonly json?: boolean;
  readonly carried?: boolean;
};

/**
 * A projection's options: the alias its columns are qualified by, whether its values cross JSON, and
 * whether it is a joined row's, which keeps its id.
 */
type SelectOptions = { readonly prefix?: string; readonly json?: boolean; readonly joined?: boolean };

/** A to-many's rows as the parent's statement reads them: an ordinary read of the related entity. */
export type RelationRows = {
  readonly entity: AbstractType<object>;
  readonly query: Query<object>;
  readonly alias: string;
  readonly joins: QueryJoins;
  /** Whether the parent deduplicates its rows, which compares this value with the rest. */
  readonly distinct: boolean;
};

/**
 * A relation's rows as a derived table: `terms` how each reads, `from` the table clause, `pairs` each key of a
 * row with the column holding it, and `order` what their aggregate orders them by.
 */
export type DerivedRelation = {
  readonly terms: readonly SelectTerm[];
  readonly from: string;
  readonly pairs: readonly (readonly [key: string, sql: string])[];
  readonly order: string;
};

/** How each column family's value is spelled to cross JSON: see {@link AbstractSqlDialect.carriedFields}. */
export type CarriedFields = { readonly [F in ColumnFamily]?: (expr: string, field: FieldOptions) => string };

/** The key a term answers under in a populated relation's row, which a raw expression has only once aliased. */
export function relationTermKey({ sql, key }: SelectTerm): string {
  return orRefuse(key, `a raw $select in a populated relation needs an alias, the key its value lands under: ${sql}`);
}

/**
 * What a projection reads: its raw expressions, or the fields its map selects, and every field where none is
 * left of a row crossing JSON, which answers only under keys.
 */
function projectedKeys<E>(
  meta: EntityMeta<E>,
  select: QuerySelectValue<E> | undefined,
  json: boolean | undefined,
): readonly (FieldKey<E> | QuerySql)[] {
  const selected: readonly (FieldKey<E> | QuerySql)[] = isSelectList(select)
    ? select.map(selectRaw)
    : normalizeScalarFieldSelection(meta, select);
  return selected.length || !json ? selected : normalizeScalarFieldSelection(meta);
}

/** An item of a `$select` list, which only `sql()` fills: anything else arrived from an untyped client. */
function selectRaw(item: unknown): QuerySql {
  if (item instanceof QuerySql) {
    return item;
  }
  throw new UqlUsageError(
    `a $select list takes sql() expressions only, not a ${kindOf(item)}: name fields in its map form, { field: true }`,
  );
}

export type { HydrateKind };

/** `value`, where there is one; a `UqlUsageError` saying `refusal` where there is none. */
function orRefuse<T>(value: T | undefined, refusal: string): T {
  if (value === undefined) {
    throw new UqlUsageError(refusal);
  }
  return value;
}

/**
 * Whether an assignment builds on what each row before it left: `$inc`, `$mul`, `$push`. A set-based
 * `UPDATE` writes a target once however many rows of its set match it, so it would apply one of them.
 */
function accumulates(value: unknown): boolean {
  return isFieldUpdateOp(value) || (isJsonUpdateOp(value) && value.$push !== undefined);
}

/** Conditions joined by `AND`, parenthesized where there is more than one. */
function conjunction(parts: readonly string[]): string {
  return parts.length > 1 ? `(${chain(parts, 'AND')})` : parts.join('');
}

/** The most operands one level of a chain holds. */
const CHAIN_WIDTH = 16;

/**
 * `parts` joined by `op`, a list past 16 split in parenthesized halves so its depth grows with the log of its
 * length: a flat chain is as deep as it is long, which the Rust Turso engine refuses past 100 and SQLite past 1000.
 */
function chain(parts: readonly string[], op: 'AND' | 'OR'): string {
  if (parts.length <= CHAIN_WIDTH) {
    return parts.join(` ${op} `);
  }
  const half = Math.ceil(parts.length / 2);
  return `(${chain(parts.slice(0, half), op)}) ${op} (${chain(parts.slice(half), op)})`;
}

/**
 * How `op` reads a JSON value: an ordered comparison as a number, an equality as its operand compares,
 * and a pattern or a null check as text.
 */
function jsonOperatorMode(op: QueryWhereFieldOp, value: unknown, scope: QuerySqlFnOptions): JsonAccessMode {
  if (ORDERED_OPS.has(op)) {
    return 'numeric';
  }
  return EQUALITY_OPS.has(op) ? jsonCompareMode(value, (operand) => operandMode(operand, scope)) : 'text';
}

/** The mode an operand asks for: a ref by its column's declared type, as an index over the path reads it; else its own. */
function operandMode(operand: unknown, scope: QuerySqlFnOptions): JsonAccessMode {
  if (!(operand instanceof ColumnRef)) {
    return literalMode(operand);
  }
  const key = operand[REF_KEY];
  return jsonTypeMode(getMeta(refOwner(operand[REF_ENTITY], key, scope)).fields[key]?.type);
}

/** `$group` aggregate operator to SQL function name, over ops `resolveAggregateOp` has already allowlisted. */
const AGGREGATE_FN: Readonly<Record<QueryAggregateOp, string>> = {
  $count: 'COUNT',
  $sum: 'SUM',
  $avg: 'AVG',
  $min: 'MIN',
  $max: 'MAX',
};

/** One relation subquery as its caller states it: what to select, and which of the rows to read. */
type RelationSubqueryRead = RelationAggregateProjection & Pick<AggregateCall, 'where'>;

/** ` FROM <rows> WHERE <narrowing>`: what a set-based trigger's body reads, as {@link TriggerRows} states it. */
export function fromRows(rows: TriggerRows): string {
  return ` FROM ${rows.from}${rows.where ? ` WHERE ${rows.where}` : ''}`;
}

/** The ANSI spellings, which an engine overrides where it differs. No ANSI function makes a UUID. */
export const ANSI_SQL_VALUES: SqlValues = {
  currentTimestamp: 'CURRENT_TIMESTAMP',
  currentDate: 'CURRENT_DATE',
  currentTime: 'CURRENT_TIME',
  uuid: undefined,
  uuidv7: undefined,
};

export abstract class AbstractSqlDialect extends VectorSqlDialect implements SqlQueryDialect {
  abstract override readonly dialectName: SqlDialectName;

  /** Itself, unless the engine is a fork running another's SQL, which is the only case that overrides. */
  get dialectFamily(): SqlDialectName {
    return this.dialectName;
  }

  abstract readonly escapeIdChar: '"' | '`';
  /**
   * The column type of a database-generated key: only the type, never the key itself, which the table
   * declares over its columns as one named constraint. SQLite is the exception: see
   * `SqlDialectFeatures.serialDeclaresPrimaryKey`.
   */
  abstract readonly autoIncrementSuffix: string;

  readonly beginTransactionCommand: string = 'BEGIN';
  readonly commitTransactionCommand: string = 'COMMIT';
  readonly rollbackTransactionCommand: string = 'ROLLBACK';

  /** The statement a savepoint command sends, `''` where the engine needs none. */
  savepointStatement(command: SavepointCommand, name: string): string {
    const statements: Record<SavepointCommand, string> = {
      open: `SAVEPOINT ${name}`,
      release: `RELEASE SAVEPOINT ${name}`,
      rollback: `ROLLBACK TO SAVEPOINT ${name}`,
    };
    return statements[command];
  }

  /**
   * How this engine declares a namespace, so a generated migration creates the schemas its tables
   * need before creating them. Only reached where {@link DialectFeatures.schemas} is on. MySQL and
   * MariaDB accept the same statement, where it means a database.
   */
  createSchemaSql(schema: string): string {
    return `CREATE SCHEMA IF NOT EXISTS ${this.escapeId(schema, true)}`;
  }

  readonly booleanLiteral: 'native' | 'integer' = 'native';

  readonly sqlValues: SqlValues = ANSI_SQL_VALUES;

  /** The most values one statement binds: a statement past it is refused, and a list the ORM builds is split. */
  abstract readonly maxBindValues: number;

  /** The most rows one `INSERT ... VALUES` takes, which a narrow row can reach before the bind budget. */
  readonly maxInsertRows: number = Infinity;

  /** Half the bind budget, the rest left to the statement around the list. */
  override keyListCapacity(keyCount: number): number {
    return Math.max(1, Math.floor(this.maxBindValues / 2 / keyCount));
  }

  /**
   * The most arguments one SQL function call takes. A variadic call past it, a wide relation row or JSON
   * update, is spread over nested calls. No cap binds unless a dialect declares one.
   */
  readonly maxFunctionArgs: number = Infinity;

  /** The statements opening a transaction, its modes inline in the `BEGIN` as the Postgres family takes them. */
  getBeginTransactionStatements(opts?: TransactionOptions): string[] {
    const modes = this.transactionModes(opts);
    return [modes ? `${this.beginTransactionCommand} ${modes}` : this.beginTransactionCommand];
  }

  /** A transaction's modes as the Postgres family spells them after `BEGIN` or `SET TRANSACTION`, `''` for none. */
  transactionModes({ isolationLevel, readOnly }: TransactionOptions = {}): string {
    const modes = [isolationLevel && `ISOLATION LEVEL ${isolationLevel.toUpperCase()}`, readOnly && 'READ ONLY'];
    return modes.filter((mode) => typeof mode === 'string').join(', ');
  }

  createContext(options: QueryContextOptions = {}): QueryContext {
    return new SqlQueryContext(this, [], undefined, options.inlineValues);
  }

  /** A statement as it is sent: the SQL `build` writes, or a `sql` renders, and the values it binds. */
  compile(build: QueryBuildFn | QuerySql): { sql: string; values: unknown[] } {
    const ctx = this.createContext();
    if (build instanceof QuerySql) {
      this.getRawValue(ctx, { value: build });
    } else {
      build(ctx);
    }
    return { sql: ctx.sql, values: ctx.values };
  }

  /**
   * The SQL `build` writes, as text to embed rather than appended to `ctx`. It binds into `ctx`'s own values
   * and aliases, so `$n` placeholders number against the whole statement.
   */
  protected buildFragment(ctx: QueryContext, build: QueryBuildFn): string {
    const fragmentCtx = ctx.createFragment();
    build(fragmentCtx);
    return fragmentCtx.sql;
  }

  /** A `sql()` rendered in place, an operand or a projected term: bound, the driver would get the object. */
  protected rawFragment(ctx: QueryContext, value: QuerySql, scope: QuerySqlFnOptions = {}): string {
    return this.buildFragment(ctx, (fragmentCtx) => this.getRawValue(fragmentCtx, { ...scope, value }));
  }

  /**
   * Each operand rendered on its own, keeping those that emitted SQL: an empty one leaves no dangling
   * separator, and the count of what emitted decides the parentheses.
   */
  protected renderOperands<T>(
    ctx: QueryContext,
    operands: readonly T[],
    render: (ctx: QueryContext, operand: T) => void,
  ): string[] {
    return operands
      .map((operand) => this.buildFragment(ctx, (fragmentCtx) => render(fragmentCtx, operand)))
      .filter((part) => part !== '');
  }

  /** `value` bound, or SQL rendered where it stands, in `scope` where a field is compared with it, so a ref names its column as the field is named. */
  addValue(ctx: QueryContext, value: unknown, scope?: QuerySqlFnOptions): string {
    if (value instanceof QuerySql) {
      return this.rawFragment(ctx, value, scope);
    }
    if (ctx.inlineValues) {
      return this.escape(this.normalizeValue(value));
    }
    ctx.values.push(this.normalizeValue(value));
    return this.placeholder(ctx.values.length);
  }

  /** When set, a `Date` binds as UTC text with this zone suffix (`''` for none). Unset, the driver gets the `Date`. */
  protected readonly dateZone?: string;

  /**
   * Converts a parameter value to what this engine's driver takes: a `Date` per {@link dateZone}, a boolean to
   * 1/0 on an engine with no boolean type, and anything else unchanged. A `bigint` passes as is, since every
   * driver here binds it exactly where a number would round past 2^53; a driver that refuses one (D1) overrides.
   * An array is refused: only an engine with an array type, which overrides, binds one.
   */
  normalizeValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      throw new UqlUsageError(
        `${this.engineName} has no array type to bind one into: write a list with sql.join(values), or filter a field with $in`,
      );
    }
    if (value instanceof Date && this.dateZone !== undefined) {
      return utcTimestamp(value, this.dateZone);
    }
    if (typeof value === 'boolean' && this.booleanLiteral !== 'native') {
      return value ? 1 : 0;
    }
    return value;
  }

  placeholder(_index: number): string {
    return '?';
  }

  /** `RETURNING <id column>` as {@link RETURNED_ID}, or nothing on a composite key, whose every column the payload already names. */
  returningId<E>(meta: EntityMeta<E>): string {
    const expression = this.returningIdExpression(meta);
    return expression ? `RETURNING ${expression}` : '';
  }

  /**
   * Whether a `write` of `meta`'s rows reports them as written: where the engine's `write` reports rows, and no trigger
   * or stamp can change the row after it, on an engine whose trigger cannot assign to its row.
   */
  reportsWrite<E>(meta: EntityMeta<E>, write: ReportedWrite): boolean {
    const { reportsWrites, triggers } = this.features;
    return reportsWrites.includes(write) && (triggers.assignsRow || !hasTriggers(meta));
  }

  /**
   * The `write` `render` appends, reporting the fields `returning` names of each row it writes, projected and read
   * as a read's are: the terms its rows answer under, none where it names none. `render` takes what goes between the
   * target and its rows; here nothing, as a ` RETURNING` follows the write. Refused where the engine's `write`
   * reports no rows, which `features.reportsWrites` says.
   */
  protected reportedWrite<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    returning: readonly FieldKey<E>[] | undefined,
    write: ReportedWrite,
    render: (afterTarget: string) => void,
  ): readonly SelectTerm[] {
    if (returning && !this.features.reportsWrites.includes(write)) {
      throw new UqlUsageError(`${this.engineName} reports no rows of a write's ${write}: read them back instead`);
    }
    render('');
    if (!returning) {
      return [];
    }
    const terms = this.selectTerms(ctx, entity, keySet(returning));
    ctx.append(` RETURNING ${this.termsSql(terms)}`);
    return terms;
  }

  /** What the returned row is read off, for an engine that names it: SQL Server's `INSERTED.`. */
  protected readonly returnedRowPrefix: string = '';

  /** `<id column> AS` {@link RETURNED_ID}, as a clause reporting an insert's id lists it. */
  protected returningIdExpression<E>(meta: EntityMeta<E>): string {
    const sole = soleId(meta);
    return sole
      ? `${this.returnedRowPrefix}${this.escapedColumnName(meta, sole.key)} ${this.escapeId(RETURNED_ID)}`
      : '';
  }

  search<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E> = {},
    opts: ReadOptions = {},
    joins = NO_JOINS,
    order?: readonly SortRef[],
  ): void {
    const meta = getMeta(entity);
    const prefix = this.resolveRelationAwarePrefix(this.resolveTableAlias(meta), meta, opts, q.$populate, joins);
    if (opts.prefix !== prefix) {
      opts = { ...opts, prefix };
    }
    this.where<E>(ctx, entity, this.rankedWhere(meta, q, prefix), opts);
    const sorted = order ? this.orderCarried(ctx, q, order) : this.sort<E>(ctx, entity, q, { prefix, joins });
    this.pager(ctx, q, sorted);
  }

  /**
   * A relation's rows ordered by the columns their sort terms were carried out in, where they are
   * paged: otherwise the aggregate reading them orders them, and sorting them first is wasted work.
   */
  private orderCarried(ctx: QueryContext, q: QueryPager, order: readonly SortRef[]): boolean {
    if (!order.length || (q.$limit === undefined && q.$skip === undefined)) {
      return false;
    }
    ctx.append(` ORDER BY ${order.map(({ ref, ...term }) => this.orderByTerm(ref, term)).join(', ')}`);
    return true;
  }

  /**
   * The columns a projection reads: each field under its key, a raw expression under its alias, and
   * `*` where nothing is left, or every field in a row crossing JSON, which answers only under keys. A
   * joined row keeps its key, every column of a composite past any subtraction: it is what tells a
   * matched row from no match.
   */
  selectTerms<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    select: QuerySelectValue<E> | undefined,
    opts: SelectOptions = {},
  ): SelectTerm[] {
    const meta = getMeta(entity);
    const selected = projectedKeys(meta, select, opts.json);
    const missingIds = opts.joined ? meta.ids.filter((key) => !selected.includes(key)) : [];
    const keys = missingIds.length ? [...missingIds, ...selected] : selected;
    if (!keys.length) {
      const decodes = definedEntries(meta.fields).flatMap(([key, field]): HydratableField[] => {
        const decode = this.readDecoder(meta, field);
        return decode ? [[key, decode]] : [];
      });
      return [{ sql: `${this.escapeId(opts.prefix, true, true)}*`, bare: true, decodes }];
    }
    return keys.map((key) =>
      key instanceof QuerySql
        ? { sql: this.rawFragment(ctx, key, { prefix: opts.prefix }), key: key[RAW_ALIAS] }
        : this.fieldTerm(ctx, meta, key, opts),
    );
  }

  /** One field's column, or the expression an inlined one stands for, as the projection reads it. */
  private fieldTerm<E>(ctx: QueryContext, meta: EntityMeta<E>, key: FieldKey<E>, opts: SelectOptions): SelectTerm {
    const field = fieldOf(meta, key);
    const decode = this.readDecoder(meta, field, opts.json);
    const inlined = this.inlinedOperand(ctx, meta, key, opts.prefix);
    if (inlined) {
      return { sql: opts.json ? this.carried(inlined, field) : inlined, key, decode };
    }
    const columnName = this.resolveColumnName(key, field);
    const column = this.escapeId(opts.prefix, true, true) + this.escapeId(columnName);
    const sql = opts.json ? this.carried(column, field) : this.selectFieldExpr(column, field);
    return { sql, key, bare: sql === column && columnName === key, decode };
  }

  /**
   * What follows `SELECT` before the projection. Empty everywhere but SQL Server, whose `FETCH` will
   * not take a zero and which spells "no rows" as `TOP (0)` instead.
   */
  protected selectModifier<E>(_q: Query<E>): string {
    return '';
  }

  /**
   * The expression a scalar field is read through in the statement's own rows, the plain column by
   * default. MariaDB reads a vector column back as hex, since selecting it raw yields its binary form.
   * A related row's column crosses JSON through {@link carriedFields} instead.
   */
  protected selectFieldExpr(escapedColumn: string, _field: FieldOptions): string {
    return escapedColumn;
  }

  /**
   * The `$text` full-text predicate, which every engine spells differently: `MATCH ... AGAINST`
   * (MySQL family), `TO_TSVECTOR @@ WEBSEARCH_TO_TSQUERY` (Postgres-wire), an FTS5 `MATCH` against
   * the table itself (SQLite). No portable form exists, so a dialect without one says so here rather
   * than inheriting another engine's syntax.
   */
  protected appendTextSearch<E>(
    _ctx: QueryContext,
    _meta: EntityMeta<E>,
    _search: QueryTextSearchOptions<E>,
    _prefix: string | undefined,
  ): void {
    throw new UqlUsageError(`${this.engineName} does not support $text full-text search`);
  }

  /**
   * A row's relevance to a `$text` search, what `$sort: { $text }` orders by. Where the fulltext index
   * weighs its columns, a match counts its column's weight, as MongoDB's `textScore` counts it: the score
   * over every column times the lightest weight, plus each heavier column's own times what it weighs more.
   */
  private appendTextRank<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    search: QueryTextSearchOptions<E>,
    prefix: string | undefined,
  ): void {
    const keys = textSearchFields(meta, search);
    const index = fulltextIndexOver(meta, keys);
    const weights = index && fulltextWeights(index);
    if (!weights) {
      this.appendTextScore(ctx, meta, search, keys, prefix);
      return;
    }
    const { lightest, extra } = textWeightSteps(weights);
    ctx.append(`(${lightest} * `);
    this.appendTextScore(ctx, meta, search, keys, prefix);
    keys.forEach((key, at) => {
      if (extra[at]) {
        ctx.append(` + ${extra[at]} * `);
        this.appendTextScore(ctx, meta, search, [key], prefix);
      }
    });
    ctx.append(')');
  }

  /**
   * How relevant the `keys` of a row are to a `$text` search, higher for a better match. Each engine that
   * searches scores too, so a dialect overrides this beside {@link appendTextSearch}.
   */
  protected appendTextScore<E>(
    _ctx: QueryContext,
    _meta: EntityMeta<E>,
    _search: QueryTextSearchOptions<E>,
    _keys: readonly string[],
    _prefix: string | undefined,
  ): void {
    throw new UqlUsageError(`${this.engineName} does not support $text full-text search`);
  }

  /** The columns a `$text` over `keys` reads, qualified by `prefix` where the statement joins, as any column is. */
  protected textColumns<E>(meta: EntityMeta<E>, keys: readonly string[], prefix: string | undefined): string[] {
    return keys.map((key) => this.columnWithPrefix(key, meta.fields[key], { prefix }));
  }

  /** Ranks by the root `$text` of `where`, which is looked up only once a `$sort` asks for it. */
  private textRanker<E>(
    meta: EntityMeta<E>,
    where: QueryWhere<E> | undefined,
    prefix: string | undefined,
  ): QueryBuildFn {
    return (ctx) => this.appendTextRank(ctx, meta, rankedTextSearch(where), prefix);
  }

  select<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    opts: ReadOptions = {},
    joins = NO_JOINS,
    totalAlias?: string,
  ): ReadProjection {
    const meta = getMeta(entity);
    const alias = opts.alias ?? this.resolveTableAlias(meta);
    const prefix = this.resolveRelationAwarePrefix(alias, meta, opts, q.$populate, joins);
    const terms = this.projection(ctx, entity, q, { prefix, json: opts.json }, joins);
    const carried = opts.carried ? this.carrySort(ctx, meta, q, { prefix, joins }) : undefined;
    const columns = carried ? [...terms, ...carried.columns] : [...terms];
    if (totalAlias) {
      columns.push({ sql: this.totalOverExpr, key: totalAlias });
    }
    ctx.append(q.$distinct ? 'SELECT DISTINCT ' : 'SELECT ');
    ctx.append(this.selectModifier(q));
    ctx.append(this.termsSql(columns));
    ctx.append(' FROM ');
    this.appendRows(ctx, meta, alias);
    ctx.append(this.lockHint(q));
    this.selectRelationJoins(ctx, meta, alias, joins);
    return { terms, order: carried?.order };
  }

  /**
   * Everything a read's rows answer under, in order: its own fields, each joined row's fields and to-many
   * relations under its path, its own to-many relations and `$count`, and each vector distance a `$sort`
   * projects.
   */
  protected projection<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    opts: SelectOptions,
    joins: QueryJoins,
  ): SelectTerm[] {
    const meta = getMeta(entity);
    const parent = opts.prefix ?? this.resolveTableAlias(meta);
    const distinct = !!q.$distinct;
    return [
      ...this.selectTerms(ctx, entity, q.$select, opts),
      ...this.selectJoinedRows(ctx, joins, opts.json, distinct),
      ...this.selectToManyRelations(ctx, meta, q.$populate, parent, distinct),
      ...this.selectRelationCounts(ctx, meta, q.$count, parent),
      ...this.selectSortProjections(ctx, meta, q, opts.prefix),
    ];
  }

  /** A projection's list of terms. */
  protected termsSql(terms: readonly SelectTerm[]): string {
    return terms.map((term) => this.termSql(term)).join(', ');
  }

  /** A term as a projection writes it, aliased unless its SQL already answers under its key. */
  private termSql({ sql, key, bare }: SelectTerm): string {
    return bare || key === undefined ? sql : `${sql} ${this.escapeId(key, true)}`;
  }

  /** What a `$sort` projects, each under the name it asked for: a vector's distance, the `$text` relevance. */
  private selectSortProjections<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    q: Query<E>,
    prefix: string | undefined,
  ): SelectTerm[] {
    const score = textSortOf(q.$sort)?.project;
    return Object.entries(q.$sort ?? {}).flatMap(([key, value]) =>
      isVectorSearch(value) && value.$project !== undefined
        ? [
            this.sortProjection(ctx, meta, value.$project, (fragmentCtx) =>
              this.appendVectorDistance(fragmentCtx, meta, key, value, prefix),
            ),
          ]
        : key === '$text' && score !== undefined
          ? [this.sortProjection(ctx, meta, score, this.textRanker(meta, q.$where, prefix))]
          : [],
    );
  }

  private sortProjection<E>(ctx: QueryContext, meta: EntityMeta<E>, alias: string, build: QueryBuildFn): SelectTerm {
    this.assertProjectable(meta, alias);
    return { sql: this.buildFragment(ctx, build), key: alias };
  }

  /**
   * A relation's sort terms carried out beside its rows as columns, for the aggregate reading them to
   * order by: a term that names a column of theirs already is ordered by that one.
   */
  private carrySort<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    q: Query<E>,
    opts: QuerySortOptions,
  ): { columns: SelectTerm[]; order: SortRef[] } {
    const columns: SelectTerm[] = [];
    const order = this.sortTerms(ctx, meta, q, opts).map(({ key, expr, output, ...term }) => {
      if (output) {
        return { ref: expr, ...term };
      }
      const column = relationSortColumn(key);
      columns.push({ sql: expr, key: column });
      return { ref: this.escapeId(column, true), ...term };
    });
    return { columns, order };
  }

  /**
   * The table as a statement writes it, each part escaped on its own rather than as one dotted
   * string taken apart again by {@link escapeId}.
   */
  escapedTableName<E>(meta: EntityMeta<E>): string {
    return this.escapeQualifiedId(this.resolveTableAlias(meta), this.resolveSchema(meta));
  }

  /**
   * A FROM or JOIN operand, appended where the statement reads it: the table, aliased once a schema qualifies it or
   * the read takes an alias of its own (see {@link resolveTableAlias}), or a plain view's query as a derived table,
   * so its source's filters and policies hold every read of it. See architecture/views.md.
   */
  appendRows<E>(ctx: QueryContext, meta: EntityMeta<E>, alias = this.resolveTableAlias(meta)): void {
    const view = queriedView(meta);
    if (!view) {
      const name = this.escapedTableName(meta);
      const aliased = !!this.resolveSchema(meta) || alias !== this.resolveTableAlias(meta);
      ctx.append(aliased ? `${name} ${this.escapeId(alias, true)}` : name);
      return;
    }
    ctx.append('(');
    this.appendViewQuery(ctx, meta, view);
    ctx.append(`) ${this.escapeId(alias, true)}`);
  }

  /**
   * A view's query under its own column names: the query names each column by its key, so a naming strategy renaming
   * one wraps it in a projection renaming them.
   */
  private appendViewQuery<E>(ctx: QueryContext, meta: EntityMeta<E>, view: ViewMeta): void {
    const terms = getKeys(meta.fields).map((key) => {
      const column = this.columnOf(meta, key);
      return { sql: this.escapeId(key), key: column, bare: key === column };
    });
    const wrapped = terms.some(({ bare }) => !bare);
    if (wrapped) {
      ctx.append(`SELECT ${this.termsSql(terms)} FROM (`);
    }
    if (view.kind === 'aggregate') {
      this.aggregate(ctx, view.from(), view.query);
    } else {
      this.find(ctx, view.from(), view.query);
    }
    if (wrapped) {
      ctx.append(`) ${this.escapeId(VIEW_ROWS_ALIAS, true)}`);
    }
  }

  /**
   * The statements bringing materialized view `entity`'s table to its query's rows, which a reader sees all at once:
   * its rows deleted, then its query's inserted, each built under no caller and past every policy, so the rows are
   * the same whoever refreshes. A migration fills a new one with them too. See architecture/views.md.
   */
  refreshView<E>(entity: AbstractType<E>): readonly QueryBuildFn[] {
    const meta = getMeta(entity);
    const view = materializedView(meta);
    const table = this.escapedTableName(meta);
    const columns = getKeys(meta.fields)
      .map((key) => this.escapedColumnName(meta, key))
      .join(', ');
    return [
      (ctx) => ctx.append(`DELETE FROM ${table}`),
      (ctx) =>
        underNoCaller(() => {
          ctx.append(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM (`);
          this.appendViewQuery(ctx, meta, view);
          ctx.append(`) ${this.escapeId(VIEW_ROWS_ALIAS, true)}`);
        }),
    ];
  }

  /**
   * Columns are qualified once anything else is in play: an alias of the read's own, a join, or a
   * relation being read.
   */
  private resolveRelationAwarePrefix<E>(
    tableName: string,
    meta: EntityMeta<E>,
    opts: ReadOptions,
    populate: QueryPopulate<E> | undefined,
    joins: QueryJoins,
  ): string | undefined {
    if (opts.alias) {
      return opts.alias;
    }
    return (opts.prefix ?? (opts.autoPrefix || joins.size > 0 || populatesRelations(meta, populate)))
      ? tableName
      : undefined;
  }

  /** Each joined row's columns and to-many relations under its path, which is what unflattens it. */
  protected selectJoinedRows(
    ctx: QueryContext,
    joins: QueryJoins,
    json: boolean | undefined,
    distinct: boolean,
  ): SelectTerm[] {
    const terms: SelectTerm[] = [];
    for (const join of joins.values()) {
      // A join `$sort` asked for adds no columns: it orders the rows, it does not widen them.
      if (!join.projected) continue;
      const opts = { prefix: join.alias, json, joined: true };
      const row = [
        ...this.selectTerms(ctx, join.entity, join.query.$select, opts),
        ...this.selectToManyRelations(ctx, join.meta, join.query.$populate, join.alias, distinct),
      ];
      const [idKey] = join.meta.ids;
      for (const term of row) {
        const key = relationTermKey(term);
        terms.push({
          sql: term.sql,
          decode: term.decode,
          rows: term.rows,
          key: `${join.path}.${key}`,
          joinedKey: key === idKey,
        });
      }
    }
    return terms;
  }

  protected selectRelationJoins<E>(ctx: QueryContext, meta: EntityMeta<E>, rootAlias: string, joins: QueryJoins): void {
    for (const join of joins.values()) {
      const joinAlias = this.escapeId(join.alias, true);
      const parentAlias = this.escapeId(join.parent ? join.parent.alias : rootAlias, true);

      ctx.append(` ${join.required ? 'INNER' : 'LEFT'} JOIN `);
      this.appendRows(ctx, join.meta, join.alias);
      ctx.append(' ON ');
      join.relation.references.forEach((reference, index) => {
        if (index > 0) ctx.append(' AND ');
        const foreign = this.escapedColumnName(join.meta, reference.foreign);
        // Two calls rather than one over a union: the parent is either another join's entity or the
        // queried one, and their metadata types have nothing in common.
        const local = this.escapeId(
          join.parent ? this.columnOf(join.parent.meta, reference.local) : this.columnOf(meta, reference.local),
        );
        ctx.append(`${joinAlias}.${foreign} = ${parentAlias}.${local}`);
      });

      // Unconditional, not gated by `join.query.$where`: a joined relation's own filters and
      // policies must apply even to a bare `$populate: { rel: true }`
      // with no explicit `$where` - and equally to a join `$sort` brought in on its own.
      // `where()` -> `renderWhere()` no-ops cleanly (appends nothing) when there is nothing to add.
      this.where(ctx, join.entity, join.query.$where ?? {}, { prefix: join.alias, clause: 'AND' });
    }
  }

  where<E>(ctx: QueryContext, entity: AbstractType<E>, where: QueryWhere<E> = {}, opts: QueryWhereOptions = {}): void {
    const meta = getMeta(entity);
    // Filters are applied once, here at the scope entry point; recursion uses `renderWhere`.
    this.renderWhere(ctx, entity, this.scopedWhere(meta, where, opts), opts);
  }

  /** Renders a `$where` tree without applying entity filters (used for same-scope group-operator recursion). */
  protected renderWhere<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    where: QueryWhere<E> = {},
    opts: QueryWhereOptions = {},
  ): void {
    const { clause = 'WHERE' } = opts;

    const whereKeys = getKeys(where);

    // Each key is an operand of the `AND` joining them; a lone key emits this fragment verbatim, so
    // it inherits this one's position instead.
    const childOperand = whereKeys.length > 1 || opts.operand || clause === 'AND';
    const childOpts = opts.operand === childOperand ? opts : { ...opts, operand: childOperand };

    const parts = this.renderOperands(ctx, whereKeys, (fragmentCtx, key) =>
      this.compare(fragmentCtx, entity, key, where[key], childOpts),
    );

    if (!parts.length) {
      return;
    }

    if (clause) {
      ctx.append(` ${clause} `);
    }

    // This fragment joins its own keys with `AND`, so appending it after one (a JOIN's `ON`) needs no
    // parentheses - but anything nested in it is still an operand, since that may be an `OR`.
    const body = parts.join(' AND ');
    ctx.append(parts.length > 1 && opts.operand ? `(${body})` : body);
  }

  compare<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: string,
    val: unknown,
    opts: QueryComparisonOptions = {},
  ): void {
    const meta = getMeta(entity);

    if ((key === '$exists' || key === '$nexists') && val instanceof QuerySql) {
      // The read's alias: the enclosing statement declares one, and Postgres forbids reaching past
      // it to the qualified name it aliased.
      const alias = opts.prefix ?? this.resolveTableAlias(meta);
      const subquery = this.rawFragment(ctx, val, { prefix: alias });
      ctx.append(`${key === '$exists' ? 'EXISTS' : 'NOT EXISTS'} (${subquery})`);
      return;
    }

    if (key === '$text') {
      this.assertTextSearchable(meta);
      this.appendTextSearch(ctx, meta, val as QueryTextSearchOptions<E>, opts.prefix);
      return;
    }

    if (isGroupOp(key)) {
      this.compareLogicalOperator(ctx, entity, key, val as QueryWhereArray<E>, opts);
      return;
    }

    // Detect JSONB dot-notation: 'column.path' where column is a registered JSON/JSONB field
    const jsonDot = this.resolveJsonDotPath(meta, key, opts);
    if (jsonDot) {
      ctx.append(this.jsonConditions(ctx, this.jsonPathTarget(jsonDot), val, { ...opts, entity }));
      return;
    }

    if (key.includes('.')) {
      throw new UqlUsageError(`path ${key} does not exist in ${meta.name}`);
    }

    const rel = meta.relations[key];
    if (rel) {
      const sizeVal = parseRelationSize(val);
      if (sizeVal !== undefined) {
        this.compareRelationSize(ctx, entity, key, sizeVal, rel, opts);
        return;
      }
      this.compareRelation(ctx, entity, key, val as QueryWhere<object>, rel, opts);
      return;
    }

    const condition = mapCompared(val, fieldCodecOf(meta, meta.fields[key])?.to);
    const parts = whereOperators(condition, 'unknown operator').map(([op, value]) =>
      this.fieldCondition(ctx, entity, key as FieldKey<E>, op, value, opts),
    );
    ctx.append(conjunction(parts));
  }

  protected compareLogicalOperator<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: QueryGroupOp,
    val: QueryWhereArray<E>,
    opts: QueryComparisonOptions,
  ): void {
    const { join, negate } = GROUP_OPS[key];
    const items = groupClauses(key, val);
    // With more than one item each is an operand of the operator joining them, so a compound item
    // parenthesizes itself and precedence never applies; a lone item is this group verbatim, so it
    // inherits the group's own position. A negation always makes its subject an operand.
    const childOperand = items.length > 1 || negate || opts.operand;

    const parts = this.renderOperands(ctx, items, (fragmentCtx, entry) => {
      // The same scope as the group, so every render option carries over: a trigger's `NEW.` included.
      if (entry instanceof QuerySql) {
        this.getRawValue(fragmentCtx, { ...opts, value: entry });
      } else {
        this.renderWhere(fragmentCtx, entity, entry, { ...opts, operand: childOperand, clause: false });
      }
    });

    if (!parts.length) {
      return;
    }

    const body = chain(parts, join === '$or' ? 'OR' : 'AND');
    const parenthesize = parts.length > 1 && (opts.operand || negate);
    ctx.append((negate ? 'NOT ' : '') + (parenthesize ? `(${body})` : body));
  }

  /** Memoizes {@link escapedColumnName}; see there for why it is per dialect instance. */
  private readonly escapedColumns = new WeakMap<FieldOptions, string>();

  /**
   * How the engine matches case-insensitively: `ilike` has the operator, `native` ignores case already
   * (SQLite, where folding in JS would break non-ASCII), and `fold` lowers both sides.
   */
  protected readonly caseInsensitiveMatch: 'ilike' | 'native' | 'fold' = 'fold';

  /**
   * A `$like`-family condition, or `undefined` when `op` is not one of them. Shared by columns and
   * JSON paths, and the only place a pattern is folded - always together with the column it is
   * compared against.
   */
  protected likeCondition(ctx: QueryContext, operand: string, op: QueryWhereFieldOp, val: unknown): string | undefined {
    const like = LIKE_OPS.get(op);
    if (!like) {
      return undefined;
    }
    const fold = like.insensitive && this.caseInsensitiveMatch === 'fold';
    const value = String(val);
    const ph = this.addValue(ctx, like.pattern(fold ? value.toLowerCase() : value));
    const matchOp = like.insensitive && this.caseInsensitiveMatch === 'ilike' ? 'ILIKE' : 'LIKE';
    // Stated on every engine, although only SQLite and SQL Server lack `\` as their default escape.
    return `${fold ? `LOWER(${operand})` : operand} ${matchOp} ${ph} ESCAPE ${this.escape('\\')}`;
  }

  /** What a column is read off: the qualifier already escaped, else the alias in scope escaped with its dot. */
  private qualifierOf(opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>): string {
    return opts.escapedPrefix ?? this.escapeId(opts.prefix, true, true);
  }

  /** Builds `prefix.column` from an already-resolved field, through the same memo writes use. */
  private columnWithPrefix(
    key: string,
    field: FieldOptions | undefined,
    opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>,
  ): string {
    return this.qualifierOf(opts) + this.escapedColumnOf(key, field);
  }

  /**
   * The SQL a field comparison reads its left-hand side from. An inlined field builds its expression
   * as text rather than appending it, so every operator gets a real operand to wrap - `LOWER(...)`,
   * `NOT (... <=> ...)` - instead of having to fall back to a form that takes none.
   */
  protected resolveOperandField<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: string,
    opts: QueryRenderOptions,
  ): string {
    const meta = getMeta(entity);
    const field = meta.fields[key];
    return this.inlinedOperand(ctx, meta, key, opts.prefix) ?? this.columnWithPrefix(key, field, opts);
  }

  /**
   * The expression an inlined computed field stands for, or nothing when the field is a real column. Every
   * clause names it by the expression, never the output alias, which exists only when it was selected; and
   * qualified even when nothing else is, since one opening a correlated subquery has the inner table in scope.
   */
  private inlinedOperand<E>(ctx: QueryContext, meta: EntityMeta<E>, key: string, prefix: string | undefined) {
    const field = meta.fields[key];
    return field && isInlinedExpression(field)
      ? this.rawFragment(ctx, columnRef(meta.entity, key), {
          prefix: prefix ?? this.resolveTableAlias(meta),
          entity: meta.entity,
        })
      : undefined;
  }

  /** {@link fieldCondition}, appended. */
  compareFieldOperator<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: FieldKey<E>,
    op: QueryWhereFieldOp,
    val: unknown,
    opts: QueryComparisonOptions = {},
  ): void {
    ctx.append(this.fieldCondition(ctx, entity, key, op, val, opts));
  }

  /** One operator of a field's condition. Both come from the query as data, so neither is trusted. */
  private fieldCondition<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: FieldKey<E>,
    op: QueryWhereFieldOp,
    val: unknown,
    opts: QueryComparisonOptions,
  ): string {
    if (op === '$not') {
      return `NOT (${this.buildFragment(ctx, (fragmentCtx) => this.compare(fragmentCtx, entity, key, val, opts))})`;
    }
    if (op === '$near') {
      return this.vectorNearCondition(ctx, getMeta(entity), key, val, opts.prefix);
    }
    const field = this.resolveOperandField(ctx, entity, key, opts);
    const scope = { ...opts, entity };
    const condition =
      this.operatorCondition(ctx, field, op, val, (value) => this.addValue(ctx, value, scope)) ??
      this.jsonArrayCondition(ctx, { base: field, path: '' }, op, val, scope);
    return orRefuse(condition, `unknown operator: ${op}`);
  }

  /**
   * `<operand> <op> <value>` for every operator that needs only its left-hand SQL, shared by a column, a
   * JSON path, a `HAVING` expression, a count and a distance; `undefined` for the rest. `bind` renders
   * each compared value, a plain placeholder unless a JSON path reads it otherwise. NULL compares as the
   * engine compares it: `<>`, `NOT IN` and `NOT` are unknown on a NULL, which SQL drops.
   */
  protected operatorCondition(
    ctx: QueryContext,
    operand: string,
    op: QueryWhereFieldOp,
    val: unknown,
    bind: (value: unknown) => string = (value) => this.addValue(ctx, value),
  ): string | undefined {
    const like = this.likeCondition(ctx, operand, op, val);
    if (like) {
      return like;
    }

    switch (op) {
      case '$eq':
      case '$ne':
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
      case '$between':
        return this.comparisonCondition(operand, op, val, bind);
      case '$regex':
        return this.regexCondition(operand, this.addValue(ctx, val));
      case '$in':
      case '$nin':
        return this.formatIn(ctx, operand, inOperands(op, val), op === '$nin', bind);
      case '$isNull':
        return operand + (val ? ' IS NULL' : ' IS NOT NULL');
      case '$isNotNull':
        return operand + (val ? ' IS NOT NULL' : ' IS NULL');
      default:
        return undefined;
    }
  }

  /** `<operand> <op> <value>` for a comparison a number takes: an equality, an ordered one or `$between`. */
  private comparisonCondition(
    operand: string,
    op: keyof QuerySizeComparisonOps,
    val: unknown,
    bind: (value: unknown) => string,
  ): string {
    switch (op) {
      case '$eq':
        return val === null ? `${operand} IS NULL` : `${operand} = ${bind(val)}`;
      case '$ne':
        return val === null ? `${operand} IS NOT NULL` : `${operand} <> ${bind(val)}`;
      case '$between': {
        const [min, max] = betweenBounds(val);
        return `${operand} BETWEEN ${bind(min)} AND ${bind(max)}`;
      }
      default:
        return `${operand} ${ORDERED_SYMBOLS[op]} ${bind(val)}`;
    }
  }

  /** `$all`, `$size` and `$elemMatch`, which read the JSON array at `slot`; `undefined` for the rest. */
  private jsonArrayCondition(
    ctx: QueryContext,
    slot: JsonSlot,
    op: QueryWhereFieldOp,
    val: unknown,
    scope: QuerySqlFnOptions,
  ): string | undefined {
    switch (op) {
      case '$all':
        return this.jsonAll(ctx, slot, val as readonly unknown[], scope);
      case '$size':
        return this.sizeCondition(
          ctx,
          (fragmentCtx) => fragmentCtx.append(this.jsonLength(slot)),
          val as number | QuerySizeComparisonOps,
        );
      case '$elemMatch':
        return this.jsonElemMatch(ctx, slot, val as Record<string, unknown>, scope);
      default:
        return undefined;
    }
  }

  /** A path of a JSON document, read the way each operator reads it. */
  private jsonPathTarget(slot: JsonSlot): JsonTarget {
    return { slot, read: (mode) => this.jsonPathExpr(slot.base, slot.path, mode) };
  }

  /** Every operator `target` is compared with, `AND`-joined. */
  private jsonConditions(ctx: QueryContext, target: JsonTarget, val: unknown, scope: QuerySqlFnOptions): string {
    return conjunction(
      whereOperators(val, 'unknown operator').map(([op, value]) => this.jsonCondition(ctx, target, op, value, scope)),
    );
  }

  private jsonCondition(
    ctx: QueryContext,
    target: JsonTarget,
    op: QueryWhereFieldOp,
    value: unknown,
    scope: QuerySqlFnOptions,
  ): string {
    if (op === '$not') {
      return `NOT (${this.jsonConditions(ctx, target, value, scope)})`;
    }
    const array = this.jsonArrayCondition(ctx, target.slot, op, value, scope);
    if (array !== undefined) {
      return array;
    }
    const mode = jsonOperatorMode(op, value, scope);
    const operand = target.read(mode);
    // Only a boolean compares as a JSON value, so the set holds two at most, and MySQL documents `IN()`
    // as unsupported on JSON values: the comparisons are spelled out.
    if (mode === 'json' && (op === '$in' || op === '$nin')) {
      const negate = op === '$nin';
      const comparisons = inOperands(op, value).map(
        (val) => `${operand} ${negate ? '<>' : '='} ${this.jsonOperand(ctx, val, mode, scope)}`,
      );
      return `(${comparisons.join(negate ? ' AND ' : ' OR ')})`;
    }
    const condition = this.operatorCondition(ctx, operand, op, value, (val) => this.jsonOperand(ctx, val, mode, scope));
    return orRefuse(condition, `unknown operator: ${op}`);
  }

  /**
   * An operand of a JSON comparison, read the way `mode` reads the path it is compared with. SQL in `json` mode
   * is a boolean column's ref, which no engine casts to JSON alike, so its value picks the JSON literal.
   */
  private jsonOperand(ctx: QueryContext, value: unknown, mode: JsonAccessMode, scope: QuerySqlFnOptions): string {
    if (value instanceof QuerySql) {
      const column = this.rawFragment(ctx, value, scope);
      if (mode !== 'json') {
        return mode === 'text' ? this.textOperand(column) : column;
      }
      const arms = [true, false].map((it) => `WHEN ${this.addValue(ctx, it)} THEN ${this.jsonScalarParam(ctx, it)}`);
      return `CASE ${column} ${arms.join(' ')} END`;
    }
    if (mode === 'json') {
      return this.jsonScalarParam(ctx, value);
    }
    const placeholder = this.addValue(ctx, value);
    return mode === 'numeric' ? this.numericCast(placeholder) : placeholder;
  }

  /** A column compared with a JSON path's text, as it compares: as it is, where the engine converts it. */
  protected textOperand(column: string): string {
    return column;
  }

  /** The JSON value at `slot`, as an array operator reads it. */
  protected jsonValue(slot: JsonSlot): string {
    return slot.path ? this.jsonPathExpr(slot.base, slot.path, 'json') : slot.base;
  }

  /**
   * `$all`: the JSON array at `slot` has an element holding each value, as Postgres's `@>` and MySQL's
   * `JSON_CONTAINS` read one: a scalar equal, an array each of its elements, an object each of its keys.
   * Plain JSON goes to {@link jsonContains}; an operator anywhere in it is matched element by element.
   */
  private jsonAll(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[], scope: QuerySqlFnOptions): string {
    return holdsOperator(values) ? this.jsonElemsHold(ctx, slot, values, scope) : this.jsonContains(ctx, slot, values);
  }

  /** `$all` over plain JSON, which an engine with containment of its own spells natively, for an index to serve. */
  protected jsonContains(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[]): string {
    return this.jsonElemsHold(ctx, slot, values, {});
  }

  /** One `EXISTS` per value, over the elements of the array at `slot`: a scalar equal, anything else held. */
  private jsonElemsHold(
    ctx: QueryContext,
    slot: JsonSlot,
    values: readonly unknown[],
    scope: QuerySqlFnOptions,
  ): string {
    const alias = ctx.claimAlias(JSON_ELEM_ALIAS);
    const from = this.jsonElemFrom(slot, alias);
    const element: JsonTarget = {
      slot: { base: this.jsonElemDoc(alias), path: '' },
      read: (mode) => this.jsonElemValue(slot, alias, mode),
    };
    const conditions = values.map((value) => {
      const holds =
        isPlainObject(value) || Array.isArray(value)
          ? this.jsonHolds(ctx, element, value, scope)
          : [this.jsonElemEquals(ctx, slot, alias, value)];
      return jsonElemExists(from, holds, this.jsonElemHint);
    });
    return conjunction(conditions);
  }

  /**
   * What the JSON `target` reads satisfies to hold `value`: an array each of its elements, an object each
   * of its keys as a path, and an operator map or a scalar compared as a path is.
   */
  private jsonHolds(ctx: QueryContext, target: JsonTarget, value: unknown, scope: QuerySqlFnOptions): string[] {
    if (Array.isArray(value)) {
      return [this.jsonAll(ctx, target.slot, value, scope)];
    }
    if (!isJsonObject(value)) {
      return [this.jsonConditions(ctx, target, value, scope)];
    }
    const { base, path } = target.slot;
    return Object.entries(value).flatMap(([key, item]) =>
      this.jsonHolds(ctx, this.jsonPathTarget({ base, path: path ? `${path}.${key}` : key }), item, scope),
    );
  }

  /** An element of the array at `slot` equal to `value`, both read as JSON. */
  protected jsonElemEquals(ctx: QueryContext, slot: JsonSlot, alias: string, value: unknown): string {
    return `${this.jsonElemValue(slot, alias, 'json')} = ${this.jsonScalarParam(ctx, value)}`;
  }

  /** The JSON array at `slot` contains at least one of `values`, each as `$all` reads it. */
  protected jsonAny(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[]): string {
    const anyOf = values.map((value) => this.jsonContains(ctx, slot, [value]));
    return `(${chain(anyOf, 'OR')})`;
  }

  /** How many elements the JSON array at `slot` has, which `$size` compares. */
  protected abstract jsonLength(slot: JsonSlot): string;

  /**
   * Whether the value at `slot` is a JSON array, which the array operators match and `$pull` changes, or an
   * object, which a dotted `$set` writes into.
   */
  protected abstract jsonIs(slot: JsonSlot, kind: JsonContainer): string;

  /** Whether `slot` holds nothing: no value, or a JSON null. */
  protected abstract jsonIsNull(slot: JsonSlot): string;

  /** The JSON array at `slot` as one row per element under `alias`, the `FROM` of an `EXISTS`. */
  protected abstract jsonElemFrom(slot: JsonSlot, alias: string): string;

  /** An exploded element as a JSON document, which its fields are paths into. */
  protected abstract jsonElemDoc(alias: string): string;

  /** An element of the array at `slot` itself, read the way `mode` reads a path: its document, or its root. */
  protected jsonElemValue(_slot: JsonSlot, alias: string, mode: JsonAccessMode): string {
    const doc = this.jsonElemDoc(alias);
    return mode === 'json' ? doc : this.jsonPathExpr(doc, '', mode);
  }

  /**
   * `$elemMatch`: an element holds `match`, as `$all` reads one value, its operators testing the element
   * itself. An element equal to one value, or to one of several, is containment whatever the operator
   * says, which compares by JSON type and is what an array index serves.
   */
  protected jsonElemMatch(
    ctx: QueryContext,
    slot: JsonSlot,
    match: Record<string, unknown>,
    scope: QuerySqlFnOptions,
  ): string {
    const keys = Object.keys(match);
    if (keys.some(isOperatorKey) && !keys.every(isOperatorKey)) {
      throw new UqlUsageError(`$elemMatch cannot mix operators with field names: ${keys.join(', ')}`);
    }
    const single = keys.length === 1;
    const { $eq: equal, $in: within } = match;
    if (single && isJsonScalar(equal)) {
      return this.jsonAll(ctx, slot, [equal], scope);
    }
    if (single && Array.isArray(within) && within.length > 0 && within.every(isJsonScalar)) {
      return this.jsonAny(ctx, slot, within);
    }
    return this.jsonAll(ctx, slot, [match], scope);
  }

  /** The optimizer hint a `$elemMatch` subquery opens with, where the engine plans one wrong without it. */
  protected readonly jsonElemHint: string = '';

  /**
   * A JSON-encoded bound parameter, cast to the dialect's JSON type. Only the positional-placeholder
   * dialects use this - PostgreSQL binds JSON through {@link PgLikeSqlDialect.jsonScalarParam} instead.
   */
  protected jsonScalarParam(ctx: QueryContext, value: unknown): string {
    if (value instanceof QuerySql) {
      return this.rawFragment(ctx, value);
    }
    return this.jsonCast(this.addValue(ctx, JSON.stringify(value)));
  }

  /** Appends the `ORDER BY`, reporting whether there was one - which {@link pager} needs on the
   * engines that refuse to page an unordered statement. */
  sort<E>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, opts: QuerySortOptions = {}): boolean {
    const terms = this.sortTerms(ctx, getMeta(entity), q, opts);
    if (terms.length) {
      ctx.append(` ORDER BY ${terms.map(({ expr, ...term }) => this.orderByTerm(expr, term)).join(', ')}`);
    }
    return terms.length > 0;
  }

  /**
   * The terms of an `ORDER BY`, collected before anything is appended so an unorderable key is reported
   * instead of half a clause, and because a vector distance is the primary ordering wherever it appears.
   */
  private sortTerms<E>(ctx: QueryContext, meta: EntityMeta<E>, q: Query<E>, opts: QuerySortOptions): SortTerm[] {
    if (!hasKeys(q.$sort)) {
      return [];
    }
    const vectors: SortTerm[] = [];
    const columns: SortTerm[] = [];
    const walk = { ...opts, distinct: q.$distinct, rankText: this.textRanker(meta, q.$where, opts.prefix) };
    this.collectSortTerms(ctx, meta, q.$sort, walk, vectors, columns);
    return [...vectors, ...columns];
  }

  /**
   * Walks `$sort` against the metadata of the entity each level addresses, rather than flattening it
   * to dotted strings and reading every key off the root: only that way does a related column resolve
   * through its own `.name()`, and only that way is `tax.category` the one alias the join
   * carries instead of two quoted identifiers.
   */
  private collectSortTerms<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    sort: QuerySortMap<E>,
    opts: SortWalk,
    vectors: SortTerm[],
    columns: SortTerm[],
    path = '',
    // Below the first level, the alias of the join the path walked to.
    prefix = opts.prefix,
  ): void {
    for (const [key, value] of Object.entries(sort)) {
      const relation = meta.relations[key];
      const keyPath = path ? `${path}.${key}` : key;
      if (key === '$text') {
        if (path) {
          throw new UqlUsageError(`$sort by $text is only supported on the queried entity, not on relation '${path}'`);
        }
        const { order, project } = textSortOf(sort)!;
        columns.push({
          key,
          ...this.projectedSortTerm(ctx, project, opts, opts.rankText),
          ...parseSortDirection(order),
        });
        continue;
      }
      if (relation) {
        const { aggregates, rest } = relationSortTerms(key, keyPath, value);
        for (const { spec, direction } of aggregates) {
          // A correlated subquery, not a join: a parent has many of these, so what is being ordered by is
          // one value over them, and `SELECT DISTINCT` cannot order by an expression it did not select.
          const name = `${keyPath}.${spec.field ?? '$count'}`;
          if (opts.distinct) {
            throw new UqlUsageError(`cannot $sort by '${name}' with $distinct: it is not a selected column`);
          }
          const expr = this.buildFragment(ctx, (fragmentCtx) =>
            this.appendRelationAggregate(fragmentCtx, meta.entity, spec, prefix ?? ''),
          );
          if (spec.search) {
            vectors.push({ key: name, expr, output: false });
          } else {
            columns.push({ key: keyPath, expr, ...parseSortDirection(direction), output: false });
          }
        }
        if (rest === undefined) {
          continue;
        }
        const { join, sort: relationSort } = resolveSortableJoin(
          relation,
          keyPath,
          rest,
          opts.joins ?? NO_JOINS,
          `cannot $sort by relation '${keyPath}': this statement joins no relations`,
        );
        // `SELECT DISTINCT` can only order by what it selected, on every engine here, so a join
        // brought in for the sort alone has nothing to order by. Populating it selects its columns.
        if (opts.distinct && !join.projected) {
          throw new UqlUsageError(
            `cannot $sort by relation '${keyPath}' with $distinct unless '${keyPath}' is populated: SELECT DISTINCT orders only by selected columns`,
          );
        }
        this.collectSortTerms(ctx, join.meta, relationSort, opts, vectors, columns, keyPath, join.alias);
        continue;
      }
      if (isVectorSearch(value)) {
        vectors.push({
          key: keyPath,
          ...this.projectedSortTerm(ctx, value.$project, opts, (fragmentCtx) =>
            this.appendVectorDistance(fragmentCtx, meta, key, value, prefix),
          ),
        });
        continue;
      }
      const order = parseSortDirection(value);
      // A JSON path can sort by more than one reading, each carried under a name of its own.
      this.sortColumns(ctx, meta, key, prefix).forEach((column, index) => {
        columns.push({ key: index ? `${keyPath}:${index}` : keyPath, ...column, ...order });
      });
    }
  }

  /** A term the SELECT list projects is ordered by its alias, not computed twice, where the alias is in reach. */
  private projectedSortTerm(
    ctx: QueryContext,
    project: string | undefined,
    opts: QuerySortOptions,
    compute: QueryBuildFn,
  ): Pick<SortTerm, 'expr' | 'output'> {
    return project !== undefined && !opts.unaliased
      ? { expr: this.escapeId(project), output: true }
      : { expr: this.buildFragment(ctx, compute), output: false };
  }

  /**
   * The `ORDER BY` operands for one key: a JSON path's in each of {@link jsonSortModes}. A key that is
   * not a field of `meta` - a `sql()` projection, a `$select` alias - is an output alias, which is never
   * table-qualified and needs no resolving.
   */
  private sortColumns<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    prefix: string | undefined,
  ): Pick<SortTerm, 'expr' | 'output'>[] {
    const field = meta.fields[key];
    if (field) {
      const expr = this.inlinedOperand(ctx, meta, key, prefix) ?? this.columnWithPrefix(key, field, { prefix });
      return [{ expr, output: false }];
    }
    const json = this.resolveJsonDotPath(meta, key, { prefix });
    if (!json) {
      return [{ expr: this.escapeId(key), output: true }];
    }
    return this.jsonSortModes.map((mode) => ({
      expr: this.jsonPathExpr(json.base, json.path, mode),
      output: false,
    }));
  }

  /**
   * How a JSON path is sorted by: as the JSON value, which the engine orders by type and a number by its
   * value. An engine that orders JSON as text reads a number first, then the text.
   */
  protected readonly jsonSortModes: readonly JsonAccessMode[] = ['json'];

  /** The `LIMIT` meaning all rows, for an engine that accepts an `OFFSET` only after a `LIMIT`. */
  protected readonly unboundedLimit?: string;

  /**
   * `LIMIT`/`OFFSET`. `sorted` says whether an `ORDER BY` was emitted just before, which
   * {@link MergeSqlDialect} needs: SQL Server refuses to page a statement that has none.
   */
  pager(ctx: QueryContext, opts: QueryPager, _sorted = false): void {
    // `!== undefined`, not truthiness: `$limit: 0` asks for no rows, where "unset" means every row.
    if (opts.$limit !== undefined) {
      ctx.append(` LIMIT ${assertNonNegativeInteger(opts.$limit, '$limit')}`);
    } else if (opts.$skip !== undefined && this.unboundedLimit) {
      ctx.append(` LIMIT ${this.unboundedLimit}`);
    }
    if (opts.$skip !== undefined) {
      ctx.append(` OFFSET ${assertNonNegativeInteger(opts.$skip, '$skip')}`);
    }
  }

  /** The engine's own refusal first, then what a lock over a join needs, which is SQL's alone. */
  override assertLockSupported<E>(entity: AbstractType<E>, q: Query<E>, joins?: QueryJoins): void {
    super.assertLockSupported(entity, q);
    const { rowLocks } = this.features;
    if (!rowLocks || rowLocks.of || !parseQueryLock(q.$lock)) {
      return;
    }
    joins ??= resolveQueryJoins(getMeta(entity), q);
    if (joins.size > 0) {
      throw new UqlUsageError(
        `${this.engineName} cannot narrow a row lock to one table, so $lock cannot be combined with a joined relation`,
      );
    }
  }

  /**
   * The lock as a hint on the table itself, which a `'tableHint'` dialect states instead of the
   * trailing clause {@link appendLock} emits. Empty everywhere else: `rowLocks.placement` is what
   * decides which end of the statement spells the lock, so the two can never both emit.
   */
  protected lockHint<E>(_q: Query<E>): string {
    return '';
  }

  /**
   * The trailing `FOR UPDATE`. Narrowing to the queried table is not a nicety once a relation is
   * joined: Postgres refuses a bare `FOR UPDATE` over the nullable side of an outer join outright,
   * and the other engines quietly widen the lock to the joined rows.
   */
  protected appendLock<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    joins = NO_JOINS,
    alias?: string,
  ): void {
    const wait = parseQueryLock(q.$lock);
    if (!wait) {
      return;
    }
    this.assertLockSupported(entity, q, joins);
    const { rowLocks } = this.features;
    if (rowLocks && rowLocks.placement === 'tableHint') {
      return;
    }
    const meta = getMeta(entity);
    // `OF` names the alias in the FROM, never the schema-qualified path it was aliased from.
    const target = joins.size > 0 ? ` OF ${this.escapeId(alias ?? this.resolveTableAlias(meta), true)}` : '';
    const suffix = wait === 'skip' ? ' SKIP LOCKED' : wait === 'nowait' ? ' NOWAIT' : '';
    ctx.append(` FOR UPDATE${target}${suffix}`);
  }

  /**
   * `COUNT(*)` over the filter, or over the rows a page settles. The clauses are read off `q` one by one:
   * `/http` hands it over untyped, and a smuggled `$sort` changes no count.
   */
  count<E>(ctx: QueryContext, entity: AbstractType<E>, q: QueryPage<E>, opts?: QueryRenderOptions): void {
    const { $where, $skip, $limit } = q;
    if ($skip === undefined && $limit === undefined) {
      this.select<E>(ctx, entity, { $select: [sql`COUNT(*)`.as(AGGREGATE_VALUE_ALIAS)] });
      this.search(ctx, entity, { $where }, opts);
      return;
    }
    const page = idOnlyQuery(getMeta(entity), { $where, $skip, $limit });
    this.countRows(ctx, () => this.find(ctx, entity, page, opts));
  }

  /**
   * How many rows a `$distinct` read returns: the deduplication runs after `COUNT(*)` and a window
   * alike, so the deduplicated set is counted as a derived table, never paged.
   */
  countDistinct<E>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, opts?: QueryRenderOptions): void {
    const read = this.readOptions(ctx, getMeta(entity), opts);
    this.countRows(ctx, () => {
      this.select(ctx, entity, q, read);
      this.search(ctx, entity, { $where: q.$where }, read);
    });
  }

  /** `SELECT COUNT(*)` over the rows `rows` appends, as a derived table. */
  private countRows(ctx: QueryContext, rows: () => void): void {
    ctx.append(`SELECT COUNT(*) ${this.escapeId(AGGREGATE_VALUE_ALIAS, true)} FROM (`);
    rows();
    ctx.append(`) ${this.escapeId(ROWS_ALIAS, true)}`);
  }

  /**
   * The statistic the engine already keeps, as a `count` column. Overridden by the dialects that
   * keep one; the rest throw, because falling back to `COUNT(*)` would run exactly the scan the
   * caller reached for this to avoid, and only say so by taking a long time.
   */
  estimatedCount<E>(_ctx: QueryContext, _entity: AbstractType<E>): void {
    throw new UqlUsageError(`${this.engineName} does not support estimatedCount`);
  }
  aggregate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryAggregate<E>,
    opts: QueryRenderOptions = {},
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const entries = parseGroupMap(q.$group, q.$select);
    if (!entries.length) {
      throw new UqlUsageError('aggregate requires at least one $group column or $select function');
    }
    const alias = this.readOptions(ctx, meta).alias ?? this.resolveTableAlias(meta);
    const { joins, where } = resolveGroupJoins(meta, q, (path) => ctx.claimAlias(path));
    const prefix = joins.size ? alias : undefined;
    const reads = entries.map((entry) => ({ entry, value: this.aggregateValue(ctx, entity, entry, joins, prefix) }));
    // Only bare columns are read inline: SQL Server refuses a subquery inside an aggregate or a
    // `GROUP BY`, and a filter's bound values would repeat in `HAVING`. A derived table answers by alias.
    const derived = reads.some(({ value }) => !value.bare);
    const named = (sql: string, alias: string) =>
      sql === this.escapeId(alias) ? sql : `${sql} ${this.escapeId(alias)}`;
    const groupKeys: string[] = [];
    const selectParts: string[] = [];
    // Every column the statement emits, mapped to the SQL that references it. `$having` and `$sort`
    // may name these and nothing else, so one map answers both "is this legal?" and "what do I
    // emit for it?".
    const emittedColumns: Record<string, string> = {};
    const decodes: HydratableField[] = [];
    const codecs = aggregateCodecs(meta, joins, entries);

    for (const { entry, value } of reads) {
      const column = derived ? this.escapeId(entry.alias) : value.sql;
      const expr =
        entry.kind === 'key' ? column : this.aggregateFn(entry.op, value.sql === '*' ? '*' : column, entry.distinct);
      if (entry.kind === 'key') {
        groupKeys.push(expr);
      }
      emittedColumns[entry.alias] = expr;
      selectParts.push(named(expr, entry.alias));
      const decode = composeDecoder(this.groupEntryKind(meta, joins, entry), codecs.get(entry.alias));
      if (decode) {
        decodes.push([entry.alias, decode]);
      }
    }

    const columns = reads.flatMap(({ entry, value }) => (value.sql === '*' ? [] : [named(value.sql, entry.alias)]));
    ctx.append(`SELECT ${selectParts.join(', ')} FROM ${derived ? `(SELECT ${columns.join(', ')} FROM ` : ''}`);
    this.appendRows(ctx, meta, alias);
    this.selectRelationJoins(ctx, meta, alias, joins);
    this.where<E>(ctx, entity, where, { ...opts, prefix });
    if (derived) {
      ctx.append(`) ${this.escapeId(ROWS_ALIAS, true)}`);
    }

    if (groupKeys.length) {
      ctx.append(` GROUP BY ${groupKeys.join(', ')}`);
    }

    this.having(ctx, q.$having ?? {}, emittedColumns, codecs);

    const sorted = this.aggregateSort(ctx, q.$sort, emittedColumns);
    this.pager(ctx, q, sorted);
    return [{ sql: selectParts.join(', '), decodes }];
  }

  /**
   * What one entry reads: a grouped field, through the join its path passes, or an aggregate's argument,
   * narrowed by its own `$where` to `CASE WHEN … THEN … END`. Bare where it is a column or `'*'`.
   */
  private aggregateValue<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entry: ParsedGroupEntry<E>,
    joins: QueryJoins,
    prefix: string | undefined,
  ): AggregateValue {
    if (entry.kind === 'key') {
      const { key, join } = groupPathField(joins, entry.path);
      return join
        ? this.aggregateOperand(ctx, join.entity, key, join.alias)
        : this.aggregateOperand(ctx, entity, key, prefix);
    }
    const arg = entry.field === undefined ? undefined : this.aggregateOperand(ctx, entity, entry.field, prefix);
    const { where } = entry;
    const condition =
      where &&
      this.buildFragment(ctx, (fragment) => this.renderWhere(fragment, entity, where, { clause: false, prefix }));
    if (!condition) {
      return arg ?? { sql: '*', bare: true };
    }
    return { sql: `CASE WHEN ${condition} THEN ${arg?.sql ?? '1'} END`, bare: false };
  }

  /** A field as an aggregate reads it: its column, or the expression an inlined one stands for. */
  private aggregateOperand<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: string,
    prefix: string | undefined,
  ): AggregateValue {
    const meta = getMeta(entity);
    const field = meta.fields[key];
    const inlined = this.inlinedOperand(ctx, meta, key, prefix);
    return { sql: inlined ?? this.columnWithPrefix(key, field, { prefix }), bare: !inlined };
  }

  /**
   * ORDER BY for aggregate queries - handles both entity-field and alias references. A grouped
   * statement has no joins to address, so a relation key is rejected rather than emitted as an alias
   * nothing defines.
   */
  private aggregateSort(
    ctx: QueryContext,
    sort: QuerySortMap<object> | undefined,
    emittedColumns: Record<string, string>,
  ): boolean {
    if (!hasKeys(sort)) return false;

    ctx.append(' ORDER BY ');
    Object.entries(sort).forEach(([key, dir], index) => {
      if (index > 0) ctx.append(', ');
      ctx.append(this.orderByTerm(this.aggregateRef(emittedColumns, key, '$sort'), parseSortDirection(dir)));
    });
    return true;
  }

  /** The SQL referencing one of an aggregate's emitted columns, rejecting any other name. */
  private aggregateRef(emittedColumns: Record<string, string>, key: string, clause: string): string {
    return emittedColumns[key] ?? throwUnknownAggregateColumn(key, clause);
  }

  protected having(
    ctx: QueryContext,
    having: QueryHavingMap,
    emittedColumns: Record<string, string>,
    codecs: ReadonlyMap<string, FieldCodec>,
  ): void {
    assertNoUndefined(having, '$having');
    const entries = Object.entries(having);
    if (!entries.length) return;

    ctx.append(' HAVING ');
    entries.forEach(([alias, condition], index) => {
      if (index > 0) ctx.append(' AND ');
      // A HAVING may only name a column the statement emits. Falling back to the bare key produced
      // `HAVING "status" = ?` over an ungrouped column, which every engine rejects.
      const compared = mapCompared(condition, codecs.get(alias)?.to);
      this.havingCondition(ctx, this.aggregateRef(emittedColumns, alias, '$having'), compared);
    });
  }

  /**
   * One `ORDER BY` term. A placement the engine has no `NULLS FIRST/LAST` for becomes a term of its
   * own in front of it, which is why one is only ever emitted where the caller asked for it: no index
   * serves an expression.
   */
  protected orderByTerm(expr: string, { desc, nulls }: SortOrder): string {
    const direction = desc ? ' DESC' : '';
    if (!nulls) {
      return expr + direction;
    }
    const first = nulls === 'first';
    if (this.features.nullsOrdering === 'clause') {
      return `${expr}${direction} NULLS ${first ? 'FIRST' : 'LAST'}`;
    }
    return `${this.predicateValue(`${expr} IS ${first ? 'NOT NULL' : 'NULL'}`)}, ${expr}${direction}`;
  }

  /** A predicate read as a value, to select or order by: the predicate itself, where booleans are values. */
  protected predicateValue(predicate: string): string {
    return predicate;
  }

  /** Every operator of one `HAVING` condition, `AND`-joined. */
  protected havingCondition(ctx: QueryContext, expr: string, condition: unknown): void {
    const refusal = 'unsupported HAVING operator';
    const parts = whereOperators(condition, refusal).map(([op, value]) =>
      orRefuse(this.operatorCondition(ctx, expr, op, value), `${refusal}: ${op}`),
    );
    ctx.append(parts.join(' AND '));
  }

  /**
   * How many rows the filter matched, on every row of the page. A window function runs before
   * LIMIT/OFFSET, so what it counts is the whole match rather than the page cut out of it.
   */
  protected readonly totalOverExpr = 'COUNT(*) OVER ()';

  /** A read, answering with the terms its rows answer under, which say how each reads back. */
  find<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E> = {},
    opts?: QueryRenderOptions,
    totalAlias?: string,
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const read = this.readOptions(ctx, meta, opts);
    // The one statement that can join, so the one that resolves the join set; everything else renders
    // against `NO_JOINS` and rejects a `$sort` that would need one. The joins claim their aliases after
    // the table's own.
    return this.read(
      ctx,
      entity,
      q,
      read,
      resolveQueryJoins(meta, q, (path) => ctx.claimAlias(path)),
      totalAlias,
    ).terms;
  }

  /**
   * A read's whole statement. The lock is appended here rather than in `search`, which `count`,
   * `update` and `delete` share: it belongs to a SELECT alone, and every engine spells it last.
   */
  protected read<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    opts: ReadOptions,
    joins: QueryJoins,
    totalAlias?: string,
  ): ReadProjection {
    const projection = this.select(ctx, entity, q, opts, joins, totalAlias);
    this.search(ctx, entity, q, opts, joins, projection.order);
    this.appendLock(ctx, entity, q, joins, opts.alias);
    return projection;
  }

  /**
   * `opts` with the alias the read's table claims: its own name, which needs no alias written, unless
   * another table of the statement took it first.
   */
  private readOptions<E>(ctx: QueryContext, meta: EntityMeta<E>, opts: QueryRenderOptions = {}): ReadOptions {
    const name = this.resolveTableAlias(meta);
    const alias = ctx.claimAlias(name);
    return alias === name ? opts : { ...opts, alias };
  }

  /**
   * The clause that returns an insert's ids. It is `''` on an engine whose
   * statement cannot return them, and on a composite key, which has no id to ask for.
   */
  protected insertedIdReturning<E>(meta: EntityMeta<E>): string {
    return this.insertIdSource === 'returning' ? this.returningId(meta) : '';
  }

  /**
   * An insert of `payload` reporting each row's id, or the fields `returning` names, as its write reports
   * them: the terms it answers under, none for the id alone.
   */
  insert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    if (returning) {
      return this.reportedWrite(ctx, entity, returning, 'insert', (afterTarget) =>
        this.appendInsertValues(ctx, entity, payload, afterTarget),
      );
    }
    const idReturning = this.insertedIdReturning(getMeta(entity));
    if (idReturning && this.returningPosition === 'afterTarget') {
      this.appendInsertValues(ctx, entity, payload, idReturning);
      return [];
    }
    this.appendInsertValues(ctx, entity, payload);
    if (idReturning) {
      ctx.append(` ${idReturning}`);
    }
    return [];
  }

  /**
   * What a text search matches and a fulltext index covers, which have to agree for the index to serve the
   * search: the columns themselves, where the engine indexes them as they are (MySQL's `MATCH (a, b)`).
   */
  textSearchTarget(columns: readonly string[], _config?: string): string {
    return columns.join(', ');
  }

  /** Where an insert's id clause goes: `RETURNING` at the end, or SQL Server's `OUTPUT` before `VALUES`. */
  readonly returningPosition: 'suffix' | 'afterTarget' = 'suffix';

  /** How an insert writes a row with no column to name, every one its default: a single row. */
  protected readonly emptyRowValues: string = 'DEFAULT VALUES';

  /**
   * `INSERT INTO ... VALUES (...)`, or the engine's spelling of a row naming no column, and nothing more. The upsert
   * builders extend this rather than {@link insert}: their own clause has to come before the `RETURNING`.
   */
  protected appendInsertValues<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    /** Spliced between the target and its rows; see {@link returningPosition}. */
    afterTarget = '',
  ): void {
    const shape = this.insertShape(entity, payload);
    const target = `INSERT INTO ${this.escapedTableName(getMeta(entity))}`;
    const returning = afterTarget ? ` ${afterTarget}` : '';
    if (shape.columns.length) {
      ctx.append(`${target} (${shape.columns.join(', ')})${returning} VALUES `);
      this.appendValueRows(ctx, shape);
      return;
    }
    if (shape.payloads.length > 1) {
      throw new UqlUsageError('a row with nothing to write is inserted in a statement of its own');
    }
    ctx.append(`${target}${returning} ${this.emptyRowValues}`);
  }

  /** The columns an insert writes and the rows it writes, resolved once, and shared with a `MERGE`'s row source. */
  protected insertShape<E>(entity: AbstractType<E>, payload: EntityWrite<E> | EntityWrite<E>[]): InsertShape<E> {
    const meta = getMeta(entity);
    const payloads = fillOnFields(meta, payload, 'onInsert');
    const keys = getInsertFieldKeys(meta, payloads);

    // Resolve each key's field and escaped column once, then index into them: re-reading
    // `meta.fields[key]` per record cost 40 redundant lookups on a 10-row, 4-column insert.
    const width = keys.length;
    const fields: (FieldMeta | undefined)[] = new Array(width);
    const columns: string[] = new Array(width);
    const kinds: PersistKind[] = new Array(width);
    const codecs: (FieldCodec | undefined)[] = new Array(width);
    for (let i = 0; i < width; i++) {
      const key = keys[i];
      const field = meta.fields[key];
      fields[i] = field;
      columns[i] = this.escapedColumnName(meta, key);
      kinds[i] = this.persistKind(field);
      codecs[i] = codecOf(field);
    }
    return { meta, payloads, keys, fields, columns, kinds, codecs };
  }

  /** `(a, b), (c, d)` - the row constructor an INSERT and a MERGE source both write. */
  protected appendValueRows<E>(ctx: QueryContext, { payloads, keys, fields, kinds, codecs }: InsertShape<E>): void {
    const width = keys.length;
    for (let r = 0; r < payloads.length; r++) {
      ctx.append(r > 0 ? '), (' : '(');
      const record = payloads[r];
      for (let i = 0; i < width; i++) {
        if (i > 0) {
          ctx.append(', ');
        }
        const raw = record[keys[i]];
        if (raw === undefined) {
          this.appendDefaultInsertValue(ctx, fields[i]);
          continue;
        }
        const codec = codecs[i];
        const value = codec ? codec.to(raw) : raw;
        if (kinds[i] === 'plain') {
          // The overwhelmingly common case in a bulk insert, so it binds without a dispatch.
          ctx.addValue(value);
        } else {
          this.writePersistableValue(ctx, kinds[i], fields[i], value);
        }
      }
    }
    ctx.append(')');
  }

  /**
   * Emit the value for a column a payload record does not provide (the column list is the union
   * across all records). `DEFAULT` delegates to the database default; SQLite overrides this since
   * it does not support the `DEFAULT` keyword inside `VALUES`.
   */
  protected appendDefaultInsertValue(ctx: QueryContext, _field: FieldMeta | undefined): void {
    ctx.append('DEFAULT');
  }

  update<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    payload: UpdatePayload<E>,
    opts?: QueryRenderOptions,
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    return this.reportedWrite(ctx, entity, returning, 'update', (afterTarget) => {
      ctx.append(`UPDATE ${this.escapedTableName(meta)} SET `);
      this.appendAssignments(ctx, meta, this.assigning(meta, this.updateEntries(meta, payload)));
      ctx.append(afterTarget && ` ${afterTarget}`);
      this.search(ctx, entity, q, opts);
    });
  }

  /** What an update assigns: the payload's fields, the `onUpdate` fills `scope` can write included. */
  private updateEntries<E>(
    meta: EntityMeta<E>,
    payload: UpdatePayload<E>,
    scope: WriteScope = 'statement',
  ): [string, unknown][] {
    const [filled] = fillOnFields(meta, payload, 'onUpdate', scope);
    return filterFieldKeys(meta, filled, 'onUpdate').map((key) => [key, filled[key]]);
  }

  /**
   * `entries`, or for none a column set to itself: an update writing no column still updates, so its stamps and
   * triggers fire. One of `preferred` first, then a key; the generated key last, which SQL Server refuses to set.
   */
  protected assigning<E>(
    meta: EntityMeta<E>,
    entries: [string, unknown][],
    preferred: readonly FieldKey<E>[] = [],
  ): [string, unknown][] {
    if (entries.length) {
      return entries;
    }
    const generated = generatedKeyOf(meta);
    const columns = [...preferred, ...meta.ids, ...fieldKeys(meta, (field) => !isDatabaseWritten(field))];
    const key = columns.find((column) => column !== generated) ?? columns[0];
    return [[key, columnRef(meta.entity, key)]];
  }

  /**
   * A `SET` list, each assignment reading its column as `qualifier` names it, which an upsert sets: `MERGE`'s
   * source and MySQL's new row share the table's column names.
   */
  private appendAssignments<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
    qualifier = '',
    guard?: QueryBuildFn,
  ): void {
    entries.forEach(([key, value], i) => {
      if (i > 0) {
        ctx.append(', ');
      }
      this.appendAssignment(ctx, meta, key, value, qualifier, guard);
    });
  }

  /**
   * `col = value`, a JSON operator or a `$inc`/`$mul` spelled as the engine's. What reads the table, the operators
   * and the refs in SQL alike, reads it through `qualifier`. With a `guard`, the column takes the value only where
   * that condition holds, and keeps its own elsewhere.
   */
  private appendAssignment<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    value: unknown,
    qualifier = '',
    guard?: QueryBuildFn,
  ): void {
    const escapedCol = this.escapedColumnName(meta, key);
    ctx.append(`${escapedCol} = `);
    if (!guard) {
      this.appendAssignedValue(ctx, meta, key, value, qualifier);
      return;
    }
    ctx.append('CASE WHEN ');
    guard(ctx);
    ctx.append(' THEN ');
    this.appendAssignedValue(ctx, meta, key, value, qualifier);
    ctx.append(` ELSE ${qualifier}${escapedCol} END`);
  }

  /** What {@link appendAssignment} sets its column to. */
  private appendAssignedValue<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    value: unknown,
    qualifier: string,
  ): void {
    const field = meta.fields[key];
    const current = `${qualifier}${this.escapedColumnName(meta, key)}`;
    if (isJsonUpdateOp(value)) {
      ctx.append(this.jsonUpdate(ctx, value, field, current));
    } else if (isFieldUpdateOp(value)) {
      const [op, operand] = fieldUpdateOf(key, value);
      ctx.append(`COALESCE(${current}, 0) ${SQL_ARITHMETIC[op]} `);
      if (operand instanceof QuerySql) {
        ctx.append('(');
        this.getRawValue(ctx, { value: operand, escapedPrefix: qualifier });
        ctx.append(')');
      } else {
        ctx.addValue(operand);
      }
    } else if (value instanceof QuerySql) {
      this.getRawValue(ctx, { value, escapedPrefix: qualifier });
    } else {
      this.formatPersistableValue(ctx, field, value);
    }
  }

  /**
   * A write in a trigger's body. Only the columns it names, none filled in JavaScript - that would bake
   * one value into the trigger - no id read back, and no entity filter, which a request resolves and a
   * trigger has none of. `rows` are what a set-based engine's body reads, narrowed to the ones it fires for.
   */
  triggerWrite(ctx: QueryContext, write: TriggerWrite, rows?: TriggerRows): void {
    if (write.kind === 'refuse') {
      ctx.append(this.refusal(this.escape(write.message), rows, write.sqlState));
      return;
    }
    const meta = getMeta(write.entity);
    const table = this.escapedTableName(meta);
    if (write.kind === 'insert' || write.kind === 'upsert') {
      const [row] = fillOnFields<object, Record<string, unknown>>(meta, { ...write.row }, 'onInsert', 'trigger');
      const unfilled = definedEntries(meta.fields)
        .filter(([key, field]) => row[key] === undefined && lacksValueOnInsert(field))
        .map(([key]) => key);
      if (unfilled.length) {
        throw new UqlUsageError(
          `a trigger's insert into '${meta.name}' leaves out ${unfilled.map((key) => `'${key}'`).join(', ')}, ` +
            'required with no default and no onInsert a trigger can write, a value or SQL: name it, or give it a default',
        );
      }
      const entries = this.writtenEntries(meta, row);
      if (write.kind === 'insert') {
        this.appendTriggerInsert(ctx, meta, entries, rows);
        ctx.append(';');
        return;
      }
      const { q } = write;
      const assigned = this.conflictEntries(meta, q, write.row, 'trigger');
      this.refuseAccumulating(meta, assigned, rows);
      const found = this.foundRowUpdate(ctx, write.entity, assigned, q.$where);
      this.appendTriggerUpsert(ctx, meta, q.$conflict, entries, found, rows);
      return;
    }
    assertWhere(meta, write.where);
    assertNoUndefined(write.where, `the $where of a trigger's ${write.kind} over '${meta.name}'`);
    if (!namesRows(write.where)) {
      throw new UqlUsageError(
        `a trigger's ${write.kind} over '${meta.name}' names no rows, so it would address every one`,
      );
    }
    if (write.kind === 'update') {
      const entries = this.assigning(meta, this.triggerUpdateEntries(meta, write.set));
      this.refuseAccumulating(meta, entries, rows);
      ctx.append(`UPDATE ${table} SET `);
      this.appendAssignments(ctx, meta, entries);
    } else {
      ctx.append(`DELETE FROM ${table}`);
    }
    if (rows) {
      ctx.append(` FROM ${rows.from}`);
    }
    const narrowed = rows?.where;
    const where = narrowed ? { $and: [write.where, sql(() => narrowed)] } : write.where;
    // Qualified by the table: on a set-based engine `inserted` holds the same column names.
    this.renderWhere(ctx, write.entity, where, { escapedPrefix: `${table}.` });
    ctx.append(';');
  }

  /** `$inc`, `$mul` and `$push` refused where the body reads a set, which applies each once for the statement. */
  private refuseAccumulating<E>(meta: EntityMeta<E>, entries: readonly [string, unknown][], rows?: TriggerRows): void {
    const accumulating = rows && entries.find(([, value]) => accumulates(value));
    if (accumulating) {
      throw new UqlUsageError(
        `'${meta.name}.${accumulating[0]}' cannot accumulate per row in a trigger fired once per statement, ` +
          'which applies $inc, $mul and $push once',
      );
    }
  }

  /** A trigger's insert, unterminated: its values, or a `SELECT` of them off the set a set-based engine hands it. */
  protected appendTriggerInsert<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
    rows?: TriggerRows,
  ): void {
    const columns = entries.map(([key]) => this.escapedColumnName(meta, key)).join(', ');
    ctx.append(`INSERT INTO ${this.escapedTableName(meta)} (${columns}) ${rows ? 'SELECT ' : 'VALUES ('}`);
    this.appendTriggerValues(ctx, meta, entries);
    ctx.append(rows ? fromRows(rows) : ')');
  }

  /** The values a trigger writes, a literal or SQL each, the rows' refs most often. */
  protected appendTriggerValues<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
  ): void {
    entries.forEach(([key, value], i) => {
      if (i > 0) {
        ctx.append(', ');
      }
      this.formatPersistableValue(ctx, meta.fields[key], value);
    });
  }

  /** A trigger's upsert: its insert, then what a conflicting row takes, `found`, or nothing where it assigns none. */
  protected appendTriggerUpsert<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    conflictKeys: QueryConflictKeys<E>,
    entries: readonly [string, unknown][],
    found: ConflictUpdate,
    rows?: TriggerRows,
  ): void {
    this.appendTriggerInsert(ctx, meta, entries, rows);
    ctx.append(`${this.onConflict(meta, conflictKeys, found)};`);
  }

  /** ` ON CONFLICT (keys) DO UPDATE SET ... WHERE ...`, or `DO NOTHING` with nothing to assign. */
  private onConflict<E>(
    meta: EntityMeta<E>,
    conflictKeys: QueryConflictKeys<E>,
    { assignments, condition }: ConflictUpdate,
  ): string {
    const keys = this.conflictKeysSql(meta, conflictKeys);
    const update = `DO UPDATE SET ${assignments}${condition && ` WHERE ${condition}`}`;
    return ` ON CONFLICT (${keys}) ${assignments ? update : 'DO NOTHING'}`;
  }

  /**
   * The statement failing a trigger's write with `message`, a quoted literal, under `sqlState` where one is named:
   * SQL/PSM's `SIGNAL`, which the MySQL family speaks. `rows` are what a set-based engine's body reads, where it fails
   * only if there are any.
   */
  protected refusal(message: string, _rows?: TriggerRows, sqlState = '45000'): string {
    return `SIGNAL SQLSTATE '${sqlState}' SET MESSAGE_TEXT = ${message};`;
  }

  /** What answers, in a trigger on `meta`'s table, whether row-level security holds the role writing it. */
  rowSecurityApplies(_meta: EntityMeta<object>): string {
    throw new UqlUsageError(`${this.engineName} holds no row to a policy itself`);
  }

  /** What a trigger's update assigns: the values it names, and the `onUpdate` fills a trigger can write, a value or SQL. */
  private triggerUpdateEntries<E>(meta: EntityMeta<E>, values: UpdatePayload<E>): [string, unknown][] {
    refuseFixed(meta, values);
    const [filled] = fillOnFields(meta, { ...values }, 'onUpdate', 'trigger');
    return this.writtenEntries(meta, filled);
  }

  /** The values a write names, refusing one the entity has no column for. */
  private writtenEntries<E>(meta: EntityMeta<E>, values: Readonly<Record<string, unknown>>): [string, unknown][] {
    const entries = Object.entries(values).filter(([, value]) => value !== undefined);
    const unknown = entries.find(([key]) => !meta.fields[key]);
    if (unknown) {
      throw new UqlUsageError(`'${meta.name}' has no field '${unknown[0]}' for a trigger to write`);
    }
    if (!entries.length) {
      throw new UqlUsageError(`a trigger's write to '${meta.name}' names no field`);
    }
    return entries;
  }

  /**
   * `INSERT ... ON CONFLICT ... DO UPDATE/NOTHING RETURNING`, the id, or the fields `returning` names as
   * {@link insert} reports them. What a found row takes is read before the insert fills `onInsert` columns, which must
   * stay out of it, and written after the rows, in the order the statement reads its values.
   */
  upsert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const entries = this.conflictEntries(meta, q, payload);
    return this.reportedWrite(ctx, entity, returning, 'upsert', () => {
      this.appendInsertValues(ctx, entity, payload);
      ctx.append(this.onConflict(meta, q.$conflict, this.foundRowUpdate(ctx, entity, entries, q.$where)));
    });
  }

  /** The values what an upsert of rows shaped as `row` assigns a row it finds binds, once per statement beside its rows. */
  upsertAssignmentBinds<E>(entity: AbstractType<E>, q: QueryUpsert<E>, row: EntityWrite<E>): number {
    const ctx = this.createContext();
    this.conflictUpdate(ctx, entity, q, row);
    return ctx.values.length;
  }

  /** What a row an upsert finds takes, {@link conflictEntries}, under `q.$where`. */
  protected conflictUpdate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
  ): ConflictUpdate {
    return this.foundRowUpdate(ctx, entity, this.conflictEntries(getMeta(entity), q, payload), q.$where);
  }

  /**
   * The columns a row an upsert finds takes, read off the payload's first row before the insert fills it: `q.$update`
   * where given, {@link foundRowAssigned}, with the `onUpdate` fills; by default, each payload column as the incoming
   * row has it, and no fill of what it matched on. In a trigger, an update as written and the fills a trigger can write.
   */
  protected conflictEntries<E>(
    meta: EntityMeta<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    scope: WriteScope = 'statement',
  ): [string, unknown][] {
    if (keepsFoundRow(q)) {
      return [];
    }
    const conflict = getKeys(q.$conflict);
    const row = Array.isArray(payload) ? payload[0] : payload;
    const assigned = foundRowAssigned(meta, q, row);
    const matched = new Set<string>([...meta.ids, ...conflict]);
    const entries =
      q.$update !== undefined
        ? scope === 'trigger'
          ? this.triggerUpdateEntries(meta, assigned)
          : this.updateEntries(meta, assigned)
        : this.updateEntries(meta, assigned, scope).flatMap(([key, value]): [string, unknown][] =>
            matched.has(key) ? [] : [[key, Object.hasOwn(row, key) ? this.incoming(meta, key) : value]],
          );
    return this.assigning(meta, entries, conflict);
  }

  /**
   * `entries` as a row an upsert finds takes them: its `SET` list, empty for none, and the condition it takes it
   * under, `where` read off that row through the table's name, empty where it always does.
   */
  protected foundRowUpdate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entries: readonly [string, unknown][],
    where: QueryWhere<E> | undefined,
  ): ConflictUpdate {
    const assignments = this.foundRowAssignments(ctx, entity, entries);
    const condition =
      assignments && where
        ? this.buildFragment(ctx, (fragment) => this.foundRowCondition(fragment, entity, where))
        : '';
    return { assignments, condition };
  }

  /** `entries` as the `SET` list of a row an upsert finds, each read through the table's name, under `guard` if any. */
  protected foundRowAssignments<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entries: readonly [string, unknown][],
    guard?: QueryBuildFn,
  ): string {
    const meta = getMeta(entity);
    const qualifier = `${this.escapedTableName(meta)}.`;
    return this.buildFragment(ctx, (fragment) => this.appendAssignments(fragment, meta, entries, qualifier, guard));
  }

  /** `where` as the row an upsert found holds it, its columns read through the table's name. */
  protected foundRowCondition<E>(ctx: QueryContext, entity: AbstractType<E>, where: QueryWhere<E>): void {
    const escapedPrefix = `${this.escapedTableName(getMeta(entity))}.`;
    this.renderWhere(ctx, entity, where, { clause: false, escapedPrefix, operand: true });
  }

  /**
   * The generated key an upsert of `rows` rows that assigns a found row something names in the header, if any,
   * a found row's too, since the upsert assigns it through `LAST_INSERT_ID`: one row's only. An engine with
   * `RETURNING` reports its keys there instead.
   */
  upsertReportedKey<E>(meta: EntityMeta<E>, rows: number): IdKey<E> | undefined {
    return this.insertIdSource === 'firstId' && rows === 1 ? generatedKeyOf(meta) : undefined;
  }

  /** How an upsert's assignment reads `column` of the row that was being inserted. */
  protected upsertIncoming(column: string): string {
    return `EXCLUDED.${column}`;
  }

  /** `key`'s column of the row being inserted, as SQL an assignment takes. */
  private incoming<E>(meta: EntityMeta<E>, key: string): QuerySql {
    const column = this.escapedColumnName(meta, key);
    return sql(() => this.upsertIncoming(column));
  }

  protected conflictKeysSql<E>(meta: EntityMeta<E>, conflictKeys: QueryConflictKeys<E>): string {
    return getKeys(conflictKeys)
      .map((key) => this.escapedColumnName(meta, key))
      .join(', ');
  }

  delete<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    opts: QueryRenderOptions = {},
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const tableName = this.escapedTableName(meta);
    const { stamp, opts: read } = deletionOf(meta, opts);
    return this.reportedWrite(ctx, entity, returning, stamp ? 'update' : 'delete', (afterTarget) => {
      if (stamp) {
        ctx.append(`UPDATE ${tableName} SET `);
        this.appendAssignment(ctx, meta, stamp.key, stamp.value());
      } else {
        ctx.append(`DELETE FROM ${tableName}`);
      }
      ctx.append(afterTarget && ` ${afterTarget}`);
      this.search(ctx, entity, q, read);
    });
  }

  escapeId(val: string | undefined, forbidQualified?: boolean, addDot?: boolean): string {
    return escapeSqlId(val, this.escapeIdChar, forbidQualified, addDot);
  }

  /**
   * A name behind its schema, each part escaped on its own rather than as one dotted string taken
   * apart again by {@link escapeId}. Tables and their indexes both use it, since an index lives in
   * the schema of the table it is on.
   */
  escapeQualifiedId(name: string, schema: string | undefined): string {
    const escaped = this.escapeId(name, true);
    return schema ? `${this.escapeId(schema, true)}.${escaped}` : escaped;
  }

  /**
   * Bind one persisted value, classifying its column on the spot. Dialects override
   * {@link appendJsonValue} and {@link appendVectorValue} rather than this, so the chain runs once per
   * value - overriding this and delegating back to `super` ran every check twice, measurably slowing
   * every INSERT/UPDATE.
   */
  protected formatPersistableValue(ctx: QueryContext, field: FieldMeta | undefined, value: unknown): void {
    const codec = codecOf(field);
    this.writePersistableValue(ctx, this.persistKind(field), field, codec ? codec.to(value) : value);
  }

  /** How a column's values are written: a function of the column, so a bulk insert classifies each once. */
  protected persistKind(field: FieldOptions | undefined): PersistKind {
    const family = columnFamily(field?.type);
    return family === 'json' || family === 'vector' ? family : 'plain';
  }

  /** How an aggregate's entry decodes: as the column it reads, or a number where it reads none (a tally, a mean). */
  private groupEntryKind<E>(
    meta: EntityMeta<E>,
    joins: QueryJoins,
    entry: ParsedGroupEntry<E>,
  ): HydrateKind | undefined {
    const source = aggregateColumnField(meta, joins, entry);
    if (!source) {
      return 'number';
    }
    return source.join
      ? this.fieldKind(source.join.meta, source.field, true)
      : this.fieldKind(meta, source.field, true);
  }

  /**
   * What a field decodes as: its column's kind, or a relation aggregate's as the column it answers as. `undecoded` is a
   * value the driver decodes nothing of, one crossing JSON or an aggregate; on the wire it may decode some itself.
   */
  private fieldKind<E>(
    meta: EntityMeta<E>,
    field: FieldMeta | undefined,
    undecoded?: boolean,
  ): HydrateKind | undefined {
    const spec = subqueryAggregateOf(field);
    if (!spec) {
      const kind = this.hydrateKind(field);
      return kind && !undecoded && this.decodedAtWire(kind, field) ? undefined : kind;
    }
    const read = aggregatedFieldOf(meta, spec);
    return read ? this.fieldKind(read.meta, read.field, true) : this.hydrateKind(aggregateOwnAnswer(spec.op));
  }

  /** The decoder a field's value reads back through, composed once as its term is written. */
  private readDecoder<E>(meta: EntityMeta<E>, field: FieldMeta | undefined, undecoded?: boolean): Decoder | undefined {
    return composeDecoder(this.fieldKind(meta, field, undecoded), fieldCodecOf(meta, field));
  }

  /**
   * What one column decodes as, the inverse of {@link persistKind}: a foreign key typed by its reference as its
   * key does. `BigInt` first, since it shares the numeric family.
   */
  private hydrateKind(field: FieldMeta | undefined): HydrateKind | undefined {
    const valued = field && valueFieldOf(field);
    const type = valued?.type;
    if (type === BigInt) {
      return 'bigint';
    }
    if (valued && isExactDecimal(valued)) {
      return 'decimal';
    }
    switch (columnFamily(type)) {
      case 'json':
        return this.features.jsonArrivesDecoded ? undefined : 'json';
      case 'vector':
        return this.features.vectorBytes ? 'float32' : this.supportedVectorType(resolveVectorCast(field));
      case 'boolean':
        return 'boolean';
      case 'numeric':
        return 'number';
      case 'date':
        return 'date';
      case 'blob':
        return 'bytes';
      default:
        return undefined;
    }
  }

  /** Whether this dialect's drivers hand a column of `kind` back decoded already, as a row on the wire. */
  protected decodedAtWire(_kind: HydrateKind, _field: FieldOptions | undefined): boolean {
    return false;
  }

  /** The one type dispatch for a persisted value, over a column kind decided by the caller. */
  private writePersistableValue(
    ctx: QueryContext,
    kind: PersistKind,
    field: FieldOptions | undefined,
    value: unknown,
  ): void {
    if (value instanceof QuerySql) {
      this.getRawValue(ctx, { value });
      return;
    }
    if (kind === 'json') {
      this.appendJsonValue(ctx, value, field?.type as JsonColumnType);
      return;
    }
    if (kind === 'vector' && Array.isArray(value)) {
      this.appendVectorValue(ctx, value, field);
      return;
    }
    ctx.addValue(value);
  }

  protected appendJsonValue(ctx: QueryContext, value: unknown, _type: JsonColumnType): void {
    ctx.addValue(value == null ? null : JSON.stringify(value));
  }

  /**
   * Reads `operand` as a JSON value. Passing the `?` placeholder yields the cast for a bound
   * parameter, and passing an expression re-reads text as JSON - the same SQL either way, which is
   * why this is one hook rather than a placeholder variant plus an expression variant.
   */
  protected jsonCast(operand: string): string {
    return `CAST(${operand} AS JSON)`;
  }

  /**
   * A JSON update's expression, folded to one write per path, on an empty document in place of a NULL column
   * where one writes a key. Each write reads `current`, the column as stored.
   */
  private jsonUpdate(
    ctx: QueryContext,
    value: JsonUpdateOp | JsonArrayUpdateOp,
    field: FieldOptions | undefined,
    current: string,
  ): string {
    const update = foldJson(value);
    if ('array' in update) {
      const slot = { base: current, path: '' };
      return this.jsonOrStored(slot, this.jsonArrayWrite(ctx, slot, update.array));
    }
    const writes = update.object;
    const arrays = Object.entries(writes.arrays);
    const keyWrites = (appending: boolean) =>
      arrays
        .filter(([, write]) => write.appends.length > 0 === appending)
        .map(([key, write]): JsonKeyWrite => {
          const slot = { base: current, path: key };
          return [slot, this.jsonArrayWrite(ctx, slot, write)];
        });
    // Pulls alone first, through a write creating no key: each built before the next, as positional values bind.
    const pulled = this.jsonWriteKeys(
      writesKeys(writes) ? jsonSetTarget(current, field, this.jsonEmptyObject) : current,
      keyWrites(false),
      { create: false },
    );
    const withArrays = this.jsonWriteKeys(pulled, keyWrites(true), { create: true });
    const withSet = hasKeys(writes.set)
      ? this.jsonSet(
          ctx,
          this.jsonWriteKeys(withArrays, this.jsonParents(Object.keys(writes.set), current), { create: true }),
          writes.set,
        )
      : withArrays;
    return writes.unset.length > 0 ? this.jsonUnset(ctx, withSet, writes.unset) : withSet;
  }

  /**
   * The array at `slot` as `write` leaves it, or NULL where a value that is no array stays: its pulls, then each
   * append onto `[]` in place of a missing or null array, a `unique` one only where the stored array lacks its item.
   */
  private jsonArrayWrite(ctx: QueryContext, slot: JsonSlot, { pulls, appends }: JsonArrayWrites): string {
    const isArray = this.jsonIs(slot, 'array');
    const kept =
      pulls.length > 0
        ? `COALESCE(${this.jsonSubquery(this.jsonKept(ctx, slot, pulls))}, ${this.jsonEmptyArray})`
        : this.jsonValue(slot);
    if (appends.length === 0) {
      return `CASE WHEN ${isArray} THEN ${kept} END`;
    }
    const isNull = this.jsonIsNull(slot);
    const appended = appends.reduce(
      (array, { item, unique }) =>
        this.jsonAppended(ctx, array, item, unique ? this.jsonContains(ctx, slot, [item]) : undefined),
      `CASE WHEN ${isNull} THEN ${this.jsonEmptyArray} ELSE ${kept} END`,
    );
    return `CASE WHEN ${isNull} OR ${isArray} THEN ${appended} END`;
  }

  /**
   * `expr` with each key written, through as few `JSON_SET` calls, or `JSON_REPLACE` where a missing key stays
   * missing, as `maxFunctionArgs` allows: every value reads the column as stored, so none needs another's result.
   */
  protected jsonWriteKeys(expr: string, writes: readonly JsonKeyWrite[], { create }: { create: boolean }): string {
    const pairs = writes.map(([slot, value]) => `${jsonPath(slot.path)}, ${this.jsonOrStored(slot, value)}`);
    return chainedCall(create ? 'JSON_SET' : 'JSON_REPLACE', expr, pairs, 2, this.maxFunctionArgs);
  }

  /** `value`, or the one stored at `slot` where it is NULL. */
  protected jsonOrStored(slot: JsonSlot, value: string): string {
    return `COALESCE(${value}, ${this.jsonValue(slot)})`;
  }

  /** A subquery answering a JSON value, as an operand of a JSON function. */
  protected jsonSubquery(select: string): string {
    return `(${select})`;
  }

  /** The elements of `slot` no pulled item equals, as one array, or NULL where none is left. */
  protected jsonKept(ctx: QueryContext, slot: JsonSlot, items: readonly unknown[]): string {
    return `SELECT ${this.jsonKeptAggregate(slot)} FROM ${this.jsonKeptFrom(slot)} WHERE ${this.jsonEqualsNone(ctx, slot, items)}`;
  }

  /** The one row per element of `slot` a pull reads, each as {@link JSON_PULL_ALIAS}. */
  protected jsonKeptFrom(slot: JsonSlot): string {
    return this.jsonElemFrom(slot, JSON_PULL_ALIAS);
  }

  /** The row {@link jsonKept} returns: the elements that survive, aggregated into one array. */
  protected jsonKeptAggregate(slot: JsonSlot): string {
    return this.jsonArrayOf(this.jsonElemValue(slot, JSON_PULL_ALIAS, 'json'));
  }

  /** Whether the element a pull reads equals none of `items`, each compared as {@link jsonElemEquals} compares one. */
  protected jsonEqualsNone(ctx: QueryContext, slot: JsonSlot, items: readonly unknown[]): string {
    return chain(
      items.map((item) => `NOT (${this.jsonElemEquals(ctx, slot, JSON_PULL_ALIAS, item)})`),
      'AND',
    );
  }

  /** The elements a `$pull` keeps, aggregated into one array. */
  protected jsonArrayOf(elem: string): string {
    return `JSON_ARRAYAGG(${elem})`;
  }

  /** Each key or dotted path assigned, its parents already there, through `JSON_SET`. */
  protected jsonSet(ctx: QueryContext, expr: string, set: Record<string, unknown>): string {
    return jsonSetCall((value) => this.jsonScalarParam(ctx, value), expr, set, this.maxFunctionArgs);
  }

  /** The JSON `array` with `value` appended, unless the condition `unless` holds. */
  protected abstract jsonAppended(ctx: QueryContext, array: string, value: unknown, unless?: string): string;

  /** A JSON object with no keys, as a key write takes it. */
  protected readonly jsonEmptyObject: string = 'JSON_OBJECT()';

  /** A JSON array with no elements, as a key write takes it. */
  protected readonly jsonEmptyArray: string = 'JSON_ARRAY()';

  /**
   * A write at every parent of `paths`, outermost first, so a dotted `$set` has somewhere to write: an empty object
   * in place of anything that is no object, a missing value included, and NULL, the stored one kept, where it is.
   */
  private jsonParents(paths: readonly string[], current: string): JsonKeyWrite[] {
    const parents = new Set(paths.flatMap(ancestorPaths));
    return [...parents].map((path) => {
      const slot = { base: current, path };
      return [slot, unlessThen(this.jsonIs(slot, 'object'), 'NULL', this.jsonEmptyObject)];
    });
  }

  /** Remove object keys, through `JSON_REMOVE`. */
  protected jsonUnset(_ctx: QueryContext, expr: string, unset: readonly string[]): string {
    return jsonRemoveCall(expr, unset, this.maxFunctionArgs);
  }

  /**
   * The text of SQL a schema declares, as DDL carries it: values written as literals, and none left bound,
   * since a `CREATE` statement has no placeholder to bind one into. An entity's SQL reads its fields, a
   * predicate with no entity filter applied; a migration's is `sql` reading none.
   */
  compileDdl(sql: QuerySql): string;
  compileDdl<E>(sql: EntityWhereMeta<E> | QueryWhere<E>, entity: AbstractType<E>, opts?: DdlRenderOptions): string;
  compileDdl<E>(
    sql: EntityWhereMeta<E> | QueryWhere<E>,
    entity?: AbstractType<E>,
    { rows, escapedPrefix, operand }: DdlRenderOptions = {},
  ): string {
    return this.compileInlined((ctx) => {
      if (sql instanceof QuerySql) {
        renderSql(sql, { ctx, dialect: this, prefix: '', escapedPrefix: escapedPrefix ?? '', entity, rows });
      } else if (entity) {
        assertNoUndefined(sql, `a predicate over '${entity.name}'`);
        this.renderWhere(ctx, entity, sql, { clause: false, escapedPrefix, operand });
      } else {
        throw new UqlUsageError('a predicate compiles against the entity it is written for, and none was given');
      }
    });
  }

  /** What `build` writes, its values as literals, as DDL and a migration carry SQL: none may be left bound. */
  compileInlined(build: QueryBuildFn): string {
    const ctx = this.createContext({ inlineValues: true });
    build(ctx);
    if (ctx.values.length) {
      throw new UqlUsageError(`DDL has no placeholder to bind a value into, and this SQL left one bound: ${ctx.sql}`);
    }
    return ctx.sql;
  }

  getRawValue(ctx: QueryContext, opts: QuerySqlFnOptions & { value: QuerySql }) {
    const { value, prefix = '' } = opts;
    renderSql(value, { ...opts, ctx, dialect: this, prefix, escapedPrefix: this.qualifierOf(opts) });
  }

  /** A `column.path` key of `meta`'s JSON field as the path it names, shared by `where` and `sort`; else `undefined`. */
  protected resolveJsonDotPath<E>(
    meta: EntityMeta<E>,
    key: string,
    opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>,
  ): JsonSlot | undefined {
    const dotIndex = key.indexOf('.');
    if (dotIndex <= 0) {
      return undefined;
    }
    const root = key.slice(0, dotIndex);
    const field = meta.fields[root];
    if (!field || columnFamily(field.type) !== 'json') {
      return undefined;
    }
    const colName = this.resolveColumnName(root, field);
    return {
      base: this.qualifierOf(opts) + this.escapeId(colName),
      path: jsonPathKeys(key.slice(dotIndex + 1)).join('.'),
    };
  }

  /**
   * One JSON path, read the way `mode` asks for: the one place the three readings are chosen between,
   * so `$where`, `$sort` and every operator reach a path the same way. Public because a JSON index
   * is matched back by its own text, so the migrator's `CREATE INDEX` has to spell it from here too.
   */
  jsonPathExpr(escapedColumn: string, path: string, mode: JsonAccessMode): string {
    return mode === 'numeric'
      ? this.numericCast(this.jsonPathReading(escapedColumn, path, 'text'))
      : this.jsonPathReading(escapedColumn, path, mode);
  }

  /** A path of the JSON in `escapedColumn`, `''` for the document itself, as its JSON value or its text. */
  protected abstract jsonPathReading(escapedColumn: string, path: string, mode: 'json' | 'text'): string;

  /**
   * A field key's mapped column (`.name()`), escaped, memoized per dialect instance: field
   * metadata is shared between dialects while this result is not, since `escapeIdChar` and the naming
   * strategy differ. Weakly keyed so a transient entity's metadata stays collectable.
   */
  private escapedColumnOf(key: string, field: FieldOptions | undefined): string {
    if (!field) {
      return this.escapeId(this.resolveColumnName(key, field));
    }
    return cachedIn(this.escapedColumns, field, () => this.escapeId(this.resolveColumnName(key, field)));
  }

  escapedColumnName<E>(meta: EntityMeta<E>, key: string): string {
    return this.escapedColumnOf(key, meta.fields[key]);
  }

  private escapedColumn<E>(table: string, meta: EntityMeta<E>, key: string): string {
    return this.escapeId(table, false, true) + this.escapedColumnName(meta, key);
  }

  /**
   * The single path from a relation operator to its target, so none can emit an unscoped subquery:
   * the target's `$where` is merged with its active filters, making a trashed or out-of-scope row
   * invisible here just as it is to a joined `$populate`. The caller's filter bypass is deliberately
   * not propagated (`withDeleted()` does not reach into relations), matching `selectRelationJoins`.
   * An existence is the predicate, `EXISTS` over the rows.
   */
  private appendRelationSubquery<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    relKey: string,
    rel: RelationMeta,
    opts: QueryComparisonOptions,
    read: RelationSubqueryRead,
  ): void {
    const relatedEntity = rel.entity();
    const relatedMeta = getMeta(relatedEntity);
    const parent = opts.prefix ?? this.resolveTableAlias(meta);
    // Resolved before any SQL is emitted: it also decides whether the junction form reaches the target.
    const targetWhere = this.scopedWhere(relatedMeta, read.where ?? {});
    if (read.op === '$exists') {
      ctx.append('EXISTS ');
    }

    // A tally or an existence reads the junction's own rows; a column of the target reads each target once.
    if (rel.through && !read.field) {
      ctx.append(`(SELECT ${read.op === '$exists' ? '1' : 'COUNT(*)'} FROM `);
      const junction = this.junctionRows(ctx, meta, rel, rel.through(), parent);
      ctx.append(junction.from);
      if (hasKeys(targetWhere)) {
        const alias = ctx.claimAlias(relKey);
        ctx.append(' AND ');
        this.appendPartner(
          ctx,
          junction.targets.map(({ key, column }) => ({
            junction: column,
            target: this.escapedColumn(alias, relatedMeta, key),
          })),
          'junction',
          this.buildFragment(ctx, (rowsCtx) => this.appendRows(rowsCtx, relatedMeta, alias)),
          (clause) => this.renderWhere(ctx, relatedEntity, targetWhere, { prefix: alias, clause }),
        );
      }
    } else {
      // The alias is claimed before the SELECT is written, since an aggregate names a column of it.
      const alias = ctx.claimAlias(relKey, parent);
      ctx.append(`(SELECT ${this.aggregateProjection(ctx, read, alias, relatedMeta)} FROM `);
      this.appendRows(ctx, relatedMeta, alias);
      ctx.append(' WHERE ');
      this.appendCorrelation(ctx, meta, rel, parent, alias);
      this.renderWhere(ctx, relatedEntity, targetWhere, { prefix: alias, clause: 'AND' });
    }

    ctx.append(')');
  }

  /**
   * What a relation subquery selects: the literal an existence reads, or an aggregate over one of the
   * target's columns or its distance to a vector. `count` and `sum` answer `0` on a parent with no rows,
   * which is what makes them the two a trigger could keep; the rest answer `NULL`, and the field's type
   * says so.
   */
  private aggregateProjection<E>(
    ctx: QueryContext,
    projection: RelationAggregateProjection,
    alias: string,
    relatedMeta: EntityMeta<E>,
  ): string {
    if (projection.op === '$exists') {
      return '1';
    }
    const { op, field, search } = projection;
    if (!field) {
      return this.aggregateCall(op, '');
    }
    const operand = search
      ? this.buildFragment(ctx, (fragmentCtx) =>
          this.appendVectorDistance(fragmentCtx, relatedMeta, field, search, alias),
        )
      : this.escapedColumn(alias, relatedMeta, field);
    return this.aggregateCall(op, operand);
  }

  /**
   * A relation aggregate as the correlated subquery a `computed` field reads, the same one `$count`
   * emits: `(user) => user.resources.count()` renders here, wherever the field is named. An existence is
   * the predicate a relation filter writes, read as a value.
   */
  appendRelationAggregate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    aggregate: RelationAggregateSpec,
    prefix: string,
  ): void {
    const meta = getMeta(entity);
    const rel = relationOf(meta, aggregate.relation);
    const parent = prefix || this.resolveTableAlias(meta);
    if (aggregate.op === '$exists') {
      ctx.append(
        this.predicateValue(
          this.buildFragment(ctx, (existsCtx) =>
            this.appendRelationSubquery(existsCtx, meta, aggregate.relation, rel, { prefix: parent }, aggregate),
          ),
        ),
      );
      return;
    }
    if (!aggregate.page || (aggregate.page.$limit === undefined && aggregate.page.$skip === undefined)) {
      this.appendRelationSubquery(ctx, meta, aggregate.relation, rel, { prefix: parent }, aggregate);
      return;
    }
    // Capped: the rows it reads are a page of the relation, so they are read first - ordered, since an
    // order is what picks them - and the aggregate runs over that page.
    const pageAlias = this.escapeId(AGGREGATE_PAGE_ALIAS);
    const value = this.escapeId(AGGREGATE_VALUE_ALIAS);
    ctx.append(`(SELECT ${this.aggregateCall(aggregate.op, `${pageAlias}.${value}`)} FROM (`);
    this.appendRelationPage(ctx, meta, rel, aggregate, parent);
    ctx.append(`) ${pageAlias})`);
  }

  /**
   * The page a capped aggregate reads: an ordinary read of the related entity under its own alias,
   * narrowed to the parent's rows, carrying out the one column the aggregate runs over. Its `$sort`,
   * `$limit` and `$skip` are the relation's own, and its filters apply as they do to any read.
   */
  private appendRelationPage<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    rel: RelationMeta,
    aggregate: RelationAggregateSpec & { readonly search?: never },
    parent: string,
  ): void {
    const entity = rel.entity();
    const alias = ctx.claimAlias(aggregate.relation, parent);
    const correlation = sql(({ ctx: pageCtx }) => this.appendCorrelation(pageCtx, meta, rel, parent, alias));
    const { where: $where, page } = aggregate;
    // `1` where nothing is aggregated: a tally counts the rows the page holds, whatever they carry.
    const { field } = aggregate;
    const read = field ? columnRef(entity, field) : sql`1`;
    const query = {
      ...page,
      $select: [read.as(AGGREGATE_VALUE_ALIAS)],
      $where: whereAnd($where, [correlation]),
    };
    const joins = resolveQueryJoins(getMeta(entity), query, (path) => ctx.claimAlias(path));
    this.read(ctx, entity, query, { alias }, joins);
  }

  /** A relation aggregate over an operand: a total reads what {@link AGGREGATE_OPS} says over no rows, where `SUM` reads `NULL`. */
  private aggregateCall(op: QueryAggregateOp, operand: string): string {
    const call = this.aggregateFn(op, op === '$count' ? '*' : operand);
    const { answers, overNoRows } = AGGREGATE_OPS[op];
    return answers === 'total' ? `COALESCE(${call}, ${overNoRows})` : call;
  }

  /** One aggregate function call, the one spelling every statement that aggregates writes. */
  private aggregateFn(op: QueryAggregateOp, operand: string, distinct?: boolean): string {
    return `${AGGREGATE_FN[op]}(${distinct ? 'DISTINCT ' : ''}${operand})`;
  }

  /**
   * One equality per key of the parent, anded: a composite correlates on every column, and matching on
   * part of one would find the rows of a different parent. `parentJoins` keeps the two ends the right
   * way round, whether the join lands on the junction or on the target.
   */
  private correlation<E>(
    meta: EntityMeta<E>,
    rel: RelationMeta,
    parent: string,
    alias: string,
    joinedMeta: EntityMeta<object>,
  ): string {
    const escapedParent = this.escapeId(parent, true, true);
    return parentJoins(rel, meta.ids.length)
      .map(
        ({ key, column }) =>
          `${this.escapedColumn(alias, joinedMeta, column)} = ${escapedParent}${this.escapedColumnName(meta, key)}`,
      )
      .join(' AND ');
  }

  /**
   * Each to-many a row populates, as a subquery of the statement's select list correlated to `parent`,
   * the row's alias. [The design](../../../../architecture/relations-in-one-statement.md).
   */
  private selectToManyRelations<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    populate: QueryPopulate<E> | undefined,
    parent: string,
    distinct: boolean,
  ): SelectTerm[] {
    return getRelationRequestSummary(meta, populate).toManyKeys.map((relKey) => {
      const { query } = parseRelationAtKey(relKey, populate);
      let rows: readonly SelectTerm[] = [];
      const sql = this.buildFragment(ctx, (fragmentCtx) => {
        rows = this.appendToManyRelation(fragmentCtx, meta, relKey, query, parent, distinct);
      });
      return { sql, key: relKey, rows };
    });
  }

  /** Each relation a read's `$count` tallies, as a correlated count of its select list. */
  private selectRelationCounts<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    count: QueryCount<E> | undefined,
    parent: string,
  ): SelectTerm[] {
    return countedRelations(meta, count).map(({ relKey, relation, where }) => {
      const sql = this.buildFragment(ctx, (fragmentCtx) =>
        this.appendRelationSubquery(fragmentCtx, meta, relKey, relation, { prefix: parent }, { op: '$count', where }),
      );
      // A tally comes back as its driver reads a COUNT, which on some is text.
      return { sql, key: `${COUNT_RESULT_KEY}.${relKey}`, decode: DECODERS.number };
    });
  }

  /**
   * A to-many's rows as one JSON array: an ordinary read of the related entity under the relation's
   * name, narrowed to the parent's rows, in the engine's own spelling.
   */
  private appendToManyRelation<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    relKey: RelationKey<E>,
    query: RelationQuery,
    parent: string,
    distinct: boolean,
  ): readonly SelectTerm[] {
    const relation = relationOf(meta, relKey);
    const entity = relation.entity();
    const relMeta = getMeta(entity);
    this.assertDistinctSort(relMeta, relKey, query);
    const alias = ctx.claimAlias(relKey, parent);
    const correlation = sql(({ ctx: rowsCtx }) => this.appendCorrelation(rowsCtx, meta, relation, parent, alias));
    const rows = { ...query, $where: whereAnd(query.$where, [correlation]) };
    const joins = resolveQueryJoins(relMeta, rows, (path) => ctx.claimAlias(path));
    return this.appendRelationArray(ctx, { entity, query: rows, alias, joins, distinct });
  }

  /**
   * A relation that deduplicates its rows is sorted only by what it selects: `SELECT DISTINCT` orders by
   * nothing else, and a column carrying a sort term out would join the set it deduplicates on.
   */
  private assertDistinctSort(meta: EntityMeta<object>, relKey: string, query: RelationQuery): void {
    if (!query.$distinct || !query.$sort) {
      return;
    }
    const selected: readonly unknown[] = projectedKeys(meta, query.$select, true);
    for (const key of getKeys(query.$sort)) {
      if (!selected.includes(key)) {
        throw new UqlUsageError(
          `cannot $sort the $distinct relation '${relKey}' by '${key}', which it does not select`,
        );
      }
    }
  }

  /**
   * What makes a relation's row one of the parent's: its foreign key on the parent's key, or, through a
   * junction, a pairing of the two that the junction's own filters let through.
   */
  private appendCorrelation<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    rel: RelationMeta,
    parent: string,
    alias: string,
  ): void {
    const relMeta = getMeta(rel.entity());
    if (!rel.through) {
      ctx.append(this.correlation(meta, rel, parent, alias, relMeta));
      return;
    }
    const junction = this.junctionRows(ctx, meta, rel, rel.through(), parent);
    this.appendPartner(
      ctx,
      junction.targets.map(({ key, column }) => ({
        junction: column,
        target: this.escapedColumn(alias, relMeta, key),
      })),
      'target',
      junction.from,
    );
  }

  /**
   * A junction's rows pairing the parent with the relation's targets, as far as its own filters let them
   * through, since a soft-deleted link is not a link; and the column each of them holds a target's key in.
   */
  private junctionRows<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    rel: RelationMeta,
    junction: AbstractType<object>,
    parent: string,
  ): JunctionRows {
    const junctionMeta = getMeta(junction);
    const alias = ctx.claimAlias(this.resolveTableAlias(junctionMeta), parent);
    const ref = this.buildFragment(ctx, (fragmentCtx) => this.appendRows(fragmentCtx, junctionMeta, alias));
    const scope = this.buildFragment(ctx, (fragmentCtx) =>
      this.where(fragmentCtx, junction, {}, { prefix: alias, clause: 'AND' }),
    );
    return {
      from: `${ref} WHERE ${this.correlation(meta, rel, parent, alias, junctionMeta)}${scope}`,
      targets: targetJoins(rel, meta.ids.length).map(({ key, column }) => ({
        key,
        column: this.escapedColumn(alias, junctionMeta, column),
      })),
    };
  }

  /**
   * Tests that the `outer` side's row has a partner among the rows of `from`, the other side's, a pair per key
   * column: an `IN` over the one column each holds a lone key in, an `EXISTS` correlating every pair for several,
   * which an `IN` cannot say. `from` is the junction's rows, already filtered, where the target is the outer side;
   * `tail` writes the partner rows' own filters.
   */
  private appendPartner(
    ctx: QueryContext,
    pairs: readonly { readonly junction: string; readonly target: string }[],
    outer: 'junction' | 'target',
    from: string,
    tail?: (clause: 'WHERE' | 'AND') => void,
  ): void {
    const inner = outer === 'junction' ? 'target' : 'junction';
    if (pairs.length === 1) {
      ctx.append(`${pairs[0][outer]} IN (SELECT ${pairs[0][inner]} FROM ${from}`);
      tail?.('WHERE');
    } else {
      const links = pairs.map((pair) => `${pair.junction} = ${pair.target}`).join(' AND ');
      ctx.append(`EXISTS (SELECT 1 FROM ${from} ${outer === 'target' ? 'AND' : 'WHERE'} ${links}`);
      tail?.('AND');
    }
    ctx.append(')');
  }

  /**
   * A relation's rows as one JSON array, in the engine's own spelling: an aggregate over them read as
   * a derived table ({@link derivedRelation}), or over the related table itself where the engine cannot
   * correlate a derived table. [The design](../../../../architecture/relations-in-one-statement.md).
   */
  protected abstract appendRelationArray(ctx: QueryContext, rows: RelationRows): readonly SelectTerm[];

  /**
   * The rows read as a derived table, their values crossing JSON and, where the aggregate orders, each
   * sort term carried out beside them for it to order by, since a derived table's order is not promised
   * past it. The table takes the relation's name, which nothing inside it can see.
   */
  protected derivedRelation(ctx: QueryContext, rows: RelationRows): DerivedRelation {
    const rowsCtx = ctx.createFragment();
    const readOpts = { alias: rows.alias, json: true, carried: this.features.orderedJsonAggregates };
    const { terms, order = [] } = this.read(rowsCtx, rows.entity, rows.query, readOpts, rows.joins);
    const alias = this.escapeId(rows.alias, true);
    return {
      terms,
      from: `(${rowsCtx.sql}) ${alias}`,
      pairs: terms.map((term) => {
        const key = relationTermKey(term);
        return [key, `${alias}.${this.escapeId(key, true)}`] as const;
      }),
      order: order.map(({ ref, ...term }) => this.orderByTerm(`${alias}.${ref}`, term)).join(', '),
    };
  }

  /**
   * How each column family crosses JSON inside its parent's statement, where JSON would round it or
   * cannot spell it: as text, which the field's hydrate kind decodes back, and bytes as `\x` and hex,
   * the `BYTES_PREFIX`. A family missing here crosses as it is.
   */
  protected readonly carriedFields: CarriedFields = {};

  /** `expr` as it crosses JSON, by its field's family: see {@link carriedFields}. */
  private carried(expr: string, field: FieldOptions): string {
    const family = fieldFamily(field);
    return (family && this.carriedFields[family]?.(expr, field)) ?? expr;
  }

  /** `'key', column, ...`: the arguments of a JSON object call over `pairs`. */
  protected jsonObjectArgs(pairs: DerivedRelation['pairs']): string {
    return pairs.map(([key, sql]) => `${this.escape(key)}, ${sql}`).join(', ');
  }

  /** Filter by relation: a parent matches when {@link appendRelationSubquery} finds one target row. */
  protected compareRelation<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    relKey: string,
    val: QueryWhere<object>,
    rel: RelationMeta,
    opts: QueryComparisonOptions,
  ): void {
    this.appendRelationSubquery(ctx, getMeta(entity), relKey, rel, opts, { op: '$exists', where: val });
  }

  /** Filter by relation size: the same subquery, counting instead of testing for existence. */
  protected compareRelationSize<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    relKey: string,
    sizeVal: number | QuerySizeComparisonOps,
    rel: RelationMeta,
    opts: QueryComparisonOptions,
  ): void {
    const count: QueryBuildFn = (fragmentCtx) =>
      this.appendRelationSubquery(fragmentCtx, getMeta(entity), relKey, rel, opts, { op: '$count' });
    ctx.append(this.sizeCondition(ctx, count, sizeVal));
  }

  /**
   * `<expr> <op> <value>` for each bound, `AND`-joined. `expr` is spelled once per bound because it is an
   * expression, not a column: a `WHERE` has no output alias to refer back to. A count for `$size`, a
   * distance for `$near`.
   */
  private boundConditions(
    ctx: QueryContext,
    expr: QueryBuildFn,
    bounds: readonly (readonly [keyof QuerySizeComparisonOps, unknown])[],
  ): string {
    const bind = (value: unknown) => this.addValue(ctx, value);
    return conjunction(
      bounds.map(([op, val]) => this.comparisonCondition(this.buildFragment(ctx, expr), op, val, bind)),
    );
  }

  /** A count compared with `size`, a number or its bounds. */
  private sizeCondition(ctx: QueryContext, count: QueryBuildFn, size: number | QuerySizeComparisonOps): string {
    return this.boundConditions(ctx, count, sizeComparisons(size));
  }

  /** `<distance> <op> ?`, the `$where` half of a vector search, its bounds checked here since `/http` input is untyped. */
  private vectorNearCondition<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    near: unknown,
    prefix: string | undefined,
  ): string {
    if (!isPlainObject(near)) {
      throw new UqlUsageError(`$near on '${key}' expects an object of its $vector and bounds, got ${kindOf(near)}`);
    }
    const bounds = Object.entries(near).filter(([op, val]) => !VECTOR_QUERY_KEY_SET.has(op) && val !== undefined);
    if (!bounds.length) {
      const boundOps = [...ORDERED_OPS].join(', ');
      throw new UqlUsageError(`$near on '${key}' needs a bound (${boundOps}); without one it filters nothing`);
    }
    // Required by the type, so this only fires for a query that never met it: `/http` casts client
    // JSON straight to `Query`. A `$near` never borrows the `$sort`'s vector, which is what keeps the
    // predicate meaning the same thing in a `count`, or in an entity filter merged into a `$where`.
    if (!isVectorQuery(near)) {
      throw new UqlUsageError(`$near on '${key}' needs its own $vector`);
    }
    const distance: QueryBuildFn = (fragmentCtx) => this.appendVectorDistance(fragmentCtx, meta, key, near, prefix);
    const comparisons = bounds.map(([op, val]): [QueryOrderedOp, unknown] => {
      if (!isOrderedOp(op)) {
        throw new UqlUsageError(`unsupported $near bound: ${op}`);
      }
      return [op, val];
    });
    return this.boundConditions(ctx, distance, comparisons);
  }

  /**
   * The statement binding `entries`, each a context key and its text, into the open transaction, where the policies
   * the engine holds read them: none on an engine holding none.
   */
  contextBinding(_entries: readonly (readonly [string, string])[]): BoundStatement | undefined {
    return undefined;
  }

  /** The role a statement runs as, ANSI's spelling. */
  readonly currentRole: string = 'current_user';

  /** A policy's read of context key `key` as a value of SQL type `type`, NULL where the transaction bound none. */
  contextRead(key: string, _type: string): string {
    throw new UqlUsageError(`${this.engineName} reads no context key in SQL, so '${key}' has no rendering`);
  }

  /**
   * What answers whether `role`, or the role a transaction runs as where it names none, reads past row-level
   * security, as one row's `bypasses`.
   */
  rowSecurityBypassQuery(_role?: string): string {
    throw new UqlUsageError(`${this.engineName} holds no row to a policy itself`);
  }

  /** ANSI-style single-quote escaping. */
  escape(value: unknown): string {
    return escapeAnsiSqlLiteral(value);
  }

  /** The `$regex` predicate, case-sensitive on every engine. */
  protected regexCondition(operand: string, placeholder: string): string {
    return `${operand} REGEXP ${placeholder}`;
  }

  /**
   * Two fragments compared null-safely: true where they differ, and where one side alone is NULL. What a
   * trigger compares a column's two rows with, where the portable `<>` would miss a column set to or
   * from NULL. Abstract, so no engine inherits that miss.
   */
  abstract neExpr(field: string, ph: string): string;

  /** `operand IN (...)` of each value as `bind` renders it, or the constant an empty set reduces to: no value is in it. */
  protected formatIn(
    _ctx: QueryContext,
    operand: string,
    values: unknown[],
    negate: boolean,
    bind: (value: unknown) => string,
  ): string {
    if (!values.length) {
      return negate ? '1 = 1' : '1 = 0';
    }
    const phs = values.map(bind).join(', ');
    return `${operand} ${negate ? 'NOT IN' : 'IN'} (${phs})`;
  }

  /** Reads extracted JSON text as a number, which every engine spells its own way. */
  protected abstract numericCast(expr: string): string;
}

/** `begin` after the statement setting the level, as T-SQL and the MySQL family take it, having no inline form. */
export function isolationSetBefore(isolationLevel: IsolationLevel | undefined, begin: string): string[] {
  return isolationLevel ? [`SET TRANSACTION ISOLATION LEVEL ${isolationLevel.toUpperCase()}`, begin] : [begin];
}
