import { fromRows } from '../dialect/abstractSqlDialect.js';
import { AGGREGATE_VALUE_ALIAS, JSON_PULL_ALIAS, OUTPUT_ALIAS, OUTPUT_TABLE } from '../dialect/aliases.js';
import { BYTES_PREFIX } from '../dialect/hydrateColumn.js';
import {
  skippablePath,
  type JsonAccessMode,
  jsonArraySlotArgs,
  type JsonContainer,
  type JsonKeyWrite,
  jsonPath,
  type JsonSlot,
  jsonSlotArgs,
} from '../dialect/jsonSql.js';
import { MergeSqlDialect } from '../dialect/mergeSqlDialect.js';
import { type CarriedFields, type RelationRows, type SelectTerm, relationTermKey } from '../dialect/readSqlDialect.js';
import { ANSI_SQL_VALUES, isolationSetBefore } from '../dialect/syntaxSqlDialect.js';
import { getMeta } from '../entity/index.js';
import { generatedKeyOf, type KeyedRow, soleId } from '../entity/metadata/definition.js';
import { assertNonNegativeInteger } from '../query/clauses.js';
import { keySet } from '../query/where.js';
import { canonicalToSql, resolveColumnCanonicalType } from '../schema/canonicalType.js';
import { QuerySql, parseQueryLock } from '../type/index.js';
import type {
  FieldKey,
  ReportedWrite,
  EntityMeta,
  EntityWrite,
  SavepointCommand,
  FieldOptions,
  Query,
  QueryUpsert,
  QueryContext,
  QueryPager,
  SqlDialectFeatures,
  SqlValues,
  TriggerRows,
  AbstractType,
  VectorDistance,
  VectorMetric,
  TransactionOptions,
} from '../type/index.js';
import { bytesToHex } from '../util/bytes.js';
import { isExactDecimal, isInlinedExpression, jsonPathKeys } from '../util/field.util.js';
import { definedEntries, isPlainObject, RETURNED_ID } from '../util/index.js';
import { escapeSingleQuotes } from '../util/sqlLiteral.js';
import { UqlUsageError } from '../util/uqlError.js';

/** What SQL Server has. */
const MSSQL_FEATURES: SqlDialectFeatures = {
  // No `IF NOT EXISTS` on an index, so `MsSqlIndexDdl` guards the create with a `sys.indexes` lookup.
  indexIfNotExists: true,
  schemas: true,
  dropTableCascade: false,
  rebuildsTables: false,
  // Extended properties are out-of-band metadata with their own procedures, not comments.
  vectorIndexRequiresNotNull: false,
  vectorSupportsLength: true,
  vectorBytes: false,
  supportsTimestamptz: false,
  stringSizing: 'varchar',
  supportsUnsigned: false,
  jsonArrivesDecoded: false,
  serverSideCursors: false,
  correlatedWrites: true,
  rowLocks: { of: true, withWindow: true, placement: 'tableHint' },
  reportsWrites: ['insert', 'update', 'delete', 'upsert'],
  nullsSortLowest: true,
  nullsOrdering: 'expression',
  windowBesideRelations: true,
  distinctPlacesNulls: false,
  textSearchReadsIndex: false,
  textScoreIndexes: false,
  orderedJsonAggregates: true,
  narrowVectorTypes: false,
  vectorTuningNeedsTransaction: false,
  serialDeclaresPrimaryKey: false,
  triggers: {
    preamble: 'SET NOCOUNT ON;',
    reentryGuard: 'IF TRIGGER_NESTLEVEL(@@PROCID) > 1 RETURN;',
    assignsRow: false,
    body: 'inline',
    fires: 'eachStatement',
    layout: 'tableFirst',
    scope: 'schema',
    before: false,
    deferrable: false,
    transitionTables: false,
  },
  namedLocks: 'transaction',
  rowSecurity: false,
  transactions: true,
};

/** The `type` `OPENJSON` reports for each JSON kind. */
const OPENJSON_TYPE = { null: 0, string: 1, number: 2, boolean: 3, array: 4, object: 5 } as const;

/** The `type` `OPENJSON` reports for an element of `value`'s JSON type; anything else binds as a string. */
function openJsonType(value: unknown): number {
  if (Array.isArray(value)) {
    return OPENJSON_TYPE.array;
  }
  if (isPlainObject(value)) {
    return OPENJSON_TYPE.object;
  }
  if (typeof value === 'number') {
    return OPENJSON_TYPE.number;
  }
  return typeof value === 'boolean' ? OPENJSON_TYPE.boolean : OPENJSON_TYPE.string;
}

/** Microsoft SQL Server 2017 and up. Identifiers are `"`-quoted, the ANSI spelling `tedious` enables. */
export class MsSqlDialect extends MergeSqlDialect {
  override readonly features: SqlDialectFeatures = MSSQL_FEATURES;

  override readonly dialectName = 'mssql';

  /** `OPENJSON`'s own output columns, which every JSON operator below reads through. */
  readonly #elem = {
    value: this.escapeId('value'),
    key: this.escapeId('key'),
    type: this.escapeId('type'),
  };

  override readonly autoIncrementSuffix = 'IDENTITY(1,1)';

  override readonly beginTransactionCommand = 'BEGIN TRANSACTION';

  override readonly commitTransactionCommand = 'COMMIT TRANSACTION';

  override readonly rollbackTransactionCommand = 'ROLLBACK TRANSACTION';

  /** SQL Server saves a transaction under a name and rolls back to it, and releases none: the commit does. */
  override savepointStatement(command: SavepointCommand, name: string): string {
    const statements: Record<SavepointCommand, string> = {
      open: `SAVE TRANSACTION ${name}`,
      release: '',
      rollback: `ROLLBACK TRANSACTION ${name}`,
    };
    return statements[command];
  }

  /**
   * T-SQL has no inline form, so the level is set before the `BEGIN`, and no read-only transaction. What a
   * driver that sends these as statements would run; `MsSqlQuerier` opens its transactions through the driver.
   */
  override getBeginTransactionStatements({ isolationLevel }: TransactionOptions = {}): string[] {
    return isolationSetBefore(isolationLevel, this.beginTransactionCommand);
  }

  override readonly booleanLiteral = 'integer';

  /** T-SQL has no boolean value, so a predicate reads as the `BIT` a boolean column holds. */
  protected override predicateValue(predicate: string): string {
    return `CASE WHEN ${predicate} THEN 1 ELSE 0 END`;
  }

  /**
   * The clock in UTC, since `CURRENT_TIMESTAMP` is local time in the server's zone. No v7: `NEWSEQUENTIALID()` is
   * an ordered v4 with no readable timestamp, so it is refused rather than served as one.
   */
  override readonly sqlValues: SqlValues = {
    ...ANSI_SQL_VALUES,
    currentTimestamp: 'SYSUTCDATETIME()',
    uuid: 'NEWID()',
  };

  /** Only where the statement touched a row the trigger selects, since it fires once per statement, even for none. */
  protected override refusal(message: string, rows?: TriggerRows): string {
    const touched = rows ? `IF EXISTS (SELECT 1${fromRows(rows)}) ` : '';
    return `${touched}THROW 50000, ${message}, 1;`;
  }

  /** The server's 2100 per request, less the two `sp_executesql` takes for the statement and its parameter list. */
  override readonly maxBindValues = 2098;

  override readonly maxInsertRows = 1000;

  /** `OUTPUT` has no trailing form: it sits between the target and its rows. */
  override readonly returningPosition = 'afterTarget';

  /** `OUTPUT` reads the written row off the `INSERTED` pseudo-table. */
  protected override readonly returnedRowPrefix = 'INSERTED.';

  /** Holds the update key lock across the insert; without it two concurrent upserts of one key race. */
  protected override readonly mergeTargetHint = ' WITH (HOLDLOCK)';

  protected override readonly statementTerminator = ';';

  /**
   * `TOP (0)`, the only way this engine says "no rows": `FETCH NEXT 0 ROWS ONLY` is rejected
   * outright ("the number of rows provided for a FETCH clause must be greater then zero").
   */
  protected override selectModifier(q: QueryPager): string {
    return q.$limit === 0 ? 'TOP (0) ' : '';
  }

  /**
   * `TOP (0)` is the whole page when nothing is wanted: the engine refuses `TOP` alongside an
   * `OFFSET`, and a skip into an empty result changes nothing, so no clause follows it.
   */
  override pager(ctx: QueryContext, opts: QueryPager & { $distinct?: boolean }, sorted = false): void {
    if (opts.$limit === 0) {
      assertNonNegativeInteger(opts.$skip ?? 0, '$skip');
      return;
    }
    super.pager(ctx, opts, sorted);
  }

  override insert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const id = returning ? undefined : soleId(meta);
    const column = this.escapeId(RETURNED_ID);
    if (id) {
      ctx.append(
        `DECLARE ${OUTPUT_TABLE} TABLE (${column} ${canonicalToSql(resolveColumnCanonicalType(id.field), this)}); `,
      );
    }
    const terms = this.identityInserted(ctx, meta, payload, () => {
      const inserted = super.insert(ctx, entity, payload, returning);
      ctx.append(';');
      return inserted;
    });
    // Uncounted, so the batch reports the rows written alone.
    if (id) {
      ctx.append(` SET NOCOUNT ON; SELECT ${column} FROM ${OUTPUT_TABLE}; SET NOCOUNT OFF;`);
    }
    return terms;
  }

  /** The table to toggle, or nothing when no record writes a key the engine would have generated. */
  private identityInsertTarget<E>(meta: EntityMeta<E>, payload: KeyedRow<E> | KeyedRow<E>[]): string | undefined {
    const idKey = generatedKeyOf(meta);
    if (!idKey) {
      return undefined;
    }
    const records = Array.isArray(payload) ? payload : [payload];
    const stated = records.some((record) => record[idKey] !== undefined);
    return stated ? this.escapedTableName(meta) : undefined;
  }

  /** An exact decimal, converted before it crosses the wire, where `tedious` would round it. */
  protected override selectFieldExpr(escapedColumn: string, field: FieldOptions): string {
    return isExactDecimal(field) ? `CONVERT(NVARCHAR(41), ${escapedColumn})` : escapedColumn;
  }

  /**
   * The rows read as they are, `FOR JSON PATH` making the array. It nests a dotted key and leaves a
   * null out, which is what unflattening a row with a joined column does, so a row with none keeps its
   * nulls. `JSON_QUERY` keeps the array JSON inside a parent's own `FOR JSON`.
   */
  protected override appendRelationArray(ctx: QueryContext, rows: RelationRows): readonly SelectTerm[] {
    const rowsCtx = ctx.createFragment();
    const { terms } = this.read(rowsCtx, rows.entity, rows.query, { alias: rows.alias, json: true }, rows.joins);
    const nulls = terms.some((term) => relationTermKey(term).includes('.')) ? '' : ', INCLUDE_NULL_VALUES';
    ctx.append(`JSON_QUERY(COALESCE((${rowsCtx.sql} FOR JSON PATH${nulls}), '[]'))`);
    return terms;
  }

  /**
   * What JSON would round or misread crosses it as text: a number exactly, style 3 keeping a float's
   * 17 digits, bytes as hex, and a date in UTC with its offset, which is how `tedious` reads one.
   */
  protected override readonly carriedFields = {
    numeric: (expr) => `CONVERT(VARCHAR(40), ${expr}, 3)`,
    blob: (expr) => `${this.escape(BYTES_PREFIX)} + CONVERT(VARCHAR(MAX), ${expr}, 2)`,
    date: (expr) => `CONVERT(VARCHAR(33), CAST(${expr} AS DATETIMEOFFSET), 127)`,
  } satisfies CarriedFields;

  /** Named parameters, which `tedious` binds by name rather than by position. */
  override placeholder(index: number): string {
    return `@p${index}`;
  }

  /**
   * `OUTPUT` reads the written row out of the `INSERTED` pseudo-table rather than `RETURNING` it, and
   * always `INTO` a table variable: SQL Server refuses an `OUTPUT` straight back to the client on a table
   * carrying a trigger, and through a table it works whether one is there or not.
   */
  override returningId<E>(meta: EntityMeta<E>): string {
    const expression = this.returningIdExpression(meta);
    return expression ? `OUTPUT ${expression} INTO ${OUTPUT_TABLE}` : '';
  }

  override upsert<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    q: QueryUpsert<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    returning?: readonly FieldKey<E>[],
  ): readonly SelectTerm[] {
    return this.identityInserted(ctx, getMeta(entity), payload, () => super.upsert(ctx, entity, q, payload, returning));
  }

  /**
   * `OUTPUT` the columns `returning` reads `INTO` a table variable typed as they are, every stored one where it names an
   * inlined field, then the fields read off it as off the table. Through a table, as `OUTPUT` straight back to the
   * client fails on a table carrying a trigger.
   */
  protected override reportedWrite<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    returning: readonly FieldKey<E>[] | undefined,
    write: ReportedWrite,
    render: (afterTarget: string) => void,
  ): readonly SelectTerm[] {
    if (!returning) {
      return super.reportedWrite(ctx, entity, returning, write, render);
    }
    const source = write === 'delete' ? 'DELETED' : 'INSERTED';
    const meta = getMeta(entity);
    const named = new Set<string>(returning);
    const fields = definedEntries(meta.fields);
    const inlined = fields.some(([key, field]) => named.has(key) && isInlinedExpression(field));
    const columns = fields
      .filter(([key, field]) => !isInlinedExpression(field) && (inlined || named.has(key)))
      .map(([key, field]) => ({
        name: this.escapedColumnName(meta, key),
        type: canonicalToSql(resolveColumnCanonicalType(field), this),
      }));
    const names = columns.map(({ name }) => name).join(', ');
    ctx.append(`DECLARE ${OUTPUT_TABLE} TABLE (${columns.map(({ name, type }) => `${name} ${type}`).join(', ')}); `);
    render(`OUTPUT ${columns.map(({ name }) => `${source}.${name}`).join(', ')} INTO ${OUTPUT_TABLE} (${names})`);
    const terms = this.selectTerms(ctx, entity, keySet(returning), { prefix: OUTPUT_ALIAS });
    ctx.append(`; SELECT ${this.termsSql(terms)} FROM ${OUTPUT_TABLE} ${this.escapeId(OUTPUT_ALIAS)}`);
    return terms;
  }

  /** `write` between `SET IDENTITY_INSERT` on and off, where a row states a key the engine would generate. */
  private identityInserted<E>(
    ctx: QueryContext,
    meta: EntityMeta<E>,
    payload: EntityWrite<E> | EntityWrite<E>[],
    write: () => readonly SelectTerm[],
  ): readonly SelectTerm[] {
    const identity = this.identityInsertTarget(meta, payload);
    if (identity) {
      ctx.append(`SET IDENTITY_INSERT ${identity} ON; `);
    }
    const terms = write();
    if (identity) {
      ctx.append(` SET IDENTITY_INSERT ${identity} OFF;`);
    }
    return terms;
  }

  /** A row lock is a hint on the table here, which `rowLocks.placement` says instead of a trailing clause. */
  protected override lockHint<E>(q: Query<E>): string {
    const wait = parseQueryLock(q.$lock);
    if (!wait) {
      return '';
    }
    // `READPAST` skips locked rows and `NOWAIT` raises instead of waiting - what `SKIP LOCKED` and
    // `NOWAIT` mean elsewhere. `ROWLOCK` asks the engine not to escalate to a page or the table.
    const extra = wait === 'skip' ? ', READPAST' : wait === 'nowait' ? ', NOWAIT' : '';
    return ` WITH (UPDLOCK, ROWLOCK${extra})`;
  }

  /**
   * `N'...'`, always. A bare literal is `VARCHAR`, whose codepage silently destroys anything outside
   * it, and every string column this dialect creates is `NVARCHAR`. Bound parameters need nothing -
   * `tedious` binds a JS string as `NVarChar` already - so this reaches only inlined literals.
   */
  override escape(value: unknown): string {
    if (typeof value === 'string') {
      return `N'${escapeSingleQuotes(value)}'`;
    }
    if (value instanceof Uint8Array) {
      return `0x${bytesToHex(value)}`;
    }
    return super.escape(value);
  }

  /**
   * `REGEXP_LIKE` is SQL Server 2025 at database compatibility level 170; a server below that rejects
   * it itself, neither the version nor the compatibility level being knowable here - the same terms
   * `uuidv7()` is emitted on. It is a predicate rather than a value, so it stands alone.
   */
  protected override regexCondition(operand: string, placeholder: string): string {
    return `REGEXP_LIKE(${operand}, ${placeholder})`;
  }

  /**
   * `VECTOR_DISTANCE('cosine', a, b)`, one function taking the metric by name; `dot` is the negated
   * inner product, pgvector's `<#>` convention. Exact search, as on sqlite-vec: 2025's DiskANN index
   * is a preview feature, and only `VECTOR_SEARCH` reads it, never an `ORDER BY VECTOR_DISTANCE`.
   */
  override readonly vectorMetrics: ReadonlyMap<VectorDistance, VectorMetric> = new Map([
    ['cosine', { fn: 'VECTOR_DISTANCE', metricArg: 'cosine' }],
    ['l2', { fn: 'VECTOR_DISTANCE', metricArg: 'euclidean' }],
    ['inner', { fn: 'VECTOR_DISTANCE', metricArg: 'dot' }],
  ]);

  /**
   * `VECTOR_DISTANCE` refuses the `nvarchar` a vector binds as, so it is cast - to the value's own
   * length, which is its dimension. A write would convert implicitly, and shares the cast anyway.
   */
  protected override appendVectorValue(ctx: QueryContext, value: readonly unknown[]): void {
    ctx.append('CAST(');
    super.appendVectorValue(ctx, value);
    ctx.append(` AS VECTOR(${value.length}))`);
  }

  /** There is no `CREATE SCHEMA IF NOT EXISTS`, and `CREATE SCHEMA` has to be alone in its batch. */
  override createSchemaSql(schema: string): string {
    return `IF SCHEMA_ID(${this.escape(schema)}) IS NULL EXEC(${this.escape(`CREATE SCHEMA ${this.escapeId(schema, true)}`)})`;
  }
  /** The estimate the engine already keeps per partition, live without a stats refresh. */
  override estimatedCount<E>(ctx: QueryContext, entity: AbstractType<E>): void {
    const meta = getMeta(entity);
    ctx.append(
      `SELECT SUM(p.rows) ${this.escapeId(AGGREGATE_VALUE_ALIAS, true)} FROM sys.partitions p` +
        ` JOIN sys.objects o ON o.object_id = p.object_id` +
        ` JOIN sys.schemas s ON s.schema_id = o.schema_id` +
        ` WHERE p.index_id IN (0, 1) AND o.name = `,
    );
    ctx.addValue(this.resolveTableAlias(meta));
    // The connection's own default schema where the entity names none, as the introspector reads it.
    const schema = this.resolveSchema(meta);
    ctx.append(' AND s.name = ');
    if (schema === undefined) {
      ctx.append('SCHEMA_NAME()');
    } else {
      ctx.addValue(schema);
    }
  }

  /** Null-safe on every version, `EXCEPT` comparing NULLs as equal: `IS DISTINCT FROM` needs 2022. */
  override neExpr(field: string, ph: string): string {
    return `EXISTS (SELECT ${field} EXCEPT SELECT ${ph})`;
  }

  protected override numericCast(expr: string): string {
    return `TRY_CAST(${expr} AS FLOAT)`;
  }

  /**
   * `OPENJSON` at the path's parent, matching its last segment as a key, in either reading: `JSON_VALUE`
   * answers NULL for text past 4000 characters, and `JSON_QUERY` for a scalar. A value reads back as
   * text, which {@link jsonScalarParam} binds its operand as, and an array or object as its own JSON.
   */
  protected override jsonPathReading(escapedColumn: string, path: string): string {
    if (!path) {
      return escapedColumn;
    }
    const keys = jsonPathKeys(path);
    const leaf = keys.pop();
    const parent = ['$', ...keys].join('.');
    return `(SELECT ${this.#elem.value} FROM OPENJSON(${escapedColumn}, '${parent}') WHERE ${this.#elem.key} = N'${leaf}')`;
  }

  /**
   * A value compared against a JSON path, which reads back as text, so only a boolean needs spelling as
   * `'true'`; SQL Server has no cast that parses text as JSON.
   */
  protected override jsonScalarParam(ctx: QueryContext, value: unknown): string {
    return (
      this.#jsonCompound(ctx, value) ?? this.addValue(ctx, typeof value === 'boolean' ? JSON.stringify(value) : value)
    );
  }

  /**
   * A value being *written* to a JSON path, which takes the type the driver sent: a `BIT` becomes a
   * JSON boolean, a number a JSON number, a string a JSON string. `normalizeValue` has already
   * flattened a boolean to 1/0 for this engine's columns, so the cast is what restores it.
   */
  protected jsonWriteParam(ctx: QueryContext, value: unknown): string {
    const compound = this.#jsonCompound(ctx, value);
    if (compound) {
      return compound;
    }
    const placeholder = this.addValue(ctx, value);
    return typeof value === 'boolean' ? `CAST(${placeholder} AS BIT)` : placeholder;
  }

  /**
   * An object or array bound as JSON, or a `sql()` rendered in place, which is the half both binders
   * spell the same way; `undefined` for a scalar - where they diverge.
   */
  #jsonCompound(ctx: QueryContext, value: unknown): string | undefined {
    if (value instanceof QuerySql) {
      return this.rawFragment(ctx, value);
    }
    if (value === null || typeof value !== 'object') {
      return undefined;
    }
    return `JSON_QUERY(${this.addValue(ctx, JSON.stringify(value))})`;
  }

  protected override jsonElemFrom(slot: JsonSlot, alias: string): string {
    return `OPENJSON(${jsonArraySlotArgs(slot, this.jsonIs(slot, 'array'))}) ${alias}`;
  }

  /**
   * Its first character: the one `JSON_QUERY` answers, NULL for a scalar, or the document's own first past any
   * whitespace, since `JSON_QUERY` refuses a document that is a scalar and copying it costs its length.
   */
  protected override jsonIs(slot: JsonSlot, kind: JsonContainer): string {
    const first = slot.path
      ? `LEFT(JSON_QUERY(${jsonSlotArgs(slot)}), 1)`
      : `SUBSTRING(${slot.base}, PATINDEX(N'%[^ ' + CHAR(9) + CHAR(10) + CHAR(13) + N']%', ${slot.base}), 1)`;
    return `${first} = '${kind === 'array' ? '[' : '{'}'`;
  }

  /** `OPENJSON` answers a JSON null as NULL, as it does a key that is not there. */
  protected override jsonIsNull(slot: JsonSlot): string {
    return `${this.jsonValue(slot)} IS NULL`;
  }

  /** An object element's `value` is its JSON text, which its fields are paths into. */
  protected override jsonElemDoc(alias: string): string {
    return `${alias}.${this.#elem.value}`;
  }

  /**
   * An element of the value's own JSON type: `OPENJSON` reads a string and a number back as the same text,
   * so the `type` it reports is what tells `'5'` from `5`. A number compares by value, cast on both sides:
   * text against a numeric parameter converts implicitly, which throws on an element that is no number.
   */
  protected override jsonElemEquals(ctx: QueryContext, _slot: JsonSlot, alias: string, value: unknown): string {
    const type = `${alias}.${this.#elem.type}`;
    if (value === null) {
      return `${type} = ${OPENJSON_TYPE.null}`;
    }
    const elem = this.jsonElemDoc(alias);
    const param = this.jsonScalarParam(ctx, value);
    const equal =
      typeof value === 'number' ? `${this.numericCast(elem)} = ${this.numericCast(param)}` : `${elem} = ${param}`;
    return `${equal} AND ${type} = ${openJsonType(value)}`;
  }

  protected override jsonLength(slot: JsonSlot): string {
    return `(SELECT COUNT(*) FROM OPENJSON(${jsonArraySlotArgs(slot, this.jsonIs(slot, 'array'))}))`;
  }

  /** SQL Server orders JSON as the text `OPENJSON` reads, so a number sorts by its value first. */
  protected override readonly jsonSortModes: readonly JsonAccessMode[] = ['numeric', 'text'];

  /** `JSON_MODIFY` takes one path per call, so several keys chain into one expression. */
  protected override jsonSet(ctx: QueryContext, expr: string, set: Record<string, unknown>): string {
    for (const [key, value] of Object.entries(set)) {
      if (value === null) {
        throw new UqlUsageError(
          `SQL Server cannot $set '${key}' to null: JSON_MODIFY deletes the key instead. Use $unset, or store a JSON null through a whole-column write.`,
        );
      }
    }
    return Object.entries(set).reduce(
      (acc, [key, value]) => `JSON_MODIFY(${acc}, ${jsonPath(key)}, ${this.jsonWriteParam(ctx, value)})`,
      expr,
    );
  }

  /** Text, which `JSON_MODIFY` reads as JSON once `JSON_QUERY` marks it. */
  protected override readonly jsonEmptyObject = `'{}'`;

  protected override readonly jsonEmptyArray = `'[]'`;

  /**
   * The value chooses the path, not the document: a NULL one, where the stored value stays, goes to a key that is
   * not there, which `JSON_MODIFY` leaves alone. So the document is read once per key, and a stored scalar, which
   * `JSON_QUERY` refuses, is never written back.
   */
  protected override jsonWriteKeys(expr: string, writes: readonly JsonKeyWrite[]): string {
    return writes.reduce((acc, [slot, value]) => {
      const path = skippablePath(jsonPath(slot.path), `${value} IS NULL`);
      return `JSON_MODIFY(${acc}, ${path}, JSON_QUERY(${value}))`;
    }, expr);
  }

  protected override jsonAppended(ctx: QueryContext, array: string, value: unknown, unless?: string): string {
    return `JSON_MODIFY(${array}, ${skippablePath(`'append $'`, unless)}, ${this.jsonWriteParam(ctx, value)})`;
  }

  /** Assigning NULL to a path deletes it in lax mode, which is the default. */
  protected override jsonUnset(_ctx: QueryContext, expr: string, unset: readonly string[]): string {
    return unset.reduce((acc, key) => `JSON_MODIFY(${acc}, ${jsonPath(key)}, NULL)`, expr);
  }

  /**
   * The surviving elements re-aggregated into an array, there being no remove-by-value. `OPENJSON` hands back a
   * string element unquoted and a null one as SQL NULL, so each survivor is re-encoded from its reported `type`.
   */
  protected override jsonKeptAggregate(): string {
    const val = this.jsonElemDoc(JSON_PULL_ALIAS);
    const encoded =
      `CASE ${JSON_PULL_ALIAS}.${this.#elem.type}` +
      ` WHEN ${OPENJSON_TYPE.null} THEN 'null'` +
      ` WHEN ${OPENJSON_TYPE.string} THEN '"' + STRING_ESCAPE(${val}, 'json') + '"'` +
      ` ELSE ${val} END`;
    return `'[' + STRING_AGG(${encoded}, ',') + ']'`;
  }
}
