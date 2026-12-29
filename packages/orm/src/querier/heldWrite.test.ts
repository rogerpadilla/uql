// Writes held to policies reading what a write itself moves: each case once let through a row, or refused one, that a
// database holding the same policy would not.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withContext } from '../context/context.js';
import { Computed, defineView, Entity, f, Field, ManyToOne, OneToMany } from '../entity/index.js';
import { Migrator } from '../migrate/migrator.js';
import { $context } from '../query/contextRefs.js';
import { NodeSqliteQuerierPool } from '../sqlite/nodeSqliteQuerierPool.js';
import { sql } from '../util/sql.js';
import { queryErrorKind } from './queryError.js';

/** A policy on a column the database computes, which no payload holds. */
@Entity({ policies: [{ must: { total: 10 } }] })
class HeldSum {
  @Field(f.number().id()) id!: number;
  @Field(f.number()) a!: number;
  @Field(f.number()) b!: number;
  @Computed((sum) => f.number().as(sql`${sum.a} + ${sum.b}`)) readonly total?: number;
}

@Entity({
  policies: [
    { allow: {}, ops: ['read', 'update', 'delete'] },
    { allow: { signs: { by: 'boss' } }, ops: ['insert'] },
  ],
})
class HeldDoc {
  @Field(f.number().id()) id!: number;
  @OneToMany(() => HeldSign, { mappedBy: (sign) => sign.doc, cascade: true }) signs?: HeldSign[];
}

@Entity()
class HeldSign {
  @Field(f.number().id()) id!: number;
  @Field(f.string()) by!: string;
  @Field(f.number().nullable()) docId?: number | null;
  @ManyToOne(() => HeldDoc, { references: (sign) => sign.docId }) doc?: HeldDoc;
}

@Entity()
class HeldClub {
  @Field(f.number().id()) id!: number;
  @OneToMany(() => HeldMember, { mappedBy: (member) => member.club }) members?: HeldMember[];
  @OneToMany(() => HeldSeat, { mappedBy: (seat) => seat.club }) seats?: HeldSeat[];
}

/** Written by a club's members, and by none it banned; a member gone is no member. */
@Entity({
  policies: [
    { allow: {}, ops: ['read', 'delete'] },
    { allow: { $new: { club: { members: { userId: $context.userId } } } }, ops: ['insert', 'update'] },
    { must: { $new: { $not: [{ club: { members: { userId: $context.userId, role: 'banned' } } }] } }, ops: ['update'] },
    { allow: {}, when: { system: true } },
  ],
})
class HeldMember {
  @Field(f.number().id()) id!: number;
  @Field(f.number()) clubId!: number;
  @Field(f.string()) userId!: string;
  @Field(f.string().nullable()) role?: string | null;
  @Field(f.string().nullable()) nick?: string | null;
  @Field(f.date().nullable().softDelete()) deletedAt?: Date | null;
  @ManyToOne(() => HeldClub, { references: (member) => member.clubId }) club?: HeldClub;
}

/** Held through a relation to its own policies, as a native database's `EXISTS` is. */
@Entity({ policies: [{ must: { tenantCode: $context.tenantCode } }] })
class HeldBoard {
  @Field(f.number().id()) id!: number;
  @Field(f.string()) tenantCode!: string;
}

@Entity({ policies: [{ must: { board: { id: { $gt: 0 } } } }] })
class HeldCard {
  @Field(f.number().id()) id!: number;
  @Field(f.number()) boardId!: number;
  @ManyToOne(() => HeldBoard, { references: (card) => card.boardId }) board?: HeldBoard;
}

/** The members again, off the same table, and through a view of it. */
@Entity({
  name: 'HeldMember',
  policies: [{ allow: { club: { seats: { userId: $context.userId } } }, ops: ['insert'] }],
})
class HeldMemberAgain {
  @Field(f.number().id()) id!: number;
  @Field(f.number()) clubId!: number;
  @Field(f.string()) userId!: string;
  @ManyToOne(() => HeldClub, { references: (member) => member.clubId }) club?: HeldClub;
}

const HeldSeats = defineView({
  name: 'HeldSeats',
  from: () => HeldMember,
  find: { $select: { id: true, clubId: true, userId: true } },
});

@Entity({ name: 'HeldMember' })
class HeldSeat {
  @Field(f.number().id()) id!: number;
  @Field(f.number()) clubId!: number;
  @Field(f.string()) userId!: string;
  @ManyToOne(() => HeldClub, { references: (seat) => seat.clubId }) club?: HeldClub;
}

const pool = new NodeSqliteQuerierPool(':memory:');
const as = <T>(userId: string, run: () => Promise<T>) => withContext({ userId }, run);
const asSystem = <T>(run: () => Promise<T>) => withContext({ system: true }, run);
const refusal = (run: Promise<unknown>) => run.then(() => 'written', queryErrorKind);

const entities = [HeldSum, HeldDoc, HeldSign, HeldClub, HeldMember, HeldBoard, HeldCard];

beforeAll(async () => {
  await new Migrator(pool, { entities }).sync({ safe: false });
  await pool.insertMany(HeldClub, [{ id: 1 }, { id: 2 }]);
  await asSystem(() =>
    pool.insertMany(HeldMember, [
      { id: 1, clubId: 1, userId: 'ana', role: 'admin' },
      { id: 2, clubId: 1, userId: 'bad', role: 'banned' },
      { id: 3, clubId: 2, userId: 'gone', deletedAt: new Date(0) },
      // Lets the banned one in but for the ban, which is then all that refuses it.
      { id: 5, clubId: 1, userId: 'bad' },
    ]),
  );
});

afterAll(() => pool.end());

describe('a check on what the database computes', () => {
  it('should read it back, a payload having no say in it', async () => {
    expect(await refusal(pool.insertOne(HeldSum, { id: 1, a: 9, b: 9 }))).toBe('security');
    await pool.insertOne(HeldSum, { id: 1, a: 9, b: 1 });
    expect(await refusal(pool.updateOneById(HeldSum, 1, { a: 5 }))).toBe('security');
    expect(await pool.updateOneById(HeldSum, 1, { a: 9 })).toBe(1);
  });
});

describe('a check on the rows a write brings along', () => {
  it('should hold a parent before the children it is saved with', async () => {
    const signed = { id: 1, signs: [{ id: 1, by: 'boss' }] };
    expect(await refusal(pool.insertOne(HeldDoc, signed))).toBe('security');
    expect(await pool.count(HeldDoc)).toBe(0);
  });
});

describe('a check reading a relation held to policies of its own', () => {
  it("should refuse a row written under another tenant's, and take one under its own", async () => {
    const asTenant = <T>(tenantCode: string, run: () => Promise<T>) => withContext({ tenantCode }, run);
    await asTenant('mine', () => pool.insertOne(HeldBoard, { id: 1, tenantCode: 'mine' }));
    await asTenant('theirs', () => pool.insertOne(HeldBoard, { id: 2, tenantCode: 'theirs' }));

    const inserted = (boardId: number) => asTenant('mine', () => pool.insertOne(HeldCard, { id: 1, boardId }));
    expect(await refusal(inserted(2))).toBe('security');
    await inserted(1);
    expect(await refusal(asTenant('mine', () => pool.updateOneById(HeldCard, 1, { boardId: 2 })))).toBe('security');
    expect(await asTenant('mine', () => pool.findMany(HeldCard, {}))).toEqual([{ id: 1, boardId: 1 }]);
    expect(await asTenant('theirs', () => pool.findMany(HeldCard, {}))).toEqual([]);
  });
});

describe('a check reading its own table back', () => {
  const row = { clubId: 1, userId: 'ana', role: 'admin' };

  it('should let the one member send its whole row back, changed where the check reads nothing', async () => {
    expect(await as('ana', () => pool.updateOneById(HeldMember, 1, { ...row, nick: 'a' }))).toBe(1);
    expect(await as('ana', () => pool.saveOne(HeldMember, { id: 1, ...row, nick: 'b' }))).toBe(1);
  });

  it('should not let a row lift by its own change what the check negates', async () => {
    expect(await refusal(as('bad', () => pool.updateOneById(HeldMember, 2, { role: 'member' })))).toBe('security');
    const reported = { returning: { id: true } } as const;
    expect(
      await refusal(as('bad', () => pool.updateMany(HeldMember, { $where: { id: 2 } }, { role: null }, reported))),
    ).toBe('security');
    expect(await refusal(as('bad', () => pool.deleteOneById(HeldMember, 2)))).toBe('security');
  });

  it('should not let a member gone bring itself back', async () => {
    expect(await refusal(as('gone', () => pool.restoreMany(HeldMember, { $where: { id: 3 } })))).toBe('security');
  });

  it('should let a member remove another, and not itself by its own word', async () => {
    await asSystem(() => pool.insertOne(HeldMember, { id: 4, clubId: 1, userId: 'bob' }));
    expect(await as('ana', () => pool.deleteOneById(HeldMember, 4))).toBe(1);
    expect(await refusal(as('ana', () => pool.deleteOneById(HeldMember, 1)))).toBe('security');
  });

  it('should take a row as moved by raw SQL, whose value it does not say', async () => {
    const move = (to: number) => as('ana', () => pool.updateOneById(HeldMember, 1, { clubId: sql`${to}` }));
    expect(await refusal(move(2))).toBe('security');
    expect(await pool.count(HeldMember, { $where: { id: 1, clubId: 1 } })).toBe(1);
  });

  it('should report the rows an update wrote, read first to tell which it moves', async () => {
    const report = (patch: Partial<HeldMember>) =>
      as('ana', () => pool.updateMany(HeldMember, { $where: { id: 1 } }, patch, { returning: { nick: true } }));
    expect(await report({ clubId: 1, nick: 'c' })).toEqual([{ nick: 'c' }]);
    expect(await refusal(report({ clubId: 2, nick: 'd' }))).toBe('security');
  });

  it('should know its table by another class, and through a view of it', async () => {
    const eve = { id: 9, clubId: 2, userId: 'eve' };
    expect(await refusal(as('eve', () => pool.insertOne(HeldMemberAgain, eve)))).toBe('security');
    expect(await pool.count(HeldSeats, { $where: { userId: 'eve' } })).toBe(0);
  });

  it('should take more rows than one statement binds', async () => {
    const many = Array.from({ length: 20_000 }, (_, at) => ({ id: 100 + at, clubId: 1, userId: `u${at}` }));
    expect(await as('ana', () => pool.insertMany(HeldMember, many))).toHaveLength(many.length);
  });
});
