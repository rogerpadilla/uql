import { type EntityMeta, type FieldMeta, type RelationMeta, type ViewMeta } from '../../type/index.js';
import { UqlUsageError } from '../../util/uqlError.js';

/** What a key a query names is of an entity: a relation, a field, or a path into the document a field holds. */
export type Member =
  | { readonly kind: 'relation'; readonly key: string; readonly relation: RelationMeta }
  | { readonly kind: 'field'; readonly key: string; readonly field: FieldMeta }
  | { readonly kind: 'path'; readonly key: string; readonly field: FieldMeta; readonly path: string };

/** The field `key` names, if any. The map has no prototype, so a plain read answers none of `Object`'s members. */
export function findField<E>(meta: EntityMeta<E>, key: string): FieldMeta | undefined {
  const fields: Readonly<Record<string, FieldMeta | undefined>> = meta.fields;
  return fields[key];
}

/** The relation `key` names, if any, read as {@link findField} reads. */
export function findRelation<E>(meta: EntityMeta<E>, key: string): RelationMeta | undefined {
  const relations: Readonly<Record<string, RelationMeta | undefined>> = meta.relations;
  return relations[key];
}

/** The {@link Member} `key` names, if any: the one reading of a key every clause, policy and API check shares. */
export function findMember<E>(meta: EntityMeta<E>, key: string): Member | undefined {
  const field = findField(meta, key);
  if (field) {
    return { kind: 'field', key, field };
  }
  const relation = findRelation(meta, key);
  if (relation) {
    return { kind: 'relation', key, relation };
  }
  const dot = key.indexOf('.');
  const root = key.slice(0, Math.max(dot, 0));
  const holder = findField(meta, root);
  return holder && { kind: 'path', key: root, field: holder, path: key.slice(dot + 1) };
}

/** The {@link Member} `key` names, refusing a key that names none. */
export function memberOf<E>(meta: EntityMeta<E>, key: string): Member {
  return findMember(meta, key) ?? refuseField(meta, key);
}

/**
 * The field `key` names, refusing any other key: every column a statement names resolves through here, so a client's
 * key reaches one only by its declared name, never a column's own or one of `Object`'s.
 */
export function fieldOf<E>(meta: EntityMeta<E>, key: string): FieldMeta {
  return findField(meta, key) ?? refuseField(meta, key);
}

function refuseField<E>(meta: EntityMeta<E>, key: string): never {
  throw new UqlUsageError(`'${meta.entity.name}' has no field '${key}'`);
}

/** The relation `key` names, refusing any other key. */
export function relationOf<E>(meta: EntityMeta<E>, key: string): RelationMeta {
  const relation = findRelation(meta, key);
  if (!relation) {
    throw new UqlUsageError(`'${meta.entity.name}' has no relation '${key}'`);
  }
  return relation;
}

/** The view `meta` is read as, where it is a plain one: a materialized view and a table are read from their rows. */
export function queriedView<E>(meta: EntityMeta<E>): ViewMeta | undefined {
  return meta.view?.materialized ? undefined : meta.view;
}

/** The query a materialized view's table is refreshed from, refusing what is none. */
export function materializedView<E>(meta: EntityMeta<E>): ViewMeta {
  if (!meta.view?.materialized) {
    throw new UqlUsageError(`'${meta.entity.name}' is no materialized view: only one is refreshed`);
  }
  return meta.view;
}

/** Refuses to `act` on a plain view, which has no rows of its own. */
export function assertOwnRows<E>(meta: EntityMeta<E>, act: string): void {
  if (queriedView(meta)) {
    throw new UqlUsageError(`'${meta.entity.name}' is a plain view: it has no rows of its own to ${act}`);
  }
}
