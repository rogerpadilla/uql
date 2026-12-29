import { getMeta, idOf, namesKey } from '../entity/metadata/definition.js';
import { relationOf } from '../entity/metadata/lookup.js';
import { deletionOf, PAST_FILTERS } from '../query/filters.js';
import {
  childrenExcept,
  childrenOf,
  holdsForeignKey,
  type KeyJoin,
  keyJoins,
  parentJoins,
  pointAt,
  targetJoins,
} from '../query/relationQuery.js';
import { whereAnd, whereIds, whereWith } from '../query/where.js';
import { cascadingRelations } from '../query/writtenRow.js';
import type {
  EntityData,
  EntityId,
  EntityMeta,
  Querier,
  QueryOptions,
  QueryWhere,
  RelationKey,
  RelationMeta,
  StatementOptions,
  Type,
  UpdatePayload,
} from '../type/index.js';
import { distinctRows, rowKey } from '../util/rowKey.util.js';

/** What writing a row's relations asks of the querier writing the row, inside its transaction. */
export type RelatedRowsHost = {
  /** Saves, inserts and deletes the related rows, as a caller's own calls would: held to hooks, filters and policies. */
  readonly querier: Pick<Querier, 'saveMany' | 'insertMany' | 'deleteMany'>;
  /** `rows` in lists of as many as one statement names by `keyCount` keys. */
  keyLists<T>(rows: readonly T[], keyCount: number): T[][];
  /** The fields `keys` names of the rows of `entity` holding `where`, for the write alone: no hook hears of them. */
  read(entity: Type<object>, where: QueryWhere<object>, keys: readonly string[]): Promise<object[]>;
};

/** The rows of `holder` hanging by `parents` off the parents `ids` names, and those of them `listed` names by `members`. */
type HeldRows = {
  readonly holder: Type<object>;
  readonly parents: readonly KeyJoin[];
  readonly ids: readonly unknown[];
  readonly members: readonly KeyJoin[];
  readonly listed: readonly unknown[];
};

/** Tells the rows a parent keeps from the rest of those it holds. */
type IsListed = (row: object) => boolean;

/** Whether any payload writes a relation it cascades to, which makes the write several statements. */
export function writesRelations<E>(meta: EntityMeta<E>, payloads: readonly UpdatePayload<E>[]): boolean {
  const keys = cascadingRelations(meta, 'persist');
  return payloads.some((payload) => keys.some((key) => payload[key] !== undefined));
}

/** The relations a write cascades to whose rows hold the parent's key: written after the parent, by its id. */
export function ownedRelations<E>(meta: EntityMeta<E>): RelationKey<E>[] {
  return cascadingRelations(meta, 'persist').filter((relKey) => !holdsForeignKey(relationOf(meta, relKey)));
}

/** A relation's value as the rows it lists: a to-many's list, a to-one's row, none for `null`. */
function listedRows(value: unknown): object[] {
  return value == null ? [] : Array.isArray(value) ? value : [value as object];
}

/**
 * Writes the target of each to-one `rows` hold the key of, and points each row at its own: a row naming
 * only its key is a link and writes nothing, any other saves as `saveMany` does, and `null` clears the key.
 */
export async function writeHeldReferences<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  rows: readonly UpdatePayload<E>[],
): Promise<void> {
  const meta = getMeta(entity);
  for (const relKey of cascadingRelations(meta, 'persist')) {
    const relOpts = relationOf(meta, relKey);
    const holding = rows.filter((row) => row[relKey] !== undefined);
    if (!holdsForeignKey(relOpts) || !holding.length) {
      continue;
    }
    const relMeta = getMeta(relOpts.entity());
    const pointing = holding.flatMap((row) => listedRows(row[relKey]).map((target) => ({ row, target })));
    const ids = await host.querier.saveMany(
      relOpts.entity(),
      pointing.map(({ target }) => target),
    );
    const columns = (target: Record<string, unknown>) =>
      Object.fromEntries(relOpts.references.map(({ local, foreign }) => [local, target[foreign] ?? null]));
    for (const row of holding) {
      Object.assign(row, columns({}));
    }
    pointing.forEach(({ row, target }, index) => {
      Object.assign(row, columns({ ...target, ...whereIds(relMeta, ids[index]) }));
    });
  }
}

/** Writes each inserted row's children, one set of statements per relation whatever the number of rows. */
export async function insertChildren<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  rows: EntityData<E>[],
): Promise<void> {
  const meta = getMeta(entity);
  for (const relKey of ownedRelations(meta)) {
    const relOpts = relationOf(meta, relKey);
    const parents = parentJoins(relOpts, meta.ids.length);
    const children = rows.flatMap((row) =>
      listedRows(row[relKey]).map((child) => ({ child, link: pointAt(parents, idOf(meta, row)) })),
    );
    if (!children.length) {
      continue;
    }
    if (!relOpts.through) {
      await host.querier.saveMany(
        relOpts.entity(),
        children.map(({ child, link }) => ({ ...child, ...link })),
      );
      continue;
    }
    const targets = targetJoins(relOpts, meta.ids.length);
    const targetIds = await host.querier.saveMany(
      relOpts.entity(),
      children.map(({ child }) => child),
    );
    await host.querier.insertMany(
      relOpts.through(),
      distinctRows(
        children.map(({ link }, index) => ({ ...link, ...pointAt(targets, targetIds[index]) })),
        columnsOf([...parents, ...targets]),
      ),
    );
  }
}

function columnsOf(joins: readonly KeyJoin[]): string[] {
  return joins.map(({ column }) => column);
}

/**
 * Makes `value` the children of each parent `ids` names, which it owns: the rows it lists are saved,
 * keeping what each does not write, and the parent's other children (a junction's other links) go. Inside
 * the transaction the update holds.
 */
export async function replaceChildren<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  relKey: RelationKey<E>,
  ids: EntityId<E>[],
  value: unknown,
): Promise<void> {
  const relOpts = relationOf(getMeta(entity), relKey);
  await (relOpts.through
    ? replaceLinks(host, entity, relOpts, relOpts.through(), ids, listedRows(value))
    : replaceOwned(host, entity, relOpts, ids, listedRows(value)));
}

/**
 * A many-to-many's links: the targets are saved, the parent's links to any other go, and the missing ones are added.
 * Its soft-deleted links go too, listed or not, so none stands in the way of the one added in its place.
 */
async function replaceLinks<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  relOpts: RelationMeta,
  holder: Type<object>,
  ids: EntityId<E>[],
  targets: readonly object[],
): Promise<void> {
  const keyCount = getMeta(entity).ids.length;
  const parents = parentJoins(relOpts, keyCount);
  const members = targetJoins(relOpts, keyCount);
  const listed = await host.querier.saveMany(relOpts.entity(), targets);
  const held: HeldRows = { holder, parents, ids, members, listed };
  const { softDelete } = getMeta(holder);
  if (softDelete) {
    for (const batch of host.keyLists(ids, parents.length)) {
      const $where = whereWith(softDelete, { $ne: null }, childrenOf(parents, batch));
      await host.querier.deleteMany(holder, { $where }, { hardDelete: true });
    }
  }
  const isLinked = await whichListed(host, held);
  await deleteUnlisted(host, held, isLinked, { hardDelete: true });
  const links = ids.flatMap((id) =>
    listed.map((targetId) => ({ ...pointAt(parents, id), ...pointAt(members, targetId) })),
  );
  await host.querier.insertMany(
    holder,
    distinctRows(links, columnsOf([...parents, ...members])).filter((link) => !isLinked(link)),
  );
}

/** The rows a parent owns: those it does not list go, and the listed ones are saved pointing at it, each parent its own. */
async function replaceOwned<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  relOpts: RelationMeta,
  ids: EntityId<E>[],
  rows: readonly object[],
): Promise<void> {
  const holder = relOpts.entity();
  const meta = getMeta(holder);
  const parents = parentJoins(relOpts, getMeta(entity).ids.length);
  // Pointed before they are told from the rest: a child may be keyed by its parent's key.
  const children = ids.flatMap((id) => rows.map((row) => ({ ...row, ...pointAt(parents, id) })));
  const keyed = children.filter((row) => namesKey(meta, row));
  const listed = distinctRows(keyed, meta.ids).map((row) => idOf(meta, row));
  await deleteUnlisted(host, { holder, parents, ids, members: keyJoins(meta.ids), listed });
  await host.querier.saveMany(holder, children);
}

/**
 * Deletes the `held` rows no list names. A list past what one statement binds cannot be split under a `NOT IN`, so the
 * rows are read, and those `isListed` misses deleted: the database compares every key, since one spelled another way in
 * JavaScript would lose its row.
 */
async function deleteUnlisted(
  host: RelatedRowsHost,
  held: HeldRows,
  isListed?: IsListed,
  opts?: QueryOptions,
): Promise<void> {
  const { holder, parents, ids, members, listed } = held;
  if (host.keyLists(listed, members.length).length <= 1) {
    const except = listed.length ? [childrenExcept(members, listed)] : [];
    for (const batch of host.keyLists(ids, parents.length)) {
      await host.querier.deleteMany(
        holder,
        { $where: whereAnd(undefined, [childrenOf(parents, batch), ...except]) },
        opts,
      );
    }
    return;
  }
  const keeps = isListed ?? (await whichListed(host, held));
  const columns = columnsOf([...parents, ...members]);
  for (const batch of host.keyLists(ids, parents.length)) {
    const rows = await host.read(holder, childrenOf(parents, batch), columns);
    const gone = rows.filter((row) => !keeps(row));
    for (const some of host.keyLists(gone, columns.length)) {
      await host.querier.deleteMany(holder, { $where: childrenOf(keyJoins(columns), some) }, opts);
    }
  }
}

/** Which of the `held` rows a list names, as the database reads them. */
async function whichListed(host: RelatedRowsHost, held: HeldRows): Promise<IsListed> {
  const columns = columnsOf([...held.parents, ...held.members]);
  const keys = new Set<string>();
  for (const $where of whereListed(host, held)) {
    (await host.read(held.holder, $where, columns)).forEach((row) => keys.add(rowKey(row, columns)));
  }
  return (row) => keys.has(rowKey(row, columns));
}

/** The `$where`s naming the `held` rows a list names, as many rows each as fit. */
function whereListed(host: RelatedRowsHost, { parents, ids, members, listed }: HeldRows): QueryWhere<object>[] {
  return host
    .keyLists(ids, parents.length)
    .flatMap((batch) =>
      host
        .keyLists(listed, members.length)
        .map((some) => whereAnd(undefined, [childrenOf(parents, batch), childrenOf(members, some)])),
    );
}

/**
 * Deletes the children of the parents `ids` names, as the parents go: a hard delete takes them all, a soft
 * delete stamps those that can be stamped and keeps the rest, junction links included, for a restore. No filter spares
 * one, as none would the database's own cascade, but a child stamped before keeps its stamp.
 * `EntityId` because a settled composite row is an object, which {@link childrenOf} reads each foreign key column out of.
 */
export async function deleteChildren<E extends object>(
  host: RelatedRowsHost,
  entity: Type<E>,
  ids: EntityId<E>[],
  opts: StatementOptions,
) {
  const meta = getMeta(entity);
  const soft = deletionOf(meta, opts).stamp !== undefined;
  for (const relKey of cascadingRelations(meta, 'delete')) {
    const relOpts = relationOf(meta, relKey);
    const target = relOpts.through ? relOpts.through() : relOpts.entity();
    const { softDelete } = getMeta(target);
    if (soft && !softDelete) {
      continue;
    }
    const children = childrenOf(parentJoins(relOpts, meta.ids.length), ids);
    const $where = soft && softDelete ? whereWith(softDelete, null, children) : children;
    await host.querier.deleteMany(target, { $where }, { ...opts, ...PAST_FILTERS, hardDelete: !soft });
  }
}
