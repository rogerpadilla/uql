import { fieldOf, getMeta, relationOf } from '../entity/index.js';
import { fieldCodecOf, aggregatedFieldOf } from '../entity/metadata/codec.js';
import { queriedView } from '../entity/metadata/lookup.js';
import { valueFieldOf } from '../entity/metadata/relations.js';
import { type ParsedGroupEntry, parseGroupMap, throwUnknownAggregateColumn } from '../query/aggregate.js';
import {
  isSelectList,
  assertNonNegativeInteger,
  emptySelect,
  normalizeScalarFieldSelection,
  parseRelationSize,
} from '../query/clauses.js';
import {
  GROUP_OPS,
  isOrderedOp,
  isVectorQuery,
  mapCompared,
  ORDERED_OPS,
  VECTOR_QUERY_KEY_SET,
  whereOperators,
} from '../query/operators.js';
import {
  groupPathField,
  NO_JOINS,
  type QueryJoins,
  type QuerySortOptions,
  aggregateCodecs,
  aggregateColumnField,
  countedRead,
  resolveGroupJoins,
  resolveQueryJoins,
} from '../query/queryJoins.js';
import {
  getRelationRequestSummary,
  countedRelations,
  type KeyJoin,
  parentJoins,
  targetJoins,
  parseRelationAtKey,
  populatesRelations,
} from '../query/relationQuery.js';
import {
  fulltextIndexOver,
  fulltextWeights,
  isVectorSearch,
  rankedTextSearch,
  textSearchFields,
  textSortOf,
  textWeightSteps,
} from '../query/search.js';
import {
  assertDistinctStep,
  type ColumnMember,
  type MemberSortStep,
  type SortStep,
  sortAggregateName,
  sortSteps,
  projectedAliases,
  ranksByVector,
} from '../query/sortStep.js';
import { assertNoUndefined, idOnlyQuery, whereAnd, parseSortDirection, type SortDirection } from '../query/where.js';
import { whereTerm } from '../query/whereTerm.js';
import {
  type AggregateCall,
  type ColumnFamily,
  type DdlRenderOptions,
  COUNT_RESULT_KEY,
  type EntityMeta,
  type EntityWhereMeta,
  type FieldKey,
  type FieldMeta,
  type FieldOptions,
  parseQueryLock,
  type Query,
  type QueryAggregate,
  type ViewMeta,
  type QueryAggregateOp,
  type QueryBuildFn,
  type QueryComparisonOptions,
  type QueryContext,
  type QueryCount,
  type QueryGroupOp,
  type QueryHavingMap,
  type QueryRenderOptions,
  type QueryPage,
  type QueryPager,
  type QueryPopulate,
  OperandSql,
  QuerySql,
  type QuerySelectValue,
  type QueryOrderedOp,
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
  type AbstractType,
} from '../type/index.js';
import { AGGREGATE_OPS, aggregateOwnAnswer, isExactDecimal } from '../util/field.util.js';
import {
  getKeys,
  hasKeys,
  columnFamily,
  fieldFamily,
  isPlainObject,
  subqueryAggregateOf,
  sql,
  columnRef,
} from '../util/index.js';
import { kindOf, UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import {
  AGGREGATE_PAGE_ALIAS,
  AGGREGATE_VALUE_ALIAS,
  ROWS_ALIAS,
  VIEW_ROWS_ALIAS,
  relationSortColumn,
} from './aliases.js';
import { type Decoder, DECODERS, type HydrateKind } from './hydrateColumn.js';
import { orRefuse, JsonSqlDialect } from './jsonSqlDialect.js';
import { conjunction, chain } from './syntaxSqlDialect.js';
import { resolveVectorCast } from './vectorCast.js';

/** A column's decoder: its family's decode, then the value type's `from` where it has one. */
function composeDecoder(kind: HydrateKind | undefined, codec: FieldCodec | undefined): Decoder | undefined {
  const base = kind ? DECODERS[kind] : undefined;
  if (codec) {
    return base ? (value) => codec.from(base(value)) : codec.from;
  }
  return base;
}

/** A column read by its flat key, and the decoder its value reads back through. */
type HydratableField = readonly [key: string, decode: Decoder];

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

/** A sort term of a relation's rows as their aggregate orders by it: the column carrying it out. */
export type SortRef = SortOrder & { readonly ref: string };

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
  /** Columns read by their flat key, each with its decoder: an aggregate's aliases. */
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
  /** Where the rows are ordered from outside the statement, by the names their columns answer under. */
  readonly outputs?: boolean;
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

/** How each column family's value is spelled to cross JSON: see {@link ReadSqlDialect.carriedFields}. */
export type CarriedFields = { readonly [F in ColumnFamily]?: (expr: string, field: FieldOptions) => string };

/** The key a term answers under in a populated relation's row, which a raw expression has only once aliased. */
export function relationTermKey({ sql, key }: SelectTerm): string {
  return orRefuse(key, `a raw $select in a populated relation needs an alias, the key its value lands under: ${sql}`);
}

/** What a projection reads: its raw expressions, or the fields its map selects. */
function projectedKeys<E>(
  meta: EntityMeta<E>,
  select: QuerySelectValue<E> | undefined,
): readonly (FieldKey<E> | QuerySql)[] {
  if (!isSelectList(select)) {
    return normalizeScalarFieldSelection(meta, select);
  }
  if (!select.length) {
    throw emptySelect(meta);
  }
  return select.map(selectRaw);
}

/** An item of a `$select` list, which only `sql()` fills: anything else arrived from an untyped client. */
/** Whether `select` answers the field `key`. */
function selectsKey<E>(meta: EntityMeta<E>, select: QuerySelectValue<E> | undefined, key: string): boolean {
  const keys: readonly unknown[] = projectedKeys(meta, select);
  return keys.includes(key);
}

function selectRaw(item: unknown): QuerySql {
  if (item instanceof QuerySql) {
    return item;
  }
  throw new UqlUsageError(
    `a $select list takes sql() expressions only, not a ${kindOf(item)}: name fields in its map form, { field: true }`,
  );
}

/** `written`, the SQL of `value`, bracketed where it is an `operand` of others: only its author knows what it joins. */
function asOperand(value: QuerySql, written: string, operand: boolean | undefined): string {
  return operand && written && !(value instanceof OperandSql) ? `(${written})` : written;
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

/** What a read renders: its projection, filter, ordering, page, aggregates and relations, over {@link JsonSqlDialect}. */
export abstract class ReadSqlDialect extends JsonSqlDialect {
  search<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E> = {},
    opts: ReadOptions = {},
    joins = NO_JOINS,
    order?: readonly SortRef[],
  ): void {
    const meta = getMeta(entity);
    const prefix = this.resolveRelationAwarePrefix(this.resolveTableAlias(meta), opts, q.$populate, joins);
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
    return (q.$limit !== undefined || q.$skip !== undefined) && this.orderBy(ctx, order);
  }

  private orderBy(ctx: QueryContext, order: readonly SortRef[]): boolean {
    if (order.length) {
      ctx.append(` ORDER BY ${order.map(({ ref, ...term }) => this.orderByTerm(ref, term)).join(', ')}`);
    }
    return order.length > 0;
  }

  /**
   * The columns a projection reads: each field under its key, a raw expression under its alias. A joined row keeps
   * its key, every column of a composite past any subtraction: it is what tells a matched row from no match.
   */
  selectTerms<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    select: QuerySelectValue<E> | undefined,
    opts: SelectOptions = {},
  ): SelectTerm[] {
    const meta = getMeta(entity);
    const selected = projectedKeys(meta, select);
    const missingIds = opts.joined ? meta.ids.filter((key) => !selected.includes(key)) : [];
    const keys = missingIds.length ? [...missingIds, ...selected] : selected;
    return keys.map((key) =>
      key instanceof QuerySql
        ? { sql: this.rawFragment(ctx, key, { prefix: opts.prefix }), key: key[RAW_ALIAS] }
        : this.fieldTerm(ctx, meta, key, opts),
    );
  }

  /** One field's column, or the expression an inlined one stands for, as the projection reads it. */
  private fieldTerm<E>(ctx: QueryContext, meta: EntityMeta<E>, key: FieldKey<E>, opts: SelectOptions): SelectTerm {
    const field = fieldOf(meta, key);
    const decode = composeDecoder(this.fieldKind(meta, field, opts.json), fieldCodecOf(meta, field));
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
  protected selectModifier(_q: QueryPager): string {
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
    return keys.map((key) => this.columnWithPrefix(meta, key, { prefix }));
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
    const prefix = this.resolveRelationAwarePrefix(alias, opts, q.$populate, joins);
    const terms = this.projection(ctx, entity, q, { prefix, json: opts.json }, joins);
    const carried = opts.carried ? this.carrySort(ctx, meta, q, { prefix, joins, outputs: opts.outputs }) : undefined;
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
  protected appendViewQuery<E>(ctx: QueryContext, meta: EntityMeta<E>, view: ViewMeta): void {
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
   * Columns are qualified once anything else is in play: an alias of the read's own, a join, or a
   * relation being read.
   */
  private resolveRelationAwarePrefix<E>(
    tableName: string,
    opts: ReadOptions,
    populate: QueryPopulate<E> | undefined,
    joins: QueryJoins,
  ): string | undefined {
    if (opts.alias) {
      return opts.alias;
    }
    return (opts.prefix ?? (opts.autoPrefix || joins.size > 0 || populatesRelations(populate))) ? tableName : undefined;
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
    const term = whereTerm(meta, key, val);
    switch (term.kind) {
      case 'group':
        this.compareLogicalOperator(ctx, entity, term.op, term.clauses, opts);
        return;
      case 'text':
        this.assertTextSearchable(meta);
        this.appendTextSearch(ctx, meta, term.search, opts.prefix);
        return;
      case 'subquery': {
        // The read's alias: the enclosing statement declares one, and Postgres forbids reaching past
        // it to the qualified name it aliased.
        const subquery = this.rawFragment(ctx, term.sql, { prefix: opts.prefix ?? this.resolveTableAlias(meta) });
        ctx.append(`${term.negated ? 'NOT EXISTS' : 'EXISTS'} (${subquery})`);
        return;
      }
      case 'path':
        ctx.append(
          this.jsonConditions(ctx, this.jsonPathTarget(this.jsonSlotOf(meta, term, opts)), val, { ...opts, entity }),
        );
        return;
      case 'relation': {
        const size = parseRelationSize(val);
        if (size === undefined) {
          const where = val as QueryWhere<object>;
          this.appendRelationSubquery(ctx, meta, key, term.relation, opts, { op: '$exists', where });
          return;
        }
        const count: QueryBuildFn = (fragmentCtx) =>
          this.appendRelationSubquery(fragmentCtx, meta, key, term.relation, opts, { op: '$count' });
        ctx.append(this.sizeCondition(ctx, count, size));
        return;
      }
      case 'field': {
        const condition = mapCompared(val, fieldCodecOf(meta, term.field)?.to);
        const parts = whereOperators(condition, 'unknown operator').map(([op, value]) =>
          this.fieldCondition(ctx, entity, key as FieldKey<E>, op, value, opts),
        );
        ctx.append(conjunction(parts));
      }
    }
  }

  protected compareLogicalOperator<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: QueryGroupOp,
    items: QueryWhereArray<E>,
    opts: QueryComparisonOptions,
  ): void {
    const { join, negate } = GROUP_OPS[key];
    // With more than one item each is an operand of the operator joining them, so a compound item
    // parenthesizes itself and precedence never applies; a lone item is this group verbatim, so it
    // inherits the group's own position. A negation always makes its subject an operand.
    const childOperand = items.length > 1 || negate || opts.operand;

    const parts = this.renderOperands(ctx, items, (fragmentCtx, entry) => {
      // The same scope as the group, so every render option carries over: a trigger's `NEW.` included.
      if (entry instanceof QuerySql) {
        const written = this.rawFragment(fragmentCtx, entry, opts);
        // Terms joined by `AND` still need one under a negation, which would take the first alone.
        fragmentCtx.append(negate && written ? `(${written})` : asOperand(entry, written, childOperand));
      } else {
        this.renderWhere(fragmentCtx, entity, entry, {
          ...opts,
          operand: childOperand,
          clause: false,
        });
      }
    });

    if (!parts.length) {
      return;
    }

    const body = chain(parts, join === '$or' ? 'OR' : 'AND');
    const parenthesize = parts.length > 1 && (opts.operand || negate);
    ctx.append((negate ? 'NOT ' : '') + (parenthesize ? `(${body})` : body));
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
      const negated = this.buildFragment(ctx, (fragmentCtx) => this.compare(fragmentCtx, entity, key, val, opts));
      return negated && `NOT (${negated})`;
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

  /** Appends the `ORDER BY`, reporting whether there was one - which {@link pager} needs on the
   * engines that refuse to page an unordered statement. */
  sort<E>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, opts: QuerySortOptions = {}): boolean {
    const terms = this.sortTerms(ctx, getMeta(entity), q, opts);
    if (terms.length) {
      ctx.append(` ORDER BY ${terms.map((term) => this.orderByTerm(term.expr, term)).join(', ')}`);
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
    const steps = this.sortStepsOf(meta, q, opts.joins ?? NO_JOINS);
    // Ordered before they render, since each binds its values as it does.
    const ordered = steps.some(ranksByVector)
      ? [...steps.filter(ranksByVector), ...steps.filter((step) => !ranksByVector(step))]
      : steps;
    return ordered.flatMap((step) => {
      if (step.kind === 'text') {
        const ranker = this.textRanker(meta, q.$where, opts.prefix);
        const term = this.projectedSortTerm(ctx, meta, step.project, opts, ranker);
        return [{ key: '$text', ...term, ...step.direction }];
      }
      if (q.$distinct) {
        assertDistinctStep(step);
      }
      const { join } = step;
      return join
        ? this.memberSortTerms(ctx, join.meta, step, { ...opts, prefix: join.alias })
        : this.memberSortTerms(ctx, meta, step, opts);
    });
  }

  private sortStepsOf<E>(meta: EntityMeta<E>, { $select, $sort = {} }: Query<E>, joins: QueryJoins): SortStep[] {
    return sortSteps(meta, $sort, {
      joins,
      aliases: () => projectedAliases($select, $sort),
      unjoinable: (path) => `cannot $sort by relation '${path}': this statement joins no relations`,
    });
  }

  /** The terms ordering by one member of `meta`, the entity `step` reads it off. */
  private memberSortTerms<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    step: MemberSortStep,
    opts: QuerySortOptions,
  ): SortTerm[] {
    const { key, path } = step;
    switch (step.kind) {
      case 'vector': {
        const term = this.projectedSortTerm(ctx, meta, step.search.$project, opts, (fragmentCtx) =>
          this.appendVectorDistance(fragmentCtx, meta, key, step.search, opts.prefix),
        );
        return [{ key: path, ...term }];
      }
      case 'aggregate': {
        // A correlated subquery, not a join: a parent has many of these, so what is being ordered by is one value.
        const expr = this.buildFragment(ctx, (fragmentCtx) =>
          this.appendRelationAggregate(fragmentCtx, meta.entity, step.spec, opts.prefix ?? ''),
        );
        return [{ key: step.spec.search ? sortAggregateName(step) : path, expr, output: false, ...step.direction }];
      }
      case 'column':
        if (!step.member || (opts.outputs && step.member.kind !== 'path')) {
          return [{ key: path, expr: this.escapeId(path, true), output: true, ...step.direction }];
        }
        // A JSON path can sort by more than one reading, each carried under a name of its own.
        return this.sortColumns(ctx, meta, step.member, opts.prefix).map((expr, index) => ({
          key: index ? `${path}:${index}` : path,
          expr,
          output: false,
          ...step.direction,
        }));
    }
  }

  /** A term the SELECT list projects is ordered by its alias, not computed twice, where the alias is in reach. */
  private projectedSortTerm<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    project: string | undefined,
    opts: QuerySortOptions,
    compute: QueryBuildFn,
  ): Pick<SortTerm, 'expr' | 'output'> {
    if (project === undefined || opts.unaliased) {
      return { expr: this.buildFragment(ctx, compute), output: false };
    }
    // An update or a delete projects nothing to check it, and the name would read a column.
    this.assertProjectable(meta, project);
    return { expr: this.escapeId(project), output: true };
  }

  /** The `ORDER BY` operands for one key: a JSON path's in each of {@link jsonSortModes}, else a field's column. */
  private sortColumns<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    member: ColumnMember,
    prefix: string | undefined,
  ): string[] {
    if (member.kind === 'path') {
      const { base, path } = this.jsonSlotOf(meta, member, { prefix });
      return this.jsonSortModes.map((mode) => this.jsonPathExpr(base, path, mode));
    }
    return [this.resolveOperandField(ctx, meta.entity, member.key, { prefix })];
  }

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
   * How many rows a read answers past its page, counted as a derived table: what its `$distinct` or a `$required`
   * relation drops is dropped after a `COUNT(*)` over the filter alone. What it reads is {@link countedRead}'s.
   */
  countRead<E>(ctx: QueryContext, entity: AbstractType<E>, q: Query<E>, opts?: QueryRenderOptions): void {
    const meta = getMeta(entity);
    const counted = countedRead(meta, q);
    this.countRows(ctx, () => {
      const read = this.readOptions(ctx, meta, opts);
      const joins = resolveQueryJoins(meta, counted, (path) => ctx.claimAlias(path));
      this.select(ctx, entity, counted, read, joins);
      // Its `$sort` only projects here: a derived table takes no `ORDER BY` on SQL Server, and a count needs none.
      this.search(ctx, entity, { ...counted, $sort: undefined }, read, joins);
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
    ctx.append(
      `SELECT ${this.selectModifier(q)}${selectParts.join(', ')} FROM ${derived ? `(SELECT ${columns.join(', ')} FROM ` : ''}`,
    );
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
    const inlined = this.inlinedOperand(ctx, meta, key, prefix);
    return { sql: inlined ?? this.columnWithPrefix(meta, key, { prefix }), bare: !inlined };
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
    const conditions = Object.entries(having).map(([alias, condition]) => {
      // A HAVING may only name a column the statement emits. Falling back to the bare key produced
      // `HAVING "status" = ?` over an ungrouped column, which every engine rejects.
      const column = this.aggregateRef(emittedColumns, alias, '$having');
      const compared = mapCompared(condition, codecs.get(alias)?.to);
      return this.havingCondition(ctx, column, compared);
    });
    const held = conditions.filter(Boolean).join(' AND ');
    ctx.append(held && ` HAVING ${held}`);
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

  /** Every operator of one `HAVING` condition, `AND`-joined. */
  private havingCondition(ctx: QueryContext, expr: string, condition: unknown): string {
    const refusal = 'unsupported HAVING operator';
    const parts = whereOperators(condition, refusal).map(([op, value]) =>
      orRefuse(this.operatorCondition(ctx, expr, op, value), `${refusal}: ${op}`),
    );
    return parts.join(' AND ');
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
    if (q.$distinct && this.ordersOutside(getMeta(entity), q, joins)) {
      return this.readDistinct(ctx, entity, q, opts, joins);
    }
    const projection = this.select(ctx, entity, q, opts, joins, totalAlias);
    this.search(ctx, entity, q, opts, joins, projection.order);
    this.appendLock(ctx, entity, q, joins, opts.alias);
    return projection;
  }

  /**
   * Whether distinct rows are ordered by what `SELECT DISTINCT` takes no `ORDER BY` of: a column it selects read as an
   * expression, a relation's aggregate or a JSON path, or on some engines one whose nulls are placed. An ordering by
   * what it does not select stays in the statement, for the engine to answer.
   */
  private ordersOutside<E>(meta: EntityMeta<E>, q: Query<E>, joins: QueryJoins): boolean {
    if (!hasKeys(q.$sort) || (isSelectList(q.$select) && q.$select.some((item) => item[RAW_ALIAS] === undefined))) {
      return false;
    }
    const { distinctPlacesNulls } = this.features;
    const selected = (step: SortStep) => {
      if (step.kind === 'vector') {
        return step.search.$project !== undefined;
      }
      if (step.kind !== 'column') {
        return step.kind === 'text' && step.project !== undefined;
      }
      const { join, member } = step;
      return (
        !member ||
        (join ? selectsKey(join.meta, join.query.$select, member.key) : selectsKey(meta, q.$select, member.key))
      );
    };
    const refused = (step: SortStep) =>
      step.kind === 'column' &&
      ((!!step.direction.nulls && !distinctPlacesNulls) ||
        step.member?.kind === 'path' ||
        !!step.member?.field.computed);
    const steps = this.sortStepsOf(meta, q, joins);
    return steps.some(refused) && steps.every(selected);
  }

  /** Distinct rows as a derived table, ordered and paged outside it by the names they answer under. */
  private readDistinct<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: Query<E>,
    opts: ReadOptions,
    joins: QueryJoins,
  ): ReadProjection {
    const unpaged = { ...q, $skip: undefined, $limit: undefined };
    const inner = ctx.createFragment();
    // Across JSON a column answers as text, so its own value is carried out beside it to order by.
    const carrying = { ...opts, carried: true, outputs: !opts.json };
    const { terms, order = [] } = this.select(inner, entity, unpaged, carrying, joins);
    this.search(inner, entity, unpaged, opts, joins, []);
    const answered = opts.carried ? '*' : terms.map((term) => this.escapeId(relationTermKey(term), true)).join(', ');
    ctx.append(`SELECT ${this.selectModifier(q)}${answered} FROM (${inner.sql}) ${this.escapeId(ROWS_ALIAS, true)}`);
    const sorted = opts.carried ? this.orderCarried(ctx, q, order) : this.orderBy(ctx, order);
    this.pager(ctx, q, sorted);
    this.appendLock(ctx, entity, q, joins, opts.alias);
    return { terms, order };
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
   * What a text search matches and a fulltext index covers, which have to agree for the index to serve the
   * search: the columns themselves, where the engine indexes them as they are (MySQL's `MATCH (a, b)`).
   */
  textSearchTarget(columns: readonly string[], _config?: string): string {
    return columns.join(', ');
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

  /**
   * What one column decodes as, the inverse of `AbstractSqlDialect.persistKind`: a foreign key typed by its reference as its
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
        const scope = { prefix: '', escapedPrefix: escapedPrefix ?? '', entity, rows };
        ctx.append(asOperand(sql, this.rawFragment(ctx, sql, scope), operand));
      } else if (entity) {
        assertNoUndefined(sql, `a predicate over '${entity.name}'`);
        this.renderWhere(ctx, entity, sql, { clause: false, escapedPrefix, operand });
      } else {
        throw new UqlUsageError('a predicate compiles against the entity it is written for, and none was given');
      }
    });
  }

  /**
   * The single path from a relation operator to its target, so none emits an unscoped subquery: the target's filters
   * and policies hold here as they do in a joined `$populate`. The caller's filter bypass does not reach it
   * (`withDeleted()` stops at relations), matching `selectRelationJoins`.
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
          junction.targets,
          { alias, meta: relatedMeta },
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
    const correlation = this.correlated(meta, rel, parent, alias);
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
    const correlation = this.correlated(meta, relation, parent, alias);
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
    const selected: readonly unknown[] = projectedKeys(meta, query.$select);
    for (const key of getKeys(query.$sort)) {
      if (!selected.includes(key)) {
        throw new UqlUsageError(
          `cannot $sort the $distinct relation '${relKey}' by '${key}', which it does not select`,
        );
      }
    }
  }

  /** {@link appendCorrelation} as a term of the relation's own `$where`. */
  private correlated<E>(meta: EntityMeta<E>, rel: RelationMeta, parent: string, alias: string): QuerySql {
    return new OperandSql(({ ctx }) => this.appendCorrelation(ctx, meta, rel, parent, alias));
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
    this.appendPartner(ctx, junction.targets, { alias, meta: relMeta }, 'target', junction.from);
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
    targets: readonly KeyJoin[],
    target: { readonly alias: string; readonly meta: EntityMeta<object> },
    outer: 'junction' | 'target',
    from: string,
    tail?: (clause: 'WHERE' | 'AND') => void,
  ): void {
    const inner = outer === 'junction' ? 'target' : 'junction';
    const pairs = targets.map(({ key, column }) => ({
      junction: column,
      target: this.escapedColumn(target.alias, target.meta, key),
    }));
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
}
