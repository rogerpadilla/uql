import { type EntityMeta, type FieldMeta, type RelationAggregateSpec } from '../../type/index.js';
import { aggregatedColumn, keepsColumn, subqueryAggregateOf } from '../../util/field.util.js';
import { type FieldCodec, resolveCodec } from '../../util/index.js';
import { getMeta } from './definition.js';
import { findField, relationOf } from './lookup.js';
import { valueFieldOf } from './relations.js';

/** Each value-typed field's codec, resolved from its `of` the first time it is asked for: `null` where it has none. */
const codecs = new WeakMap<FieldMeta, FieldCodec | null>();

/**
 * The codec a field's values convert by: its own, or the key it references', so a foreign key to a value-typed
 * key reads and writes as that key does. Resolved from `of` wherever the field was written, a derived one included.
 */
export function codecOf(field: FieldMeta | undefined): FieldCodec | undefined {
  if (!field) {
    return undefined;
  }
  let codec = codecs.get(field);
  if (codec === undefined) {
    const valued = valueFieldOf(field);
    codec = codecs.get(valued);
    if (codec === undefined) {
      codec = valued.of ? resolveCodec(valued.of, valued) : null;
      codecs.set(valued, codec);
    }
    if (valued !== field) {
      codecs.set(field, codec);
    }
  }
  return codec ?? undefined;
}

/** The column a relation aggregate reads, in the entity it aggregates; `undefined` for one answering as itself. */
export function aggregatedFieldOf<E>(
  meta: EntityMeta<E>,
  spec: RelationAggregateSpec,
): { readonly meta: EntityMeta<object>; readonly field: FieldMeta | undefined } | undefined {
  const key = aggregatedColumn(spec.op, spec.field);
  if (key === undefined) {
    return undefined;
  }
  const target = getMeta(relationOf(meta, spec.relation).entity());
  return { meta: target, field: findField(target, key) };
}

/** The codec a field's values convert by where it is read or compared: a relation aggregate's where it keeps its column. */
export function fieldCodecOf<E>(meta: EntityMeta<E>, field: FieldMeta | undefined): FieldCodec | undefined {
  const spec = subqueryAggregateOf(field);
  if (!spec) {
    return codecOf(field);
  }
  const read = keepsColumn(spec.op) ? aggregatedFieldOf(meta, spec) : undefined;
  return read && fieldCodecOf(read.meta, read.field);
}
