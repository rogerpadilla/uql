import { type JsonArrayUpdateOp, type JsonScalar, type JsonUpdateOp, QuerySql } from '../type/index.js';
import { jsonKey, jsonPathKeys } from '../util/field.util.js';
import { hasKeys, isJsonScalar, isRecord, someKey } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';

/** `satisfies` ties this to {@link JsonUpdateOp}, so renaming an operator breaks it at compile time. */
const JSON_UPDATE_OPS: readonly string[] = [
  '$pull',
  '$set',
  '$push',
  '$addToSet',
  '$unset',
] as const satisfies readonly (keyof JsonUpdateOp)[];

/** Type guard: checks whether an update payload value is a JSON operator object. */
export function isJsonUpdateOp(value: unknown): value is JsonUpdateOp | JsonArrayUpdateOp {
  return isRecord(value) && someKey(value, (key) => JSON_UPDATE_OPS.includes(key));
}

/** An item one array's writes append, `unique` where it goes in only if the stored array lacks it. */
type JsonAppend = { readonly item: unknown; readonly unique: boolean };

/** One array's writes, in order: each pull removes every element equal to it, then each append adds one. */
export type JsonArrayWrites = { readonly pulls: readonly unknown[]; readonly appends: readonly JsonAppend[] };

/** A JSON update with each path written once: the value set at each, each array key's writes, and the paths removed. */
export type JsonWrites = {
  readonly set: Readonly<Record<string, unknown>>;
  readonly arrays: Readonly<Record<string, JsonArrayWrites>>;
  readonly unset: readonly string[];
};

/** Whether the writes put a key into the document, so a NULL column must first become an object. */
export function writesKeys({ set, arrays }: JsonWrites): boolean {
  return hasKeys(set) || Object.values(arrays).some((write) => write.appends.length > 0);
}

/** One array's writes while a JSON update folds. */
type ArrayFold = { pulls: unknown[]; appends: JsonAppend[] };

/** A JSON update as its writes: those of an array column, or those of an object's keys. */
export type JsonUpdate = { readonly array: JsonArrayWrites } | { readonly object: JsonWrites };

/** A JSON update folded as an array column's, where its operands are lists of elements, else as an object's. */
export function foldJson(value: JsonUpdateOp | JsonArrayUpdateOp): JsonUpdate {
  return isJsonArrayUpdate(value) ? { array: foldJsonArrayUpdate(value) } : { object: foldJsonUpdate(value) };
}

/** Whether a JSON update writes the column as an array, its operands lists of elements rather than maps of keys. */
function isJsonArrayUpdate(value: JsonUpdateOp | JsonArrayUpdateOp): value is JsonArrayUpdateOp {
  return [value.$pull, value.$push, value.$addToSet].some(Array.isArray);
}

/**
 * A JSON array column's update as its writes: each `$pull`, then each `$push`, then each `$addToSet` once. Its
 * operands are lists, so one that is a map of keys means the update was written for an object.
 */
function foldJsonArrayUpdate(value: JsonArrayUpdateOp): JsonArrayWrites {
  const { $pull = [], $push = [], $addToSet = [], ...others } = value;
  if (hasKeys(others) || ![$pull, $push, $addToSet].every(Array.isArray)) {
    throw new UqlUsageError('a JSON array takes $pull, $push and $addToSet, each a list of elements');
  }
  const write: ArrayFold = { pulls: [...$pull], appends: [] };
  for (const item of $push) {
    append(write, item, false);
  }
  for (const item of $addToSet) {
    append(write, assertSetElement('$addToSet', item), true);
  }
  return write;
}

/**
 * A JSON update as one write per path, its operators applied in order: `$pull`, `$set` in key order, `$push`,
 * `$addToSet`, `$unset`. Where one reaches a value another wrote, the result is worked out here, so every engine
 * writes each path once and reads only what is stored. A `$set` of `undefined` writes nothing.
 */
function foldJsonUpdate(value: JsonUpdateOp): JsonWrites {
  const set = new Map<string, unknown>();
  const arrays = new Map<string, ArrayFold>();
  const unset = new Set<string>();
  for (const [key, item] of Object.entries(value.$pull ?? {})) {
    arrays.set(jsonKey(key), { pulls: [item], appends: [] });
  }
  for (const [path, item] of Object.entries(value.$set ?? {})) {
    if (item !== undefined) {
      const keys = jsonPathKeys(path);
      arrays.delete(keys[0]);
      dropWithin(set, path);
      const owner = ownerOf(set, keys);
      if (owner) {
        set.set(owner.path, withPath(owner.path, set.get(owner.path), owner.rest, item));
      } else {
        set.set(path, item);
      }
    }
  }
  for (const [key, item] of Object.entries(value.$push ?? {})) {
    appendTo(set, arrays, jsonKey(key), item, false);
  }
  for (const [key, item] of Object.entries(value.$addToSet ?? {})) {
    appendTo(set, arrays, jsonKey(key), assertSetElement(`$addToSet on '${key}'`, item), true);
  }
  for (const path of value.$unset ?? []) {
    const keys = jsonPathKeys(path);
    dropWithin(set, path);
    arrays.delete(path);
    const owner = ownerOf(set, keys);
    if (owner) {
      set.set(owner.path, withoutPath(owner.path, set.get(owner.path), owner.rest));
    } else {
      unset.add(path);
    }
  }
  return { set: Object.fromEntries(set), arrays: Object.fromEntries(arrays), unset: [...unset] };
}

/** `item` appended at `key`: onto the array a `$set` wrote there, or else among the key's array writes. */
function appendTo(
  set: Map<string, unknown>,
  arrays: Map<string, ArrayFold>,
  key: string,
  item: unknown,
  unique: boolean,
): void {
  if (set.has(key)) {
    const written = set.get(key);
    assertNotSql(key, written);
    if (written === null) {
      set.set(key, [item]);
    } else if (Array.isArray(written) && !(unique && written.includes(item))) {
      set.set(key, [...written, item]);
    }
    return;
  }
  if ([...set.keys()].some((path) => path.startsWith(`${key}.`))) {
    return;
  }
  const write = arrays.get(key) ?? { pulls: [], appends: [] };
  arrays.set(key, write);
  append(write, item, unique);
}

/** `item` appended to `write`: a `unique` one only once, and unguarded where a pull removed it. */
function append(write: ArrayFold, item: unknown, unique: boolean): void {
  if (!(unique && write.appends.some((appended) => appended.item === item))) {
    write.appends.push({ item, unique: unique && !write.pulls.includes(item) });
  }
}

/** `item`, refused unless a scalar: the one element every engine compares alike, which `$addToSet` needs. */
function assertSetElement(operator: string, item: unknown): JsonScalar {
  if (!isJsonScalar(item)) {
    throw new UqlUsageError(`${operator} takes a string, a finite number or a boolean`);
  }
  return item;
}

/** Removes `path` and every path inside it from `set`. */
function dropWithin(set: Map<string, unknown>, path: string): void {
  for (const written of set.keys()) {
    if (written === path || written.startsWith(`${path}.`)) {
      set.delete(written);
    }
  }
}

/** The path in `set` holding the value `keys` lead into, and the keys left below it. */
function ownerOf(set: Map<string, unknown>, keys: readonly string[]): { path: string; rest: string[] } | undefined {
  for (let depth = 1; depth < keys.length; depth++) {
    const path = keys.slice(0, depth).join('.');
    if (set.has(path)) {
      return { path, rest: keys.slice(depth) };
    }
  }
  return undefined;
}

/** `value` with `item` at `keys`, a value that is no object becoming one, as a dotted `$set` makes it. */
function withPath(
  path: string,
  value: unknown,
  [key, ...rest]: readonly string[],
  item: unknown,
): Record<string, unknown> {
  assertNotSql(path, value);
  const object = isRecord(value) ? value : {};
  const inner = Object.hasOwn(object, key) ? object[key] : undefined;
  return { ...object, [key]: rest.length > 0 ? withPath(path, inner, rest, item) : item };
}

/** `value` without `keys`, as it is where they lead nowhere. */
function withoutPath(path: string, value: unknown, [key, ...rest]: readonly string[]): unknown {
  assertNotSql(path, value);
  if (!isRecord(value) || !Object.hasOwn(value, key)) {
    return value;
  }
  const { [key]: inner, ...others } = value;
  return rest.length > 0 ? { ...others, [key]: withoutPath(path, inner, rest) } : others;
}

/** Refuses an operator inside a value `sql` sets, whose result the statement cannot know. */
function assertNotSql(path: string, value: unknown): void {
  if (value instanceof QuerySql) {
    throw new UqlUsageError(`'${path}' is set by sql, so no other operator can write inside it`);
  }
}
