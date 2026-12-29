import { getContext } from '../context/context.js';
import { findField } from '../entity/metadata/lookup.js';
import {
  type EntityAccess,
  type EntityMeta,
  type FieldOptions,
  type FilterOptions,
  type OnFieldCallback,
  type QueryOptions,
  type QueryWhere,
  SOFT_DELETE_FILTER,
  type StatementOptions,
} from '../type/index.js';
import { asWhere, conjuncts, policyWhere, withContextValues } from './policy.js';
import { sharesKey, whereAnd, whereBoth } from './where.js';
import { getFieldCallbackValue } from './writtenRow.js';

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

/** Reaches rows by a key, which holds whatever a filter hides. Policies are no filters, and still hold. */
export const PAST_FILTERS: StatementOptions = { filters: false };

/**
 * `$where` with the entity's active filters ANDed in. The soft-delete one alone gives way to a `$where` naming its field,
 * which is how a client, with no options to pass, lists deleted rows.
 */
export function mergeFilters<E>(meta: EntityMeta<E>, whereMap: QueryWhere<E>, opts?: StatementOptions): QueryWhere<E> {
  if (!meta.filters) {
    return whereMap;
  }
  let held = whereMap;
  for (const [name, filter] of Object.entries(meta.filters)) {
    const active = opts?.filters !== false && (opts?.filters?.[name] ?? filter.default !== false);
    const condition = active ? filterCondition(filter) : undefined;
    if (condition && !(name === SOFT_DELETE_FILTER && sharesKey(whereMap, condition))) {
      held = whereBoth(held, condition);
    }
  }
  return held;
}

/** A filter's condition under the ambient context, `undefined` where it reads what the context lacks, which skips it. */
function filterCondition<E>(filter: FilterOptions<E>): QueryWhere<E> | undefined {
  const context = getContext();
  return typeof filter.where === 'function' ? filter.where(context) : withContextValues(filter.where, context);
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
