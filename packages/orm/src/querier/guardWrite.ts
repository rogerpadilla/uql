import { getContext } from '../context/context.js';
import { findField } from '../entity/metadata/lookup.js';
import {
  type EntityAccess,
  type EntityData,
  type EntityMeta,
  type FieldKey,
  QuerySql,
  type QueryWhere,
  type UpdatePayload,
} from '../type/index.js';
import { isWrittenOn } from '../util/field.util.js';
import { entityName, isOperatorObject } from '../util/object.util.js';
import { conjuncts, type PolicyEnforcement, policyWhere } from '../util/policy.util.js';
import { UqlSecurityError } from '../util/uqlError.js';

/**
 * {@link guardWrite} where the pool guards writes: it pins and refuses `rows`, answering the check left to read them
 * back against.
 */
export function guardRows<E, R extends EntityData<E> | UpdatePayload<E>>(
  policies: PolicyEnforcement,
  meta: EntityMeta<E>,
  rows: readonly R[],
  write: EntityAccess,
): QueryWhere<E> | undefined {
  return policies.guards ? guardWrite(meta, rows, write) : undefined;
}

/**
 * Holds rows a statement doing `write` writes to the entity's policies under the ambient context, before the write: a
 * field the check pins to one value is filled into an inserted row leaving it out, and refused where a row sets
 * another. Answers what the rows themselves cannot settle, which the querier reads back inside the write's
 * transaction. See architecture/row-level-security.md.
 */
export function guardWrite<E, R extends EntityData<E> | UpdatePayload<E>>(
  meta: EntityMeta<E>,
  rows: readonly R[],
  write: EntityAccess,
): QueryWhere<E> | undefined {
  const context = getContext();
  const check = policyWhere(meta, write, '$new', context);
  if (check === undefined || check === true) {
    return undefined;
  }
  if (check === false) {
    throw new UqlSecurityError(`no policy of '${entityName(meta)}' lets this context ${write} a row`);
  }
  const { pinned, rest } = pinnedFields(meta, check, write);
  for (const [key, value] of pinned) {
    for (const row of rows) {
      if (row[key] === undefined) {
        if (write === 'insert') {
          row[key] = value as R[typeof key];
        }
      } else if (!sameValue(row[key], value)) {
        throw new UqlSecurityError(`'${entityName(meta)}' row sets '${key}' where its policies do not let it`);
      }
    }
  }
  const scope = policyWhere(meta, write, '$old', context);
  const held = typeof scope === 'object' ? pinnedFields(meta, scope, write).pinned : [];
  const settles = ([key, value]: [FieldKey<E>, unknown]) =>
    write === 'insert' ||
    rows.every((row) => row[key] !== undefined) ||
    held.some(([at, holds]) => at === key && sameValue(holds, value));
  return !rest && pinned.every(settles) ? undefined : check;
}

/**
 * The fields `where` pins to one value, each a top-level equality it ANDs on a field `write` sets, and whether anything
 * else is left of it: an operator, a list, a relation, SQL, an `$or` or a field the database computes, which only it answers.
 */
function pinnedFields<E>(
  meta: EntityMeta<E>,
  where: QueryWhere<E>,
  write: EntityAccess,
): { pinned: [FieldKey<E>, unknown][]; rest: boolean } {
  const entries = conjuncts(where).flatMap((part): [string, unknown][] => Object.entries(part));
  const pinned = entries.filter((entry): entry is [FieldKey<E>, unknown] => {
    const [key, value] = entry;
    const field = findField(meta, key);
    return !!field && isWrittenOn(field, write === 'insert' ? 'onInsert' : 'onUpdate') && isScalarValue(value);
  });
  return { pinned, rest: pinned.length < entries.length };
}

/** A value a field is compared to as it is: no operator map, list or SQL. */
export function isScalarValue(value: unknown): boolean {
  return !(value instanceof QuerySql) && !Array.isArray(value) && !isOperatorObject(value) && value !== null;
}

/** Whether two values a field is written or compared as are one: a date by its instant. */
function sameValue(a: unknown, b: unknown): boolean {
  return a === b || (a instanceof Date && b instanceof Date && a.getTime() === b.getTime());
}
