import { type Member, memberOf } from '../entity/metadata/lookup.js';
import {
  type EntityMeta,
  type QueryGroupOp,
  QuerySql,
  type QueryTextSearchOptions,
  type QueryWhereArray,
} from '../type/index.js';
import { isRecord } from '../util/object.util.js';
import { kindOf, UqlUsageError } from '../util/uqlError.js';
import { groupClauses, isGroupOp } from './operators.js';

/** One key of a `$where` as what it asks: a group, a full-text search, a subquery's existence, or a member's condition. */
export type WhereTerm<E> =
  | { readonly kind: 'group'; readonly op: QueryGroupOp; readonly clauses: QueryWhereArray<E> }
  | { readonly kind: 'text'; readonly search: QueryTextSearchOptions<E> }
  | { readonly kind: 'subquery'; readonly sql: QuerySql; readonly negated: boolean }
  | Member;

/**
 * Reads the key `key` of a `$where` on `meta`, refusing one that asks nothing. Every engine renders from this, so
 * what a key means, and whether it means anything, is decided once. One key at a time rather than a tree of the whole
 * `$where`, since each scope merges its own filters and policies in. See architecture/query-terms.md.
 */
export function whereTerm<E>(meta: EntityMeta<E>, key: string, value: unknown): WhereTerm<E> {
  if (isGroupOp(key)) {
    return { kind: 'group', op: key, clauses: groupClauses(key, value as QueryWhereArray<E>) };
  }
  if (key === '$text') {
    if (!isRecord(value)) {
      throw new UqlUsageError(`$text expects a search, { $value: 'words' }, got ${kindOf(value)}`);
    }
    return { kind: 'text', search: value as QueryTextSearchOptions<E> };
  }
  if ((key === '$exists' || key === '$nexists') && value instanceof QuerySql) {
    return { kind: 'subquery', sql: value, negated: key === '$nexists' };
  }
  return memberOf(meta, key);
}
