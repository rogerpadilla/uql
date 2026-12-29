import { describe, expect, it } from 'vitest';
import { CockroachDialect } from '../cockroachdb/cockroachDialect.js';
import { D1SqliteDialect } from '../d1/d1SqliteDialect.js';
import { Entity, f, Field, getMeta, ManyToOne, OneToMany } from '../entity/index.js';
import { LibsqlDialect } from '../libsql/libsqlDialect.js';
import { MariaDialect } from '../mariadb/mariaDialect.js';
import { MsSqlDialect } from '../mssql/mssqlDialect.js';
import { MySqlDialect } from '../mysql/mysqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { VectorChunk, VectorDoc, VectorItem } from '../test/index.js';
import { TursoDialect } from '../turso/tursoDialect.js';
import { TursoLocalDialect } from '../turso/tursoLocalDialect.js';
import type { Query, AbstractType, VectorDistance } from '../type/index.js';
import type { AbstractSqlDialect } from './abstractSqlDialect.js';
import { encodeFloat32s, parseVectorLiteral, toSparsevecLiteral } from './vectorCast.js';

/** A per-field default metric, which a query without `$distance` inherits. */
@Entity({ name: 'L2Item' })
class L2Item {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.column('vector').nullable().distance('l2')) vec!: number[] | null;
}

/** A field with no metric of its own, whose index names one: an index only serves the metric it was built for. */
@Entity({
  name: 'L2IndexedItem',
  indexes: (l2IndexedItem, index) => [index([l2IndexedItem.vec], { type: 'hnsw', distance: 'l2' })],
})
class L2IndexedItem {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.column('vector').nullable()) vec!: number[] | null;
}

/** A vector column named like the one of the item it joins, which only its table alias tells apart. */
@Entity({ name: 'VectorNote' })
class VectorNote {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.vector(3).nullable()) vec!: number[] | null;
  @Field(f.references(() => VectorItem).nullable()) itemId?: number | null;
  @ManyToOne(() => VectorItem, { references: (note) => note.itemId }) item?: VectorItem;
}

/**
 * Every dialect's vector search side by side: the metrics it has and the expression each compiles to,
 * the query shapes around them being identical. Each mapping was verified against a live engine, since
 * a wrong function name only surfaces at run time.
 */
type Engine = {
  name: string;
  dialect: AbstractSqlDialect;
  distance: (metric: VectorDistance, placeholder: string, column: string) => string;
  supported: VectorDistance[];
  unsupported: VectorDistance[];
  /** What `[1, 2, 3]` binds as, where the engine takes bytes rather than the `[1,2,3]` text. */
  bound?: unknown;
  /** The filter a read ranked through a vector index gains, where the engine reads that index as a table. */
  nearest?: (table: string) => string;
};

const TOP_K = (table: string) => ` WHERE \`${table}\`.rowid IN (SELECT id FROM vector_top_k(?, ?, ?))`;

const PACKED = encodeFloat32s([1, 2, 3]);

const PG_OPS: Partial<Record<VectorDistance, string>> = { cosine: '<=>', l2: '<->', inner: '<#>', l1: '<+>' };
const MARIA_FNS: Partial<Record<VectorDistance, string>> = {
  cosine: 'VEC_DISTANCE_COSINE',
  l2: 'VEC_DISTANCE_EUCLIDEAN',
};
const SQLITE_VEC_FNS: Partial<Record<VectorDistance, string>> = {
  cosine: 'vec_distance_cosine',
  l2: 'vec_distance_L2',
  l1: 'vec_distance_L1',
};
const MSSQL_METRICS: Partial<Record<VectorDistance, string>> = { cosine: 'cosine', l2: 'euclidean', inner: 'dot' };
const LIBSQL_FNS: Partial<Record<VectorDistance, string>> = {
  cosine: 'vector_distance_cos',
  l2: 'vector_distance_l2',
  inner: 'vector_distance_dot',
};

const engines: Engine[] = [
  {
    name: 'PostgresDialect',
    dialect: new PostgresDialect(),
    distance: (metric, ph, col) => `${col} ${PG_OPS[metric]} ${ph}::vector`,
    supported: ['cosine', 'l2', 'inner', 'l1'],
    unsupported: [],
  },
  {
    name: 'CockroachDialect',
    dialect: new CockroachDialect(),
    distance: (metric, ph, col) => `${col} ${PG_OPS[metric]} ${ph}::vector`,
    supported: ['cosine', 'l2', 'inner'],
    // Not implemented upstream: `<+>`/`vector_l1_ops` throw "operator class is not supported".
    unsupported: ['l1'],
  },
  {
    name: 'MariaDialect',
    bound: PACKED,
    dialect: new MariaDialect({}),
    // A `VECTOR` column takes a packed float32 blob, which binds as it is.
    distance: (metric, ph, col) => `${MARIA_FNS[metric]}(${col}, ${ph})`,
    supported: ['cosine', 'l2'],
    unsupported: ['inner', 'l1'],
  },
  {
    name: 'SqliteDialect (sqlite-vec)',
    bound: PACKED,
    dialect: new SqliteDialect(),
    distance: (metric, ph, col) => `${SQLITE_VEC_FNS[metric]}(${col}, ${ph})`,
    supported: ['cosine', 'l2', 'l1'],
    unsupported: ['inner'],
  },
  {
    name: 'LibsqlDialect',
    bound: PACKED,
    nearest: TOP_K,
    dialect: new LibsqlDialect(),
    distance: (metric, ph, col) => `${LIBSQL_FNS[metric]}(${col}, ${ph})`,
    supported: ['cosine', 'l2'],
    unsupported: ['inner', 'l1'],
  },
  {
    name: 'TursoDialect',
    bound: PACKED,
    nearest: TOP_K,
    dialect: new TursoDialect(),
    distance: (metric, ph, col) => `${LIBSQL_FNS[metric]}(${col}, ${ph})`,
    // A Turso Cloud database runs libSQL unless it was created as `tursodb`, and libSQL has no dot product.
    supported: ['cosine', 'l2'],
    unsupported: ['inner', 'l1'],
  },
  {
    name: 'TursoLocalDialect',
    bound: PACKED,
    dialect: new TursoLocalDialect(),
    distance: (metric, ph, col) => `${LIBSQL_FNS[metric]}(${col}, ${ph})`,
    // The embedded Rust engine adds a dot-product distance libSQL never had.
    supported: ['cosine', 'l2', 'inner'],
    unsupported: ['l1'],
  },
  {
    name: 'MsSqlDialect',
    dialect: new MsSqlDialect({}),
    // One function taking the metric by name, and a query vector it refuses unless cast to `VECTOR`.
    distance: (metric, ph, col) => `VECTOR_DISTANCE('${MSSQL_METRICS[metric]}', ${col}, CAST(${ph} AS VECTOR(3)))`,
    supported: ['cosine', 'l2', 'inner'],
    unsupported: ['l1'],
  },
];

describe.each(engines)(
  '$name vector search',
  ({ dialect, distance: distanceOf, supported, unsupported, bound = '[1,2,3]', nearest = () => '' }) => {
    const q = (id: string) => dialect.escapeId(id);
    const distance = (metric: VectorDistance, placeholder: string, column = q('vec')) =>
      distanceOf(metric, placeholder, column);
    const ph = (index: number) => dialect.placeholder(index);
    /** The pager this dialect emits, so a second paging syntax needs no change here. */
    const pgr = (limit?: number, skip?: number, sorted = false) => {
      const ctx = dialect.createContext();
      dialect.pager(ctx, { $limit: limit, $skip: skip }, sorted);
      return ctx.sql;
    };
    const find = <E extends object>(entity: AbstractType<E>, query: Query<E>) =>
      dialect.compile((ctx) => dialect.find(ctx, entity, query));

    it.each(supported)('should sort by %s', (metric) => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $sort: { vec: { $vector: [1, 2, 3], $distance: metric } },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} ORDER BY ${distance(metric, ph(1))}${pgr(10, undefined, true)}`,
      );
      expect(values).toEqual([bound]);
    });

    it('should default to cosine', () => {
      const { sql } = find(VectorItem, { $select: { id: true }, $sort: { vec: { $vector: [1, 2, 3] } }, $limit: 10 });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} ORDER BY ${distance('cosine', ph(1))}${pgr(10, undefined, true)}`,
      );
    });

    it("should take the field's own default metric", () => {
      const { sql } = find(L2Item, { $select: { id: true }, $sort: { vec: { $vector: [1, 2, 3] } }, $limit: 10 });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('L2Item')} ORDER BY ${distance('l2', ph(1))}${pgr(10, undefined, true)}`,
      );
    });

    it("should take the index's metric where the field names none", () => {
      const { sql } = find(L2IndexedItem, {
        $select: { id: true },
        $sort: { vec: { $vector: [1, 2, 3] } },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('L2IndexedItem')}${nearest('L2IndexedItem')} ORDER BY ${distance('l2', ph(1))}${pgr(10, undefined, true)}`,
      );
    });

    it('should compose with a filter and a regular sort', () => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { name: 'test' },
        $sort: { vec: { $vector: [1, 2, 3] }, name: -1 },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} WHERE ${q('name')} = ${ph(1)} ` +
          `ORDER BY ${distance('cosine', ph(2))}, ${q('name')} DESC${pgr(10, undefined, true)}`,
      );
      expect(values).toEqual(['test', bound]);
    });

    it('should project the distance and order by its alias', () => {
      const { sql } = find(VectorItem, {
        $select: { id: true },
        $sort: { vec: { $vector: [1, 2, 3], $project: 'similarity' } },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')}, ${distance('cosine', ph(1))} ${q('similarity')} ` +
          `FROM ${q('VectorItem')} ORDER BY ${q('similarity')}${pgr(10, undefined, true)}`,
      );
    });

    it.each(supported)('should filter by %s distance', (metric) => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { vec: { $near: { $vector: [1, 2, 3], $distance: metric, $lt: 0.35 } } },
      });

      expect(sql).toBe(`SELECT ${q('id')} FROM ${q('VectorItem')} WHERE ${distance(metric, ph(1))} < ${ph(2)}`);
      expect(values).toEqual([bound, 0.35]);
    });

    // Two bounds means the distance is spelled twice: a WHERE has no output alias to point back at,
    // so there is nothing to reuse the way `$project` lets ORDER BY reuse its own.
    it('should repeat the expression for each bound', () => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { vec: { $near: { $vector: [1, 2, 3], $gt: 0.1, $lte: 0.5 } } },
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} ` +
          `WHERE (${distance('cosine', ph(1))} > ${ph(2)} AND ${distance('cosine', ph(3))} <= ${ph(4)})`,
      );
      expect(values).toEqual([bound, 0.1, bound, 0.5]);
    });

    it('should filter by a distance range', () => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { vec: { $near: { $vector: [1, 2, 3], $between: [0.1, 0.5] } } },
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} WHERE ${distance('cosine', ph(1))} BETWEEN ${ph(2)} AND ${ph(3)}`,
      );
      expect(values).toEqual([bound, 0.1, 0.5]);
    });

    // The RAG shape: a threshold in `$where` and the ranking in `$sort`, on the same field, in one statement.
    it('should filter and rank in one statement', () => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { name: 'docs', vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } },
        $sort: { vec: { $vector: [1, 2, 3], $project: 'score' } },
        $limit: 30,
      });

      expect(sql).toBe(
        `SELECT ${q('id')}, ${distance('cosine', ph(1))} ${q('score')} FROM ${q('VectorItem')} ` +
          `WHERE ${q('name')} = ${ph(2)} AND ${distance('cosine', ph(3))} < ${ph(4)} ` +
          `ORDER BY ${q('score')}${pgr(30, undefined, true)}`,
      );
      expect(values).toEqual([bound, 'docs', bound, 0.35]);
    });

    it("should take the field's own default metric for a predicate", () => {
      const { sql } = find(L2Item, {
        $select: { id: true },
        $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 1 } } },
      });

      expect(sql).toBe(`SELECT ${q('id')} FROM ${q('L2Item')} WHERE ${distance('l2', ph(1))} < ${ph(2)}`);
    });

    // A `$near` with only a vector is a WHERE that is always true, which is a silent no-op rather than
    // the filter the caller asked for. The type refuses it, and `/http` casts client JSON straight to `Query`.
    it('should reject a $near with no bound', () => {
      // @ts-expect-error: a `$near` needs a bound
      expect(() => find(VectorItem, { $where: { vec: { $near: { $vector: [1, 2, 3] } } } })).toThrow(
        "$near on 'vec' needs a bound",
      );
    });

    it('should reject a $near that is not an object', () => {
      for (const near of [null, 5, 'x', [0.1]]) {
        // @ts-expect-error: `/http` passes client JSON on as it came
        expect(() => find(VectorItem, { $where: { vec: { $near: near } } })).toThrow("$near on 'vec' expects");
      }
    });

    it('should reject a bound that is not an ordering comparison', () => {
      // @ts-expect-error: a distance takes ordered bounds only
      expect(() => find(VectorItem, { $where: { vec: { $near: { $vector: [1, 2, 3], $like: 'x' } } } })).toThrow(
        'unsupported $near bound: $like',
      );
    });

    // `$where` operators mean the same thing at any depth, so a predicate nested under a logical
    // operator compiles like a top-level one - and the parenthesization is the surrounding clause's.
    it('should compile inside a logical operator', () => {
      const { sql, values } = find(VectorItem, {
        $select: { id: true },
        $where: { $or: [{ vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } }, { name: 'x' }] },
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorItem')} ` +
          `WHERE ${distance('cosine', ph(1))} < ${ph(2)} OR ${q('name')} = ${ph(3)}`,
      );
      expect(values).toEqual([bound, 0.35, 'x']);
    });

    it('should compile under a negation', () => {
      const { sql } = find(VectorItem, {
        $select: { id: true },
        $where: { vec: { $not: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } } },
      });

      expect(sql).toBe(`SELECT ${q('id')} FROM ${q('VectorItem')} WHERE NOT (${distance('cosine', ph(1))} < ${ph(2)})`);
    });

    it('should qualify the column beside a join', () => {
      const { sql } = find(VectorNote, {
        $select: { id: true },
        $populate: { item: { $select: { id: true } } },
        $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } },
        $sort: { vec: { $vector: [1, 2, 3] } },
        $limit: 10,
      });
      const column = `${q('VectorNote')}.${q('vec')}`;

      expect(sql).toContain(`WHERE ${distance('cosine', ph(1), column)} < ${ph(2)}`);
      expect(sql).toContain(`ORDER BY ${distance('cosine', ph(3), column)}`);
    });

    it('should qualify a projected distance beside a join', () => {
      const { sql } = find(VectorNote, {
        $select: { id: true },
        $populate: { item: { $select: { id: true } } },
        $sort: { vec: { $vector: [1, 2, 3], $project: 'score' } },
        $limit: 10,
      });

      expect(sql).toContain(`${distance('cosine', ph(1), `${q('VectorNote')}.${q('vec')}`)} ${q('score')}`);
    });

    // A parent has many rows, so it ranks by the one nearest the vector: the smallest of their distances.
    it('should rank by the nearest row of a to-many', () => {
      const { sql, values } = find(VectorDoc, {
        $select: { id: true },
        $sort: { chunks: { vec: { $vector: [1, 2, 3] } } },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorDoc')} ORDER BY (SELECT MIN(${distance('cosine', ph(1), `${q('chunks')}.${q('vec')}`)}) ` +
          `FROM ${q('VectorChunk')} ${q('chunks')} WHERE ${q('chunks')}.${q('vectorDocId')} = ${q('VectorDoc')}.${q('id')})` +
          pgr(10, undefined, true),
      );
      expect(values).toEqual([bound]);
    });

    it('should rank by the nearest target of a many-to-many, each read once', () => {
      const { sql } = find(VectorDoc, {
        $select: { id: true },
        $sort: { cited: { vec: { $vector: [1, 2, 3], $distance: supported[1] } } },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorDoc')} ORDER BY (SELECT MIN(${distance(supported[1], ph(1), `${q('cited')}.${q('vec')}`)}) ` +
          `FROM ${q('VectorChunk')} ${q('cited')} WHERE ${q('cited')}.${q('id')} IN (SELECT ${q('VectorCitation')}.${q('vectorChunkId')} ` +
          `FROM ${q('VectorCitation')} WHERE ${q('VectorCitation')}.${q('vectorDocId')} = ${q('VectorDoc')}.${q('id')}))` +
          pgr(10, undefined, true),
      );
    });

    it('should rank by a to-one without joining it', () => {
      const { sql } = find(VectorChunk, {
        $select: { id: true },
        $sort: { doc: { vec: { $vector: [1, 2, 3] } }, name: 1 },
        $limit: 10,
      });

      expect(sql).toBe(
        `SELECT ${q('id')} FROM ${q('VectorChunk')} ORDER BY (SELECT MIN(${distance('cosine', ph(1), `${q('doc')}.${q('vec')}`)}) ` +
          `FROM ${q('VectorDoc')} ${q('doc')} WHERE ${q('doc')}.${q('id')} = ${q('VectorChunk')}.${q('vectorDocId')}), ${q('name')}` +
          pgr(10, undefined, true),
      );
    });

    it('should reject projecting a distance through a relation', () => {
      expect(() =>
        find(VectorDoc, {
          // @ts-expect-error: a relation's distance ranks its parent, and has no row of its own to answer under
          $sort: { chunks: { vec: { $vector: [1, 2, 3], $project: 'score' } } },
        }),
      ).toThrow("cannot $project the distance of relation 'chunks'");
    });

    it('should reject ranking by a relation with $distinct', () => {
      expect(() => find(VectorDoc, { $distinct: true, $sort: { chunks: { vec: { $vector: [1, 2, 3] } } } })).toThrow(
        "cannot $sort by 'chunks.vec' with $distinct: it is not a selected column",
      );
    });

    it.each(unsupported)('should reject a %s predicate', (metric) => {
      expect(() =>
        find(VectorItem, { $where: { vec: { $near: { $vector: [1, 2, 3], $distance: metric, $lt: 1 } } } }),
      ).toThrow(`does not support vector distance metric: ${metric}`);
    });

    it.each(unsupported)('should reject %s', (metric) => {
      expect(() => find(VectorItem, { $sort: { vec: { $vector: [1, 2, 3], $distance: metric } } })).toThrow(
        `does not support vector distance metric: ${metric}`,
      );
    });

    // `toString` is not an own property of the distance map, but `Object.prototype.toString` is: a
    // bracket-access lookup would resolve it and emit that as the operator.
    it('should not resolve a metric through the prototype chain', () => {
      expect(() =>
        // @ts-expect-error: an inherited property, which a plain lookup would take for a metric
        find(VectorItem, { $sort: { vec: { $vector: [1, 2, 3], $distance: 'toString' } } }),
      ).toThrow('does not support vector distance metric: toString');
    });
  },
);

describe('dialects without vector search', () => {
  it('should reject a vector sort on MySQL, which has no distance function outside HeatWave', () => {
    const dialect = new MySqlDialect();
    const ctx = dialect.createContext();
    expect(() => dialect.find(ctx, VectorItem, { $sort: { vec: { $vector: [1, 2, 3] } } })).toThrow(
      'MySQL does not support vector similarity search',
    );
  });

  it('should reject a vector sort on D1, pointing at Vectorize', () => {
    const dialect = new D1SqliteDialect();
    const ctx = dialect.createContext();
    expect(() => dialect.find(ctx, VectorItem, { $sort: { vec: { $vector: [1, 2, 3] } } })).toThrow(
      'Cloudflare D1 has no vector functions',
    );
  });

  it('should reject a $near predicate on the same dialects, through the same expression', () => {
    const mysql = new MySqlDialect();
    const d1 = new D1SqliteDialect();
    const near = { $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 1 } } } };

    expect(() => mysql.find(mysql.createContext(), VectorItem, near)).toThrow(
      'MySQL does not support vector similarity search',
    );
    expect(() => d1.find(d1.createContext(), VectorItem, near)).toThrow('Cloudflare D1 has no vector functions');
  });
});

/**
 * Reading a vector back: pgvector returns text where the field promises `number[]`, and a string still
 * satisfies the compiler. Driven by the column's own cast, never by sniffing the text.
 */
describe('parseVectorLiteral', () => {
  it('should read a dense literal back as the array that was written', () => {
    expect(parseVectorLiteral('[1,0,2.5]', 'vector')).toEqual([1, 0, 2.5]);
    expect(parseVectorLiteral('[-1,2e-3]', 'halfvec')).toEqual([-1, 0.002]);
    expect(parseVectorLiteral('[]', 'vector')).toEqual([]);
  });

  it('should expand a sparse literal to the dense array the field type promises', () => {
    // The exact inverse of toSparsevecLiteral, including the zeros it drops.
    expect(parseVectorLiteral(toSparsevecLiteral([1, 0, 2]), 'sparsevec')).toEqual([1, 0, 2]);
    expect(parseVectorLiteral('{}/3', 'sparsevec')).toEqual([0, 0, 0]);
  });

  it('should round-trip whatever the write side produced, for every cast', () => {
    const dense = [0.5, 0, -2, 0, 1];
    expect(parseVectorLiteral(`[${dense.join(',')}]`, 'vector')).toEqual(dense);
    expect(parseVectorLiteral(toSparsevecLiteral(dense), 'sparsevec')).toEqual(dense);
  });

  it('should keep out of the way when the text is not that column’s literal', () => {
    // Returning undefined lets the caller keep the raw value instead of inventing one.
    expect(parseVectorLiteral('not a vector', 'vector')).toBeUndefined();
    expect(parseVectorLiteral('[1,two]', 'vector')).toBeUndefined();
    expect(parseVectorLiteral('[1,,2]', 'vector')).toBeUndefined(); // a hole is not a zero
    expect(parseVectorLiteral('{1:}/3', 'sparsevec')).toBeUndefined(); // nor is a missing value
    expect(parseVectorLiteral('[1,2]', 'sparsevec')).toBeUndefined();
    expect(parseVectorLiteral('{9:1}/3', 'sparsevec')).toBeUndefined(); // index past the dimension
  });
});

/**
 * `$project` names a new column, and the entity's own names are taken: both would come back under
 * the one name, so the distance would silently stand in for the real value.
 */
describe('vector $project', () => {
  const dialect = new PostgresDialect();
  const exec = (project: string) => {
    const ctx = dialect.createContext();
    dialect.find(ctx, VectorItem, { $sort: { vec: { $vector: [1, 2, 3], $project: project } } });
    return ctx.sql;
  };

  it('should reject a name the entity already uses', () => {
    expect(() => exec('name')).toThrow("$project 'name' collides with a field of 'VectorItem'");
    expect(() => exec('id')).toThrow("$project 'id' collides with a field of 'VectorItem'");
  });

  it('should reject an empty name rather than project nothing', () => {
    expect(() => exec('')).toThrow("$project '' is no plain name");
  });

  it('should accept a name of its own', () => {
    expect(exec('score')).toContain('::vector "score"');
  });
});

/**
 * `$candidates` widens an ANN index's search for one query. The knob is the index's own, so which
 * statement it becomes depends on the index type declared on the field - and where there is no ANN
 * index, or no vector search to rank, there is nothing to widen and nothing is emitted.
 */
@Entity({
  name: 'HnswItem',
  indexes: (hnswItem, index) => [index([hnswItem.vec], { type: 'hnsw', distance: 'cosine' })],
})
class HnswItem {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.vector(3).nullable()) vec!: number[] | null;
}

@Entity({
  name: 'IvfflatItem',
  indexes: (ivfflatItem, index) => [index([ivfflatItem.vec], { type: 'ivfflat', distance: 'cosine' })],
})
class IvfflatItem {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.vector(3).nullable()) vec!: number[] | null;
}

describe('vector query-time tuning', () => {
  const pg = new PostgresDialect();
  const rank = { $sort: { vec: { $vector: [1, 2, 3] } }, $limit: 10, $candidates: 200 };

  it('should set the candidate list for an HNSW index', () => {
    expect(pg.vectorTuningStatements(getMeta(HnswItem), rank)).toEqual(['SET LOCAL hnsw.ef_search = 200']);
  });

  /** CockroachDB's own beam, for either type that builds its vector index; it has no iterative scan to ask for. */
  it("should widen CockroachDB's search beam instead", () => {
    const crdb = new CockroachDialect();
    const bounded = { ...rank, $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } } };
    expect(crdb.vectorTuningStatements(getMeta(HnswItem), bounded)).toEqual([
      'SET LOCAL vector_search_beam_size = 200',
    ]);
  });

  it('should set the probe count for an IVFFlat index, which measures a different thing', () => {
    expect(pg.vectorTuningStatements(getMeta(IvfflatItem), rank)).toEqual(['SET LOCAL ivfflat.probes = 200']);
  });

  /**
   * Without iterative scan, HNSW hands back one candidate list and the predicate removes from it, so
   * a bounded search can return fewer rows than qualify. `strict_order` keeps the rows in distance
   * order, which `relaxed_order` would not - and the statement still orders by that distance.
   */
  it('should add iterative scan when the query also filters by distance', () => {
    const bounded = { ...rank, $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } } };

    expect(pg.vectorTuningStatements(getMeta(HnswItem), bounded)).toEqual([
      'SET LOCAL hnsw.ef_search = 200',
      'SET LOCAL hnsw.iterative_scan = strict_order',
    ]);
  });

  it('should find a $near nested inside a logical operator', () => {
    const bounded = { ...rank, $where: { $or: [{ vec: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } }] } };

    expect(pg.vectorTuningStatements(getMeta(HnswItem), bounded)).toHaveLength(2);
  });

  // Two ranked vector fields is ambiguous; the first wins, on the SQL side and MongoDB alike.
  it('should take the first vector sort when more than one field is ranked', () => {
    @Entity({
      name: 'TwoVectorItem',
      indexes: (twoVectorItem, index) => [index([twoVectorItem.a], { type: 'hnsw', distance: 'cosine' })],
    })
    class TwoVectorItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.vector(3).nullable()) a!: number[] | null;
      @Field(f.vector(3).nullable()) b!: number[] | null;
    }

    const tuned = pg.vectorTuningStatements(getMeta(TwoVectorItem), {
      $sort: { a: { $vector: [1, 2, 3] }, b: { $vector: [4, 5, 6] } },
      $candidates: 200,
    });

    expect(tuned).toEqual(['SET LOCAL hnsw.ef_search = 200']);
  });

  it('should emit nothing for a field with no ANN index', () => {
    expect(pg.vectorTuningStatements(getMeta(VectorItem), rank)).toEqual([]);
  });

  it('should emit nothing without $candidates', () => {
    expect(pg.vectorTuningStatements(getMeta(HnswItem), { $sort: { vec: { $vector: [1, 2, 3] } } })).toEqual([]);
  });

  // The ANN index is what ranks: pgvector reaches for HNSW on an `ORDER BY distance LIMIT`, so a
  // query that never orders by distance would be setting a knob for a scan that does not use it.
  it('should emit nothing when the query does not rank by distance', () => {
    expect(pg.vectorTuningStatements(getMeta(HnswItem), { $candidates: 200 })).toEqual([]);
  });

  /**
   * The number is spelled into the statement, not bound - neither engine takes a placeholder in a
   * `SET`. `/http` casts client JSON straight to `Query`, so anything can arrive here; `Number()`
   * alone would turn `'abc'` into a `NaN` the server rejects with a message about nothing.
   */
  it.each([['abc'], ['1; DROP TABLE users'], [-5], [1.7], [0], [null], [Number.NaN]])(
    'should refuse %p as a candidate count',
    (candidates) => {
      expect(() =>
        pg.vectorTuningStatements(getMeta(HnswItem), { ...rank, $candidates: candidates as number }),
      ).toThrow('$candidates must be a positive integer');
    },
  );

  it('should need a transaction on Postgres and nowhere else', () => {
    expect(pg.features.vectorTuningNeedsTransaction).toBe(true);
    expect(new SqliteDialect().features.vectorTuningNeedsTransaction).toBe(false);
    expect(new MariaDialect().features.vectorTuningNeedsTransaction).toBe(false);
  });

  // libSQL narrows the read to the index's nearest rows instead, so nothing precedes the statement.
  it('should emit nothing where the search is exact', () => {
    expect(new SqliteDialect().vectorTuningStatements(getMeta(HnswItem), rank)).toEqual([]);
    expect(new TursoDialect().vectorTuningStatements(getMeta(HnswItem), rank)).toEqual([]);
  });

  /** MariaDB scopes the variable to the one statement, so it prefixes the SQL instead of preceding it. */
  it('should prefix the statement on MariaDB rather than running a SET of its own', () => {
    @Entity({
      name: 'MariaVecItem',
      indexes: (mariaVecItem, index) => [index([mariaVecItem.vec], { type: 'vector', distance: 'cosine' })],
    })
    class MariaVecItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.vector(3).nullable()) vec!: number[] | null;
    }
    const maria = new MariaDialect();
    const ctx = maria.createContext();

    maria.find(ctx, MariaVecItem, rank);

    expect(ctx.sql.startsWith('SET STATEMENT mhnsw_ef_search=200 FOR SELECT ')).toBe(true);
    expect(maria.vectorTuningStatements(getMeta(MariaVecItem), rank)).toEqual([]);
  });

  /** One prefix sets every variable the statement needs: the tuning, and the cap a to-many lifts. */
  it('should set the tuning beside the to-many cap in one prefix on MariaDB', () => {
    @Entity({ name: 'MariaVecChunk' })
    class MariaVecChunk {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.references(() => MariaVecDoc).nullable()) docId?: number | null;
    }
    @Entity({
      name: 'MariaVecDoc',
      indexes: (mariaVecDoc, index) => [index([mariaVecDoc.vec], { type: 'vector', distance: 'cosine' })],
    })
    class MariaVecDoc {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.vector(3).nullable()) vec!: number[] | null;
      @OneToMany(() => MariaVecChunk, { mappedBy: (mariaVecChunk) => mariaVecChunk.docId })
      chunks?: MariaVecChunk[];
    }
    const maria = new MariaDialect();
    const ctx = maria.createContext();

    maria.find(ctx, MariaVecDoc, { ...rank, $populate: { chunks: true } });

    expect(ctx.sql).toMatch(
      /^SET STATEMENT mhnsw_ef_search=200, group_concat_max_len=18446744073709551615 FOR SELECT /,
    );
  });
});

/**
 * libSQL's DiskANN index answers `vector_top_k(index, vector, k)`, the rowids of its `k` nearest rows, which
 * the read narrows to before ordering them by their exact distance. `k` is `$candidates`, else the page.
 */
describe('libSQL vector index search', () => {
  const libsql = new LibsqlDialect();
  const find = <E extends object>(dialect: AbstractSqlDialect, entity: AbstractType<E>, query: Query<E>) =>
    dialect.compile((ctx) => dialect.find(ctx, entity, query));
  const rank = { $select: { id: true }, $sort: { vec: { $vector: [1, 2, 3] } }, $limit: 10 } as const;
  const narrowed = `SELECT \`id\` FROM \`HnswItem\`${TOP_K('HnswItem')} ORDER BY vector_distance_cos(\`vec\`, ?) LIMIT 10`;

  it('should read the nearest rows of the index it declares, as many as the page', () => {
    expect(find(libsql, HnswItem, rank)).toEqual({ sql: narrowed, values: ['HnswItem__vec_idx', PACKED, 10, PACKED] });
  });

  it('should read as many as $candidates asks, and the skipped rows too', () => {
    expect(find(libsql, HnswItem, { ...rank, $candidates: 50 }).values).toEqual([
      'HnswItem__vec_idx',
      PACKED,
      50,
      PACKED,
    ]);
    expect(find(libsql, HnswItem, { ...rank, $skip: 20 }).values).toEqual(['HnswItem__vec_idx', PACKED, 30, PACKED]);
  });

  it('should keep the filter beside it', () => {
    const { sql } = find(libsql, HnswItem, { ...rank, $where: { id: { $gt: 1 } } });
    expect(sql).toContain('WHERE `id` > ? AND `HnswItem`.rowid IN (SELECT id FROM vector_top_k(?, ?, ?))');
  });

  it('should compute every distance where the page is unbounded', () => {
    expect(find(libsql, HnswItem, { ...rank, $limit: undefined }).sql).not.toContain('vector_top_k');
  });

  it('should compute every distance where the index measures another metric', () => {
    const { sql } = find(libsql, HnswItem, { ...rank, $sort: { vec: { $vector: [1, 2, 3], $distance: 'l2' } } });
    expect(sql).not.toContain('vector_top_k');
  });

  /** An Atlas index names a vector search to MongoDB; libSQL builds a plain index for it, which `vector_top_k` cannot read. */
  it('should compute every distance where the index is an Atlas one', () => {
    @Entity({ name: 'AtlasItem', indexes: (atlasItem, index) => [index([atlasItem.vec], { type: 'vectorSearch' })] })
    class AtlasItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.vector(3).nullable()) vec!: number[] | null;
    }
    expect(find(libsql, AtlasItem, rank).sql).not.toContain('vector_top_k');
  });

  it('should compute every distance where the engine has no vector index', () => {
    expect(find(new TursoLocalDialect(), HnswItem, rank).sql).not.toContain('vector_top_k');
    expect(find(new SqliteDialect(), HnswItem, rank).sql).not.toContain('vector_top_k');
  });
});

it('should bind each ordering its own values where the vector, asked for last, ranks first', () => {
  @Entity({ filters: { live: { where: { state: 'live' }, default: true } } })
  class RankedKid {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.string()) state!: string;
    @Field(f.references(() => RankedParent)) parentId!: number;
    @ManyToOne(() => RankedParent, { references: (kid) => kid.parentId }) parent?: RankedParent;
  }
  @Entity()
  class RankedParent {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.vector(2)) vec!: number[];
    @OneToMany(() => RankedKid, { mappedBy: (kid) => kid.parent }) kids?: RankedKid[];
  }
  const dialect = new MariaDialect();
  const ctx = dialect.createContext();
  dialect.find(ctx, RankedParent, { $select: { id: true }, $sort: { kids: { $count: 1 }, vec: { $vector: [1, 2] } } });

  expect(ctx.sql).toMatch(/ORDER BY VEC_DISTANCE\w*\(.*\(SELECT COUNT/);
  expect(ctx.values.at(-1)).toBe('live');
  expect(ctx.values).toHaveLength(2);
});
