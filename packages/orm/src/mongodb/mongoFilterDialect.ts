import type { Document, Filter } from 'mongodb';
import {
  AGGREGATE_VALUE_ALIAS,
  LOOKUP_KEY_VAR,
  REL_NESTED_KEY,
  TEMP_FIELD,
  tempField,
  sortAggregateField,
  TEXT_SCORE_ALIAS,
} from '../dialect/aliases.js';
import { assertSoleId, getMeta, relationOf } from '../entity/index.js';
import { findField } from '../entity/metadata/lookup.js';
import { assertNonNegativeInteger, parseRelationSize } from '../query/clauses.js';
import { GROUP_OPS } from '../query/operators.js';
import { type QueryJoin, resolveQueryJoins } from '../query/queryJoins.js';
import { holdsForeignKey, parentJoins, targetJoins } from '../query/relationQuery.js';
import { rankedTextSearch, textSortOf, vectorDistanceOf } from '../query/search.js';
import { assertDistinctStep, sortAggregateName, sortSteps } from '../query/sortStep.js';
import type { SortDirection } from '../query/where.js';
import { whereTerm } from '../query/whereTerm.js';
import type {
  RelationAggregateOp,
  RelationAggregatePage,
  RelationAggregateSpec,
  EntityMeta,
  Query,
  QueryGroupOp,
  StatementOptions,
  QueryPager,
  QueryTextSearchOptions,
  QueryWhere,
  QueryWhereArray,
  RelationKey,
  RelationMeta,
  AbstractType,
} from '../type/index.js';
import { QuerySql } from '../type/querySql.js';
import { subqueryAggregateOf, AGGREGATE_OPS, hasKeys, isPlainObject, isRecord, namedKeys } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import {
  rawRefusal,
  assertNoRaw,
  compareCount,
  isNullExpr,
  MongoConditionDialect,
  allOf,
  everyOperator,
} from './mongoConditionDialect.js';
import {
  type MongoRows,
  type MongoAggregationPipelineEntry,
  type MongoSortPlan,
  type Lookup,
  newLookup,
  joinedPath,
  ID_KEY,
} from './mongoPipeline.js';
import { textLanguage } from './textLanguage.js';
import { vectorDistanceExpr } from './vectorDistance.js';

/** The fields a lookup matches, `localField` on the row looking up against `foreignField` on the rows it reads. */
type LookupKeys = { readonly localField: string; readonly foreignField: string };

/** The page an existence reads: one row answers it. */
const EXISTENCE_PAGE: RelationAggregatePage = { $limit: 1 };

/** Whether a condition compares a field with SQL anywhere, a ref most often. */
function holdsSql(value: unknown): boolean {
  return Array.isArray(value)
    ? value.some(holdsSql)
    : value instanceof QuerySql || (isPlainObject(value) && Object.values(value).some(holdsSql));
}

/** Whether only an expression states `operator`: a comparison with SQL, or a `$size` in bounds, where MongoDB's own takes a number. */
function needsExpression(operator: Record<string, unknown>): boolean {
  return holdsSql(operator) || isRecord(operator['$size']);
}

/** One value an ordering reads: `none` is what it counts as on a row whose joined one is missing, `null` unless given. */
type SortTerm = { readonly path: string; readonly direction?: SortDirection; readonly none?: unknown };

/**
 * An ordering by `terms`. MongoDB sorts null and missing lowest and takes no placement, so one is emulated: `stages`
 * flags each path's nulls, and the flag is ordered by ahead of the value itself.
 */
export function sortBy(terms: readonly SortTerm[]): MongoSortPlan {
  const sort: Record<string, 1 | -1> = {};
  const values: Record<string, unknown> = {};
  for (const { path, direction, none } of terms) {
    const order = direction?.desc ? -1 : 1;
    if (none != null) {
      // A value a missing row counts as is no null to place.
      const counted = tempField('sort', path);
      values[counted] = { $ifNull: [`$${path}`, none] };
      sort[counted] = order;
      continue;
    }
    if (direction?.nulls) {
      const flag = tempField('nulls', path);
      values[flag] = { $cond: [isNullExpr(`$${path}`), 1, 0] };
      // The flag holds 1 for a null, so ordering by it descending brings the null block to the front.
      sort[flag] = direction.nulls === 'first' ? -1 : 1;
    }
    sort[path] = order;
  }
  return { sort, stages: hasKeys(values) ? [{ $addFields: values }] : [] };
}

/** Adds `expr` to `filter`'s `$expr`, `AND`ed with any already there. */
function andExpr(filter: Record<string, unknown>, expr: unknown): void {
  filter['$expr'] = filter['$expr'] ? { $and: [filter['$expr'], expr] } : expr;
}

/**
 * Refuses a `$text` naming fewer fields than its index covers: MongoDB searches every one, so it would answer by a field
 * the query, or an API's `wire`, leaves out.
 */
function assertWholeTextIndex<E>(meta: EntityMeta<E>, search: QueryTextSearchOptions<E>): void {
  const named = namedKeys(search.$fields);
  const index = named.length ? meta.indexes?.find(({ type }) => type === 'fulltext') : undefined;
  const missing = index?.entries.flatMap(({ column }) => (column && !named.includes(column) ? [column] : [])) ?? [];
  if (missing.length) {
    throw new UqlUsageError(
      `$text on '${meta.entity.name}' searches every field its index covers on MongoDB, so $fields has to name '${missing.join("', '")}' too`,
    );
  }
}

/** A `$where` as MongoDB runs it, the lookups its relations need with it, and an ordering, which a relation's aggregate reads too. */
export abstract class MongoFilterDialect extends MongoConditionDialect {
  /** Where a read of `meta` takes its rows, a plain view's its source's: a layer above, which reads views, answers. */
  public abstract rowSource<E>(meta: EntityMeta<E>): MongoRows;

  /**
   * The scope every statement reads, refusing an entity storing an aggregate: triggers keep its column, and MongoDB
   * runs none, so it would read a value nothing kept.
   */
  protected override scopedWhere<E>(
    meta: EntityMeta<E>,
    where?: QueryWhere<E>,
    opts?: StatementOptions,
  ): QueryWhere<E> {
    const [stored] = meta.storedAggregates ?? [];
    if (stored) {
      throw new UqlUsageError(
        `'${meta.entity.name}.${stored.key}' is stored, a column triggers keep, and MongoDB runs no trigger. ` +
          "Drop '.stored()' to have it read on each query.",
      );
    }
    return super.scopedWhere(meta, where, opts);
  }

  public where<E extends Document>(
    entity: AbstractType<E>,
    where: QueryWhere<E> = {},
    opts: StatementOptions = {},
  ): Filter<E> {
    const meta = getMeta(entity);
    // Filters are applied once, here at the scope entry point; recursion uses `renderFilter`.
    return this.renderFilter(entity, this.scopedWhere(meta, where, opts));
  }

  /** The stages finding the rows `where` matches, which every pipeline starts with: {@link matched}'s. */
  public matchStages<E extends Document>(
    entity: AbstractType<E>,
    where?: QueryWhere<E>,
    opts?: StatementOptions,
  ): MongoAggregationPipelineEntry<Document>[] {
    return this.matched(entity, where, opts).stages;
  }

  /**
   * The stages finding the rows `where` matches: the `$lookup` each relation condition needs, into a {@link tempField}
   * so `$or` keeps its meaning, each relation aggregate it reads, and the `$match` reading them; ahead of them all a
   * `$text`, which MongoDB takes in the first stage alone. Its fields filled are kept, so a later stage neither repeats
   * nor reuses one.
   */
  protected matched<E extends Document>(
    entity: AbstractType<E>,
    where: QueryWhere<E> = {},
    opts: StatementOptions = {},
  ): Lookup {
    const { stages, temps } = newLookup();
    const filter = this.renderFilter(entity, this.scopedWhere(getMeta(entity), where, opts), { stages, temps });
    const matching = (part: object) => (hasKeys(part) ? [{ $match: part }] : []);
    if (!stages.length || !filter.$text) {
      return { stages: [...stages, ...matching(filter)], temps };
    }
    const { $text, ...rest } = filter;
    return { stages: [{ $match: { $text } }, ...stages, ...matching(rest)], temps };
  }

  /**
   * Renders a `$where` tree without applying entity filters (used for same-scope group-operator
   * recursion). A relation, or a relation aggregate, needs `$lookup` stages, so it is only accepted
   * when `lookup` is given - a plain `find`/`updateMany` filter has nowhere to put them.
   */
  protected renderFilter<E extends Document>(
    entity: AbstractType<E>,
    where: QueryWhere<E> = {},
    lookup?: Lookup,
  ): Filter<E> {
    const meta = getMeta(entity);
    const filter: Record<string, unknown> = {};
    for (const [rawKey, rawVal] of Object.entries(where)) {
      const term = whereTerm(meta, rawKey, rawVal);
      switch (term.kind) {
        case 'group':
          this.appendLogicalOperator(filter, entity, term.op, term.clauses, lookup);
          continue;
        case 'text': {
          this.assertTextSearchable(meta);
          assertWholeTextIndex(meta, term.search);
          const { $value, $config } = term.search;
          filter['$text'] = { $search: $value, ...($config && { $language: textLanguage($config) }) };
          continue;
        }
        case 'subquery':
          throw rawRefusal('$where');
        case 'relation':
          assertNoRaw(rawVal, '$where');
          if (!lookup) {
            throw new UqlUsageError(`filtering by relation '${rawKey}' is not supported here on MongoDB`);
          }
          andExpr(filter, this.relationExpression(meta, rawKey, rawVal, lookup));
          continue;
      }
      if (term.kind === 'field' && subqueryAggregateOf(term.field)) {
        if (!lookup) {
          throw new UqlUsageError(`filtering by relation aggregate '${rawKey}' is not supported here on MongoDB`);
        }
        this.appendAggregateField(meta, rawKey, lookup);
      }
      const condition = this.compared(meta, rawKey, rawVal);
      const key = this.pathOf(meta, rawKey);
      if (!holdsSql(condition) && !isPlainObject(condition) && !Array.isArray(condition)) {
        filter[key] = condition;
        continue;
      }
      const operators = this.nativeOperators(condition);
      const native = everyOperator(operators.filter((operator) => !needsExpression(operator)));
      if (hasKeys(native)) {
        filter[key] = native;
      }
      for (const operator of operators.filter(needsExpression)) {
        andExpr(filter, this.conditionExpression(`$${key}`, operator, this.operandOf(meta)));
      }
    }
    return filter as Filter<E>;
  }

  /**
   * `filter` as an expression matching the same documents, for where no `$match` can sit: a `$group`'s `$cond`. Made of
   * what {@link renderFilter} writes, so a condition means there what it means in a filter.
   */
  protected filterExpression(filter: Record<string, unknown>): unknown {
    const each = (filters: unknown) => (filters as Record<string, unknown>[]).map((it) => this.filterExpression(it));
    return allOf(
      Object.entries(filter).map(([key, value]) => {
        switch (key) {
          case '$and':
          case '$or':
            return { [key]: each(value) };
          case '$nor':
            return { $not: [{ $or: each(value) }] };
          case '$expr':
            return value;
          case '$text':
            throw new UqlUsageError("aggregate $where operator '$text' is not supported on MongoDB");
          default:
            return this.conditionExpression(`$${key}`, value);
        }
      }),
    );
  }

  /**
   * Renders `$and`/`$or`/`$not`/`$nor` into `filter`, both negations as MongoDB's `$nor` (a `$not`'s clauses
   * wrapped in one `$and`), dropping empty clauses, since MongoDB refuses an empty operator.
   */
  private appendLogicalOperator<E extends Document>(
    filter: Record<string, unknown>,
    entity: AbstractType<E>,
    key: QueryGroupOp,
    clauses: QueryWhereArray<E>,
    lookup?: Lookup,
  ): void {
    const { join, negate } = GROUP_OPS[key];
    const parts = clauses
      .map((clause) => {
        assertNoRaw(clause, '$where');
        return this.renderFilter(entity, clause, lookup);
      })
      .filter(hasKeys);

    if (!parts.length) {
      return;
    }

    if (!negate) {
      filter[key] = parts;
      return;
    }

    const negated = join === '$and' && parts.length > 1 ? [{ $and: parts }] : parts;
    filter['$nor'] = [...((filter['$nor'] as Filter<E>[]) ?? []), ...negated];
  }

  /**
   * One relation condition as an expression over the correlated `$lookup` it adds to `lookup`: a row exists
   * for a plain filter, the row count compared for a `$size`. The target's (and, for ManyToMany, the
   * junction's) own filters scope the lookup, so a relation subquery can no more read out-of-scope rows
   * than a direct query on the target can.
   */
  protected relationExpression<E>(
    meta: EntityMeta<E>,
    relKey: string,
    val: unknown,
    lookup: Lookup,
  ): Record<string, unknown> {
    const sizeVal = parseRelationSize(val);
    const temp = tempField('cond', lookup.temps.length);
    // An existence is told by one row's key: the document would only travel on through the sort.
    const tail =
      sizeVal === undefined ? [{ $limit: 1 }, { $project: { _id: 1 } }] : [{ $count: AGGREGATE_VALUE_ALIAS }];
    const where = (sizeVal === undefined ? val : {}) as QueryWhere<object>;
    lookup.temps.push(temp);
    lookup.stages.push(this.relationLookup(meta, relationOf(meta, relKey), where, temp, tail));
    return sizeVal === undefined ? this.tally(temp, '$exists') : compareCount(this.tally(temp), sizeVal);
  }

  /**
   * The correlated `$lookup` for the target rows of one relation `where` narrows, as `temp`: straight at
   * the target, or for a many-to-many from inside its junction's rows. The caller's filter bypass is not
   * passed down, as on the SQL dialects. `tail` decides what the lookup leaves behind - a row to test for
   * existence, or a `$count` - so a filter and an ordering build the same stage.
   */
  private relationLookup<E>(
    meta: EntityMeta<E>,
    relOpts: RelationMeta,
    where: QueryWhere<object>,
    temp: string,
    tail: MongoAggregationPipelineEntry<Document>[],
  ): MongoAggregationPipelineEntry<Document> {
    const relEntity = relOpts.entity();
    const relMeta = getMeta(relEntity);
    // A relation the target's own scope reads is looked up inside this one, as deep as it goes.
    const targetMatch = this.matchStages(relEntity, where);
    if (!relOpts.through) {
      return this.lookupRows(relMeta, this.joinKeys(meta, relMeta, relOpts), [...targetMatch, ...tail], temp);
    }
    const junction = this.junctionOf(meta, relOpts, relMeta, relOpts.through());
    const target = this.lookupRows(
      relMeta,
      { localField: junction.target, foreignField: ID_KEY },
      [...targetMatch, { $limit: 1 }],
      REL_NESTED_KEY,
    );
    return this.lookupRows(
      junction.meta,
      junction.keys,
      [...junction.scope, target, { $match: { [`${REL_NESTED_KEY}.0`]: { $exists: true } } }, ...tail],
      temp,
    );
  }

  /**
   * The junction a many-to-many reaches its targets through: the lookup keys matching a parent's rows of
   * it, its own filters, since a soft-deleted link is not a link, and the field holding each target's id.
   * Each end is one field matched against one `_id`, so both sides must be sole-keyed.
   */
  protected junctionOf<E>(
    meta: EntityMeta<E>,
    relOpts: RelationMeta,
    relMeta: EntityMeta<Document>,
    through: AbstractType<Document>,
  ) {
    const throughMeta = getMeta(through);
    assertSoleId(meta, 'MongoDB');
    assertSoleId(relMeta, 'MongoDB');
    const [parentJoin] = parentJoins(relOpts, meta.ids.length);
    const [{ column: targetColumn }] = targetJoins(relOpts, meta.ids.length);
    return {
      meta: throughMeta,
      keys: { localField: ID_KEY, foreignField: this.columnOf(throughMeta, parentJoin.column) },
      scope: this.matchStages(through),
      target: this.columnOf(throughMeta, targetColumn),
    };
  }

  /**
   * The relation aggregate `key` computes, put where {@link pathOf} reads it by the stages {@link aggregateStages}
   * builds from the same spec SQL renders as a subquery. Once however many clauses read it; a key computing none
   * adds nothing.
   */
  protected appendAggregateField<E>(meta: EntityMeta<E>, key: string, lookup: Lookup): void {
    const spec = subqueryAggregateOf(findField(meta, key));
    const temp = tempField('field', key);
    if (!spec || lookup.temps.includes(temp)) {
      return;
    }
    lookup.stages.push(...this.aggregateStages(meta, spec, temp));
    lookup.temps.push(temp);
  }

  /**
   * One relation aggregate on the document as `temp`: the correlated lookup that reads the related rows - narrowed,
   * ordered and capped as the spec says - ending in the tally or total it wants, and the `$addFields` reading that
   * back in its place, `0` or `null` where the lookup matched nothing.
   */
  protected aggregateStages<E>(
    meta: EntityMeta<E>,
    spec: RelationAggregateSpec,
    temp: string,
  ): MongoAggregationPipelineEntry<Document>[] {
    const relOpts = relationOf(meta, spec.relation as RelationKey<E>);
    const relMeta = getMeta(relOpts.entity());
    const page = spec.op === '$exists' ? EXISTENCE_PAGE : (spec.page ?? {});
    // A many-to-many's lookup runs over its junction's rows, each carrying its target: read as that
    // target, so the page's order and the aggregate reach the target's own fields.
    const targets = relOpts.through ? [{ $replaceRoot: { newRoot: { $arrayElemAt: [`$${REL_NESTED_KEY}`, 0] } } }] : [];
    const tail = [
      ...targets,
      ...this.sortStages(this.sortPlan(relOpts.entity(), page)),
      ...this.pagerStages(page),
      spec.field
        ? {
            $group: {
              _id: null,
              [AGGREGATE_VALUE_ALIAS]: {
                [spec.op]: spec.search
                  ? vectorDistanceExpr(
                      this.columnOf(relMeta, spec.field),
                      spec.search.$vector,
                      vectorDistanceOf(relMeta, spec.field, spec.search),
                    )
                  : `$${this.columnOf(relMeta, spec.field)}`,
              },
            },
          }
        : { $count: AGGREGATE_VALUE_ALIAS },
    ];
    return [
      this.relationLookup(meta, relOpts, spec.where ?? {}, temp, tail),
      { $addFields: { [temp]: this.tally(temp, spec.op) } },
    ];
  }

  /**
   * The value a lookup left in `temp`, which holds no row at all where nothing matched, so it reads what
   * {@link AGGREGATE_OPS} says over no rows. An existence is whether the lookup found its one row.
   */
  private tally(temp: string, op: RelationAggregateOp = '$count'): Record<string, unknown> {
    if (op === '$exists') {
      return { $gt: [{ $size: `$${temp}` }, 0] };
    }
    return { $ifNull: [{ $arrayElemAt: [`$${temp}.${AGGREGATE_VALUE_ALIAS}`, 0] }, AGGREGATE_OPS[op].overNoRows] };
  }

  /**
   * The correlated join for a single-valued or one-to-many relation. MongoDB runs a lookup's `pipeline`
   * after its own localField/foreignField match, so the target's filters layer on top of the join
   * condition with no `let`/`$expr` rewrite: m1 joins the parent's FK to the target's `_id`, every other
   * direction joins the parent's `_id` to the target's FK.
   */
  protected joinKeys<E, R extends Document>(
    meta: EntityMeta<E>,
    relMeta: EntityMeta<R>,
    relOpts: RelationMeta,
  ): LookupKeys {
    if (holdsForeignKey(relOpts)) {
      // The target's side, not this entity's: a lookup matches one `localField` against one
      // `foreignField`, so a composite target would join on its first column alone and gather the
      // rows of every key that agrees on it. The other branch is refused by `columnOf` below, whose
      // key *is* an id column; this one names a plain foreign key, so it has to say so itself.
      assertSoleId(relMeta, 'MongoDB');
      return { localField: this.columnOf(meta, relOpts.references[0].local), foreignField: ID_KEY };
    }
    return { localField: ID_KEY, foreignField: this.columnOf(relMeta, relOpts.references[0].foreign) };
  }

  /**
   * A `$lookup` of `meta`'s rows matching `keys`, then running `pipeline`. A plain view's rows are its stages, so the
   * match follows them as an expression: as `localField` does, an array key matches any of its elements.
   */
  protected lookupRows<R>(
    meta: EntityMeta<R>,
    { localField, foreignField }: LookupKeys,
    pipeline: MongoAggregationPipelineEntry<Document>[],
    as: string,
  ): MongoAggregationPipelineEntry<Document> {
    const { collection: from, stages } = this.rowSource(meta);
    if (!stages.length) {
      return { $lookup: { from, localField, foreignField, ...(pipeline.length && { pipeline }), as } };
    }
    const key = `$$${LOOKUP_KEY_VAR}`;
    const keys = { $cond: [{ $isArray: key }, key, [key]] };
    const match = { $match: { $expr: { $in: [`$${foreignField}`, keys] } } };
    return {
      $lookup: { from, let: { [LOOKUP_KEY_VAR]: `$${localField}` }, pipeline: [...stages, match, ...pipeline], as },
    };
  }

  /**
   * A find's ordering, each term read off the field its lookups and scores put on the document. `ranked` is a field
   * holding a vector distance, ordered by first.
   */
  protected sortPlan<E extends Document>(
    entity: AbstractType<E>,
    { $select: select, $sort: sort, $populate: populate, $where: where, $distinct: distinct }: Query<E>,
    ranked?: string,
  ): MongoSortPlan {
    const meta = getMeta(entity);
    const nearest: Record<string, 1> = ranked ? { [ranked]: 1 } : {};
    const terms: SortTerm[] = [];
    // Refused as the SQL dialects refuse it, before MongoDB answers a missing score with its own error.
    if (sort?.$text) {
      rankedTextSearch(where);
    }
    // The same join set the lookups are built from, so what an ordering may address and what the
    // pipeline actually produces cannot drift apart - `$sort` contributes its own to-one joins here
    // exactly as it does on the SQL dialects.
    const joins = resolveQueryJoins(meta, { $populate: populate, $sort: sort });
    const steps = sortSteps(meta, sort, {
      joins,
      aliases: () => new Set([ranked, textSortOf(sort)?.project]),
      // A `$lookup` is what puts the relation's fields on the document, and only `$populate` asks for one: ordering by
      // a relation nothing looked up reads a field that is not there, which MongoDB ranks as all-equal.
      unjoinable: (path) =>
        `cannot $sort by relation '${path}' on MongoDB unless it is populated: only $populate adds its fields to the document`,
    });
    for (const step of steps) {
      if (distinct && step.kind !== 'text') {
        assertDistinctStep(step);
      }
      switch (step.kind) {
        case 'text':
          terms.push({ path: step.project ?? TEXT_SCORE_ALIAS, direction: step.direction });
          break;
        // The queried entity's first vector search is lifted out into `$vectorSearch` before this walk, so one found
        // here is a second one.
        case 'vector':
          throw new UqlUsageError(
            `cannot $sort by a second vector '${step.key}' on MongoDB: $vectorSearch ranks by one`,
          );
        case 'aggregate':
          // The value rides on a field the read's own pipeline adds, which only the queried entity's has: a nested one
          // is built inside its parent's `$lookup`, with no parent document left to hang it off.
          if (step.join) {
            throw new UqlUsageError(`$sort by '${sortAggregateName(step)}' is only supported on the queried entity`);
          }
          if (step.spec.search) {
            nearest[sortAggregateField(step.spec)] = 1;
          } else {
            terms.push({ path: sortAggregateField(step.spec), direction: step.direction });
          }
          break;
        case 'column': {
          const { join, key } = step;
          if (!step.member) {
            // Ordered by already where it is the distance ranking first.
            if (!(key in nearest)) {
              terms.push({ path: key, direction: step.direction });
            }
            break;
          }
          const { direction } = step;
          if (join) {
            const aggregate = subqueryAggregateOf(findField(join.meta, key));
            const none = aggregate && AGGREGATE_OPS[aggregate.op].overNoRows;
            terms.push({ path: `${joinedPath(join)}.${this.joinedSortPath(join, key)}`, direction, none });
          } else {
            // Distinct rows are grouped by what they select, a relation aggregate under its own column.
            const grouped = distinct && select && subqueryAggregateOf(findField(meta, key));
            terms.push({ path: grouped ? this.columnOf(meta, key) : this.pathOf(meta, key), direction });
          }
        }
      }
    }
    const plan = sortBy(terms);
    // A vector distance is the primary ordering wherever it appears, as on the SQL dialects.
    return { ...plan, sort: { ...nearest, ...plan.sort } };
  }

  /**
   * Where an ordering reads `key` off a joined row. One narrowed by its own `$select` carries the columns the ordering
   * reads beside it, whether or not it selects them too: see `MongoReadDialect.carriedStages`.
   */
  private joinedSortPath({ meta, query }: QueryJoin, key: string): string {
    const path = this.pathOf(meta, key);
    const [column, ...rest] = path.split('.');
    return query.$select && column !== TEMP_FIELD ? [tempField('key', column), ...rest].join('.') : path;
  }

  /** An ordering as stages: the flags its placements order by travel with the `$sort`, wherever a pipeline puts it. */
  protected sortStages({ sort, stages }: MongoSortPlan): MongoAggregationPipelineEntry<Document>[] {
    return hasKeys(sort) ? [...stages, { $sort: sort }] : [];
  }

  /**
   * The `$skip`/`$limit` stages of a page, each checked: `/http` hands a page over untyped. MongoDB refuses a `$limit`
   * of `0`, so a page of none matches nothing.
   */
  public pagerStages(q: QueryPager): MongoAggregationPipelineEntry<Document>[] {
    return [
      ...(q.$skip === undefined ? [] : [{ $skip: assertNonNegativeInteger(q.$skip, '$skip') }]),
      ...(q.$limit === undefined
        ? []
        : [assertNonNegativeInteger(q.$limit, '$limit') ? { $limit: q.$limit } : { $match: { $expr: false } }]),
    ];
  }
}
