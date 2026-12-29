import type { Document, Sort } from 'mongodb';
import { relTempField, sortAggregateField, TEXT_SCORE_ALIAS, NEAREST_DISTANCE_ALIAS } from '../dialect/aliases.js';
import { getMeta, relationOf, soleIdOf } from '../entity/index.js';
import { queriedView, findField, findRelation } from '../entity/metadata/lookup.js';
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
  RelationAggregateSpec,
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
import { subqueryAggregateOf, getKeys, hasKeys, omitKeys, someKey } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { rawRefusal, assertReadable } from './mongoConditionDialect.js';
import { MongoFilterDialect } from './mongoFilterDialect.js';
import {
  type MongoAggregationPipelineEntry,
  type MongoSortPlan,
  type Lookup,
  mergeLookups,
  unsetOf,
  relationField,
  joinedPath,
  ID_KEY,
} from './mongoPipeline.js';
import { vectorDistanceExpr } from './vectorDistance.js';

/** How a read runs: its pipeline, or the ordering of the `find` cursor where one expresses it. */
export type MongoRead = { readonly pipeline: MongoAggregationPipelineEntry<Document>[] } | { readonly sort: Sort };

/** What a read pipeline contributes to {@link MongoReadDialect.readStages} beyond the query itself. */
type MongoReadStages = {
  /** Ordering, which runs after the lookups when it reads one of their fields. */
  readonly sort: MongoSortPlan;
  readonly pager: MongoAggregationPipelineEntry<Document>[];
  /** The scores the read answers as fields, a vector search's or a text search's; a temporary one leaves again. */
  readonly scores: readonly MongoScore[];
};

/** A score as a field: `value` computes it, a `$meta` or an expression. */
type MongoScore = { readonly field: string; readonly value: Document; readonly temporary?: boolean };

type ExtractedVectorSort<E> = {
  readonly vectorKey: string;
  readonly vectorSearch: QueryVectorSearch;
  readonly regularSort: QuerySortMap<E>;
};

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
      // names it, skipped otherwise. A relation aggregate is already on the document, like any column.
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

  /**
   * The stages a `$sort` by a relation's aggregate needs - its size, or its row nearest a vector: one
   * correlated `$lookup` reading it per parent, and the `$set` that lifts it onto the document as the
   * field the `$sort` then orders by. A parent with no related row reads a zero tally and no distance.
   */
  private sortAggregateStages<E extends Document>(
    entity: AbstractType<E>,
    sort: QuerySortMap<E> | undefined,
  ): Lookup & { readonly fields: string[] } {
    const meta = getMeta(entity);
    const specs = Object.entries(sort ?? {}).flatMap(([key, value]) =>
      findRelation(meta, key) ? relationSortTerms(key, key, value).aggregates.map(({ spec }) => spec) : [],
    );
    const fields = specs.map(sortAggregateField);
    const lookups = specs.map((spec, index) =>
      this.aggregateStages(meta, spec, relTempField('sort', fields[index]), fields[index]),
    );
    return { ...mergeLookups(lookups), fields };
  }

  /** The relation aggregates a read projects or sorts by; its `$where` puts its own on the document. */
  private aggregateKeys<E extends Document>(entity: AbstractType<E>, q: Query<E>): string[] {
    const meta = getMeta(entity);
    const projected = normalizeScalarFieldSelection(meta, isSelectList(q.$select) ? undefined : q.$select);
    return [...projected, ...Object.keys(q.$sort ?? {})].filter((key) => subqueryAggregateOf(findField(meta, key)));
  }

  /**
   * The lookups reading each to-many a query populates, and the tally of each `$count`, onto the fields
   * its rows answer under, and the fields they parked a junction's pairings or a tally on taken back out.
   * [The design](../../../../architecture/relations-in-one-statement.md).
   */
  private relationReadStages<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const toMany = getRelationRequestSummary(meta, q.$populate).toManyKeys.map((relKey) =>
      this.toManyLookup(meta, relKey, parseRelationAtKey(relKey, q.$populate).query),
    );
    const counts = countedRelations(meta, q.$count).map(({ relKey, where }): Lookup => {
      const temp = relTempField('count', relKey);
      const spec: RelationAggregateSpec = { relation: relKey, op: '$count', where };
      return this.aggregateStages(meta, spec, temp, `${COUNT_RESULT_KEY}.${relKey}`);
    });
    const { stages, temps } = mergeLookups([...toMany, ...counts]);
    return [...stages, ...unsetOf(temps)];
  }

  /**
   * A to-many's rows as a lookup running their own read, whose filters, ordering and page apply per
   * parent inside it. A many-to-many reads its targets, each once, by the ids its junction pairs the
   * parent with, parked in a temporary field of the parent's.
   */
  private toManyLookup<E>(meta: EntityMeta<E>, relKey: RelationKey<E>, query: RelationQuery): Lookup {
    const relOpts = relationOf(meta, relKey);
    const relEntity = relOpts.entity();
    const relMeta = getMeta(relEntity);
    assertNoRelationText(relKey, query);
    const read = this.aggregationPipeline(relEntity, query);
    if (!relOpts.through) {
      return {
        stages: [this.lookupRows(relMeta, this.joinKeys(meta, relMeta, relOpts), read, relationField(relKey))],
        temps: [],
      };
    }
    const junction = this.junctionOf(meta, relOpts, relMeta, relOpts.through());
    const temp = relTempField('rel', relKey);
    return {
      temps: [temp],
      stages: [
        this.lookupRows(
          junction.meta,
          junction.keys,
          [...junction.scope, { $project: { [junction.target]: 1 } }],
          temp,
        ),
        this.lookupRows(
          relMeta,
          { localField: `${temp}.${junction.target}`, foreignField: ID_KEY },
          read,
          relationField(relKey),
        ),
      ],
    };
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
   * How a read runs, its ordering and aggregates read once for both the routing and the run: the one place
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
    const aggregates = this.aggregateKeys(entity, q);
    return this.readsThroughPipeline(entity, q, sort, aggregates, opts)
      ? { pipeline: this.scanPipeline(entity, q, opts, sort, aggregates, []) }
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
    aggregates: readonly string[],
    opts: StatementOptions | undefined,
  ): boolean {
    return (
      !!q.$distinct ||
      hasKeys(q.$count) ||
      populatesRelations(q.$populate) ||
      this.constrainsRelations(entity, q.$where, opts) ||
      this.sortsRelations(entity, q.$sort) ||
      aggregates.length > 0 ||
      // A placement is a field the pipeline adds and orders by; a `find` cursor can add none.
      hasKeys(sort.fields) ||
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
    // Atlas ranks the rows already, so the exact distance is computed only where something reads it: its
    // `$project`, or the other keys, which only break its ties.
    const tied = hasKeys(vectorSort.regularSort);
    const nearest = (vectorSort.vectorSearch.$project !== undefined || tied) && this.nearestScore(entity, vectorSort);
    const aggregates: Lookup = { stages: [], temps: [] };
    for (const key of this.aggregateKeys(entity, q)) {
      this.appendAggregateField(getMeta(entity), key, aggregates);
    }
    return [
      this.buildVectorSearchStage(entity, vectorSort, q, opts),
      ...aggregates.stages,
      ...unsetOf(aggregates.temps),
      ...this.readStages(entity, q, {
        // `$vectorSearch` has already applied `$limit`, over the rows skipped here too.
        pager: this.pagerStages({ $skip: q.$skip }),
        sort: this.sortPlan(
          entity,
          { ...q, $sort: vectorSort.regularSort },
          nearest && tied ? nearest.field : undefined,
        ),
        scores: nearest ? [nearest] : [],
      }),
    ];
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
    return this.scanPipeline(entity, q, opts, sort, this.aggregateKeys(entity, q), nearest ? [nearest] : []);
  }

  /** The pipeline of a read no `$vectorSearch` enters, given its ordering, aggregates and vector score. */
  private scanPipeline<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    opts: StatementOptions | undefined,
    sort: MongoSortPlan,
    aggregates: readonly string[],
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
    return [
      ...this.matchStages(entity, q.$where, opts, aggregates),
      ...this.readStages(entity, q, { sort, pager: this.pagerStages(q), scores }),
    ];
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
   * What a read runs after its entry stage, in the one order that works: the lookups, then the sort and
   * page that may read them, then the projection. Shared with the `$vectorSearch` pipeline.
   */
  private readStages<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
    extra: MongoReadStages,
  ): MongoAggregationPipelineEntry<Document>[] {
    const meta = getMeta(entity);
    const joins = resolveQueryJoins(meta, q);
    // The value an ordering by a relation's aggregate reads, and the field it parks it on: both belong
    // with the lookups, since the `$sort` right after them is what they exist for.
    const aggregated = this.sortAggregateStages(entity, q.$sort);
    const ordering = extra.sort;
    const lookups = [...this.lookupStages(meta, joins), ...aggregated.stages];
    // Each to-many and each `$count`, which neither drop nor reorder a row, so they read the page alone.
    const related = this.relationReadStages(entity, q);
    const sort = this.sortStages(ordering);
    const { pager, scores } = extra;

    // The score becomes a real field before anything reads it, so the lookups, the sort and the projection
    // that follow treat it like any other; merged into the query's own projection rather than standing in
    // for one, since a query that asked for no columns wants the whole document as well.
    for (const score of scores) {
      if (!score.temporary) {
        this.assertProjectable(meta, score.field);
      }
    }
    const scored = scores.length
      ? [{ $addFields: Object.fromEntries(scores.map((score) => [score.field, score.value])) }]
      : [];
    const unscored = unsetOf(scores.filter((score) => score.temporary).map((score) => score.field));
    const projection = this.pipelineProjection(entity, q);
    const projected =
      projection && scores.length
        ? { ...projection, ...Object.fromEntries(scores.map((score) => [score.field, 1 as const])) }
        : projection;
    const project = projected ? [{ $project: projected }] : [];

    // A `$lookup` the ordering asked for puts a field on the document the caller never requested,
    // which is the one way this differs from a SQL join. Taken back out once the `$sort` that needed
    // it has run, so ordering by an unpopulated relation costs the same nothing it does there.
    const sortOnly = [...joins.values()].filter((join) => !join.projected);
    const dropped = [
      ...sortOnly.map((join) => joinedPath(join)),
      ...aggregated.temps,
      ...aggregated.fields,
      ...ordering.fields,
    ];
    const unset = unsetOf(dropped);

    // The grouping collapses rows onto the columns it projects, which leaves nothing for an ordering
    // that reads a lookup those columns do not carry. Refused rather than answered all-equal, and in
    // the same terms the SQL dialects refuse `SELECT DISTINCT` ordered by an unselected column.
    if (q.$distinct && aggregated.fields.length) {
      throw new UqlUsageError(
        `cannot $sort by a relation's aggregate with $distinct: the grouping keeps only the columns it projects`,
      );
    }
    if (q.$distinct && scores.some((score) => score.temporary)) {
      throw new UqlUsageError(
        'cannot $sort by a vector distance or text score with $distinct unless it is projected: the grouping keeps only the columns it projects',
      );
    }
    if (q.$distinct && sortOnly.length) {
      throw new UqlUsageError(
        `cannot $sort by relation '${sortOnly[0].path}' with $distinct unless '${sortOnly[0].path}' is populated: the grouping keeps only the columns it projects`,
      );
    }

    // `$distinct` inverts the usual order twice over: the projection decides which columns make two
    // rows the same, so it has to run *before* the grouping, and the grouping collapses rows, so the
    // ordering and the page have to run after it to address the set the caller actually receives.
    const dedup = q.$distinct ? this.distinctStages(projected) : [];
    if (dedup.length) {
      return [...scored, ...lookups, ...related, ...project, ...dedup, ...sort, ...pager, ...unset, ...unscored];
    }

    // A `$required` relation drops parents when it unwinds, and an ordering may read a field only a
    // lookup produces: either one puts the lookups first, as an INNER JOIN does. Otherwise paging
    // first is equivalent and spares the lookups the rows it cuts.
    const lookupsFirst =
      this.sortsRelations(entity, q.$sort) ||
      lookups.some((stage) => stage.$unwind?.preserveNullAndEmptyArrays === false);
    return [
      ...scored,
      ...(lookupsFirst ? [...lookups, ...sort, ...pager] : [...sort, ...pager, ...lookups]),
      ...related,
      ...unset,
      ...project,
      ...unscored,
    ];
  }

  /**
   * `$distinct` as a `$group` on the columns the query projects - the same set a SQL dialect puts
   * after `SELECT DISTINCT` - and the `$replaceRoot` that lifts the grouped key back to the top
   * level. A query that projects nothing selects every column, primary key included, so there is
   * nothing to collapse: `SELECT DISTINCT *` collapses nothing either.
   */
  private distinctStages(projection?: Record<string, 0 | 1>): MongoAggregationPipelineEntry<Document>[] {
    if (!projection) {
      return [];
    }
    const keys = getKeys(projection).filter((key) => projection[key] === 1);
    if (!keys.length) {
      return [];
    }
    const groupId = Object.fromEntries(keys.map((key) => [key, `$${key}`]));
    return [{ $group: { _id: groupId } }, { $replaceRoot: { newRoot: '$_id' } }];
  }

  /**
   * The projection a narrowing query asks for, widened by what the pipeline produced (each populated
   * relation and the tallies); last, once the lookups have read the join keys.
   */
  private pipelineProjection<E extends Document>(
    entity: AbstractType<E>,
    q: Query<E>,
  ): Record<string, 0 | 1> | undefined {
    if (!q.$select) {
      return undefined;
    }
    const projection = this.select(entity, q.$select);
    const meta = getMeta(entity);
    for (const relKey of getRelationRequestSummary(meta, q.$populate).requestedKeys) {
      projection[relationField(relKey)] = 1;
    }
    if (q.$count) {
      projection[COUNT_RESULT_KEY] = 1;
    }
    return projection;
  }

  /**
   * The `$lookup`/`$unwind` pair for each relation joined below `parent`, its own relations nested
   * inside its pipeline and resolved before the projection that reads them.
   */
  protected lookupStages<P>(
    parentMeta: EntityMeta<P>,
    joins: QueryJoins,
    parent?: QueryJoin,
  ): MongoAggregationPipelineEntry<Document>[] {
    const pipeline: MongoAggregationPipelineEntry<Document>[] = [];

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
      // The relation's own projection runs inside the lookup, where its keys resolve against the
      // related entity. Left out, `$populate: { rel: { $select } }` returned all of `rel`'s columns.
      const relationProjection = this.pipelineProjection(join.entity, join.query);
      // A joined document keeps its own id, as on the SQL dialects: included, since a projection of the key alone
      // would be left empty, which MongoDB refuses.
      if (relationProjection) {
        relationProjection[ID_KEY] = 1;
      }

      const lookupPipeline = [
        ...this.matchStages(join.entity, join.query.$where),
        ...this.lookupStages(join.meta, joins, join),
        ...this.relationReadStages(join.entity, join.query),
        ...(relationProjection ? [{ $project: relationProjection }] : []),
      ];

      pipeline.push(
        this.lookupRows(
          join.meta,
          this.joinKeys(parentMeta, join.meta, join.relation),
          lookupPipeline,
          relationField(join.key),
        ),
      );

      // `$required` drops parents with no match, the aggregation equivalent of an INNER JOIN.
      pipeline.push({
        $unwind: { path: `$${relationField(join.key)}`, preserveNullAndEmptyArrays: !join.required },
      });
    }

    return pipeline;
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
