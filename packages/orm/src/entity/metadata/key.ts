import { type EntityMeta, type FieldMeta, type IdKey, type WrittenId } from '../../type/index.js';
import { UqlUsageError } from '../../util/uqlError.js';

/** Why no write takes a read-only entity, as a refusal says it after its name: declared so, or with no key. */
export function whyReadOnly<E>(meta: EntityMeta<E>): string {
  if (meta.view) {
    return 'is a view, so it is read-only';
  }
  return meta.ids.length ? 'is read-only' : 'has no primary key, so it is read-only';
}

/**
 * Refuses an entity whose primary key is not one column, naming the path that cannot express it.
 *
 * Refusing rather than taking the first of several is the whole guarantee: pairing one column of a
 * two-column key is how a statement silently addresses rows that merely agree on it.
 */
export function assertSoleId<E>(meta: EntityMeta<E>, what: string): void {
  const { ids } = meta;
  if (ids.length === 1) {
    return;
  }
  throw new UqlUsageError(
    ids.length
      ? `'${meta.entity.name}' has a composite primary key (${ids.join(', ')}), which ${what} does not support.`
      : `'${meta.entity.name}' has no primary key, which ${what} needs.`,
  );
}

/** The entity's one primary key, for a path that cannot express a composite. See {@link assertSoleId}. */
export function soleIdOf<E>(meta: EntityMeta<E>, what: string): IdKey<E> {
  assertSoleId(meta, what);
  return meta.ids[0];
}

/** The one key column and its field, or nothing on a composite key. */
export function soleId<E>(meta: EntityMeta<E>): { readonly key: IdKey<E>; readonly field: FieldMeta } | undefined {
  const [key] = meta.ids;
  const field = meta.ids.length === 1 ? meta.fields[key] : undefined;
  return field && { key, field };
}

/** A row of `E` as far as reading its key goes: a record or a write, whatever its values. */
export type KeyedRow<E> = { readonly [K in keyof E]?: unknown };

/** Whether the row names every column of its primary key, `0` and `''` included. */
export function namesKey<E>(meta: EntityMeta<E>, row: KeyedRow<E>): boolean {
  return namesEvery(row, meta.ids);
}

/** Whether the row holds a value in each of `keys`, `0` and `''` included: a null one names no row, nor conflicts. */
export function namesEvery<E>(row: KeyedRow<E>, keys: readonly (keyof E)[]): boolean {
  return keys.every((key) => row[key] != null);
}

/** A row's primary key: its value, or a map of every column on a composite, checked at run time. */
export function idOf<E>(meta: EntityMeta<E>, row: KeyedRow<E>): WrittenId<E> {
  const { ids } = meta;
  const id = ids.length === 1 ? row[ids[0]] : Object.fromEntries(ids.map((key) => [key, row[key]]));
  return id as WrittenId<E>;
}

/** The key the database generates on insert, if it does: the one answer every insert path reads. */
export function generatedKeyOf<E>(meta: EntityMeta<E>): IdKey<E> | undefined {
  const sole = soleId(meta);
  return sole?.field.autoIncrement ? sole.key : undefined;
}
