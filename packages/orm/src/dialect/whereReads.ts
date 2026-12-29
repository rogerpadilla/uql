import { findMember, relationOf } from '../entity/metadata/lookup.js';
import {
  ColumnRef,
  type EntityMeta,
  type FieldMeta,
  QuerySql,
  type QueryWhere,
  REF_ENTITY,
  REF_KEY,
  type RelationMeta,
} from '../type/index.js';
import { parseRelationSize } from '../util/dialect.util.js';
import { isInlinedExpression, subqueryAggregateOf } from '../util/field.util.js';
import { isPlainObject } from '../util/object.util.js';
import { isRowSide } from '../util/policy.util.js';
import { groupClauses, isGroupOp } from './operators.js';

/**
 * One thing a predicate reads: a field of its row, a relation with what it asks of its rows, SQL, or fields it does not
 * name, as a `$text`, a computed field or a key that is no member does.
 */
export type WhereRead =
  | { readonly kind: 'field'; readonly key: string }
  // `counted` where it tallies the rows rather than finds one, so more of them may hold it less.
  | { readonly kind: 'relation'; readonly relation: RelationMeta; readonly where: unknown; readonly counted: boolean }
  | { readonly kind: 'sql' }
  | { readonly kind: 'unnamed' };

const SQL_READ: WhereRead = { kind: 'sql' };
const UNNAMED_READ: WhereRead = { kind: 'unnamed' };

/**
 * Whether any read of `where` on `meta` passes `test`, stopping at the first: the one walk of what a predicate reads,
 * through its groups, row sides and operands. A relation is one read, whose own predicate is the caller's to follow.
 */
export function someRead<E>(meta: EntityMeta<E>, where: unknown, test: (read: WhereRead) => boolean): boolean {
  const readsField = (key: string, field: FieldMeta): boolean => {
    const aggregate = subqueryAggregateOf(field);
    if (aggregate) {
      return test({
        kind: 'relation',
        relation: relationOf(meta, aggregate.relation),
        where: aggregate.where,
        counted: true,
      });
    }
    return test(isInlinedExpression(field) ? UNNAMED_READ : { kind: 'field', key });
  };
  const readsKey = (key: string): boolean => {
    const member = findMember(meta, key);
    return member && member.kind !== 'relation' ? readsField(member.key, member.field) : test(UNNAMED_READ);
  };
  const readsOperand = (value: unknown): boolean => {
    if (value instanceof ColumnRef) {
      return (value[REF_ENTITY] ?? meta.entity) === meta.entity && readsKey(value[REF_KEY]);
    }
    if (value instanceof QuerySql) {
      return test(SQL_READ);
    }
    return (Array.isArray(value) || isPlainObject(value)) && Object.values(value).some(readsOperand);
  };
  const readsClause = (clause: unknown): boolean => {
    if (clause instanceof QuerySql) {
      return test(SQL_READ);
    }
    return (
      isPlainObject(clause) &&
      Object.entries(clause).some(([key, value]) => {
        if (isGroupOp(key)) {
          return groupClauses(key, value as readonly unknown[]).some(readsClause);
        }
        if (isRowSide(key)) {
          return readsClause(value);
        }
        const member = findMember(meta, key);
        if (member?.kind !== 'relation') {
          return readsKey(key) || readsOperand(value);
        }
        // A `$size` tallies every row, asking nothing of each.
        const counted = parseRelationSize(value) !== undefined;
        return test({ kind: 'relation', relation: member.relation, where: counted ? {} : value, counted });
      })
    );
  };
  return readsClause(where);
}

/**
 * Whether `where` reads a relation of `meta` at any depth, by its key or an aggregate over it: what cannot host
 * that read - a MongoDB filter, a write without `correlatedWrites`, a policy the engine holds - reads the rows first.
 */
export function readsRelations<E>(meta: EntityMeta<E>, where: unknown): boolean {
  return someRead(meta, where, ({ kind }) => kind === 'relation');
}

/** Whether `where` reads past the row: a relation, as {@link readsRelations} says, or SQL, which names no row. */
export function readsBeyondRow<E>(meta: EntityMeta<E>, where: unknown): boolean {
  return someRead(meta, where, ({ kind }) => kind === 'relation' || kind === 'sql');
}

/**
 * The fields of `meta` a `$where` reads, a JSON path by its column, or `undefined` where it reads what they do not show:
 * SQL, a relation, a computed field, a `$text`.
 */
export function fieldsRead<E>(meta: EntityMeta<E>, where: QueryWhere<E>): ReadonlySet<string> | undefined {
  const read = new Set<string>();
  const unshown = someRead(meta, where, (it) => {
    if (it.kind === 'field') {
      read.add(it.key);
    }
    return it.kind !== 'field';
  });
  return unshown ? undefined : read;
}
