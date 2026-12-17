import { fieldsRead } from '../../dialect/operators.js';
import type { EntityMeta, FieldOptions, QueryWhere, StoredAggregateMeta } from '../../type/index.js';
import { AGGREGATE_OPS, isDatabaseWritten, storedAggregateOf } from '../../util/field.util.js';
import { mergeFilters } from '../../util/filters.util.js';
import { contextKeys } from '../../util/policy.util.js';
import { parentJoins } from '../../util/relationQuery.util.js';
import { UqlUsageError } from '../../util/uqlError.js';
import { relationAggregateShape, type ViewSources } from './columnShape.js';
import { fieldOf, relationOf } from './lookup.js';

/**
 * The column a stored aggregate holds, and how its triggers keep it, `undefined` where `meta`'s `key` stores none. They
 * watch the target's rows, or a many-to-many's junction's, which know no more of the target than its key: those count
 * by the junction's own filters, as the subquery filling the column does.
 */
export function storedAggregate<E>(
  meta: EntityMeta<E>,
  key: string,
  sources: ViewSources,
): { readonly column: FieldOptions; readonly kept: StoredAggregateMeta } | undefined {
  const fields: Readonly<Record<string, FieldOptions | undefined>> = meta.fields;
  const subquery = storedAggregateOf(fields[key]);
  if (!subquery) {
    return undefined;
  }
  const { spec } = subquery;
  const refuse = (why: string): never => {
    throw new UqlUsageError(
      `'${meta.entity.name}.${key}' cannot be stored: ${why}. Drop '.stored()' to have it read on each query.`,
    );
  };
  if (!AGGREGATE_OPS[spec.op].storable) {
    refuse('only a count or a sum moves by what each write changes');
  }
  if (spec.page) {
    refuse('a page of the related rows is read in order, which no trigger keeps');
  }
  const relation = relationOf(meta, spec.relation);
  const target = sources.metaOf(relation.entity());
  const rows = relation.through ? sources.metaOf(relation.through()) : target;
  if (target.entity === meta.entity) {
    refuse("its rows are its own entity's, and a trigger cannot write the table it fires on everywhere");
  }
  if (target.view) {
    refuse(`'${target.entity.name}' is a view, which holds no rows a trigger fires on`);
  }
  for (const read of new Set([target, rows])) {
    if (read.policies?.length) {
      refuse(`'${read.entity.name}' has policies, and a stored value would count rows its reader cannot see`);
    }
  }
  if (spec.field && isDatabaseWritten(fieldOf(target, spec.field))) {
    refuse(`'${spec.field}' is written by the database, after the trigger reading it may have fired`);
  }
  const counted = keptWhere(target, spec.where ?? {}, refuse);
  if (rows !== target && (spec.field !== undefined || counted.read.size)) {
    refuse("a junction's row knows no more of its target than its key, so a many-to-many stores a plain count only");
  }
  const { where, read } = rows === target ? counted : keptWhere(rows, {}, refuse);
  const joins = parentJoins(relation, meta.ids.length).map(({ column }) => column);
  const watched = [...new Set([...joins, ...(spec.field ? [spec.field] : []), ...read])];
  return {
    // Its value over no rows, which a parent holds until its first related row. Only a storable op reaches here,
    // and each reads a number over no rows, never the null a non-storable aggregate would.
    column: {
      ...relationAggregateShape(meta, spec, sources),
      defaultValue: AGGREGATE_OPS[spec.op].overNoRows!,
    },
    kept: { key, subquery, relation, rows, where, watched },
  };
}

/**
 * The rows a stored aggregate counts: its own `$where`, and the filters the target applies by default, a soft delete
 * among them, merged as a read merges them. Refused where any reads what the row alone does not hold - the context,
 * SQL, a relation, a computed field - which no trigger can tell when the row is written.
 */
function keptWhere(
  target: EntityMeta<object>,
  where: QueryWhere<object>,
  refuse: (why: string) => never,
): { readonly where: QueryWhere<object>; readonly read: ReadonlySet<string> } {
  for (const [name, filter] of Object.entries(target.filters ?? {})) {
    if (filter.default !== false && (typeof filter.where === 'function' || contextKeys(filter.where).size)) {
      refuse(`'${target.entity.name}' filters its rows by '${name}', which reads the context`);
    }
  }
  const kept = mergeFilters(target, where);
  const read =
    fieldsRead(target, kept) ??
    refuse('its $where reads past the row: SQL, a relation or a computed field, which no write of the row moves');
  return { where: kept, read };
}
