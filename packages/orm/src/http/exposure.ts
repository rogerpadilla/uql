import { getMeta } from '../entity/metadata/definition.js';
import { findMember, findRelation } from '../entity/metadata/lookup.js';
import { holdsForeignKey, parentJoins, unlinkingColumns } from '../query/relationQuery.js';
import { textSearchFields } from '../query/search.js';
import { keySet } from '../query/where.js';
import { isCascadable } from '../query/writtenRow.js';
import {
  type AbstractType,
  type EntityAccess,
  type EntityMeta,
  type FieldAccess,
  opDoes,
  QUERIER_OPS,
  SAVES,
  type Type,
} from '../type/index.js';
import { isOperatorKey, isPlainObject, isRecord } from '../util/object.util.js';
import { UqlSecurityError, type UqlErrorPath, UqlUsageError } from '../util/uqlError.js';
import { takes, unreadableFields } from '../util/wire.util.js';
import { chain, type EntityMiddleware, isCallOf } from './apiCall.js';
import { API_OPS, type ApiOp } from './wireCall.js';

/** How an API serves an entity beyond what its definition's `wire` states: middleware of its own. */
export type ServeOptions<E, Ctx = unknown> = {
  readonly use: readonly EntityMiddleware<E, Ctx>[];
};

/** An entity an API serves with {@link ServeOptions}, as `include` lists it beside an entity served as it is. */
export type Served<E, Ctx = unknown> = {
  readonly entity: Type<E>;
  /** Its middleware, run on its own calls alone, after the API's. */
  readonly around: EntityMiddleware<object, Ctx>;
};

/**
 * Serve `entity` in an API's `include` with middleware of its own in `use`: typed by the entity, so it reads and
 * writes its members, and run on the entity's own calls alone.
 */
export function serve<E extends object, Ctx = unknown>(entity: Type<E>, { use }: ServeOptions<E, Ctx>): Served<E, Ctx> {
  return {
    entity,
    around: (call, context, next) => (isCallOf(entity, call) ? chain<E, Ctx>(use, context, next)(call) : next(call)),
  };
}

/** The entities an API serves, each to its middleware. */
export type ServedEntities = ReadonlyMap<AbstractType<object>, unknown>;

/** An `include` item as the entity it serves and that entity's middleware. */
export function servedEntry<Ctx>(
  item: Type<object> | Served<object, Ctx>,
): [Type<object>, EntityMiddleware<object, Ctx> | undefined] {
  return typeof item === 'function' ? [item, undefined] : [item.entity, item.around];
}

const PAST: Readonly<Record<EntityAccess, string>> = {
  read: 'read',
  insert: 'inserted',
  update: 'updated',
  delete: 'deleted',
};

function isFieldWrite(access: EntityAccess): access is FieldAccess {
  return access === 'insert' || access === 'update';
}

/**
 * Refuses what a client's call reaches that the API does not expose: the op on its entity, a relation to an entity
 * it does not serve, and a member at any depth of the query (read) or the rows it writes. Every `$` clause holds
 * keys of the entity it sits on, so a query's key naming no member is refused; a row's is dropped by the querier.
 */
export function assertExposed<E extends object>(
  meta: EntityMeta<E>,
  op: ApiOp,
  query: object,
  payload: unknown,
  served: ServedEntities,
): void {
  const needs = QUERIER_OPS[op];
  assertOps(meta, needs, served);
  if ('byId' in API_OPS[op]) {
    // Naming a row by a key asks whether it is there, as filtering by it does.
    walk(meta, keySet<E>(meta.ids), ['read'], served, ['id']);
  }
  walk(meta, query, ['read'], served, ['query']);
  walk(meta, payload, needs.filter(isFieldWrite), served, ['payload']);
}

function assertOps<E extends object>(
  meta: EntityMeta<E>,
  needs: readonly EntityAccess[],
  served: ServedEntities,
  path?: UqlErrorPath,
): void {
  const missing = needs.find(
    (need) => !served.has(meta.entity) || !takes(meta.wire, need) || (meta.readOnly && need !== 'read'),
  );
  if (missing) {
    throw new UqlSecurityError(`'${meta.entity.name}' cannot be ${PAST[missing]} through this API`, { path });
  }
}

/** The members `path` names, as a refusal reads them: `author.email`, not its clauses and indexes. */
function membersOf(path: UqlErrorPath): string {
  return path
    .slice(1)
    .filter((key) => typeof key === 'string' && !isOperatorKey(key))
    .join('.');
}

function walk<E extends object>(
  meta: EntityMeta<E>,
  sent: unknown,
  needs: readonly FieldAccess[],
  served: ServedEntities,
  path: UqlErrorPath,
): void {
  if (Array.isArray(sent)) {
    sent.forEach((item, index) => walk(meta, item, needs, served, [...path, index]));
    return;
  }
  if (!isRecord(sent)) {
    return;
  }
  const writing = !needs.includes('read');
  for (const [key, value] of Object.entries(sent)) {
    if (isOperatorKey(key)) {
      if (key === '$text' && path.includes('$where')) {
        assertSearchable(meta, value, served, [...path, key]);
      }
      walk(meta, value, needs, served, [...path, key]);
      continue;
    }
    const at = [...path, key];
    // A JSON path (`kind.plan`) reads the field it starts at.
    const member = findMember(meta, key);
    if (!member) {
      if (writing) {
        continue;
      }
      throw new UqlUsageError(`'${meta.entity.name}' has no member '${key}'`, { path: at });
    }
    const relation = member.kind === 'relation' ? member.relation : undefined;
    const { wire } = member.kind === 'relation' ? member.relation : member.field;
    const missing = needs.find((need) => !takes(wire, need));
    if (missing) {
      throw new UqlSecurityError(`'${membersOf(at)}' cannot be ${PAST[missing]} through this API`, { path: at });
    }
    // The querier writes a relation a payload names only where it cascades, saving its rows whatever the op.
    if (relation && (!writing || isCascadable('persist', relation.cascade))) {
      const target = getMeta(relation.entity());
      if (!served.has(target.entity)) {
        throw new UqlSecurityError(
          `'${membersOf(at)}' reaches '${target.entity.name}', which this API does not serve`,
          { path: at },
        );
      }
      const nested = writing ? SAVES : needs;
      // An update replacing rows its relation owns deletes those it stops listing.
      const deletes = !relation.through && isCascadable('delete', relation.cascade) && needs.includes('update');
      assertOps(target, deletes ? [...nested, 'delete'] : nested, served, at);
      if (needs.includes('update') && !relation.through && !holdsForeignKey(relation) && !deletes) {
        // One it unlinks instead has its key written, which its row never names.
        const parents = parentJoins(relation, meta.ids.length);
        const unlinked = Object.fromEntries(unlinkingColumns(target, parents).map((column) => [column, null]));
        walk(target, unlinked, ['update'], served, at);
      }
      walk(target, value, nested, served, at);
    }
  }
}

/** Holds a `$text` naming no fields to the ones it searches by default, its index's, as if it named them. */
function assertSearchable<E extends object>(
  meta: EntityMeta<E>,
  search: unknown,
  served: ServedEntities,
  path: UqlErrorPath,
): void {
  if (isRecord(search)) {
    const fields = Object.fromEntries(textSearchFields(meta, search).map((key) => [key, true]));
    walk(meta, fields, ['read'], served, path);
  }
}

/**
 * `query` reading no field whose `wire` keeps it from being read, at every depth its `$populate` reaches. Run on a
 * call {@link assertExposed} took, which names none of them: a projection naming the fields it reads stays as it is.
 */
export function hideUnreadable<E extends object, Q extends Readonly<Record<string, unknown>>>(
  meta: EntityMeta<E>,
  query: Q,
): Q {
  const hidden = unreadableFields(meta);
  const select = query['$select'];
  const leavesOut = select === undefined || (isPlainObject(select) && Object.values(select).every((value) => !value));
  const $select =
    hidden.length && leavesOut
      ? { ...(isPlainObject(select) && select), ...Object.fromEntries(hidden.map((key) => [key, false])) }
      : select;
  const $populate = isPlainObject(query['$populate']) ? populateOf(meta, query['$populate']) : query['$populate'];
  if ($select === select && $populate === query['$populate']) {
    return query;
  }
  return { ...query, ...($select !== undefined && { $select }), ...($populate !== undefined && { $populate }) };
}

function populateOf<E extends object>(meta: EntityMeta<E>, populate: Record<string, unknown>): object {
  let changed = false;
  const entries = Object.entries(populate).map(([key, nested]) => {
    const relation = findRelation(meta, key);
    const query = nested === true || nested === 1 ? {} : nested;
    // Any other value is no relation query, for the querier to refuse as it came.
    if (!relation || !isPlainObject(query)) {
      return [key, nested];
    }
    const read = hideUnreadable(getMeta(relation.entity()), query);
    const hid = read !== query;
    changed ||= hid;
    return [key, hid ? read : nested];
  });
  return changed ? Object.fromEntries(entries) : populate;
}

/**
 * The query a client's call runs with: refused where it reaches what the API does not expose, and, on a read
 * answering rows, leaving out what it may not read.
 */
export function exposedQuery<E extends object, Q extends Readonly<Record<string, unknown>>>(
  meta: EntityMeta<E>,
  op: ApiOp,
  query: Q,
  payload: unknown,
  served: ServedEntities,
): Q {
  assertExposed(meta, op, query, payload, served);
  return opDoes(op, 'read') && API_OPS[op].answers !== 'count' ? hideUnreadable(meta, query) : query;
}
