import { getMeta, relationOf } from '../entity/index.js';
import { codecOf } from '../entity/metadata/codec.js';
import { findField, findRelation } from '../entity/metadata/lookup.js';
import type {
  EntityMeta,
  FieldMeta,
  Query,
  QueryConflictKeys,
  QueryGroupMap,
  QueryPopulate,
  QuerySortMap,
  QueryWhere,
  RelationAggregateSpec,
  RelationMeta,
  RelationQuery,
  AbstractType,
} from '../type/index.js';
import { aggregatedColumn, keepsColumn } from '../util/field.util.js';
import { definedEntries, getKeys, hasKeys, isRecord, omitKeys } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import type { ParsedGroupEntry } from './aggregate.js';
import { parseRelationSize, parseSortByCount } from './clauses.js';
import { getRelationRequestSummary, isToManyRelation, parseRelationAtKey } from './relationQuery.js';
import { isVectorSearch } from './search.js';
import { keySet } from './where.js';

/**
 * One relation a statement joins, keyed by the alias its columns are addressed by (`tax`,
 * `tax.category`). `projected` tells a `$populate` join, whose columns are selected, from one only
 * `$sort` needs - which joins the same way, filters included, but adds nothing to the result.
 */
export type QueryJoin = {
  /** The relation key on its parent. */
  readonly key: string;
  /** Dotted path from the queried entity, which is what a joined row's columns answer under. */
  readonly path: string;
  /** The alias the statement reads it through: its path, unless another table of the statement took it. */
  readonly alias: string;
  readonly entity: AbstractType<object>;
  readonly meta: EntityMeta<object>;
  readonly relation: RelationMeta;
  readonly query: RelationQuery;
  readonly required: boolean;
  readonly projected: boolean;
  /** `undefined` at the first level, where the parent is the queried entity itself. */
  readonly parent: QueryJoin | undefined;
};

/**
 * Every relation a statement joins, in the order the joins are emitted. Flat rather than a tree: a
 * parent is always resolved before its children, so iterating it in order visits them the same way
 * recursion would, and looking an alias up - which is what `$sort` needs - is a plain `get`.
 */
export type QueryJoins = ReadonlyMap<string, QueryJoin>;

export const NO_JOINS: QueryJoins = new Map();

/** What rendering an `ORDER BY` needs beyond the map itself: where columns live, and what is joined. */
export type QuerySortOptions = {
  /** Alias the queried entity's own columns are qualified by, when the statement qualifies them. */
  readonly prefix?: string;
  readonly joins?: QueryJoins;
  /** Where the select list's aliases are out of reach, inside an aggregate: a projected term is computed again. */
  readonly unaliased?: boolean;
  /** Whether a selected column is named by the key it answers under, the rows being ordered from outside their read. */
  readonly outputs?: boolean;
};

/**
 * What the statement joins, from `$populate` and from a `$sort` by a to-one relation's field, so the
 * columns, the `ORDER BY` and the lock agree. `claimAlias` names each join's table, parents first.
 */
export function resolveQueryJoins<E>(
  meta: EntityMeta<E>,
  q: Query<E>,
  claimAlias: (path: string) => string = (path) => path,
): QueryJoins {
  if (!q.$populate && !q.$sort) {
    return NO_JOINS;
  }
  const joins = new Map<string, QueryJoin>();
  addPopulateJoins(joins, claimAlias, meta, q.$populate);
  addPathJoins(joins, claimAlias, meta, q.$sort, false);
  return joins;
}

/**
 * What an aggregate joins, and the `$where` left to it. Each to-one relation a `$group` path passes through
 * is an `INNER` join, since a group of a path names a related row; a filter on one of them, keyed at the top
 * of the `$where` where an `AND` joins it, moves into that join rather than reading its table again. Under a
 * `$not` it could not: the join would drop the rows the negation keeps.
 */
export function resolveGroupJoins<E>(
  meta: EntityMeta<E>,
  q: { readonly $group?: QueryGroupMap<E>; readonly $where?: QueryWhere<E> },
  claimAlias: (path: string) => string = (path) => path,
): { readonly joins: QueryJoins; readonly where: QueryWhere<E> | undefined } {
  const moves = (key: string) => {
    const filter: unknown = q.$where?.[key as keyof QueryWhere<E>];
    return isRecord(filter) && parseRelationSize(filter) === undefined ? { $where: filter } : undefined;
  };
  const joins = new Map<string, QueryJoin>();
  for (const ref of Object.values(q.$group ?? {})) {
    if (isRecord(ref)) {
      addPathJoins(joins, claimAlias, meta, ref, true, moves);
    }
  }
  const moved = Object.keys(q.$where ?? {}).filter((key) => joins.has(key) && moves(key));
  return { joins, where: q.$where && omitKeys(q.$where, moved) };
}

/** The field a grouped `path` reads, and the join it reads it through: none for the entity's own. */
export function groupPathField(
  joins: QueryJoins,
  path: readonly string[],
): { readonly key: string; readonly join: QueryJoin | undefined } {
  const key = path[path.length - 1];
  if (path.length === 1) {
    return { key, join: undefined };
  }
  const join = joins.get(path.slice(0, -1).join('.'));
  if (!join) {
    throw new UqlUsageError(
      `cannot $group by '${path.join('.')}': only a to-one relation's field groups, since a to-many multiplies the rows it joins`,
    );
  }
  return { key, join };
}

/**
 * The field an aggregate's column reads as, and the join it reads it through, none for the entity's own:
 * a group key's, or the one a `$sum`, `$min` or `$max` aggregates. None at all for `$count` and `$avg`,
 * which the engine widens to a number whatever they read.
 */
export function aggregateColumnField<E>(
  meta: EntityMeta<E>,
  joins: QueryJoins,
  entry: ParsedGroupEntry<E>,
): { readonly field: FieldMeta | undefined; readonly join?: QueryJoin } | undefined {
  if (entry.kind === 'fn') {
    const key = aggregatedColumn(entry.op, entry.field);
    return key === undefined ? undefined : { field: findField(meta, key) };
  }
  const { key, join } = groupPathField(joins, entry.path);
  return join ? { field: findField(join.meta, key), join } : { field: findField(meta, key) };
}

/** Each aggregate column reading back as a value type, by its alias. */
export function aggregateCodecs<E>(
  meta: EntityMeta<E>,
  joins: QueryJoins,
  entries: readonly ParsedGroupEntry<E>[],
): Map<string, FieldCodec> {
  return new Map(
    entries.flatMap((entry): [string, FieldCodec][] => {
      const codec = aggregateCodecOf(meta, joins, entry);
      return codec ? [[entry.alias, codec]] : [];
    }),
  );
}

/** The value type an aggregate's column reads back as: a group key's or a `$min`/`$max`'s, none for what widens. */
function aggregateCodecOf<E>(
  meta: EntityMeta<E>,
  joins: QueryJoins,
  entry: ParsedGroupEntry<E>,
): FieldCodec | undefined {
  if (entry.kind === 'fn' && !keepsColumn(entry.op)) {
    return undefined;
  }
  return codecOf(aggregateColumnField(meta, joins, entry)?.field);
}

/**
 * Whether a read answers fewer rows than its filter matches: `$distinct` collapses them, and a `$required` relation
 * drops the parents with no match. A count of the filter alone would tally rows the read never hands back.
 */
export function dropsRows<E>(meta: EntityMeta<E>, q: Query<E>): boolean {
  return !!q.$distinct || [...resolveQueryJoins(meta, q).values()].some((join) => join.required);
}

/**
 * What counting the rows `q` answers past its page has to read. Distinct rows are told apart by all they answer, what
 * the `$sort` projects included; any others are the keys of those its filter and its `$required` relations keep.
 */
export function countedRead<E>(meta: EntityMeta<E>, q: Query<E>): Query<E> {
  if (q.$distinct) {
    return omitKeys(q, ['$skip', '$limit', '$lock']);
  }
  const { $where, $populate } = q;
  return { $select: keysOf(meta), $where, $populate: requiredPopulate(meta, $populate) };
}

function keysOf<E>(meta: EntityMeta<E>): QueryConflictKeys<E> | undefined {
  return meta.ids.length ? keySet<E>(meta.ids) : undefined;
}

/** The `$required` relations of `populate`, and those a `$required` one hangs off, joined for their match alone. */
function requiredPopulate<E>(
  meta: EntityMeta<E>,
  populate: QueryPopulate<E> | undefined,
): QueryPopulate<E> | undefined {
  const relations = getRelationRequestSummary(meta, populate).joinableKeys.flatMap((key) => {
    const { query, required } = parseRelationAtKey(key, populate);
    const relMeta = getMeta(relationOf(meta, key).entity());
    const $populate = requiredPopulate(relMeta, query.$populate);
    // A clause left `undefined` is no relation query's.
    const kept = { $select: keysOf(relMeta), $where: query.$where, $required: required, $populate };
    return required || $populate ? [[key, Object.fromEntries(definedEntries<string, unknown>(kept))]] : [];
  });
  return relations.length ? (Object.fromEntries(relations) as QueryPopulate<E>) : undefined;
}

/** Whether a statement aggregates a relation's rows: a to-many off its own row, or off a row it joins. */
export function aggregatesRelations<E>(meta: EntityMeta<E>, q: Query<E>): boolean {
  if (getRelationRequestSummary(meta, q.$populate).toManyKeys.length) {
    return true;
  }
  for (const join of resolveQueryJoins(meta, q).values()) {
    if (getRelationRequestSummary(join.meta, join.query.$populate).toManyKeys.length) {
      return true;
    }
  }
  return false;
}

function addJoin(
  joins: Map<string, QueryJoin>,
  claimAlias: (path: string) => string,
  parent: QueryJoin | undefined,
  key: string,
  relation: RelationMeta,
  query: RelationQuery,
  required: boolean,
  projected: boolean,
): QueryJoin {
  const path = parent ? `${parent.path}.${key}` : key;
  const existing = joins.get(path);
  // `$populate` runs first, so an already-joined relation keeps its columns and its `$required`
  // INNER join: sorting by it asks for nothing a populated join does not already provide.
  if (existing) {
    return existing;
  }
  const entity = relation.entity();
  const join: QueryJoin = {
    key,
    path,
    alias: claimAlias(path),
    entity,
    meta: getMeta(entity),
    relation,
    query,
    required,
    projected,
    parent,
  };
  joins.set(path, join);
  return join;
}

function addPopulateJoins<E>(
  joins: Map<string, QueryJoin>,
  claimAlias: (path: string) => string,
  meta: EntityMeta<E>,
  populate: QueryPopulate<E> | undefined,
  parent?: QueryJoin,
): void {
  for (const key of getRelationRequestSummary(meta, populate).joinableKeys) {
    const relation = relationOf(meta, key);
    const { query, required } = parseRelationAtKey(key, populate);
    // A row over a `$required` one goes with it, so it is required too.
    const drops = required || !!requiredPopulate(getMeta(relation.entity()), query.$populate);
    const join = addJoin(joins, claimAlias, parent, key, relation, query, drops, true);
    addPopulateJoins(joins, claimAlias, join.meta, query.$populate, join);
  }
}

/**
 * The to-one relations a nested map of fields passes through, a `$sort` or a `$group` path, as joins adding
 * no columns: `required` where the path names a related row, as a group's does, and a sort's does not. `queryOf` narrows
 * those the map names itself.
 */
function addPathJoins<E>(
  joins: Map<string, QueryJoin>,
  claimAlias: (path: string) => string,
  meta: EntityMeta<E>,
  map: Readonly<Record<string, unknown>> | undefined,
  required: boolean,
  queryOf: (key: string) => RelationQuery | undefined = () => undefined,
  parent?: QueryJoin,
): void {
  if (!map) {
    return;
  }
  for (const key of getKeys(map)) {
    const relation = findRelation(meta, key);
    const value = map[key];
    // A to-many, or a value that is not a map of the relation's own fields, cannot be joined and is
    // reported where the statement names it - the one place that knows how to.
    const fields = isSortMap(value) ? joinedSortFields(value) : undefined;
    if (!relation || isToManyRelation(relation) || !fields) {
      continue;
    }
    const join = addJoin(joins, claimAlias, parent, key, relation, queryOf(key) ?? {}, required, false);
    // `E` stated: inferred from the nested map, it lands on the nested relation's target.
    addPathJoins<object>(joins, claimAlias, join.meta, fields, required, undefined, join);
  }
}

/** The join a sort may address at `path` with the relation's own sort map, or why it may not; `unjoinable` is the dialect's remedy. */
export function resolveSortableJoin(
  relation: RelationMeta,
  path: string,
  value: unknown,
  joins: QueryJoins,
  unjoinable: string,
): { readonly join: QueryJoin; readonly sort: QuerySortMap<object> } {
  if (isToManyRelation(relation)) {
    throw new UqlUsageError(
      `cannot $sort by '${path}': a parent has many of them, so there is no single value to order by. Sort the relation's own rows inside $populate instead.`,
    );
  }
  if (!isSortMap(value)) {
    throw new UqlUsageError(`$sort by relation '${path}' expects a map of its fields, got ${String(value)}`);
  }
  const join = joins.get(path);
  if (!join) {
    throw new UqlUsageError(unjoinable);
  }
  return { join, sort: value };
}

/** One ordering a relation's rows answer as a single value: their `$count`, or their nearest to a vector. */
export type RelationSortAggregate = { readonly spec: RelationAggregateSpec; readonly direction: unknown };

/**
 * A relation's `$sort` value as the aggregates over its rows it orders by - its `$count`, or per vector
 * field the distance of its nearest row - and what is left for a join to order by, if anything.
 */
export function relationSortTerms(
  relKey: string,
  path: string,
  value: unknown,
): { readonly aggregates: readonly RelationSortAggregate[]; readonly rest: unknown } {
  const count = parseSortByCount(value);
  if (count !== undefined) {
    return { aggregates: [{ spec: { relation: relKey, op: '$count' }, direction: count }], rest: undefined };
  }
  if (!isSortMap(value)) {
    return { aggregates: [], rest: value };
  }
  const aggregates = Object.entries(value).flatMap(([field, search]): RelationSortAggregate[] => {
    if (!isVectorSearch(search)) {
      return [];
    }
    if (search.$project !== undefined) {
      throw new UqlUsageError(
        `cannot $project the distance of relation '${path}': it ranks the parent, and no one row answers under it`,
      );
    }
    return [{ spec: { relation: relKey, op: '$min', field, search }, direction: undefined }];
  });
  return { aggregates, rest: joinedSortFields(value) };
}

/** The fields of a relation's sort map a join orders by: all but its vector searches, which rank its nearest row. */
function joinedSortFields(map: QuerySortMap<object>): QuerySortMap<object> | undefined {
  const fields = Object.fromEntries(Object.entries(map).filter(([, value]) => !isVectorSearch(value)));
  return hasKeys(fields) ? fields : undefined;
}

/** A nested map of fields, as opposed to a `$sort` direction or vector search, or a `$group` field's `true`. */
function isSortMap(value: unknown): value is QuerySortMap<object> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !('$vector' in value);
}
