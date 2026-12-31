import { type JsonAccessMode, jsonPath, type JsonSlot } from '../dialect/jsonSql.js';
import {
  MYSQL_FEATURES,
  MYSQL_ROW_LOCKS,
  MYSQL_SQL_VALUES,
  MysqlLikeSqlDialect,
} from '../dialect/mysqlLikeSqlDialect.js';
import { type RelationRows, relationTermKey, type SelectTerm } from '../dialect/readSqlDialect.js';
import { getMeta } from '../entity/index.js';
import type {
  FieldOptions,
  Query,
  QueryContext,
  SqlDialectFeatures,
  SqlValues,
  AbstractType,
  VectorDistance,
  VectorMetric,
} from '../type/index.js';
import { columnFamily } from '../util/field.util.js';

export class MariaDialect extends MysqlLikeSqlDialect {
  override readonly dialectName = 'mariadb';

  // MariaDB 10.5+ has `INSERT ... RETURNING`, so ids come back exact per row - the upsert's too.
  override readonly insertIdSource = 'returning';

  /**
   * Unlike MySQL: `VECTOR(n)` takes its dimension and binds as packed float32 bytes, every column of a
   * vector index has to be NOT NULL, `CREATE INDEX` takes `IF NOT EXISTS`, a lock cannot be narrowed
   * to one table of a join, and every write but an `UPDATE` takes a `RETURNING`.
   */
  override readonly features: SqlDialectFeatures = {
    ...MYSQL_FEATURES,
    correlatedWrites: true,
    reportsWrites: ['insert', 'delete', 'upsert'],
    vectorSupportsLength: true,
    vectorBytes: true,
    vectorIndexRequiresNotNull: true,
    indexIfNotExists: true,
    rowLocks: { ...MYSQL_ROW_LOCKS, of: false },
  };

  /** `UUID_v7()` is MariaDB 11.7+; an older server refuses it itself. */
  override readonly sqlValues: SqlValues = { ...MYSQL_SQL_VALUES, uuidv7: 'UUID_v7()' };

  /**
   * A derived table here reads no column of the statement around it, so the aggregate reads the
   * related table itself, and orders and pages inside `JSON_ARRAYAGG`, which takes both.
   */
  protected override appendRelationArray(
    ctx: QueryContext,
    { entity, query, alias, joins }: RelationRows,
  ): readonly SelectTerm[] {
    const meta = getMeta(entity);
    const terms = this.projection(ctx, entity, query, { prefix: alias, json: true }, joins);
    const order = this.buildFragment(ctx, (fragmentCtx) =>
      this.sort(fragmentCtx, entity, query, { prefix: alias, joins, unaliased: true }),
    );
    const page = this.buildFragment(ctx, (fragmentCtx) => this.pager(fragmentCtx, query));
    const table = this.buildFragment(ctx, (fragmentCtx) => this.appendRows(fragmentCtx, meta, alias));
    const from = this.buildFragment(ctx, (fragmentCtx) => {
      this.selectRelationJoins(fragmentCtx, meta, alias, joins);
      this.where(fragmentCtx, entity, query.$where, { prefix: alias });
    });
    const object = this.jsonObject(terms.map((term) => [relationTermKey(term), term.sql]));
    const rows = `${query.$distinct ? 'DISTINCT ' : ''}${object}${order}${page}`;
    ctx.append(`COALESCE((SELECT JSON_ARRAYAGG(${rows}) FROM ${table}${from}), JSON_ARRAY())`);
    return terms;
  }

  /**
   * `JSON_EXTRACT` for the value and `JSON_VALUE` for its text, which every version has: MySQL's `->`/`->>`
   * arrive only in 13.1.
   */
  protected override jsonPathReading(escapedColumn: string, path: string, mode: 'json' | 'text'): string {
    return `${mode === 'json' ? 'JSON_EXTRACT' : 'JSON_VALUE'}(${escapedColumn}, ${jsonPath(path)})`;
  }

  /** MariaDB orders JSON as the text it stores, so a number sorts by its value first. */
  protected override readonly jsonSortModes: readonly JsonAccessMode[] = ['numeric', 'text'];

  /** MariaDB has no `CAST(val AS JSON)`; `JSON_EXTRACT` at the root reads a value as JSON. */
  protected override jsonCast(operand: string): string {
    return `JSON_EXTRACT(${operand}, '$')`;
  }

  /**
   * MariaDB stores JSON as text, so `JSON_ARRAYAGG` would re-quote each element into a string
   * (`["\"a\""]`); `JSON_COMPACT` marks it back as JSON, keeping its type.
   */
  protected override jsonArrayOf(elem: string): string {
    return super.jsonArrayOf(`JSON_COMPACT(${elem})`);
  }

  /** Text-backed JSON compares as text, so `JSON_EQUALS` compares it as JSON, key order aside. */
  protected override jsonElemEquals(ctx: QueryContext, slot: JsonSlot, alias: string, value: unknown): string {
    return `JSON_EQUALS(${this.jsonElemValue(slot, alias, 'json')}, ${this.jsonScalarParam(ctx, value)})`;
  }

  /** `VEC_DISTANCE_COSINE`/`VEC_DISTANCE_EUCLIDEAN`, 11.7+, which the index's `DISTANCE=` names alike. */
  override readonly vectorMetrics: ReadonlyMap<VectorDistance, VectorMetric> = new Map([
    ['cosine', { fn: 'VEC_DISTANCE_COSINE', index: 'cosine' }],
    ['l2', { fn: 'VEC_DISTANCE_EUCLIDEAN', index: 'euclidean' }],
  ]);

  /**
   * `mhnsw_ef_search` too, where a vector search is tuned. A setting scoped to one statement needs
   * neither a transaction nor a restore, and cannot leak to the next query on this pooled connection,
   * which is why the tuning is not `vectorTuningStatements`, Postgres's `SET LOCAL` shape.
   */
  protected override statementSettings<E>(entity: AbstractType<E>, q: Query<E>): string[] {
    // `$candidates` first: `getMeta` would otherwise be resolved on every read, to discover that
    // almost none of them tune anything.
    const tuned = q.$candidates !== undefined && this.tunedVectorIndex(getMeta(entity), q);
    return [...(tuned ? [`mhnsw_ef_search=${q.$candidates}`] : []), ...super.statementSettings(entity, q)];
  }

  /** `SET STATEMENT ... FOR`, which scopes a variable to the statement it prefixes. */
  protected override applySettings(sql: string, settings: readonly string[]): string {
    return `SET STATEMENT ${settings.join(', ')} FOR ${sql}`;
  }

  /**
   * Reads a `VECTOR` column back as its packed bytes in hex, which every driver hands over
   * alike, and never through `VEC_ToText`, which keeps six of the nine digits a float32 needs.
   */
  protected override selectFieldExpr(escapedColumn: string, field: FieldOptions): string {
    return columnFamily(field.type) === 'vector' ? this.bytesAsText(escapedColumn) : escapedColumn;
  }
}
