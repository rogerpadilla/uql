import { getContext } from '../context/context.js';
import {
  type EntityMeta,
  type FilterOptions,
  type QueryOptions,
  type QueryWhere,
  SOFT_DELETE_FILTER,
  type StatementOptions,
} from '../type/index.js';
import { getKeys } from './object.util.js';
import { withContextValues } from './policy.util.js';

/**
 * `opts`, or none, reaching soft-deleted rows too, server-side only. To list only deleted ones over the wire,
 * filter the field: `{ $where: { deletedAt: { $ne: null } } }`.
 * @example `querier.findMany(User, {}, withDeleted())`
 */
export function withDeleted<O extends QueryOptions>(opts: O): O;
export function withDeleted(opts?: QueryOptions): QueryOptions;
export function withDeleted(opts: QueryOptions = {}): QueryOptions {
  const { filters } = opts;
  return { ...opts, filters: filters === false ? false : { ...filters, [SOFT_DELETE_FILTER]: false } };
}

/** `$where` with the entity's active filters merged in, a filter yielding to a `$where` on its key. */
export function mergeFilters<E>(meta: EntityMeta<E>, whereMap: QueryWhere<E>, opts?: StatementOptions): QueryWhere<E> {
  if (!meta.filters) {
    return whereMap;
  }
  const result: Record<string, unknown> = { ...whereMap };
  for (const [name, filter] of Object.entries(meta.filters)) {
    const active = opts?.filters !== false && (opts?.filters?.[name] ?? filter.default !== false);
    const condition: Record<string, unknown> = (active && filterCondition(filter)) || {};
    for (const key of getKeys(condition)) {
      if (result[key] === undefined) {
        result[key] = condition[key];
      }
    }
  }
  return result as QueryWhere<E>;
}

/** A filter's condition under the ambient context, `undefined` where it reads what the context lacks, which skips it. */
function filterCondition<E>(filter: FilterOptions<E>): QueryWhere<E> | undefined {
  const context = getContext();
  return typeof filter.where === 'function' ? filter.where(context) : withContextValues(filter.where, context);
}
