import { describe, expect, it } from 'vitest';
import { Computed, defineView, Entity, f, Field, getMeta, ManyToMany, ManyToOne, OneToMany } from '../entity/index.js';
import { renderPolicies } from '../migrate/policySql.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import type { Type } from '../type/index.js';
import { refs, sql } from '../util/sql.js';
import { readBack } from './policyGraph.js';

@Entity()
class Team {
  @Field(f.number().autoIncrement()) id?: number;
  @OneToMany(() => Seat, { mappedBy: (seat) => seat.team }) seats?: Seat[];
  @ManyToMany(() => Seat, { through: () => SeatLink }) guests?: Seat[];
  @Field(f.number().nullable()) rowId?: number | null;
  @ManyToOne(() => SeatRow, { references: (team) => team.rowId }) row?: InstanceType<typeof SeatRow>;
}

@Entity()
class SeatLink {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => Seat)) seatId!: number;
  @Field(f.references(() => Team)) teamId!: number;
  @ManyToOne(() => Team, { references: (link) => link.teamId }) team?: Team;
}

const SeatRow = defineView({
  name: 'SeatRow',
  from: () => Seat,
  find: { $select: { id: true, userId: true }, $where: { userId: 1 } },
});

@Entity({ indexes: (seat, index) => [index([seat.title], { type: 'fulltext' })] })
class Seat {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number()) teamId!: number;
  @Field(f.number().nullable()) userId?: number | null;
  @Field(f.number().nullable()) hostId?: number | null;
  @Field(f.string().nullable()) title?: string | null;
  @Field(f.string().nullable()) nick?: string | null;
  @Computed((seat) => f.string().as(sql`upper(${seat.title})`)) readonly shout?: string;
  @ManyToOne(() => Team, { references: (seat) => seat.teamId }) team?: Team;
}

/** Each reads the other to be read, which never ends. */
@Entity({ policies: [{ allow: { back: { id: 1 } } }] })
class CircleA {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) backId?: number | null;
  @ManyToOne(() => CircleB, { references: (a) => a.backId }) back?: CircleB;
}

@Entity({ policies: [{ allow: { back: { id: 1 } } }] })
class CircleB {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) backId?: number | null;
  @ManyToOne(() => CircleA, { references: (b) => b.backId }) back?: CircleA;
}

/** Read through a filter only a call answers, which hides the circle from what is declared. */
@Entity({ filters: { named: { where: () => ({ back: { id: 1 } }) } } })
class CircleC {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) backId?: number | null;
  @ManyToOne(() => CircleC, { references: (c) => c.backId }) back?: CircleC;
}

const seat = getMeta(Seat);
const back = (where: object) => readBack(seat, where, () => []);
const updating = (seats: object, row: object) => Object.keys(row).some(back({ team: { seats } }).reads);

describe('readBack', () => {
  it('should ask of an inserted row wherever the check comes back to its table, and never where it does not', () => {
    expect(back({ team: { seats: { userId: 1 } } }).any).toBe(true);
    expect(back({ team: { id: 1 } }).any).toBe(false);
    expect(back({ team: { seats: { $size: 1 } } }).any).toBe(true);
  });

  it('should tell a check another row could break, negated or counted, from one a row can only make hold', () => {
    expect(back({ team: { seats: { userId: 1 } } }).byAbsence).toBe(false);
    expect(back({ $not: [{ team: { seats: { userId: 1 } } }] }).byAbsence).toBe(true);
    expect(back({ team: { seats: { $size: { $lte: 3 } } } }).byAbsence).toBe(true);
  });

  it("should follow what a relation's rows are held to, its filters and policies", () => {
    const scoped = readBack(getMeta(Team), { seats: {} }, () => []);
    expect(scoped.any).toBe(false);
    const held = readBack(seat, { team: {} }, (meta) =>
      meta.entity.name === 'Team' ? [{ seats: { hostId: 1 } }] : [],
    );
    expect([held.reads('hostId'), held.reads('nick')]).toEqual([true, false]);
  });

  it('should know its table through a plain view of it, any field of which it may read', () => {
    const { any, reads } = back({ team: { row: {} } });
    expect([any, reads('nick')]).toEqual([true, true]);
  });

  it('should know a junction by the key it reaches its rows through', () => {
    const { reads } = readBack(getMeta(SeatLink), { team: { guests: {} } }, () => []);
    expect([reads('teamId'), reads('id')]).toEqual([true, false]);
  });

  it('should ask of an update only where it sets what the check reads on the way back', () => {
    expect(updating({ userId: 1 }, { userId: 1 })).toBe(true);
    expect(updating({ userId: 1 }, { teamId: 2 })).toBe(true);
    expect(updating({ userId: 1 }, { nick: 'a' })).toBe(false);
    expect(updating({ $size: { $gte: 1 } }, { nick: 'a' })).toBe(false);
  });

  it('should count a field another is compared with', () => {
    expect(updating({ userId: refs(Seat).hostId }, { hostId: 1 })).toBe(true);
    expect(updating({ userId: { $eq: refs(Seat).hostId } }, { hostId: 1 })).toBe(true);
    expect(updating({ userId: refs(Seat).hostId }, { nick: 'a' })).toBe(false);
  });

  it.each([
    ['an operator holding SQL', { userId: { $gt: sql`nick` } }],
    ['SQL in a group', { $or: [{ userId: 1 }, sql`nick = 'a'`] }],
    ['a subquery', { $exists: sql`SELECT 1` }],
    ['a computed field', { shout: 'A' }],
    ['a text search', { $text: { $value: 'a' } }],
  ])('should take any field as read by what names none: %s', (_, seats) => {
    expect(updating(seats, { nick: 'a' })).toBe(true);
  });
});

describe('scopes reading each other in a circle', () => {
  const dialect = new SqliteDialect();
  const read = <E extends object>(entity: Type<E>) => dialect.find(dialect.createContext(), entity, {});
  const circle = "the policies and filters of 'CircleA', then 'CircleB', then 'CircleA' read each other in a circle";

  it('should be refused by name, read by the querier or installed in the database', () => {
    expect(() => read(CircleA)).toThrow(circle);
    const native = new PostgresDialect({ policies: 'native' });
    expect(() => renderPolicies(native, getMeta(CircleA), () => 'integer')).toThrow(circle);
  });

  it('should be refused where a filter written as a callback makes one', () => {
    expect(() => read(CircleC)).toThrow(
      "the policies and filters of 'CircleC', then 'CircleC' read each other in a circle",
    );
  });
});
