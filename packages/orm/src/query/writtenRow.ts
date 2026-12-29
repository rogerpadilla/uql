import type { KeyedRow } from '../entity/metadata/definition.js';
import { fieldOf, findField, findRelation } from '../entity/metadata/lookup.js';
import type {
  CascadeType,
  EntityData,
  EntityMeta,
  EntityWrite,
  FieldKey,
  FieldUpdateOp,
  OnFieldCallback,
  QuerySql,
  QueryUpsert,
  RelationKey,
  UpdatePayload,
} from '../type/index.js';
import { type CallbackKey, fieldKeys, isDatabaseWritten, isWrittenOn } from '../util/field.util.js';
import { getKeys, isRecord, omitKeys, someKey } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';

/** The keys of `payload` a write persists as columns. One holding `undefined` is left out, as the write's guard reads it. */
export function filterFieldKeys<E>(
  meta: EntityMeta<E>,
  payload: EntityData<E> | UpdatePayload<E>,
  callbackKey: CallbackKey,
): FieldKey<E>[] {
  return getKeys(payload).filter((key) => {
    const fieldOpts = findField(meta, key);
    return fieldOpts && payload[key] !== undefined && isWrittenOn(fieldOpts, callbackKey);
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
export function filledKeys<E>(meta: EntityMeta<E>, callbackKey: CallbackKey): FieldKey<E>[] {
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
