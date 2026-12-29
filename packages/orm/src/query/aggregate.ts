import { type AggregateCall, type QueryAggMap, type QueryGroupMap, resolveAggregateOp } from '../type/index.js';
import { getKeys, hasKeys, isRecord, namedKeys } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';
import { assertNoUndefined } from './where.js';

/**
 * Parsed entry from a `$group` map - either a raw group key or an aggregate function call.
 */
export type ParsedGroupEntry<E = object> =
  | {
      readonly kind: 'key';
      readonly alias: string;
      /** The field it reads, behind the to-one relations leading to it: `['transaction', 'orderId']`. */
      readonly path: readonly string[];
    }
  | (AggregateCall<E> & {
      readonly kind: 'fn';
      readonly alias: string;
      /** `true` for `$countDistinct`: `COUNT(DISTINCT field)`. */
      readonly distinct: boolean;
    });

/**
 * Parse the `$group` (grouped columns) and `$select` (computed aggregates) maps into structured
 * entries consumable by any dialect. Grouped columns come first, then computed columns.
 */
export function parseGroupMap<E>(group?: QueryGroupMap<E>, select?: QueryAggMap<E>): ParsedGroupEntry<E>[] {
  const entries: ParsedGroupEntry<E>[] = [];
  const groupMap = group ?? {};
  for (const alias of getKeys(groupMap)) {
    const ref: unknown = groupMap[alias];
    if (ref) {
      entries.push({ kind: 'key', alias, path: ref === true ? [alias] : groupRefPath(alias, ref) });
    }
  }
  if (!select) {
    return entries;
  }
  for (const alias of getKeys(select)) {
    const { $where: where } = select[alias];
    if (where) {
      assertNoUndefined(where, `the $where of aggregate '${alias}'`);
    }
    const call: Readonly<Record<string, unknown>> = select[alias];
    const key = getKeys(call).find((name) => name !== '$where');
    if (key === undefined) {
      throw new UqlUsageError(`aggregate '${alias}' names no op, only a $where`);
    }
    // `$countDistinct` normalizes to `$count` plus a `distinct` flag.
    const { op, distinct } = resolveAggregateOp(key);
    const field = aggregateField(alias, call[key]);
    if (field === undefined && (op !== '$count' || distinct)) {
      throw new UqlUsageError(`aggregate '${alias}' takes '*' only as a $count`);
    }
    entries.push({ kind: 'fn', alias, op, distinct, ...(field && { field }), ...(hasKeys(where) ? { where } : {}) });
  }
  return entries;
}

/** The path a group key's `{ transaction: { orderId: true } }` names, one key at each level. */
function groupRefPath(alias: string, ref: unknown): string[] {
  const [key, ...rest] = isRecord(ref) ? getKeys(ref) : [];
  if (!isRecord(ref) || key === undefined || rest.length) {
    throw new UqlUsageError(`$group '${alias}' names one field by the path to it: got ${JSON.stringify(ref)}`);
  }
  return ref[key] === true ? [key] : [key, ...groupRefPath(alias, ref[key])];
}

/** The field an aggregate reads, the one its `{ field: true }` names; none for `'*'`, which counts the rows. */
function aggregateField(alias: string, arg: unknown): string | undefined {
  if (arg === '*') {
    return undefined;
  }
  const [field, ...rest] = namedKeys(arg);
  if (field === undefined || rest.length) {
    throw new UqlUsageError(
      `aggregate '${alias}' takes one field as { field: true }, or '*': got ${JSON.stringify(arg)}`,
    );
  }
  return field;
}

/**
 * Rejects a `$having`/`$sort` key naming something an aggregate does not emit. Its rows are its
 * `$group` columns and its `$select` aliases; anything else is a value that is not there. Shared so
 * SQL and MongoDB refuse the same query with the same words.
 */
export function throwUnknownAggregateColumn(key: string, clause: string): never {
  throw new UqlUsageError(`cannot ${clause} by '${key}': it is neither a $group column nor a $select alias`);
}

/** {@link throwUnknownAggregateColumn} over every key of a clause, for backends that check up front. */
export function assertAggregateColumns(clauseMap: object, emitted: ReadonlySet<string>, clause: string): void {
  for (const key of getKeys(clauseMap)) {
    if (!emitted.has(key)) {
      throwUnknownAggregateColumn(key, clause);
    }
  }
}
