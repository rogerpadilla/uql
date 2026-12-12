/**
 * What `.of(Type)` offers and refuses: the row holds what the type's `from` answers, on a string, numeric or date
 * column only, and a decorated property is checked against it. Type-checked by `bun run ts` only.
 */
import { expectTypeOf } from 'vitest';
import { defineEntity, Entity, f, Field } from '../entity/index.js';
import type { ColumnValueOf, Querier, QueryWhere } from '../type/index.js';

class Day {
  constructor(readonly iso: string) {}
  static from(text: string): Day {
    return new Day(text);
  }
  toJSON(): string {
    return this.iso;
  }
}

class Money {
  constructor(readonly amount: string) {}
  static from(text: string): Money {
    return new Money(text);
  }
  toJSON(): string {
    return this.amount;
  }
}

export function ofSwapsTheValueTheRowHolds() {
  const day = f.column('date').of(Day);
  expectTypeOf<ColumnValueOf<typeof day>>().toEqualTypeOf<Day>();
  const stamp = f.date().of(Day);
  expectTypeOf<ColumnValueOf<typeof stamp>>().toEqualTypeOf<Day>();
  const email = f.string().of(Day);
  expectTypeOf<ColumnValueOf<typeof email>>().toEqualTypeOf<Day>();
  const price = f.decimal(12, 2).of(Money);
  expectTypeOf<ColumnValueOf<typeof price>>().toEqualTypeOf<Money>();
  const tally = f.number().of(Money);
  expectTypeOf<ColumnValueOf<typeof tally>>().toEqualTypeOf<Money>();
  // null is still the nullable column's, added where the row is read.
  const nullable = f.column('date').of(Day).nullable();
  expectTypeOf<ColumnValueOf<typeof nullable>>().toEqualTypeOf<Day>();
}

export function ofTakesAPlainAdapterOverALibraryType() {
  // A library type with a string `toJSON()` but no static `from` (decimal.js, big.js) takes an adapter object.
  const price = f.decimal(12, 2).of({ from: (text: string) => new Money(text) });
  expectTypeOf<ColumnValueOf<typeof price>>().toEqualTypeOf<Money>();
}

export function ofTakesAValueTypeOnly() {
  // @ts-expect-error a number is no value type: it has no static from
  f.string().of(42);
  // @ts-expect-error a type whose from answers nothing with toJSON is no value type
  f.string().of({ from: (text: string) => text.length });
  f.string().of(Day);
}

export function ofIsAStringNumericOrDateColumns() {
  // @ts-expect-error a boolean column holds no value type
  f.boolean().of(Day);
  // @ts-expect-error nor a JSON one
  f.json().of(Day);
  // @ts-expect-error nor a vector
  f.vector(3).of(Day);
}

export function aDefaultIsTheValueType() {
  f.column('date').of(Day).default(new Day('2026-01-01'));
  // @ts-expect-error the default is a value of the type, not the column's own
  f.column('date').of(Day).default(new Date());
}

const Event = defineEntity({
  name: 'VtTyped',
  fields: {
    id: f.number().autoIncrement(),
    day: f.column('date').of(Day),
    price: f.decimal(12, 2).of(Money).nullable(),
  },
});
type Event = InstanceType<typeof Event>;

export function aDefinedRowHoldsTheValueType() {
  expectTypeOf<Event['day']>().toEqualTypeOf<Day>();
  expectTypeOf<Event['price']>().toEqualTypeOf<Money | null>();
}

const Temporals = defineEntity({
  name: 'VtTemporal',
  fields: {
    id: f.number().autoIncrement(),
    day: f.column('date').of(Temporal.PlainDate),
    at: f.date().of(Temporal.Instant),
    opens: f.column('time').of(Temporal.PlainTime),
    tally: f.number().of(Money),
  },
});
type Temporals = InstanceType<typeof Temporals>;

export function temporalTypesAreValueTypes() {
  expectTypeOf<Temporals['day']>().toEqualTypeOf<Temporal.PlainDate>();
  expectTypeOf<Temporals['at']>().toEqualTypeOf<Temporal.Instant>();
  expectTypeOf<Temporals['opens']>().toEqualTypeOf<Temporal.PlainTime>();
}

export function aValueTypeComparesAndOrdersButIsNoText() {
  const day = Temporal.PlainDate.from('2026-12-12');
  const compared: QueryWhere<Temporals> = {
    day: { $gte: day, $in: [day], $between: [day, day], $not: { $eq: day } },
    at: { $lt: Temporal.Instant.from('2026-12-12T00:00:00Z') },
  };
  // @ts-expect-error a value type is a value, never text a pattern reads
  const pattern: QueryWhere<Temporals> = { day: { $like: '2026%' } };
  // @ts-expect-error a value type compares with its own type, not the column's
  const own: QueryWhere<Temporals> = { day: new Date() };
  return [compared, pattern, own];
}

declare const querier: Querier;

export async function anAggregateKeepsAValueTypeOnlyWhereItKeepsTheColumn() {
  const [row] = await querier.aggregate(Temporals, { $group: {}, $select: { first: { $min: { day: true } } } });
  expectTypeOf(row!.first).toEqualTypeOf<Temporal.PlainDate | null>();
  // @ts-expect-error a total widens past the value type, so it totals a plain numeric column only
  await querier.aggregate(Temporals, { $group: {}, $select: { total: { $sum: { tally: true } } } });
}

@Entity()
class Decorated {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.column('date').of(Day)) day!: Day;
  // @ts-expect-error the property holds the value type, not the column's own Date
  @Field(f.column('date').of(Day)) wrong!: Date;
}

export type _ = [typeof Event, Decorated, typeof Temporals];
