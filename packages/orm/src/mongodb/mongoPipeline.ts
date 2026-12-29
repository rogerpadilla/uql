import type { Document, Filter, Sort } from 'mongodb';
import { REL_FIELD_PREFIX } from '../dialect/aliases.js';
import type { QueryJoin } from '../query/queryJoins.js';
import type { SortDirection } from '../query/where.js';

export type MongoAggregationPipelineEntry<E extends Document> = {
  $lookup?: MongoAggregationLookup;
  $match?: Filter<E> | Record<string, unknown>;
  $sort?: Sort;
  $unwind?: MongoAggregationUnwind;
  $group?: Record<string, unknown>;
  $project?: Record<string, unknown>;
  $replaceRoot?: { readonly newRoot: string | Record<string, unknown> };
  $addFields?: Record<string, unknown>;
  $vectorSearch?: Record<string, unknown>;
  $count?: string;
  $unset?: string | string[];
  $skip?: number;
  $limit?: number;
  /** The collection a pipeline's documents replace, a materialized view's refresh. */
  $out?: string;
};

/** A `$lookup`, whose pipeline runs over the collection it reads. */
type MongoAggregationLookup = {
  readonly from?: string;
  readonly foreignField?: string;
  readonly localField?: string;
  /** The looking-up row's values the pipeline reads, as `$$name`. */
  readonly let?: Record<string, string>;
  readonly pipeline?: MongoAggregationPipelineEntry<Document>[];
  /** A relation key when populating, a temporary field when a relation condition is being tested. */
  readonly as?: string;
};

type MongoAggregationUnwind = {
  readonly path?: string;
  readonly preserveNullAndEmptyArrays?: boolean;
};

/** Where a read's rows come from: a collection, and the stages computing them out of it, a plain view's query. */
export type MongoRows = { readonly collection: string; readonly stages: MongoAggregationPipelineEntry<Document>[] };

/**
 * An ordering as the pipeline runs it: the `$sort`, the fields it needs on the document first - a
 * placement's null flags - and the ones to take back off after it. One object, so a caller cannot
 * order by a field it forgot to add, or leave one behind in the rows it answers with.
 */
export type MongoSortPlan = {
  readonly sort: Sort;
  readonly stages: MongoAggregationPipelineEntry<Document>[];
  readonly fields: string[];
};

/** Lookup stages, and the temp fields they fill, which the pipeline takes back out once read. */
export type Lookup = { stages: MongoAggregationPipelineEntry<Document>[]; temps: string[] };

export const mergeLookups = (lookups: Lookup[]): Lookup => ({
  stages: lookups.flatMap((lookup) => lookup.stages),
  temps: lookups.flatMap((lookup) => lookup.temps),
});

export const unsetOf = (temps: string[]): MongoAggregationPipelineEntry<Document>[] =>
  temps.length ? [{ $unset: temps }] : [];

/** The field a lookup puts a relation's rows on, prefixed so a stored field of the same name (a Mongoose `ref`) survives. */
export function relationField(relKey: string): string {
  return `${REL_FIELD_PREFIX}${relKey}`;
}

/** Where a join's rows are on the queried document: its relation's field, under its parent's. */
export function joinedPath(join: QueryJoin): string {
  return join.parent ? `${joinedPath(join.parent)}.${relationField(join.key)}` : relationField(join.key);
}

export const ID_KEY = '_id';

/** A sort direction in MongoDB's form: `-1` for descending, else `1`. MongoDB accepts no other values. */
export function mongoDirection(direction: SortDirection | undefined): 1 | -1 {
  return direction?.desc ? -1 : 1;
}
