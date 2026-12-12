// One rule on every engine: a value-typed column reads and writes as the type it declares, the codec converting
// at each edge without a dialect knowing the type. Real Temporal, from the polyfill so every Node in CI runs it.

import { randomUUID } from 'node:crypto';
import { Temporal } from 'temporal-polyfill';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEntity, f } from '../entity/index.js';
import { Migrator } from '../migrate/migrator.js';
import { MongodbQuerierPool } from '../mongodb/mongodbQuerierPool.js';
import { mongoUri, provisioningTimeout } from '../test/index.js';
import { sqlPools, syncedPool } from '../test/sqlPools.js';
import type { QueryWhere, UniversalQuerier } from '../type/index.js';

// A day must not move with the process's zone: UTC+14, where a driver reading a DATE as local midnight is a day off.
process.env['TZ'] = 'Pacific/Kiritimati';

/** A string value type: an email address. */
class Email {
  constructor(readonly address: string) {}
  static from(text: string): Email {
    return new Email(text);
  }
  toJSON(): string {
    return this.address;
  }
}

/** An exact decimal value type: money, stored as the decimal's text. */
class Money {
  constructor(readonly amount: string) {}
  static from(text: string): Money {
    return new Money(text);
  }
  toJSON(): string {
    return this.amount;
  }
}

/** A numeric value type: a tally, stored as a number. */
class Tally {
  constructor(readonly n: number) {}
  static from(text: string): Tally {
    return new Tally(Number(text));
  }
  toJSON(): string {
    return String(this.n);
  }
}

const VtEvent = defineEntity({
  name: 'VtEvent',
  fields: {
    id: f.string().id().onInsert(randomUUID),
    name: f.string(),
    day: f.column('date').of(Temporal.PlainDate),
    at: f.date().of(Temporal.Instant),
    opens: f.column('time').of(Temporal.PlainTime),
    email: f.string().of(Email),
    price: f.decimal(12, 2).of(Money),
    tally: f.number().of(Tally),
    qty: f.number(),
    tag: f.string().of(Email).nullable(),
  },
});
type VtEvent = InstanceType<typeof VtEvent>;

const VtDefault = defineEntity({
  name: 'VtDefault',
  fields: {
    id: f.string().id().onInsert(randomUUID),
    day: f.column('date').of(Temporal.PlainDate).default(Temporal.PlainDate.from('2026-01-01')),
  },
});

const VtParent = defineEntity({
  name: 'VtParent',
  fields: { id: f.string().id().onInsert(randomUUID), name: f.string() },
}).relations(
  (rel) => ({ children: () => rel.oneToMany(VtChild, { mappedBy: (child) => child.parent }) }),
  (parent) => ({ topTally: () => parent.children.max((child) => child.tally) }),
);

const VtChild = defineEntity({
  name: 'VtChild',
  fields: { id: f.string().id().onInsert(randomUUID), parentId: f.string(), tally: f.number().of(Tally) },
}).relations((rel) => ({ parent: () => rel.manyToOne(VtParent, { references: (child) => child.parentId }) }));

const AT = Temporal.Instant.from('2026-12-12T17:16:38.123Z');

const row = (name: string, over: Partial<VtEvent> = {}): Omit<VtEvent, 'id'> => ({
  name,
  day: Temporal.PlainDate.from('2026-12-12'),
  at: AT,
  opens: Temporal.PlainTime.from('09:30:15'),
  email: new Email(`${name}@example.com`),
  price: new Money('1234.56'),
  tally: new Tally(7),
  qty: 5,
  tag: null,
  ...over,
});

const days = (...isos: string[]) => isos.map((iso) => Temporal.PlainDate.from(iso));

function suite(pool: () => UniversalQuerier) {
  it('should write and read each value type as the type it declares', async () => {
    const id = await pool().insertOne(VtEvent, row('read'));
    const found = await pool().findOneById(VtEvent, id);

    expect(found?.day).toBeInstanceOf(Temporal.PlainDate);
    expect(found?.day.toString()).toBe('2026-12-12');
    expect(found?.at).toBeInstanceOf(Temporal.Instant);
    expect(found?.at.equals(AT)).toBe(true);
    expect(found?.opens).toBeInstanceOf(Temporal.PlainTime);
    expect(found?.opens.toString()).toBe('09:30:15');
    expect(found?.email).toEqual(new Email('read@example.com'));
    expect(Number(found?.price.amount)).toBe(1234.56);
    expect(found?.tally).toEqual(new Tally(7));

    const [all] = await pool().findMany(VtEvent, { $where: { name: 'read' } });
    expect(all?.day.toString()).toBe('2026-12-12');
    expect(all?.at.equals(AT)).toBe(true);
  });

  it('should keep a day exact at its edges, and an instant to the millisecond', async () => {
    const edges = days('1969-07-20', '2024-02-29', '9999-12-31');
    await pool().insertMany(
      VtEvent,
      edges.map((day) => row('edge', { day, at: Temporal.Instant.from('2026-07-20T20:17:40.123456789Z') })),
    );
    const found = await pool().findMany(VtEvent, { $where: { name: 'edge' }, $sort: { day: 'asc' } });

    expect(found.map((it) => it.day.toString())).toEqual(edges.map(String));
    // A timestamp holds what a `Date` does: the nanoseconds past the millisecond are not kept.
    expect(found.map((it) => it.at.toString())).toEqual(edges.map(() => '2026-07-20T20:17:40.123Z'));
  });

  it('should compare by the column value', async () => {
    await pool().insertMany(VtEvent, [
      row('cmp', { day: Temporal.PlainDate.from('2026-03-01'), tally: new Tally(3) }),
      row('cmp', { day: Temporal.PlainDate.from('2026-06-01'), tally: new Tally(9) }),
    ]);
    const count = (where: QueryWhere<VtEvent>) => pool().count(VtEvent, { $where: { name: 'cmp', ...where } });

    expect(await count({ day: Temporal.PlainDate.from('2026-03-01') })).toBe(1);
    expect(await count({ day: { $gt: Temporal.PlainDate.from('2026-03-01') } })).toBe(1);
    expect(
      await count({
        day: { $between: [Temporal.PlainDate.from('2026-02-01'), Temporal.PlainDate.from('2026-04-01')] },
      }),
    ).toBe(1);
    expect(await count({ day: { $in: days('2026-06-01', '2027-01-01') } })).toBe(1);
    expect(await count({ day: { $not: { $eq: Temporal.PlainDate.from('2026-03-01') } } })).toBe(1);
    expect(await count({ at: { $lte: AT } })).toBe(2);
    expect(await count({ opens: Temporal.PlainTime.from('09:30:15') })).toBe(2);
    expect(await count({ email: new Email('cmp@example.com') })).toBe(2);
    expect(await count({ price: new Money('1234.56') })).toBe(2);
    expect(await count({ tally: { $gt: new Tally(5) } })).toBe(1);
    expect(await count({ tag: { $isNull: true } })).toBe(2);
  });

  it('should page by a value-typed key, its cursor carrying the column value', async () => {
    await pool().insertMany(VtEvent, [
      row('page', { day: Temporal.PlainDate.from('2026-01-01') }),
      row('page', { day: Temporal.PlainDate.from('2026-01-02') }),
      row('page', { day: Temporal.PlainDate.from('2026-01-03') }),
    ]);
    const query = { $where: { name: 'page' }, $sort: { day: 'asc', id: 'asc' }, $limit: 2 } as const;
    const first = await pool().findManyPage(VtEvent, query);
    const second = await pool().findManyPage(VtEvent, { ...query, $after: first.endCursor });

    expect(first.items.map((it) => it.day.toString())).toEqual(['2026-01-01', '2026-01-02']);
    expect(second.items.map((it) => it.day.toString())).toEqual(['2026-01-03']);
  });

  it('should update a value-typed column and read it back', async () => {
    const id = await pool().insertOne(VtEvent, row('upd'));
    await pool().updateOneById(VtEvent, id, {
      day: Temporal.PlainDate.from('2027-01-01'),
      price: new Money('99.99'),
      tally: new Tally(42),
    });
    const found = await pool().findOneById(VtEvent, id);

    expect(found?.day.toString()).toBe('2027-01-01');
    expect(Number(found?.price.amount)).toBe(99.99);
    expect(found?.tally.n).toBe(42);
  });

  it('should fill a value-typed default and read it back as the type', async () => {
    const id = await pool().insertOne(VtDefault, {});
    const found = await pool().findOneById(VtDefault, id);

    expect(found?.day).toBeInstanceOf(Temporal.PlainDate);
    expect(found?.day.toString()).toBe('2026-01-01');
  });

  it('should keep the value type through a min/max, a total reading as a plain number', async () => {
    await pool().insertMany(VtEvent, [
      row('agg', { day: Temporal.PlainDate.from('2026-02-01'), tally: new Tally(3) }),
      row('agg', { day: Temporal.PlainDate.from('2026-05-01'), tally: new Tally(9) }),
    ]);
    const [group] = await pool().aggregate(VtEvent, {
      $where: { name: 'agg' },
      $group: { name: true },
      $select: {
        first: { $min: { day: true } },
        hi: { $max: { tally: true } },
        total: { $sum: { qty: true } },
        lowTag: { $min: { tag: true } },
      },
    });

    expect(group?.first).toBeInstanceOf(Temporal.PlainDate);
    expect(group?.first?.toString()).toBe('2026-02-01');
    expect(group?.hi).toEqual(new Tally(9));
    expect(group).toMatchObject({ total: 10, lowTag: null });
  });

  it('should filter a value-typed aggregate result through $having', async () => {
    await pool().insertMany(VtEvent, [row('having', { tally: new Tally(3) }), row('having', { tally: new Tally(9) })]);
    const groups = await pool().aggregate(VtEvent, {
      $where: { name: 'having' },
      $group: { tally: true },
      $select: { lo: { $min: { tally: true } } },
      $having: { lo: { $gt: new Tally(5) } },
    });

    expect(groups.map((it) => it.lo)).toEqual([new Tally(9)]);
  });

  it('should total a value-typed column as a plain number on every engine', async () => {
    await pool().insertMany(VtEvent, [row('sum', { tally: new Tally(3) }), row('sum', { tally: new Tally(9) })]);
    // Totalling a value-typed column is only reachable untyped; every engine widens past the type alike.
    const [group] = await pool().aggregate(VtEvent, {
      $where: { name: 'sum' },
      $group: { name: true },
      $select: { total: { $sum: { tally: true } } },
    } as never);

    expect((group as { total: unknown }).total).toBe(12);
  });

  it('should compare a value-typed relation aggregate by the column value', async () => {
    const parentId = await pool().insertOne(VtParent, { name: 'rel' });
    await pool().insertMany(VtChild, [
      { parentId, tally: new Tally(3) },
      { parentId, tally: new Tally(9) },
    ]);

    const hit = await pool().findMany(VtParent, {
      $select: { topTally: true },
      $where: { name: 'rel', topTally: { $gt: new Tally(5) } },
    });
    expect(hit.map((it) => it.topTally)).toEqual([new Tally(9)]);
    const miss = await pool().findMany(VtParent, { $where: { name: 'rel', topTally: { $gt: new Tally(100) } } });
    expect(miss).toHaveLength(0);
  });

  it('should read a nullable value type back as the type, or null', async () => {
    const id = await pool().insertOne(VtEvent, row('nullable', { tag: new Email('tag@example.com') }));
    expect((await pool().findOneById(VtEvent, id))?.tag).toEqual(new Email('tag@example.com'));

    const emptyId = await pool().insertOne(VtEvent, row('nullable-empty'));
    expect((await pool().findOneById(VtEvent, emptyId))?.tag).toBeNull();
  });
}

describe.each(sqlPools('test_value_type'))('a value type on %s', (_engine, connect) => {
  const pool = syncedPool(connect, [VtEvent, VtDefault, VtParent, VtChild]);
  suite(pool);
});

describe('a value type on mongodb', () => {
  const pool = new MongodbQuerierPool(mongoUri('uql_value_type'));
  beforeAll(async () => {
    await pool.withQuerier((querier) => querier.db.dropDatabase());
    await new Migrator(pool, { entities: [VtEvent, VtDefault, VtParent, VtChild] }).sync({ logging: false });
  }, provisioningTimeout);
  afterAll(async () => {
    await pool.withQuerier((querier) => querier.db.dropDatabase());
    await pool.end();
  }, provisioningTimeout);
  suite(() => pool);
});
