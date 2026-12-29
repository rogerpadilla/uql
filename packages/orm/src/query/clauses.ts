import { fieldOf } from '../entity/metadata/lookup.js';
import type {
  EntityMeta,
  FieldKey,
  QuerySearch,
  QuerySelect,
  QuerySelectValue,
  QuerySizeComparisonOps,
  QuerySql,
} from '../type/index.js';
import { defaultReadKeys } from '../util/field.util.js';
import { getKeys, isOperatorObject, isPlainObject } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';

/** Whether `select` is the list form `sql()` fills, narrowing both ways, which `Array.isArray` does not for a `readonly` array. */
export function isSelectList<E>(select: QuerySelectValue<E> | undefined): select is readonly QuerySql[] {
  return Array.isArray(select);
}

/**
 * The fields a `$select` map reads: its positive entries alone where it has one, else every field it leaves in,
 * a falsy entry leaving its field out. A key that is no field is refused, as is a map leaving none.
 */
export function normalizeScalarFieldSelection<E>(meta: EntityMeta<E>, select?: QuerySelect<E>): readonly FieldKey<E>[] {
  const positive: FieldKey<E>[] = [];
  let excluded: Set<FieldKey<E>> | undefined;
  for (const key of getKeys(select)) {
    fieldOf(meta, key);
    if (select?.[key]) {
      positive.push(key);
    } else {
      excluded ??= new Set<FieldKey<E>>();
      excluded.add(key);
    }
  }
  if (positive.length) {
    return positive;
  }
  const left = defaultReadKeys(meta).filter((key) => !excluded?.has(key));
  if (!left.length) {
    throw emptySelect(meta);
  }
  return left;
}

/** A read naming no field is refused: any other standing in for it answers what the caller left out. */
export function emptySelect<E>(meta: EntityMeta<E>): UqlUsageError {
  return new UqlUsageError(`a read of '${meta.entity.name}' is left no field: name one in $select`);
}

/**
 * The `$size` of a relation condition, `{ comments: { $size: { $gte: 2 } } }`, or `undefined` where it
 * filters the target's fields; a mix of the two, `{ $size: 2, name: 'x' }`, is refused.
 */
export function parseRelationSize(val: unknown): number | QuerySizeComparisonOps | undefined {
  if (!val || typeof val !== 'object' || !('$size' in val)) {
    return undefined;
  }
  const siblings = getKeys(val).filter((key) => key !== '$size');
  if (siblings.length) {
    throw new UqlUsageError(`$size on a relation cannot be combined with other conditions: ${siblings.join(', ')}`);
  }
  return (val as { $size: number | QuerySizeComparisonOps }).$size;
}

/**
 * The direction a `$sort` orders a to-many relation by its size, or `undefined` when the value is a
 * map of the relation's own fields (which only a to-one can be ordered by). Mirrors
 * {@link parseRelationSize}, the same clause spelled for a filter rather than an ordering.
 */
export function parseSortByCount(val: unknown): unknown {
  if (!val || typeof val !== 'object' || !('$count' in val)) {
    return undefined;
  }
  const siblings = getKeys(val).filter((key) => key !== '$count');
  if (siblings.length) {
    throw new UqlUsageError(`$count in a $sort cannot be combined with other keys: ${siblings.join(', ')}`);
  }
  return val.$count;
}

/** A JSON object, matched by what it holds: a plain object with no operator key. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && !isOperatorObject(value);
}

/**
 * A page operand, checked before it reaches an engine. These arrive from page arithmetic and from a
 * client's call, where JSON carries a fraction or a negative alike, and each engine's own complaint
 * names neither the clause nor the value - or, for `$limit: 0`, quietly means something else.
 * Shared so every backend rejects the same input.
 */
export function assertNonNegativeInteger(value: number, clause: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new UqlUsageError(`${clause} must be a non-negative integer, got ${value}`);
  }
  return value;
}

/**
 * Whether `q` carries an ordering or a page, so a write has to settle its rows with a read and name
 * them by id. `$sort` counts even without a page: the SQL dialects emit it from the same `search()`
 * that `find` uses, and SQLite rejects `ORDER BY` on an UPDATE that has no `LIMIT`. MongoDB takes
 * neither clause on a write at all.
 */
export function isPagedQuery<E>(q: QuerySearch<E>): boolean {
  return q.$sort !== undefined || q.$limit !== undefined || q.$skip !== undefined;
}
