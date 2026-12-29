import type { Document, Sort } from 'mongodb';
import { underNoCaller } from '../context/context.js';
import { SUM_COUNT_ALIAS } from '../dialect/aliases.js';
import { getMeta } from '../entity/index.js';
import { materializedView, queriedView, findField } from '../entity/metadata/lookup.js';
import { assertAggregateColumns, type ParsedGroupEntry, parseGroupMap } from '../query/aggregate.js';
import { GROUP_OPS } from '../query/operators.js';
import {
  aggregateCodecs,
  aggregateColumnField,
  groupPathField,
  type QueryJoins,
  resolveGroupJoins,
} from '../query/queryJoins.js';
import { assertNoUndefined, parseSortDirection } from '../query/where.js';
import { whereTerm } from '../query/whereTerm.js';
import type {
  EntityMeta,
  QueryAggregate,
  StatementOptions,
  QueryWhere,
  AbstractType,
  ViewMeta,
} from '../type/index.js';
import { keepsColumn, subqueryAggregateOf, getKeys, hasKeys, isPlainObject } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import { assertNoRaw, allOf, isNullExpr } from './mongoConditionDialect.js';
import {
  type MongoAggregationPipelineEntry,
  type MongoRows,
  type Lookup,
  joinedPath,
  mongoDirection,
} from './mongoPipeline.js';
import { MongoReadDialect } from './mongoReadDialect.js';

/** `1` where `ref` holds a value, `0` where it is null or missing, which an expression tells apart. */
function countOf(ref: string): Record<string, unknown> {
  return { $cond: [isNullExpr(ref), 0, 1] };
}

/** Groups, and the views whose rows are a find's or a group's. */
export abstract class MongoAggregateDialect extends MongoReadDialect {
  /**
   * Where a read of `meta` takes its rows: its collection, or a plain view's source's with the stages its query is,
   * each column projected under the name the view reads it by. Every read and lookup starts here. See architecture/views.md.
   */
  public rowSource<E>(meta: EntityMeta<E>): MongoRows {
    const view = queriedView(meta);
    return view ? this.viewRows(meta, view) : { collection: this.resolveTableName(meta), stages: [] };
  }

  /**
   * The pipeline bringing a materialized view's collection to its query's documents, `$out` replacing them at once,
   * its indexes kept: built under no caller, past every policy.
   */
  public refreshPipeline<E>(meta: EntityMeta<E>): MongoRows {
    const view = materializedView(meta);
    return underNoCaller(() => {
      const { collection, stages } = this.viewRows(meta, view);
      return { collection, stages: [...stages, { $out: this.resolveTableName(meta) }] };
    });
  }

  /** A view's query as stages over its source's rows, each column under the name `meta` reads it by. */
  private viewRows<E>(meta: EntityMeta<E>, view: ViewMeta): MongoRows {
    const from = view.from();
    const source = getMeta(from);
    const { collection, stages } = this.rowSource(source);
    // An aggregate answers each column by its key; a find, under its source's name for it.
    const [query, emitted] =
      view.kind === 'aggregate'
        ? [this.buildAggregateStages(from, view.query), (key: string) => key]
        : [this.aggregationPipeline(from, view.query), (key: string) => this.columnOf(source, key)];
    const columns = getKeys(meta.fields).map((key) => [this.columnOf(meta, key), `$${emitted(key)}`]);
    return { collection, stages: [...stages, ...query, { $project: { _id: 0, ...Object.fromEntries(columns) } }] };
  }

  /**
   * Build MongoDB aggregation pipeline stages from a QueryAggregate.
   */
  public buildAggregateStages<E extends Document>(
    entity: AbstractType<E>,
    q: QueryAggregate<E>,
    opts?: StatementOptions,
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const { joins, where } = resolveGroupJoins(meta, q);
    const matched: Lookup = { stages: [], temps: [] };
    const match = this.matchStages(entity, where, opts, [], matched);
    const entries = parseGroupMap(q.$group, q.$select);
    const { groupId, accumulators, columns, lookups } = this.buildGroupSpec(meta, entries, joins, matched.temps);
    const pipeline: MongoAggregationPipelineEntry<Document>[] = [
      ...match,
      // What the `$group` reads off each matched row through a lookup, the temporaries it then drops.
      ...lookups,
      ...this.lookupStages(meta, joins),
      { $group: { _id: hasKeys(groupId) ? groupId : null, ...accumulators } },
      // `$group` answers with `_id` even when grouping by nothing, and with what `columns` read to the end.
      { $project: { _id: 0, ...columns } },
    ];

    // Everything the pipeline emits, which is all `$having` and `$sort` may name. The `$project`
    // above has already dropped the rest, so an unchecked key matched nothing or ordered by nothing.
    const emitted = new Set(Object.keys(columns));

    // $match stage for HAVING (post-group filtering)
    if (q.$having) {
      assertAggregateColumns(q.$having, emitted, '$having');
      const havingFilter = this.buildHavingFilter(
        q.$having,
        aggregateCodecs(meta, joins, entries),
        this.keyAliases(meta, joins, entries),
      );
      if (hasKeys(havingFilter)) {
        pipeline.push({ $match: havingFilter });
      }
    }

    // $sort stage - by alias, since $group/$project already renamed everything
    if (q.$sort) {
      assertAggregateColumns(q.$sort, emitted, '$sort');
      const sort = this.aliasSort(q.$sort);
      if (hasKeys(sort)) {
        pipeline.push({ $sort: sort });
      }
    }

    pipeline.push(...this.pagerStages(q));
    return pipeline;
  }

  /**
   * Resolves parsed group entries into the `_id` keys and accumulators of a `$group` stage, and the `columns` its
   * `$project` reads each result from. `lookups` puts on each matched row the relation aggregates and conditions the
   * group reads, but for those the `matched` temporaries put there already.
   */
  private buildGroupSpec<E>(
    meta: EntityMeta<E>,
    groupEntries: ParsedGroupEntry<E>[],
    joins: QueryJoins,
    matched: readonly string[],
  ): {
    groupId: Record<string, string>;
    accumulators: Record<string, Record<string, unknown>>;
    columns: Record<string, unknown>;
    lookups: MongoAggregationPipelineEntry<Document>[];
  } {
    if (!groupEntries.length) {
      throw new UqlUsageError('aggregate requires at least one $group column or $select function');
    }
    const groupId: Record<string, string> = {};
    const accumulators: Record<string, Record<string, unknown>> = {};
    const columns: Record<string, unknown> = {};
    const lookup: Lookup = { stages: [], temps: [...matched] };

    for (const entry of groupEntries) {
      // Aliases stay as the caller wrote them ($project maps them back); the *refs* address columns.
      if (entry.kind === 'key') {
        groupId[entry.alias] = `$${this.groupedPath(meta, joins, entry.path, lookup)}`;
        columns[entry.alias] = `$_id.${entry.alias}`;
        continue;
      }
      const { field } = entry;
      if (field !== undefined) {
        this.appendAggregateField(meta, field, lookup);
      }
      const test = entry.where && this.whereExpression(meta, entry.where, lookup);
      // What the accumulator reads from a row its own `$where` passes, and from one it does not.
      const read = (passed: unknown, failed: unknown) => (test ? { $cond: [test, passed, failed] } : passed);
      columns[entry.alias] = 1;
      if (field === undefined) {
        // COUNT(*): every row, as SQL counts one.
        accumulators[entry.alias] = { $sum: read(1, 0) };
        continue;
      }
      const ref = `$${this.columnOf(meta, field)}`;
      if (entry.distinct) {
        accumulators[entry.alias] = { $addToSet: read(ref, '$$REMOVE') };
        // The set holds a null as a value, which a distinct count, as any `COUNT`, does not.
        columns[entry.alias] = { $size: { $setDifference: [`$${entry.alias}`, [null]] } };
      } else if (entry.op === '$count') {
        // COUNT(field) counts the non-null values, as SQL does.
        accumulators[entry.alias] = { $sum: read(countOf(ref), 0) };
      } else {
        // `$sum`, `$avg`, `$min` and `$max` are MongoDB accumulators of the same name, and skip a null.
        accumulators[entry.alias] = { [entry.op]: read(ref, null) };
      }
      if (entry.op === '$sum' && !entry.distinct) {
        const counted = `${SUM_COUNT_ALIAS}_${entry.alias}`;
        accumulators[counted] = { $sum: read(countOf(ref), 0) };
        columns[entry.alias] = { $cond: [{ $eq: [`$${counted}`, 0] }, null, `$${entry.alias}`] };
      }
    }

    return { groupId, accumulators, columns, lookups: lookup.stages };
  }

  /** The field a grouped path reads, on the document or on the joined one its lookup unwound. */
  private groupedPath<E>(meta: EntityMeta<E>, joins: QueryJoins, path: readonly string[], lookup: Lookup): string {
    const { key, join } = groupPathField(joins, path);
    if (!join) {
      this.appendAggregateField(meta, key, lookup);
      return this.columnOf(meta, key);
    }
    if (subqueryAggregateOf(findField(join.meta, key))) {
      throw new UqlUsageError(
        `cannot $group by '${path.join('.')}' on MongoDB: a joined row's relation aggregate is not read`,
      );
    }
    return `${joinedPath(join)}.${this.columnOf(join.meta, key)}`;
  }

  /**
   * An aggregate's own `$where` as the expression a `$cond` tests, matching the rows {@link renderFilter}
   * would: a `$match` cannot sit inside a `$group`, and `$text`, bound to the pipeline's first stage, is
   * refused by name. `lookup` gathers the lookups it tests: a relation condition's, and a relation aggregate's.
   * `undefined` where it holds no condition, a group of none included, so every row passes.
   */
  private whereExpression<E>(meta: EntityMeta<E>, where: QueryWhere<E>, lookup: Lookup): unknown {
    const terms = getKeys(where).flatMap((key): unknown[] => {
      const val: unknown = where[key];
      const term = whereTerm(meta, key, val);
      if (term.kind === 'group') {
        const { join, negate } = GROUP_OPS[term.op];
        const clauses = term.clauses.flatMap((clause) => {
          assertNoRaw(clause, 'an aggregate $where');
          return this.whereExpression(meta, clause, lookup) ?? [];
        });
        if (!clauses.length) {
          return [];
        }
        return [negate ? { $not: [{ [join]: clauses }] } : { [join]: clauses }];
      }
      if (term.kind === 'text' || term.kind === 'subquery') {
        throw new UqlUsageError(`aggregate $where operator '${key}' is not supported on MongoDB`);
      }
      if (term.kind === 'relation') {
        assertNoRaw(val, 'an aggregate $where');
        return [this.relationExpression(meta, key, val, lookup)];
      }
      this.appendAggregateField(meta, key, lookup);
      const read = this.operandOf(meta, 'an aggregate $where');
      return [this.fieldExpression(`$${this.pathOf(meta, key)}`, this.compared(meta, key, val), read)];
    });
    return terms.length ? allOf(terms) : undefined;
  }

  /** The aliases of the columns holding a key MongoDB stores as an `ObjectId`: a grouped one's, a `$min`'s or a `$max`'s. */
  private keyAliases<E>(
    meta: EntityMeta<E>,
    joins: QueryJoins,
    entries: readonly ParsedGroupEntry<E>[],
  ): ReadonlySet<string> {
    const holdsKey = (entry: ParsedGroupEntry<E>) => {
      if (entry.kind === 'fn') {
        return keepsColumn(entry.op) && entry.field !== undefined && this.holdsKeys(meta, entry.field);
      }
      const { key, join } = groupPathField(joins, entry.path);
      return join ? this.holdsKeys(join.meta, key) : this.holdsKeys(meta, key);
    };
    return new Set(entries.filter(holdsKey).map((entry) => entry.alias));
  }

  private buildHavingFilter(
    having: Record<string, unknown>,
    codecs: ReadonlyMap<string, FieldCodec>,
    keys: ReadonlySet<string>,
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    assertNoUndefined(having, '$having');
    for (const [alias, condition] of Object.entries(having)) {
      const compared = this.comparedAs(keys.has(alias), codecs.get(alias), condition);
      // Classified exactly as the SQL side classifies a `$where`/`$having` value, so the two agree
      // on identical input. Keeping only numbers and objects dropped a string or boolean without a
      // word, handing back every group instead of the filtered ones.
      if (isPlainObject(compared)) {
        filter[alias] = this.transformOperators(compared, 'unsupported HAVING operator');
      } else {
        filter[alias] = Array.isArray(compared) ? { $in: compared } : compared;
      }
    }
    return filter;
  }

  /**
   * Aggregate results are keyed by `$group`/`$select` alias rather than by column, so an aggregate
   * `$sort` addresses those aliases as-is - the same reason the SQL dialects sort by alias there.
   */
  private aliasSort(sort: Record<string, unknown>): Sort {
    const normalized: Record<string, 1 | -1> = {};
    for (const [alias, dir] of Object.entries(sort)) {
      normalized[alias] = mongoDirection(parseSortDirection(dir));
    }
    return normalized;
  }

  /** An aggregate's rows with each column read as a find reads its field: {@link columnDecoder}. */
  public normalizeAggregateRows<E extends Document, R extends Document>(
    entity: AbstractType<E>,
    q: QueryAggregate<E>,
    rows: R[],
  ): R[] {
    const meta = getMeta(entity);
    const { joins } = resolveGroupJoins(meta, q);
    const entries = parseGroupMap(q.$group, q.$select);
    const keys = this.keyAliases(meta, joins, entries);
    const codecs = aggregateCodecs(meta, joins, entries);
    const columns = entries.map((entry) => {
      const { alias } = entry;
      const exact = aggregateColumnField(meta, joins, entry)?.field?.type === BigInt;
      return { alias, decode: this.columnDecoder(keys.has(alias), exact, codecs.get(alias)) };
    });
    for (const row of rows) {
      const record: Record<string, unknown> = row;
      for (const { alias, decode } of columns) {
        record[alias] = decode(record[alias]);
      }
    }
    return rows;
  }
}
