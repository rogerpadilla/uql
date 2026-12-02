import type {
  AbstractType,
  EntityGetter,
  EntityMeta,
  FieldOptions,
  RelationAggregateOp,
  RelationAggregateSpec,
} from '../../type/index.js';
import {
  AGGREGATE_OPS,
  aggregatedColumn,
  subqueryAggregateOf,
  aggregateOwnAnswer,
  isIntegerColumn,
} from '../../util/field.util.js';
import { getKeys } from '../../util/object.util.js';
import { fieldOf, relationOf } from './lookup.js';

/**
 * Whether a view column keeps each option of the column it reads: its shape and exposure, nothing a write or the
 * schema means. Total over `FieldOptions`, so an option added there is decided here. Its key is set apart.
 */
const KEPT = {
  type: true,
  columnType: true,
  length: true,
  precision: true,
  scale: true,
  dimensions: true,
  distance: true,
  enum: true,
  schema: true,
  nullable: true,
  wire: true,
  name: false,
  isId: false,
  references: false,
  onDelete: false,
  computed: false,
  stored: false,
  updatable: false,
  eager: false,
  onInsert: false,
  onUpdate: false,
  softDelete: false,
  tenant: false,
  version: false,
  unique: false,
  defaultValue: false,
  autoIncrement: false,
  index: false,
  comment: false,
} as const satisfies Record<keyof FieldOptions, boolean>;

type ShapeKey = { [K in keyof typeof KEPT]: (typeof KEPT)[K] extends true ? K : never }[keyof typeof KEPT];

const SHAPE_KEYS = getKeys(KEPT).filter((key): key is ShapeKey => KEPT[key]);

/** A column a view or a stored aggregate derives: its shape, and the entity whose key it holds, where it reads one. */
export type Shape = Pick<FieldOptions, ShapeKey | 'references'>;

/** What a view reads its sources through, which the registry gives: it imports this module. */
export type ViewSources = {
  /** An entity's registered meta, its relations settled so a path through them resolves. */
  readonly metaOf: (entity: AbstractType<object>) => EntityMeta<object>;
  /** The entity whose sole key a column holds: its own, or the one it references. */
  readonly keyOwnerOf: (meta: EntityMeta<object>, key: string) => EntityGetter | undefined;
};

/** A field's shape, holding the key it holds; a relation aggregate's is what it answers. */
export function fieldShape(meta: EntityMeta<object>, key: string, sources: ViewSources): Shape {
  const field = fieldOf(meta, key);
  const spec = subqueryAggregateOf(field);
  if (spec) {
    return { ...relationAggregateShape(meta, spec, sources), ...(field.nullable && { nullable: true }) };
  }
  const owner = sources.keyOwnerOf(meta, key);
  return { ...pickShape(field), ...(owner && { references: owner }) };
}

/** What a relation aggregate of `meta` answers, read off its target, less its nullability. */
export function relationAggregateShape<E>(
  meta: EntityMeta<E>,
  spec: RelationAggregateSpec,
  sources: ViewSources,
): Shape {
  const target = sources.metaOf(relationOf(meta, spec.relation).entity());
  return aggregateShape(target, spec.op, spec.field, sources);
}

/**
 * What an aggregate over `meta`'s `key` answers, as {@link AGGREGATE_OPS} says, less its nullability, which its
 * caller decides. Only one answering as the column it read keeps that column's shape and key; a total widens it.
 */
export function aggregateShape(
  meta: EntityMeta<object>,
  op: RelationAggregateOp,
  key: string | undefined,
  sources: ViewSources,
): Shape {
  const column = aggregatedColumn(op, key);
  if (column === undefined) {
    return aggregateOwnAnswer(op);
  }
  const { nullable: _, ...shape } = fieldShape(meta, column, sources);
  return AGGREGATE_OPS[op].answers === 'total' ? summedShape(shape) : shape;
}

/** A sum of a column: its kind, past any bound, since a sum outgrows its values; a whole number's is a `BIGINT`. */
function summedShape(shape: Shape): Shape {
  const { type, columnType, wire } = shape;
  const exposed = wire !== undefined && { wire };
  if (isIntegerColumn(shape)) {
    return { type: type === BigInt ? BigInt : Number, ...exposed };
  }
  const unbounded = columnType ?? (type === Number ? 'decimal' : undefined);
  return { type, ...(unbounded !== undefined && { columnType: unbounded }), ...exposed };
}

function pickShape(field: FieldOptions): Shape {
  const shape: Shape = {};
  for (const key of SHAPE_KEYS) {
    if (field[key] !== undefined) {
      Object.assign(shape, { [key]: field[key] });
    }
  }
  return shape;
}
