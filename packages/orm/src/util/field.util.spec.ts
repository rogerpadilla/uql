import { describe, expect, it } from 'vitest';
import { Computed, Entity, f, Field } from '../entity/index.js';
import { getMeta } from '../entity/index.js';
import { User } from '../test/index.js';
import type { RelationAggregateSpec } from '../type/index.js';
import {
  aggregatedColumn,
  aggregateField,
  subqueryAggregateOf,
  aggregateOwnAnswer,
  columnFamily,
  declaresNotNull,
  hasTriggers,
  isFieldKey,
  isIntegerColumn,
  lacksValueOnInsert,
  omittedValue,
} from './field.util.js';
import { memberRefs, sql } from './sql.js';

describe('columnFamily', () => {
  it('should place the constructors', () => {
    expect(columnFamily(Number)).toBe('numeric');
    expect(columnFamily(BigInt)).toBe('numeric');
    expect(columnFamily(String)).toBe('string');
    expect(columnFamily(Boolean)).toBe('boolean');
    expect(columnFamily(Date)).toBe('date');
  });

  it('should place one type of each family, which is what the built lookup has to get right', () => {
    // Every type's placement is checked where it is written - each list `satisfies` its own column-type
    // union, and `UnplacedColumnType` refuses one left out - and cross-checked against the canonical
    // categories in `canonicalType.spec`. What is left for a test is the lookup built from that table.
    const oneOfEach = {
      decimal: 'numeric',
      uuid: 'string',
      timestamptz: 'date',
      jsonb: 'json',
      bytea: 'blob',
      bool: 'boolean',
      halfvec: 'vector',
    };
    for (const [type, family] of Object.entries(oneOfEach)) {
      expect([type, columnFamily(type)]).toEqual([type, family]);
    }
  });

  it('should read a column type in any case', () => {
    expect(columnFamily('INT')).toBe('numeric');
    expect(columnFamily('Decimal')).toBe('numeric');
    expect(columnFamily('BOOLEAN')).toBe('boolean');
  });

  it('should place nothing else', () => {
    // `tinyint` is numeric in particular: MySQL stores a boolean as TINYINT(1), but a field declaring
    // that column type asked for an integer, and reading it back as `true`/`false` would be another type.
    expect(columnFamily('string')).toBe(undefined);
    expect(columnFamily('nonesuch')).toBe(undefined);
    expect(columnFamily(null)).toBe(undefined);
    expect(columnFamily(undefined)).toBe(undefined);
    expect(columnFamily({})).toBe(undefined);
  });
});

describe('isFieldKey', () => {
  /** A client names keys: `constructor` and `toString` are every object's, and no entity's field. */
  it("should take an entity's own fields alone, never a key of Object's prototype", () => {
    const meta = getMeta(User);

    expect(isFieldKey(meta, 'name')).toBe(true);
    expect(isFieldKey(meta, 'profile')).toBe(false);
    expect(isFieldKey(meta, 'constructor')).toBe(false);
    expect(isFieldKey(meta, 'toString')).toBe(false);
  });
});

describe('isIntegerColumn', () => {
  it('should read a `Number` or `BigInt` with no scale as the BIGINT it is stored as', () => {
    expect(isIntegerColumn({ type: Number })).toBe(true);
    expect(isIntegerColumn({ type: BigInt })).toBe(true);
    expect(isIntegerColumn({ type: Number, precision: 12, scale: 2 })).toBe(false);
  });

  it('should read a declared column type over the logical one', () => {
    expect(isIntegerColumn({ type: Number, columnType: 'smallint' })).toBe(true);
    expect(isIntegerColumn({ type: Number, columnType: 'double precision' })).toBe(false);
    expect(isIntegerColumn({ type: String, columnType: 'decimal' })).toBe(false);
    expect(isIntegerColumn({ type: 'BIGINT' as 'bigint' })).toBe(true);
  });
});

describe('declaresNotNull', () => {
  it('should read a column as NOT NULL unless it declares nullable', () => {
    expect(declaresNotNull({ type: String })).toBe(true);
    expect(declaresNotNull({ type: String, nullable: true })).toBe(false);
  });
});

describe('omittedValue', () => {
  it('should hold the default, else null where nullable, as a row an insert left the field out of does', () => {
    expect(omittedValue({ type: Number, defaultValue: 0 })).toBe(0);
    expect(omittedValue({ type: Number, nullable: true, defaultValue: 3 })).toBe(3);
    expect(omittedValue({ type: String, nullable: true })).toBe(null);
    expect(omittedValue({ type: String })).toBe(undefined);
    expect(omittedValue({ type: String, nullable: true, computed: sql`upper(name)` })).toBe(undefined);
  });
});

describe('lacksValueOnInsert', () => {
  it('should read a field as lacking a value where nothing fills it', () => {
    expect(lacksValueOnInsert({ type: String })).toBe(true);
    expect(lacksValueOnInsert({ type: String, nullable: true })).toBe(false);
    expect(lacksValueOnInsert({ type: String, defaultValue: 'a' })).toBe(false);
    expect(lacksValueOnInsert({ type: Number, autoIncrement: true })).toBe(false);
    expect(lacksValueOnInsert({ type: String, computed: sql`upper(name)` })).toBe(false);
  });
});

describe('aggregateField', () => {
  const { items } = memberRefs<{ items: { id: number; amount: number }[] }>();

  it('should declare an aggregate nullable where the relation holding no row reads null', () => {
    expect(declaresNotNull(aggregateField(items.max((item) => item.amount)))).toBe(false);
    expect(declaresNotNull(aggregateField(items.min((item) => item.amount)))).toBe(false);
    expect(declaresNotNull(aggregateField(items.avg((item) => item.amount)))).toBe(false);
  });

  it('should declare an existence, a count and a sum NOT NULL', () => {
    expect(declaresNotNull(aggregateField(items.exists()))).toBe(true);
    expect(declaresNotNull(aggregateField(items.count()))).toBe(true);
    expect(declaresNotNull(aggregateField(items.sum((item) => item.amount)))).toBe(true);
  });

  it('should hold no page on an existence, which one row answers', () => {
    // @ts-expect-error an existence takes a $where alone
    expect(subqueryAggregateOf(aggregateField(items.exists({ $limit: 1 })))).toEqual({
      relation: 'items',
      op: '$exists',
    });
    const spec: RelationAggregateSpec = {
      relation: 'items',
      op: '$count',
      page: { $limit: 1 },
    };
    expect(spec.page).toEqual({ $limit: 1 });
    // @ts-expect-error nor does the spec it declares
    const paged: RelationAggregateSpec = { relation: 'items', op: '$exists', page: { $limit: 1 } };
    expect(paged.op).toBe('$exists');
  });
});

describe('aggregatedColumn', () => {
  it('should answer as the column a value or a total reads, and as itself otherwise', () => {
    expect(aggregatedColumn('$min', 'amount')).toBe('amount');
    expect(aggregatedColumn('$max', 'amount')).toBe('amount');
    expect(aggregatedColumn('$sum', 'amount')).toBe('amount');
    expect(aggregatedColumn('$avg', 'amount')).toBeUndefined();
    expect(aggregatedColumn('$count', undefined)).toBeUndefined();
    expect(aggregatedColumn('$exists', undefined)).toBeUndefined();
  });

  it('should read an existence as a boolean and a mean as a double', () => {
    expect(aggregateOwnAnswer('$exists')).toEqual({ type: Boolean });
    expect(aggregateOwnAnswer('$count')).toEqual({ type: Number });
    expect(aggregateOwnAnswer('$avg')).toEqual({ type: Number, columnType: 'double' });
    // A value aggregate always names its column; read without one, it is a number.
    expect(aggregateOwnAnswer('$sum')).toEqual({ type: Number });
  });
});

describe('hasTriggers', () => {
  @Entity({ name: 'PlainLevel' })
  class PlainLevel {
    @Field(f.number().autoIncrement()) id?: number;
  }

  @Entity({ name: 'StampedLevel' })
  class StampedLevel {
    @Field(f.number().autoIncrement()) id?: number;
    @Computed(() =>
      f
        .number()
        .nullable()
        .as(sql`1`)
        .stored(['update']),
    )
    readonly touched?: number | null;
  }

  it('should tell an entity with a stamp from one without', () => {
    expect(hasTriggers(getMeta(StampedLevel))).toBe(true);
    expect(hasTriggers(getMeta(PlainLevel))).toBe(false);
  });
});
