// One suite over every SQL engine, because a stored aggregate is one rule: a column its triggers keep equal to the
// subquery it replaces, through every write, filled as they are installed. Only a database runs a trigger.

import { describe, expect, it } from 'vitest';
import { Computed, Entity, f, Field, ManyToMany, OneToMany } from '../entity/index.js';
import { assertDefined, provisioningTimeout } from '../test/index.js';
import { sqlPools, syncedPool } from '../test/sqlPools.js';
import { sql } from '../util/sql.js';
import { introspectorFor } from './introspection/registry.js';
import { Migrator } from './migrator.js';
import { dropTrigger } from './triggerSql.js';

@Entity({ name: 'KeptLedger' })
class KeptLedger {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().length(40).columnType('varchar')) name!: string;
  @OneToMany(() => KeptEntry, { mappedBy: (entry) => entry.ledgerId }) entries?: KeptEntry[];
  @ManyToMany(() => KeptTag, { through: () => KeptLedgerTag }) tags?: KeptTag[];
  @Computed((ledger) => ledger.entries.count().stored()) readonly entryCount?: number;
  @Computed((ledger) => ledger.entries.sum((entry) => entry.amount, { $where: { posted: true } }).stored())
  readonly postedTotal?: number;
  @Computed((ledger) => ledger.tags.count().stored()) readonly tagCount?: number;
}

@Entity({ name: 'KeptEntry' })
class KeptEntry {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => KeptLedger).nullable()) ledgerId?: number | null;
  @Field(f.number()) amount!: number;
  @Field(f.boolean().default(false)) posted?: boolean;
  @Field(
    f
      .number()
      .nullable()
      .softDelete(() => Date.now()),
  )
  deletedAt?: number | null;
}

@Entity({ name: 'KeptTag' })
class KeptTag {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().length(40).columnType('varchar')) name!: string;
}

@Entity({ name: 'KeptLedgerTag' })
class KeptLedgerTag {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => KeptLedger)) ledgerId!: number;
  @Field(f.references(() => KeptTag)) tagId!: number;
}

/** The same ledger table storing nothing, so a sync drops its stored columns and their triggers. */
@Entity({ name: 'KeptLedger' })
class BareLedger {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().length(40).columnType('varchar')) name!: string;
}

// The rows a trigger writes first: they drop in reverse.
const ENTITIES = [KeptLedger, KeptEntry, KeptTag, KeptLedgerTag];

describe.each(sqlPools('test_kept'))('a stored aggregate on %s', (_engine, connect) => {
  const pool = syncedPool(connect, ENTITIES);

  /** Each ledger's stored values, by name. */
  const kept = async () =>
    Object.fromEntries(
      (
        await pool().findMany(KeptLedger, {
          $select: { name: true, entryCount: true, postedTotal: true, tagCount: true },
          $sort: { name: 1 },
        })
      ).map(({ name, entryCount, postedTotal, tagCount }) => [name, [entryCount, postedTotal, tagCount]]),
    );

  it('should keep a count, a filtered sum and a many-to-many count through every write', async () => {
    const [a, b] = await pool().insertMany(KeptLedger, [{ name: 'a' }, { name: 'b' }]);
    expect(await kept()).toEqual({ a: [0, 0, 0], b: [0, 0, 0] });

    const [first, second] = await pool().insertMany(KeptEntry, [
      { ledgerId: a, amount: 10, posted: true },
      { ledgerId: a, amount: 5 },
      { ledgerId: b, amount: 7, posted: true },
    ]);
    expect(await kept()).toEqual({ a: [2, 10, 0], b: [1, 7, 0] });

    await pool().updateOneById(KeptEntry, second, { posted: true });
    expect(await kept()).toEqual({ a: [2, 15, 0], b: [1, 7, 0] });

    await pool().updateMany(KeptEntry, { $where: { ledgerId: a } }, { amount: 1 });
    expect(await kept()).toEqual({ a: [2, 2, 0], b: [1, 7, 0] });

    await pool().updateOneById(KeptEntry, first, { ledgerId: b });
    expect(await kept()).toEqual({ a: [1, 1, 0], b: [2, 8, 0] });

    await pool().deleteOneById(KeptEntry, first);
    expect(await kept()).toEqual({ a: [1, 1, 0], b: [1, 7, 0] });

    await pool().deleteOneById(KeptEntry, second, { hardDelete: true });
    expect(await kept()).toEqual({ a: [0, 0, 0], b: [1, 7, 0] });

    const [tag] = await pool().insertMany(KeptTag, [{ name: 'red' }]);
    assertDefined(tag);
    await pool().insertMany(KeptLedgerTag, [
      { ledgerId: a, tagId: tag },
      { ledgerId: b, tagId: tag },
    ]);
    await pool().deleteMany(KeptLedgerTag, { $where: { ledgerId: b } });
    expect(await kept()).toEqual({ a: [0, 0, 1], b: [1, 7, 0] });
  });

  it('should read, filter and sort as a column', async () => {
    const found = await pool().findMany(KeptLedger, {
      $select: { name: true },
      $where: { entryCount: { $gte: 1 } },
      $sort: { postedTotal: -1 },
    });
    expect(found.map((ledger) => ledger.name)).toEqual(['b']);
  });

  it('should fill the column from the rows already there as its triggers are installed', async () => {
    const ledger = await pool().insertOne(KeptLedger, { name: 'refilled' });
    await pool().insertMany(KeptEntry, [
      { ledgerId: ledger, amount: 3, posted: true },
      { ledgerId: ledger, amount: 4, posted: true },
    ]);
    const { dialect } = pool();
    const table = (await introspectorFor(pool()).introspect(['KeptEntry'])).getTable('KeptEntry');
    assertDefined(table);
    for (const trigger of table.triggers) {
      for (const statement of dropTrigger(dialect, 'KeptEntry', trigger.name)) {
        await pool().run(sql.text(statement));
      }
    }
    await pool().run(sql.text(`UPDATE ${dialect.escapeId('KeptLedger')} SET ${dialect.escapeId('entryCount')} = 0`));

    await new Migrator(pool(), { entities: ENTITIES }).sync();
    const filled = await pool().findOneById(KeptLedger, ledger, { $select: { entryCount: true, postedTotal: true } });
    expect([filled?.entryCount, filled?.postedTotal]).toEqual([2, 7]);
  });

  // The child first: its triggers and their fill read the parent's new column, so every table changes before them.
  it(
    'should add a stored aggregate to tables already holding rows, whatever order the entities come in',
    async () => {
      const ledger = await pool().insertOne(KeptLedger, { name: 'added' });
      await pool().insertMany(KeptEntry, [{ ledgerId: ledger, amount: 6, posted: true }]);
      await new Migrator(pool(), { entities: [BareLedger, KeptEntry, KeptTag, KeptLedgerTag] }).sync({ safe: false });

      await new Migrator(pool(), { entities: [KeptEntry, KeptLedgerTag, KeptLedger, KeptTag] }).sync();
      const added = await pool().findOneById(KeptLedger, ledger, { $select: { entryCount: true, postedTotal: true } });
      expect([added?.entryCount, added?.postedTotal]).toEqual([1, 6]);
    },
    provisioningTimeout,
  );

  it('should plan nothing once synced', async () => {
    expect(await new Migrator(pool(), { entities: ENTITIES }).planSync({ safe: false })).toEqual([]);
  });
});
