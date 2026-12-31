import { beforeEach, describe, expect, it } from 'vitest';
import { defineEntity, f } from '../entity/index.js';
import { EntityCodeGenerator } from '../migrate/codegen/entityCodeGenerator.js';
import { PostgresSchemaIntrospector } from '../migrate/introspection/postgresIntrospector.js';
import { paradedbConnection } from '../test/connections.js';
import { driftOf, planOf } from '../test/drift.js';
import { syncedPool } from '../test/sqlPools.js';
import { sql } from '../util/sql.js';
import { PgQuerierPool } from './pgQuerierPool.js';

/** A search index over ParadeDB's own vector type, on a server without pgvector. */
const Listing = defineEntity({
  name: 'ParadeListing',
  fields: {
    id: f.number().autoIncrement(),
    title: f.text(),
    listed: f.boolean(),
    embedding: f
      .column('vector')
      .columnType(sql`pdb.vector(3)`)
      .nullable(),
    unmeasured: f
      .column('vector')
      .columnType(sql`pdb.vector`)
      .nullable(),
  },
}).indexes((listing, index) => [
  index(
    [
      sql`${listing.title}::pdb.simple('stemmer=english')`,
      listing.id,
      { column: listing.embedding, opsClass: 'pdb.vector_cosine_ops' },
    ],
    { name: 'ParadeListing__search_idx', type: 'paradedb', where: { listed: true } },
  ),
]);

describe('ParadeDB', () => {
  const pool = syncedPool(() => new PgQuerierPool(paradedbConnection()), [Listing]);

  beforeEach(async () => {
    await pool().deleteMany(Listing, { $where: { id: { $gt: 0 } } });
    await pool().insertMany(Listing, [
      { title: 'Road bike', listed: true, embedding: [1, 0, 0] },
      { title: 'City bike', listed: true, embedding: [0.8, 0.6, 0] },
      { title: 'Coffee', listed: true, embedding: [0, 0, 1] },
      { title: 'Unread', listed: true, embedding: null },
    ]);
  });

  it('should build its search index and its vector type without pgvector', async () => {
    expect(await pool().all`SELECT extname FROM pg_extension WHERE extname = 'vector'`).toEqual([]);
    expect(
      await pool().all`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
      WHERE attrelid = '"ParadeListing"'::regclass AND attname = 'embedding'`,
    ).toEqual([{ type: 'pdb.vector(3)' }]);
  });

  it('should read back what it built as declared', async () => {
    expect(await driftOf(pool(), Listing, 'ParadeListing')).toEqual([]);
    expect(await planOf(pool(), Listing, { safe: false })).toEqual([]);
  });

  /** An index with an expression entry is compared without its entries, so what names the class is read here. */
  it('should read the operator class under its schema, which a statement has to name', async () => {
    const table = await new PostgresSchemaIntrospector(pool()).getTableSchema('ParadeListing');
    const entries = table?.indexes?.find((index) => index.name === 'ParadeListing__search_idx')?.entries;
    expect(entries?.at(-1)).toMatchObject({ column: 'embedding', opsClass: 'pdb.vector_cosine_ops' });
  });

  it('should report a vector resized in its entity', async () => {
    const Resized = defineEntity({
      name: 'ParadeListing',
      fields: {
        embedding: f
          .column('vector')
          .columnType(sql`pdb.vector(4)`)
          .nullable(),
      },
    });
    expect(await driftOf(pool(), Resized, 'ParadeListing')).toContainEqual(
      expect.objectContaining({ type: 'type_mismatch', column: 'embedding' }),
    );
  });

  it('should generate its entity with the types it has', async () => {
    const ast = await new PostgresSchemaIntrospector(pool()).introspect(['ParadeListing']);
    const [entity] = new EntityCodeGenerator(ast).generateAll();
    expect(entity?.code).toContain("f.column('vector').columnType(sql`pdb.vector(3)`)");
    expect(entity?.code).toContain("f.column('vector').columnType(sql`pdb.vector`)");
  });

  it('should write and read a vector as its numbers', async () => {
    const found = await pool().findOne(Listing, {
      $select: { id: true, embedding: true },
      $where: { title: 'City bike' },
    });
    expect(found?.embedding).toEqual([0.8, 0.6, 0]);

    await pool().updateOneById(Listing, found!.id, { embedding: [0, 1, 0] });

    expect((await pool().findOneById(Listing, found!.id, { $select: { embedding: true } }))?.embedding).toEqual([
      0, 1, 0,
    ]);
  });

  it('should rank and bound by distance', async () => {
    const near = await pool().findMany(Listing, {
      $select: { title: true },
      $where: { listed: true, embedding: { $near: { $vector: [1, 0, 0], $lt: 0.5 } } },
      $sort: { embedding: { $vector: [1, 0, 0] } },
      $limit: 5,
    });
    expect(near).toEqual([{ title: 'Road bike' }, { title: 'City bike' }]);
  });
});
