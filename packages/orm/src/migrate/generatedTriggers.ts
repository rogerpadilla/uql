import {
  AGGREGATE_CHANGE_ALIAS,
  AGGREGATE_DELTA_ALIAS,
  AGGREGATE_VALUE_ALIAS,
  aggregateDeltaKey,
} from '../dialect/aliases.js';
import type { AbstractSqlDialect } from '../dialect/index.js';
import { joinsByAnd } from '../dialect/operators.js';
import { getMeta } from '../entity/metadata/definition.js';
import type {
  AbstractType,
  EntityMeta,
  EntityTriggerMeta,
  FieldKey,
  FieldMeta,
  QuerySql,
  RefMap,
  StampEvent,
  StoredAggregateMeta,
  TriggerEvent,
} from '../type/index.js';
import { OperandSql } from '../type/querySql.js';
import { stampEvents } from '../util/field.util.js';
import { definedEntries } from '../util/object.util.js';
import { parentJoins } from '../util/relationQuery.util.js';
import { sql } from '../util/sql.js';
import { written } from '../util/triggerWrite.js';
import { firesPerStatement, type GeneratedTrigger, rowNames } from './triggerSql.js';

type Write = 'insert' | 'update' | 'delete';

/** The rows each write moves an aggregate by: the one written adds itself, the one taken away subtracts itself. */
const WRITE_SIDES = {
  insert: [['$new', '']],
  update: [
    ['$new', ''],
    ['$old', '-'],
  ],
  delete: [['$old', '-']],
} as const satisfies Record<Write, readonly (readonly ['$new' | '$old', '' | '-'])[]>;

/** When each write fires: after it on a per-statement trigger, before it on a per-row one, ahead of the foreign key's lock. */
const WRITE_EVENTS = {
  before: { insert: 'beforeInsert', update: 'beforeUpdate', delete: 'beforeDelete' },
  after: { insert: 'afterInsert', update: 'afterUpdate', delete: 'afterDelete' },
} as const satisfies Record<'before' | 'after', Record<Write, TriggerEvent>>;

/** A stored aggregate and the entity storing it. */
type Kept = { readonly parent: EntityMeta<object>; readonly aggregate: StoredAggregateMeta };

/** Each stored aggregate among `entities`, by the entity whose rows its triggers watch. */
export function keptAggregatesByRows(entities: readonly AbstractType<object>[]): Map<AbstractType<object>, Kept[]> {
  const byRows = new Map<AbstractType<object>, Kept[]>();
  for (const entity of entities) {
    const parent = getMeta(entity);
    for (const aggregate of parent.storedAggregates ?? []) {
      const rows = aggregate.rows.entity;
      const kept = byRows.get(rows) ?? [];
      kept.push({ parent, aggregate });
      byRows.set(rows, kept);
    }
  }
  return byRows;
}

/**
 * The triggers keeping each of `kept` on `meta`'s rows, one per write, the first filling the column as it installs.
 * Once per statement where the engine can, moving a parent once per statement; before each row elsewhere, so the
 * parent's lock comes ahead of the foreign key's. See architecture/stored-aggregates.md.
 */
export function aggregateTriggers<E>(
  dialect: AbstractSqlDialect,
  meta: EntityMeta<E>,
  kept: readonly Kept[],
): GeneratedTrigger<E>[] {
  const perStatement = firesPerStatement(dialect, true);
  const timing = !perStatement && dialect.features.triggers.before ? 'before' : 'after';
  return kept.flatMap((one) => {
    const parts = spelledParts(dialect, one, rowNames(perStatement));
    return (['insert', 'update', 'delete'] as const).map((write): GeneratedTrigger<E> => ({
      on: WRITE_EVENTS[timing][write],
      name: `${one.parent.entity.name}_${one.aggregate.key}_${write}`,
      perStatement: true,
      // A row's update moves the aggregate only where it moves a column it reads.
      ...(write === 'update' && !perStatement && { of: one.aggregate.watched }),
      run: () => sql(() => (perStatement ? statementDelta(dialect, parts, write) : rowDelta(parts, write))),
      ...(write === 'insert' && { fill: fillSql(dialect, one) }),
    }));
  });
}

/** A stored aggregate's SQL, piece by piece, read off the rows a trigger names: `inserted`, or `NEW`. */
type SpelledParts = {
  readonly table: string;
  readonly column: string;
  /** Each parent key column, and the column of the row holding it. */
  readonly joins: readonly { readonly parentKey: string; readonly held: (row: string) => string }[];
  /** What a row adds to the aggregate: one, or its summed value. */
  readonly value: (row: string) => string;
  /** Whether a row counts, empty where every row does, bracketed where it stands `beside` another term. */
  readonly holds: (row: string, beside: boolean) => string;
  readonly names: Readonly<Record<'$new' | '$old', string>>;
};

function spelledParts(
  dialect: AbstractSqlDialect,
  { parent, aggregate: { key, subquery, relation, rows, where } }: Kept,
  names: SpelledParts['names'],
): SpelledParts {
  const { field } = subquery.spec;
  const table = dialect.escapedTableName(parent);
  const counted = Object.keys(where).length > 0;
  return {
    table,
    column: dialect.escapedColumnName(parent, key),
    joins: parentJoins(relation, parent.ids.length).map((join) => ({
      parentKey: `${table}.${dialect.escapedColumnName(parent, join.key)}`,
      held: (row) => `${row}.${dialect.escapedColumnName(rows, join.column)}`,
    })),
    value: (row) => (field ? `COALESCE(${row}.${dialect.escapedColumnName(rows, field)}, 0)` : '1'),
    holds: (row, beside) =>
      counted
        ? dialect.compileDdl(where, rows.entity, { escapedPrefix: `${row}.`, operand: beside && !joinsByAnd(where) })
        : '',
    names,
  };
}

/** Every row's change, grouped by parent, a parent whose rows cancel out left alone. */
function statementDelta(dialect: AbstractSqlDialect, parts: SpelledParts, write: Write): string {
  const { table, column, joins, value, holds, names } = parts;
  const id = (name: string) => dialect.escapeId(name);
  const key = (i: number) => id(aggregateDeltaKey(i));
  const changes = WRITE_SIDES[write]
    .map(([side, sign]) => {
      const row = names[side];
      const filter = holds(row, false);
      const keys = joins.map((join, i) => `${join.held(row)} ${key(i)}`).join(', ');
      return `SELECT ${keys}, ${sign}${value(row)} ${id(AGGREGATE_VALUE_ALIAS)} FROM ${row}${filter && ` WHERE ${filter}`}`;
    })
    .join(' UNION ALL ');
  const change = id(AGGREGATE_CHANGE_ALIAS);
  const delta = id(AGGREGATE_DELTA_ALIAS);
  const grouped = joins.map((_, i) => `${change}.${key(i)}`).join(', ');
  const summed = `SUM(${change}.${id(AGGREGATE_VALUE_ALIAS)})`;
  const matched = joins.map((join, i) => `${join.parentKey} = ${delta}.${key(i)}`).join(' AND ');
  return (
    `UPDATE ${table} SET ${column} = ${table}.${column} + ${delta}.${id(AGGREGATE_VALUE_ALIAS)} ` +
    `FROM (SELECT ${grouped}, ${summed} ${id(AGGREGATE_VALUE_ALIAS)} FROM (${changes}) ${change} ` +
    `GROUP BY ${grouped} HAVING ${summed} <> 0) ${delta} WHERE ${matched};`
  );
}

/** The parents one row left and joined, each moved by its own share. */
function rowDelta(parts: SpelledParts, write: Write): string {
  const { table, column, joins, value, holds, names } = parts;
  const joined = (row: string) => joins.map((join) => `${join.parentKey} = ${join.held(row)}`).join(' AND ');
  const rows = WRITE_SIDES[write].map(([side, sign]) => ({ row: names[side], sign }));
  const share = rows
    .map(({ row, sign }) => {
      const filter = holds(row, true);
      return `CASE WHEN ${joined(row)}${filter && ` AND ${filter}`} THEN ${sign}${value(row)} ELSE 0 END`;
    })
    .join(' + ');
  const reached = rows.map(({ row }) => `(${joined(row)})`).join(' OR ');
  return `UPDATE ${table} SET ${column} = ${table}.${column} + ${share} WHERE (${reached}) AND ${share} <> 0;`;
}

/** The column filled from the rows already there, by the subquery an unstored aggregate reads. */
function fillSql(dialect: AbstractSqlDialect, { parent, aggregate: { key, subquery } }: Kept): string {
  const read = dialect.compileDdl(subquery, parent.entity);
  return `UPDATE ${dialect.escapedTableName(parent)} SET ${dialect.escapedColumnName(parent, key)} = ${read}`;
}

/**
 * The triggers a stamp needs: one per event it names, each assigning the field's expression to its
 * column. Generated rather than authored, so unlike an authored body it renders on every engine from
 * one declaration.
 */
export function stampTriggers<E extends object>(
  dialect: AbstractSqlDialect,
  meta: EntityMeta<E>,
): EntityTriggerMeta<E>[] {
  const features = dialect.features.triggers;
  // Restating the row has to wait for it to be there, so those engines stamp after the write.
  const after = !features.assignsRow;
  const fields: { readonly [K in FieldKey<E>]?: FieldMeta } = meta.fields;
  return definedEntries(fields).flatMap(([key, field]) => {
    const events = stampEvents(field);
    const { computed } = field;
    if (!events?.length || !computed) {
      return [];
    }
    return events.map((event): EntityTriggerMeta<E> => ({
      on: STAMP_EVENTS[after ? 'after' : 'before'][event],
      // The event is part of the name: a stamp on both writes installs two triggers, and one identifier
      // between them would have the second replace the first rather than sit beside it.
      name: `${key}_${event}`,
      run: (newRow) => stampBody(dialect, meta, key, computed, newRow),
    }));
  });
}

/** The trigger event a stamp fires on, by when the engine lets it write and what it stamps. */
const STAMP_EVENTS = {
  before: { insert: 'beforeInsert', update: 'beforeUpdate' },
  after: { insert: 'afterInsert', update: 'afterUpdate' },
} as const satisfies Record<'before' | 'after', Record<StampEvent, TriggerEvent>>;

/**
 * The statement a stamp runs: an assignment to the incoming row where the engine allows one, else an
 * `UPDATE` of the written row after the write, by its whole key and only where the stamp still differs.
 * That `UPDATE` fires the table's triggers again; where a running trigger can fire again, `reentryGuard`
 * makes the nested run return.
 */
function stampBody<E extends object>(
  dialect: AbstractSqlDialect,
  meta: EntityMeta<E>,
  key: FieldKey<E>,
  value: QuerySql,
  newRow: RefMap<E>,
): QuerySql {
  const { entity } = meta;
  const { triggers } = dialect.features;
  // Its own row's columns read off the row being written: the incoming record, or the table the `UPDATE` restates.
  const rowPrefix = triggers.assignsRow
    ? `${rowNames(firesPerStatement(dialect)).$new}.`
    : `${dialect.escapedTableName(meta)}.`;
  const stamped = dialect.compileDdl(value, entity, { escapedPrefix: rowPrefix });
  const expression = sql(() => stamped);
  if (triggers.assignsRow) {
    const target = newRow[key];
    return triggers.body === 'function' ? sql`${target} := ${expression};` : sql`SET ${target} = ${expression};`;
  }
  const keyed = meta.ids.map((id) => [id, newRow[id]]);
  // Read through the write's own qualifier, as `keyed` is: `inserted` holds the same column name.
  const differs = new OperandSql(({ ctx, escapedPrefix }) =>
    ctx.append(dialect.neExpr(`${escapedPrefix}${dialect.escapedColumnName(meta, key)}`, stamped)),
  );
  const where = { ...Object.fromEntries(keyed), $and: [differs] };
  const restated = written({ kind: 'update', entity, set: { [key]: expression }, where });
  const { reentryGuard } = dialect.features.triggers;
  return reentryGuard ? sql`${sql(() => reentryGuard)}\n${restated}` : restated;
}
