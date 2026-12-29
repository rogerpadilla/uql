import type { EntityAccess, EntityMeta, FieldKey, Wire } from '../type/index.js';
import { fieldKeys } from './field.util.js';
import { cachedIn } from './object.util.js';

/** Whether a `wire` lets a client do `need`: everything where it states none. */
export function takes<A extends EntityAccess>(wire: Wire<A> | undefined, need: A): boolean {
  return wire === undefined || (wire !== false && wire.includes(need));
}

const unreadable = new WeakMap<object, readonly string[]>();

/** The fields of `meta` a client may not read, by their `wire`: left out of what a call asks and of what it answers. */
export function unreadableFields<E>(meta: EntityMeta<E>): readonly string[] {
  return cachedIn(unreadable, meta, (): readonly FieldKey<E>[] => fieldKeys(meta, ({ wire }) => !takes(wire, 'read')));
}
