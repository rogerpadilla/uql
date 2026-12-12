import {
  type ColumnFamily,
  COLUMN_TYPES,
  type EntityMeta,
  type FieldKey,
  type FieldMeta,
  type FieldOptions,
  type NumericColumnType,
  type QuerySql,
  type StampEvent,
  RelationAggregate,
  type RelationAggregateOp,
  type RelationAggregateSpec,
} from '../type/index.js';
import { definedEntries, getKeys } from './object.util.js';
import { UqlUsageError } from './uqlError.js';

// Constructors and type strings in one map: a logical type is either, and every caller asks the same
// question of both.
const FAMILY_OF = new Map<unknown, ColumnFamily>([
  [String, 'string'],
  [Number, 'numeric'],
  [BigInt, 'numeric'],
  [Boolean, 'boolean'],
  [Date, 'date'],
  ...getKeys(COLUMN_TYPES).flatMap((family) => COLUMN_TYPES[family].map((type) => [type, family] as const)),
]);

/** The family of a logical field type, or `undefined` where it names none. */
export function columnFamily(type: unknown): ColumnFamily | undefined {
  return FAMILY_OF.get(typeof type === 'string' ? type.toLowerCase() : type);
}

/**
 * Whether a field reads as an exact decimal's text: a DECIMAL column not declared `Number` or `BigInt`,
 * which opt in to a JS number, rounding where it has to.
 */
export function isExactDecimal(field: Pick<FieldOptions, 'type' | 'columnType'>): boolean {
  const column = field.columnType ?? field.type;
  return field.type !== Number && field.type !== BigInt && (column === 'decimal' || column === 'numeric');
}

/** The numeric column types that hold whole numbers. */
const INTEGER_COLUMN_TYPES: ReadonlySet<string> = new Set<NumericColumnType>([
  'int',
  'integer',
  'tinyint',
  'smallint',
  'bigint',
]);

/**
 * Whether a field's column holds whole numbers: a declared integer type, or a `Number` or `BigInt`
 * with no scale, which every engine here stores as BIGINT.
 */
export function isIntegerColumn(field: Pick<FieldOptions, 'type' | 'columnType' | 'precision' | 'scale'>): boolean {
  const type = field.columnType ?? field.type;
  if (typeof type === 'string') {
    return INTEGER_COLUMN_TYPES.has(type.toLowerCase());
  }
  return type === BigInt || (type === Number && !field.precision && !field.scale);
}

/**
 * Whether the field's expression is spliced into each statement that reads it, rather than stored.
 * Every read site asks this - the DDL skip, the projection, the `$where` and `ORDER BY` operands -
 * because an inlined field has no column to name, while a stored one is read like any other.
 */
export function isInlinedExpression<F extends FieldOptions>(field: F): field is F & Required<Pick<F, 'computed'>> {
  return field.computed !== undefined && !field.stored;
}

/** Whether the entity puts anything on its table the database runs: an authored trigger, or a stamp. */
export function hasTriggers<E>(meta: EntityMeta<E>): boolean {
  return (
    Boolean(meta.triggers?.length) || definedEntries(meta.fields).some(([, field]) => stampEvents(field) !== undefined)
  );
}

/**
 * The events the database writes this field on, or `undefined` where it is not a stamp. A stamp is a
 * real column the engine fills on each event, which is how an expression too volatile for a generated
 * column - `now()` - is still kept by the database rather than by whoever happens to write the row.
 */
export function stampEvents(field: FieldOptions): readonly StampEvent[] | undefined {
  return Array.isArray(field.stored) ? field.stored : undefined;
}

/**
 * The relation aggregate a field reads on each query, where it computes one rather than writing SQL: what
 * it reads, off which relation, narrowed and capped how. Every engine renders it from this - a correlated
 * subquery on SQL, a lookup on MongoDB - so both read the same declaration rather than parsing SQL. A
 * stored one is a column, read like any other: see {@link storedAggregateOf}.
 */
export function subqueryAggregateOf(field: FieldOptions | undefined): RelationAggregateSpec | undefined {
  const computed = field?.computed;
  return computed instanceof RelationAggregate && !field?.stored ? computed.spec : undefined;
}

/** The relation aggregate a field stores, a column triggers on the related rows keep. */
export function storedAggregateOf(field: FieldOptions | undefined): RelationAggregate | undefined {
  const computed = field?.computed;
  return computed instanceof RelationAggregate && field?.stored === true ? computed : undefined;
}

/** The expression a generated column holds: a stored one's, but an aggregate's, which triggers keep instead. */
export function generatedExpression(field: FieldOptions): QuerySql | undefined {
  const { computed } = field;
  return field.stored === true && computed && !(computed instanceof RelationAggregate) ? computed : undefined;
}

/** The field an aggregate answering as itself reads back as, whatever column it read. */
type OwnAnswer = Pick<FieldOptions, 'type' | 'columnType'>;

/**
 * What one aggregate answers as, what a relation aggregate reads where the relation holds no row, and whether a write
 * moves it by what that write changed alone, so triggers can keep it stored.
 */
type AggregateSemantics = {
  readonly answers: OwnAnswer | 'column' | 'total';
  readonly overNoRows: boolean | number | null;
  readonly storable: boolean;
};

/**
 * Every aggregate's semantics, one entry per op. An existence, a count or a mean answers as itself; `$min` and
 * `$max` as the column they read; `$sum` as that column widened to a `total`, so a `SUM` over a wide integer stays
 * exact. Over no related row, a relation's `$sum` reads `0`, as a query's over no rows does not. The run-time twin
 * of `QueryAggregateFnResult` and `RelationRef`.
 */
export const AGGREGATE_OPS = {
  $exists: { answers: { type: Boolean }, overNoRows: false, storable: false },
  $count: { answers: { type: Number }, overNoRows: 0, storable: true },
  $avg: { answers: { type: Number, columnType: 'double' }, overNoRows: null, storable: false },
  $sum: { answers: 'total', overNoRows: 0, storable: true },
  $min: { answers: 'column', overNoRows: null, storable: false },
  $max: { answers: 'column', overNoRows: null, storable: false },
} as const satisfies Readonly<Record<RelationAggregateOp, AggregateSemantics>>;

/** Whether an aggregate answers as the column it reads, a `$min`/`$max`, so keeps its value type; a total widens past it. */
export function keepsColumn(op: RelationAggregateOp): boolean {
  return AGGREGATE_OPS[op].answers === 'column';
}

/** The column an aggregate answers as, kept or totalled, or `undefined` where it answers as itself. */
export function aggregatedColumn(op: RelationAggregateOp, key: string | undefined): string | undefined {
  return typeof AGGREGATE_OPS[op].answers === 'string' ? key : undefined;
}

/** What an aggregate reading no column answers as: its own type, or a number for one that names no column. */
export function aggregateOwnAnswer(op: RelationAggregateOp): OwnAnswer {
  const { answers } = AGGREGATE_OPS[op];
  return typeof answers === 'string' ? { type: Number } : answers;
}

/** An aggregate as a computed field holds it: nullable where it reads `null` over no related row. */
export function aggregateField(aggregate: RelationAggregate): FieldOptions {
  return { computed: aggregate, ...(AGGREGATE_OPS[aggregate.spec.op].overNoRows === null && { nullable: true }) };
}

/**
 * Whether the database supplies this field's value, so no insert or update may write it: a stored
 * computed column *is* a real column, read like one, but writing to it is an error on every engine.
 */
export function isDatabaseWritten(field: FieldOptions): boolean {
  return field.computed !== undefined;
}

export type CallbackKey = keyof Pick<FieldOptions, 'onInsert' | 'onUpdate'>;

/** Whether a write by `callbackKey` persists `field`: never one the database writes, nor an `updatable(false)` one on update. */
export function isWrittenOn(field: FieldOptions, callbackKey: CallbackKey): boolean {
  return !isDatabaseWritten(field) && (callbackKey !== 'onUpdate' || field.updatable !== false);
}

/** The column family of a field, from its `columnType` if set, else from its `type`. */
export function fieldFamily(field: FieldOptions): ColumnFamily | undefined {
  return columnFamily(field.columnType ?? field.type);
}

/** Whether the column is NOT NULL: every column is, a key included, unless it declares `nullable()`. */
export function declaresNotNull(field: FieldOptions): boolean {
  return field.nullable !== true;
}

/** Whether a row holds nothing in `column` unless written: required, with no default, and not one the engine fills. */
export function lacksValue(column: {
  readonly nullable: boolean;
  readonly defaultValue?: unknown;
  readonly generatedAs?: string;
  readonly isAutoIncrement: boolean;
}): boolean {
  return !column.nullable && column.defaultValue === undefined && !column.generatedAs && !column.isAutoIncrement;
}

/**
 * What a row holds in a field an insert leaves out: its default, else `null` where it is nullable. `undefined` where
 * neither, and for a column the database computes.
 */
export function omittedValue(field: FieldOptions): unknown {
  if (isDatabaseWritten(field)) return undefined;
  return field.defaultValue ?? (declaresNotNull(field) ? undefined : null);
}

/** Whether an insert leaving the field out leaves it with nothing: no {@link omittedValue}, computed or generated. */
export function lacksValueOnInsert(field: FieldOptions): boolean {
  return !isDatabaseWritten(field) && field.autoIncrement !== true && omittedValue(field) === undefined;
}

/**
 * Whether `key` is a field of `meta`, as opposed to a relation, a JSON path or an unknown key: an own key alone, so
 * a client's `constructor` is none.
 */
export function isFieldKey<E>(meta: EntityMeta<E>, key: string): key is FieldKey<E> {
  return Object.hasOwn(meta.fields, key) && meta.fields[key] !== undefined;
}

/** The fields `meta` declares whose options `pick` accepts, in declaration order, each as the entity's own key. */
export function fieldKeys<E>(meta: EntityMeta<E>, pick: (field: FieldMeta) => unknown): FieldKey<E>[] {
  const fields: { readonly [K in FieldKey<E>]?: FieldMeta } = meta.fields;
  return getKeys(fields).filter((key) => {
    const field = fields[key];
    return field !== undefined && Boolean(pick(field));
  });
}

/**
 * The fields a read answers with where it names none, kept on the entity once it is resolved. A relation
 * aggregate is left out unless it asks for `eager: true`: it reads the related rows, which is what a relation
 * does, and a relation is loaded only when a query asks for it. Naming one in `$select` reads it, whatever the default.
 */
export function defaultReadKeys<E>(meta: EntityMeta<E>): readonly FieldKey<E>[] {
  return meta.readKeys ?? fieldKeys(meta, (field) => field.eager ?? !subqueryAggregateOf(field));
}

/** A JSON key a path may name, unanchored, for a pattern that reads one inside a name. */
export const JSON_KEY_PATTERN = '[\\p{L}_][\\p{L}\\p{N}_]*';

const JSON_KEY = new RegExp(`^${JSON_KEY_PATTERN}$`, 'u');

/**
 * A JSON document key, refused unless it is an identifier: the one shape every engine's path reads
 * unquoted, so a key never needs escaping into SQL and never reads as path syntax.
 */
export function jsonKey(key: string): string {
  if (!JSON_KEY.test(key)) {
    throw new UqlUsageError(
      `'${key}' is not a JSON key: name one with letters, digits and '_', not starting with a digit`,
    );
  }
  return key;
}

/** The keys of a dotted JSON path (`settings.theme`), each a {@link jsonKey}. */
export function jsonPathKeys(path: string): string[] {
  return path.split('.').map(jsonKey);
}

/** The paths a dotted JSON path passes through, outermost first, not counting the path itself. */
export function ancestorPaths(path: string): string[] {
  const keys = jsonPathKeys(path);
  return keys.slice(0, -1).map((_, depth) => keys.slice(0, depth + 1).join('.'));
}
