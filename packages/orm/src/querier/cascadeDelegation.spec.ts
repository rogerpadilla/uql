import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withContext } from '../context/context.js';
import { defineEntity, Entity, f, Field, ManyToMany, ManyToOne, OneToMany, OneToOne } from '../entity/index.js';
import { $context } from '../query/contextRefs.js';
import { SqliteQuerierPool } from '../sqlite/sqliteQuerierPool.js';
import { syncedPool } from '../test/sqlPools.js';
import { idKey, versionKey } from '../type/index.js';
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

/** Its scores name the match they belong to, so none can be left on no match. */
@Entity()
class Match {
  @Field(f.number().id())
  id!: number;

  @Field(f.string().nullable())
  title?: string | null;

  @OneToMany(() => Score, { mappedBy: (score) => score.match, cascade: 'persist' })
  scores?: Score[];
}

@Entity()
class Score {
  @Field(f.number().id())
  id!: number;

  @Field(f.references(() => Match))
  matchId!: number;

  @ManyToOne(() => Match, { references: (score) => score.matchId })
  match?: Match;
}

it("should refuse an update of a 'persist' relation whose rows cannot be unlinked, before it writes", async () => {
  const pool = new SqliteQuerierPool(':memory:');
  const querier = await pool.getQuerier();
  await querier.run(sql.text('CREATE TABLE `Match` (`id` INTEGER PRIMARY KEY, `title` TEXT)'));
  await querier.run(sql.text('CREATE TABLE `Score` (`id` INTEGER PRIMARY KEY, `matchId` INTEGER NOT NULL)'));
  await querier.insertOne(Match, { id: 1, title: 'a', scores: [{ id: 1, matchId: 1 }] });
  const execute = vi.spyOn(querier, 'execute');

  await expect(querier.updateOneById(Match, 1, { title: 'b', scores: [{ id: 1, matchId: 1 }] })).rejects.toThrow(
    "cannot replace 'Match.scores'",
  );

  expect(execute.mock.calls.filter(([query]) => /^(UPDATE|DELETE|INSERT)/.test(query))).toEqual([]);
  expect(await querier.updateOneById(Match, 1, { title: 'b' })).toBe(1);
});

/** A room's plan is keyed by the room, a desk's place names its floor beside it, and a badge never changes hands. */
@Entity()
class Room {
  [idKey]?: 'floor' | 'number';

  @Field(f.number().id())
  floor!: number;

  @Field(f.number().id())
  number!: number;

  @OneToOne(() => RoomPlan, { mappedBy: (plan) => plan.room, cascade: 'persist' })
  plan?: RoomPlan;

  @OneToMany(() => Place, { mappedBy: (place) => place.room, cascade: 'persist' })
  places?: Place[];

  @OneToMany(() => Plaque, { mappedBy: (plaque) => plaque.room, cascade: 'persist' })
  plaques?: Plaque[];
}

@Entity()
class RoomPlan {
  [idKey]?: 'floor' | 'number';

  @Field(f.number().id())
  floor!: number;

  @Field(f.number().id())
  number!: number;

  @Field(f.string())
  name!: string;

  @OneToOne(() => Room, {
    references: (plan, room) => [
      { local: plan.floor, foreign: room.floor },
      { local: plan.number, foreign: room.number },
    ],
  })
  room?: Room;
}

@Entity()
class Place {
  @Field(f.number().id())
  id!: number;

  @Field(f.number())
  floor!: number;

  @Field(f.number().nullable())
  number?: number | null;

  @ManyToOne(() => Room, {
    references: (place, room) => [
      { local: place.floor, foreign: room.floor },
      { local: place.number, foreign: room.number },
    ],
  })
  room?: Room;
}

@Entity()
class Plaque {
  @Field(f.number().id())
  id!: number;

  @Field(f.number().nullable().updatable(false))
  floor?: number | null;

  @Field(f.number().nullable().updatable(false))
  number?: number | null;

  @ManyToOne(() => Room, {
    references: (plaque, room) => [
      { local: plaque.floor, foreign: room.floor },
      { local: plaque.number, foreign: room.number },
    ],
  })
  room?: Room;
}

describe("a 'persist' relation's unlisted rows", () => {
  const room = { floor: 1, number: 2 };

  async function furnished() {
    const querier = await new SqliteQuerierPool(':memory:').getQuerier();
    for (const table of [
      '`Room` (`floor` INTEGER, `number` INTEGER, PRIMARY KEY (`floor`, `number`))',
      '`RoomPlan` (`floor` INTEGER, `number` INTEGER, `name` TEXT, PRIMARY KEY (`floor`, `number`))',
      '`Place` (`id` INTEGER PRIMARY KEY, `floor` INTEGER NOT NULL, `number` INTEGER)',
      '`Plaque` (`id` INTEGER PRIMARY KEY, `floor` INTEGER, `number` INTEGER)',
    ]) {
      await querier.run(sql.text(`CREATE TABLE ${table}`));
    }
    await querier.insertOne(Room, room);
    return querier;
  }

  it("should save a child keyed by its parent's key, which leaves none out", async () => {
    const querier = await furnished();
    await querier.insertOne(RoomPlan, { ...room, name: 'old' });

    await querier.updateOneById(Room, room, { plan: { ...room, name: 'new' } });

    expect(await querier.findMany(RoomPlan, {})).toEqual([{ ...room, name: 'new' }]);
    await expect(querier.updateOneById(Room, room, { plan: null })).rejects.toThrow("cannot replace 'Room.plan'");
  });

  it('should be unlinked by the columns of their key that take null', async () => {
    const querier = await furnished();
    await querier.insertMany(Place, [
      { id: 1, ...room },
      { id: 2, ...room },
    ]);

    await querier.updateOneById(Room, room, { places: [{ id: 2, ...room }] });

    expect(await querier.findMany(Place, { $sort: { id: 1 } })).toEqual([
      { id: 1, floor: 1, number: null },
      { id: 2, ...room },
    ]);
  });

  it('should be refused where no update may change their key', async () => {
    const querier = await furnished();

    await expect(querier.updateOneById(Room, room, { plaques: [] })).rejects.toThrow("cannot replace 'Room.plaques'");
  });
});

/** A note only its owner may write, and a tune naming its tenant in the keys to its disc and its artist both. */
const Keeper = defineEntity({ name: 'Keeper', fields: { id: f.number().id(), name: f.string().nullable() } }).relations(
  (rel) => ({ notes: () => rel.oneToMany(KeptNote, { mappedBy: (note) => note.owner, cascade: 'persist' }) }),
);
const KeptNote = defineEntity({
  name: 'KeptNote',
  fields: { id: f.number().id(), text: f.string().nullable(), ownerId: f.number().nullable() },
})
  .relations((rel) => ({ owner: () => rel.manyToOne(Keeper, { references: (note) => note.ownerId }) }))
  .policies([{ allow: { ownerId: $context.authorNo } }]);

const Disc = defineEntity({
  name: 'Disc',
  fields: { tenantId: f.number().id(), id: f.number().id() },
}).relations((rel) => ({
  tunes: () => rel.oneToMany(Tune, { mappedBy: (tune) => tune.disc, cascade: 'persist' }),
}));
const Artist = defineEntity({ name: 'Artist', fields: { tenantId: f.number().id(), id: f.number().id() } });
const Tune = defineEntity({
  name: 'Tune',
  fields: {
    id: f.number().id(),
    tenantId: f.number().nullable(),
    discId: f.number().nullable(),
    artistId: f.number().nullable(),
  },
}).relations((rel) => ({
  disc: () =>
    rel.manyToOne(Disc, {
      references: (tune, disc) => [
        { local: tune.tenantId, foreign: disc.tenantId },
        { local: tune.discId, foreign: disc.id },
      ],
    }),
  artist: () =>
    rel.manyToOne(Artist, {
      references: (tune, artist) => [
        { local: tune.tenantId, foreign: artist.tenantId },
        { local: tune.artistId, foreign: artist.id },
      ],
    }),
}));

describe('unlinking', () => {
  const pool = syncedPool(() => new SqliteQuerierPool(':memory:'), [Keeper, KeptNote, Artist, Disc, Tune]);

  it('should write nothing to a row where the update leaves none out, so a policy on its key stands in no way', async () => {
    await withContext({ authorNo: 1 }, async () => {
      await pool().insertOne(Keeper, { id: 1, notes: [{ id: 1, text: 'a' }] });

      await pool().updateOneById(Keeper, 1, { name: 'b', notes: [{ id: 1, text: 'c' }] });

      expect(await pool().findMany(KeptNote, {})).toEqual([{ id: 1, text: 'c', ownerId: 1 }]);
      await expect(pool().updateOneById(Keeper, 1, { notes: [] })).rejects.toThrow("sets 'ownerId'");
    });
  });

  it('should leave a column of the key that another relation reads too', async () => {
    await pool().insertOne(Artist, { tenantId: 1, id: 3 });
    await pool().insertOne(Disc, { tenantId: 1, id: 2 });
    await pool().insertOne(Tune, { id: 1, tenantId: 1, discId: 2, artistId: 3 });

    await pool().updateOneById(Disc, { tenantId: 1, id: 2 }, { tunes: [] });

    expect(await pool().findMany(Tune, {})).toEqual([{ id: 1, tenantId: 1, discId: null, artistId: 3 }]);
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
