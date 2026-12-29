import type { EntityMeta, QueryWhere, UqlContext } from '../type/index.js';
import { asyncScope } from '../util/asyncScope.js';

/** What a scope on an entity leaves out while rows just written are checked, `undefined` where none of them are its. */
type OtherRows = <E>(meta: EntityMeta<E>) => QueryWhere<E> | undefined;

/**
 * The active async flow's {@link UqlContext} (per request/transaction), whether its statements are built and run past
 * every policy, at every scope they open, and the rows a check of them reads past. One scope, so a flow carries one store.
 */
const flowScope = asyncScope<{
  readonly context: UqlContext | undefined;
  readonly past?: true;
  readonly others?: OtherRows;
}>();

/**
 * Runs `callback` with a {@link UqlContext} parameterized filters read, across `await`s and transactions.
 * @example `await withContext({ tenantId }, () => querier.findMany(Invoice, {}))`
 */
export function withContext<T>(context: UqlContext, callback: () => T): T {
  return flowScope.run({ ...flowScope.get(), context }, callback);
}

/** Runs `work` with no context at all and past every policy, as the refresh of a materialized view computes every row. */
export function underNoCaller<T>(work: () => T): T {
  return flowScope.run({ context: undefined, past: true }, work);
}

/** Runs `work`, the check of rows just written, with every relation it reads finding none of them, so none vouches for itself. */
export function besideRowsWritten<T>(others: OtherRows, work: () => T): T {
  return flowScope.run({ context: getContext(), others }, work);
}

/** What a relation's scope on `meta` leaves out here: the rows {@link besideRowsWritten} checks, if they are its. */
export function otherRows<E>(meta: EntityMeta<E>): QueryWhere<E> | undefined {
  return flowScope.get()?.others?.(meta);
}

/** Whether a statement built here reads past every policy. */
export function readsPastPolicies(): boolean {
  return flowScope.get()?.past === true;
}

/** The ambient context set by the nearest enclosing {@link withContext}, or `undefined`. */
export function getContext(): UqlContext | undefined {
  return flowScope.get()?.context;
}

/**
 * A runner that re-establishes the current context, for work `AsyncLocalStorage` does not follow:
 * `emitter.on('chunk', (chunk) => scoped(() => saveChunk(chunk)))`.
 */
export function captureContext(): <T>(callback: () => T) => T {
  const context = getContext();
  return (callback) => (context ? withContext(context, callback) : callback());
}
