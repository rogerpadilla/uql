import { underNoCaller } from '../context/context.js';
import { getMeta } from '../entity/index.js';
import { codecOf } from '../entity/metadata/codec.js';
import { generatedKeyOf, type KeyedRow, soleId } from '../entity/metadata/key.js';
import { findField, materializedView } from '../entity/metadata/lookup.js';
import { deletionOf } from '../query/filters.js';
import { isJsonUpdateOp } from '../query/jsonUpdate.js';
import { namesRows } from '../query/operators.js';
import { assertNoUndefined, assertWhere, keySet } from '../query/where.js';
import {
  fillOnFields,
  type WriteScope,
  foundRowAssigned,
  keepsFoundRow,
  filterFieldKeys,
  getInsertFieldKeys,
  fieldUpdateOf,
  isFieldUpdateOp,
} from '../query/writtenRow.js';
import {
  type IdKey,
  type EntityMeta,
  type EntityWrite,
  type FieldKey,
  type FieldMeta,
  type FieldOptions,
  type FieldUpdateOp,
  type JsonColumnType,
  type QueryBuildFn,
  type QueryConflictKeys,
  type QueryUpsert,
  type QueryContext,
  type QueryRenderOptions,
  OperandSql,
  QuerySql,
  type QuerySearch,
  type QueryWhere,
  type SqlQueryDialect,
  type TriggerRows,
  type TriggerWrite,
  type AbstractType,
  type UpdatePayload,
  type ReportedWrite,
  type QueryContextOptions,
  type QuerySqlFnOptions,
  renderSql,
} from '../type/index.js';
import { fieldKeys, isDatabaseWritten, lacksValueOnInsert } from '../util/field.util.js';
import { RETURNED_ID, definedEntries, hasTriggers, getKeys, columnFamily, sql, columnRef } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import { VIEW_ROWS_ALIAS } from './aliases.js';
import { SqlQueryContext } from './queryContext.js';
import { type SelectTerm, ReadSqlDialect } from './readSqlDialect.js';

/** A scalar field's operator as the SQL arithmetic computing it. */
const SQL_ARITHMETIC = { $inc: '+', $mul: '*' } as const satisfies Record<keyof FieldUpdateOp, string>;

/**
 * Refuses a trigger's update, an `updateTable` or an `upsertInto`'s `$update`, setting an `updatable(false)` field. Its
 * types refuse it already; a body is a definition, never a row passed back, so an untyped one naming it is a mistake.
 */
function refuseFixed<E>(meta: EntityMeta<E>, set: object): void {
  const fixed = getKeys(set).filter((key) => findField(meta, key)?.updatable === false);
  if (fixed.length) {
    const named = fixed.map((key) => `'${key}'`).join(', ');
    throw new UqlUsageError(`a trigger's update of '${meta.name}' names ${named}, which an update cannot change`);
  }
}

/** How a column's values are bound: see {@link AbstractSqlDialect.persistKind}. */
type PersistKind = 'plain' | 'json' | 'vector';

/** What {@link AbstractSqlDialect.insertShape} resolves once for a write, indexed in step. */
type InsertShape<E> = {
  readonly meta: EntityMeta<E>;
  readonly payloads: KeyedRow<E>[];
  readonly keys: FieldKey<E>[];
  readonly fields: (FieldMeta | undefined)[];
  readonly columns: string[];
  readonly kinds: PersistKind[];
  readonly codecs: (FieldCodec | undefined)[];
};

/** What a row an upsert finds takes: its `SET` list, empty for none, and the condition it takes it under, or empty. */
export type ConflictUpdate = { readonly assignments: string; readonly condition: string };

/**
 * Whether an assignment builds on what each row before it left: `$inc`, `$mul`, `$push`. A set-based
 * `UPDATE` writes a target once however many rows of its set match it, so it would apply one of them.
 */
function accumulates(value: unknown): boolean {
  return isFieldUpdateOp(value) || (isJsonUpdateOp(value) && value.$push !== undefined);
}

/** ` FROM <rows> WHERE <narrowing>`: what a set-based trigger's body reads, as {@link TriggerRows} states it. */
export function fromRows(rows: TriggerRows): string {
  return ` FROM ${rows.from}${rows.where ? ` WHERE ${rows.where}` : ''}`;
}

export abstract class AbstractSqlDialect extends ReadSqlDialect implements SqlQueryDialect {
  createContext(options: QueryContextOptions = {}): QueryContext {
    return new SqlQueryContext(this, [], undefined, options.inlineValues);
  }

  getRawValue(ctx: QueryContext, opts: QuerySqlFnOptions & { value: QuerySql }) {
    const { value, prefix = '' } = opts;
    renderSql(value, { ...opts, ctx, dialect: this, prefix, escapedPrefix: this.qualifierOf(opts) });
  }

  /** `RETURNING <id column>` as {@link RETURNED_ID}, or nothing on a composite key, whose every column the payload already names. */
  returningId<E>(meta: EntityMeta<E>): string {
    const expression = this.returningIdExpression(meta);
    return expression ? `RETURNING ${expression}` : '';
  }

  /**
   * Whether a `write` of `meta`'s rows reports them as written: where the engine's `write` reports rows, and no trigger
   * or stamp can change the row after it, on an engine whose trigger cannot assign to its row.
   */
  reportsWrite<E>(meta: EntityMeta<E>, write: ReportedWrite): boolean {
    const { reportsWrites, triggers } = this.features;
    return reportsWrites.includes(write) && (triggers.assignsRow || !hasTriggers(meta));
  }

  /**
   * The `write` `render` appends, reporting the fields `returning` names of each row it writes, projected and read
   * as a read's are: the terms its rows answer under, none where it names none. `render` takes what goes between the
   * target and its rows; here nothing, as a ` RETURNING` follows the write. Refused where the engine's `write`
   * reports no rows, which `features.reportsWrites` says.
   */
  protected reportedWrite<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    returning: readonly FieldKey<E>[] | undefined,
    write: ReportedWrite,
    render: (afterTarget: string) => void,
  ): readonly SelectTerm[] {
    if (returning && !this.features.reportsWrites.includes(write)) {
      throw new UqlUsageError(`${this.engineName} reports no rows of a write's ${write}: read them back instead`);
    }
    render('');
    if (!returning) {
      return [];
    }
    const terms = this.selectTerms(ctx, entity, keySet(returning));
    ctx.append(` RETURNING ${this.termsSql(terms)}`);
    return terms;
  }

  /** What the returned row is read off, for an engine that names it: SQL Server's `INSERTED.`. */
  protected readonly returnedRowPrefix: string = '';

  /** `<id column> AS` {@link RETURNED_ID}, as a clause reporting an insert's id lists it. */
  protected returningIdExpression<E>(meta: EntityMeta<E>): string {
    const sole = soleId(meta);
    return sole
      ? `${this.returnedRowPrefix}${this.escapedColumnName(meta, sole.key)} ${this.escapeId(RETURNED_ID)}`
      : '';
  }

  /**
   * The statements bringing materialized view `entity`'s table to its query's rows, which a reader sees all at once:
   * its rows deleted, then its query's inserted, each built under no caller and past every policy, so the rows are
   * the same whoever refreshes. A migration fills a new one with them too. See architecture/views.md.
   */
  refreshView<E>(entity: AbstractType<E>): readonly QueryBuildFn[] {
    const meta = getMeta(entity);
    const view = materializedView(meta);
    const table = this.escapedTableName(meta);
    const columns = getKeys(meta.fields)
      .map((key) => this.escapedColumnName(meta, key))
      .join(', ');
    return [
      (ctx) => ctx.append(`DELETE FROM ${table}`),
      (ctx) =>
        underNoCaller(() => {
          ctx.append(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM (`);
          this.appendViewQuery(ctx, meta, view);
          ctx.append(`) ${this.escapeId(VIEW_ROWS_ALIAS, true)}`);
        }),
    ];
  }

  /**
   * The clause that returns an insert's ids. It is `''` on an engine whose
   * statement cannot return them, and on a composite key, which has no id to ask for.
   */
  protected insertedIdReturning<E>(meta: EntityMeta<E>): string {
    return this.insertIdSource === 'returning' ? this.returningId(meta) : '';
  }

  /**
   * An insert of `payload` reporting each row's id, or the fields `returning` names, as its write reports
   * them: the terms it answers under, none for the id alone.
   */
  insert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    if (returning) {
      return this.reportedWrite(ctx, entity, returning, 'insert', (afterTarget) =>
        this.appendInsertValues(ctx, entity, payload, afterTarget),
      );
    }
    const idReturning = this.insertedIdReturning(getMeta(entity));
    if (idReturning && this.returningPosition === 'afterTarget') {
      this.appendInsertValues(ctx, entity, payload, idReturning);
      return [];
    }
    this.appendInsertValues(ctx, entity, payload);
    if (idReturning) {
      ctx.append(` ${idReturning}`);
    }
    return [];
  }

  /** Where an insert's id clause goes: `RETURNING` at the end, or SQL Server's `OUTPUT` before `VALUES`. */
  readonly returningPosition: 'suffix' | 'afterTarget' = 'suffix';

  /** How an insert writes a row with no column to name, every one its default: a single row. */
  protected readonly emptyRowValues: string = 'DEFAULT VALUES';

  /**
   * `INSERT INTO ... VALUES (...)`, or the engine's spelling of a row naming no column, and nothing more. The upsert
   * builders extend this rather than {@link insert}: their own clause has to come before the `RETURNING`.
   */
  protected appendInsertValues<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    /** Spliced between the target and its rows; see {@link returningPosition}. */
    afterTarget = '',
  ): void {
    const shape = this.insertShape(entity, payload);
    const target = `INSERT INTO ${this.escapedTableName(getMeta(entity))}`;
    const returning = afterTarget ? ` ${afterTarget}` : '';
    if (shape.columns.length) {
      ctx.append(`${target} (${shape.columns.join(', ')})${returning} VALUES `);
      this.appendValueRows(ctx, shape);
      return;
    }
    if (shape.payloads.length > 1) {
      throw new UqlUsageError('a row with nothing to write is inserted in a statement of its own');
    }
    ctx.append(`${target}${returning} ${this.emptyRowValues}`);
  }

  /** The columns an insert writes and the rows it writes, resolved once, and shared with a `MERGE`'s row source. */
  protected insertShape<E>(entity: AbstractType<E>, payload: EntityWrite<E> | EntityWrite<E>[]): InsertShape<E> {
    const meta = getMeta(entity);
    const payloads = fillOnFields(meta, payload, 'onInsert');
    const keys = getInsertFieldKeys(meta, payloads);

    // Resolve each key's field and escaped column once, then index into them: re-reading
    // a lookup per record cost 40 redundant lookups on a 10-row, 4-column insert.
    const width = keys.length;
    const fields: (FieldMeta | undefined)[] = new Array(width);
    const columns: string[] = new Array(width);
    const kinds: PersistKind[] = new Array(width);
    const codecs: (FieldCodec | undefined)[] = new Array(width);
    for (let i = 0; i < width; i++) {
      const key = keys[i];
      const field = findField(meta, key);
      fields[i] = field;
      columns[i] = this.escapedColumnName(meta, key);
      kinds[i] = this.persistKind(field);
      codecs[i] = codecOf(field);
    }
    return { meta, payloads, keys, fields, columns, kinds, codecs };
  }

  /** `(a, b), (c, d)` - the row constructor an INSERT and a MERGE source both write. */
  protected appendValueRows<E>(ctx: QueryContext, { payloads, keys, fields, kinds, codecs }: InsertShape<E>): void {
    const width = keys.length;
    for (let r = 0; r < payloads.length; r++) {
      ctx.append(r > 0 ? '), (' : '(');
      const record = payloads[r];
      for (let i = 0; i < width; i++) {
        if (i > 0) {
          ctx.append(', ');
        }
        const raw = record[keys[i]];
        if (raw === undefined) {
          this.appendDefaultInsertValue(ctx, fields[i]);
          continue;
        }
        const codec = codecs[i];
        const value = codec ? codec.to(raw) : raw;
        if (kinds[i] === 'plain') {
          // The overwhelmingly common case in a bulk insert, so it binds without a dispatch.
          ctx.addValue(value);
        } else {
          this.writePersistableValue(ctx, kinds[i], fields[i], value);
        }
      }
    }
    ctx.append(')');
  }

  /**
   * Emit the value for a column a payload record does not provide (the column list is the union
   * across all records). `DEFAULT` delegates to the database default; SQLite overrides this since
   * it does not support the `DEFAULT` keyword inside `VALUES`.
   */
  protected appendDefaultInsertValue(ctx: QueryContext, _field: FieldMeta | undefined): void {
    ctx.append('DEFAULT');
  }

  update<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    payload: UpdatePayload<E>,
    opts?: QueryRenderOptions,
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    return this.reportedWrite(ctx, entity, returning, 'update', (afterTarget) => {
      ctx.append(`UPDATE ${this.escapedTableName(meta)} SET `);
      this.appendAssignments(ctx, meta, this.assigning(meta, this.updateEntries(meta, payload)));
      ctx.append(afterTarget && ` ${afterTarget}`);
      this.search(ctx, entity, q, opts);
    });
  }

  /** What an update assigns: the payload's fields, the `onUpdate` fills `scope` can write included. */
  private updateEntries<E>(
    meta: EntityMeta<E>,
    payload: UpdatePayload<E>,
    scope: WriteScope = 'statement',
  ): [string, unknown][] {
    const [filled] = fillOnFields(meta, payload, 'onUpdate', scope);
    return filterFieldKeys(meta, filled, 'onUpdate').map((key) => [key, filled[key]]);
  }

  /**
   * `entries`, or for none a column set to itself: an update writing no column still updates, so its stamps and
   * triggers fire. One of `preferred` first, then a key; the generated key last, which SQL Server refuses to set.
   */
  protected assigning<E>(
    meta: EntityMeta<E>,
    entries: [string, unknown][],
    preferred: readonly FieldKey<E>[] = [],
  ): [string, unknown][] {
    if (entries.length) {
      return entries;
    }
    const generated = generatedKeyOf(meta);
    const columns = [...preferred, ...meta.ids, ...fieldKeys(meta, (field) => !isDatabaseWritten(field))];
    const key = columns.find((column) => column !== generated) ?? columns[0];
    return [[key, columnRef(meta.entity, key)]];
  }

  /**
   * A `SET` list, each assignment reading its column as `qualifier` names it, which an upsert sets: `MERGE`'s
   * source and MySQL's new row share the table's column names.
   */
  private appendAssignments<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
    qualifier = '',
    guard?: QueryBuildFn,
  ): void {
    entries.forEach(([key, value], i) => {
      if (i > 0) {
        ctx.append(', ');
      }
      this.appendAssignment(ctx, meta, key, value, qualifier, guard);
    });
  }

  /**
   * `col = value`, a JSON operator or a `$inc`/`$mul` spelled as the engine's. What reads the table, the operators
   * and the refs in SQL alike, reads it through `qualifier`. With a `guard`, the column takes the value only where
   * that condition holds, and keeps its own elsewhere.
   */
  private appendAssignment<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    value: unknown,
    qualifier = '',
    guard?: QueryBuildFn,
  ): void {
    const escapedCol = this.escapedColumnName(meta, key);
    ctx.append(`${escapedCol} = `);
    if (!guard) {
      this.appendAssignedValue(ctx, meta, key, value, qualifier);
      return;
    }
    ctx.append('CASE WHEN ');
    guard(ctx);
    ctx.append(' THEN ');
    this.appendAssignedValue(ctx, meta, key, value, qualifier);
    ctx.append(` ELSE ${qualifier}${escapedCol} END`);
  }

  /** What {@link appendAssignment} sets its column to. */
  private appendAssignedValue<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    key: string,
    value: unknown,
    qualifier: string,
  ): void {
    const field = findField(meta, key);
    const current = `${qualifier}${this.escapedColumnName(meta, key)}`;
    if (isJsonUpdateOp(value)) {
      ctx.append(this.jsonUpdate(ctx, value, field, current));
    } else if (isFieldUpdateOp(value)) {
      const [op, operand] = fieldUpdateOf(key, value);
      ctx.append(`COALESCE(${current}, 0) ${SQL_ARITHMETIC[op]} `);
      if (operand instanceof QuerySql) {
        ctx.append('(');
        this.getRawValue(ctx, { value: operand, escapedPrefix: qualifier });
        ctx.append(')');
      } else {
        ctx.addValue(operand);
      }
    } else if (value instanceof QuerySql) {
      this.getRawValue(ctx, { value, escapedPrefix: qualifier });
    } else {
      this.formatPersistableValue(ctx, field, value);
    }
  }

  /**
   * A write in a trigger's body. Only the columns it names, none filled in JavaScript - that would bake
   * one value into the trigger - no id read back, and no entity filter, which a request resolves and a
   * trigger has none of. `rows` are what a set-based engine's body reads, narrowed to the ones it fires for.
   */
  triggerWrite(ctx: QueryContext, write: TriggerWrite, rows?: TriggerRows): void {
    if (write.kind === 'refuse') {
      ctx.append(this.refusal(this.escape(write.message), rows, write.sqlState));
      return;
    }
    const meta = getMeta(write.entity);
    const table = this.escapedTableName(meta);
    if (write.kind === 'insert' || write.kind === 'upsert') {
      const [row] = fillOnFields<object, Record<string, unknown>>(meta, { ...write.row }, 'onInsert', 'trigger');
      const unfilled = definedEntries(meta.fields)
        .filter(([key, field]) => row[key] === undefined && lacksValueOnInsert(field))
        .map(([key]) => key);
      if (unfilled.length) {
        throw new UqlUsageError(
          `a trigger's insert into '${meta.name}' leaves out ${unfilled.map((key) => `'${key}'`).join(', ')}, ` +
            'required with no default and no onInsert a trigger can write, a value or SQL: name it, or give it a default',
        );
      }
      const entries = this.writtenEntries(meta, row);
      if (write.kind === 'insert') {
        this.appendTriggerInsert(ctx, meta, entries, rows);
        ctx.append(';');
        return;
      }
      const { q } = write;
      const assigned = this.conflictEntries(meta, q, write.row, 'trigger');
      this.refuseAccumulating(meta, assigned, rows);
      const found = this.foundRowUpdate(ctx, write.entity, assigned, q.$where);
      this.appendTriggerUpsert(ctx, meta, q.$conflict, entries, found, rows);
      return;
    }
    assertWhere(meta, write.where);
    assertNoUndefined(write.where, `the $where of a trigger's ${write.kind} over '${meta.name}'`);
    if (!namesRows(write.where)) {
      throw new UqlUsageError(
        `a trigger's ${write.kind} over '${meta.name}' names no rows, so it would address every one`,
      );
    }
    if (write.kind === 'update') {
      const entries = this.assigning(meta, this.triggerUpdateEntries(meta, write.set));
      this.refuseAccumulating(meta, entries, rows);
      ctx.append(`UPDATE ${table} SET `);
      this.appendAssignments(ctx, meta, entries);
    } else {
      ctx.append(`DELETE FROM ${table}`);
    }
    if (rows) {
      ctx.append(` FROM ${rows.from}`);
    }
    const narrowed = rows?.where;
    const where = narrowed ? { $and: [write.where, new OperandSql(() => narrowed)] } : write.where;
    // Qualified by the table: on a set-based engine `inserted` holds the same column names.
    this.renderWhere(ctx, write.entity, where, { escapedPrefix: `${table}.` });
    ctx.append(';');
  }

  /** `$inc`, `$mul` and `$push` refused where the body reads a set, which applies each once for the statement. */
  private refuseAccumulating<E>(meta: EntityMeta<E>, entries: readonly [string, unknown][], rows?: TriggerRows): void {
    const accumulating = rows && entries.find(([, value]) => accumulates(value));
    if (accumulating) {
      throw new UqlUsageError(
        `'${meta.name}.${accumulating[0]}' cannot accumulate per row in a trigger fired once per statement, ` +
          'which applies $inc, $mul and $push once',
      );
    }
  }

  /** A trigger's insert, unterminated: its values, or a `SELECT` of them off the set a set-based engine hands it. */
  protected appendTriggerInsert<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
    rows?: TriggerRows,
  ): void {
    const columns = entries.map(([key]) => this.escapedColumnName(meta, key)).join(', ');
    ctx.append(`INSERT INTO ${this.escapedTableName(meta)} (${columns}) ${rows ? 'SELECT ' : 'VALUES ('}`);
    this.appendTriggerValues(ctx, meta, entries);
    ctx.append(rows ? fromRows(rows) : ')');
  }

  /** The values a trigger writes, a literal or SQL each, the rows' refs most often. */
  protected appendTriggerValues<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    entries: readonly [string, unknown][],
  ): void {
    entries.forEach(([key, value], i) => {
      if (i > 0) {
        ctx.append(', ');
      }
      this.formatPersistableValue(ctx, findField(meta, key), value);
    });
  }

  /** A trigger's upsert: its insert, then what a conflicting row takes, `found`, or nothing where it assigns none. */
  protected appendTriggerUpsert<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    conflictKeys: QueryConflictKeys<E>,
    entries: readonly [string, unknown][],
    found: ConflictUpdate,
    rows?: TriggerRows,
  ): void {
    this.appendTriggerInsert(ctx, meta, entries, rows);
    ctx.append(`${this.onConflict(meta, conflictKeys, found)};`);
  }

  /** ` ON CONFLICT (keys) DO UPDATE SET ... WHERE ...`, or `DO NOTHING` with nothing to assign. */
  private onConflict<E>(
    meta: EntityMeta<E>,
    conflictKeys: QueryConflictKeys<E>,
    { assignments, condition }: ConflictUpdate,
  ): string {
    const keys = this.conflictKeysSql(meta, conflictKeys);
    const update = `DO UPDATE SET ${assignments}${condition && ` WHERE ${condition}`}`;
    return ` ON CONFLICT (${keys}) ${assignments ? update : 'DO NOTHING'}`;
  }

  /**
   * The statement failing a trigger's write with `message`, a quoted literal, under `sqlState` where one is named:
   * SQL/PSM's `SIGNAL`, which the MySQL family speaks. `rows` are what a set-based engine's body reads, where it fails
   * only if there are any.
   */
  protected refusal(message: string, _rows?: TriggerRows, sqlState = '45000'): string {
    return `SIGNAL SQLSTATE '${sqlState}' SET MESSAGE_TEXT = ${message};`;
  }

  /** What a trigger's update assigns: the values it names, and the `onUpdate` fills a trigger can write, a value or SQL. */
  private triggerUpdateEntries<E>(meta: EntityMeta<E>, values: UpdatePayload<E>): [string, unknown][] {
    refuseFixed(meta, values);
    const [filled] = fillOnFields(meta, { ...values }, 'onUpdate', 'trigger');
    return this.writtenEntries(meta, filled);
  }

  /** The values a write names, refusing one the entity has no column for. */
  private writtenEntries<E>(meta: EntityMeta<E>, values: Readonly<Record<string, unknown>>): [string, unknown][] {
    const entries = Object.entries(values).filter(([, value]) => value !== undefined);
    const unknown = entries.find(([key]) => !findField(meta, key));
    if (unknown) {
      throw new UqlUsageError(`'${meta.name}' has no field '${unknown[0]}' for a trigger to write`);
    }
    if (!entries.length) {
      throw new UqlUsageError(`a trigger's write to '${meta.name}' names no field`);
    }
    return entries;
  }

  /**
   * `INSERT ... ON CONFLICT ... DO UPDATE/NOTHING RETURNING`, the id, or the fields `returning` names as
   * {@link insert} reports them. What a found row takes is read before the insert fills `onInsert` columns, which must
   * stay out of it, and written after the rows, in the order the statement reads its values.
   */
  upsert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const entries = this.conflictEntries(meta, q, payload);
    return this.reportedWrite(ctx, entity, returning, 'upsert', () => {
      this.appendInsertValues(ctx, entity, payload);
      ctx.append(this.onConflict(meta, q.$conflict, this.foundRowUpdate(ctx, entity, entries, q.$where)));
    });
  }

  /** The values what an upsert of rows shaped as `row` assigns a row it finds binds, once per statement beside its rows. */
  upsertAssignmentBinds<E>(entity: AbstractType<E>, q: QueryUpsert<E>, row: EntityWrite<E>): number {
    const ctx = this.createContext();
    this.conflictUpdate(ctx, entity, q, row);
    return ctx.values.length;
  }

  /** What a row an upsert finds takes, {@link conflictEntries}, under `q.$where`. */
  protected conflictUpdate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
  ): ConflictUpdate {
    return this.foundRowUpdate(ctx, entity, this.conflictEntries(getMeta(entity), q, payload), q.$where);
  }

  /**
   * The columns a row an upsert finds takes, read off the payload's first row before the insert fills it: `q.$update`
   * where given, {@link foundRowAssigned}, with the `onUpdate` fills; by default, each payload column as the incoming
   * row has it, and no fill of what it matched on. In a trigger, an update as written and the fills a trigger can write.
   */
  protected conflictEntries<E>(
    meta: EntityMeta<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    scope: WriteScope = 'statement',
  ): [string, unknown][] {
    if (keepsFoundRow(q)) {
      return [];
    }
    const conflict = getKeys(q.$conflict);
    const row = Array.isArray(payload) ? payload[0] : payload;
    const assigned = foundRowAssigned(meta, q, row);
    const matched = new Set<string>([...meta.ids, ...conflict]);
    const given = new Set<string>(filterFieldKeys(meta, row, 'onUpdate'));
    const entries =
      q.$update !== undefined
        ? scope === 'trigger'
          ? this.triggerUpdateEntries(meta, assigned)
          : this.updateEntries(meta, assigned)
        : this.updateEntries(meta, assigned, scope).flatMap(([key, value]): [string, unknown][] =>
            matched.has(key) ? [] : [[key, given.has(key) ? this.incoming(meta, key) : value]],
          );
    return this.assigning(meta, entries, conflict);
  }

  /**
   * `entries` as a row an upsert finds takes them: its `SET` list, empty for none, and the condition it takes it
   * under, `where` read off that row through the table's name, empty where it always does.
   */
  protected foundRowUpdate<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entries: readonly [string, unknown][],
    where: QueryWhere<E> | undefined,
  ): ConflictUpdate {
    const assignments = this.foundRowAssignments(ctx, entity, entries);
    const condition =
      assignments && where
        ? this.buildFragment(ctx, (fragment) => this.foundRowCondition(fragment, entity, where))
        : '';
    return { assignments, condition };
  }

  /** `entries` as the `SET` list of a row an upsert finds, each read through the table's name, under `guard` if any. */
  protected foundRowAssignments<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    entries: readonly [string, unknown][],
    guard?: QueryBuildFn,
  ): string {
    const meta = getMeta(entity);
    const qualifier = `${this.escapedTableName(meta)}.`;
    return this.buildFragment(ctx, (fragment) => this.appendAssignments(fragment, meta, entries, qualifier, guard));
  }

  /** `where` as the row an upsert found holds it, its columns read through the table's name. */
  protected foundRowCondition<E>(ctx: QueryContext, entity: AbstractType<E>, where: QueryWhere<E>): void {
    const escapedPrefix = `${this.escapedTableName(getMeta(entity))}.`;
    this.renderWhere(ctx, entity, where, { clause: false, escapedPrefix, operand: true });
  }

  /**
   * The generated key an upsert of `rows` rows that assigns a found row something names in the header, if any,
   * a found row's too, since the upsert assigns it through `LAST_INSERT_ID`: one row's only. An engine with
   * `RETURNING` reports its keys there instead.
   */
  upsertReportedKey<E>(meta: EntityMeta<E>, rows: number): IdKey<E> | undefined {
    return this.insertIdSource === 'firstId' && rows === 1 ? generatedKeyOf(meta) : undefined;
  }

  /** How an upsert's assignment reads `column` of the row that was being inserted. */
  protected upsertIncoming(column: string): string {
    return `EXCLUDED.${column}`;
  }

  /** `key`'s column of the row being inserted, as SQL an assignment takes. */
  private incoming<E>(meta: EntityMeta<E>, key: string): QuerySql {
    const column = this.escapedColumnName(meta, key);
    return sql(() => this.upsertIncoming(column));
  }

  protected conflictKeysSql<E>(meta: EntityMeta<E>, conflictKeys: QueryConflictKeys<E>): string {
    return getKeys(conflictKeys)
      .map((key) => this.escapedColumnName(meta, key))
      .join(', ');
  }

  delete<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QuerySearch<E>,
    opts: QueryRenderOptions = {},
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const tableName = this.escapedTableName(meta);
    const { stamp, opts: read } = deletionOf(meta, opts);
    return this.reportedWrite(ctx, entity, returning, stamp ? 'update' : 'delete', (afterTarget) => {
      if (stamp) {
        ctx.append(`UPDATE ${tableName} SET `);
        this.appendAssignment(ctx, meta, stamp.key, stamp.value());
      } else {
        ctx.append(`DELETE FROM ${tableName}`);
      }
      ctx.append(afterTarget && ` ${afterTarget}`);
      this.search(ctx, entity, q, read);
    });
  }

  /**
   * Bind one persisted value, classifying its column on the spot. Dialects override
   * {@link appendJsonValue} and {@link appendVectorValue} rather than this, so the chain runs once per
   * value - overriding this and delegating back to `super` ran every check twice, measurably slowing
   * every INSERT/UPDATE.
   */
  protected formatPersistableValue(ctx: QueryContext, field: FieldMeta | undefined, value: unknown): void {
    const codec = codecOf(field);
    this.writePersistableValue(ctx, this.persistKind(field), field, codec ? codec.to(value) : value);
  }

  /** How a column's values are written: a function of the column, so a bulk insert classifies each once. */
  protected persistKind(field: FieldOptions | undefined): PersistKind {
    const family = columnFamily(field?.type);
    return family === 'json' || family === 'vector' ? family : 'plain';
  }

  /** The one type dispatch for a persisted value, over a column kind decided by the caller. */
  private writePersistableValue(
    ctx: QueryContext,
    kind: PersistKind,
    field: FieldOptions | undefined,
    value: unknown,
  ): void {
    if (value instanceof QuerySql) {
      this.getRawValue(ctx, { value });
      return;
    }
    if (kind === 'json') {
      this.appendJsonValue(ctx, value, field?.type as JsonColumnType);
      return;
    }
    if (kind === 'vector' && Array.isArray(value)) {
      this.appendVectorValue(ctx, value, field);
      return;
    }
    ctx.addValue(value);
  }

  protected appendJsonValue(ctx: QueryContext, value: unknown, _type: JsonColumnType): void {
    ctx.addValue(value == null ? null : JSON.stringify(value));
  }
}
