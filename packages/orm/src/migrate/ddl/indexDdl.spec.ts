import { describe, expect, it } from 'vitest';
import { CockroachDialect } from '../../cockroachdb/cockroachDialect.js';
import { LibsqlDialect } from '../../libsql/libsqlDialect.js';
import { MariaDialect } from '../../mariadb/mariaDialect.js';
import { MsSqlDialect } from '../../mssql/mssqlDialect.js';
import { MySqlDialect } from '../../mysql/mysqlDialect.js';
import { PostgresDialect } from '../../postgres/postgresDialect.js';
import { INDEX_TYPES, type IndexType } from '../../schema/types.js';
import { SqliteDialect } from '../../sqlite/sqliteDialect.js';
import { TursoDialect } from '../../turso/tursoDialect.js';
import { TursoLocalDialect } from '../../turso/tursoLocalDialect.js';
import type { Except, IndexSchema } from '../../type/index.js';
import { ENGINE_NAMES } from '../../type/querier.js';
import {
  CockroachIndexDdl,
  indexDdlFor,
  MariaIndexDdl,
  MsSqlIndexDdl,
  MySqlIndexDdl,
  PgIndexDdl,
  SqliteIndexDdl,
} from './index.js';

/**
 * Which DDL a dialect resolves to. The statements themselves are asserted once, below - what is at
 * stake here is only that a subclass keeps its family's class rather than falling back to the
 * portable form.
 */
describe('indexDdlFor', () => {
  it.each([
    ['a subclass of Postgres', new (class extends PostgresDialect {})(), PgIndexDdl],
    ['CockroachDB, over its Postgres base', new CockroachDialect(), CockroachIndexDdl],
    ['a subclass of MySQL', new (class extends MySqlDialect {})(), MySqlIndexDdl],
    ['MariaDB, over its MySQL base', new MariaDialect(), MariaIndexDdl],
    ['SQL Server', new MsSqlDialect(), MsSqlIndexDdl],
    ['SQLite', new SqliteDialect(), SqliteIndexDdl],
    ['libSQL, over its SQLite base', new LibsqlDialect(), SqliteIndexDdl],
  ] as const)('gives %s its own', (_name, dialect, expected) => {
    expect(indexDdlFor(dialect)).toBeInstanceOf(expected);
  });
});

describe('index features', () => {
  const dialects = {
    postgres: new PostgresDialect(),
    cockroachdb: new CockroachDialect(),
    mysql: new MySqlDialect(),
    mariadb: new MariaDialect(),
    sqlite: new SqliteDialect(),
    mssql: new MsSqlDialect(),
  } as const;

  const render = (dialect: keyof typeof dialects, index: Except<IndexSchema, 'name' | 'unique'>) =>
    indexDdlFor(dialects[dialect]).getCreateIndexStatement('t', { name: 'i', unique: false, ...index });

  /**
   * The types each engine's `CREATE INDEX` takes, verified live: Postgres 18's `pg_am` with pgvector, CockroachDB
   * 26.4, MySQL 26.7, MariaDB 12.3, SQL Server 2025. `paradedb` is rendered only - no ParadeDB server runs here, so
   * its `pg_search` DDL is not executed live. SQLite has no `USING` clause, so any type builds its plain index there,
   * which is what lets an entity written for Postgres migrate.
   */
  const indexTypes: Record<keyof typeof dialects, readonly IndexType[]> = {
    postgres: ['btree', 'hash', 'gin', 'gist', 'brin', 'hnsw', 'ivfflat', 'fulltext', 'paradedb'],
    cockroachdb: ['btree', 'hash', 'gin', 'gist', 'hnsw', 'vector', 'fulltext'],
    mysql: ['btree', 'hash', 'fulltext'],
    mariadb: ['btree', 'hash', 'fulltext', 'vector'],
    sqlite: INDEX_TYPES,
    mssql: ['btree'],
  };

  const typePairs = (has: boolean) =>
    Object.entries(indexTypes).flatMap(([dialect, types]) =>
      INDEX_TYPES.filter((type) => types.includes(type) === has).map(
        (type) => [dialect as keyof typeof dialects, type] as const,
      ),
    );

  it.each(typePairs(true))('should take a %s %s index', (dialect, type) => {
    expect(() => render(dialect, { entries: [{ column: 'c' }], type })).not.toThrow();
  });

  it.each(typePairs(false))('should refuse a %s %s index rather than emit one the server rejects', (dialect, type) => {
    expect(() => render(dialect, { entries: [{ column: 'c' }], type })).toThrow(
      `${ENGINE_NAMES[dialect]} has no ${type} index (index "i")`,
    );
  });

  /** One declaration on every engine with full-text: each indexes the columns as its search reads them. */
  it.each([
    [
      'postgres',
      `CREATE INDEX IF NOT EXISTS "i" ON "t" USING gin (TO_TSVECTOR('english'::regconfig, COALESCE("title", '') || ' ' || COALESCE("body", '')));`,
    ],
    [
      'cockroachdb',
      `CREATE INDEX IF NOT EXISTS "i" ON "t" USING gin (TO_TSVECTOR('english', COALESCE("title", '') || ' ' || COALESCE("body", '')));`,
    ],
    ['mysql', 'CREATE FULLTEXT INDEX `i` ON `t` (`title`, `body`);'],
  ] as const)('should build a %s fulltext index over what its search reads', (dialect, expected) => {
    expect(
      render(dialect, { entries: [{ column: 'title' }, { column: 'body' }], type: 'fulltext', config: 'english' }),
    ).toBe(expected);
  });

  /** A weight ranks at query time, so a weighted index is the very one `$text` matches through. */
  it.each(['postgres', 'cockroachdb'] as const)(
    'should leave a %s fulltext index as it is for its weights',
    (dialect) => {
      const plain = render(dialect, { entries: [{ column: 'title' }, { column: 'body' }], type: 'fulltext' });
      expect(render(dialect, { entries: [{ column: 'title', weight: 2 }, { column: 'body' }], type: 'fulltext' })).toBe(
        plain,
      );
    },
  );

  it.each(['postgres', 'mysql'] as const)('should refuse a %s fulltext index over a JSON path', (dialect) => {
    expect(() => render(dialect, { entries: [{ json: 'kind', path: 'bio' }], type: 'fulltext' })).toThrow(
      'does not support fulltext indexes over a path inside a JSON column',
    );
  });

  it("should build a Postgres fulltext index under 'simple' where it states no config", () => {
    expect(render('postgres', { entries: [{ column: 'title' }], type: 'fulltext' })).toContain(
      `TO_TSVECTOR('simple'::regconfig, COALESCE("title", ''))`,
    );
  });

  // SQL Server has neither: an expression answers Msg 16216 and the JSON path's subquery Msg 1046.
  it.each([
    ['expression', { expression: 'lower("email")' }],
    ['jsonPath', { json: 'kind', path: 'theme.color', type: String }],
  ] as const)('should reject a %s index on SQL Server', (_feature, entry) => {
    expect(() => render('mssql', { entries: [entry] })).toThrow('SQL Server does not support');
  });

  // T-SQL has no `IF NOT EXISTS` on an index, so the guard is a lookup, as it is for a table.
  it('should emit a descending filtered index on SQL Server, guarded by a lookup', () => {
    expect(render('mssql', { entries: [{ column: 'email', order: 'desc' }], where: '"email" IS NOT NULL' })).toBe(
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'i' AND object_id = OBJECT_ID(N'"t"'))` +
        ' CREATE INDEX "i" ON "t" ("email" DESC) WHERE "email" IS NOT NULL;',
    );
  });

  // `ON t USING btree (c)` is a syntax error on both; the clause goes after the columns instead.
  it.each([
    ['mysql', 'CREATE INDEX `i` ON `t` (`c`) USING hash;'],
    ['mariadb', 'CREATE INDEX IF NOT EXISTS `i` ON `t` (`c`) USING hash;'],
  ] as const)('should put USING after the columns on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ column: 'c' }], type: 'hash' })).toBe(expected);
  });

  // Each answers "does not support" at the server (Postgres 18, CockroachDB v26.4), so each is refused before it.
  it.each([
    [
      'postgres',
      { entries: [{ column: 'c' }], type: 'hash', include: ['d'] },
      'covering indexes (INCLUDE) on a hash index',
    ],
    [
      'postgres',
      { entries: [{ column: 'c', nulls: 'first' }], type: 'gist' },
      'NULLS FIRST/LAST in an index on a gist index',
    ],
    [
      'cockroachdb',
      { entries: [{ column: 'c' }], type: 'gin', include: ['d'] },
      'covering indexes (INCLUDE) on a gin index',
    ],
    ['cockroachdb', { entries: [{ expression: 'lower("c")' }], type: 'hash' }, 'expression indexes on a hash index'],
  ] as const)('should refuse on %s what one index type cannot take: %o', (dialect, index, expected) => {
    expect(() => render(dialect, index)).toThrow(expected);
  });

  // `USING hash (c)` answers "unimplemented"; after the columns it is the hash-sharded index, ahead of what it stores.
  it('should build a CockroachDB hash index hash-sharded, after its columns', () => {
    expect(render('cockroachdb', { entries: [{ column: 'c' }], type: 'hash', include: ['d'], where: '"c" > 0' })).toBe(
      'CREATE INDEX IF NOT EXISTS "i" ON "t" ("c") USING hash INCLUDE ("d") WHERE "c" > 0;',
    );
  });

  // CockroachDB builds `USING hnsw` as its native vector index, which answers pgvector's `WITH (m = 16)`
  // with "invalid storage parameter", and names its build-time candidate list `build_beam_size`.
  it('should build a CockroachDB vector index with its own build-time candidate list', () => {
    expect(render('cockroachdb', { entries: [{ column: 'v' }], type: 'hnsw', distance: 'cosine', m: 16 })).toBe(
      'CREATE INDEX IF NOT EXISTS "i" ON "t" USING hnsw ("v" vector_cosine_ops);',
    );
    expect(
      render('cockroachdb', { entries: [{ column: 'v' }], type: 'vector', distance: 'cosine', efConstruction: 64 }),
    ).toBe('CREATE VECTOR INDEX IF NOT EXISTS "i" ON "t" ("v" vector_cosine_ops) WITH (build_beam_size = 64);');
  });

  // MySQL requires the extra parentheses; Postgres, CockroachDB and SQLite accept them, so one
  // rendering serves all four. MariaDB 12.3 has no functional indexes at all.
  it.each([
    ['postgres', 'CREATE INDEX IF NOT EXISTS "i" ON "t" ((lower("email")));'],
    ['cockroachdb', 'CREATE INDEX IF NOT EXISTS "i" ON "t" ((lower("email")));'],
    ['mysql', 'CREATE INDEX `i` ON `t` ((lower("email")));'],
    ['sqlite', 'CREATE INDEX IF NOT EXISTS `i` ON `t` ((lower("email")));'],
  ] as const)('should index an expression on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ expression: 'lower("email")' }] })).toBe(expected);
  });

  it('should reject an expression index on MariaDB, which has no functional indexes', () => {
    expect(() => render('mariadb', { entries: [{ expression: 'lower(`email`)' }] })).toThrow(
      'MariaDB does not support expression indexes (index "i")',
    );
  });

  // Without a prefix MySQL and MariaDB refuse to index a TEXT column at all.
  it.each([
    ['mysql', 'CREATE INDEX `i` ON `t` (`body`(64));'],
    ['mariadb', 'CREATE INDEX IF NOT EXISTS `i` ON `t` (`body`(64));'],
  ] as const)('should emit a prefix length on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ column: 'body', prefixLength: 64 }] })).toBe(expected);
  });

  it.each(['postgres', 'sqlite'] as const)('should reject a prefix length on %s', (dialect) => {
    expect(() => render(dialect, { entries: [{ column: 'body', prefixLength: 64 }] })).toThrow(
      'does not support index prefix lengths',
    );
  });

  /** Stored order is universal, and it is what lets `ORDER BY ... DESC` pagination use the index. */
  it.each([
    ['postgres', 'CREATE INDEX IF NOT EXISTS "i" ON "t" ("email" DESC);'],
    ['cockroachdb', 'CREATE INDEX IF NOT EXISTS "i" ON "t" ("email" DESC);'],
    ['mysql', 'CREATE INDEX `i` ON `t` (`email` DESC);'],
    ['mariadb', 'CREATE INDEX IF NOT EXISTS `i` ON `t` (`email` DESC);'],
    ['sqlite', 'CREATE INDEX IF NOT EXISTS `i` ON `t` (`email` DESC);'],
  ] as const)('should emit a descending entry on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ column: 'email', order: 'desc' }] })).toBe(expected);
  });

  it('should emit NULLS ordering and INCLUDE and an operator class on Postgres', () => {
    expect(render('postgres', { entries: [{ column: 'email', order: 'desc', nulls: 'first' }] })).toBe(
      'CREATE INDEX IF NOT EXISTS "i" ON "t" ("email" DESC NULLS FIRST);',
    );
    expect(render('postgres', { entries: [{ column: 'email' }], include: ['body'] })).toBe(
      'CREATE INDEX IF NOT EXISTS "i" ON "t" ("email") INCLUDE ("body");',
    );
    expect(render('postgres', { entries: [{ column: 'data', opsClass: 'jsonb_path_ops' }], type: 'gin' })).toBe(
      'CREATE INDEX IF NOT EXISTS "i" ON "t" USING gin ("data" jsonb_path_ops);',
    );
  });

  // CockroachDB answers "unimplemented" to both, though it does take INCLUDE.
  it.each(['nullsOrder', 'opsClass'] as const)('should reject %s on CockroachDB', (feature) => {
    const entries = [
      feature === 'nullsOrder'
        ? { column: 'email', nulls: 'first' as const }
        : { column: 'data', opsClass: 'jsonb_path_ops' },
    ];
    expect(() => render('cockroachdb', { entries })).toThrow('CockroachDB does not support');
  });

  it.each(['mysql', 'mariadb', 'sqlite'] as const)('should reject a covering index on %s', (dialect) => {
    expect(() => render(dialect, { entries: [{ column: 'email' }], include: ['body'] })).toThrow(
      'does not support covering indexes (INCLUDE)',
    );
  });

  /**
   * A JSON path index is the query's own expression, per dialect, which is the only form the
   * planner matches back to it - verified live in `postgresJsonPathIndex.test.ts`, on the plan for
   * the statement `find` builds rather than on a lookalike.
   */
  it.each([
    ['postgres', 'CREATE INDEX IF NOT EXISTS "i" ON "t" (((("kind"->\'theme\')->>\'color\')));'],
    ['cockroachdb', 'CREATE INDEX IF NOT EXISTS "i" ON "t" (((("kind"->\'theme\')->>\'color\')));'],
    ['sqlite', "CREATE INDEX IF NOT EXISTS `i` ON `t` ((JSON_EXTRACT(`kind`, '$.theme.color')));"],
  ] as const)('should index a JSON path on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ json: 'kind', path: 'theme.color', type: String }] })).toBe(expected);
  });

  /** A number is compared cast to a number, only where it is one on Postgres, so the index carries the same cast. */
  it.each([
    [
      'postgres',
      'CREATE INDEX IF NOT EXISTS "i" ON "t" ((CASE WHEN JSONB_TYPEOF(("kind"->\'rating\')) = \'number\' THEN (("kind"->>\'rating\'))::numeric END));',
    ],
    ['sqlite', "CREATE INDEX IF NOT EXISTS `i` ON `t` ((CAST(JSON_EXTRACT(`kind`, '$.rating') AS REAL)));"],
  ] as const)('should index a numeric JSON path on %s', (dialect, expected) => {
    expect(render(dialect, { entries: [{ json: 'kind', path: 'rating', type: Number }] })).toBe(expected);
  });

  // MariaDB has no expression indexes at all.
  it('should reject a JSON path index on MariaDB', () => {
    expect(() => render('mariadb', { entries: [{ json: 'kind', path: 'rating', type: Number }] })).toThrow(
      'MariaDB does not support indexes over a path inside a JSON column (index "i")',
    );
  });

  /**
   * A number is the query's own expression. A string is keyed as `CHAR(n)` in the collation `->>`
   * returns, the one form the planner matches back to the bare `->>` a query compares. Verified live
   * in `mysqlJsonPathIndex.test.ts`, on the plan for the statement `find` builds.
   */
  it('should index a JSON path on MySQL', () => {
    expect(render('mysql', { entries: [{ json: 'kind', path: 'rating', type: Number }] })).toBe(
      "CREATE INDEX `i` ON `t` ((CAST((`kind`->>'$.rating') AS DOUBLE)));",
    );
    expect(render('mysql', { entries: [{ json: 'kind', path: 'theme.color', type: String, charLength: 32 }] })).toBe(
      "CREATE INDEX `i` ON `t` ((CAST((`kind`->>'$.theme.color') AS CHAR(32) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin));",
    );
  });

  it('should reject a MySQL JSON path index it cannot key', () => {
    expect(() => render('mysql', { entries: [{ json: 'kind', path: 'theme.color', type: String }] })).toThrow(
      "a MySQL index over the string JSON path 'theme.color' needs a charLength",
    );
    expect(() => render('mysql', { entries: [{ json: 'kind', path: 'isArchived', type: Boolean }] })).toThrow(
      "MySQL cannot index the boolean JSON path 'isArchived', which compares as JSON",
    );
  });

  /**
   * MySQL's multi-valued index, over the column itself where the array is the whole document -
   * which is what `$all` reads, and what its `JSON_CONTAINS(col, ?)` is matched against. Verified
   * live in `mysqlJsonArrayIndex.test.ts`, on the plan for the statement `find` builds.
   */
  it('should index a JSON array on MySQL', () => {
    expect(render('mysql', { entries: [{ json: 'tags', type: [String], charLength: 64 }] })).toBe(
      'CREATE INDEX `i` ON `t` ((CAST(`tags` AS CHAR(64) ARRAY)));',
    );
    expect(render('mysql', { entries: [{ json: 'kind', path: 'ids', type: [Number] }] })).toBe(
      "CREATE INDEX `i` ON `t` ((CAST(`kind`->'$.ids' AS SIGNED ARRAY)));",
    );
  });

  it('should reject a JSON array element type MySQL cannot cast to', () => {
    expect(() => render('mysql', { entries: [{ json: 'tags', type: [String] }] })).toThrow(
      'a multi-valued index over string elements needs a charLength',
    );
    expect(() => render('mysql', { entries: [{ json: 'tags', type: ['float'] }] })).toThrow(
      'MySQL has no array cast for float elements',
    );
    expect(() => render('mysql', { entries: [{ json: 'tags', type: [Boolean] }] })).toThrow(
      'MySQL has no array cast for Boolean elements',
    );
    expect(() => render('mysql', { entries: [{ json: 'tags', type: ['blob'] }] })).toThrow(
      'a multi-valued index over binary elements needs a charLength',
    );
  });

  it.each(['postgres', 'cockroachdb', 'mariadb', 'sqlite'] as const)(
    'should reject a multi-valued index on %s',
    (dialect) => {
      expect(() => render(dialect, { entries: [{ json: 'tags', type: [String], charLength: 64 }] })).toThrow(
        'does not support multi-valued indexes over a JSON array',
      );
    },
  );
});

/**
 * The statement itself, per dialect. It renders through `indexDdlFor` rather than through the
 * migrator that calls it: the generator adds nothing to a `CREATE INDEX`, so asserting it there
 * tested this module through a wrapper, and left the same SQL asserted twice in two files.
 */
describe('CREATE INDEX', () => {
  const pgDdl = indexDdlFor(new PostgresDialect());

  it('should generate CREATE INDEX statement', () => {
    const sql = pgDdl.getCreateIndexStatement('users', {
      name: 'users__email_idx',
      entries: [{ column: 'email' }],
      unique: true,
    });

    expect(sql).toBe('CREATE UNIQUE INDEX IF NOT EXISTS "users__email_idx" ON "users" ("email");');
  });

  it('should generate CREATE INDEX for HNSW vector index', () => {
    const sql = pgDdl.getCreateIndexStatement('articles', {
      name: 'articles_embedding_hnsw_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type: 'hnsw',
      distance: 'cosine',
    });
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "articles_embedding_hnsw_idx" ON "articles" USING hnsw ("embedding" vector_cosine_ops);',
    );
  });

  /** pgvector's default class is L2, which a search measuring the default cosine would never use. */
  it('should build an HNSW index with no distance for the default one', () => {
    const sql = pgDdl.getCreateIndexStatement('articles', {
      name: 'articles_embedding_hnsw_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type: 'hnsw',
    });
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "articles_embedding_hnsw_idx" ON "articles" USING hnsw ("embedding" vector_cosine_ops);',
    );
  });

  it('should generate CREATE INDEX for HNSW with tuning params', () => {
    const sql = pgDdl.getCreateIndexStatement('articles', {
      name: 'embedding_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type: 'hnsw',
      distance: 'l2',
      m: 16,
      efConstruction: 64,
    });
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "embedding_idx" ON "articles" USING hnsw ("embedding" vector_l2_ops) WITH (m = 16, ef_construction = 64);',
    );
  });

  it('should generate CREATE INDEX for IVFFlat', () => {
    const sql = pgDdl.getCreateIndexStatement('articles', {
      name: 'embedding_ivf_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type: 'ivfflat',
      distance: 'inner',
      lists: 100,
    });
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "embedding_ivf_idx" ON "articles" USING ivfflat ("embedding" vector_ip_ops) WITH (lists = 100);',
    );
  });

  it('should not emit operator classes or WITH params for non-Postgres dialects', () => {
    const ddl = indexDdlFor(new MySqlDialect());
    const sql = ddl.getCreateIndexStatement('articles', {
      name: 'title_idx',
      entries: [{ column: 'title' }],
      unique: false,
      type: 'btree',
      m: 16,
      efConstruction: 64,
    });
    // MySQL: no operator class, no WITH params - just USING
    expect(sql).toBe('CREATE INDEX `title_idx` ON `articles` (`title`) USING btree;');
  });

  // `USING fulltext` is a syntax error on both, and it is the index `MATCH ... AGAINST` needs, so
  // `$text` on the MySQL family had no way to work. Verified on MySQL 26.7 and MariaDB 12.3.
  it.each([
    ['mysql', new MySqlDialect(), ''],
    ['mariadb', new MariaDialect(), 'IF NOT EXISTS '],
  ] as const)('should emit CREATE FULLTEXT INDEX on %s', (_name, dialect, ifNotExists) => {
    const sql = indexDdlFor(dialect).getCreateIndexStatement('articles', {
      name: 'text_idx',
      entries: [{ column: 'title' }, { column: 'body' }],
      unique: false,
      type: 'fulltext',
    });
    expect(sql).toBe(`CREATE FULLTEXT INDEX ${ifNotExists}\`text_idx\` ON \`articles\` (\`title\`, \`body\`);`);
  });

  // MySQL 26.7 has `VECTOR` columns but no vector index: `USING hnsw` is a syntax error, and the inline
  // `VECTOR INDEX` form is MariaDB's.
  it.each(['hnsw', 'ivfflat', 'vector'] as const)('should reject a %s index on MySQL', (type) => {
    const ddl = indexDdlFor(new MySqlDialect());
    expect(() =>
      ddl.getCreateIndexStatement('articles', {
        name: 'embedding_idx',
        entries: [{ column: 'embedding' }],
        unique: false,
        type,
        distance: 'cosine',
      }),
    ).toThrow(`MySQL has no ${type} index (index "embedding_idx"). Vector search on MySQL needs HeatWave`);
  });

  // SQLite's CREATE INDEX grammar has no `USING` clause at all, so emitting one made every typed
  // index - vector or plain btree - a syntax error on SQLite, libSQL, Turso and D1.
  it.each(['hnsw', 'btree'] as const)('should drop the USING clause on SQLite for a %s index', (type) => {
    const ddl = indexDdlFor(new SqliteDialect());
    const sql = ddl.getCreateIndexStatement('articles', {
      name: 'embedding_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type,
      distance: 'cosine',
    });
    expect(sql).toBe('CREATE INDEX IF NOT EXISTS `embedding_idx` ON `articles` (`embedding`);');
  });

  describe('libSQL vector index', () => {
    const vectorIndex = (dialect: SqliteDialect, index: Partial<IndexSchema> = {}) =>
      indexDdlFor(dialect).getCreateIndexStatement('articles', {
        name: 'embedding_idx',
        entries: [{ column: 'embedding' }],
        unique: false,
        type: 'hnsw',
        ...index,
      });

    /** Any vector type, so an entity written for Postgres gets libSQL's own index. */
    it.each(['hnsw', 'ivfflat', 'vector'] as const)(
      'should build the DiskANN index of libSQL for a %s index',
      (type) => {
        expect(vectorIndex(new LibsqlDialect(), { type })).toBe(
          "CREATE INDEX IF NOT EXISTS `embedding_idx` ON `articles` (libsql_vector_idx(`embedding`, 'metric=cosine'));",
        );
      },
    );

    it('should name the metric, the neighbour count and the build-time candidate list it declares', () => {
      expect(vectorIndex(new TursoDialect(), { distance: 'l2', m: 8, efConstruction: 100 })).toBe(
        "CREATE INDEX IF NOT EXISTS `embedding_idx` ON `articles` (libsql_vector_idx(`embedding`, 'metric=l2', 'max_neighbors=8', 'insert_l=100'));",
      );
    });

    it('should refuse a metric libSQL cannot index', () => {
      expect(() => vectorIndex(new LibsqlDialect(), { distance: 'inner' })).toThrow(
        'does not support vector distance metric: inner (index "embedding_idx")',
      );
    });

    /** libSQL names its index's tables after it, unquoted, and fails with no word of why otherwise. */
    it('should refuse a name that is not a plain identifier', () => {
      expect(() => vectorIndex(new LibsqlDialect(), { name: 'embedding idx' })).toThrow(
        'libSQL names a vector index only by letters, digits and underscores, over one column (index "embedding idx")',
      );
    });

    it('should build a plain index where the engine has no vector index', () => {
      for (const dialect of [new TursoLocalDialect(), new SqliteDialect()]) {
        expect(vectorIndex(dialect)).toBe('CREATE INDEX IF NOT EXISTS `embedding_idx` ON `articles` (`embedding`);');
      }
    });
  });

  // pgvector's operator classes are named `{type}_{metric}_ops`, so an index on a narrower vector
  // column needs its own: `vector_cosine_ops` on a halfvec column is rejected outright.
  it.each([
    ['vector', 'vector_cosine_ops'],
    ['halfvec', 'halfvec_cosine_ops'],
    ['sparsevec', 'sparsevec_cosine_ops'],
  ] as const)('should name the %s operator class', (vectorType, opsClass) => {
    const sql = pgDdl.getCreateIndexStatement('articles', {
      name: 'embedding_idx',
      entries: [{ column: 'embedding' }],
      unique: false,
      type: 'hnsw',
      distance: 'cosine',
      vectorType,
    });
    expect(sql).toBe(`CREATE INDEX IF NOT EXISTS "embedding_idx" ON "articles" USING hnsw ("embedding" ${opsClass});`);
  });

  it.each([
    ['sparsevec', 'cosine', 'sparsevec_cosine_ops'],
    ['vector', 'l1', 'vector_l1_ops'],
  ] as const)('should reject an ivfflat index on %s/%s', (vectorType, distance, opsClass) => {
    expect(() =>
      pgDdl.getCreateIndexStatement('articles', {
        name: 'embedding_idx',
        entries: [{ column: 'embedding' }],
        unique: false,
        type: 'ivfflat',
        distance,
        vectorType,
      }),
    ).toThrow(`ivfflat has no ${opsClass} operator class`);
  });

  /**
   * The index features that some engines have and others reject outright, each verified against a
   * live server: what a dialect cannot express is refused rather than emitted, since every one of
   * these is a hard error at the server rather than a slower plan.
   */

  it('should emit a partial index predicate on SQLite', () => {
    const ddl = indexDdlFor(new SqliteDialect());
    const sql = ddl.getCreateIndexStatement('users', {
      name: 'live_email_idx',
      entries: [{ column: 'email' }],
      unique: true,
      where: '`deletedAt` IS NULL',
    });
    expect(sql).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS `live_email_idx` ON `users` (`email`) WHERE `deletedAt` IS NULL;',
    );
  });

  // Silently widening a partial unique index changes which rows the database rejects, so the MySQL
  // family refuses the predicate rather than dropping it.
  it('should reject a partial index on MySQL', () => {
    const ddl = indexDdlFor(new MySqlDialect());
    expect(() =>
      ddl.getCreateIndexStatement('users', {
        name: 'live_email_idx',
        entries: [{ column: 'email' }],
        unique: true,
        where: '`deletedAt` IS NULL',
      }),
    ).toThrow('MySQL does not support partial indexes (index "live_email_idx"');
  });

  it('should not add an operator class to a CockroachDB index with a non-vector type', () => {
    const ddl = indexDdlFor(new CockroachDialect());
    const sql = ddl.getCreateIndexStatement('articles', {
      name: 'articles_name_idx',
      entries: [{ column: 'name' }],
      unique: false,
      type: 'btree',
    });
    expect(sql).toBe('CREATE INDEX IF NOT EXISTS "articles_name_idx" ON "articles" USING btree ("name");');
  });

  it('should throw for a CockroachDB vector index with an unsupported distance metric, not silently drop the opclass', () => {
    const ddl = indexDdlFor(new CockroachDialect());
    expect(() =>
      ddl.getCreateIndexStatement('articles', {
        name: 'articles_embedding_idx',
        entries: [{ column: 'embedding' }],
        unique: false,
        type: 'vector',
        distance: 'l1',
      }),
    ).toThrow('CockroachDB does not support vector distance metric: l1');
  });

  it('should not resolve an operator class via the prototype chain for an unvalidated distance value', () => {
    const ddl = indexDdlFor(new CockroachDialect());
    expect(() =>
      ddl.getCreateIndexStatement('articles', {
        name: 'articles_embedding_idx',
        entries: [{ column: 'embedding' }],
        unique: false,
        type: 'vector',
        // @ts-expect-error: an inherited property, which a plain lookup would take for a metric
        distance: 'toString',
      }),
    ).toThrow('CockroachDB does not support vector distance metric: toString');
  });

  /**
   * `CREATE VECTOR INDEX ... ON t (col)` is MariaDB's own statement (11.7+, verified on 12.3), and the
   * one that lets `autoSync` add an index to a table that exists, which the inline form cannot.
   */
});
