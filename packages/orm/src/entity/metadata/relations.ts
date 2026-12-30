import { holdsForeignKey, isToManyRelation } from '../../query/relationQuery.js';
import { isCascadable } from '../../query/writtenRow.js';
import {
  type EntityGetter,
  type EntityMeta,
  type FieldMeta,
  type RelationMeta,
  type RelationReferences,
  type RelationRegistration,
  type AbstractType,
} from '../../type/index.js';
import { fieldKeys, isInlinedExpression } from '../../util/field.util.js';
import { valueTypesOf, definedEntries } from '../../util/index.js';
import { UqlUsageError } from '../../util/uqlError.js';
import { registeredMeta } from './definition.js';
import { whyReadOnly, soleIdOf } from './key.js';
import { findField, fieldOf, findRelation } from './lookup.js';

export function fillRelations<E>(meta: EntityMeta<E>): void {
  for (const [relKey, relation] of definedEntries(meta.relations)) {
    const at = `'${meta.entity.name}.${relKey}'`;
    const references = settledReferences(at, meta, relation);
    if (!references.length) {
      throw new UqlUsageError(`${at} has no columns to join on.`);
    }
    if (!relation.through) {
      assertJoins(at, meta, relation, references);
    }
    assertKeyedJoin(at, relation);
    if (holdsForeignKey(relation) && isCascadable('delete', relation.cascade)) {
      throw new UqlUsageError(
        `${at} holds the key of a '${relation.entity().name}' other rows may point at too, so it cascades ` +
          "'persist' only: cascade a delete from the side that owns the rows.",
      );
    }
  }
}

/**
 * Refuses a relation reaching an entity with no key where it needs one: a to-one tells no row from a row of nulls
 * without it, and a cascade writes rows such an entity never takes. A to-many reads it by the parent's key alone.
 */
function assertKeyedJoin(at: string, relation: RelationRegistration): void {
  const target = registeredMeta(relation.entity());
  if (target.readOnly && relation.cascade) {
    throw new UqlUsageError(`${at} cascades into '${target.entity.name}', which ${whyReadOnly(target)}`);
  }
  if (!target.ids.length && !isToManyRelation(relation)) {
    throw new UqlUsageError(`${at} reaches '${target.entity.name}', which has no primary key to join to`);
  }
}

/**
 * The pairs a relation joins on, settled on first read, whether its own entity is being resolved or another
 * needs it. Never resolving an entity is what keeps it from recursing, and the one column a to-one names is
 * paired with its target's key only here, since registration can run before the target has one.
 */
function settledReferences<E>(at: string, meta: EntityMeta<E>, relOpts: RelationRegistration): RelationReferences {
  const { references, mappedBy, through } = relOpts;
  if (typeof references === 'string') {
    const target = registeredMeta(relOpts.entity());
    if (mappedBy || isToManyRelation(relOpts) || target.ids.length > 1) {
      throw new UqlUsageError(
        `${at} names one column, '${references}', which only a to-one holding a foreign key to a one-column key ` +
          'can: pair the columns, [{ local, foreign }].',
      );
    }
    relOpts.references = [{ local: references, foreign: soleIdOf(target, 'a foreign key') }];
    return relOpts.references;
  }
  if (references) return references;
  if (mappedBy) return fillInverseSide(at, meta, relOpts, mappedBy);
  if (through) return fillThrough(at, meta, relOpts, through);
  const inferred = inferredJoin(at, meta, relOpts);
  if (inferred) {
    Object.assign(relOpts, inferred);
    return settledReferences(at, meta, relOpts);
  }
  throw new UqlUsageError(
    isToManyRelation(relOpts)
      ? `${at} is a to-many relation with no way to join: it needs 'mappedBy' (the member on the other side), ` +
          "'through' (a junction entity), or 'references' (the columns)."
      : `${at} needs 'references', the foreign key column it joins by, or 'mappedBy', the member on the other ` +
          'side holding it.',
  );
}

/**
 * The join a relation naming none can only mean: a many-to-one's one field referencing its target, a one-to-many's
 * one many-to-one on the target pointing back. Nothing where there is none; refused where there are several.
 */
function inferredJoin<E>(
  at: string,
  meta: EntityMeta<E>,
  relOpts: RelationRegistration,
): Pick<RelationRegistration, 'references' | 'mappedBy'> | undefined {
  const target = relOpts.entity();
  if (relOpts.cardinality === 'm1') {
    const columns = fieldKeys(meta, (field) => !!field.references && isA(target, field.references()));
    const references = onlyCandidate(at, columns, 'join by', `a foreign key to '${target.name}'`, 'references');
    return references === undefined ? undefined : { references };
  }
  if (relOpts.cardinality === '1m') {
    const back = definedEntries<string, RelationMeta>(registeredMeta(target).relations)
      .filter(([, relation]) => relation.cardinality === 'm1' && isA(meta.entity, relation.entity()))
      .map(([key]) => key);
    const mappedBy = onlyCandidate(at, back, 'be mapped by', `a relation to '${meta.entity.name}'`, 'mappedBy');
    return mappedBy === undefined ? undefined : { mappedBy };
  }
  return undefined;
}

/** The one candidate, nothing for none, and a refusal naming each where there are several. */
function onlyCandidate(
  at: string,
  candidates: readonly string[],
  verb: string,
  each: string,
  option: string,
): string | undefined {
  if (candidates.length > 1) {
    const named = candidates.map((key) => `'${key}'`);
    throw new UqlUsageError(
      `${at} could ${verb} ${named.slice(0, -1).join(', ')} or ${named.at(-1)}, each ${each}: name one with '${option}'.`,
    );
  }
  return candidates[0];
}

/**
 * Each key of this entity, then each of the target, paired with the junction's one column referencing it.
 * Both groups live on the junction whatever the cardinality, as `deleteRelations` and every dialect read
 * them, and a composite key gives a pair per column, which is what makes a join address a whole key.
 */
function fillThrough<E>(
  at: string,
  meta: EntityMeta<E>,
  relOpts: RelationRegistration,
  through: EntityGetter,
): RelationReferences {
  const junction = registeredMeta(through());
  relOpts.references = [
    ...junctionReferences(at, junction, meta),
    ...junctionReferences(at, junction, registeredMeta(relOpts.entity())),
  ];
  return relOpts.references;
}

function fillInverseSide<E>(
  at: string,
  meta: EntityMeta<E>,
  relOpts: RelationRegistration,
  mappedBy: string,
): RelationReferences {
  const relMeta = registeredMeta(relOpts.entity());
  const other = `'${relMeta.entity.name}.${mappedBy}'`;

  if (findField(relMeta, mappedBy)) {
    if (meta.ids.length > 1) {
      throw new UqlUsageError(
        `${at} is mapped by ${other}, one column, but the primary key of ` +
          `'${meta.entity.name}' is composite (${meta.ids.join(', ')}). Map it by the relation on the other side ` +
          'instead, which joins every column of the key.',
      );
    }
    // `local` is this entity's own key, as in every other pair.
    relOpts.references = [{ local: soleIdOf(meta, `${at}, mapped by a column,`), foreign: mappedBy }];
    return relOpts.references;
  }

  const owner: RelationRegistration | undefined = findRelation(relMeta, mappedBy);
  if (!owner) {
    throw new UqlUsageError(
      `${at} is mapped by '${mappedBy}', which is neither a field nor a relation of '${relMeta.entity.name}'.`,
    );
  }
  if (owner.mappedBy) {
    throw new UqlUsageError(`${at} is mapped by ${other}, an inverse side too, so neither owns the foreign key.`);
  }
  const ownerTarget = owner.entity();
  if (!isA(meta.entity, ownerTarget)) {
    throw new UqlUsageError(
      `${at} is mapped by ${other}, a relation to '${ownerTarget.name}', not to '${meta.entity.name}'.`,
    );
  }
  const ownerReferences = settledReferences(other, relMeta, owner);

  // Two different flips: a junction's pairs are the owner's group followed by ours, so the two groups
  // swap - `toReversed` would also reverse each group, pairing a composite's columns crosswise. A
  // plain foreign key is one pair per key whose ends swap.
  relOpts.references =
    relOpts.cardinality === 'm1' || relOpts.cardinality === 'mm'
      ? [...ownerReferences.slice(relMeta.ids.length), ...ownerReferences.slice(0, relMeta.ids.length)]
      : ownerReferences.map(({ local, foreign }) => ({ local: foreign, foreign: local }));
  relOpts.through = owner.through;
  return relOpts.references;
}

/**
 * Refuses a join on a column either entity does not store, a one-column join whose foreign key, on whichever
 * side holds it, points at another entity, and a join whose column holds another kind of value than its key.
 */
function assertJoins<E>(
  at: string,
  meta: EntityMeta<E>,
  relOpts: RelationRegistration,
  pairs: RelationReferences,
): void {
  const target = registeredMeta(relOpts.entity());
  // Only the owning side of a to-one holds its foreign key; an inverse side and a to-many join on the target's.
  const holdsLocally = holdsForeignKey(relOpts);
  const single = pairs.length === 1;
  for (const { local, foreign } of pairs) {
    assertJoinColumn(at, { meta, key: local, joins: target.entity, holds: holdsLocally && single });
    assertJoinColumn(at, { meta: target, key: foreign, joins: meta.entity, holds: !holdsLocally && single });
    if (holdsLocally) {
      assertKindsJoin(at, fieldOf(meta, local), valueFieldOf(fieldOf(target, foreign)), target.entity.name);
    }
  }
}

/** Refuses a join column that is no column, or a foreign key to another entity than the one it joins. */
function assertJoinColumn(
  at: string,
  side: {
    meta: { entity: AbstractType<unknown>; fields: Record<string, FieldMeta | undefined> };
    key: string;
    joins: AbstractType<unknown>;
    holds: boolean;
  },
): void {
  const column = `'${side.meta.entity.name}.${side.key}'`;
  const field = side.meta.fields[side.key];
  if (!field || isInlinedExpression(field)) {
    throw new UqlUsageError(`${at} joins ${column}, which is not a column: declare it with '@Field'.`);
  }
  const referenced = side.holds ? field.references?.() : undefined;
  if (referenced && !isA(side.joins, referenced)) {
    throw new UqlUsageError(
      `${at} joins ${column}, a foreign key to '${referenced.name}', not to '${side.joins.name}'.`,
    );
  }
}

/** Whether `entity` is `base` or extends it, as an entity inheriting a relation does. */
function isA(entity: AbstractType<unknown>, base: AbstractType<unknown>): boolean {
  return entity === base || entity.prototype instanceof base;
}

/**
 * The foreign keys an entity holds: each owning to-one's columns, and each `f.references()` no
 * relation joins on, as the many-to-one it describes, once its target has registered a key. What the
 * schema build constrains and a junction joins by, settling the relations holding them first.
 */
export function foreignKeysOf<E>(meta: EntityMeta<E>): RelationMeta[] {
  const owning = definedEntries(meta.relations)
    .filter(([, relation]) => holdsForeignKey(relation))
    .map(([relKey, relation]) => {
      settledReferences(`'${meta.entity.name}.${relKey}'`, meta, relation);
      return relation;
    });
  const joined = new Set(owning.flatMap(({ references }) => references.map(({ local }) => local)));
  const columns = definedEntries(meta.fields).flatMap(([key, field]): RelationMeta[] => {
    if (!field.references) return [];
    const target = registeredMeta(field.references());
    // A joined column's kinds were checked when its relation settled.
    if (joined.has(key) || !target.ids.length) return [];
    if (!field.typeFromReference && target.ids.length === 1) {
      assertKindsJoin(
        `'${meta.entity.name}.${key}'`,
        field,
        valueFieldOf(fieldOf(target, target.ids[0])),
        target.entity.name,
      );
    }
    if (target.ids.length > 1) {
      throw new UqlUsageError(
        `'${meta.entity.name}.${key}' cannot reference '${target.entity.name}', whose primary key is composite ` +
          `(${target.ids.join(', ')}): a column points at one. Declare a column per key and pair each with it ` +
          `in a '@ManyToOne' to '${target.entity.name}'.`,
      );
    }
    return [{ entity: field.references, cardinality: 'm1', references: [{ local: key, foreign: target.ids[0] }] }];
  });
  return [...owning, ...columns];
}

/**
 * The fields holding another entity's primary key, each with that entity: each column of a foreign key paired with
 * a column of its target's key, whether `f.references()` or a relation declares it. Per entity, not per field: an
 * entity extending another may join by other columns. Kept once resolved.
 */
export function referenceKeys<E>(meta: EntityMeta<E>): ReadonlyMap<string, EntityGetter> {
  return (
    meta.referenceKeys ??
    new Map(
      foreignKeysOf(meta).flatMap(({ entity, references }) => {
        const { ids } = registeredMeta(entity());
        return references
          .filter(({ foreign }) => ids.some((id) => id === foreign))
          .map(({ local }) => [local, entity] as const);
      }),
    )
  );
}

/**
 * The field whose type `field`'s values take: the key it references where it gave `references` and neither a
 * `type` nor a `columnType`, followed down a chain of them; `field` itself otherwise.
 */
export function valueFieldOf(field: FieldMeta, seen?: Set<EntityGetter>): FieldMeta {
  if (field.columnType || !field.typeFromReference || !field.references || seen?.has(field.references)) {
    return field;
  }
  seen = (seen ?? new Set()).add(field.references);
  const target = registeredMeta(field.references());
  return valueFieldOf(fieldOf(target, soleIdOf(target, 'a foreign key')), seen);
}

/** The kinds a column of `type` holds as a join compares them, as `HoldsKind` does: a bigint is a number, which BIGINT widens. */
function joinedKinds(type: FieldMeta['type']) {
  const types = valueTypesOf(type);
  return types && [...new Set(types.map((kind) => (kind === 'bigint' ? 'number' : kind)))];
}

/** Refuses a join whose column holds another kind of value than the key it joins to, which no join matches. */
function assertKindsJoin(at: string, held: FieldMeta, key: FieldMeta, target: string): void {
  const heldKinds = joinedKinds(held.type);
  if (!heldKinds) return;
  const neededKinds = joinedKinds(key.type);
  if (neededKinds && !neededKinds.every((kind) => heldKinds.includes(kind))) {
    throw new UqlUsageError(
      `${at} holds a ${heldKinds.join(' or ')}, but the key of '${target}' it references is a ${neededKinds.join(' or ')}`,
    );
  }
}

/** Each key of `side`, paired with the one column of `junction` referencing it: a rename of either follows. */
function junctionReferences<S>(at: string, junction: EntityMeta<object>, side: EntityMeta<S>): RelationReferences {
  const pairs = foreignKeysOf(junction).flatMap(({ entity, references }) =>
    Object.is(entity(), side.entity) ? references : [],
  );
  return side.ids.map((key) => {
    const [pair, ...others] = pairs.filter(({ foreign }) => foreign === key);
    const referenced = `'${side.entity.name}.${key}'`;
    if (!pair) {
      const declare =
        side.ids.length > 1
          ? `a column per key, paired in a '@ManyToOne' to '${side.entity.name}'`
          : `'f.references(() => ${side.entity.name})'`;
      throw new UqlUsageError(
        `${at} joins through '${junction.entity.name}', which has no column referencing ${referenced}: declare ${declare}.`,
      );
    }
    if (others.length) {
      const columns = [pair, ...others].map(({ local }) => `'${local}'`).join(' and ');
      throw new UqlUsageError(
        `${at} joins through '${junction.entity.name}', where ${columns} each reference ${referenced}: a junction ` +
          'needs exactly one column per key of each side.',
      );
    }
    return { local: pair.local, foreign: key };
  });
}
