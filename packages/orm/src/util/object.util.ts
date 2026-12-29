import type { EntityMeta, JsonScalar } from '../type/index.js';

/** Does nothing: a listener or `catch` that only has to be there. `undefined` rather than `void`, so `.catch(noop)` keeps `T | undefined`. */
export const noop = (): undefined => undefined;

/** Whether `value` is a {@link JsonScalar}, which `$addToSet` and an `=` on a JSON path compare by equality. */
export function isJsonScalar(value: unknown): value is JsonScalar {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

/** Orders two strings by code unit, or two numbers by value, the order every engine sorts text by, so names and JSON keys agree across them. */
export function byCodeUnit<T extends string | number>(a: T, b: T): number {
  return a < b ? -1 : 1;
}

export function clone<T>(value: T): T {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((it) => clone(it)) as T;
  }
  return { ...value };
}

/** `items` in consecutive lists of at most `size`, in order: one list where `size` is unbounded. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!(size >= 1)) {
    throw new RangeError(`a chunk holds at least one item, not ${size}`);
  }
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/** Whether `value` is a class, which an arrow, with no `prototype`, is not. */
export function isClass(value: unknown): boolean {
  return typeof value === 'function' && value.prototype !== undefined;
}

/** Whether `obj` has at least one enumerable key. Narrows away `undefined`/`null` for callers. */
export function hasKeys<T>(obj: T): obj is NonNullable<T> {
  if (typeof obj !== 'object' || obj === null) return false;
  for (const _ in obj) return true;
  return false;
}

/**
 * Whether any enumerable key of `obj` satisfies `pred`, short-circuiting on the first match
 * without materializing a key array (unlike `Object.keys(obj).some(pred)`).
 */
export function someKey<T extends object>(obj: T, pred: (key: keyof T & string) => boolean): boolean {
  for (const key in obj) {
    if (pred(key)) return true;
  }
  return false;
}

/** Whether any key of `value` satisfies `pred`, at any depth of its maps and lists. */
export function someNestedKey(value: unknown, pred: (key: string) => boolean): boolean {
  return Array.isArray(value)
    ? value.some((item) => someNestedKey(item, pred))
    : isPlainObject(value) && someKey(value, (key) => pred(key) || someNestedKey(value[key], pred));
}

/** Whether `key` names an operator (`$eq`, `$push`...) rather than a field. */
export function isOperatorKey(key: string): boolean {
  return key.startsWith('$');
}

/** Whether `value` is a non-empty object with an operator key (`$eq`, `$push`...): the one test every dialect classifies with. */
export function isOperatorObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && someKey(value, isOperatorKey);
}

/** Whether `value` is an object that is not an array, whose keys can be read. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether `value` is an object literal, or one with no prototype, which a query-string parser hands back: what a
 * query, a payload and JSON are built of. A `Date`, bytes, SQL and any class instance are objects too, but not maps.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A shallow copy of `value` without `keys`. */
export function omitKeys<T extends object>(value: T, keys: Iterable<string>): T {
  const copy = { ...value };
  for (const key of keys) {
    Reflect.deleteProperty(copy, key);
  }
  return copy;
}

/** The value `cache` holds for `key`, computed and held the first time it is asked for. */
export function cachedIn<K, V>(
  cache: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  compute: () => V,
): V {
  let value = cache.get(key);
  if (value === undefined) {
    value = compute();
    cache.set(key, value);
  }
  return value;
}

export function getKeys<T extends object>(obj: T | null | undefined): (keyof T & string)[] {
  return obj ? (Object.keys(obj) as (keyof T & string)[]) : [];
}

/** The entries of `record` holding a value: a key declared but left `undefined` is no entry at all. */
export function definedEntries<K extends string, V>(record: Partial<Record<K, V>>): [K, V][] {
  return (Object.entries(record) as [K, V | undefined][]).filter((entry): entry is [K, V] => entry[1] !== undefined);
}

/**
 * The entity's own name, declared or its class's. `meta.name` holds only what the author wrote, so
 * the fallback is what an entity that named no table is called - which is why the sites spelling this
 * out reached for three different fallbacks, `?? ''` among them, and named nothing at all.
 */
export function entityName<E>(meta: EntityMeta<E>): string {
  return meta.name ?? meta.entity.name;
}

/**
 * Whether `value` addresses a row by itself rather than naming columns: every primitive, and the
 * object ids a driver deals in (`ObjectId`, `Date`, bytes). Only a plain object names columns, which
 * is what a `$where` map and a composite key's id object both are; an array is a list of either.
 */
export function isScalarId(value: unknown): boolean {
  return !Array.isArray(value) && !isPlainObject(value);
}

/** What `text` spells as JSON, or nothing where it is no JSON at all. */
export function jsonDocument(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The one entry of a plain object holding exactly one, the shape a marker value takes: `{ $context: 'tenantId' }`. */
export function soleEntry(value: unknown): readonly [string, unknown] | undefined {
  const entries = isPlainObject(value) ? Object.entries(value) : [];
  return entries.length === 1 ? entries[0] : undefined;
}

/** The keys a `{ key: true }` map switches on; anything that is not such a map switches on none. */
export function namedKeys(map: unknown): string[] {
  return isRecord(map) ? getKeys(map).filter((key) => map[key]) : [];
}
