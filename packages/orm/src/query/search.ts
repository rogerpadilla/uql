import { findField } from '../entity/metadata/lookup.js';
import type { IndexType } from '../schema/types.js';
import {
  type EntityIndexMeta,
  type EntityMeta,
  type QuerySortDirection,
  type QuerySortMap,
  type QueryTextSearchOptions,
  type QueryVectorQuery,
  type QueryVectorSearch,
  type QueryWhere,
  type VectorDistance,
} from '../type/index.js';
import { DEFAULT_VECTOR_DISTANCE, VECTOR_INDEX_TYPES } from '../type/vector.js';
import { entityName, getKeys, isRecord, namedKeys, someNestedKey } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';

/** Type guard: checks whether a sort value is a vector similarity search. */
export function isVectorSearch(value: unknown): value is QueryVectorSearch {
  return value !== null && typeof value === 'object' && '$vector' in (value as Record<string, unknown>);
}

/**
 * The vector search a `$sort` carries, if it ranks by one. First entry wins when two fields are
 * ranked at once - one scan for every dialect, so the SQL side and MongoDB cannot disagree about
 * which, as they did when one took the first and the other the last.
 */
export function findVectorSort<E>(
  sort: QuerySortMap<E> | undefined,
): { key: string; search: QueryVectorSearch } | undefined {
  for (const key of getKeys(sort)) {
    const search = sort?.[key];
    // The guard narrows here, where a `.find()` over entries would hand back an untyped tuple.
    if (isVectorSearch(search)) {
      return { key, search };
    }
  }
  return undefined;
}

/** `$candidates`, checked: it can be spelled into a statement, and `/http` input is untyped. */
export function vectorCandidates(q: { readonly $candidates?: number }): number | undefined {
  const candidates = q.$candidates;
  if (candidates !== undefined && (!Number.isInteger(candidates) || candidates < 1)) {
    throw new UqlUsageError(`$candidates must be a positive integer, got ${JSON.stringify(candidates)}`);
  }
  return candidates;
}

/**
 * Every index type that means "vector" to some engine: pgvector's two, the generic one MariaDB and
 * CockroachDB share, and Atlas's. Wider than {@link VECTOR_INDEX_TYPES}, which is the set whose DDL
 * depends on a distance metric - Atlas takes its metric from the index definition instead.
 */
const VECTOR_INDEX_MATCH: ReadonlySet<IndexType> = new Set<IndexType>([...VECTOR_INDEX_TYPES, 'vectorSearch']);

/**
 * The vector index declared on `key`, if any. Answers both "is there an ANN index to tune here" and
 * "which kind", which decide the name Atlas is queried by and the setting Postgres is tuned with.
 */
export function findVectorIndex<E>(meta: EntityMeta<E>, key: string): EntityIndexMeta<E> | undefined {
  return meta.indexes?.find(
    (index) => index.type !== undefined && VECTOR_INDEX_MATCH.has(index.type) && indexCoversColumn(index, key),
  );
}

/** The metric `key`'s vector index ranks by: its own, else its field's, else cosine. */
export function indexedDistance<E>(
  meta: EntityMeta<E>,
  key: string,
  index: EntityIndexMeta<E> | undefined,
): VectorDistance {
  return index?.distance ?? findField(meta, key)?.distance ?? DEFAULT_VECTOR_DISTANCE;
}

/**
 * The metric a distance to `key` measures by: the search's own, else what its index ranks by. The one
 * fallback every engine resolves, so none can rank by another.
 */
export function vectorDistanceOf<E>(meta: EntityMeta<E>, key: string, search: QueryVectorQuery): VectorDistance {
  return search.$distance ?? indexedDistance(meta, key, findVectorIndex(meta, key));
}

/**
 * Whether a `$where` filters by vector distance anywhere in its tree, `$and`/`$or`/`$not` included.
 * What tells Postgres that an HNSW scan needs to iterate rather than return one candidate list.
 */
export function hasVectorNear(where: unknown): boolean {
  return someNestedKey(where, (key) => key === '$near');
}

function indexCoversColumn<E>(index: EntityIndexMeta<E>, key: string): boolean {
  return index.entries.some((entry) => entry.column === key);
}

/** The text-search config a fulltext index builds with where it states none: language-neutral, no stemming. */
const DEFAULT_TEXT_CONFIG = 'simple';

/** The text-search config a fulltext index builds with, which a search it serves has to parse with too. */
export function fulltextConfig(index: { readonly config?: string }): string {
  return index.config ?? DEFAULT_TEXT_CONFIG;
}

/** The largest weight MongoDB's text index takes, which truncates a fraction to the whole number below. */
const MAX_TEXT_WEIGHT = 99_999;

/**
 * Each column's weight in a fulltext index, 1 where it states none, or none at all where they are alike.
 * Checked wherever it is read, so the migration, the search and its rank refuse the same declaration.
 */
export function fulltextWeights(index: {
  readonly type?: IndexType;
  readonly entries: readonly { readonly weight?: number }[];
}): readonly number[] | undefined {
  if (!index.entries.some((entry) => entry.weight !== undefined)) {
    return undefined;
  }
  if (index.type !== 'fulltext') {
    throw new UqlUsageError(`a column weight ranks a fulltext index, and this one is ${index.type ?? 'btree'}`);
  }
  const weights = index.entries.map(({ weight = 1 }) => {
    if (!Number.isInteger(weight) || weight < 1 || weight > MAX_TEXT_WEIGHT) {
      throw new UqlUsageError(`a column weight is a whole number from 1 to ${MAX_TEXT_WEIGHT}, not ${weight}`);
    }
    return weight;
  });
  return new Set(weights).size > 1 ? weights : undefined;
}

/**
 * A weighted fulltext index's lightest weight, and what each column weighs beyond it: the score over every
 * column counts the lightest, and a column weighing more adds its own score times the rest.
 */
export function textWeightSteps(weights: readonly number[]): { lightest: number; extra: number[] } {
  const lightest = Math.min(...weights);
  return { lightest, extra: weights.map((weight) => weight - lightest) };
}

/** The fulltext index over exactly `fields`, in order, which a search of them is served by. */
export function fulltextIndexOver<E>(meta: EntityMeta<E>, fields: readonly string[]): EntityIndexMeta<E> | undefined {
  return meta.indexes?.find(
    (index) =>
      index.type === 'fulltext' &&
      index.entries.length === fields.length &&
      index.entries.every((entry, at) => entry.column === fields[at]),
  );
}

/** How a `$sort` orders by `$text`: its direction, and the name it answers the relevance under, if any. */
export function textSortOf<E>(
  sort: QuerySortMap<E> | undefined,
): { readonly order: QuerySortDirection; readonly project?: string } | undefined {
  const text = sort?.$text;
  if (text === undefined) {
    return undefined;
  }
  return isRecord(text) ? { order: text.$order ?? 'desc', project: text.$project } : { order: text };
}

/**
 * The search a `$sort` by `$text` ranks by: the one at the root of the same query's `$where`. A nested or
 * negated one has no score to order by, and MongoDB scores only the one `$text` it allows.
 */
export function rankedTextSearch<E>(where: QueryWhere<E> | undefined): QueryTextSearchOptions<E> {
  if (!where?.$text) {
    throw new UqlUsageError('$sort by $text ranks by the $text at the root of $where, which this query has none of');
  }
  return where.$text;
}

/**
 * The fields a `$text` searches: those it names, or else the columns of the entity's fulltext index,
 * the declaration MySQL's `MATCH` has to name exactly and a MongoDB text index already is. Refused
 * where neither says, rather than guessed: every engine answers a guess with an error of its own.
 */
export function textSearchFields<E>(
  meta: EntityMeta<E>,
  search: Readonly<Partial<Record<keyof QueryTextSearchOptions<E>, unknown>>>,
): readonly string[] {
  const named = namedKeys(search.$fields);
  if (named.length) {
    return named;
  }
  const fulltext = (meta.indexes ?? []).filter((index) => index.type === 'fulltext');
  if (fulltext.length === 1) {
    return fulltext[0].entries.flatMap((entry) => entry.column ?? []);
  }
  const name = entityName(meta);
  const declared = fulltext.length
    ? `${fulltext.length} fulltext indexes to choose from`
    : 'no fulltext index to search';
  throw new UqlUsageError(
    `$text on '${name}' names no $fields, and '${name}' declares ${declared}. Name them with $fields.`,
  );
}
