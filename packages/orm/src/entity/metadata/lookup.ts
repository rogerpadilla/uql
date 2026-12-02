import { type EntityMeta, type FieldMeta, QuerySql, type RelationMeta, type ViewMeta } from '../../type/index.js';
import { subqueryAggregateOf } from '../../util/field.util.js';
import { isPlainObject } from '../../util/object.util.js';
import { UqlUsageError } from '../../util/uqlError.js';

/** The field `key` names, for a caller that took `key` from the metadata itself. */
export function fieldOf<E>(meta: EntityMeta<E>, key: string): FieldMeta {
  const field = meta.fields[key];
  if (!field) {
    throw new UqlUsageError(`'${meta.entity.name}' has no field '${key}'`);
  }
  return field;
}

/** The relation `key` names, for a caller that took `key` from the metadata itself. */
export function relationOf<E>(meta: EntityMeta<E>, key: string): RelationMeta {
  const relation = meta.relations[key];
  if (!relation) {
    throw new UqlUsageError(`'${meta.entity.name}' has no relation '${key}'`);
  }
  return relation;
}

/** The view `meta` is read as, where it is a plain one: a materialized view and a table are read from their rows. */
export function queriedView<E>(meta: EntityMeta<E>): ViewMeta | undefined {
  return meta.view?.materialized ? undefined : meta.view;
}

/** The query a materialized view's table is refreshed from, refusing what is none. */
export function materializedView<E>(meta: EntityMeta<E>): ViewMeta {
  if (!meta.view?.materialized) {
    throw new UqlUsageError(`'${meta.entity.name}' is no materialized view: only one is refreshed`);
  }
  return meta.view;
}

/** Refuses to `act` on a plain view, which has no rows of its own. */
export function assertOwnRows<E>(meta: EntityMeta<E>, act: string): void {
  if (queriedView(meta)) {
    throw new UqlUsageError(`'${meta.entity.name}' is a plain view: it has no rows of its own to ${act}`);
  }
}

/**
 * Whether `where` reads a relation of `meta` at any depth, by its key or an aggregate over it: what cannot host
 * that read - a MongoDB filter, a write without `correlatedWrites`, a policy the engine holds - reads the rows first.
 */
export function readsRelations<E>(meta: EntityMeta<E>, where: unknown): boolean {
  return reaches(meta, where, false);
}

/** Whether `where` reads past the row: a relation, as {@link readsRelations} says, or SQL, which names no row. */
export function readsBeyondRow<E>(meta: EntityMeta<E>, where: unknown): boolean {
  return reaches(meta, where, true);
}

/**
 * The one walk both answer by: SQL anywhere where `sql` asks for it, and a relation or an aggregate where a key is
 * one of `meta`'s, which only the predicate's own keys are, at its root and under its groups and row sides.
 */
function reaches<E>(meta: EntityMeta<E>, value: unknown, sql: boolean, keyed = true): boolean {
  if (value instanceof QuerySql) {
    return sql;
  }
  // Past the predicate's own keys only SQL is left to find.
  if (!sql && !keyed) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => reaches(meta, item, sql, keyed));
  }
  return (
    isPlainObject(value) &&
    Object.entries(value).some(
      ([key, item]) =>
        (keyed && (key in meta.relations || subqueryAggregateOf(meta.fields[key]) !== undefined)) ||
        reaches(meta, item, sql, keyed && key.startsWith('$')),
    )
  );
}
