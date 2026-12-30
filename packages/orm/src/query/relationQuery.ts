import { findField, relationOf } from '../entity/metadata/lookup.js';
import type {
  EntityMeta,
  QueryCount,
  QueryPopulate,
  RelationKey,
  RelationMeta,
  RelationQuery,
  QueryWhere,
} from '../type/index.js';
import { QUERY_CLAUSES, type QueryClause } from '../type/query.js';
import { isWrittenOn } from '../util/field.util.js';
import { getKeys, isRecord, someKey } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';

export type RelationRequestSummary<E> = {
  readonly requestedKeys: readonly RelationKey<E>[];
  readonly joinableKeys: readonly RelationKey<E>[];
  readonly toManyKeys: readonly RelationKey<E>[];
};

/** What a query populating nothing requests, shared: most reads populate nothing, and ask on every one. */
const NOTHING_REQUESTED: RelationRequestSummary<never> = Object.freeze({
  requestedKeys: Object.freeze([]),
  joinableKeys: Object.freeze([]),
  toManyKeys: Object.freeze([]),
});

/**
 * Whether a relation holds many rows per parent, so it cannot be joined into the parent's row. Takes
 * the one field it reads, so it answers for a relation being declared as well as for a resolved one.
 */
export function isToManyRelation(relation: Pick<RelationMeta, 'cardinality'>): boolean {
  return relation.cardinality === '1m' || relation.cardinality === 'mm';
}

/** Whether the entity declaring the relation holds its foreign key: an owning to-one. */
export function holdsForeignKey(relation: Pick<RelationMeta, 'cardinality' | 'mappedBy'>): boolean {
  return !relation.mappedBy && !isToManyRelation(relation);
}

/** A key column of the entity a relation starts from or reaches, paired with the column holding it on the table joined. */
export type KeyJoin = { readonly key: string; readonly column: string };

/**
 * How a relation joins its parent, one pair per key: `key` a column of the parent's table, `column` the
 * matching one on the table the relation reads, a junction's or the child's.
 */
export function parentJoins(relOpts: Pick<RelationMeta, 'references' | 'through'>, parentKeyCount: number): KeyJoin[] {
  if (!relOpts.through) {
    return relOpts.references.map(({ local, foreign }) => ({ key: local, column: foreign }));
  }
  // A junction's pairs are the parent's followed by the target's, and how many the parent has is
  // something its caller already knows - so the boundary is passed rather than stored on a relation.
  return relOpts.references.slice(0, parentKeyCount).map(({ local, foreign }) => ({ key: foreign, column: local }));
}

/**
 * The columns whose `null` unlinks a row of `meta` from the parent `parents` join it to: of its key, those an update can
 * set to one, less any another relation of the row reads too, where the rest are enough.
 */
export function unlinkingColumns(meta: EntityMeta<object>, parents: readonly KeyJoin[]): string[] {
  const columns = parents.map(({ column }) => column);
  const nullable = columns.filter((column) => {
    const field = findField(meta, column);
    return field?.nullable && isWrittenOn(field, 'onUpdate');
  });
  const others = Object.values<RelationMeta | undefined>(meta.relations)
    .filter((relation) => relation !== undefined)
    .filter(holdsForeignKey)
    .map((relation) => relation.references.map(({ local }) => local))
    .filter((locals) => !columns.every((column) => locals.includes(column)));
  const own = nullable.filter((column) => !others.some((locals) => locals.includes(column)));
  return own.length ? own : nullable;
}

/** The same pairs for the target's key: `key` a key column of the target, `column` the junction column holding it. */
export function targetJoins(relOpts: Pick<RelationMeta, 'references'>, parentKeyCount: number): KeyJoin[] {
  return relOpts.references.slice(parentKeyCount).map(({ local, foreign }) => ({ key: foreign, column: local }));
}

/**
 * The columns that make a row belong to the key `id` names, one per pair: a sole key's `id` is its value, a
 * composite's the map of every column.
 */
export function pointAt(joins: readonly KeyJoin[], id: unknown): Record<string, unknown> {
  const [first] = joins;
  if (joins.length === 1) {
    return { [first.column]: id };
  }
  return Object.fromEntries(joins.map(({ key, column }) => [column, read(id, key)]));
}

/** A key's own columns, each paired with itself: the joins of a table to the rows that name it by its own key. */
export function keyJoins(keys: readonly string[]): KeyJoin[] {
  return keys.map((key) => ({ key, column: key }));
}

/**
 * The `$where` naming exactly the rows the keys `ids` identify: an `IN` over the one column a single key
 * contributes, an OR of whole key maps for several - lists of each column apart would pair values no key
 * has, and a delete would take a row of a key that survives.
 */
export function childrenOf(joins: readonly KeyJoin[], ids: readonly unknown[]): Record<string, unknown> {
  return joins.length === 1 ? { [joins[0].column]: ids } : { $or: alternatives(joins, ids) };
}

/** The `$where` naming the rows {@link childrenOf} does not: `NOT IN` over one column, a `$nor` of whole keys for several. */
export function childrenExcept(joins: readonly KeyJoin[], ids: readonly unknown[]): Record<string, unknown> {
  return joins.length === 1 ? { [joins[0].column]: { $nin: ids } } : { $nor: alternatives(joins, ids) };
}

function alternatives(joins: readonly KeyJoin[], ids: readonly unknown[]): Record<string, unknown>[] {
  return ids.map((id) => pointAt(joins, id));
}

function read(row: unknown, key: string): unknown {
  return (row as Record<string, unknown>)[key];
}

/**
 * What a joined relation cannot carry, and why. A to-many is loaded by a query of its own, which is
 * what gives these four a meaning there; a to-one is one row of the parent's, so every backend used
 * to drop them without a word. `satisfies` ties each key to {@link RelationQuery}, so renaming one
 * breaks this list at compile time rather than quietly stopping the check.
 */
const JOINED_RELATION_REJECTIONS = [
  ['$sort', 'a join brings one row per parent, so there is nothing to order'],
  ['$limit', 'a join brings one row per parent, so there is nothing to page'],
  ['$skip', 'a join brings one row per parent, so there is nothing to page'],
  ['$distinct', 'it applies to the whole statement, not to one of its joins'],
] as const satisfies readonly (readonly [keyof RelationQuery, string])[];

/** A key only a to-many's own query can carry, and that a joined relation therefore rejects. */
export type JoinedRelationRejectedKey = (typeof JOINED_RELATION_REJECTIONS)[number][0];

const JOINED_RELATION_REJECTED_KEYS: ReadonlyMap<JoinedRelationRejectedKey, string> = new Map(
  JOINED_RELATION_REJECTIONS,
);

function assertJoinableRelationQuery(relKey: string, value: unknown): void {
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [key, reason] of JOINED_RELATION_REJECTED_KEYS) {
    if (key in value) {
      throw new UqlUsageError(
        `'${key}' is not supported inside $populate of the to-one relation '${relKey}': ${reason}.`,
      );
    }
  }
}

/** The relations a `$populate` asks for, by how each is read. A key naming none is refused, turned off or not. */
export function getRelationRequestSummary<E>(
  meta: EntityMeta<E>,
  populate?: QueryPopulate<E>,
): RelationRequestSummary<E> {
  if (!populate) return NOTHING_REQUESTED;

  const requestedKeys: RelationKey<E>[] = [];
  const joinableKeys: RelationKey<E>[] = [];
  const toManyKeys: RelationKey<E>[] = [];

  for (const key of getKeys(populate)) {
    const relOpts = relationOf(meta, key);
    if (!populate[key]) continue;

    requestedKeys.push(key);

    if (isToManyRelation(relOpts)) {
      toManyKeys.push(key);
    } else {
      // Validated where the cardinality is decided, so every backend and every nesting level rejects
      // the same shapes - the SQL dialects, MongoDB's lookups, and whatever reads this summary next.
      assertJoinableRelationQuery(key, populate[key]);
      joinableKeys.push(key);
    }
  }

  return { requestedKeys, joinableKeys, toManyKeys };
}

/** True when `$populate` includes at least one relation key. */
export function populatesRelations<E>(populate?: QueryPopulate<E>): boolean {
  if (!populate) return false;
  return someKey(populate, (key) => !!populate[key]);
}

/**
 * Each relation a `$count` tallies, and the filter narrowing what it counts: the target's, whose type
 * only the metadata knows this far down, as for a relation filter reaching the same subquery.
 */
export function countedRelations<E>(
  meta: EntityMeta<E>,
  counts: QueryCount<E> | undefined,
): { readonly relKey: RelationKey<E>; readonly relation: RelationMeta; readonly where: QueryWhere<object> }[] {
  if (!counts) {
    return [];
  }
  return getKeys(counts).flatMap((relKey) => {
    const count = counts[relKey];
    const relation = relationOf(meta, relKey);
    if (!count) {
      return [];
    }
    const where = typeof count === 'object' ? count.$where : undefined;
    return [{ relKey, relation, where: where ?? {} }];
  });
}

/**
 * The value type each key of a relation query takes: the clauses scoped to a relation, plus `$required`,
 * which is not a clause. It says how the relation joins, not what it selects.
 */
const RELATION_QUERY_VALUES: ReadonlyMap<string, QueryClause['value']> = new Map([
  ...getKeys(QUERY_CLAUSES)
    .filter((key) => QUERY_CLAUSES[key].scope === 'relation')
    .map((key) => [key, QUERY_CLAUSES[key].value] as const),
  ['$required', 'boolean'],
]);

/** Clauses only a top-level statement takes. A populated relation's query rejects them, naming the clause. */
const STATEMENT_CLAUSES = getKeys(QUERY_CLAUSES).filter((key) => QUERY_CLAUSES[key].scope === 'statement');

function isRelationQueryObject<E extends object = object>(value: unknown): value is RelationQuery<E> {
  return isRecord(value) && isValidRelationQueryShape(value);
}

export type ParsedRelationQuery<E extends object = object> = {
  query: RelationQuery<E>;
  required: boolean;
};

export function parseRelationQueryValue<E extends object = object>(value: unknown): ParsedRelationQuery<E> {
  // Caught before the shape check so the message names the key, rather than reporting the whole
  // object as an unrecognized relation query value.
  if (isRecord(value)) {
    const statementOnly = STATEMENT_CLAUSES.find((clause) => clause in value);
    if (statementOnly) {
      throw new UqlUsageError(
        `'${statementOnly}' applies to the whole statement, not to a populated relation. Move it to the top level of the query.`,
      );
    }
  }
  if (isRelationQueryObject(value)) {
    return { query: value, required: value.$required === true };
  }
  if (value !== undefined && value !== null && value !== true && value !== 1) {
    throw new UqlUsageError(
      `Invalid relation query value '${String(value)}'. Expected true/1 or a relation query object.`,
    );
  }
  return { query: {}, required: false };
}

/** Parses the relation payload for `relKey` */
export function parseRelationAtKey<E>(relKey: RelationKey<E>, populate?: QueryPopulate<E>): ParsedRelationQuery {
  return parseRelationQueryValue(populate?.[relKey]);
}

function isBooleanLikeValue(value: unknown): value is boolean | 0 | 1 {
  return value === true || value === false || value === 0 || value === 1;
}

function isValidRelationQueryShape(query: Record<string, unknown>): boolean {
  let hasKnownKey = false;
  for (const [key, value] of Object.entries(query)) {
    const shape = RELATION_QUERY_VALUES.get(key);
    if (shape === undefined) {
      return false;
    }
    hasKnownKey = true;
    if (shape === 'boolean' && !isBooleanLikeValue(value)) {
      return false;
    }
    if (shape === 'object' && !isRecord(value) && !(key === '$select' && Array.isArray(value))) {
      return false;
    }
    if (shape === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      return false;
    }
  }
  return hasKnownKey;
}
