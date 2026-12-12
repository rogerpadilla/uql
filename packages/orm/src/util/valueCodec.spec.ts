import { Temporal } from 'temporal-polyfill';
import { describe, expect, it } from 'vitest';
import { defineEntity, f, getMeta } from '../entity/index.js';
import { readWireData, readWireQuery, writeWireData } from '../http/wireRow.js';
import { mintCursor, readCursor } from '../querier/cursor.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { sql } from './sql.js';
import { UqlUsageError } from './uqlError.js';
import { resolveCodec } from './valueCodec.js';

class Money {
  constructor(readonly amount: string) {}
  static from(text: string): Money {
    return new Money(text);
  }
  toJSON(): string {
    return this.amount;
  }
}

const { Instant, PlainDate, PlainDateTime, PlainTime, ZonedDateTime } = Temporal;

describe('resolveCodec', () => {
  it('stores a DATE as its day at UTC midnight and hands the type its bare day', () => {
    const codec = resolveCodec(PlainDate, { type: 'date', name: 'day' });
    const stored = codec.to(PlainDate.from('2026-12-12'));
    expect(stored).toEqual(new Date('2026-12-12T00:00:00.000Z'));
    expect(codec.from(stored)).toEqual(PlainDate.from('2026-12-12'));
    expect(codec.from('2026-12-12')).toEqual(PlainDate.from('2026-12-12'));
  });

  it('stores a timestamp as its instant and hands the type its UTC instant', () => {
    const codec = resolveCodec(Instant, { type: Date, name: 'at' });
    const stored = codec.to(Instant.from('2026-12-12T18:16:38.123+01:00'));
    expect(stored).toEqual(new Date('2026-12-12T17:16:38.123Z'));
    expect(codec.from(stored)).toEqual(Instant.from('2026-12-12T17:16:38.123Z'));
    expect(codec.from('2026-12-12T17:16:38.123Z')).toEqual(Instant.from('2026-12-12T17:16:38.123Z'));
  });

  it('keeps a time of day as its text', () => {
    const codec = resolveCodec(PlainTime, { type: 'time', name: 'opens' });
    expect(codec.to(PlainTime.from('09:30:15'))).toBe('09:30:15');
    expect(codec.from('09:30:15')).toEqual(PlainTime.from('09:30:15'));
  });

  it('refuses at the write a value whose text the column cannot hold', () => {
    const at = resolveCodec(PlainDateTime, { type: Date, name: 'at' });
    expect(() => at.to(PlainDateTime.from('2026-12-12T10:00'))).toThrow(
      new UqlUsageError(
        "'at' holds an instant naming its offset, as `Temporal.Instant` prints one, and its value type printed '2026-12-12T10:00:00'",
      ),
    );
    const zoned = resolveCodec(ZonedDateTime, { type: Date, name: 'at' });
    expect(() => zoned.to(ZonedDateTime.from('2026-12-12T10:00[Europe/Madrid]'))).toThrow(UqlUsageError);
    const day = resolveCodec(Instant, { type: 'date', name: 'day' });
    expect(() => day.to(Instant.from('2026-12-12T00:00:00Z'))).toThrow(UqlUsageError);
    const calendar = resolveCodec(Money, { type: 'date', name: 'day' });
    expect(() => calendar.to(new Money('2026-13-45'))).toThrow(UqlUsageError);
    const tally = resolveCodec(Money, { type: Number, name: 'tally' });
    expect(() => tally.to(new Money('a lot'))).toThrow(UqlUsageError);
    const wide = resolveCodec(Money, { type: BigInt, name: 'wide' });
    expect(() => wide.to(new Money('1.5'))).toThrow(UqlUsageError);
  });

  it('keeps a string or exact decimal as its text', () => {
    const email = resolveCodec(Money, { type: String, name: 'email' });
    expect(email.to(new Money('a@b.c'))).toBe('a@b.c');
    const price = resolveCodec(Money, { type: 'decimal', precision: 12, scale: 2, name: 'price' });
    expect(price.to(new Money('12.50'))).toBe('12.50');
    expect(price.from('12.50')).toEqual(new Money('12.50'));
  });

  it('converts a numeric value to a number, a bigint one to a bigint', () => {
    const tally = resolveCodec(Money, { type: Number, name: 'tally' });
    expect(tally.to(new Money('7'))).toBe(7);
    expect(tally.from(7)).toEqual(new Money('7'));
    const wide = resolveCodec(Money, { type: BigInt, name: 'wide' });
    expect(wide.to(new Money('9007199254740993'))).toBe(9007199254740993n);
    expect(wide.from(9007199254740993n)).toEqual(new Money('9007199254740993'));
  });

  it('passes null, SQL and the column value through, so converting twice is converting once', () => {
    const codec = resolveCodec(PlainDate, { type: 'date', name: 'day' });
    const raw = sql`now()`;
    const stored = codec.to(PlainDate.from('2026-12-12'));
    expect(codec.to(null)).toBeNull();
    expect(codec.from(null)).toBeNull();
    expect(codec.to(raw)).toBe(raw);
    expect(codec.to(stored)).toBe(stored);
  });
});

const VtWire = defineEntity({
  name: 'VtWire',
  fields: {
    id: f.number().autoIncrement(),
    day: f.column('date').of(PlainDate),
    price: f.decimal(12, 2).of(Money),
  },
});

describe('a value type across the wire', () => {
  const meta = getMeta(VtWire);
  const row = { id: 1, day: PlainDate.from('2026-12-12'), price: new Money('12.50') };

  it('sends the toJSON text and reads it back as the type', () => {
    const sent = JSON.parse(JSON.stringify(writeWireData(meta, [row], 'rows')));
    expect(sent).toEqual([{ id: 1, day: '2026-12-12', price: '12.50' }]);
    expect(readWireData(meta, sent, 'rows')).toEqual([row]);
  });

  it('reads a compared operand back as the type, through $not and a list', () => {
    const query = { $where: { day: { $not: { $in: [PlainDate.from('2026-12-12')] } } } };
    expect(readWireQuery(meta, JSON.parse(JSON.stringify(query)))).toEqual(query);
  });

  it('keeps a value a transport already read, as superjson hands it over', () => {
    const [read] = readWireData(meta, [row], 'rows') as (typeof row)[];
    expect(read?.day).toBe(row.day);
  });
});

const VtParent = defineEntity({
  name: 'VtParent',
  fields: { id: f.number().autoIncrement(), name: f.string() },
}).relations(
  (rel) => ({ children: () => rel.oneToMany(VtChild, { mappedBy: (child) => child.parent }) }),
  (parent) => ({ firstDay: () => parent.children.min((child) => child.day) }),
);

const VtChild = defineEntity({
  name: 'VtChild',
  fields: { id: f.number().autoIncrement(), parentId: f.number(), day: f.column('date').of(PlainDate) },
}).relations((rel) => ({ parent: () => rel.manyToOne(VtParent, { references: (child) => child.parentId }) }));

describe('a value type through a relation aggregate across the wire', () => {
  it('sends a min as its toJSON text and reads it back as the type', () => {
    const meta = getMeta(VtParent);
    const sent = JSON.parse(
      JSON.stringify(writeWireData(meta, [{ id: 1, firstDay: PlainDate.from('2026-12-12') }], 'rows')),
    );
    expect(sent).toEqual([{ id: 1, firstDay: '2026-12-12' }]);
    expect(readWireData(meta, sent, 'rows')).toEqual([{ id: 1, firstDay: PlainDate.from('2026-12-12') }]);
  });
});

describe('a value type in a cursor', () => {
  it('carries the column value, which the $where it becomes compares', () => {
    const meta = getMeta(VtWire);
    const keys = [{ key: 'day' as const, nullable: false }];
    const cursor = mintCursor(meta, 'fp', keys, { id: 1, day: PlainDate.from('2026-12-12'), price: new Money('1') });
    expect(readCursor(meta, 'fp', keys, cursor)).toEqual([new Date('2026-12-12T00:00:00.000Z')]);
  });
});

describe('a value type in a star projection', () => {
  it('carries the codec in the decoders a `*` reads its columns by', () => {
    const dialect = new SqliteDialect();
    const [term] = dialect.selectTerms(dialect.createContext(), VtWire, []);
    const day = term?.decodes?.find(([key]) => key === 'day');
    expect(day?.[1]('2026-12-12')).toEqual(PlainDate.from('2026-12-12'));
  });
});
