import type { EntityMeta, FieldOptions, QueryAggregate, ViewFind } from '../../type/index.js';
import { parseGroupMap } from '../../util/aggregate.util.js';
import { normalizeScalarFieldSelection } from '../../util/dialect.util.js';
import { aggregateShape, fieldShape, type Shape, type ViewSources } from './columnShape.js';
import { relationOf } from './lookup.js';

/** A view column as an aggregate states it: a group, which may key the view, or an aggregate. */
type ViewColumn = { readonly alias: string; readonly group: boolean; readonly shape: Shape };

/** A view's columns off its aggregate: each group as the column it reads, each aggregate as what it answers. */
export function aggregateColumns(
  source: EntityMeta<object>,
  query: QueryAggregate<object>,
  sources: ViewSources,
): Record<string, FieldOptions> {
  const columns = parseGroupMap(query.$group, query.$select).map((entry): ViewColumn =>
    entry.kind === 'key'
      ? { alias: entry.alias, group: true, shape: groupColumn(source, entry.path, sources) }
      : {
          alias: entry.alias,
          group: false,
          // An aggregate over no rows is `0` for a count, `NULL` for the rest.
          shape: {
            ...aggregateShape(source, entry.op, entry.field, sources),
            ...(entry.op !== '$count' && { nullable: true }),
          },
        },
  );
  const groups = columns.filter(({ group }) => group);
  // The groups are the key only where none can be NULL: NULL groups are not unique.
  const keyed = groups.length > 0 && groups.every(({ shape }) => !shape.nullable);
  return Object.fromEntries(
    columns.map(({ alias, group, shape }) => [alias, keyed && group ? { ...shape, isId: true } : shape]),
  );
}

/** A view's columns off its find: each field it selects as its source's, keyed by its source's key where it selects it. */
export function findColumns(
  source: EntityMeta<object>,
  query: ViewFind<object>,
  sources: ViewSources,
): Record<string, FieldOptions> {
  const keys = normalizeScalarFieldSelection(source, query.$select);
  const keyed = source.ids.length > 0 && source.ids.every((id) => keys.includes(id));
  return Object.fromEntries(
    keys.map((key) => {
      const column = fieldShape(source, key, sources);
      return [key, keyed && source.ids.includes(key) ? { ...column, isId: true } : column];
    }),
  );
}

/** A group's column: the field at the end of its path, through the to-ones a group joins as required. */
function groupColumn(source: EntityMeta<object>, path: readonly string[], sources: ViewSources): Shape {
  let meta = source;
  for (const key of path.slice(0, -1)) {
    meta = sources.metaOf(relationOf(meta, key).entity());
  }
  return fieldShape(meta, path.at(-1)!, sources);
}
