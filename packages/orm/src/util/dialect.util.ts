import { getContext } from '../context/context.js';
import type { KeyedRow } from '../entity/metadata/definition.js';
import { fieldOf, findField, findRelation } from '../entity/metadata/lookup.js';
import {
  type CascadeType,
  type EntityAccess,
  type EntityData,
  type EntityMeta,
  type EntityWrite,
  type FieldKey,
  type FieldOptions,
  type FieldUpdateOp,
  type OnFieldCallback,
  type QueryUpsert,
  type QueryOptions,
  QuerySql,
  type QuerySearch,
  type QuerySelect,
  type QuerySelectValue,
  type QuerySizeComparisonOps,
  type QueryWhere,
  type RelationKey,
  type StatementOptions,
  type UpdatePayload,
} from '../type/index.js';
import { type CallbackKey, defaultReadKeys, fieldKeys, isDatabaseWritten, isWrittenOn } from './field.util.js';
import { mergeFilters, withDeleted } from './filters.util.js';
import { getKeys, omitKeys, isOperatorObject, isPlainObject, isRecord, someKey } from './object.util.js';
import { asWhere, conjuncts, policyWhere } from './policy.util.js';
import { whereAnd } from './query.util.js';
import { UqlUsageError } from './uqlError.js';

/** The keys of `payload` a write persists as columns. */
export function filterFieldKeys<E>(
  meta: EntityMeta<E>,
  payload: EntityData<E> | UpdatePayload<E>,
  callbackKey: CallbackKey,
): FieldKey<E>[] {
  return getKeys(payload).filter((key) => {
    const fieldOpts = findField(meta, key);
    return fieldOpts && isWrittenOn(fieldOpts, callbackKey);
  });
}

/** Whether `key` is a field the caller writes, and `record` provides a defined value for. */
function isInsertableField<E>(meta: EntityMeta<E>, record: KeyedRow<E>, key: FieldKey<E>): boolean {
  const field = findField(meta, key);
  return !!field && !isDatabaseWritten(field) && record[key] !== undefined;
}

/**
 * The insertable keys `record` itself carries, as a string, for grouping rows by the statement they
 * can share. Only the row's own keys: the `onInsert` columns {@link getInsertFieldKeys} appends are a
 * property of the entity, identical for every row, so they cannot tell two rows apart.
 */
export function insertShapeOf<E>(meta: EntityMeta<E>, record: KeyedRow<E>): string {
  let shape = '';
  for (const key of getKeys(record)) {
    if (isInsertableField(meta, record, key)) {
      shape += `${key},`;
    }
  }
  return shape;
}

/** Appends `record`'s not-yet-`seen` insertable keys to `keys`. */
function addInsertFieldKeys<E>(
  meta: EntityMeta<E>,
  record: KeyedRow<E>,
  seen: Set<FieldKey<E>>,
  keys: FieldKey<E>[],
): void {
  for (const key of getKeys(record)) {
    if (!seen.has(key) && isInsertableField(meta, record, key)) {
      seen.add(key);
      keys.push(key);
    }
  }
}

/**
 * An insert's columns: every record's writable fields in first-seen order, plus every `onInsert` field,
 * whether or not it was filled yet. A record missing one writes its default.
 */
export function getInsertFieldKeys<E>(meta: EntityMeta<E>, payloads: readonly KeyedRow<E>[]): FieldKey<E>[] {
  const seen = new Set<FieldKey<E>>();
  const keys: FieldKey<E>[] = [];
  for (const record of payloads) {
    addInsertFieldKeys(meta, record, seen, keys);
  }
  return [...keys, ...filledKeys(meta, 'onInsert').filter((key) => !seen.has(key))];
}

export function getFieldCallbackValue(val: OnFieldCallback) {
  return typeof val === 'function' ? val() : val;
}

/**
 * The value a soft delete stamps on `field`: `true` stamps the current timestamp (`new Date()`); any other marker
 * is an {@link OnFieldCallback}.
 */
function softDeleteValue(field: FieldOptions): unknown {
  return field.softDelete === true ? new Date() : getFieldCallbackValue(field.softDelete as OnFieldCallback);
}

/** A delete as {@link deletionOf} plans it. */
type Deletion<O> = {
  readonly stamp?: { readonly key: string; readonly field: FieldOptions; value(): unknown };
  readonly opts: O;
};

/**
 * How a delete of `meta` goes: a soft one stamps its field (`stamp`, whose `value()` the writer takes, so a
 * callback runs only where a row is written), reading the rows as `opts` filters them; a hard one, asked for or on
 * an entity with no soft-delete field, removes them, soft-deleted ones included.
 */
export function deletionOf<E, O extends QueryOptions>(meta: EntityMeta<E>, opts: O): Deletion<O> {
  const key = opts.hardDelete ? undefined : meta.softDelete;
  const field = key === undefined ? undefined : findField(meta, key);
  if (key === undefined || !field) {
    return { opts: withDeleted(opts) };
  }
  return { stamp: { key, field, value: () => softDeleteValue(field) }, opts };
}

/** What a statement under `opts` does to `meta`'s rows: a delete stamping them is an update, as the database runs it. */
export function accessOf<E>(meta: EntityMeta<E>, opts: StatementOptions | undefined): EntityAccess {
  return opts?.access === 'delete' && deletionOf(meta, opts).stamp ? 'update' : (opts?.access ?? 'read');
}

/** Whether an upsert keeps the row it finds as it is, `$update: false`. Any other upsert updates it. */
export function keepsFoundRow<E>(q: QueryUpsert<E>): boolean {
  return q.$update === false;
}

/**
 * What the row an upsert of `row` finds takes: a copy of `q.$update`, else the payload less its key and what it
 * matched on. A field an update cannot change is left out when the update is written.
 */
export function foundRowAssigned<E>(meta: EntityMeta<E>, q: QueryUpsert<E>, row: EntityWrite<E>): UpdatePayload<E> {
  const update = q.$update;
  if (update === undefined) {
    return omitKeys(row, [...meta.ids, ...getKeys(q.$conflict)]);
  }
  return { ...update };
}

/**
 * Where a write runs: a statement uql sends, or a trigger's body, which runs no JavaScript, so a fill there is
 * only a value or SQL; calling a callback would bake one value into the trigger.
 */
export type WriteScope = 'statement' | 'trigger';

/** Fills each field `callbackKey` generates on `payload` in place, where the caller left it unset, as `scope` can. */
export function fillOnFields<E, R extends EntityData<E> | UpdatePayload<E>>(
  meta: EntityMeta<E>,
  payload: R | R[],
  callbackKey: CallbackKey,
  scope: WriteScope = 'statement',
): R[] {
  const payloads = Array.isArray(payload) ? payload : [payload];
  const keys = filledKeys(meta, callbackKey);
  if (keys.length === 0) {
    return payloads;
  }
  for (const it of payloads) {
    for (const key of keys) {
      const fill = fieldOf(meta, key)[callbackKey]!;
      if (it[key] === undefined && (scope === 'statement' || typeof fill !== 'function')) {
        it[key] = getFieldCallbackValue(fill) as R[typeof key];
      }
    }
  }
  return payloads;
}

/** The fields `callbackKey` fills where the caller left them unset. By presence: `onInsert: 0` is a value meant. */
function filledKeys<E>(meta: EntityMeta<E>, callbackKey: CallbackKey): FieldKey<E>[] {
  return fieldKeys(meta, (field) => field[callbackKey] !== undefined);
}

/** The relations a write cascades `action` to, in declaration order. */
export function cascadingRelations<E>(meta: EntityMeta<E>, action: CascadeType): RelationKey<E>[] {
  return getKeys(meta.relations).filter((key): key is RelationKey<E> =>
    isCascadable(action, findRelation(meta, key)?.cascade),
  );
}

export function isCascadable(action: CascadeType, configuration?: boolean | CascadeType): boolean {
  if (typeof configuration === 'boolean') {
    return configuration;
  }
  return configuration === action;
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

/** `satisfies` ties this to {@link FieldUpdateOp}, so renaming an operator breaks it at compile time. */
const FIELD_UPDATE_OPS: readonly string[] = ['$inc', '$mul'] as const satisfies readonly (keyof FieldUpdateOp)[];

/** Type guard: checks whether an update payload value is a scalar field's operator. */
export function isFieldUpdateOp(value: unknown): value is FieldUpdateOp {
  return isRecord(value) && someKey(value, (key) => FIELD_UPDATE_OPS.includes(key));
}

/**
 * The one operator a scalar field's update carries, and its operand. Naming both throws rather than
 * reading one: their order would change the result, and an untyped payload is how both arrive.
 */
export function fieldUpdateOf(key: string, value: FieldUpdateOp): [keyof FieldUpdateOp, number | bigint | QuerySql] {
  if (value.$inc !== undefined && value.$mul !== undefined) {
    throw new UqlUsageError(`'${key}' takes one of $inc and $mul`);
  }
  return value.$inc === undefined ? ['$mul', value.$mul] : ['$inc', value.$inc];
}

/**
 * `$where` with the entity's active filters merged in, then ANDed with the rows its policies let the statement reach
 * under the ambient {@link UqlContext}. A policy yields to nothing.
 */
export function applyFilters<E>(meta: EntityMeta<E>, whereMap: QueryWhere<E>, opts?: StatementOptions): QueryWhere<E> {
  const merged = mergeFilters(meta, whereMap, opts);
  const scope = meta.policies?.length ? policyWhere(meta, accessOf(meta, opts), '$old', getContext()) : undefined;
  return scope === undefined || scope === true ? merged : whereAnd(merged, conjuncts(asWhere(meta, scope)));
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
