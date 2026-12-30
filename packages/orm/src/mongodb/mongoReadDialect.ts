import type { Document, Sort } from 'mongodb';
import {
  TEMP_FIELD,
  tempField,
  sortAggregateField,
  TEXT_SCORE_ALIAS,
  NEAREST_DISTANCE_ALIAS,
} from '../dialect/aliases.js';
import { getMeta, relationOf, soleIdOf } from '../entity/index.js';
import { queriedView, findField, findMember, findRelation } from '../entity/metadata/lookup.js';
import { isSelectList, normalizeScalarFieldSelection } from '../query/clauses.js';
import { type QueryJoin, type QueryJoins, relationSortTerms, resolveQueryJoins } from '../query/queryJoins.js';
import {
  countedRelations,
  getRelationRequestSummary,
  parseRelationAtKey,
  populatesRelations,
} from '../query/relationQuery.js';
import {
  findVectorIndex,
  findVectorSort,
  textSortOf,
  indexedDistance,
  vectorDistanceOf,
  vectorCandidates,
} from '../query/search.js';
import type {
  EntityMeta,
  Query,
  StatementOptions,
  QuerySelectValue,
  QuerySortMap,
  QueryVectorSearch,
  RelationKey,
  RelationQuery,
  AbstractType,
} from '../type/index.js';
import { COUNT_RESULT_KEY } from '../type/query.js';
import { subqueryAggregateOf, hasKeys, isRecord, omitKeys, someKey } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { rawRefusal, assertReadable } from './mongoConditionDialect.js';
import { MongoFilterDialect } from './mongoFilterDialect.js';
import {
  type MongoAggregationPipelineEntry,
  type MongoSortPlan,
  type Lookup,
  newLookup,
  fillsTemps,
  unsetOf,
  joinField,
  relationField,
  joinedPath,
  ID_KEY,
} from './mongoPipeline.js';
import { vectorDistanceExpr } from './vectorDistance.js';

/** How a read runs: its pipeline, or the ordering of the `find` cursor where one expresses it. */
export type MongoRead = { readonly pipeline: MongoAggregationPipelineEntry<Document>[] } | { readonly sort: Sort };

/** What a read adds to the document it enters with: see {@link MongoReadDialect.readStages}. */
type MongoReadParts = {
  /** The stages finding its rows, the {@link tempField}s they fill not to be filled again. */
  readonly found: Lookup;
  readonly sort: MongoSortPlan;
  readonly pager: MongoAggregationPipelineEntry<Document>[];
  readonly scores: readonly MongoScore[];
};

/** A score as a field, a vector search's or a text search's: `value` computes it, a `$meta` or an expression. */
type MongoScore = { readonly field: string; readonly value: Document; readonly temporary?: boolean };

type ExtractedVectorSort<E> = {
  readonly vectorKey: string;
  readonly vectorSearch: QueryVectorSearch;
  readonly regularSort: QuerySortMap<E>;
};

/** Whether a join drops the rows it finds no match for, being `$required` or joining a relation that is. */
function requiresMatch(join: QueryJoin, joins: QueryJoins): boolean {
  return join.required || [...joins.values()].some((it) => it.parent === join && requiresMatch(it, joins));
}

/** Atlas rejects a `$vectorSearch` asking for more candidates than this. */
const MAX_NUM_CANDIDATES = 10_000;

/** `$text` runs only as a pipeline's first stage, which a relation's, inside its `$lookup`, never is. */
function assertNoRelationText(path: string, query: Query<object>): void {
  if (query.$where?.$text !== undefined || query.$sort?.$text !== undefined) {
    throw new UqlUsageError(`cannot $text search relation '${path}' on MongoDB: $text runs only on the queried entity`);
  }
}

/** A find as a pipeline: its projection, joins, relations, page, and vector and text search. */
export abstract class MongoReadDialect extends MongoFilterDialect {
  public select<E extends Document>(entity: AbstractType<E>, select?: QuerySelectValue<E>): Record<string, 0 | 1> {
    const meta = getMeta(entity);
    if (!select) {
      return {};
    }
    if (isSelectList(select)) {
      throw rawRefusal('$select');
    }
    const fields = normalizeScalarFieldSelection(meta, select);
    // Projected by column, not by field key; `normalizeId` maps them back on the way out.
    const projection = fields.reduce<Record<string, 0 | 1>>((acc, key) => {
      // A computed field that writes SQL has nothing in the document to project: refused when `$select`
      // names it, skipped otherwise. A relation aggregate's `1` gives way to where `answerStages` reads it from.
      const field = findField(meta, key);
      if (field?.computed && !subqueryAggregateOf(field)) {
        if (key in select) {
          assertReadable(meta, key);
        }
        return acc;
      }
      acc[this.columnOf(meta, key)] = 1;
      return acc;
    }, {});
    // MongoDB returns `_id` unless it is explicitly excluded, so a projection without the key sets `_id: 0`,
    // the one inclusion/exclusion mix MongoDB allows. This returns the same fields a SQL engine would, and is
    // what makes `$select: { id: false }` work at all. An entity with no key never reads `_id`.
    const key = meta.ids.length ? soleIdOf(meta, 'MongoDB') : undefined;
    if (!key || !fields.includes(key)) {
      projection[ID_KEY] = 0;
    }
    return projection;
  }

  /** The stages a `$sort` by a relation's aggregate needs: its size, or its row nearest a vector, where the `$sort` reads it. */
  private sortAggregateStages<E extends Document>(
    entity: AbstractType<E>,
    sort: QuerySortMap<E> | undefined,
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    return Object.entries(sort ?? {}).flatMap(([key, value]) =>
      findRelation(meta, key)
        ? relationSortTerms(key, key, value).aggregates.flatMap(({ spec }) =>
            this.aggregateStages(meta, spec, sortAggregateField(spec)),
          )
        : [],
    );
  }

  /** The relation aggregates a read sorts by, which it needs on the document before its page. */
  private sortedAggregates<E>(meta: EntityMeta<E>, sort: object | undefined): string[] {
    return Object.keys(sort ?? {}).filter((key) => subqueryAggregateOf(findField(meta, key)));
  }

  /** `found` with the relation aggregates `sort` orders by, computed for the rows it matched alone. */
  private withSorted<E>(meta: EntityMeta<E>, found: Lookup, sort: object | undefined): Lookup {
    for (const key of this.sortedAggregates(meta, sort)) {
      this.appendAggregateField(meta, key, found);
    }
    return found;
  }

  /** The relation aggregates a read projects. */
  private selectedAggregates<E>(meta: EntityMeta<E>, select: QuerySelectValue<E> | undefined): string[] {
    const projected = normalizeScalarFieldSelection(meta, isSelectList(select) ? undefined : select);
    return projected.filter((key) => subqueryAggregateOf(findField(meta, key)));
  }

  /**
   * The lookups reading each to-many a query populates, the tally of each `$count` and each relation aggregate it
   * selects but those `read` holds, which neither drop nor reorder a row, so they run over a page alone.
   * [The design](../../../../architecture/relations-in-one-statement.md).
   */
  private relationReadStages<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    read: readonly string[],
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const selected = newLookup(read);
    for (const key of this.selectedAggregates(meta, q.$select)) {
      this.appendAggregateField(meta, key, selected);
    }
    const toMany = getRelationRequestSummary(meta, q.$populate).toManyKeys.flatMap((relKey) =>
      this.toManyLookup(meta, relKey, parseRelationAtKey(relKey, q.$populate).query),
    );
    const counts = countedRelations(meta, q.$count).flatMap(({ relKey, where }) =>
      this.aggregateStages(meta, { relation: relKey, op: '$count', where }, tempField('count', relKey)),
    );
    return [...toMany, ...counts, ...selected.stages];
  }

  /**
   * A to-many's rows as a lookup running their own read, whose filters, ordering and page apply per
   * parent inside it. A many-to-many reads its targets, each once, by the ids its junction pairs the
   * parent with, parked in a temporary field of the parent's.
   */
  private toManyLookup<E>(
    meta: EntityMeta<E>,
    relKey: RelationKey<E>,
    query: RelationQuery,
  ): MongoAggregationPipelineEntry<Document>[] {
    const relOpts = relationOf(meta, relKey);
    const relEntity = relOpts.entity();
    const relMeta = getMeta(relEntity);
    assertNoRelationText(relKey, query);
    const read = this.aggregationPipeline(relEntity, query);
    if (!relOpts.through) {
      return [this.lookupRows(relMeta, this.joinKeys(meta, relMeta, relOpts), read, relationField(relKey))];
    }
    const junction = this.junctionOf(meta, relOpts, relMeta, relOpts.through());
    const temp = tempField('rel', relKey);
    return [
      this.lookupRows(junction.meta, junction.keys, [...junction.scope, { $project: { [junction.target]: 1 } }], temp),
      this.lookupRows(
        relMeta,
        { localField: `${temp}.${junction.target}`, foreignField: ID_KEY },
        read,
        relationField(relKey),
      ),
    ];
  }

  /** Whether a `$sort` reads a relation, which is what forces the lookups to run before it. */
  private sortsRelations<E extends Document>(entity: AbstractType<E>, sort: QuerySortMap<E> | undefined): boolean {
    if (!sort) {
      return false;
    }
    const meta = getMeta(entity);
    return someKey(sort, (key) => !!findRelation(meta, key));
  }

  /**
   * How a read runs, its ordering read once for both the routing and the run: the one place
   * deciding how a read is scored and ranked, a root vector search through Atlas.
   */
  public readPlan<E extends Document>(entity: AbstractType<E>, q: Query<E>, opts?: StatementOptions): MongoRead {
    // A plain view's rows are a pipeline already, which no `$vectorSearch` can lead: its distance is computed.
    if (queriedView(getMeta(entity))) {
      return { pipeline: this.aggregationPipeline(entity, q, opts) };
    }
    const vector = this.extractVectorSort(q.$sort);
    if (vector) {
      return { pipeline: this.vectorSearchPipeline(entity, q, vector, opts) };
    }
    const sort = this.sortPlan(entity, q);
    return this.readsThroughPipeline(entity, q, sort, opts)
      ? { pipeline: this.scanPipeline(entity, q, opts, sort, []) }
      : { sort: sort.sort };
  }

  /**
   * Whether a read needs stages a `find` cursor cannot express: a lookup to populate, count, filter or
   * order by a relation, one to build a relation aggregate, and the grouping `$distinct` is.
   */
  private readsThroughPipeline<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    sort: MongoSortPlan,
    opts: StatementOptions | undefined,
  ): boolean {
    const meta = getMeta(entity);
    return (
      !!q.$distinct ||
      hasKeys(q.$count) ||
      populatesRelations(q.$populate) ||
      this.constrainsRelations(entity, q.$where, opts) ||
      this.sortsRelations(entity, q.$sort) ||
      this.sortedAggregates(meta, q.$sort).length > 0 ||
      this.selectedAggregates(meta, q.$select).length > 0 ||
      // A placement is a field the pipeline adds and orders by; a `find` cursor can add none.
      sort.stages.length > 0 ||
      textSortOf(q.$sort) !== undefined
    );
  }

  /**
   * Build an aggregation pipeline for vector similarity search.
   * `$vectorSearch` is always the first stage; `$where` is merged into its `filter`.
   */
  private vectorSearchPipeline<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    vectorSort: ExtractedVectorSort<E>,
    opts?: StatementOptions,
  ): MongoAggregationPipelineEntry<Document>[] {
    // Atlas ranks the rows already, so the exact distance is computed only where something reads it: its `$project`, or
    // an ordering of its own, by the other keys, which only break its ties, or of distinct rows, whose group keeps none.
    const ranks = hasKeys(vectorSort.regularSort) || !!q.$distinct;
    const nearest = (vectorSort.vectorSearch.$project !== undefined || ranks) && this.nearestScore(entity, vectorSort);
    const found = newLookup();
    found.stages.push(this.buildVectorSearchStage(entity, vectorSort, q, opts));
    return this.readStages(entity, q, {
      found: this.withSorted(getMeta(entity), found, q.$sort),
      // `$vectorSearch` has already applied `$limit`, over the rows skipped here too.
      pager: this.pagerStages({ $skip: q.$skip }),
      sort: this.sortPlan(
        entity,
        { ...q, $sort: vectorSort.regularSort },
        nearest && ranks ? nearest.field : undefined,
      ),
      scores: nearest ? [nearest] : [],
    });
  }

  /** A read as a pipeline, whether or not a `find` cursor would express it. */
  public aggregationPipeline<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    opts?: StatementOptions,
  ): MongoAggregationPipelineEntry<Document>[] {
    // A vector search here is one no `$vectorSearch` lifted, a relation's inside its lookup, which Atlas cannot reach.
    const vector = this.extractVectorSort(q.$sort);
    const nearest = vector && this.nearestScore(entity, vector);
    const sort = this.sortPlan(entity, vector ? { ...q, $sort: vector.regularSort } : q, nearest?.field);
    return this.scanPipeline(entity, q, opts, sort, nearest ? [nearest] : []);
  }

  /** The pipeline of a read no `$vectorSearch` enters, given its ordering and vector score. */
  private scanPipeline<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    opts: StatementOptions | undefined,
    sort: MongoSortPlan,
    nearest: readonly MongoScore[],
  ): MongoAggregationPipelineEntry<Document>[] {
    // Sorted as a field, which goes either way where a `$meta` sort only descends.
    const text = textSortOf(q.$sort);
    const scores = [
      ...nearest,
      ...(text
        ? [{ field: text.project ?? TEXT_SCORE_ALIAS, value: { $meta: 'textScore' }, temporary: !text.project }]
        : []),
    ];
    const found = this.withSorted(getMeta(entity), this.matched(entity, q.$where, opts), q.$sort);
    return this.readStages(entity, q, { found, sort, pager: this.pagerStages(q), scores });
  }

  /** A vector search's exact distance, by its metric, as a score to rank by: its `$project`, else a temporary field. */
  private nearestScore<E extends Document>(entity: AbstractType<E>, vector: ExtractedVectorSort<E>): MongoScore {
    const { vectorKey, vectorSearch } = vector;
    const meta = getMeta(entity);
    const metric = vectorDistanceOf(meta, vectorKey, vectorSearch);
    const value = vectorDistanceExpr(this.columnOf(meta, vectorKey), vectorSearch.$vector, metric);
    const field = vectorSearch.$project ?? NEAREST_DISTANCE_ALIAS;
    return { field, value, temporary: vectorSearch.$project === undefined };
  }

  /**
   * A read's pipeline, in the one order that works: its rows found, the lookups an ordering or a `$required` relation
   * reads, the sort and page, what the page's rows alone need, and the answer. What it computes for itself is under
   * {@link TEMP_FIELD}, wherever computed, so one removal at the end takes out all the answer does not leave behind.
   */
  private readStages<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    { found, sort: ordering, pager, scores }: MongoReadParts,
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const joins = resolveQueryJoins(meta, q);
    const joined = this.lookupStages(meta, joins, { ...q.$sort });
    const lookups = [...joined.stages, ...this.sortAggregateStages(entity, q.$sort)];
    const related = this.relationReadStages(entity, q, found.temps);
    const sort = this.sortStages(ordering);
    const projected = scores.filter((score) => !score.temporary).map((score) => score.field);
    for (const field of projected) {
      this.assertProjectable(meta, field);
    }
    // The score becomes a real field before anything reads it, so what follows treats it like any other.
    const scored = scores.length
      ? [{ $addFields: Object.fromEntries(scores.map((score) => [score.field, score.value])) }]
      : [];
    const answer = this.answerStages(entity, q, projected);

    // `$distinct` inverts the usual order twice over: the projection decides which columns make two
    // rows the same, so it has to run *before* the grouping, and the grouping collapses rows, so the
    // ordering and the page have to run after it to address the set the caller actually receives.
    const dedup = q.$distinct ? this.distinctStages(answer) : [];
    if (dedup.length && projected.length < scores.length) {
      throw new UqlUsageError(
        'cannot $sort by a vector distance or text score with $distinct unless it is projected: distinct rows are ordered only by selected columns',
      );
    }

    // A `$required` relation drops parents when it unwinds, and an ordering may read a field only a
    // lookup produces: either one puts the lookups first, as an INNER JOIN does. Otherwise paging
    // first is equivalent and spares the lookups the rows it cuts.
    const lookupsFirst =
      this.sortsRelations(entity, q.$sort) || [...joins.values()].some((join) => requiresMatch(join, joins));
    const stages = dedup.length
      ? [...found.stages, ...scored, ...lookups, ...related, ...answer, ...dedup, ...sort, ...pager]
      : [
          ...found.stages,
          ...scored,
          ...(lookupsFirst ? [...lookups, ...sort, ...pager] : [...sort, ...pager, ...lookups]),
          ...related,
          ...answer,
        ];
    // A projection leaves the pipeline's own values behind by naming none of them, so only what runs after it adds any.
    const unprojected = dedup.length ? sort : q.$select ? [] : stages;
    return [...stages, ...unsetOf([...(fillsTemps(unprojected) ? [TEMP_FIELD] : []), ...joined.temps])];
  }

  /**
   * What a row answers with, off what its pipeline computed: each relation aggregate and `$count` under its own name,
   * and, where the query narrows, nothing it did not ask for but `kept`.
   */
  private answerStages<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    kept: readonly string[],
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const aggregates = this.selectedAggregates(meta, q.$select).map((key) => [
      this.columnOf(meta, key),
      `$${this.pathOf(meta, key)}`,
    ]);
    const counts = countedRelations(meta, q.$count).map(({ relKey }) => [relKey, `$${tempField('count', relKey)}`]);
    const computed: Record<string, unknown> = {
      ...Object.fromEntries(aggregates),
      ...(counts.length && { [COUNT_RESULT_KEY]: Object.fromEntries(counts) }),
    };
    if (!q.$select) {
      return hasKeys(computed) ? [{ $addFields: computed }] : [];
    }
    const relations = getRelationRequestSummary(meta, q.$populate).requestedKeys.map(relationField);
    const fields = Object.fromEntries([...relations, ...kept].map((field) => [field, 1]));
    return [{ $project: { ...this.select(entity, q.$select), ...computed, ...fields } }];
  }

  /**
   * `$distinct` as a `$group` on the columns the query projects - the same set a SQL dialect puts
   * after `SELECT DISTINCT` - and the `$replaceRoot` that lifts the grouped key back to the top
   * level. A query that projects nothing selects every column, primary key included, so there is
   * nothing to collapse: `SELECT DISTINCT *` collapses nothing either.
   */
  private distinctStages(
    answer: readonly MongoAggregationPipelineEntry<Document>[],
  ): MongoAggregationPipelineEntry<Document>[] {
    const projection = answer[0]?.$project ?? {};
    const keys = Object.keys(projection).filter((key) => projection[key] !== 0);
    if (!keys.length) {
      return [];
    }
    const groupId = Object.fromEntries(keys.map((key) => [key, `$${key}`]));
    return [{ $group: { _id: groupId } }, { $replaceRoot: { newRoot: '$_id' } }];
  }

  /**
   * The `$lookup`/`$unwind` pair for each relation joined below `parent`, its own relations nested inside its
   * pipeline. A row keeps its own {@link TEMP_FIELD} for `sort`, the outer ordering at this level, to read: the `temps`,
   * to be taken out once that has run.
   */
  protected lookupStages<P>(
    parentMeta: EntityMeta<P>,
    joins: QueryJoins,
    sort: Readonly<Record<string, unknown>> = {},
    parent?: QueryJoin,
  ): Lookup {
    const { stages, temps } = newLookup();

    // Every join at this level hangs off `parent`, so its metadata is `parentMeta` - no branch, and
    // no union of two unrelated entity types to resolve the join column through.
    for (const join of joins.values()) {
      if (join.parent !== parent) {
        continue;
      }
      // Unconditional, not gated by an explicit relation-level `$where`: the related entity's own
      // filters and policies apply even to a bare `$populate: { rel: true }`,
      // and the caller's bypass never reaches them, exactly like the SQL dialects' JOIN ON-clause filters.
      assertNoRelationText(join.path, join.query);
      const nestedSort = sort[join.key];
      const sorted = isRecord(nestedSort) ? nestedSort : {};
      const nested = this.lookupStages(join.meta, joins, sorted, join);
      const matched = this.withSorted(join.meta, this.matched(join.entity, join.query.$where), sorted);
      const rows = [
        ...matched.stages,
        ...nested.stages,
        ...this.relationReadStages(join.entity, join.query, matched.temps),
        ...this.carriedStages(join, sorted),
      ];
      const kept = fillsTemps(rows) && (!join.query.$select || hasKeys(sorted));
      // A joined row keeps its id, as on the SQL dialects.
      const answer = this.answerStages(join.entity, join.query, kept ? [ID_KEY, TEMP_FIELD] : [ID_KEY]);
      const field = joinField(join);
      stages.push(
        this.lookupRows(join.meta, this.joinKeys(parentMeta, join.meta, join.relation), [...rows, ...answer], field),
        // A `$required` relation drops parents with no match, as an INNER JOIN does, those of the relations it joins too.
        { $unwind: { path: `$${field}`, preserveNullAndEmptyArrays: !requiresMatch(join, joins) } },
      );
      // A row no `$populate` asked for is itself one of the pipeline's own values, and goes with them.
      if (join.projected) {
        temps.push(...(kept ? [`${joinedPath(join)}.${TEMP_FIELD}`] : []), ...nested.temps);
      }
    }

    return { stages, temps };
  }

  /** The columns `sort` reads of a joined row its own `$select` narrows, put where {@link joinedSortPath} reads them. */
  private carriedStages(
    { meta, query }: QueryJoin,
    sort: Readonly<Record<string, unknown>>,
  ): MongoAggregationPipelineEntry<Document>[] {
    if (!query.$select) {
      return [];
    }
    const carried = Object.keys(sort).flatMap((key) => {
      const member = findMember(meta, key);
      if (!member || member.kind === 'relation' || subqueryAggregateOf(member.field)) {
        return [];
      }
      const column = this.columnOf(meta, member.key);
      return [[tempField('key', column), `$${column}`]];
    });
    return carried.length ? [{ $addFields: Object.fromEntries(carried) }] : [];
  }

  /**
   * Separate vector sort entries from regular sort entries.
   * Returns `undefined` if no vector sort is present.
   */
  private extractVectorSort<E extends Document>(sort: QuerySortMap<E> | undefined): ExtractedVectorSort<E> | undefined {
    const found = sort && findVectorSort(sort);
    if (!found) {
      return undefined;
    }
    // The remaining entries order the rows the vector stage already picked, so they stay a `$sort`.
    return { vectorKey: found.key, vectorSearch: found.search, regularSort: omitKeys(sort, [found.key]) };
  }

  /** The Atlas index a `$vectorSearch` over `column` reads, and migrations create: its declared name, else `<column>_index`. */
  protected vectorSearchIndexName(name: string | undefined, column: string): string {
    return name ?? `${column}_index`;
  }

  /**
   * Build a `$vectorSearch` aggregation pipeline stage.
   * Merges `$where` into `$vectorSearch.filter` for optimal pre-filtering. It takes no offset, so it ranks the rows
   * `$skip` drops too.
   */
  private buildVectorSearchStage<E extends Document>(
    entity: AbstractType<E>,
    { vectorKey: key, vectorSearch: search }: ExtractedVectorSort<E>,
    q: Query<E>,
    opts?: StatementOptions,
  ): MongoAggregationPipelineEntry<Document> {
    const meta = getMeta(entity);
    const colName = this.columnOf(meta, key);
    const index = findVectorIndex(meta, key);
    const ranked = indexedDistance(meta, key, index);
    if (search.$distance !== undefined && search.$distance !== ranked) {
      throw new UqlUsageError(
        `cannot rank '${meta.entity.name}.${key}' by '${search.$distance}' on MongoDB: its Atlas index ranks by '${ranked}'`,
      );
    }

    const indexName = this.vectorSearchIndexName(index?.name, colName);

    if (q.$limit === 0) {
      throw new UqlUsageError(`$vectorSearch requires $limit (vector sort on '${key}' of '${meta.name}')`);
    }
    const limit = (q.$skip ?? 0) + (q.$limit ?? 10);

    const stage: Record<string, unknown> = {
      index: indexName,
      path: colName,
      queryVector: [...search.$vector],
      // `$candidates` is the caller's own budget; the fallback is 10x the limit, which is what Atlas
      // suggests as a floor. Either way it is clamped: Atlas rejects a stage asking for more, or for fewer than `limit`.
      numCandidates: Math.min(Math.max(vectorCandidates(q) ?? limit * 10, limit), MAX_NUM_CANDIDATES),
      limit,
    };

    // The scope is merged into the search's own filter, `$where` or none: its policies hold either way.
    const filter = this.where(entity, q.$where, opts);
    if (hasKeys(filter)) {
      stage['filter'] = filter;
    }

    return { $vectorSearch: stage };
  }
}
