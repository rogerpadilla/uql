import { describe, expect, it } from 'vitest';
import { CockroachDialect } from '../cockroachdb/cockroachDialect.js';
import type { AbstractDialect } from '../dialect/abstractDialect.js';
import { MariaDialect } from '../mariadb/mariaDialect.js';
import { MongoDialect } from '../mongodb/mongoDialect.js';
import { MySqlDialect } from '../mysql/mysqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { type ColumnFamily, COLUMN_TYPES } from '../type/index.js';
import { sql } from '../util/sql.js';
import {
  engineType,
  areTypesEqual,
  canonicalToColumnType,
  canonicalToSql,
  canonicalToTypeScript,
  fieldOptionsToCanonical,
  isBreakingTypeChange,
  sqlToCanonical,
} from './canonicalType.js';
import type { CanonicalType, TypeCategory } from './types.js';

describe('sqlToCanonical with parameters it cannot read', () => {
  it('should keep the category and drop what is not a number', () => {
    expect(sqlToCanonical('DECIMAL(x,y)')).toEqual({ category: 'decimal' });
    expect(sqlToCanonical('VECTOR(n)')).toEqual({ category: 'vector' });
  });
});

/**
 * The family each canonical category belongs to, stated here: `sqlToCanonical` ships only with
 * migrations while `columnFamily` is in every bundle, so the test below pins that they agree.
 */
const CATEGORY_FAMILY = {
  integer: 'numeric',
  float: 'numeric',
  decimal: 'numeric',
  string: 'string',
  uuid: 'string',
  boolean: 'boolean',
  date: 'date',
  time: 'date',
  timestamp: 'date',
  json: 'json',
  blob: 'blob',
  vector: 'vector',
  halfvec: 'vector',
  sparsevec: 'vector',
} as const satisfies Record<TypeCategory, ColumnFamily>;

it('should classify every column type the same way canonical categories do', () => {
  for (const [family, columnTypes] of Object.entries(COLUMN_TYPES)) {
    for (const columnType of columnTypes) {
      const category = sqlToCanonical(columnType).category;
      expect([columnType, CATEGORY_FAMILY[category]]).toEqual([columnType, family]);
    }
  }
});

const pg = new PostgresDialect();
const cockroach = new CockroachDialect();
const mysql = new MySqlDialect();
const maria = new MariaDialect();
const sqlite = new SqliteDialect();
const mongo = new MongoDialect();

describe('canonicalType', () => {
  describe('sqlToCanonical', () => {
    it('should parse integer types', () => {
      expect(sqlToCanonical('INT')).toEqual({ category: 'integer' });
      expect(sqlToCanonical('integer')).toEqual({ category: 'integer' });
      expect(sqlToCanonical('BIGINT')).toEqual({ category: 'integer', size: 'big' });
      expect(sqlToCanonical('smallint')).toEqual({ category: 'integer', size: 'small' });
      expect(sqlToCanonical('tinyint')).toEqual({ category: 'integer', size: 'tiny' });
      expect(sqlToCanonical('smallserial')).toEqual({ category: 'integer', size: 'small' });
    });

    it('should parse string types with length', () => {
      expect(sqlToCanonical('VARCHAR(255)')).toEqual({ category: 'string', length: 255 });
      expect(sqlToCanonical('char(10)')).toEqual({ category: 'string', length: 10 });
      expect(sqlToCanonical('TEXT')).toEqual({ category: 'string', size: 'small' });
    });

    it('should parse decimal types with precision and scale', () => {
      expect(sqlToCanonical('DECIMAL(10, 2)')).toEqual({ category: 'decimal', precision: 10, scale: 2 });
      expect(sqlToCanonical('numeric(5)')).toEqual({ category: 'decimal', precision: 5 });
    });

    it('should parse float types', () => {
      expect(sqlToCanonical('FLOAT')).toEqual({ category: 'float' });
      expect(sqlToCanonical('DOUBLE')).toEqual({ category: 'float', size: 'big' });
      expect(sqlToCanonical('real')).toEqual({ category: 'float' });
    });

    it('should parse boolean types', () => {
      expect(sqlToCanonical('BOOLEAN')).toEqual({ category: 'boolean' });
      expect(sqlToCanonical('bool')).toEqual({ category: 'boolean' });
    });

    it('should parse date/time types', () => {
      expect(sqlToCanonical('DATE')).toEqual({ category: 'date' });
      expect(sqlToCanonical('TIME')).toEqual({ category: 'time' });
      expect(sqlToCanonical('TIMESTAMP')).toEqual({ category: 'timestamp' });
      expect(sqlToCanonical('timestamptz')).toEqual({ category: 'timestamp', withTimezone: true });
      expect(sqlToCanonical('datetime')).toEqual({ category: 'timestamp' });
    });

    it('should parse JSON types', () => {
      expect(sqlToCanonical('JSON')).toEqual({ category: 'json' });
      expect(sqlToCanonical('JSONB')).toEqual({ category: 'json' });
    });

    it('should parse UUID types', () => {
      expect(sqlToCanonical('UUID')).toEqual({ category: 'uuid' });
    });

    it('should parse blob types', () => {
      expect(sqlToCanonical('BLOB')).toEqual({ category: 'blob' });
      expect(sqlToCanonical('bytea')).toEqual({ category: 'blob' });
    });

    it('should parse vector types', () => {
      expect(sqlToCanonical('VECTOR(1536)')).toEqual({ category: 'vector', length: 1536 });
      expect(sqlToCanonical('HALFVEC(1536)')).toEqual({ category: 'halfvec', length: 1536 });
      expect(sqlToCanonical('SPARSEVEC(4000)')).toEqual({ category: 'sparsevec', length: 4000 });
    });

    it('should handle unknown types as raw', () => {
      const result = sqlToCanonical('CUSTOM_TYPE');
      expect(result.raw).toBe('CUSTOM_TYPE');
    });

    /** Extension types (citext, hstore, geometry, ...) parse cleanly but map to nothing canonical. */
    it('should keep an unmapped extension type as raw', () => {
      expect(sqlToCanonical('citext')).toEqual({ category: 'string', raw: 'citext' });
      expect(sqlToCanonical('geometry(point)')).toEqual({ category: 'string', raw: 'geometry(point)' });
    });

    it('should read a vector type an extension keeps in its own schema as a vector, rendered as written', () => {
      expect(sqlToCanonical('pdb.vector(512)')).toEqual({ category: 'vector', length: 512, raw: 'pdb.vector(512)' });
      expect(sqlToCanonical('public.mood')).toEqual({ category: 'string', raw: 'public.mood' });
    });

    it('should read the type of a column SQLite was given none for as a string, with nothing to render', () => {
      expect(sqlToCanonical('')).toEqual({ category: 'string', raw: undefined });
    });

    it('should detect UNSIGNED modifier', () => {
      const result = sqlToCanonical('INT UNSIGNED');
      expect(result.unsigned).toBe(true);
    });
  });

  describe('canonicalToSql', () => {
    it('should convert integer to SQL for postgres', () => {
      expect(canonicalToSql({ category: 'integer' }, pg)).toBe('INTEGER');
      expect(canonicalToSql({ category: 'integer', size: 'big' }, pg)).toBe('BIGINT');
    });

    it('should convert string to SQL for mysql', () => {
      expect(canonicalToSql({ category: 'string', length: 100 }, mysql)).toBe('VARCHAR(100)');
      expect(canonicalToSql({ category: 'string' }, mysql)).toBe('VARCHAR(255)');
    });

    it('should convert decimal to SQL with precision', () => {
      expect(canonicalToSql({ category: 'decimal', precision: 10, scale: 2 }, pg)).toBe('NUMERIC(10, 2)');
    });

    it('should convert timestamp with timezone for postgres', () => {
      expect(canonicalToSql({ category: 'timestamp', withTimezone: true }, pg)).toBe('TIMESTAMPTZ');
    });

    it('should store a Date field as an instant to the millisecond where the engine has one, and as its own timestamp elsewhere', () => {
      const date = fieldOptionsToCanonical({ type: Date });
      expect(canonicalToSql(date, pg)).toBe('TIMESTAMPTZ(3)');
      expect(canonicalToSql(date, cockroach)).toBe('TIMESTAMPTZ(3)');
      expect(canonicalToSql(date, mysql)).toBe('DATETIME(3)');
      expect(canonicalToSql(date, sqlite)).toBe('TEXT');
    });

    it('should keep a declared timestamp without time zone', () => {
      expect(canonicalToSql(fieldOptionsToCanonical({ type: Date, columnType: 'timestamp' }), pg)).toBe('TIMESTAMP(3)');
    });

    it('should handle raw types', () => {
      expect(canonicalToSql({ category: 'string', raw: 'CUSTOM' }, pg)).toBe('CUSTOM');
    });

    it('should add UNSIGNED for mysql integers', () => {
      expect(canonicalToSql({ category: 'integer', unsigned: true }, mysql)).toBe('INT UNSIGNED');
    });

    it('should convert vector types with dimensions for postgres', () => {
      expect(canonicalToSql({ category: 'vector', length: 768 }, pg)).toBe('VECTOR(768)');
      expect(canonicalToSql({ category: 'halfvec', length: 1536 }, pg)).toBe('HALFVEC(1536)');
      expect(canonicalToSql({ category: 'sparsevec', length: 4000 }, pg)).toBe('SPARSEVEC(4000)');
    });

    it('should fall back halfvec/sparsevec to VECTOR for mariadb', () => {
      expect(canonicalToSql({ category: 'vector', length: 768 }, maria)).toBe('VECTOR(768)');
      expect(canonicalToSql({ category: 'halfvec', length: 1536 }, maria)).toBe('VECTOR(1536)');
      expect(canonicalToSql({ category: 'sparsevec', length: 4000 }, maria)).toBe('VECTOR(4000)');
    });

    it('should store a SQLite vector as the packed F32_BLOB libSQL names, and read it back as one', () => {
      expect(canonicalToSql({ category: 'vector', length: 3 }, sqlite)).toBe('F32_BLOB(3)');
      expect(sqlToCanonical('F32_BLOB(3)')).toEqual({ category: 'vector', length: 3 });
    });

    it('should fall back halfvec/sparsevec to VECTOR for cockroachdb (no native HALFVEC/SPARSEVEC)', () => {
      // Verified live: `CREATE TABLE t (v HALFVEC(3))` is a syntax error on CockroachDB.
      expect(canonicalToSql({ category: 'vector', length: 768 }, cockroach)).toBe('VECTOR(768)');
      expect(canonicalToSql({ category: 'halfvec', length: 1536 }, cockroach)).toBe('VECTOR(1536)');
      expect(canonicalToSql({ category: 'sparsevec', length: 4000 }, cockroach)).toBe('VECTOR(4000)');
    });
  });

  describe('canonicalToTypeScript', () => {
    it('should convert to TypeScript types', () => {
      expect(canonicalToTypeScript({ category: 'integer' })).toBe('number');
      expect(canonicalToTypeScript({ category: 'string' })).toBe('string');
      expect(canonicalToTypeScript({ category: 'boolean' })).toBe('boolean');
      expect(canonicalToTypeScript({ category: 'timestamp' })).toBe('Date');
      expect(canonicalToTypeScript({ category: 'json' })).toBe('unknown');
      expect(canonicalToTypeScript({ category: 'uuid' })).toBe('string');
      expect(canonicalToTypeScript({ category: 'blob' })).toBe('Uint8Array');
      expect(canonicalToTypeScript({ category: 'vector' })).toBe('number[]');
      expect(canonicalToTypeScript({ category: 'halfvec' })).toBe('number[]');
      expect(canonicalToTypeScript({ category: 'sparsevec' })).toBe('number[]');
    });
  });

  describe('fieldOptionsToCanonical', () => {
    it('should use explicit columnType', () => {
      const result = fieldOptionsToCanonical({ columnType: 'varchar', length: 100 });
      expect(result.category).toBe('string');
      expect(result.length).toBe(100);
    });

    // `type` and `columnType` are two ways to name one SQL type, so a bound stated beside either has
    // to be read the same way; each door used to drop a different one.
    it('should read a bound the same way whichever option named the type', () => {
      expect(fieldOptionsToCanonical({ type: 'varchar', length: 50 }).length).toBe(50);
      expect(fieldOptionsToCanonical({ type: String, columnType: 'varchar', length: 50 }).length).toBe(50);
      expect(fieldOptionsToCanonical({ type: 'vector', dimensions: 3 }).length).toBe(3);
      expect(fieldOptionsToCanonical({ type: String, columnType: 'vector', dimensions: 3 }).length).toBe(3);
      expect(fieldOptionsToCanonical({ type: 'decimal', precision: 10, scale: 2 })).toMatchObject({
        precision: 10,
        scale: 2,
      });
    });

    // An engine's own type: rendered verbatim, so nothing downstream translates it.
    it('should carry an engine type a `sql` column type names', () => {
      expect(fieldOptionsToCanonical({ type: String, columnType: sql`tsvector` })).toEqual({
        category: 'string',
        raw: 'tsvector',
      });
    });

    it('should infer from TypeScript type', () => {
      expect(fieldOptionsToCanonical({ type: String })).toEqual({ category: 'string', length: undefined });
      expect(fieldOptionsToCanonical({ type: Number })).toEqual({ category: 'integer', size: 'big' });
      expect(fieldOptionsToCanonical({ type: Boolean })).toEqual({ category: 'boolean' });
      expect(fieldOptionsToCanonical({ type: Date })).toEqual({
        category: 'timestamp',
        withTimezone: true,
        precision: 3,
      });
      expect(fieldOptionsToCanonical({ type: BigInt })).toEqual({ category: 'integer', size: 'big' });
    });

    it('should detect decimal from precision/scale', () => {
      const result = fieldOptionsToCanonical({ type: Number, precision: 10, scale: 2 });
      expect(result.category).toBe('decimal');
    });

    it('should handle new type aliases via type', () => {
      expect(fieldOptionsToCanonical({ type: 'integer' }).category).toBe('integer');
      expect(fieldOptionsToCanonical({ type: 'tinyint' })).toEqual({ category: 'integer', size: 'tiny' });
      expect(fieldOptionsToCanonical({ type: 'bool' }).category).toBe('boolean');
      expect(fieldOptionsToCanonical({ type: 'datetime' }).category).toBe('timestamp');
      expect(sqlToCanonical('smallserial')).toEqual({ category: 'integer', size: 'small' });
    });

    it('should handle new type aliases via columnType', () => {
      expect(fieldOptionsToCanonical({ columnType: 'integer' }).category).toBe('integer');
      expect(fieldOptionsToCanonical({ columnType: 'tinyint' })).toEqual({ category: 'integer', size: 'tiny' });
      expect(fieldOptionsToCanonical({ columnType: 'bool' }).category).toBe('boolean');
      expect(fieldOptionsToCanonical({ columnType: 'datetime' }).category).toBe('timestamp');
    });

    it('should default to string', () => {
      expect(fieldOptionsToCanonical({}).category).toBe('string');
    });
  });

  describe('areTypesEqual', () => {
    it('should return true for identical types', () => {
      const type1: CanonicalType = { category: 'integer' };
      const type2: CanonicalType = { category: 'integer' };
      expect(areTypesEqual(type1, type2)).toBe(true);
    });

    it('should return false for different categories', () => {
      const type1: CanonicalType = { category: 'integer' };
      const type2: CanonicalType = { category: 'string' };
      expect(areTypesEqual(type1, type2)).toBe(false);
    });

    it.each([
      ['pdb.vector(512)', 'pdb.vector(768)'],
      ['pdb.vector(512)', 'vector(512)'],
      ['tsvector', 'citext'],
      ['citext', 'varchar'],
      ['geometry(Point,4326)', 'geometry(Point,3857)'],
      ['integer[]', 'bigint[]'],
      ['sales.mood', 'support.mood'],
      ["enum('Draft')", "enum('draft')"],
      ['Mood', '"Mood"'],
    ])('should tell %s from %s', (one, other) => {
      expect(areTypesEqual(sqlToCanonical(one), sqlToCanonical(other))).toBe(false);
      expect(isBreakingTypeChange(sqlToCanonical(one), sqlToCanonical(other))).toBe(true);
    });

    /** As a declaration spells it, and as an engine prints it back. */
    it.each([
      ['TSVECTOR', 'tsvector'],
      ['geometry(Point, 4326)', 'geometry(Point,4326)'],
      ['int[]', 'integer[]'],
      ['varchar(20)[]', 'character varying(20)[]'],
      ['public.mood', 'mood'],
      ['Mood', 'mood'],
      ['"mood"', 'mood'],
      ["ENUM('Draft', 'sent')", "enum('Draft','sent')"],
    ])('should read %s and %s as one type', (declared, printed) => {
      expect(areTypesEqual(sqlToCanonical(declared), sqlToCanonical(printed))).toBe(true);
    });

    it('should compare string lengths', () => {
      expect(areTypesEqual({ category: 'string', length: 100 }, { category: 'string', length: 100 })).toBe(true);
      expect(areTypesEqual({ category: 'string', length: 100 }, { category: 'string', length: 200 })).toBe(false);
    });

    it('should not guess an engine default for an unstated length', () => {
      // `VARCHAR` is 255 on MySQL and `TEXT` on Postgres, so assuming either was blind to a real
      // difference on the other. `DiffOptions.normalizeType` settles it through the engine instead.
      expect(areTypesEqual({ category: 'string' }, { category: 'string', length: 255 })).toBe(false);
      expect(areTypesEqual({ category: 'decimal' }, { category: 'decimal', precision: 10, scale: 2 })).toBe(false);
    });

    it('should compare decimal precision and scale', () => {
      expect(
        areTypesEqual(
          { category: 'decimal', precision: 10, scale: 2 },
          { category: 'decimal', precision: 10, scale: 2 },
        ),
      ).toBe(true);
      expect(
        areTypesEqual(
          { category: 'decimal', precision: 10, scale: 2 },
          { category: 'decimal', precision: 10, scale: 4 },
        ),
      ).toBe(false);
    });

    it('should compare timezone for timestamps', () => {
      expect(
        areTypesEqual({ category: 'timestamp', withTimezone: true }, { category: 'timestamp', withTimezone: true }),
      ).toBe(true);
      expect(areTypesEqual({ category: 'timestamp', withTimezone: true }, { category: 'timestamp' })).toBe(false);
    });

    it('should compare unsigned flag', () => {
      expect(areTypesEqual({ category: 'integer', unsigned: true }, { category: 'integer', unsigned: true })).toBe(
        true,
      );
      expect(areTypesEqual({ category: 'integer', unsigned: true }, { category: 'integer' })).toBe(false);
    });

    it('should compare size variants', () => {
      expect(areTypesEqual({ category: 'integer', size: 'big' }, { category: 'integer', size: 'big' })).toBe(true);
      expect(areTypesEqual({ category: 'integer', size: 'big' }, { category: 'integer', size: 'small' })).toBe(false);
    });
  });

  describe('isBreakingTypeChange', () => {
    it('should detect category change as breaking', () => {
      expect(isBreakingTypeChange({ category: 'integer' }, { category: 'string' })).toBe(true);
    });

    it('should detect size reduction as breaking', () => {
      expect(isBreakingTypeChange({ category: 'integer', size: 'big' }, { category: 'integer', size: 'small' })).toBe(
        true,
      );
    });

    it('should not flag size increase as breaking', () => {
      expect(isBreakingTypeChange({ category: 'integer', size: 'small' }, { category: 'integer', size: 'big' })).toBe(
        false,
      );
    });

    it('should detect string length reduction as breaking', () => {
      expect(isBreakingTypeChange({ category: 'string', length: 255 }, { category: 'string', length: 100 })).toBe(true);
    });

    it('should detect precision reduction as breaking', () => {
      expect(isBreakingTypeChange({ category: 'decimal', precision: 10 }, { category: 'decimal', precision: 5 })).toBe(
        true,
      );
    });

    it('should detect scale reduction as breaking', () => {
      expect(isBreakingTypeChange({ category: 'decimal', scale: 4 }, { category: 'decimal', scale: 2 })).toBe(true);
    });

    it('should treat a bound stated for the first time as narrowing, since none means unbounded', () => {
      expect(isBreakingTypeChange({ category: 'string' }, { category: 'string', length: 50 })).toBe(true);
      expect(isBreakingTypeChange({ category: 'decimal' }, { category: 'decimal', precision: 5, scale: 2 })).toBe(true);
    });

    it('should keep a bound dropped as widening', () => {
      expect(isBreakingTypeChange({ category: 'string', length: 50 }, { category: 'string' })).toBe(false);
      expect(isBreakingTypeChange({ category: 'decimal', precision: 5 }, { category: 'decimal' })).toBe(false);
    });

    it('should detect a signedness flip as breaking, in either direction', () => {
      expect(isBreakingTypeChange({ category: 'integer', unsigned: true }, { category: 'integer' })).toBe(true);
      expect(isBreakingTypeChange({ category: 'integer' }, { category: 'integer', unsigned: true })).toBe(true);
    });

    it('should detect a dropped timezone as breaking, and keep adding one safe', () => {
      expect(isBreakingTypeChange({ category: 'timestamp', withTimezone: true }, { category: 'timestamp' })).toBe(true);
      expect(isBreakingTypeChange({ category: 'timestamp' }, { category: 'timestamp', withTimezone: true })).toBe(
        false,
      );
    });
  });

  describe('canonicalToColumnType', () => {
    it('should convert to UQL ColumnType', () => {
      expect(canonicalToColumnType({ category: 'integer' })).toBe('int');
      expect(canonicalToColumnType({ category: 'integer', size: 'big' })).toBe('bigint');
      expect(canonicalToColumnType({ category: 'integer', size: 'small' })).toBe('smallint');
      expect(canonicalToColumnType({ category: 'float' })).toBe('float');
      expect(canonicalToColumnType({ category: 'float', size: 'big' })).toBe('double');
      expect(canonicalToColumnType({ category: 'decimal' })).toBe('decimal');
      expect(canonicalToColumnType({ category: 'string', length: 100 })).toBe('varchar');
      expect(canonicalToColumnType({ category: 'string' })).toBe('text');
      expect(canonicalToColumnType({ category: 'boolean' })).toBe('boolean');
      expect(canonicalToColumnType({ category: 'date' })).toBe('date');
      expect(canonicalToColumnType({ category: 'time' })).toBe('time');
      expect(canonicalToColumnType({ category: 'timestamp' })).toBe('timestamp');
      expect(canonicalToColumnType({ category: 'timestamp', withTimezone: true })).toBe('timestamptz');
      expect(canonicalToColumnType({ category: 'json' })).toBe('jsonb');
      expect(canonicalToColumnType({ category: 'uuid' })).toBe('uuid');
      expect(canonicalToColumnType({ category: 'blob' })).toBe('bytea');
      expect(canonicalToColumnType({ category: 'vector' })).toBe('vector');
      expect(canonicalToColumnType({ category: 'halfvec' })).toBe('halfvec');
      expect(canonicalToColumnType({ category: 'sparsevec' })).toBe('sparsevec');
    });
  });

  describe('canonicalToSql edge cases', () => {
    // BSON names, from MongoDB's own row of the type table, though every caller of `canonicalToSql` is
    // SQL-only: MongoDB migrates through `MongoSchemaGenerator`.
    it('should format string for mongodb dialect', () => {
      expect(canonicalToSql({ category: 'string', length: 100 }, mongo)).toBe('string(100)');
      expect(canonicalToSql({ category: 'string' }, mongo)).toBe('TEXT');
    });

    it('should format string with size variants for mysql', () => {
      expect(canonicalToSql({ category: 'string', size: 'tiny' }, mysql)).toBe('TINYTEXT');
      expect(canonicalToSql({ category: 'string', size: 'small' }, mysql)).toBe('TEXT');
      expect(canonicalToSql({ category: 'string', size: 'medium' }, mysql)).toBe('MEDIUMTEXT');
      expect(canonicalToSql({ category: 'string', size: 'big' }, mysql)).toBe('LONGTEXT');
    });

    it('should format string for sqlite', () => {
      expect(canonicalToSql({ category: 'string', length: 100 }, sqlite)).toBe('TEXT');
    });

    it('should format string without length for postgres', () => {
      expect(canonicalToSql({ category: 'string' }, pg)).toBe('TEXT');
    });

    it('should format decimal without precision for postgres', () => {
      expect(canonicalToSql({ category: 'decimal' }, pg)).toBe('NUMERIC');
    });

    it('should format decimal with precision only', () => {
      expect(canonicalToSql({ category: 'decimal', precision: 8 }, pg)).toBe('NUMERIC(8)');
    });

    it('should format integer with size for mysql', () => {
      expect(canonicalToSql({ category: 'integer', size: 'tiny' }, mysql)).toBe('TINYINT');
      expect(canonicalToSql({ category: 'integer', size: 'medium' }, mysql)).toBe('MEDIUMINT');
    });
  });
});

describe('engineType', () => {
  /** A vector column is `F32_BLOB` on the SQLite family, so a `TEXT` one is drift there as everywhere. */
  it.each([new SqliteDialect(), new PostgresDialect()])(
    'should keep a vector apart from text on $dialectName',
    (dialect) => {
      const stored = engineType(dialect);
      expect(areTypesEqual(stored({ category: 'vector', length: 3 }), stored(sqlToCanonical('TEXT')))).toBe(false);
    },
  );
});

describe('timestamp precision', () => {
  it('should read it wherever an engine prints it', () => {
    expect(sqlToCanonical('DATETIME(3)')).toEqual({ category: 'timestamp', precision: 3 });
    expect(sqlToCanonical('timestamp(3) with time zone')).toEqual({
      category: 'timestamp',
      withTimezone: true,
      precision: 3,
    });
  });

  it('should render a stated one where the engine takes one', () => {
    expect(canonicalToSql({ category: 'timestamp', precision: 0 }, mysql)).toBe('DATETIME(0)');
    expect(canonicalToSql({ category: 'timestamp', withTimezone: true, precision: 3 }, pg)).toBe('TIMESTAMPTZ(3)');
    expect(canonicalToSql({ category: 'timestamp', precision: 3 }, sqlite)).toBe('TEXT');
  });

  it('should take a Date field’s own', () => {
    expect(canonicalToSql(fieldOptionsToCanonical({ type: Date, precision: 6 }), mysql)).toBe('DATETIME(6)');
  });

  /**
   * uql's unstated one is 3 on every engine, a `Date`'s milliseconds; Postgres's own unstated one is 6, so
   * a column created before holds more than a `Date` reads and differs, which is the migration to 3.
   */
  it('should compare a Date field against the column the engine reports', () => {
    const date = fieldOptionsToCanonical({ type: Date });
    const same = (dialect: AbstractDialect, stored: CanonicalType) =>
      areTypesEqual(engineType(dialect)(date), engineType(dialect)(stored));
    expect(same(pg, sqlToCanonical('timestamp(3) with time zone'))).toBe(true);
    expect(same(pg, sqlToCanonical('timestamp with time zone'))).toBe(false);
    expect(same(pg, sqlToCanonical('timestamp with time zone', { precision: 6 }))).toBe(false);
    expect(same(mysql, sqlToCanonical('DATETIME(3)'))).toBe(true);
    expect(same(mysql, sqlToCanonical('DATETIME', { precision: 0 }))).toBe(false);
  });

  /** A `sql` type is the SQL itself, so it keeps the engine's own digits and compares as the column reports them. */
  it("should leave a raw timestamp type the engine's own precision", () => {
    const declared = fieldOptionsToCanonical({ type: Date, columnType: sql`TIMESTAMP` });
    const stored = sqlToCanonical('timestamp without time zone', { precision: 6 });

    expect(canonicalToSql(declared, pg)).toBe('TIMESTAMP');
    expect(areTypesEqual(engineType(pg)(declared), engineType(pg)(stored))).toBe(true);
  });
});
