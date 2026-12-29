import { GROUP_OPS, isGroupOp } from '../dialect/operators.js';
import { someRead, type WhereRead } from '../dialect/whereReads.js';
import { getMeta } from '../entity/metadata/definition.js';
import { queriedView } from '../entity/metadata/lookup.js';
import type { AbstractType, EntityMeta } from '../type/index.js';
import { cachedIn, entityName, someNestedKey } from './object.util.js';
import { UqlUsageError } from './uqlError.js';

/** What a read of an entity's rows is held to beside what a query asks of them: its filters and policies, as predicates. */
export type ScopeOf = <E>(meta: EntityMeta<E>) => readonly unknown[];

/** The entities a scope goes through to read itself again, the first one last too. */
type Circle = readonly AbstractType<unknown>[];

/** What {@link walkScope} meets: each read of the entity it stands on, `nested` past a relation, and each predicate whole. */
type ScopeVisitor = {
  read?<E>(meta: EntityMeta<E>, read: WhereRead, nested: boolean): void;
  predicate?(where: unknown): void;
};

/**
 * Walks what `where` on `meta` reads as it will render: through every relation, into the scope `scopeOf` holds each to
 * and the query of a plain view. A scope that reads itself again never ends, so the walk stops there, answering how.
 */
function walkScope<E>(
  meta: EntityMeta<E>,
  where: unknown,
  scopeOf: ScopeOf,
  visitor: ScopeVisitor,
  start: Circle = [],
): Circle | undefined {
  let circle: Circle | undefined;
  const reads = <T>(at: EntityMeta<T>, predicate: unknown, nested: boolean, path: Circle): boolean => {
    visitor.predicate?.(predicate);
    return someRead(at, predicate, (read) => {
      visitor.read?.(at, read, nested);
      if (read.kind !== 'relation') {
        return false;
      }
      const { entity, through } = read.relation;
      const target = getMeta(entity());
      return (
        reads(target, read.where, true, path) || rowsOf(target, path) || (!!through && rowsOf(getMeta(through()), path))
      );
    });
  };
  const rowsOf = <T>(at: EntityMeta<T>, before: Circle): boolean => {
    const path = [...before, at.entity];
    if (before.includes(at.entity)) {
      circle = path;
      return true;
    }
    if (scopeOf(at).some((predicate) => reads(at, predicate, true, path))) {
      return true;
    }
    const view = queriedView(at);
    if (!view) {
      return false;
    }
    const source = getMeta(view.from());
    return reads(source, view.query.$where, true, path) || rowsOf(source, path);
  };
  reads(meta, where, false, start);
  return circle;
}

function refuseCircle(circle: Circle | undefined): void {
  if (circle) {
    const names = circle.map(({ name }) => `'${name}'`).join(', then ');
    throw new UqlUsageError(
      `the policies and filters of ${names} read each other in a circle, which never ends: have one of them name its rows by its own fields`,
    );
  }
}

/** The table `meta`'s rows are read from, a plain view's source at any depth: one key for every class mapping it. */
export function tableKey<E>(meta: EntityMeta<E>): string {
  const view = queriedView(meta);
  return view ? tableKey(getMeta(view.from())) : JSON.stringify([meta.schema, entityName(meta)]);
}

/** Any field: what SQL, a view, or a read naming none, may read. */
const ANY_FIELD = '*';

/** Whether a predicate holds less the more rows there are: one negated anywhere in it. */
function negates(where: unknown): boolean {
  return someNestedKey(where, (key) => isGroupOp(key) && GROUP_OPS[key].negate);
}

/** What a check of a row reads of its own table through a relation. */
export type ReadBack = {
  /** Whether it reads a row setting `key`, by any relation, filter or policy on the way. */
  reads(key: string): boolean;
  /** Whether it reads its own table at all. */
  readonly any: boolean;
  /** Whether a row left out could be what makes it hold: one it negates or counts. */
  readonly byAbsence: boolean;
};

/** What `where` reads of `written`'s own table, under the scopes `scopeOf` holds each relation to. */
export function readBack<E>(written: EntityMeta<E>, where: unknown, scopeOf: ScopeOf): ReadBack {
  const fields = new Set<string>();
  let byAbsence = false;
  const table = tableKey(written);
  const add = <T>(meta: EntityMeta<T>, key: string) => {
    if (tableKey(meta) === table) {
      fields.add(queriedView(meta) ? ANY_FIELD : key);
    }
  };
  const circle = walkScope(written, where, scopeOf, {
    predicate: (predicate) => {
      byAbsence ||= negates(predicate);
    },
    read: (meta, read, nested) => {
      if (read.kind !== 'relation') {
        if (nested) {
          add(meta, read.kind === 'field' ? read.key : ANY_FIELD);
        }
        return;
      }
      const { entity, through, references } = read.relation;
      byAbsence ||= read.counted;
      for (const { local, foreign } of references) {
        if (through) {
          add(getMeta(through()), local);
        } else {
          add(getMeta(entity()), foreign);
          if (nested) {
            add(meta, local);
          }
        }
      }
    },
  });
  refuseCircle(circle);
  return { reads: (key) => fields.has(key) || fields.has(ANY_FIELD), any: fields.size > 0, byAbsence };
}

/** Whether each entity's scope, as declared, reads no circle whatever the context, so none is looked for again. */
const ends = new WeakMap<object, boolean>();

/** What `meta`'s rows may be held to under some context: its read policies and its filters, as declared. */
const declaredScope: ScopeOf = (meta) => [
  ...readPolicies(meta),
  ...Object.values(meta.filters ?? {}).map(({ where }) => where),
];

function readPolicies<E>(meta: EntityMeta<E>): readonly unknown[] {
  return (meta.policies ?? []).filter(({ ops }) => ops.includes('read')).map(({ where }) => where);
}

/** Refuses a scope of `meta` that reads itself again under `scopeOf`, once every entity it names is defined. */
export function assertScopeEnds<E>(meta: EntityMeta<E>, scopeOf: ScopeOf): void {
  if (!cachedIn(ends, meta, () => endsAsDeclared(meta))) {
    refuseCircle(scopeCircle(meta, scopeOf));
  }
}

/** The declaration alone cannot tell where a filter is a callback, or where a `when` may leave the circle out. */
function endsAsDeclared<E>(meta: EntityMeta<E>): boolean {
  let hasCallback = false;
  const predicate = (where: unknown) => {
    hasCallback ||= typeof where === 'function';
  };
  return !scopeCircle(meta, declaredScope, { predicate }) && !hasCallback;
}

/** Refuses policies that read each other in a circle whatever the context, as Postgres refuses them installed. */
export function assertPoliciesEnd<E>(meta: EntityMeta<E>): void {
  refuseCircle(scopeCircle(meta, readPolicies));
}

/** How the scope a read of `meta` runs under reads itself again, `undefined` where it ends. */
function scopeCircle<E>(meta: EntityMeta<E>, scopeOf: ScopeOf, visitor: ScopeVisitor = {}): Circle | undefined {
  for (const where of scopeOf(meta)) {
    const circle = walkScope(meta, where, scopeOf, visitor, [meta.entity]);
    if (circle) {
      return circle;
    }
  }
  return undefined;
}
