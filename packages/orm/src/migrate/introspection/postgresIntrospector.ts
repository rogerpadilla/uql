import type { IndexFacet } from '../../schema/indexDifferences.js';
import {
  type CheckSchema,
  type ColumnDefault,
  type ForeignKeyAction,
  INDEX_TYPES,
  type PolicySchema,
} from '../../schema/types.js';
import type {
  ForeignKeySchema,
  IndexEntry,
  IndexSchema,
  PrimaryKeySchema,
  QuerySql,
  RowSecurity,
} from '../../type/index.js';
import { isVectorIndexType } from '../../type/vector.js';
import { sql } from '../../util/sql.js';
import { isOwnedName } from '../../util/sql.util.js';
import {
  AbstractSqlSchemaIntrospector,
  type ReadColumn,
  type TableRowReader,
} from './abstractSqlSchemaIntrospector.js';

/**
 * PostgreSQL schema introspector
 */
export class PostgresSchemaIntrospector extends AbstractSqlSchemaIntrospector {
  protected override readonly defaultSchemaExpr = sql`current_schema()`;

  /**
   * Expressions and predicates are read back too, for `generate:from-db`, but they are text the
   * database reprints in its own words, so they are not comparable and are not claimed here.
   */
  protected override readonly indexFacets: ReadonlySet<IndexFacet> = new Set<IndexFacet>([
    'order',
    'nulls',
    'opsClass',
    'accessMethod',
    'include',
    'distance',
  ]);

  protected triggersQuery(tableName: string): QuerySql {
    return sql`
      SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS definition, pg_get_functiondef(t.tgfoid) AS requires
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = ${this.schemaExpr} AND c.relname = ${tableName}
    `;
  }

  /** Each policy uql installed, as the statement recreating it from what `pg_policies` reprints. */
  protected override async getPolicies(read: TableRowReader, tableName: string): Promise<PolicySchema[]> {
    const rows = await read<{ name: string; definition: string }>(sql`
      SELECT policyname AS name,
        'CREATE POLICY ' || quote_ident(policyname) || ' ON ' || quote_ident(schemaname) || '.' || quote_ident(tablename)
          || ' AS ' || permissive || ' FOR ' || cmd || ' TO ' || array_to_string(roles, ', ')
          || coalesce(' USING (' || qual || ')', '') || coalesce(' WITH CHECK (' || with_check || ')', '') AS definition
      FROM pg_policies
      WHERE schemaname = ${this.schemaExpr} AND tablename = ${tableName}
    `);
    return rows.flatMap(({ name, definition }) => (isOwnedName(name) ? [{ name, statements: [definition] }] : []));
  }

  /** Forcing counts only where it is enabled, as Postgres reads it. */
  protected override async getRowSecurity(read: TableRowReader, tableName: string): Promise<RowSecurity | undefined> {
    const [row] = await read<{ state: RowSecurity }>(sql`
      SELECT CASE WHEN NOT c.relrowsecurity THEN 'off' WHEN c.relforcerowsecurity THEN 'forced' ELSE 'enabled' END AS state
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${this.schemaExpr} AND c.relname = ${tableName}
    `);
    return row?.state;
  }

  /** `pg_get_expr` answers NULL for a table dropped mid-read, where `pg_get_constraintdef` raises. */
  protected async getChecks(read: TableRowReader, tableName: string): Promise<CheckSchema[]> {
    const rows = await read<{ name: string; expression: string | null }>(
      sql`
      SELECT con.conname AS name, pg_get_expr(con.conbin, con.conrelid) AS expression
      FROM pg_constraint con
      JOIN pg_class t ON t.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE con.contype = 'c' AND t.relname = ${tableName} AND n.nspname = ${this.schemaExpr}
    `,
    );
    return rows.flatMap(({ name, expression }) => (expression === null ? [] : [{ name, expression }]));
  }

  protected getTableNamesQuery(): QuerySql {
    return sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = ${this.schemaExpr}
        AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `;
  }

  protected tableExistsQuery(tableName: string): QuerySql {
    return sql`
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = ${this.schemaExpr} AND table_name = ${tableName} AND table_type = 'BASE TABLE'
    `;
  }

  /**
   * The comment reads through `to_regclass` rather than a `::regclass` cast: a name resolves against
   * the live catalogue while `information_schema` answers from this statement's snapshot, so a table
   * another connection has just dropped is still listed here and the cast would raise on it. Whole
   * database scans meet that table every time something else is migrating.
   *
   * `attgenerated` rather than `is_generated`, which cannot part a stored generated column from the
   * virtual one Postgres 18 added and uql never declares. CockroachDB states it too. The type is as
   * `format_type` prints it, bounds, array and schema included, which `information_schema` drops or splits up; the
   * bare name covers a table dropped meanwhile, as above.
   */
  protected async getColumns(read: TableRowReader, tableName: string): Promise<ReadColumn[]> {
    const rows = await read<PostgresColumnRow>(
      sql`
      SELECT
        c.column_name,
        c.is_nullable,
        c.column_default,
        c.character_maximum_length,
        c.numeric_precision,
        c.numeric_scale,
        c.is_identity,
        c.identity_generation,
        CASE WHEN a.attgenerated = 's' THEN c.generation_expression END AS generated_as,
        ${this.typeSql} AS type,
        pg_catalog.col_description(
          to_regclass(quote_ident(c.table_schema) || '.' || quote_ident(c.table_name)),
          c.ordinal_position
        ) AS column_comment
      FROM information_schema.columns c
      LEFT JOIN pg_catalog.pg_attribute a
        ON a.attrelid = to_regclass(quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))
        AND a.attname = c.column_name
      WHERE c.table_schema = ${this.schemaExpr}
        AND c.table_name = ${tableName}
        AND ${this.visibleColumnSql}
      ORDER BY c.ordinal_position
    `,
    );
    return rows.map((row) => ({
      name: row.column_name,
      type: row.type,
      nullable: row.is_nullable === 'YES',
      defaultValue: this.parseDefaultValue(row.column_default),
      isAutoIncrement: this.isAutoIncrement(row.column_default, row.is_identity),
      length: row.character_maximum_length ?? undefined,
      precision: row.numeric_precision ?? undefined,
      scale: row.numeric_scale ?? undefined,
      comment: row.column_comment ?? undefined,
      generatedAs: row.generated_as ?? undefined,
    }));
  }

  /** A column's type, its bounds, array and schema included. */
  protected readonly typeSql: QuerySql = sql`COALESCE(format_type(a.atttypid, a.atttypmod), c.data_type)`;

  /** Whether `information_schema.columns c` lists a column the table shows: every one, on Postgres. */
  protected readonly visibleColumnSql: QuerySql = sql`TRUE`;

  /** Whether index entry `a` is a column the table shows, or an expression: every one, on Postgres. */
  protected readonly visibleIndexEntrySql: QuerySql = sql`TRUE`;

  /**
   * `attname` where the entry is a column, `pg_get_indexdef` for that one position where it is an
   * expression. Neither alone will do: an expression entry has `attnum = 0`, so joining `pg_attribute`
   * on it silently dropped the entry (a `lower(email)` index read back as having no columns at all),
   * while `pg_get_indexdef` reprints an identifier *quoted*, so a camelCase column came back as
   * `"tenantId"` and matched no column of the table. Prisma and drizzle-kit both split it this way.
   *
   * The key's index and an `EXCLUDE`'s are left out. A `UNIQUE` constraint's index stays, as SQL Server
   * and the MySQL family report theirs: the diff reads one over a single column as that column's
   * uniqueness, and one over several as the unique index it is.
   */
  protected async getIndexes(read: TableRowReader, tableName: string): Promise<IndexSchema[]> {
    const rows = await read<PostgresIndexRow>(
      sql`
      SELECT
        i.relname AS index_name,
        ix.indisunique AS is_unique,
        ${this.indexMethodSql} AS method,
        pg_get_expr(ix.indpred, ix.indrelid, true) AS predicate,
        k.n <= ix.indnkeyatts AS is_key,
        k.attnum = 0 AS is_expression,
        COALESCE(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, true)) AS entry,
        (ix.indoption[k.n - 1] & 1) <> 0 AS descending,
        ${this.nullsFirstSql} AS nulls_first,
        ${this.opsClassSql} AS ops_class
      FROM pg_class t
      JOIN pg_index ix ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_am am ON am.oid = i.relam
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL UNNEST(ix.indkey) WITH ORDINALITY AS k(attnum, n)
      LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum > 0
      LEFT JOIN pg_opclass op ON op.oid = ix.indclass[k.n - 1]
      WHERE t.relname = ${tableName}
        AND n.nspname = ${this.schemaExpr}
        AND NOT ix.indisprimary
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid AND con.contype = 'x'
        )
        AND ${this.visibleIndexEntrySql}
      ORDER BY i.relname, k.n
    `,
    );
    // One row per index entry, ordered by position, so the rows of an index are its entries in order.
    return [...Map.groupBy(rows, (row) => row.index_name)].map(([name, ofIndex]) => {
      const [first] = ofIndex;
      const include = ofIndex.filter((row) => !row.is_key).map((row) => row.entry);
      return this.withVectorDistance({
        name,
        entries: ofIndex.filter((row) => row.is_key).map(mapIndexEntry),
        unique: first.is_unique,
        type: INDEX_TYPES.find((type) => type === first.method),
        where: first.predicate ?? undefined,
        include: include.length > 0 ? include : undefined,
        ...fulltextIndex(ofIndex),
      });
    });
  }

  /** Whether an entry sorts nulls first, which Postgres states on every entry. */
  protected readonly nullsFirstSql: QuerySql = sql`(ix.indoption[k.n - 1] & 2) <> 0`;

  /** An index's access method, which is the type it declares. */
  protected readonly indexMethodSql: QuerySql = sql`am.amname`;

  /** An entry's operator class where it is not its type's default, under its schema where a statement has to name one. */
  protected readonly opsClassSql: QuerySql = sql`CASE
    WHEN op.opcdefault THEN NULL
    WHEN pg_opclass_is_visible(op.oid) THEN op.opcname::text
    ELSE quote_ident((SELECT nspname FROM pg_namespace WHERE oid = op.opcnamespace)) || '.' || quote_ident(op.opcname)
  END`;

  /** From `pg_constraint`, whose key arrays keep each column paired with the one it references. */
  protected async getForeignKeys(read: TableRowReader, tableName: string): Promise<ForeignKeySchema[]> {
    const columnsOf = (keys: QuerySql, table: QuerySql) => sql`ARRAY_TO_JSON(ARRAY(
      SELECT a.attname FROM UNNEST(${keys}) WITH ORDINALITY AS k(attnum, n)
      JOIN pg_attribute a ON a.attrelid = ${table} AND a.attnum = k.attnum
      ORDER BY k.n
    ))`;
    const rows = await read<PostgresForeignKeyRow>(
      sql`
      SELECT
        con.conname AS constraint_name,
        ${columnsOf(sql`con.conkey`, sql`con.conrelid`)} AS columns,
        ref.relname AS referenced_table,
        ${columnsOf(sql`con.confkey`, sql`con.confrelid`)} AS referenced_columns,
        con.confdeltype AS delete_rule,
        con.confupdtype AS update_rule
      FROM pg_constraint con
      JOIN pg_class t ON t.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_class ref ON ref.oid = con.confrelid
      WHERE con.contype = 'f'
        AND t.relname = ${tableName}
        AND n.nspname = ${this.schemaExpr}
      ORDER BY con.conname
    `,
    );
    return rows.map((row) => ({
      name: row.constraint_name,
      columns: row.columns,
      references: { table: row.referenced_table, columns: row.referenced_columns },
      onDelete: FOREIGN_KEY_ACTION_CODES[row.delete_rule],
      onUpdate: FOREIGN_KEY_ACTION_CODES[row.update_rule],
    }));
  }

  protected getPrimaryKey(read: TableRowReader, tableName: string): Promise<PrimaryKeySchema | undefined> {
    return this.readPrimaryKey(
      read,
      sql`
      SELECT kcu.column_name, tc.constraint_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.columns c
        ON c.table_schema = kcu.table_schema
        AND c.table_name = kcu.table_name
        AND c.column_name = kcu.column_name
      WHERE tc.constraint_type = 'PRIMARY KEY'
        AND tc.table_name = ${tableName}
        AND tc.table_schema = ${this.schemaExpr}
        AND ${this.visibleColumnSql}
      ORDER BY kcu.ordinal_position
    `,
    );
  }

  /**
   * A vector index keeps its distance as its vector column's operator class, `{type}_{metric}_ops`, which
   * is how `PgIndexDdl` writes the entity's `distance`; read back as that `distance`, so the two compare.
   * No class named is the engine's default, L2.
   */
  private withVectorDistance(index: IndexSchema): IndexSchema {
    if (!isVectorIndexType(index.type)) {
      return index;
    }
    const opsClass = index.entries.find((entry) => entry.opsClass)?.opsClass;
    const distance = this.dialect.distanceOfMetric(opsClass ? /_([a-z0-9]+)_ops$/.exec(opsClass)?.[1] : 'l2');
    const entries = index.entries.map(({ opsClass: _opsClass, ...entry }) => entry);
    return distance ? { ...index, distance, entries } : index;
  }

  /**
   * Postgres quotes a negative number (`'-3'::integer`); CockroachDB parenthesizes one (`(-3)`) and
   * writes a string containing a quote in escape syntax (`e'it\'s'`). Other casts are dropped, and a
   * default that is not a literal is SQL, such as `now()` or `nextval(...)`.
   */
  protected parseDefaultValue(defaultValue: string | null): ColumnDefault | undefined {
    if (!defaultValue) {
      return undefined;
    }
    const cleaned = defaultValue.replace(/::[a-z_]+(\s+[a-z_]+)?(\[\])?/gi, '').trim();
    const number = NUMBER_DEFAULT.exec(cleaned) ?? QUOTED_NUMBER_DEFAULT.exec(defaultValue);
    if (number) {
      return Number(number[1]);
    }
    const quoted = /^'(.*)'$/s.exec(cleaned);
    if (quoted) {
      return quoted[1].replaceAll("''", "'");
    }
    const escaped = /^e'(.*)'$/s.exec(cleaned);
    if (escaped) {
      return escaped[1].replace(/\\(.)/gs, '$1');
    }
    if (cleaned === 'true' || cleaned === 'false') {
      return cleaned === 'true';
    }
    return cleaned === 'NULL' ? null : this.sqlDefault(cleaned);
  }

  protected isAutoIncrement(columnDefault: string | null, isIdentity: string): boolean {
    // PostgreSQL identity columns (GENERATED ... AS IDENTITY)
    if (isIdentity === 'YES') {
      return true;
    }
    // Serial/bigserial columns use nextval()
    return columnDefault?.includes('nextval(') ?? false;
  }
}

/** `pg_constraint`'s one-letter spelling of each action. */
const FOREIGN_KEY_ACTION_CODES = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
} as const satisfies Record<string, ForeignKeyAction>;

const NUMBER_DEFAULT = /^\(?(-?\d+(?:\.\d+)?)\)?$/;
const QUOTED_NUMBER_DEFAULT = /^'(-?\d+(?:\.\d+)?)'::(?:smallint|integer|bigint|numeric|real|double precision)$/;

/**
 * A `fulltext` index read back as declared, from the document its `GIN` index (`inverted` on CockroachDB)
 * is over as UQL builds it, `to_tsvector('english'::regconfig, COALESCE(title, ''::text) || ...)`: its
 * columns and config, so it compares with the entity. Any other expression stays the expression it is.
 */
function fulltextIndex(
  rows: readonly PostgresIndexRow[],
): Pick<IndexSchema, 'type' | 'entries' | 'config'> | undefined {
  const [row] = rows;
  const document = rows.length === 1 && TEXT_INDEX_METHODS.has(row.method) && row.is_expression;
  const config = document ? /^\(?to_tsvector\('((?:[^']|'')*)'::/i.exec(row.entry) : null;
  const columns = config
    ? [...row.entry.matchAll(/COALESCE\(("(?:[^"]|"")+"|[^,()\s]+),/gi)].map(([, column]) =>
        column.startsWith('"') ? column.slice(1, -1).replaceAll('""', '"') : column,
      )
    : [];
  if (!config || !columns.length) {
    return undefined;
  }
  return { type: 'fulltext', entries: columns.map((column) => ({ column })), config: config[1].replaceAll("''", "'") };
}

const TEXT_INDEX_METHODS: ReadonlySet<string> = new Set(['gin', 'inverted']);

/**
 * Postgres states every entry in full: a plain column still reports `order: 'asc'`, and only a
 * non-default operator class is named. The diff defaults the entity side to match, so an option
 * omitted there and one written out are not read as two different indexes.
 */
function mapIndexEntry(row: PostgresIndexRow): IndexEntry<string> {
  return {
    ...(row.is_expression ? { expression: row.entry } : { column: row.entry }),
    order: row.descending ? 'desc' : 'asc',
    ...(row.nulls_first !== null && { nulls: row.nulls_first ? 'first' : 'last' }),
    ...(row.ops_class && { opsClass: row.ops_class }),
  };
}

/**
 * CockroachDB answers the same catalogue queries and differs only in what it can express: v26.4
 * still rejects `NULLS FIRST/LAST` and operator classes as "unimplemented", and it sorts nulls first
 * on an ASC column where Postgres sorts them last. Reading a nulls order back would therefore report
 * every ascending index as drifted, against an entity that could not have asked for one.
 */
export class CockroachSchemaIntrospector extends PostgresSchemaIntrospector {
  protected override readonly indexFacets: ReadonlySet<IndexFacet> = new Set<IndexFacet>([
    'order',
    'include',
    'vector',
    'distance',
    'hash',
  ]);

  /** Its `format_type` drops a spatial type's shape and SRID, `geometry(Point,4326)`, which only its own column states. */
  protected override readonly typeSql = sql`CASE WHEN c.udt_name IN ('geometry', 'geography') THEN c.crdb_sql_type
    ELSE COALESCE(format_type(a.atttypid, a.atttypmod), c.data_type) END`;

  /** Not `rowid`, the `NOT VISIBLE` key it gives a table declared without one, which no entity can name. */
  protected override readonly visibleColumnSql = sql`c.is_hidden = 'NO'`;

  /** Not the hidden shard column a hash-sharded index keys on first. */
  protected override readonly visibleIndexEntrySql = sql`(a.attname IS NULL OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema = n.nspname AND c.table_name = t.relname AND c.column_name = a.attname AND c.is_hidden = 'YES'
  ))`;

  /** None: it rejects a stated nulls order, so reading one back gives an index it would refuse to rebuild. */
  protected override readonly nullsFirstSql = sql`NULL::BOOL`;

  /**
   * Every index reports the access method `prefix` and no operator class, so its type is read off its definition:
   * `USING cspann (vec vector_cosine_ops)` a vector one, with its last key's class, and `(a) USING HASH` a hash one.
   */
  protected override readonly indexMethodSql = sql`CASE substring(pg_get_indexdef(ix.indexrelid) from ' USING (cspann|HASH)')
    WHEN 'cspann' THEN 'vector' WHEN 'HASH' THEN 'hash' ELSE am.amname END`;

  protected override readonly opsClassSql = sql`CASE WHEN k.n = ix.indnkeyatts THEN substring(pg_get_indexdef(ix.indexrelid) from '(\\w+_ops)\\)') END`;
}

type PostgresForeignKeyRow = {
  constraint_name: string;
  columns: string[];
  referenced_table: string;
  referenced_columns: string[];
  delete_rule: keyof typeof FOREIGN_KEY_ACTION_CODES;
  update_rule: keyof typeof FOREIGN_KEY_ACTION_CODES;
};

/** One entry of one index; what the index itself is repeats across its rows. */
type PostgresIndexRow = {
  index_name: string;
  is_unique: boolean;
  method: string;
  predicate: string | null;
  is_key: boolean;
  is_expression: boolean;
  entry: string;
  descending: boolean;
  nulls_first: boolean | null;
  ops_class: string | null;
};

type PostgresColumnRow = {
  column_name: string;
  type: string;
  is_nullable: string;
  column_default: string | null;
  is_identity: string;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  numeric_scale: number | null;
  column_comment: string | null;
  generated_as: string | null;
};
