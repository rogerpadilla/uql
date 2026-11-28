// A stamp on every engine, each written by a trigger. The point of the feature is the write uql did not
// make: each test updates through raw SQL.

import { describe, expect, it } from 'vitest';
import { Computed, Entity, f, Field } from '../entity/index.js';
import { assertDefined } from '../test/index.js';
import { sqlPools, syncedPool } from '../test/sqlPools.js';
import { fixedKey, type PrimaryKey } from '../type/index.js';
import type { SqlQuerierPool } from '../type/index.js';
import { currentTimestamp, sql } from '../util/sql.js';
import { Migrator } from './migrator.js';

/** What `onUpdate` already does: the database computes it, but only in the statement uql emits. */
@Entity({ name: 'StampTouch' })
class StampTouch {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) body?: string | null;
  @Field(
    f
      .number()
      .nullable()
      .onUpdate(sql`1`),
  )
  touched?: number | null;
}

@Entity({ name: 'StampNote' })
class StampNote {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) body?: string | null;
  @Computed((row) =>
    f
      .number()
      .nullable()
      .as(sql`1`)
      .stored(['insert', 'update']),
  )
  readonly touched?: number | null;
  @Computed((row) => f.date().nullable().as(currentTimestamp).stored(['insert', 'update']))
  readonly stampedAt?: Date | null;
}

@Entity({ name: 'StampClocks' })
class StampClocks {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) body?: string | null;
  @Computed((row) => f.date().nullable().as(currentTimestamp).stored(['update'])) readonly editedAt?: Date | null;
  @Computed((row) => f.date().nullable().as(currentTimestamp).stored(['update'])) readonly savedAt?: Date | null;
}

/** A base's stamp, installed on each child's own table. */
abstract class StampAudited {
  @Computed((row) => f.date().nullable().as(currentTimestamp).stored(['update'])) readonly updatedAt?: Date | null;
}

@Entity({ name: 'StampHeir' })
class StampHeir extends StampAudited {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) body?: string | null;
}

/** A stamp reading a column of its own row: the row as written, on every engine. */
@Entity({ name: 'StampNext' })
class StampNext {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) count?: number | null;
  @Computed((row) =>
    f
      .number()
      .nullable()
      .as(sql`${row.count} + 1`)
      .stored(['insert', 'update']),
  )
  readonly plus?: number | null;
}

/** A row keyed, as a pair seen is, by two keys an update cannot change. */
@Entity({
  name: 'StampSeen',
  indexes: (seen, index) => [index([seen.accountId, seen.listingId], { unique: true })],
})
class StampSeen {
  [fixedKey]?: 'accountId' | 'listingId';
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().updatable(false)) accountId!: string;
  @Field(f.string().updatable(false)) listingId!: string;
  @Computed((row) =>
    f
      .number()
      .nullable()
      .as(sql`1`)
      .stored(['update']),
  )
  readonly touched?: number | null;
}

/** A code held as text, which a test retypes. */
@Entity({ name: 'StampRetyped' })
class StampCoded {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) code?: string | null;
  @Computed((row) =>
    f
      .number()
      .nullable()
      .as(sql`1`)
      .stored(['update']),
  )
  readonly touched?: number | null;
}

describe.each(sqlPools('test_stamp'))('a stamp on %s', (_name, connect) => {
  const pool = syncedPool(connect, [StampNote, StampTouch, StampClocks, StampCoded, StampNext, StampHeir, StampSeen]);

  /** Sets `column` of the row `id` in `table` to the SQL `value`, a write uql does not make. */
  const updateAround = (table: string, column: string, value: string, id: PrimaryKey | undefined) => {
    assertDefined(id);
    const escapeId = (name: string) => pool().dialect.escapeId(name);
    return pool()
      .run`UPDATE ${sql.text(escapeId(table))} SET ${sql.text(escapeId(column))} = ${sql.text(value)} WHERE ${sql.text(escapeId('id'))} = ${id}`;
  };

  it('should read the row it stamps, as written', async () => {
    const id = await pool().insertOne(StampNext, { count: 1 });
    expect(await pool().findOneById(StampNext, id, { $select: { plus: true } })).toEqual({ plus: 2 });

    await updateAround('StampNext', 'count', '5', id);
    expect(await pool().findOneById(StampNext, id, { $select: { plus: true } })).toEqual({ plus: 6 });
  });

  // `onUpdate` would stamp only what uql writes; this write goes around it entirely.
  it('should be written by the database on a write uql did not make', async () => {
    const id = await pool().insertOne(StampNote, { body: 'first' });
    await updateAround('StampNote', 'body', "'raw'", id);
    expect(await pool().findOneById(StampNote, id, { $select: { touched: true } })).toEqual({ touched: 1 });
  });

  it('should stamp a child on a write uql did not make, the stamp declared on its base', async () => {
    const id = await pool().insertOne(StampHeir, { body: 'first' });
    expect(await pool().findOneById(StampHeir, id, { $select: { updatedAt: true } })).toEqual({ updatedAt: null });

    await updateAround('StampHeir', 'body', "'raw'", id);
    const row = await pool().findOneById(StampHeir, id, { $select: { updatedAt: true } });
    expect(Math.abs(Number(row?.updatedAt) - Date.now())).toBeLessThan(60_000);
  });

  // The database's clock in the text and digits a bound `Date` takes: the stamp is now, and matches itself read back.
  it('should stamp the time as the value it reads back as', async () => {
    const id = await pool().insertOne(StampNote, { body: 'timed' });
    const [row] = await pool().findMany(StampNote, { $select: { stampedAt: true }, $where: { id } });
    expect(Math.abs(Number(row.stampedAt) - Date.now())).toBeLessThan(60_000);
    expect(await pool().count(StampNote, { $where: { id, stampedAt: row.stampedAt } })).toBe(1);
  });

  // SQL Server reads its clock per statement, so a clock stamp restating its row always moves the other's.
  it('should stamp two clocks on one update, neither firing the other without end', async () => {
    const id = await pool().insertOne(StampClocks, { body: 'first' });
    await updateAround('StampClocks', 'body', "'raw'", id);
    expect(await pool().count(StampClocks, { $where: { id, editedAt: { $ne: null }, savedAt: { $ne: null } } })).toBe(
      1,
    );
  });

  // The line between the two: `onUpdate` puts the expression in uql's own statement and nowhere else.
  it('should stamp an onUpdate field from the database, on a write uql makes', async () => {
    const id = await pool().insertOne(StampTouch, { body: 'first' });
    await pool().updateOneById(StampTouch, id, { body: 'second' });
    expect(await pool().findOneById(StampTouch, id, { $select: { touched: true } })).toEqual({ touched: 1 });
  });

  it('should leave an onUpdate field alone on a write uql did not make', async () => {
    const id = await pool().insertOne(StampTouch, { body: 'first' });
    await updateAround('StampTouch', 'body', "'raw'", id);
    expect(await pool().findOneById(StampTouch, id, { $select: { touched: true } })).toEqual({ touched: null });
  });

  // SQL Server reads a written id back through `OUTPUT`, which a table carrying a trigger only allows `INTO` a
  // table, on either path of an upsert.
  it('should upsert on a table carrying a trigger, inserting and then updating', async () => {
    const id = 1_000_000;
    await pool().upsertOne(StampNote, { $conflict: { id: true } }, { id, body: 'inserted' });
    const inserted = await pool().findOneById(StampNote, id, { $select: { body: true, touched: true } });
    await pool().upsertOne(StampNote, { $conflict: { id: true } }, { id, body: 'updated' });
    const updated = await pool().findOneById(StampNote, id, { $select: { body: true } });
    expect([inserted, updated]).toEqual([{ body: 'inserted', touched: 1 }, { body: 'updated' }]);
  });

  describe('on a write assigning no column', () => {
    const $conflict = { accountId: true, listingId: true } as const;
    const touchedOf = async (id: number) =>
      (await pool().findOneById(StampSeen, id, { $select: { touched: true } }))?.touched;

    it('should touch a found row on an upsert of its keys alone, keeping its id', async () => {
      const row = { accountId: 'a', listingId: 'touched' };
      const id = await pool().upsertOne(StampSeen, { $conflict }, row);
      const inserted = await touchedOf(id);
      const again = await pool().upsertOne(StampSeen, { $conflict }, row);
      expect([inserted, again, await touchedOf(id)]).toEqual([null, id, 1]);
    });

    it('should touch a found row on an upsert whose update is empty', async () => {
      const row = { accountId: 'a', listingId: 'empty' };
      const id = await pool().upsertOne(StampSeen, { $conflict, $update: {} }, row);
      const inserted = await touchedOf(id);
      await pool().upsertOne(StampSeen, { $conflict, $update: {} }, row);
      expect([inserted, await touchedOf(id)]).toEqual([null, 1]);
    });

    it('should touch the rows an update of nothing matches', async () => {
      const id = await pool().insertOne(StampSeen, { accountId: 'a', listingId: 'updated' });
      const count = await pool().updateMany(StampSeen, { $where: { id } }, {});
      expect([count, await touchedOf(id)]).toEqual([1, 1]);
    });

    /** A whole row passed back, as an edit form sends it: what an update cannot change is left as it is. */
    it('should touch a row an update names only a field of it cannot change, keeping that field', async () => {
      const id = await pool().insertOne(StampSeen, { accountId: 'a', listingId: 'fixed' });
      const row = { accountId: 'b', listingId: 'fixed' };
      await pool().updateMany(StampSeen, { $where: { id } }, row);
      const read = await pool().findOneById(StampSeen, id, { $select: { accountId: true, touched: true } });
      expect(read).toEqual({ accountId: 'a', touched: 1 });
    });

    it('should touch a found row an upsert updates only with a field it cannot change, keeping that field', async () => {
      const row = { accountId: 'a', listingId: 'dropped' };
      const id = await pool().upsertOne(StampSeen, { $conflict }, row);
      // @ts-expect-error an untyped caller's, which run time leaves out as it does a whole row's
      await pool().upsertOne(StampSeen, { $conflict, $update: { accountId: 'b' } }, row);
      const read = await pool().findOneById(StampSeen, id, { $select: { accountId: true, touched: true } });
      expect(read).toEqual({ accountId: 'a', touched: 1 });
    });
  });

  /** A retype SQLite makes by rebuilding the table, which drops its triggers, so they have to come back on. */
  it('should still stamp once its table is retyped', async () => {
    @Entity({ name: 'StampRetyped' })
    class Retyped {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number().nullable()) code?: number | null;
      @Computed((row) =>
        f
          .number()
          .nullable()
          .as(sql`1`)
          .stored(['update']),
      )
      readonly touched?: number | null;
    }
    const id = await pool().insertOne(StampCoded, { code: '1' });
    const migrator = new Migrator(pool(), { entities: [Retyped] });

    await migrator.sync({ safe: false });
    await updateAround('StampRetyped', 'code', '2', id);

    expect(await pool().findOneById(Retyped, id, { $select: { touched: true } })).toEqual({ touched: 1 });
    expect(await migrator.planSync({ safe: false })).toEqual([]);
  });

  it('should not take a value from a payload, the database owning it', async () => {
    // @ts-expect-error a stamp is the database's to write, so a payload naming it does not compile
    const id = await pool().insertOne(StampNote, { body: 'x', touched: 9 });
    expect(await pool().findOneById(StampNote, id, { $select: { touched: true } })).toEqual({ touched: 1 });
  });
});

/** A row an upsert keeps, `$update: false`: its update-only stamp stays unset where the engine skips the row. */
const keepsAFoundRow = (stamp: number | null) => (_name: string, connect: () => SqlQuerierPool) => {
  const pool = syncedPool(connect, [StampSeen]);

  it('should keep its values on an upsert that takes no update', async () => {
    const $conflict = { accountId: true, listingId: true } as const;
    const row = { accountId: 'a', listingId: 'kept' };
    const id = await pool().upsertOne(StampSeen, { $conflict, $update: false }, row);
    await pool().upsertOne(StampSeen, { $conflict, $update: false }, row);
    expect((await pool().findOneById(StampSeen, id, { $select: { touched: true } }))?.touched).toBe(stamp);
  });
};

describe.each(sqlPools('test_stamp', 'mysql', 'mariadb'))('a row an upsert keeps on %s', keepsAFoundRow(null));

// No `DO NOTHING` there: the kept row is assigned its key, which fires its update triggers.
describe.each(sqlPools('test_stamp', 'pglite', 'postgres', 'cockroachdb', 'sqlite', 'mssql'))(
  'a row an upsert keeps on %s',
  keepsAFoundRow(1),
);
