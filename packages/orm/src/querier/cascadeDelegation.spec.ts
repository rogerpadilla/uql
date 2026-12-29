import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Entity, f, Field, ManyToMany, ManyToOne, OneToMany } from '../entity/index.js';
import { SqliteQuerierPool } from '../sqlite/sqliteQuerierPool.js';
import { versionKey } from '../type/index.js';
import { sql } from '../util/sql.js';

/**
 * The two ways a cascade happens, asserted on the statements and the rows left: a declared constraint
 * with no `cascade: 'delete'` leaves the children to the database, and `cascade: 'delete'` with no
 * constraint deletes them itself. Its own tables, since the shared fixtures carry no foreign keys.
 */

/** Only the constraint: the database removes the children, so the querier does nothing about them. */
@Entity()
class DelegatedParent {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.string().nullable())
  name?: string | null;

  @OneToMany(() => DelegatedChild, { mappedBy: (delegatedChild) => delegatedChild.parent })
  children?: DelegatedChild[];
}

@Entity()
class DelegatedChild {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.number().nullable())
  parentId?: number | null;

  @ManyToOne(() => DelegatedParent, {
    references: (delegatedChild, delegatedParent) => [{ local: delegatedChild.parentId, foreign: delegatedParent.id }],
    onDelete: 'CASCADE',
  })
  parent?: DelegatedParent;
}

/** Only `cascade: 'delete'`: no constraint to lean on, so the walk has to happen here. */
@Entity()
class WalkedParent {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.string().nullable())
  name?: string | null;

  @OneToMany(() => WalkedChild, { mappedBy: (walkedChild) => walkedChild.parent, cascade: 'delete' })
  children?: WalkedChild[];
}

@Entity()
class WalkedChild {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.number().nullable())
  parentId?: number | null;

  @ManyToOne(() => WalkedParent, {
    references: (walkedChild, walkedParent) => [{ local: walkedChild.parentId, foreign: walkedParent.id }],
  })
  parent?: WalkedParent;
}

/** A row may be its own children's child, so the walk has to know where it has been. */
@Entity()
class WalkedNode {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.number().nullable())
  parentId?: number | null;

  @OneToMany(() => WalkedNode, { mappedBy: (node) => node.parent, cascade: 'delete' })
  children?: WalkedNode[];

  @ManyToOne(() => WalkedNode, { references: (node) => node.parentId })
  parent?: WalkedNode;
}

/** A soft-deleting parent, whose children a filter hides unless `mine`. */
@Entity()
class StampedParent {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.string().nullable())
  name?: string | null;

  @Field(
    f
      .number()
      .nullable()
      .softDelete(() => 2),
  )
  deletedAt?: number | null;

  @OneToMany(() => StampedChild, { mappedBy: (child) => child.parent, cascade: true })
  children?: StampedChild[];
}

@Entity({ filters: { mine: { where: { mine: true } } } })
class StampedChild {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.boolean())
  mine!: boolean;

  @Field(f.number().nullable())
  parentId?: number | null;

  @Field(
    f
      .number()
      .nullable()
      .softDelete(() => 2),
  )
  deletedAt?: number | null;

  @ManyToOne(() => StampedParent, { references: (child) => child.parentId })
  parent?: StampedParent;
}

describe('a write past the filters of the rows it reaches by key', () => {
  const pool = new SqliteQuerierPool(':memory:');
  const everyRow = { filters: false } as const;

  beforeEach(async () => {
    await pool.withQuerier(async (querier) => {
      await querier.run(sql.text('DROP TABLE IF EXISTS `StampedChild`'));
      await querier.run(sql.text('DROP TABLE IF EXISTS `StampedParent`'));
      await querier.run(
        sql.text('CREATE TABLE `StampedParent` (`id` INTEGER PRIMARY KEY, `name` TEXT, `deletedAt` INTEGER)'),
      );
      await querier.run(
        sql.text(
          'CREATE TABLE `StampedChild` (`id` INTEGER PRIMARY KEY, `mine` INTEGER, `parentId` INTEGER, `deletedAt` INTEGER)',
        ),
      );
    });
    await pool.insertOne(StampedParent, { id: 1, name: 'p' });
    await pool.insertMany(StampedChild, [
      { id: 1, mine: true, parentId: 1 },
      { id: 2, mine: false, parentId: 1 },
      { id: 3, mine: false, parentId: 1, deletedAt: 1 },
    ]);
  });

  it('should stamp the children a filter hides with their parent, one stamped before keeping its stamp', async () => {
    await pool.deleteOneById(StampedParent, 1);

    const children = await pool.findMany(StampedChild, { $sort: { id: 1 } }, everyRow);
    expect(children.map((child) => child.deletedAt)).toEqual([2, 2, 1]);
  });

  it('should remove the children a filter hides with their parent', async () => {
    await pool.deleteOneById(StampedParent, 1, { hardDelete: true });

    expect(await pool.count(StampedChild, {}, everyRow)).toBe(0);
  });
});

@Entity()
class Shelved {
  @Field(f.number().id())
  id!: number;

  @ManyToMany(() => Tagged, { through: () => ShelvedTagged, cascade: true })
  tags?: Tagged[];
}

@Entity()
class Tagged {
  @Field(f.number().id())
  id!: number;
}

@Entity()
class ShelvedTagged {
  @Field(f.number().autoIncrement())
  id?: number;

  @Field(f.references(() => Shelved))
  shelvedId!: number;

  @Field(f.references(() => Tagged))
  taggedId!: number;

  @Field(
    f
      .number()
      .nullable()
      .softDelete(() => 2),
  )
  deletedAt?: number | null;
}

describe('replacing links that soft-delete', () => {
  const tagged = (...ids: number[]) => ids.map((id) => ({ id }));

  async function shelved() {
    const pool = new SqliteQuerierPool(':memory:');
    const querier = await pool.getQuerier();
    await querier.run(sql.text('CREATE TABLE `Shelved` (`id` INTEGER PRIMARY KEY)'));
    await querier.run(sql.text('CREATE TABLE `Tagged` (`id` INTEGER PRIMARY KEY)'));
    await querier.run(
      sql.text(
        'CREATE TABLE `ShelvedTagged` (`id` INTEGER PRIMARY KEY, `shelvedId` INTEGER, `taggedId` INTEGER, `deletedAt` INTEGER)',
      ),
    );
    await querier.insertMany(Tagged, tagged(1, 2, 3, 4));
    await querier.insertOne(Shelved, { id: 1, tags: tagged(1, 2, 3) });
    await querier.insertOne(ShelvedTagged, { shelvedId: 1, taggedId: 4, deletedAt: 1 });
    return querier;
  }

  it('should remove the unlisted ones, soft-deleted included, however long the list', async () => {
    const querier = await shelved();
    vi.spyOn(querier.dialect, 'keyListCapacity').mockReturnValue(2);

    await querier.updateOneById(Shelved, 1, { tags: tagged(1, 2, 3) });

    const links = await querier.findMany(ShelvedTagged, { $sort: { taggedId: 1 } }, { filters: false });
    expect(links.map((link) => link.taggedId)).toEqual([1, 2, 3]);
  });
});

/** A versioned row, whose upsert reads before it writes. */
@Entity({ filters: { mine: { where: { mine: true } } } })
class HiddenVersion {
  [versionKey]?: 'version';

  @Field(f.number().id())
  id!: number;

  @Field(f.boolean())
  mine!: boolean;

  @Field(f.version())
  version?: number;
}

it('should update the row a filter hides where an upsert reads first', async () => {
  const pool = new SqliteQuerierPool(':memory:');
  await pool.withQuerier((querier) =>
    querier.run(sql.text('CREATE TABLE `HiddenVersion` (`id` INTEGER PRIMARY KEY, `mine` INTEGER, `version` INTEGER)')),
  );
  await pool.insertOne(HiddenVersion, { id: 1, mine: false, version: 1 });

  await pool.upsertOne(HiddenVersion, { $conflict: { id: true } }, { id: 1, mine: true, version: 1 });

  expect(await pool.findMany(HiddenVersion, {})).toMatchObject([{ id: 1, mine: true, version: 2 }]);
});

describe('cascade delegation', () => {
  const pool = new SqliteQuerierPool(':memory:');
  let querier: Awaited<ReturnType<typeof pool.getQuerier>>;

  beforeEach(async () => {
    querier = await pool.getQuerier();
    for (const table of ['DelegatedChild', 'DelegatedParent', 'WalkedChild', 'WalkedParent', 'WalkedNode']) {
      await querier.run(sql.text(`DROP TABLE IF EXISTS \`${table}\``));
    }
    await querier.run(sql.text('CREATE TABLE `DelegatedParent` (`id` INTEGER PRIMARY KEY, `name` TEXT)'));
    await querier.run(
      sql.text(
        'CREATE TABLE `DelegatedChild` (`id` INTEGER PRIMARY KEY, `parentId` INTEGER REFERENCES `DelegatedParent`(`id`) ON DELETE CASCADE)',
      ),
    );
    await querier.run(sql.text('CREATE TABLE `WalkedNode` (`id` INTEGER PRIMARY KEY, `parentId` INTEGER)'));
    await querier.run(sql.text('CREATE TABLE `WalkedParent` (`id` INTEGER PRIMARY KEY, `name` TEXT)'));
    await querier.run(
      sql.text(
        'CREATE TABLE `WalkedChild` (`id` INTEGER PRIMARY KEY, `parentId` INTEGER REFERENCES `WalkedParent`(`id`))',
      ),
    );
  });

  it('should leave a declared ON DELETE CASCADE to the database, in one statement', async () => {
    await querier.insertOne(DelegatedParent, { id: 1, name: 'p' });
    await querier.insertMany(DelegatedChild, [
      { id: 1, parentId: 1 },
      { id: 2, parentId: 1 },
    ]);
    const execute = vi.spyOn(querier, 'execute');

    const changes = await querier.deleteMany(DelegatedParent, { $where: { id: 1 } });

    expect(changes).toBe(1);
    // No statement mentions the children at all: with no `cascade: 'delete'` there is nothing to walk, so
    // the constraint is what removes them. Nothing needs the ids, so they are never looked up either: one
    // statement, the one the caller asked for.
    expect(execute.mock.calls).toEqual([['DELETE FROM `DelegatedParent` WHERE `id` = ?', [1]]]);
    // The rows are gone regardless of who removed them, which is the part that matters.
    expect(await querier.findMany(DelegatedChild, { $select: { id: true } })).toEqual([]);
  });

  it('should walk the relation itself when no action is declared', async () => {
    await querier.insertOne(WalkedParent, { id: 1, name: 'p' });
    await querier.insertMany(WalkedChild, [
      { id: 1, parentId: 1 },
      { id: 2, parentId: 1 },
    ]);
    const execute = vi.spyOn(querier, 'execute');

    const changes = await querier.deleteMany(WalkedParent, { $where: { id: 1 } });

    expect(changes).toBe(1);
    // The parent's ids are materialized because the children have to be reached while it still names
    // them, and the children go first: the reverse order is what a real constraint rejects. The
    // children themselves cascade onto nothing, so removing them takes the one statement.
    expect(execute.mock.calls).toEqual([
      ['BEGIN TRANSACTION'],
      ['SELECT `id` FROM `WalkedParent` WHERE `id` = ?', [1]],
      ['DELETE FROM `WalkedChild` WHERE `parentId` IN (?)', [1]],
      ['DELETE FROM `WalkedParent` WHERE `id` IN (?)', [1]],
      ['COMMIT'],
    ]);
    expect(await querier.findMany(WalkedChild, { $select: { id: true } })).toEqual([]);
  });

  it("should end where rows are each other's children", async () => {
    await querier.insertMany(WalkedNode, [
      { id: 1, parentId: 2 },
      { id: 2, parentId: 1 },
      { id: 3, parentId: null },
    ]);

    expect(await querier.deleteMany(WalkedNode, { $where: { id: 1 } })).toBe(1);

    expect(await querier.findMany(WalkedNode, { $select: { id: true } })).toEqual([{ id: 3 }]);
  });

  /**
   * Only MySQL takes `ORDER BY`/`LIMIT` on a DELETE, so a paged delete has to resolve the rows it
   * settled on and name them. Without this the shortcut above would quietly delete everything the
   * predicate matches on every other engine.
   */
  it('should settle a paged delete on its own rows first', async () => {
    await querier.insertMany(DelegatedParent, [
      { id: 1, name: 'p' },
      { id: 2, name: 'p' },
    ]);
    const execute = vi.spyOn(querier, 'execute');

    const changes = await querier.deleteMany(DelegatedParent, { $where: { name: 'p' }, $limit: 1 });

    expect(changes).toBe(1);
    expect(execute.mock.calls).toEqual([
      ['BEGIN TRANSACTION'],
      ['SELECT `id` FROM `DelegatedParent` WHERE `name` = ? LIMIT 1', ['p']],
      ['DELETE FROM `DelegatedParent` WHERE `id` IN (?)', [1]],
      ['COMMIT'],
    ]);
  });

  /** `ORDER BY`/`LIMIT` on an UPDATE is MySQL's alone too, so a paged update settles the same way. */
  it('should settle a paged update on its own rows first', async () => {
    await querier.insertMany(DelegatedParent, [
      { id: 1, name: 'p' },
      { id: 2, name: 'p' },
    ]);
    const execute = vi.spyOn(querier, 'execute');

    const changes = await querier.updateMany(DelegatedParent, { $where: { name: 'p' }, $limit: 1 }, { name: 'q' });

    expect(changes).toBe(1);
    expect(execute.mock.calls).toEqual([
      ['BEGIN TRANSACTION'],
      ['SELECT `id` FROM `DelegatedParent` WHERE `name` = ? LIMIT 1', ['p']],
      ['UPDATE `DelegatedParent` SET `name` = ? WHERE `id` IN (?)', ['q', 1]],
      ['COMMIT'],
    ]);
    // the other row is untouched, which is the whole point of settling first
    await expect(querier.count(DelegatedParent, { $where: { name: 'p' } })).resolves.toBe(1);
  });

  /** Nothing matched, so there is no statement to issue - and no unfiltered one to issue by mistake. */
  it('should issue no update when a paged update settles on no rows', async () => {
    const execute = vi.spyOn(querier, 'execute');

    await expect(
      querier.updateMany(DelegatedParent, { $where: { name: 'absent' }, $limit: 1 }, { name: 'q' }),
    ).resolves.toBe(0);
    expect(execute.mock.calls).toEqual([
      ['BEGIN TRANSACTION'],
      ['SELECT `id` FROM `DelegatedParent` WHERE `name` = ? LIMIT 1', ['absent']],
      ['COMMIT'],
    ]);
  });

  /**
   * A nullish id reduces to `{ $where: undefined }`, which is no filter at all: unguarded, these
   * address every row. `insertOne` returns `undefined` when it cannot determine an id, so this is
   * reachable by passing that straight on.
   */
  it('should refuse a nullish id rather than address every row', async () => {
    await querier.insertMany(DelegatedParent, [
      { id: 1, name: 'p' },
      { id: 2, name: 'p' },
    ]);
    const nothing = undefined;

    await expect(querier.deleteOneById(DelegatedParent, nothing)).rejects.toThrow(
      "'DelegatedParent' was addressed by id, but the id is undefined",
    );
    await expect(querier.updateOneById(DelegatedParent, nothing, { name: 'q' })).rejects.toThrow('addressed by id');
    await expect(querier.findOneById(DelegatedParent, nothing)).rejects.toThrow('addressed by id');
    await expect(querier.restoreOneById(DelegatedParent, nothing)).rejects.toThrow('addressed by id');

    await expect(querier.count(DelegatedParent)).resolves.toBe(2);
  });
});
