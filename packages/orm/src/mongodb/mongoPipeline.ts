import type { Document, Filter, Sort } from 'mongodb';
import { REL_FIELD_PREFIX, TEMP_FIELD, tempField } from '../dialect/aliases.js';
import type { QueryJoin } from '../query/queryJoins.js';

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

/** An ordering as the pipeline runs it: the `$sort`, and the stages adding the values it reads that no field holds. */
export type MongoSortPlan = {
  readonly sort: Record<string, 1 | -1>;
  readonly stages: MongoAggregationPipelineEntry<Document>[];
};

/** Stages, and the {@link tempField}s they fill, so what reads one again finds it there. */
export type Lookup = { readonly stages: MongoAggregationPipelineEntry<Document>[]; readonly temps: string[] };

export const newLookup = (temps: readonly string[] = []): Lookup => ({ stages: [], temps: [...temps] });

export const unsetOf = (fields: string[]): MongoAggregationPipelineEntry<Document>[] =>
  fields.length ? [{ $unset: fields }] : [];

/** Whether `stages` leave a value of their own on the document. */
export const fillsTemps = (stages: readonly MongoAggregationPipelineEntry<Document>[]): boolean =>
  stages.some(({ $lookup, $addFields }) =>
    [$lookup?.as, ...Object.keys($addFields ?? {})].some((field) => field?.startsWith(TEMP_FIELD)),
  );

/** The field a lookup puts a relation's rows on, prefixed so a stored field of the same name (a Mongoose `ref`) survives. */
export function relationField(relKey: string): string {
  return `${REL_FIELD_PREFIX}${relKey}`;
}

/** The field a join's row is put on in its parent's: its relation's, or one of the pipeline's own where none populates it. */
export function joinField({ key, projected }: QueryJoin): string {
  return projected ? relationField(key) : tempField('join', key);
}

/** Where a join's row is on the queried document. */
export function joinedPath(join: QueryJoin): string {
  return join.parent ? `${joinedPath(join.parent)}.${joinField(join)}` : joinField(join);
}

export const ID_KEY = '_id';
