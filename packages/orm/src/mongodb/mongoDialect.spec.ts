import { type Document, ObjectId } from 'mongodb';
import { expect } from 'vitest';
import { withContext } from '../context/context.js';
import {
  AGGREGATE_VALUE_ALIAS,
  REL_FIELD_PREFIX,
  REL_NESTED_KEY,
  TEMP_FIELD,
  tempField,
  TEXT_SCORE_ALIAS,
} from '../dialect/aliases.js';
import {
  Computed,
  defineEntity,
  defineView,
  Entity,
  f,
  Field,
  getMeta,
  ManyToOne,
  OneToMany,
} from '../entity/index.js';
import { SnakeCaseNamingStrategy } from '../namingStrategy/snakeCaseNamingStrategy.js';
import { $context } from '../query/contextRefs.js';
import {
  Company,
  createSpec,
  Invoice,
  Item,
  ItemAdjustment,
  JsonRecord,
  MeasureUnit,
  MeasureUnitCategory,
  Profile,
  Reply,
  type Spec,
  Tax,
  TaxCategory,
  TypedRow,
  User,
  VectorChunk,
  VectorDoc,
} from '../test/index.js';
import { SecureCollection, SecureParent } from '../test/secureEntityMock.js';
import {
  idKey,
  type Query,
  type QueryOptions,
  type QuerySortMap,
  type QueryWhere,
  type AbstractType,
} from '../type/index.js';
import { refs, sql } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { MongoDialect } from './mongoDialect.js';
import { vectorDistanceExpr } from './vectorDistance.js';

@Entity()
class MongoCart {
  @Field(f.number().autoIncrement()) id?: number;
  @OneToMany(() => MongoCartLine, { mappedBy: (line) => line.cartId }) lines?: MongoCartLine[];
  @Computed((cart) => cart.lines.count().stored()) readonly lineCount?: number;
}

@Entity()
class MongoCartLine {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => MongoCart)) cartId!: number;
}

const cond = (n: number) => tempField('cond', n);

/** A relation condition's test: its lookup found a row. */
const exists = (temp: string) => ({ $gt: [{ $size: `$${temp}` }, 0] });

/** A string key and a string reference: the shape the two wire seams convert. */
@Entity()
class Doc {
  @Field(f.string().id())
  id?: string;
  @Field(f.references(() => Doc).nullable())
  parentId?: string | null;
  @Field(f.string().nullable())
  title?: string | null;
}

const LiveDoc = defineView({
  name: 'LiveDoc',
  from: () => Doc,
  find: { $select: { id: true }, $where: { title: 'live' } },
});

const DocPin = defineEntity({
  name: 'DocPin',
  fields: { id: f.string().id(), liveId: f.string() },
}).relations((rel) => ({ live: () => rel.manyToOne(LiveDoc, { references: (pin) => pin.liveId }) }));

/**
 * Every read path has to address the *stored* names: the primary key is `_id` and a `@Field({ name })`
 * column is not its property key. No other fixture renames anything, which is why projecting, sorting
 * and grouping by the property name went unnoticed.
 */
@Entity({ name: 'renamed_doc' })
class RenamedDoc {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.string().nullable().name('the_label'))
  label?: string | null;
  @Field(f.date().nullable().softDelete().name('deleted_at'))
  deletedAt?: Date | null;
}

@Entity()
class AggregateLine {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(
    f
      .number()
      .nullable()
      .references(() => AggregateDoc),
  )
  docId?: number | null;
  @Field(f.number().nullable())
  price?: number | null;
}

/** Relation aggregates a document engine builds out of stages: one over a page, one over a filtered page. */
@Entity()
class AggregateDoc {
  @Field(f.number().autoIncrement())
  id?: number;
  @OneToMany(() => AggregateLine, { mappedBy: (line) => line.docId })
  lines?: AggregateLine[];
  @Computed((doc) => doc.lines.max((line) => line.price, { $sort: { price: -1 }, $limit: 2 }))
  readonly topPrice?: number | null;
  @Computed((doc) =>
    doc.lines.sum((line) => line.price, { $where: { price: { $gt: 0 } }, $sort: { price: 1 }, $limit: 5, $skip: 1 }),
  )
  readonly laterTotal?: number;
}

/** A relation aggregate over a page whose order places its nulls. */
@Entity()
class PlacedDoc {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.column('vector').nullable())
  vec?: number[] | null;
  @OneToMany(() => PlacedLine, { mappedBy: (line) => line.docId })
  lines?: PlacedLine[];
  @Computed((doc) => doc.lines.sum((line) => line.price, { $sort: { price: 'ascNullsLast' }, $limit: 1 }))
  readonly cheapest?: number;
}

/** The same, searched by text. */
@Entity({ indexes: (doc, index) => [index([doc.title], { type: 'fulltext' })] })
class SearchedDoc {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.string().nullable())
  title?: string | null;
  @OneToMany(() => SearchedLine, { mappedBy: (line) => line.docId })
  lines?: SearchedLine[];
  @Computed((doc) => doc.lines.min((line) => line.price))
  readonly cheapest?: number | null;
}

@Entity()
class SearchedLine {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.references(() => SearchedDoc).nullable())
  docId?: number | null;
  @Field(f.number().nullable())
  price?: number | null;
}

@Entity()
class PlacedLine {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.references(() => PlacedDoc).nullable())
  docId?: number | null;
  @Field(f.number().nullable())
  price?: number | null;
}

/** The other arm of `computed`: SQL, which no document engine evaluates. */
@Entity()
class SqlComputedDoc {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.number().nullable())
  price?: number | null;
  @Computed((doc) =>
    f
      .number()
      .nullable()
      .as(sql`${doc.price} * 2`),
  )
  readonly doubled?: number | null;
}

class MongoDialectSpec implements Spec {
  dialect!: MongoDialect;

  beforeEach() {
    this.dialect = new MongoDialect();
  }

  /** MongoDB has no root `$not`, so both negations become its `$nor`. */
  /** The `$vectorSearch` stage a read ordered by `sort` runs first. */
  vectorStage<E extends Document>(
    entity: AbstractType<E>,
    sort: QuerySortMap<E>,
    where: QueryWhere<E> | undefined,
    limit: number,
    opts?: QueryOptions,
    candidates?: number,
  ) {
    const read = this.dialect.readPlan(
      entity,
      { $sort: sort, $where: where, $limit: limit, $candidates: candidates },
      opts,
    );
    if (!('pipeline' in read)) {
      throw new Error('a vector search reads through a pipeline');
    }
    return read.pipeline[0];
  }

  /** The ordering a read runs: its `find` sort, else the `$sort` its pipeline holds. */
  sortOf<E extends Document>(entity: AbstractType<E>, q: Query<E>) {
    const read = this.dialect.readPlan(entity, q);
    return 'sort' in read ? read.sort : read.pipeline.findLast((stage) => '$sort' in stage)?.$sort;
  }

  shouldBuildWhereWithRootNegations() {
    expect(this.dialect.where(Item, { $not: [{ name: 'a' }] })).toEqual({ $nor: [{ name: 'a' }] });

    expect(this.dialect.where(Item, { $nor: [{ name: 'a' }, { code: 'c' }] })).toEqual({
      $nor: [{ name: 'a' }, { code: 'c' }],
    });

    // `$not` joins with AND before negating, so its clauses need wrapping; `$nor` already is a NOT-OR.
    expect(this.dialect.where(Item, { $not: [{ name: 'a' }, { code: 'c' }] })).toEqual({
      $nor: [{ $and: [{ name: 'a' }, { code: 'c' }] }],
    });

    // `NOT a AND NOT b` is one `$nor` of both, so two negations at root merge instead of colliding.
    expect(this.dialect.where(Item, { $not: [{ name: 'a' }], $nor: [{ code: 'c' }] })).toEqual({
      $nor: [{ name: 'a' }, { code: 'c' }],
    });

    // MongoDB rejects an empty `$and`/`$or`/`$nor`, and a clause that renders to nothing leaves none.
    expect(this.dialect.where(Item, { $nor: [] })).toEqual({});
    expect(this.dialect.where(Item, { $and: [] })).toEqual({});
    expect(this.dialect.where(Item, { $nor: [{}] })).toEqual({});
  }

  /**
   * `/http` casts client JSON straight to `Query`, so a scalar reaches here where an array belongs.
   * Both backends share the guard, so both name the operator and the type they got.
   */
  shouldRejectANonArrayLogicalOperator() {
    // @ts-expect-error: `$and` takes a list
    expect(() => this.dialect.where(Item, { $and: 'foo' })).toThrow('$and expects an array, got string');
    // @ts-expect-error: `$or` takes a list
    expect(() => this.dialect.where(Item, { $or: { name: 'a' } })).toThrow('$or expects an array, got object');
    // @ts-expect-error: `$nor` takes a list
    expect(() => this.dialect.where(Item, { $nor: null })).toThrow('$nor expects an array, got null');
  }

  /** Refused before the server sees it, with the SQL dialects' message, at any depth. */
  shouldRejectAnUnknownOperator() {
    // @ts-expect-error: no such operator
    expect(() => this.dialect.where(Item, { name: { $bogus: 'a' } })).toThrow('unknown operator: $bogus');
    // @ts-expect-error: no such operator
    expect(() => this.dialect.where(Item, { name: { $gt: 'a', toString: 'b' } })).toThrow('unknown operator: toString');
    // @ts-expect-error: no such operator
    expect(() => this.dialect.where(Item, { name: { $not: { $bogus: 'a' } } })).toThrow('unknown operator: $bogus');
  }

  /** A field's `$not` negates a value or a list as the operator it means, which native `$not` takes alone. */
  shouldNegateAFieldValueOrList() {
    expect(this.dialect.where(Item, { name: { $not: 'a' } })).toEqual({ name: { $not: { $eq: 'a' } } });
    expect(this.dialect.where(Item, { name: { $not: ['a', 'b'] } })).toEqual({ name: { $not: { $in: ['a', 'b'] } } });
  }

  shouldBuildWhere() {
    expect(this.dialect.where(Item, undefined)).toEqual({});

    expect(this.dialect.where(Item, {})).toEqual({});

    expect(this.dialect.where(Item, { code: '123' })).toEqual({ code: '123' });

    expect(this.dialect.where(Item, { $and: [{ code: '123', name: 'abc' }] })).toEqual({
      $and: [{ code: '123', name: 'abc' }],
    });

    expect(
      this.dialect.where(TaxCategory, {
        creatorId: '1',
        $or: [{ name: { $in: ['a', 'b', 'c'] } }, { name: 'abc' }],
        pk: '507f191e810c19729de860ea',
      }),
    ).toEqual({
      creatorId: '1',
      $or: [{ name: { $in: ['a', 'b', 'c'] } }, { name: 'abc' }],
      _id: new ObjectId('507f191e810c19729de860ea'),
    });

    expect(this.dialect.where(Item, { id: '507f191e810c19729de860ea' })).toEqual({
      _id: new ObjectId('507f191e810c19729de860ea'),
    });

    // @ts-expect-error: the driver's own id, where the entity declares a string
    expect(this.dialect.where(Item, { id: new ObjectId('507f191e810c19729de860ea') })).toEqual({
      _id: new ObjectId('507f191e810c19729de860ea'),
    });

    expect(this.dialect.where(TaxCategory, { pk: '507f191e810c19729de860ea' })).toEqual({
      _id: new ObjectId('507f191e810c19729de860ea'),
    });

    // @ts-expect-error: the driver's own id, where the entity declares a string
    expect(this.dialect.where(TaxCategory, { pk: new ObjectId('507f191e810c19729de860ea') })).toEqual({
      _id: new ObjectId('507f191e810c19729de860ea'),
    });
  }

  /** A projection leaving the key out drops `_id`, which MongoDB returns otherwise and no SQL engine does. */
  shouldSelect() {
    expect(this.dialect.select(Tax, { name: true })).toEqual({ name: 1, _id: 0 });
    // the primary key is stored as `_id`; `normalizeId` maps it back to `id` on the way out
    expect(this.dialect.select(Tax, { id: true, name: true })).toEqual({ _id: 1, name: 1 });
  }

  shouldThrowOnRawSelectArray() {
    expect(() => this.dialect.select(Tax, [sql`*`])).toThrow('sql() in $select is not supported on MongoDB');
  }

  /** A relation's projection runs inside its lookup, which refuses a raw one as the statement's does. */
  shouldThrowOnRawSelectArrayInARelation() {
    const $select = [sql`*`];
    expect(() => this.dialect.aggregationPipeline(Item, { $populate: { tax: { $select } } })).toThrow(
      'sql() in $select is not supported on MongoDB',
    );
    expect(() => this.dialect.aggregationPipeline(Item, { $populate: { tags: { $select } } })).toThrow(
      'sql() in $select is not supported on MongoDB',
    );
  }

  /** A plain ordering runs on the `find` cursor, ordered as `sort` would order it. */
  shouldPlanAPlainReadAsAFindCursor() {
    expect(this.dialect.readPlan(RenamedDoc, { $sort: { label: -1 } })).toEqual({ sort: { the_label: -1 } });
  }

  /** A placement adds a field to order by, which only a pipeline can. */
  shouldPlanAPlacedOrderingThroughThePipeline() {
    const q = { $sort: { label: 'ascNullsLast' } } as const;
    expect(this.dialect.readPlan(RenamedDoc, q)).toEqual({ pipeline: this.dialect.aggregationPipeline(RenamedDoc, q) });
  }

  /** Reads address the stored column, never the property key. */
  shouldAddressStoredColumnsForRenamedFields() {
    expect(this.dialect.select(RenamedDoc, { id: true, label: true })).toEqual({ _id: 1, the_label: 1 });
    expect(this.sortOf(RenamedDoc, { $sort: { label: -1, id: 1 } })).toEqual({ the_label: -1, _id: 1 });
    expect(this.dialect.where(RenamedDoc, { label: 'x' })).toEqual({ the_label: 'x', deleted_at: null });
    // group by the column, project back under the caller's key
    expect(this.dialect.buildAggregateStages(RenamedDoc, { $group: { label: true }, $select: { n: { $count: '*' } } })) //
      .toEqual([
        { $match: { deleted_at: null } },
        { $group: { _id: { label: '$the_label' }, n: { $sum: 1 } } },
        { $project: { _id: 0, label: '$_id.label', n: 1 } },
      ]);
  }

  /** The built-in soft-delete filter reads the renamed column, so deletes must stamp that same one. */
  shouldFilterRenamedSoftDeleteColumn() {
    expect(this.dialect.where(RenamedDoc, {})).toEqual({ deleted_at: null });
  }

  /** The inverse (11) side correlates per parent document, not by the query's own `_id`. */
  shouldCorrelateInverseOneToOnePopulateWithoutAnIdFilter() {
    expect(
      this.dialect.aggregationPipeline(User, { $where: { email: 'a@b.c' }, $populate: { profile: true } }),
    ).toEqual([
      { $match: { email: 'a@b.c' } },
      { $lookup: { from: 'user_profile', localField: '_id', foreignField: 'creatorId', as: '_uql_joined_profile' } },
      { $unwind: { path: '$_uql_joined_profile', preserveNullAndEmptyArrays: true } },
    ]);
  }

  /** A relation-level `$where` belongs in the lookup, like the SQL dialects' JOIN ON clause. */
  shouldApplyRelationLevelWhereToLookup() {
    expect(this.dialect.aggregationPipeline(Item, { $populate: { tax: { $where: { name: 'VAT' } } } })).toEqual([
      {
        $lookup: {
          from: 'Tax',
          localField: 'taxId',
          foreignField: '_id',
          pipeline: [{ $match: { name: 'VAT' } }],
          as: '_uql_joined_tax',
        },
      },
      { $unwind: { path: '$_uql_joined_tax', preserveNullAndEmptyArrays: true } },
    ]);
  }

  /** A relation selecting only its key projects `_id`, never an empty projection, which MongoDB refuses. */
  shouldProjectTheKeyOfARelationSelectingOnlyIt() {
    expect(
      this.dialect.aggregationPipeline(Item, { $select: { id: true }, $populate: { tax: { $select: { id: true } } } }),
    ).toEqual([
      {
        $lookup: {
          from: 'Tax',
          localField: 'taxId',
          foreignField: '_id',
          pipeline: [{ $project: { _id: 1 } }],
          as: '_uql_joined_tax',
        },
      },
      { $unwind: { path: '$_uql_joined_tax', preserveNullAndEmptyArrays: true } },
      { $project: { _id: 1, _uql_joined_tax: 1 } },
    ]);
  }

  /**
   * A relation of a relation is looked up inside the outer lookup's own pipeline, before the projection
   * that reads it.
   */
  shouldNestLookupsForNestedPopulate() {
    expect(
      this.dialect.aggregationPipeline(Item, {
        $select: { id: true },
        $populate: { tax: { $select: { name: true }, $populate: { category: { $select: { name: true } } } } },
      }),
    ).toEqual([
      {
        $lookup: {
          from: 'Tax',
          localField: 'taxId',
          foreignField: '_id',
          pipeline: [
            {
              $lookup: {
                from: 'TaxCategory',
                localField: 'categoryId',
                foreignField: '_id',
                pipeline: [{ $project: { name: 1, _id: 1 } }],
                as: '_uql_joined_category',
              },
            },
            { $unwind: { path: '$_uql_joined_category', preserveNullAndEmptyArrays: true } },
            { $project: { name: 1, _uql_joined_category: 1, _id: 1 } },
          ],
          as: '_uql_joined_tax',
        },
      },
      { $unwind: { path: '$_uql_joined_tax', preserveNullAndEmptyArrays: true } },
      { $project: { _id: 1, _uql_joined_tax: 1 } },
    ]);
  }

  /** `$required` drops parents with no match - the aggregation equivalent of an INNER JOIN. */
  shouldDropUnmatchedParentsForRequiredPopulate() {
    const [, unwind] = this.dialect.aggregationPipeline(Item, { $populate: { tax: { $required: true } } });
    expect(unwind).toEqual({ $unwind: { path: '$_uql_joined_tax', preserveNullAndEmptyArrays: false } });
  }

  /** Leaving the primary key out needs `_id: 0`: MongoDB returns `_id` unless told not to. */
  shouldExcludePrimaryKeyExplicitly() {
    expect(this.dialect.select(RenamedDoc, { id: false })).toEqual({ the_label: 1, deleted_at: 1, _id: 0 });
  }

  /** ...and a populated query too: its lookups read the key before the projection drops it. */
  shouldExcludeThePrimaryKeyBesideAPopulatedRelation() {
    const pipeline = this.dialect.aggregationPipeline(Item, {
      $select: { id: false },
      $populate: { tax: true, tags: true },
    });
    const projections = pipeline.filter((stage) => stage.$project && stage.$project['_uql_joined_tax']);
    expect(projections).toHaveLength(1);
    expect(projections[0].$project).toMatchObject({ _id: 0, _uql_joined_tax: 1, _uql_joined_tags: 1 });
  }

  /**
   * A relation aggregate is data, not SQL, so MongoDB builds it: the lookup that reads the related rows
   * and the `$addFields` putting its value in the lookup's place, for whatever clause reads it.
   */
  shouldReadARelationAggregateAsALookup() {
    const [lookup, added] = this.dialect.aggregationPipeline(Item, { $select: { tagsCount: true } });
    expect(lookup).toMatchObject({ $lookup: { from: 'ItemTag', as: tempField('field', 'tagsCount') } });
    expect(added).toEqual({
      $addFields: {
        [tempField('field', 'tagsCount')]: {
          $ifNull: [{ $arrayElemAt: [`$${tempField('field', 'tagsCount')}.${AGGREGATE_VALUE_ALIAS}`, 0] }, 0],
        },
      },
    });
  }

  /** ...and only where a query names it: an aggregate reads the related rows, as a relation does. */
  shouldLeaveARelationAggregateOutOfAReadThatDoesNotNameIt() {
    const pipeline = this.dialect.aggregationPipeline(Item, { $populate: { tax: true } });
    expect(pipeline.some((stage) => '$addFields' in stage)).toBe(false);
    expect(this.dialect.select(Item, { id: false })).not.toHaveProperty('tagsCount');
  }

  /** An existence reads one related row at most, and answers whether the lookup found it. */
  shouldReadARelationExistenceAsALookup() {
    const temp = tempField('field', 'tagged');
    const [lookup, added] = this.dialect.aggregationPipeline(Item, { $select: { tagged: true } });
    expect(lookup).toMatchObject({ $lookup: { from: 'ItemTag', as: temp } });
    expect(JSON.stringify(lookup)).toContain(`{"$limit":1},{"$count":"${AGGREGATE_VALUE_ALIAS}"}`);
    expect(added).toEqual({
      $addFields: {
        [temp]: { $gt: [{ $size: `$${temp}` }, 0] },
      },
    });
  }

  /**
   * A value aggregate groups the related rows; a page reads them ordered first, since the order is what
   * picks which ones it reads. `null` where nothing matched, which is what the field's type says.
   */
  shouldReadAValueAggregateOverAPage() {
    const [lookup, added] = this.dialect.aggregationPipeline(AggregateDoc, { $select: { topPrice: true } });
    expect(lookup).toMatchObject({
      $lookup: {
        from: 'AggregateLine',
        pipeline: [
          { $sort: { price: -1 } },
          { $limit: 2 },
          { $group: { _id: null, [AGGREGATE_VALUE_ALIAS]: { $max: '$price' } } },
        ],
      },
    });
    expect(added).toEqual({
      $addFields: {
        [tempField('field', 'topPrice')]: {
          $ifNull: [{ $arrayElemAt: [`$${tempField('field', 'topPrice')}.${AGGREGATE_VALUE_ALIAS}`, 0] }, null],
        },
      },
    });
  }

  /** A total skips as well as limits, and answers `0` over no rows, as its type says. */
  shouldReadATotalOverAPageThatSkips() {
    const [lookup, added] = this.dialect.aggregationPipeline(AggregateDoc, { $select: { laterTotal: true } });
    expect(lookup).toMatchObject({
      $lookup: {
        pipeline: [
          { $match: { price: { $gt: 0 } } },
          { $sort: { price: 1 } },
          { $skip: 1 },
          { $limit: 5 },
          { $group: { _id: null, [AGGREGATE_VALUE_ALIAS]: { $sum: '$price' } } },
        ],
      },
    });
    expect(added).toEqual({
      $addFields: {
        [tempField('field', 'laterTotal')]: {
          $ifNull: [{ $arrayElemAt: [`$${tempField('field', 'laterTotal')}.${AGGREGATE_VALUE_ALIAS}`, 0] }, 0],
        },
      },
    });
  }

  /** The other arm stays refused: projecting the property name would answer `undefined` for every row. */
  shouldRefuseASqlComputedFieldAQueryNames() {
    const message = "cannot read 'SqlComputedDoc.doubled' on MongoDB";
    expect(() => this.dialect.select(SqlComputedDoc, { doubled: true })).toThrow(message);
    expect(() => this.dialect.where(SqlComputedDoc, { doubled: { $gt: 1 } })).toThrow(message);
    expect(() => this.dialect.aggregationPipeline(SqlComputedDoc, { $sort: { doubled: -1 } })).toThrow(message);
  }

  /** A projection by exclusion skips a SQL-computed field it leaves in, rather than refusing a field nobody named. */
  shouldSkipASqlComputedFieldAnExclusionLeavesIn() {
    expect(this.dialect.select(SqlComputedDoc, { price: false })).toEqual({ _id: 1 });
  }

  /** A `$distinct` over no projected column has nothing to group by, so it collapses nothing. */
  shouldCollapseNothingWhereADistinctProjectsNoColumn() {
    expect(
      this.dialect.aggregationPipeline(SqlComputedDoc, { $distinct: true, $select: { id: false, price: false } }),
    ).toEqual([{ $project: { _id: 0 } }]);
  }

  shouldThrowOnRawInWhere() {
    expect(() => this.dialect.where(Item, { $and: [sql`code IS NOT NULL`] })).toThrow(
      'sql() in $where is not supported on MongoDB',
    );
    expect(() => this.dialect.where(Item, { name: sql`lower(code)` })).toThrow(
      'sql() in $where is not supported on MongoDB',
    );
    expect(() => this.dialect.where(Item, { salePrice: { $gt: sql`1` } })).toThrow(
      'sql() in $where is not supported on MongoDB',
    );
    // @ts-expect-error a query type refuses SQL under `$regex`; an untyped caller must still be refused
    expect(() => this.dialect.where(Item, { name: { $regex: sql`'a'` } })).toThrow(
      'sql() in $where is not supported on MongoDB',
    );
  }

  /** A field compared with another of its document is an expression, as an aggregate's `$where` reads it. */
  shouldCompareAFieldWithAnotherOfItsDocument() {
    const item = refs(Item);
    expect(this.dialect.where(Item, { salePrice: { $gt: item.createdAt }, code: 'a' })).toEqual({
      code: 'a',
      $expr: {
        $and: [
          {
            $or: [
              { $and: [{ $isNumber: '$salePrice' }, { $isNumber: '$createdAt' }] },
              { $eq: [{ $type: '$salePrice' }, { $type: '$createdAt' }] },
            ],
          },
          { $gt: ['$salePrice', '$createdAt'] },
        ],
      },
    });
    expect(this.dialect.where(Item, { salePrice: { $in: [1, item.createdAt] } })).toEqual({
      $expr: { $in: [{ $ifNull: ['$salePrice', null] }, [1, '$createdAt']] },
    });
  }

  /** Only the operators comparing with another field go to the expression; the rest stay a filter the index serves. */
  shouldKeepTheValueOperatorsOfAFieldComparedWithAnother() {
    expect(this.dialect.where(Item, { salePrice: { $gte: 0, $lt: refs(Item).createdAt } })).toEqual({
      salePrice: { $gte: 0 },
      $expr: {
        $and: [
          {
            $or: [
              { $and: [{ $isNumber: '$salePrice' }, { $isNumber: '$createdAt' }] },
              { $eq: [{ $type: '$salePrice' }, { $type: '$createdAt' }] },
            ],
          },
          { $lt: ['$salePrice', '$createdAt'] },
        ],
      },
    });
  }

  shouldRefuseSqlInAnAggregateWhere() {
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { n: { $count: '*', $where: { salePrice: { $gt: sql`1` } } } },
      }),
    ).toThrow('sql() in $where is not supported on MongoDB');
  }

  shouldRefuseComparingAFieldWithOneOfAnotherCollection() {
    expect(() => this.dialect.where(Item, { name: { $eq: refs(Tax).name } })).toThrow(
      "MongoDB compares a field of 'Item' with another of its own document, not of 'Tax'",
    );
  }

  /**
   * Every other dialect compiles `$near` to a distance expression. Atlas has none - it scores by the
   * index's own `similarity`, which UQL never sees - so this refuses rather than guessing the scale
   * and filtering the wrong rows. Without the explicit arm, `transformOperators` would have passed
   * `$near` through to the server as a bogus operator name.
   */
  shouldThrowOnNearInWhere() {
    // @ts-expect-error: `$near` is for a vector field
    expect(() => this.dialect.where(Item, { name: { $near: { $vector: [1, 2, 3], $lt: 0.35 } } })).toThrow(
      '$near is not supported on MongoDB',
    );
  }

  /**
   * A relation condition becomes one correlated `$lookup` into a temporary field plus a condition on
   * it. `$limit: 1` is enough for existence, and the target's own filters scope the lookup.
   */
  shouldFilterByOneToManyRelation() {
    expect(this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { name: 'kg' } })).toEqual([
      {
        $lookup: {
          from: 'MeasureUnit',
          localField: '_id',
          foreignField: 'categoryId',
          pipeline: [{ $match: { name: 'kg', deletedAt: null } }, { $limit: 1 }, { $project: { _id: 1 } }],
          as: cond(0),
        },
      },
      { $match: { $expr: exists(cond(0)), deletedAt: null } },
    ]);
  }

  /** ManyToMany reaches the target from inside the junction's lookup, so no ids are materialized. */
  shouldFilterByManyToManyRelationThroughTheJunction() {
    expect(this.dialect.matchStages(Item, { tags: { name: 'urgent' } })).toEqual([
      {
        $lookup: {
          from: 'ItemTag',
          localField: '_id',
          foreignField: 'itemId',
          pipeline: [
            {
              $lookup: {
                from: 'Tag',
                localField: 'tagId',
                foreignField: '_id',
                pipeline: [{ $match: { name: 'urgent' } }, { $limit: 1 }],
                as: '_uql_target',
              },
            },
            { $match: { '_uql_target.0': { $exists: true } } },
            { $limit: 1 },
            { $project: { _id: 1 } },
          ],
          as: cond(0),
        },
      },
      { $match: { $expr: exists(cond(0)) } },
    ]);
  }

  /** `$size` counts inside the lookup; `$ifNull` makes an empty result compare as 0. */
  shouldCompareRelationSize() {
    const count = { $ifNull: [{ $arrayElemAt: [`$${cond(0)}.${AGGREGATE_VALUE_ALIAS}`, 0] }, 0] };

    const exact = this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { $size: 0 } });
    expect(exact[0]?.$lookup?.pipeline).toEqual([{ $match: { deletedAt: null } }, { $count: AGGREGATE_VALUE_ALIAS }]);
    expect(exact).toContainEqual({ $match: { $expr: { $eq: [count, 0] }, deletedAt: null } });

    const single = this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { $size: { $gte: 2 } } });
    expect(single).toContainEqual({ $match: { $expr: { $gte: [count, 2] }, deletedAt: null } });

    const between = this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { $size: { $between: [2, 5] } } });
    expect(between).toContainEqual({
      $match: { $expr: { $and: [{ $gte: [count, 2] }, { $lte: [count, 5] }] }, deletedAt: null },
    });

    const combined = this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { $size: { $gt: 1, $lt: 9 } } });
    expect(combined).toContainEqual({
      $match: { $expr: { $and: [{ $gt: [count, 1] }, { $lt: [count, 9] }] }, deletedAt: null },
    });
  }

  shouldThrowOnEmptyRelationSizeComparison() {
    expect(() => this.dialect.matchStages(MeasureUnitCategory, { measureUnits: { $size: {} } })).toThrow(
      '$size needs at least one comparison',
    );
  }

  /** Each relation `$size` of one `$where` joins its `$expr`, where the last one replaced the others. */
  shouldApplyEveryRelationSize() {
    @Entity()
    class Shelf {
      @Field(f.string().id()) id?: string;
      @OneToMany(() => Book, { mappedBy: (book) => book.shelfId }) books?: Book[];
      @OneToMany(() => Lamp, { mappedBy: (lamp) => lamp.shelfId }) lamps?: Lamp[];
    }
    @Entity()
    class Book {
      @Field(f.string().id()) id?: string;
      @Field(f.references(() => Shelf).nullable()) shelfId?: string | null;
    }
    @Entity()
    class Lamp {
      @Field(f.string().id()) id?: string;
      @Field(f.references(() => Shelf).nullable()) shelfId?: string | null;
    }
    const tally = (temp: string) => ({ $ifNull: [{ $arrayElemAt: [`$${temp}.${AGGREGATE_VALUE_ALIAS}`, 0] }, 0] });

    const stages = this.dialect.matchStages(Shelf, { books: { $size: 1 }, lamps: { $size: 2 } });

    expect(stages.filter((stage) => '$lookup' in stage)).toHaveLength(2);
    expect(stages).toContainEqual({
      $match: { $expr: { $and: [{ $eq: [tally(cond(0)), 1] }, { $eq: [tally(cond(1)), 2] }] } },
    });
  }

  /** `$text` runs only as a pipeline's first stage, which a relation's lookup is not, to-one or to-many. */
  shouldRefuseATextSearchInARelation() {
    expect(() =>
      this.dialect.aggregationPipeline(MeasureUnitCategory, {
        $populate: { measureUnits: { $where: { $text: { $value: 'kg' } } } },
      }),
    ).toThrow("cannot $text search relation 'measureUnits' on MongoDB: $text runs only on the queried entity");
    expect(() =>
      this.dialect.aggregationPipeline(MeasureUnit, {
        $populate: { category: { $where: { $text: { $value: 'mass' } } } },
      }),
    ).toThrow("cannot $text search relation 'category' on MongoDB: $text runs only on the queried entity");
  }

  /** MongoDB's `$size` takes only a number, so bounds are counted in an `$expr`, which only an array meets. */
  shouldCountAnArrayAgainstSizeBounds() {
    const count = { $size: { $cond: [{ $isArray: '$entries' }, '$entries', []] } };
    expect(this.dialect.where(JsonRecord, { entries: { $size: { $gte: 1, $lt: 3 }, $all: ['a'] } })).toEqual({
      entries: { $all: ['a'] },
      $expr: { $and: [{ $isArray: '$entries' }, { $and: [{ $gte: [count, 1] }, { $lt: [count, 3] }] }] },
    });
  }

  /**
   * The lookups are hoisted as pre-stages while the condition stays where the caller put it, so a
   * relation inside `$or` still means what it says.
   */
  shouldKeepRelationConditionInsideOr() {
    const stages = this.dialect.matchStages(MeasureUnitCategory, {
      $or: [{ name: 'weight' }, { measureUnits: { name: 'kg' } }],
    });
    expect(stages.filter((stage) => '$lookup' in stage)).toHaveLength(1);
    expect(stages).toContainEqual({
      $match: { $or: [{ name: 'weight' }, { $expr: exists(cond(0)) }], deletedAt: null },
    });
  }

  shouldReportWhetherAWhereConstrainsRelations() {
    expect(this.dialect.constrainsRelations(Item, undefined)).toBe(false);
    expect(this.dialect.constrainsRelations(Item, { name: 'x' })).toBe(false);
    expect(this.dialect.constrainsRelations(Item, { tags: { name: 'x' } })).toBe(true);
    expect(this.dialect.constrainsRelations(Item, { $or: [{ tags: { name: 'x' } }] })).toBe(true);
    // A negation groups clauses like `$and`/`$or` do, so a relation inside one needs the same
    // aggregation path - missing these was a relation filter throwing as unsupported.
    expect(this.dialect.constrainsRelations(Item, { $not: [{ tags: { name: 'x' } }] })).toBe(true);
    expect(this.dialect.constrainsRelations(Item, { $nor: [{ tags: { name: 'x' } }] })).toBe(true);
    expect(this.dialect.constrainsRelations(Item, { $nor: [] })).toBe(false);
    // Refused later by the render, rather than recursing forever on the way there.
    expect(this.dialect.constrainsRelations(Item, { $or: [sql`code IS NOT NULL`] })).toBe(false);
    // A relation aggregate reads the relation's rows too.
    expect(this.dialect.constrainsRelations(Item, { $or: [{ tagsCount: { $gt: 1 } }] })).toBe(true);
  }

  /** A plain filter (`find`, `updateMany`) has nowhere to put the lookups a relation condition needs. */
  shouldThrowOnRelationInPlainFilter() {
    expect(() => this.dialect.where(Item, { tax: { name: 'VAT' } })).toThrow(
      "filtering by relation 'tax' is not supported here on MongoDB",
    );
    expect(() => this.dialect.where(Item, { tags: { $size: 2 } })).toThrow(
      "filtering by relation 'tags' is not supported here on MongoDB",
    );
    expect(() => this.dialect.where(Item, { $or: [{ tagsCount: 2 }] })).toThrow(
      "filtering by relation aggregate 'tagsCount' is not supported here on MongoDB",
    );
  }

  /** A stored aggregate is a column triggers keep, and MongoDB runs none, so it would read what nothing kept. */
  shouldRefuseAStoredAggregate() {
    expect(() => this.dialect.where(MongoCart, {})).toThrow(
      "'MongoCart.lineCount' is stored, a column triggers keep, and MongoDB runs no trigger",
    );
  }

  /** A relation aggregate is one of the pipeline's own values, which every clause reads, and answers under its column. */
  shouldReadARelationAggregateOffTheDocumentsOwnField() {
    const dialect = new MongoDialect({ namingStrategy: new SnakeCaseNamingStrategy() });
    const temp = tempField('field', 'unitCount');
    const stages = dialect.buildAggregateStages(MeasureUnitCategory, {
      $where: { unitCount: { $gte: 1 } },
      $group: { unitCount: true },
      $select: { n: { $count: '*' } },
    });
    expect(Object.keys(stages[1]?.['$addFields'] ?? {})).toEqual([temp]);
    expect(stages[2]).toEqual({ $match: { deleted_at: null, [temp]: { $gte: 1 } } });
    expect(stages[3]).toEqual({ $group: { _id: { unitCount: `$${temp}` }, n: { $sum: 1 } } });
    expect(dialect.select(MeasureUnitCategory, { unitCount: true })).toEqual({ unit_count: 1, _id: 0 });
  }

  /** A relation aggregate read by several clauses is put on the document once. */
  shouldLookUpARelationAggregateOnce() {
    const stages = this.dialect.matchStages(Item, { $or: [{ tagsCount: 1 }, { tagsCount: { $gt: 3 } }] });
    expect(stages.filter((stage) => '$lookup' in stage)).toHaveLength(1);
    const temp = tempField('field', 'tagsCount');
    expect(stages).toContainEqual({ $match: { $or: [{ [temp]: 1 }, { [temp]: { $gt: 3 } }] } });
  }

  /** An aggregate's own `$where` reads a relation through a `$lookup` before the `$group`, tested by its row count. */
  shouldLookUpAnAggregatesRelationConditionBeforeTheGroup() {
    const stages = this.dialect.buildAggregateStages(MeasureUnitCategory, {
      $select: {
        kg: { $count: '*', $where: { measureUnits: { name: 'kg' } } },
        either: { $count: '*', $where: { $or: [{ measureUnits: { name: 'g' } }, { measureUnits: { name: 'l' } }] } },
      },
    });
    expect(stages.map((stage) => Object.keys(stage)[0])).toEqual([
      '$match',
      '$lookup',
      '$lookup',
      '$lookup',
      '$group',
      '$project',
    ]);
    expect(stages.slice(1, 4).map((stage) => stage.$lookup?.as)).toEqual([cond(0), cond(1), cond(2)]);
    expect(stages[4]).toEqual({
      $group: {
        _id: null,
        kg: { $sum: { $cond: [exists(cond(0)), 1, 0] } },
        either: { $sum: { $cond: [{ $or: [exists(cond(1)), exists(cond(2))] }, 1, 0] } },
      },
    });
  }

  /** An aggregate's relation condition takes a temporary the statement's `$where` has not used. */
  shouldNameAnAggregatesRelationConditionPastTheMatch() {
    const stages = this.dialect.buildAggregateStages(MeasureUnitCategory, {
      $where: { measureUnits: { name: 'g' } },
      $select: { kg: { $count: '*', $where: { measureUnits: { name: 'kg' } } } },
    });
    expect(stages.filter((stage) => '$lookup' in stage).map((stage) => stage.$lookup?.as)).toEqual([cond(0), cond(1)]);
  }

  /** A populated to-one is a field of the unwound document, so it sorts by its own column name. */
  shouldSortByRelationField() {
    expect(this.sortOf(Item, { $sort: { tax: { name: -1 } }, $populate: { tax: true } })).toEqual({
      '_uql_joined_tax.name': -1,
    });
    expect(this.sortOf(User, { $sort: { profile: { picture: 1 } }, $populate: { profile: true } })).toEqual({
      '_uql_joined_profile.image': 1,
    });
    // As many of its fields as the caller asks for, and alongside the parent's own columns.
    expect(
      this.sortOf(Item, { $sort: { tax: { name: 1, percentage: -1 }, code: -1 }, $populate: { tax: true } }),
    ).toEqual({
      '_uql_joined_tax.name': 1,
      '_uql_joined_tax.percentage': -1,
      code: -1,
    });
  }

  /**
   * Ordering by a relation `$populate` did not ask for adds the `$lookup` itself, as the SQL dialects
   * add the join. A lookup does put a field on the document where a join is invisible, so the stage
   * that brought it in is followed by the `$unset` that takes it back out - the caller gets the rows
   * it asked for, in the order it asked for.
   */
  shouldSortByAnUnpopulatedRelation() {
    expect(this.sortOf(Item, { $sort: { tax: { name: 1 } } })).toEqual({ [`${tempField('join', 'tax')}.name`]: 1 });

    const pipeline = this.dialect.aggregationPipeline(Item, { $sort: { tax: { name: 1 } } });
    expect(pipeline.map((stage) => Object.keys(stage)[0])).toEqual(['$lookup', '$unwind', '$sort', '$unset']);
    expect(pipeline.at(-1)).toEqual({ $unset: [TEMP_FIELD] });
  }

  /**
   * The grouping keeps only the columns it projects, so an ordering reading a lookup they do not
   * carry has nothing left to read. Refused in the same terms `SELECT DISTINCT` refuses it.
   */
  shouldRejectDistinctSortedByAnUnpopulatedRelation() {
    expect(() =>
      this.dialect.aggregationPipeline(Item, {
        $select: { name: true },
        $distinct: true,
        $sort: { tax: { name: 1 } },
      }),
    ).toThrow("cannot $sort by relation 'tax' with $distinct unless 'tax' is populated");
  }

  /**
   * A distance nothing projects is a field the grouping would key on, so rows with equal names would not collapse.
   * Refused in the terms `SELECT DISTINCT` refuses an ordering by a column it did not select.
   */
  shouldRejectDistinctSortedByAnUnprojectedVectorDistance() {
    @Entity({ name: 'DistinctVector' })
    class DistinctVector {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    expect(() =>
      this.dialect.aggregationPipeline(DistinctVector, {
        $select: { name: true },
        $distinct: true,
        $sort: { vec: { $vector: [1, 2, 3] } },
        $limit: 5,
      }),
    ).toThrow('cannot $sort by a vector distance or text score with $distinct unless it is projected');
  }

  /** A projected distance is a column the grouping keeps, so the ordering it names is answered. */
  shouldGroupDistinctSortedByAProjectedVectorDistance() {
    @Entity({ name: 'DistinctProjected' })
    class DistinctProjected {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const pipeline = this.dialect.aggregationPipeline(DistinctProjected, {
      $select: { name: true },
      $distinct: true,
      $sort: { vec: { $vector: [1, 2, 3], $project: 'distance' } },
      $limit: 5,
    });
    expect(pipeline.some((stage) => '$group' in stage)).toBe(true);
  }

  /** A relation `$populate` asked for stays on the document; only the ordering's own lookups are undone. */
  shouldKeepAPopulatedRelationItAlsoSortsBy() {
    const pipeline = this.dialect.aggregationPipeline(Item, {
      $populate: { tax: true },
      $sort: { tax: { name: 1 } },
    });
    expect(pipeline.some((stage) => '$unset' in stage)).toBe(false);
  }

  shouldThrowOnUnjoinableRelationInSort() {
    // @ts-expect-error: a to-many sorts by `$count` alone
    expect(() => this.sortOf(Item, { $sort: { tags: { name: 1 } }, $populate: { tags: true } })).toThrow(
      "cannot $sort by 'tags'",
    );
    // Every level of the path gets its own lookup, so a nested ordering resolves without populating.
    expect(this.sortOf(Item, { $sort: { tax: { category: { name: 1 } } } })).toEqual({
      [`${tempField('join', 'tax')}.${tempField('join', 'category')}.name`]: 1,
    });
    // Populating the whole path orders by the same nested alias the SQL dialects join to.
    expect(
      this.sortOf(Item, {
        $sort: { tax: { category: { name: -1 } } },
        $populate: { tax: { $populate: { category: true } } },
      }),
    ).toEqual({ '_uql_joined_tax._uql_joined_category.name': -1 });
  }

  /** A `$lookup` for a to-one unwinds one document per parent, so it pages and orders no better than a join. */
  shouldRejectPagingALookedUpRelation() {
    // @ts-expect-error: a to-one takes no `$limit`
    expect(() => this.dialect.aggregationPipeline(Item, { $populate: { tax: { $limit: 5 } } })).toThrow(
      "'$limit' is not supported inside $populate of the to-one relation 'tax'",
    );
    expect(() =>
      // @ts-expect-error: a to-one takes no `$sort`
      this.dialect.aggregationPipeline(Item, { $populate: { tax: { $sort: { name: 1 } } } }),
    ).toThrow("'$sort' is not supported inside $populate of the to-one relation 'tax'");
  }

  /** An unknown path root is a typo (or an injected key) that would otherwise match nothing. */
  shouldThrowOnUnknownPathRoot() {
    // @ts-expect-error: no such field
    expect(() => this.dialect.where(Company, { 'nope.city': 'NY' })).toThrow("'Company' has no field 'nope.city'");
    // a declared JSON field may carry any embedded path
    expect(this.dialect.where(Company, { 'kind.country': 'NY' })).toEqual({ 'kind.country': 'NY' });
  }

  /** A dotted path reads into any embedded document, under a field not typed JSON too, by the root's column. */
  shouldReadAnEmbeddedPathUnderAFieldThatIsNotJson() {
    // @ts-expect-error: the type names paths into JSON fields alone
    expect(this.dialect.where(Profile, { 'picture.url': 'x' })).toEqual({ 'image.url': 'x' });
  }

  shouldThrowOnJsonPathKeysThatAreNoIdentifier() {
    // @ts-expect-error: no such key in the document
    expect(() => this.dialect.where(Company, { 'kind.$where': 'x' })).toThrow(UqlUsageError);
    // @ts-expect-error: no such key in the document
    expect(() => this.dialect.where(Company, { 'kind.': 'x' })).toThrow(UqlUsageError);
    expect(() => this.dialect.getUpdateFilter({ kind: { $set: { 'a.$x': 1 } } })).toThrow(UqlUsageError);
    expect(() => this.dialect.getUpdateFilter({ kind: { $unset: ['$x'] } })).toThrow(UqlUsageError);
  }

  shouldBuildSort() {
    expect(this.sortOf(Item, { $sort: {} })).toEqual({});
    expect(this.sortOf(Item, { $sort: { code: 1 } })).toEqual({ code: 1 });
    expect(this.sortOf(Item, { $sort: { code: -1 } })).toEqual({ code: -1 });
    expect(this.sortOf(Item, { $sort: { code: 1 } })).toEqual({ code: 1 });
    expect(this.sortOf(Item, { $sort: { code: -1 } })).toEqual({ code: -1 });
    expect(this.sortOf(Item, { $sort: { name: 1, createdAt: -1 } })).toEqual({ name: 1, createdAt: -1 });
    expect(this.sortOf(Item, { $sort: { name: -1, createdAt: -1 } })).toEqual({ name: -1, createdAt: -1 });
  }

  shouldNormalizeIds() {
    const meta = getMeta(User);
    expect(this.dialect.normalizeIds(meta, [{ _id: 'abc' }, { _id: 'def' }])).toMatchObject([
      { id: 'abc' },
      { id: 'def' },
    ]);
    expect(this.dialect.normalizeId(meta, undefined)).toBe(undefined);
    expect(this.dialect.normalizeId(meta, { _id: 'abc', company: {}, users: [] })).toMatchObject({
      id: 'abc',
      company: {},
      users: [],
    });
  }

  shouldBuildAggregationPipeline() {
    expect(this.dialect.aggregationPipeline(Item, {})).toEqual([]);

    expect(this.dialect.aggregationPipeline(Item, { $where: {} })).toEqual([]);

    expect(this.dialect.aggregationPipeline(Item, {})).toEqual([]);

    expect(this.dialect.aggregationPipeline(Item, { $sort: { code: 1 } })).toEqual([{ $sort: { code: 1 } }]);

    // A to-many is a lookup of its own read, joined on the parent's key like a to-one.
    expect(this.dialect.aggregationPipeline(User, { $populate: { users: true } })).toEqual([
      { $lookup: { from: 'User', localField: '_id', foreignField: 'creatorId', as: '_uql_joined_users' } },
    ]);

    expect(
      this.dialect.aggregationPipeline(TaxCategory, {
        $populate: { creator: true },
        $where: { pk: '507f1f77bcf86cd799439011' },
        $sort: { creatorId: -1 },
      }),
      // One operator per stage: MongoDB rejects a stage object carrying both `$match` and `$sort`,
      // and the ordering runs before the lookups because it reads none of their fields.
    ).toEqual([
      {
        $match: {
          _id: new ObjectId('507f1f77bcf86cd799439011'),
        },
      },
      {
        $sort: {
          creatorId: -1,
        },
      },
      {
        $lookup: {
          from: 'User',
          localField: 'creatorId',
          foreignField: '_id',
          as: '_uql_joined_creator',
        },
      },
      {
        $unwind: {
          path: '$_uql_joined_creator',
          preserveNullAndEmptyArrays: true,
        },
      },
    ]);

    expect(
      this.dialect.aggregationPipeline(Item, {
        $populate: { measureUnit: true, tax: true },
        $where: { code: '123' },
      }),
    ).toEqual([
      {
        $match: {
          code: '123',
        },
      },
      {
        $lookup: {
          from: 'MeasureUnit',
          localField: 'measureUnitId',
          foreignField: '_id',
          pipeline: [{ $match: { deletedAt: null } }],
          as: '_uql_joined_measureUnit',
        },
      },
      {
        $unwind: { path: '$_uql_joined_measureUnit', preserveNullAndEmptyArrays: true },
      },
      {
        $lookup: {
          from: 'Tax',
          localField: 'taxId',
          foreignField: '_id',
          as: '_uql_joined_tax',
        },
      },
      {
        $unwind: { path: '$_uql_joined_tax', preserveNullAndEmptyArrays: true },
      },
    ]);

    expect(
      this.dialect.aggregationPipeline(User, {
        $populate: { profile: true },
        $where: { id: '65496146f8f7899f63768df1' },
        $limit: 1,
      }),
    ).toEqual([
      {
        $match: {
          _id: new ObjectId('65496146f8f7899f63768df1'),
        },
      },
      // Nothing here is `$required`, so paging runs before the lookups.
      { $limit: 1 },
      {
        $lookup: {
          from: 'user_profile',
          localField: '_id',
          foreignField: 'creatorId',
          as: '_uql_joined_profile',
        },
      },
      {
        $unwind: {
          path: '$_uql_joined_profile',
          preserveNullAndEmptyArrays: true,
        },
      },
    ]);

    expect(
      this.dialect.aggregationPipeline(User, {
        $populate: { profile: true },
        $where: { id: '65496146f8f7899f63768df1' },
        $limit: 1,
      }),
    ).toEqual([
      {
        $match: {
          _id: new ObjectId('65496146f8f7899f63768df1'),
        },
      },
      // Nothing here is `$required`, so paging runs before the lookups.
      { $limit: 1 },
      {
        $lookup: {
          from: 'user_profile',
          localField: '_id',
          foreignField: 'creatorId',
          as: '_uql_joined_profile',
        },
      },
      {
        $unwind: {
          path: '$_uql_joined_profile',
          preserveNullAndEmptyArrays: true,
        },
      },
    ]);

    // Test referenceSort branch for 11 relation with $sort
    expect(
      this.dialect.aggregationPipeline(User, {
        $populate: { profile: true },
        $where: { id: '65496146f8f7899f63768df1' },
        $sort: { name: 1 },
        $limit: 1,
      }),
    ).toEqual([
      {
        $match: {
          _id: new ObjectId('65496146f8f7899f63768df1'),
        },
      },
      {
        $sort: {
          name: 1,
        },
      },
      { $limit: 1 },
      {
        $lookup: {
          from: 'user_profile',
          localField: '_id',
          foreignField: 'creatorId',
          as: '_uql_joined_profile',
        },
      },
      {
        $unwind: {
          path: '$_uql_joined_profile',
          preserveNullAndEmptyArrays: true,
        },
      },
    ]);
  }

  /**
   * A policy on a joined to-one applies to a bare `$populate`, with no `$where` of its own, as it does on
   * the SQL dialects.
   */
  shouldApplySecurityFilterToLookupPopulateWithoutExplicitWhere() {
    const pipeline = withContext({ secureTenantId: 5 }, () =>
      this.dialect.aggregationPipeline(SecureParent, {
        $select: { id: true },
        $populate: { related: { $select: { id: true, name: true } } },
      }),
    );
    expect(pipeline).toEqual([
      {
        $lookup: {
          from: 'SecureRelated',
          localField: 'relatedId',
          foreignField: '_id',
          // no `_id` key: MongoDB returns it by default, which is how the joined row keeps its id
          pipeline: [{ $match: { $and: [{ tenantId: 5 }] } }, { $project: { name: 1, _id: 1 } }],
          as: '_uql_joined_related',
        },
      },
      {
        $unwind: { path: '$_uql_joined_related', preserveNullAndEmptyArrays: true },
      },
      {
        $project: { _id: 1, _uql_joined_related: 1 },
      },
    ]);
  }

  /** A looked-up to-one whose policy reads a key the context lacks matches no row, as SQL's join does. */
  shouldLookUpNoRowForAPopulateWhoseContextIsMissing() {
    const pipeline = this.dialect.aggregationPipeline(SecureParent, {
      $select: { id: true },
      $populate: { related: { $select: { id: true, name: true } } },
    });
    expect(JSON.stringify(pipeline)).toContain('{"_id":{"$in":[]}}');
  }
  shouldTransformBetweenOperator() {
    const result = this.dialect.where(Item, { createdAt: { $between: [100, 200] } });
    expect(result).toEqual({
      createdAt: { $gte: 100, $lte: 200 },
    });
  }

  shouldTransformIsNullOperator() {
    expect(this.dialect.where(Item, { name: { $isNull: true } })).toEqual({
      name: { $eq: null },
    });
    expect(this.dialect.where(Item, { name: { $isNull: false } })).toEqual({
      name: { $ne: null },
    });
  }

  shouldTransformIsNotNullOperator() {
    expect(this.dialect.where(Item, { name: { $isNotNull: true } })).toEqual({
      name: { $ne: null },
    });
    expect(this.dialect.where(Item, { name: { $isNotNull: false } })).toEqual({
      name: { $eq: null },
    });
  }

  shouldPassThroughAllOperator() {
    expect(this.dialect.where(JsonRecord, { entries: { $all: ['a', 'b', 'c'] } })).toEqual({
      entries: { $all: ['a', 'b', 'c'] },
    });
  }

  shouldPassThroughSizeOperator() {
    expect(this.dialect.where(JsonRecord, { entries: { $size: 3 } })).toEqual({ entries: { $size: 3 } });
  }

  shouldMatchAnElementByWhatItHolds() {
    expect(
      this.dialect.where(JsonRecord, {
        entries: { $elemMatch: { tags: ['a'], meta: { size: 1 }, price: { $gt: 1 } } },
      }),
    ).toEqual({ entries: { $elemMatch: { tags: { $all: ['a'] }, 'meta.size': 1, price: { $gt: 1 } } } });
    expect(this.dialect.where(JsonRecord, { entries: { $all: ['a', { name: 'b', tags: ['x'] }] } })).toEqual({
      entries: { $all: [{ $elemMatch: { $eq: 'a' } }, { $elemMatch: { name: 'b', tags: { $all: ['x'] } } }] },
    });
    expect(this.dialect.where(JsonRecord, { entries: { $all: [[1, 2]] } })).toEqual({
      entries: { $all: [{ $elemMatch: { $all: [{ $elemMatch: { $eq: 1 } }, { $elemMatch: { $eq: 2 } }] } }] },
    });
  }

  shouldPassThroughElemMatchOperator() {
    expect(this.dialect.where(JsonRecord, { entries: { $elemMatch: { foo: { $not: {} }, bar: 1 } } })).toStrictEqual({
      entries: { $elemMatch: { bar: 1 } },
    });
    expect(this.dialect.where(JsonRecord, { entries: { $elemMatch: { foo: 'bar' } } })).toEqual({
      entries: { $elemMatch: { foo: 'bar' } },
    });
  }

  /** MongoDB holds one of each operator per field, so a second one spelled the same goes under a double `$not`. */
  shouldHoldEveryOperatorSpelledAlike() {
    const ends = { $regex: String.raw`z\z` };
    expect(this.dialect.where(Item, { name: { $istartsWith: 'a', $endsWith: 'z' } })).toEqual({
      name: { $regex: '^a', $options: 'i', $not: { $not: ends } },
    });
    expect(this.dialect.where(Item, { name: { $isNotNull: true, $ne: 'x' } })).toEqual({
      name: { $ne: null, $not: { $not: { $ne: 'x' } } },
    });
    expect(this.dialect.where(Item, { name: { $startsWith: 'a', $endsWith: 'z', $not: { $eq: 'az' } } })).toEqual({
      name: { $regex: '^a', $not: { $not: { $not: { $eq: 'az' }, ...ends } } },
    });
  }

  shouldTransformStringOperatorsToRegex() {
    expect(this.dialect.where(Item, { name: { $startsWith: 'abc' } })).toEqual({
      name: { $regex: '^abc' },
    });
    expect(this.dialect.where(Item, { name: { $endsWith: 'xyz' } })).toEqual({
      name: { $regex: String.raw`xyz\z` },
    });
    expect(this.dialect.where(Item, { name: { $includes: 'test' } })).toEqual({
      name: { $regex: 'test' },
    });
    expect(this.dialect.where(Item, { name: { $like: '%test%' } })).toEqual({
      name: { $regex: 'test' },
    });
    // A `$like` is whole-string, its `_` any one character and `\` an escape; a value is literal.
    expect(this.dialect.where(Item, { name: { $like: 'a_b\\%' } })).toEqual({
      name: { $regex: String.raw`^a[\s\S]b%\z` },
    });
    expect(this.dialect.where(Item, { name: { $startsWith: 'a.b(' } })).toEqual({
      name: { $regex: String.raw`^a\.b\(` },
    });
    // Case-insensitive operators
    expect(this.dialect.where(Item, { name: { $istartsWith: 'abc' } })).toEqual({
      name: { $regex: '^abc', $options: 'i' },
    });
    expect(this.dialect.where(Item, { name: { $iendsWith: 'xyz' } })).toEqual({
      name: { $regex: String.raw`xyz\z`, $options: 'i' },
    });
    expect(this.dialect.where(Item, { name: { $iincludes: 'test' } })).toEqual({
      name: { $regex: 'test', $options: 'i' },
    });
    expect(this.dialect.where(Item, { name: { $iincludes: 'data' } })).toEqual({
      name: { $regex: 'data', $options: 'i' },
    });
    expect(this.dialect.where(Item, { name: { $includes: 'val' } })).toEqual({
      name: { $regex: 'val' },
    });
    expect(this.dialect.where(Item, { name: { $ilike: '%test%' } })).toEqual({
      name: { $regex: 'test', $options: 'i' },
    });
  }

  shouldNotResolveAggregateOperatorViaThePrototypeChain() {
    expect(() =>
      // @ts-expect-error: an inherited property, not an aggregate function
      this.dialect.buildAggregateStages(Item, { $select: { total: { toString: 'salePrice' } } }),
    ).toThrow('unsupported aggregate operator: toString');
  }

  shouldBuildAggregateStagesBasicCount() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
    });
    expect(stages).toEqual([{ $group: { _id: null, count: { $sum: 1 } } }, { $project: { _id: 0, count: 1 } }]);
  }

  /**
   * A group key reaches a to-one relation's field through its lookup, unwound keeping a row with no match,
   * and an aggregate's own `$where` is the expression a `$cond` tests.
   */
  shouldBuildAggregateStagesAcrossARelationFilteringEachAggregate() {
    const isNull = (ref: string) => ({ $eq: [{ $ifNull: [ref, null] }, null] });
    const sold = {
      $and: [
        { $eq: ['$code', { $literal: 'a' }] },
        { $and: [{ $isNumber: '$salePrice' }, { $lt: ['$salePrice', 5] }] },
      ],
    };
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { taxName: { tax: { name: true } } },
      $select: {
        sold: { $sum: { salePrice: true }, $where: { code: 'a', salePrice: { $lt: 5 } } },
        n: { $count: '*', $where: { $or: [{ code: 'b' }, { code: null }] } },
      },
    });
    expect(stages).toEqual([
      { $lookup: { from: 'Tax', localField: 'taxId', foreignField: '_id', as: '_uql_temp.join_tax' } },
      { $unwind: { path: '$_uql_temp.join_tax', preserveNullAndEmptyArrays: false } },
      {
        $group: {
          _id: { taxName: '$_uql_temp.join_tax.name' },
          sold: { $sum: { $cond: [sold, '$salePrice', null] } },
          _uql_count_sold: { $sum: { $cond: [sold, { $cond: [isNull('$salePrice'), 0, 1] }, 0] } },
          n: { $sum: { $cond: [{ $or: [{ $eq: ['$code', { $literal: 'b' }] }, isNull('$code')] }, 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          taxName: '$_id.taxName',
          sold: { $cond: [{ $eq: ['$_uql_count_sold', 0] }, null, '$sold'] },
          n: 1,
        },
      },
    ]);
  }

  /** A group path two relations deep reads the inner lookup's field under the outer one's. */
  shouldGroupByARelationTwoDeep() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { category: { tax: { category: { name: true } } } },
      $select: { n: { $count: '*' } },
    });
    expect(stages[2]).toEqual({
      $group: { _id: { category: '$_uql_temp.join_tax._uql_temp.join_category.name' }, n: { $sum: 1 } },
    });
  }

  /** A filter on the relation the group path joins runs inside that `$lookup`, not in a second one. */
  shouldFilterAGroupedRelationInsideItsLookup() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $where: { tax: { name: 'vat' } },
      $group: { taxName: { tax: { name: true } } },
      $select: { n: { $count: '*' } },
    });
    expect(stages.slice(0, 2)).toEqual([
      {
        $lookup: {
          from: 'Tax',
          localField: 'taxId',
          foreignField: '_id',
          pipeline: [{ $match: { name: 'vat' } }],
          as: '_uql_temp.join_tax',
        },
      },
      { $unwind: { path: '$_uql_temp.join_tax', preserveNullAndEmptyArrays: false } },
    ]);
  }

  /**
   * Each operator an aggregate's own `$where` takes, as the expression a `$cond` tests, matching what a
   * query's filter matches: an ordering compares within the operand's type, a string test reads strings
   * only, an array operator arrays only, and every value is a literal, never a field or an operator.
   */
  shouldTranslateAnAggregateFilterIntoAnExpression() {
    const counted = (test: unknown) => ({ $group: { _id: null, n: { $sum: { $cond: [test, 1, 0] } } } });
    const counting = (where: QueryWhere<Item>) =>
      this.dialect.buildAggregateStages(Item, { $select: { n: { $count: '*', $where: where } } })[0];
    const countingCompanies = (where: QueryWhere<Company>) =>
      this.dialect.buildAggregateStages(Company, { $select: { n: { $count: '*', $where: where } } })[0];
    const lit = (value: unknown) => ({ $literal: value });
    const isNull = (ref: string) => ({ $eq: [{ $ifNull: [ref, null] }, null] });
    const present = (ref: string) => ({ $not: [isNull(ref)] });
    const numeric = (op: string, ref: string, value: number) => ({
      $and: [{ $isNumber: ref }, { [op]: [ref, value] }],
    });
    const textual = (ref: string, match: Record<string, unknown>) => ({
      $cond: [{ $eq: [{ $type: ref }, 'string'] }, { $regexMatch: { input: ref, ...match } }, false],
    });
    const anyElement = (ref: string, test: unknown) => ({
      $cond: [{ $isArray: ref }, { $anyElementTrue: [{ $map: { input: ref, in: test } }] }, false],
    });
    const within = (ref: string, values: unknown[]) => ({ $in: [{ $ifNull: [ref, null] }, values.map(lit)] });

    expect(counting({ code: { $eq: 'a' } })).toEqual(counted({ $eq: ['$code', lit('a')] }));
    expect(counting({ code: '$name' })).toEqual(counted({ $eq: ['$code', lit('$name')] }));
    expect(counting({ code: { $ne: 'a' } })).toEqual(counted({ $not: [{ $eq: ['$code', lit('a')] }] }));
    expect(counting({ code: { $ne: null } })).toEqual(counted({ $not: [isNull('$code')] }));
    expect(counting({ salePrice: { $gte: 1, $lt: 9 } })).toEqual(
      counted({ $and: [numeric('$gte', '$salePrice', 1), numeric('$lt', '$salePrice', 9)] }),
    );
    expect(counting({ salePrice: { $between: [1, 9] } })).toEqual(
      counted({ $and: [numeric('$gte', '$salePrice', 1), numeric('$lte', '$salePrice', 9)] }),
    );
    expect(counting({ code: { $gt: 'm' } })).toEqual(
      counted({ $and: [{ $eq: [{ $type: '$code' }, { $type: lit('m') }] }, { $gt: ['$code', lit('m')] }] }),
    );
    expect(counting({ code: ['a', 'b'] })).toEqual(counted(within('$code', ['a', 'b'])));
    expect(counting({ code: { $in: ['a'], $nin: ['b'] } })).toEqual(
      counted({ $and: [within('$code', ['a']), { $not: [within('$code', ['b'])] }] }),
    );
    expect(counting({ code: { $isNull: true } })).toEqual(counted(isNull('$code')));
    expect(counting({ code: { $isNull: false } })).toEqual(counted(present('$code')));
    expect(counting({ code: { $isNotNull: true } })).toEqual(counted(present('$code')));
    expect(counting({ code: { $isNotNull: false } })).toEqual(counted(isNull('$code')));
    expect(counting({ code: { $not: 'a' } })).toEqual(counted({ $not: [{ $eq: ['$code', lit('a')] }] }));
    expect(counting({ code: { $not: { $in: ['a'] } } })).toEqual(counted({ $not: [within('$code', ['a'])] }));
    expect(counting({ name: { $startsWith: 'a.' } })).toEqual(
      counted(textual('$name', { regex: lit(String.raw`^a\.`) })),
    );
    expect(counting({ name: { $iincludes: '%' } })).toEqual(
      counted(textual('$name', { regex: lit('%'), options: 'i' })),
    );
    expect(counting({ name: { $regex: '^a' } })).toEqual(counted(textual('$name', { regex: lit('^a') })));
    expect(counting({ $not: [{ code: 'a' }], $nor: [{ code: 'b' }, { code: 'c' }] })).toEqual(
      counted({ $not: [{ $or: ['a', 'b', 'c'].map((code) => ({ $eq: ['$code', lit(code)] })) }] }),
    );
    // A key holds an `ObjectId` on the document, so its hex spelling is converted as a query's is.
    const taxId = '65f0c0ffee0000000000abcd';
    expect(counting({ taxId })).toEqual(counted({ $eq: ['$taxId', lit(new ObjectId(taxId))] }));

    expect(countingCompanies({ 'kind.tags': { $size: { $gte: 2 } } })).toEqual(
      counted({
        $and: [
          { $isArray: '$kind.tags' },
          { $gte: [{ $size: { $cond: [{ $isArray: '$kind.tags' }, '$kind.tags', []] } }, 2] },
        ],
      }),
    );
    expect(countingCompanies({ 'kind.tags': { $all: ['a', 'b'] } })).toEqual(
      counted({
        $and: ['a', 'b'].map((tag) => ({
          $cond: [{ $isArray: '$kind.tags' }, { $in: [lit(tag), '$kind.tags'] }, false],
        })),
      }),
    );
    expect(countingCompanies({ 'kind.items': { $elemMatch: { name: 'a', count: { $gt: 1 } } } })).toEqual(
      counted(
        anyElement('$kind.items', {
          $and: [{ $eq: ['$$this.name', lit('a')] }, numeric('$gt', '$$this.count', 1)],
        }),
      ),
    );
  }

  /** A bigint operand keeps `$isNumber`'s width tolerance in an aggregate's ordering, not an exact BSON type. */
  shouldKeepBigintOrderingWidthTolerantInAnAggregateFilter() {
    const [stage] = this.dialect.buildAggregateStages(TypedRow, {
      $select: { n: { $count: '*', $where: { wide: { $gt: 0n } } } },
    });
    // `$isNumber` matches a numeric of any width (an int or double held in a BIGINT column), where a strict
    // `$type` equality would demand `long` and silently drop those rows.
    const test = { $and: [{ $isNumber: '$wide' }, { $gt: ['$wide', { $literal: 0n }] }] };
    expect(stage).toEqual({ $group: { _id: null, n: { $sum: { $cond: [test, 1, 0] } } } });
  }

  /** An aggregate's own `$where` refuses by name what an expression cannot read. */
  shouldRefuseAnAggregateFilterItCannotTranslate() {
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { n: { $count: '*', $where: { $text: { $fields: { name: true }, $value: 'a' } } } },
      }),
    ).toThrow("aggregate $where operator '$text' is not supported on MongoDB");
    expect(() =>
      this.dialect.buildAggregateStages(Item, { $select: { n: { $count: '*', $where: { $or: [sql`1 = 1`] } } } }),
    ).toThrow('sql() in $where is not supported on MongoDB');
    expect(() =>
      this.dialect.buildAggregateStages(MeasureUnit, { $group: { units: { category: { unitCount: true } } } }),
    ).toThrow("cannot $group by 'category.unitCount' on MongoDB: a joined row's relation aggregate is not read");
    expect(() =>
      this.dialect.buildAggregateStages(Company, {
        // @ts-expect-error a field and an operator in one `$elemMatch`
        $select: { n: { $count: '*', $where: { 'kind.items': { $elemMatch: { name: 'a', $gt: 1 } } } } },
      }),
    ).toThrow('unknown operator: name');
    expect(() =>
      this.dialect.buildAggregateStages(VectorDoc, {
        $select: { n: { $count: '*', $where: { vec: { $near: { $vector: [1, 2, 3], $lt: 0.3 } } } } },
      }),
    ).toThrow('$near is not supported on MongoDB');
    expect(() =>
      this.dialect.buildAggregateStages(Company, {
        // @ts-expect-error: `$size` takes a number or its bounds
        $select: { n: { $count: '*', $where: { 'kind.tags': { $size: '3' } } } },
      }),
    ).toThrow('$size expects a number or bounds, got string');
  }

  /** A relation aggregate only the `$group` reads is computed after the `$match`, over the rows it kept. */
  shouldBuildAggregateStagesOverARelationAggregate() {
    const stages = this.dialect.buildAggregateStages(MeasureUnitCategory, {
      $group: { unitCount: true },
      $select: { n: { $count: '*' } },
    });
    expect(stages[0]).toEqual({ $match: { deletedAt: null } });
    expect(stages[1]).toHaveProperty('$lookup');
    expect(stages.slice(-2)).toEqual([
      { $group: { _id: { unitCount: `$${tempField('field', 'unitCount')}` }, n: { $sum: 1 } } },
      { $project: { _id: 0, unitCount: '$_id.unitCount', n: 1 } },
    ]);
  }

  /**
   * A `$having` value that is not an operator map is a value to compare against, exactly as on the
   * SQL side. Keeping only numbers and objects dropped a string or boolean without a word, so the
   * caller got every group back instead of the filtered ones.
   */
  shouldBuildAggregate$havingByBareValue() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { n: { $count: '*' } },
      $having: { code: 'abc' },
    });
    expect(stages.at(-1)).toEqual({ $match: { code: 'abc' } });

    const byList = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { n: { $count: '*' } },
      $having: { code: ['a', 'b'] },
    });
    expect(byList.at(-1)).toEqual({ $match: { code: { $in: ['a', 'b'] } } });
  }

  shouldThrowOnEmptyAggregate() {
    expect(() => this.dialect.buildAggregateStages(Item, {})).toThrow(
      'aggregate requires at least one $group column or $select function',
    );
  }

  shouldBuildAggregateStagesGroupByWithAccumulators() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: {
        total: { $sum: { salePrice: true } },
        avg: { $avg: { salePrice: true } },
        min: { $min: { salePrice: true } },
        max: { $max: { salePrice: true } },
      },
    });
    // `$sum` answers 0 over no values where SQL answers null, so a count of what it read decides.
    const isNull = { $eq: [{ $ifNull: ['$salePrice', null] }, null] };
    expect(stages).toEqual([
      {
        $group: {
          _id: { code: '$code' },
          total: { $sum: '$salePrice' },
          _uql_count_total: { $sum: { $cond: [isNull, 0, 1] } },
          avg: { $avg: '$salePrice' },
          min: { $min: '$salePrice' },
          max: { $max: '$salePrice' },
        },
      },
      {
        $project: {
          _id: 0,
          code: '$_id.code',
          total: { $cond: [{ $eq: ['$_uql_count_total', 0] }, null, '$total'] },
          avg: 1,
          min: 1,
          max: 1,
        },
      },
    ]);
  }

  shouldBuildAggregateStagesCountDistinct() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { total: { $count: '*' }, distinctNames: { $countDistinct: { name: true } } },
    });
    expect(stages).toEqual([
      {
        $group: {
          _id: { code: '$code' },
          total: { $sum: 1 },
          distinctNames: { $addToSet: '$name' },
        },
      },
      {
        $project: {
          _id: 0,
          code: '$_id.code',
          total: 1,
          distinctNames: { $size: { $setDifference: ['$distinctNames', [null]] } },
        },
      },
    ]);
  }

  shouldBuildAggregateStagesCountDistinctWithoutGroupKey() {
    // A grand-total distinct count still needs the $project to reduce the set to its size.
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { distinctNames: { $countDistinct: { name: true } } },
    });
    expect(stages).toEqual([
      { $group: { _id: null, distinctNames: { $addToSet: '$name' } } },
      { $project: { _id: 0, distinctNames: { $size: { $setDifference: ['$distinctNames', [null]] } } } },
    ]);
  }

  shouldBuildAggregateStagesCountField() {
    // COUNT(field) counts non-null values (matching SQL), unlike COUNT(*) which counts every row, and
    // a missing field is as null as a null one, which an expression tells apart.
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { named: { $count: { name: true } } },
    });
    const isNull = { $eq: [{ $ifNull: ['$name', null] }, null] };
    expect(stages).toEqual([
      { $group: { _id: { code: '$code' }, named: { $sum: { $cond: [isNull, 0, 1] } } } },
      { $project: { _id: 0, code: '$_id.code', named: 1 } },
    ]);
  }

  shouldBuildAggregateStagesWithWhere() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $where: { code: '123' },
    });
    expect(stages).toEqual([
      { $match: { code: '123' } },
      { $group: { _id: null, count: { $sum: 1 } } },
      { $project: { _id: 0, count: 1 } },
    ]);
  }

  shouldBuildAggregateStagesWithHavingNumber() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { count: { $count: '*' } },
      $having: { count: 5 },
    });
    expect(stages).toEqual([
      {
        $group: {
          _id: { code: '$code' },
          count: { $sum: 1 },
        },
      },
      {
        $project: { _id: 0, code: '$_id.code', count: 1 },
      },
      {
        $match: { count: 5 },
      },
    ]);
  }

  shouldBuildAggregateStagesWithHavingOperator() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $having: { count: { $gte: 3 } },
    });
    expect(stages).toEqual([
      { $group: { _id: null, count: { $sum: 1 } } },
      { $project: { _id: 0, count: 1 } },
      { $match: { count: { $gte: 3 } } },
    ]);
  }

  /** Refused before the server sees it, with the SQL dialects' message. */
  shouldRejectAnUnknownHavingOperator() {
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { count: { $count: '*' } },
        $having: { count: { $bogus: 3 } },
      }),
    ).toThrow('unsupported HAVING operator: $bogus');
  }

  shouldRefuseAnUndefinedHavingCondition() {
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { count: { $count: '*' } },
        $having: { count: undefined },
      }),
    ).toThrow("$having holds undefined at 'count'");
  }

  shouldBuildAggregateStagesWithSort() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $sort: { count: -1 },
    });
    expect(stages).toEqual([
      { $group: { _id: null, count: { $sum: 1 } } },
      { $project: { _id: 0, count: 1 } },
      { $sort: { count: -1 } },
    ]);
  }

  shouldBuildAggregateStagesWithEmptySort() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $sort: {},
    });
    expect(stages).toEqual([{ $group: { _id: null, count: { $sum: 1 } } }, { $project: { _id: 0, count: 1 } }]);
  }

  shouldBuildAggregateStagesWithAnEmptyWhere() {
    const stages = this.dialect.buildAggregateStages(Item, { $select: { count: { $count: '*' } }, $where: {} });
    expect(stages).toEqual([{ $group: { _id: null, count: { $sum: 1 } } }, { $project: { _id: 0, count: 1 } }]);
  }

  /** A key declared by a type name, not a class, reads as that name in the refusal. */
  shouldRefuseToMintAKeyDeclaredByTypeName() {
    @Entity()
    class BigKeyed {
      @Field(f.column('bigint').autoIncrement()) id?: bigint;
      @Field(f.string().nullable()) title?: string | null;
    }
    expect(() => this.dialect.getPersistables(getMeta(BigKeyed), { title: 't' }, 'onInsert')).toThrow(
      "'BigKeyed.id' is declared 'bigint' and left to the database",
    );
  }

  /** Nothing projected is every column, key included, so a `$distinct` over it has nothing to collapse. */
  shouldGroupNothingForADistinctThatProjectsNoColumn() {
    expect(this.dialect.aggregationPipeline(Item, { $distinct: true })).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ $group: expect.anything() })]),
    );
  }

  /** The same refusal the SQLite family answers with: one rule, worded once. */
  shouldRejectARowLock() {
    expect(() => this.dialect.assertLockSupported(Item, { $lock: true })).toThrow(
      'MongoDB does not support row-level locking ($lock)',
    );
  }

  /** `false` takes no lock, so a query built conditionally runs here as it does on SQLite. */
  shouldAcceptALockOfFalse() {
    expect(() => this.dialect.assertLockSupported(Item, { $lock: false })).not.toThrow();
  }

  shouldReadAnUndefinedGroupOperatorAsConstrainingNoRelation() {
    expect(this.dialect.constrainsRelations(Item, { $and: undefined })).toBe(false);
  }

  /** An ordering by a relation's tally leaves none of it on the rows. */
  shouldUnsetWhatASortByARelationAggregateParked() {
    const pipeline = this.dialect.aggregationPipeline(MeasureUnitCategory, { $sort: { measureUnits: { $count: -1 } } });
    expect(pipeline.at(-1)).toEqual({ $unset: [TEMP_FIELD] });
  }

  /** A `$lookup` brings a relation in one row at a time, so there is nothing under it to rank by distance. */
  /** A parent ranks by its nearest related row, read by the same lookup a relation `$count` sorts by. */
  shouldRankByTheNearestRowOfARelation() {
    const pipeline = this.dialect.aggregationPipeline(VectorDoc, {
      $sort: { name: 1, chunks: { vec: { $vector: [3, 4, 0], $distance: 'l2' } } },
    });
    const field = tempField('sort', 'min.chunks.vec');
    const [lookup, lifted] = pipeline;

    expect(lookup.$lookup?.as).toBe(field);
    expect(lookup.$lookup?.pipeline?.at(-1)).toEqual({
      $group: { _id: null, [AGGREGATE_VALUE_ALIAS]: { $min: vectorDistanceExpr('vec', [3, 4, 0], 'l2') } },
    });
    expect(lifted.$addFields?.[field]).toBeDefined();
    // The distance orders first wherever it appears, as on the SQL dialects.
    expect(pipeline.find((stage) => stage.$sort)?.$sort).toEqual({ [field]: 1, name: 1 });
    expect(pipeline.at(-1)).toEqual({ $unset: [TEMP_FIELD] });
  }

  /** A many-to-many's lookup reads its junction's rows, so each is swapped for its target before the aggregate. */
  shouldRankByTheNearestTargetOfAManyToMany() {
    const [lookup] = this.dialect.aggregationPipeline(VectorDoc, { $sort: { cited: { vec: { $vector: [1, 0, 0] } } } });
    const stages = lookup.$lookup?.pipeline ?? [];

    expect(stages.at(-2)).toEqual({ $replaceRoot: { newRoot: { $arrayElemAt: [`$${REL_NESTED_KEY}`, 0] } } });
    expect(stages.at(-1)?.$group).toEqual({
      _id: null,
      [AGGREGATE_VALUE_ALIAS]: { $min: vectorDistanceExpr('vec', [1, 0, 0], 'cosine') },
    });
  }

  shouldRejectANearestSortUnderARelation() {
    expect(() =>
      this.dialect.aggregationPipeline(VectorChunk, {
        $populate: { doc: true },
        $sort: { doc: { chunks: { vec: { $vector: [1, 2, 3] } } } },
      }),
    ).toThrow("$sort by 'doc.chunks.vec' is only supported on the queried entity");
  }

  /** The tally rides on a field only the queried entity's own pipeline adds, so a nested one is refused. */
  shouldRejectACountSortUnderARelation() {
    expect(() =>
      this.dialect.aggregationPipeline(ItemAdjustment, {
        $populate: { item: true },
        $sort: { item: { tags: { $count: -1 } } },
      }),
    ).toThrow("$sort by 'item.tags.$count' is only supported on the queried entity");
  }

  /** A text score belongs to the queried entity's own match, so a relation has none to order by. */
  shouldRejectATextSortUnderARelation() {
    expect(() =>
      this.dialect.aggregationPipeline(Item, {
        $populate: { tax: true },
        // @ts-expect-error: a relation sorts by its own fields, and `$text` is none
        $sort: { tax: { $text: 'desc' } },
      }),
    ).toThrow("$sort by $text is only supported on the queried entity, not on relation 'tax'");
  }

  /** A soft-deleted link is no link: the junction's own filter runs before its target is read. */
  shouldFollowOnlyTheLiveLinksOfASoftDeletableJunction() {
    const [lookup] = this.dialect.matchStages(SecureCollection, { linkedChildren: { id: 1 } });

    expect(lookup.$lookup).toMatchObject({
      from: 'SecureCollectionLink',
      localField: '_id',
      foreignField: 'secureCollectionId',
    });
    expect(lookup.$lookup?.pipeline?.[0]).toEqual({ $match: { deletedAt: null } });
  }

  /** A key MongoDB itself names `_id` stays `_id`: there is no second name to move it to. */
  shouldKeepAKeyThatIsAlreadyNamedId() {
    @Entity()
    class RawDoc {
      @Field(f.string().id()) _id?: string;
      @Field(f.string().nullable()) title?: string | null;
    }
    expect(this.dialect.normalizeId(getMeta(RawDoc), { _id: 'x', title: 't' })).toEqual({ _id: 'x', title: 't' });
  }

  shouldRejectAnAggregateHavingOrSortOnAColumnItDoesNotEmit() {
    const cause = 'it is neither a $group column nor a $select alias';
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { count: { $count: '*' } },
        $having: { conut: 1 },
      }),
    ).toThrow(`cannot $having by 'conut': ${cause}`);
    expect(() =>
      this.dialect.buildAggregateStages(Item, {
        $select: { count: { $count: '*' } },
        $sort: { conut: 1 },
      }),
    ).toThrow(`cannot $sort by 'conut': ${cause}`);
  }

  shouldBuildAggregateStagesWithSkipAndLimit() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $skip: 10,
      $limit: 5,
    });
    expect(stages).toEqual([
      { $group: { _id: null, count: { $sum: 1 } } },
      { $project: { _id: 0, count: 1 } },
      { $skip: 10 },
      { $limit: 5 },
    ]);
  }

  shouldBuildAggregateStagesFullPipeline() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { count: { $count: '*' } },
      $where: { code: { $ne: '' } },
      $having: { count: { $gt: 1 } },
      $sort: { count: -1 },
      $skip: 0,
      $limit: 10,
    });
    expect(stages).toEqual([
      { $match: { code: { $ne: '' } } },
      {
        $group: {
          _id: { code: '$code' },
          count: { $sum: 1 },
        },
      },
      { $project: { _id: 0, code: '$_id.code', count: 1 } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { count: -1 } },
      { $skip: 0 },
      { $limit: 10 },
    ]);
  }

  shouldBuildAggregateStagesNormalizeStringSortDescToNumeric() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $select: { count: { $count: '*' } },
      $sort: { count: 'desc' },
    });
    const sortStage = stages.find((s) => '$sort' in s);
    expect(sortStage).toEqual({ $sort: { count: -1 } });
  }

  shouldBuildAggregateStagesNormalizeStringSortAscToNumeric() {
    const stages = this.dialect.buildAggregateStages(Item, {
      $group: { code: true },
      $select: { count: { $count: '*' } },
      $sort: { code: 'asc', count: 'desc' },
    });
    const sortStage = stages.find((s) => '$sort' in s);
    expect(sortStage).toEqual({ $sort: { code: 1, count: -1 } });
  }
  shouldBuildBasicVectorSearchStage() {
    @Entity({ name: 'VectorItem' })
    class VectorItem {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorItem, { vec: { $vector: [1, 2, 3] } }, undefined, 10);
    expect(result).toEqual({
      $vectorSearch: {
        index: 'vec_index',
        path: 'vec',
        queryVector: [1, 2, 3],
        numCandidates: 100,
        limit: 10,
      },
    });
  }

  /** The search's own filter holds the scope, whether or not the caller narrows it. */
  shouldHoldAVectorSearchWithNoWhereToItsPolicies() {
    @Entity({ name: 'VectorHeld', policies: [{ must: { orgId: $context.orgId } }] })
    class VectorHeld {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number()) orgId!: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const stage = withContext({ orgId: 1 }, () =>
      this.vectorStage(VectorHeld, { vec: { $vector: [1, 2, 3] } }, undefined, 10),
    );
    expect(stage).toMatchObject({ $vectorSearch: { filter: { $and: [{ orgId: 1 }] } } });
  }

  /** A sort may name what it projects, as on SQL, and never re-orders the distance it ranks by. */
  shouldSortByANameTheSortProjects() {
    const $sort: object = { $text: { $order: 'desc', $project: 'score' }, name: 1, score: 1 };
    const read = this.dialect.readPlan(Item, { $where: { $text: { $value: 'a' } }, $sort });
    expect(JSON.stringify(read)).toContain('"$sort":{"score":1,"name":1}');

    const ranked = this.dialect.aggregationPipeline(VectorDoc, {
      $sort: { vec: { $vector: [1, 2, 3], $project: 'dist' }, ...({ dist: -1 } as object) },
      $limit: 3,
    });
    expect(ranked).toContainEqual({ $sort: { dist: 1 } });
  }

  /** `_id` is the document's key, which an entity names by its own field. */
  shouldRefuseTheDocumentKeyByItsStoredName() {
    const $sort: object = { _id: 1 };
    expect(() => this.dialect.readPlan(Item, { $sort })).toThrow("'Item' has no field '_id'");
  }

  /** MongoDB searches every field of its index, so naming fewer would answer by one the query leaves out. */
  shouldRefuseATextSearchNamingPartOfItsIndex() {
    @Entity({ name: 'TextPart', indexes: (part, index) => [index([part.title, part.secret], { type: 'fulltext' })] })
    class TextPart {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string()) title!: string;
      @Field(f.string()) secret!: string;
    }
    expect(() => this.dialect.where(TextPart, { $text: { $fields: { title: true }, $value: 'a' } })).toThrow(
      "$fields has to name 'secret' too",
    );
    expect(this.dialect.where(TextPart, { $text: { $value: 'a' } })).toEqual({ $text: { $search: 'a' } });
  }

  /** A subquery is SQL, which no document engine runs: refused, never dropped from the filter. */
  shouldRefuseASubquery() {
    expect(() => this.dialect.where(Item, { $exists: sql`SELECT 1` })).toThrow('MongoDB');
  }

  /** A document as a whole is no field, so no aggregate or group reads one. */
  shouldRefuseAnAggregateOverNoField() {
    // @ts-expect-error: no such field
    expect(() => this.dialect.buildAggregateStages(Item, { $select: { doc: { $max: { $ROOT: true } } } })).toThrow(
      "'Item' has no field '$ROOT'",
    );
  }

  /** `$sort` keys reach here from dynamic query data, so an unknown one has to be named, not ignored. */
  shouldRejectVectorSearchOnUnknownField() {
    @Entity({ name: 'VectorUnknown' })
    class VectorUnknown {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    expect(() =>
      // @ts-expect-error a field the entity lacks, as the untyped query data `$sort` reads sends one
      this.vectorStage(VectorUnknown, { nope: { $vector: [1, 2, 3] } }, undefined, 10),
    ).toThrow("'VectorUnknown' has no field 'nope'");
  }

  shouldDeriveNumCandidatesFromLimit() {
    @Entity({ name: 'VectorNum' })
    class VectorNum {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const r5 = this.vectorStage(VectorNum, { vec: { $vector: [1, 2, 3] } }, undefined, 5);
    expect(r5).toMatchObject({ $vectorSearch: { numCandidates: 50 } });
    const r20 = this.vectorStage(VectorNum, { vec: { $vector: [1, 2, 3] } }, undefined, 20);
    expect(r20).toMatchObject({ $vectorSearch: { numCandidates: 200 } });
  }

  /** `$group` keeps no order, so distinct rows a vector search ranked are ordered again by the distance they answer. */
  shouldOrderTheDistinctRowsOfAVectorSearch() {
    const $vector = [1, 2];
    const read = this.dialect.readPlan(PlacedDoc, {
      $select: { id: true },
      $distinct: true,
      $sort: { vec: { $vector, $project: 'far' } },
      $limit: 5,
    });
    expect(read).toMatchObject({
      pipeline: expect.arrayContaining([{ $replaceRoot: { newRoot: '$_id' } }, { $sort: { far: 1 } }]),
    });
    expect(() =>
      this.dialect.readPlan(PlacedDoc, {
        $select: { id: true },
        $distinct: true,
        $sort: { vec: { $vector } },
        $limit: 5,
      }),
    ).toThrow('with $distinct unless it is projected');
  }

  /** MongoDB takes `$text` in a pipeline's first stage alone, so it comes ahead of the lookups the rest needs. */
  shouldSearchTextAheadOfTheLookups() {
    const stages = this.dialect.matchStages(SearchedDoc, { $text: { $value: 'x' }, lines: { price: 1 }, cheapest: 2 });
    expect(stages[0]).toEqual({ $match: { $text: { $search: 'x' } } });
    expect(stages.at(-1)).toMatchObject({ $match: { $expr: expect.anything() } });
    const sorted = this.dialect.aggregationPipeline(SearchedDoc, {
      $where: { $text: { $value: 'x' } },
      $sort: { cheapest: 1 },
    });
    expect(sorted[0]).toEqual({ $match: { $text: { $search: 'x' } } });
  }

  /** `$vectorSearch` has no offset: it ranks the skipped rows too, and the pipeline then drops them. */
  shouldSkipInsideAVectorSearch() {
    const read = this.dialect.readPlan(PlacedDoc, { $sort: { vec: { $vector: [1, 2] } }, $skip: 10, $limit: 5 });
    expect(read).toMatchObject({ pipeline: [{ $vectorSearch: { limit: 15, numCandidates: 150 } }, { $skip: 10 }] });
  }

  /** Atlas refuses fewer candidates than the rows it ranks, which the skipped ones add to. */
  shouldExploreAsManyCandidatesAsAVectorSearchRanks() {
    const $sort = { vec: { $vector: [1, 2] } };
    const read = this.dialect.readPlan(PlacedDoc, { $sort, $skip: 10, $limit: 5, $candidates: 12 });
    expect(read).toMatchObject({ pipeline: [{ $vectorSearch: { limit: 15, numCandidates: 15 } }, { $skip: 10 }] });
  }

  /** A relation aggregate a vector search selects is looked up after it, `$vectorSearch` having to come first. */
  shouldReadARelationAggregateInAVectorSearch() {
    const read = this.dialect.readPlan(PlacedDoc, {
      $select: { cheapest: true },
      $sort: { vec: { $vector: [1, 2] } },
      $limit: 5,
    });
    expect(read).toMatchObject({
      pipeline: [
        { $vectorSearch: { limit: 5 } },
        { $lookup: { from: 'PlacedLine' } },
        { $addFields: { [tempField('field', 'cheapest')]: expect.anything() } },
        { $project: { cheapest: `$${tempField('field', 'cheapest')}` } },
      ],
    });
  }

  /** A relation aggregate a read only selects is looked up for the page's rows alone; one it sorts by, for every row. */
  shouldReadASelectedRelationAggregateAfterThePage() {
    const stagesOf = (q: Query<PlacedDoc>) =>
      this.dialect.aggregationPipeline(PlacedDoc, q).flatMap((stage) => Object.keys(stage));
    const page = { $select: { cheapest: true }, $limit: 5 } as const;
    const lookup = ['$lookup', '$addFields'];

    expect(stagesOf({ ...page, $sort: { id: 1 } })).toEqual(['$sort', '$limit', ...lookup, '$project']);
    expect(stagesOf({ ...page, $sort: { cheapest: 1 } })).toEqual([...lookup, '$sort', '$limit', '$project']);
    expect(stagesOf({ ...page, $where: { cheapest: 1 } })).toEqual([...lookup, '$match', '$limit', '$project']);
  }

  /** The page a relation aggregate reads places its nulls as any ordering does, by a flag added before the `$sort`. */
  shouldPlaceTheNullsOfARelationAggregatesPage() {
    const flag = tempField('nulls', 'price');
    const [stage] = this.dialect.aggregationPipeline(PlacedDoc, { $select: { cheapest: true } });
    expect(stage).toMatchObject({
      $lookup: {
        pipeline: [
          { $addFields: { [flag]: expect.anything() } },
          { $sort: { [flag]: 1, price: 1 } },
          { $limit: 1 },
          { $group: { _id: null } },
        ],
      },
    });
  }

  /** Atlas rejects a `numCandidates` above 10000, which `limit * 10` reaches at a limit of 1001. */
  shouldCapNumCandidatesAtTheAtlasMaximum() {
    @Entity({ name: 'VectorCap' })
    class VectorCap {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const stage = this.vectorStage(VectorCap, { vec: { $vector: [1, 2, 3] } }, undefined, 5000);
    expect(stage).toMatchObject({ $vectorSearch: { numCandidates: 10_000 } });
  }

  /** Atlas requires `limit`, so a vector search without one is refused rather than sent without it. */
  shouldRejectVectorSearchWithoutALimit() {
    @Entity({ name: 'VectorNoLimit' })
    class VectorNoLimit {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    expect(() => this.vectorStage(VectorNoLimit, { vec: { $vector: [1, 2, 3] } }, undefined, 0)).toThrow(
      "$vectorSearch requires $limit (vector sort on 'vec' of 'VectorNoLimit')",
    );
  }

  /**
   * A search's `$config` is the language MongoDB parses it in, `'simple'` being its `'none'`.
   */
  shouldSearchInTheLanguage$configNames() {
    const where = (config: string) =>
      this.dialect.where(Item, { $text: { $fields: { name: true }, $value: 'lamps', $config: config } });
    expect(where('spanish')).toMatchObject({ $text: { $search: 'lamps', $language: 'spanish' } });
    expect(where('simple')).toMatchObject({ $text: { $search: 'lamps', $language: 'none' } });
  }

  /**
   * MongoDB's `$text` takes only the search string: its text index declares the fields it covers, so
   * `$fields` cannot narrow it.
   */
  shouldTranslateTextSearchToMongoTextOperator() {
    const filter = this.dialect.where(Item, {
      $text: { $fields: { name: true, description: true }, $value: 'some text' },
    });
    expect(filter).toEqual({ $text: { $search: 'some text' } });
  }

  shouldPreFilterVectorSearch() {
    @Entity({ name: 'VectorItem2' })
    class VectorItem2 {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) category!: string | null;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorItem2, { vec: { $vector: [1, 2, 3] } }, { category: 'science' }, 10);
    expect(result).toEqual({
      $vectorSearch: {
        index: 'vec_index',
        path: 'vec',
        queryVector: [1, 2, 3],
        numCandidates: 100,
        limit: 10,
        filter: { category: 'science' },
      },
    });
  }

  shouldPreFilterWithComplexWhere() {
    @Entity({ name: 'VectorComplex' })
    class VectorComplex {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) category!: string | null;
      @Field(f.string().nullable()) status!: string | null;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(
      VectorComplex,
      { vec: { $vector: [1, 2, 3] } },
      { $or: [{ category: 'science' }, { status: 'published' }] },
      10,
    );
    expect(result).toEqual({
      $vectorSearch: {
        index: 'vec_index',
        path: 'vec',
        queryVector: [1, 2, 3],
        numCandidates: 100,
        limit: 10,
        filter: { $or: [{ category: 'science' }, { status: 'published' }] },
      },
    });
  }

  shouldNotAddFilterForEmptyWhere() {
    @Entity({ name: 'VectorItem3' })
    class VectorItem3 {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorItem3, { vec: { $vector: [1, 2, 3] } }, {}, 10);
    expect(result).toEqual({
      $vectorSearch: {
        index: 'vec_index',
        path: 'vec',
        queryVector: [1, 2, 3],
        numCandidates: 100,
        limit: 10,
      },
    });
  }

  shouldProjectVectorSearchScore() {
    @Entity({ name: 'VectorProj' })
    class VectorProj {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorProj, { vec: { $vector: [1, 2, 3], $project: 'similarity' } }, undefined, 10);
    // $project is not part of the $vectorSearch stage - it's handled in mongodbQuerier via $meta
    expect(result).toEqual({
      $vectorSearch: {
        index: 'vec_index',
        path: 'vec',
        queryVector: [1, 2, 3],
        numCandidates: 100,
        limit: 10,
      },
    });
  }

  /** The metric lives in the Atlas index, so a `$distance` agreeing with it is checked, never sent. */
  shouldAcceptTheDistanceTheIndexRanksBy() {
    @Entity({ name: 'VectorDist' })
    class VectorDist {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable().distance('l2')) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorDist, { vec: { $vector: [1, 2, 3], $distance: 'l2' } }, undefined, 10);
    expect(result['$vectorSearch']).not.toHaveProperty('distance');
    expect(result['$vectorSearch']).not.toHaveProperty('similarity');
  }

  shouldUseCustomIndexName() {
    @Entity({
      name: 'VectorCustomIdx',
      indexes: (vectorCustomIdx, index) => [
        index([vectorCustomIdx.vec], { type: 'vectorSearch', name: 'my_custom_idx' }),
      ],
    })
    class VectorCustomIdx {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    const result = this.vectorStage(VectorCustomIdx, { vec: { $vector: [1, 2, 3] } }, undefined, 10);
    expect(result).toMatchObject({ $vectorSearch: { index: 'my_custom_idx' } });
  }
  shouldOrderAVectorSearchByTheRestOfTheSort() {
    @Entity({ name: 'VectorMixed' })
    class VectorMixed {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) name?: string | null;
      @Field(f.date().nullable()) createdAt?: Date | null;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    expect(
      this.dialect.readPlan(VectorMixed, {
        $sort: { vec: { $vector: [1, 2, 3] }, name: -1, createdAt: 'desc' },
        $limit: 5,
      }),
    ).toMatchObject({
      pipeline: expect.arrayContaining([
        { $vectorSearch: expect.objectContaining({ queryVector: [1, 2, 3] }) },
        { $sort: expect.objectContaining({ name: -1, createdAt: -1 }) },
      ]),
    });
  }

  shouldRunAVectorSearchWithNoOtherOrdering() {
    @Entity({ name: 'VectorOnly' })
    class VectorOnly {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.column('vector').nullable()) vec!: number[] | null;
    }
    expect(this.dialect.readPlan(VectorOnly, { $sort: { vec: { $vector: [4, 5, 6] } }, $limit: 5 })).toMatchObject({
      pipeline: [{ $vectorSearch: expect.objectContaining({ queryVector: [4, 5, 6] }) }],
    });
  }

  shouldPlanANonVectorSortAsAFindCursor() {
    expect(this.dialect.readPlan(Item, { $sort: { name: -1, createdAt: 'desc' } })).toEqual({
      sort: { name: -1, createdAt: -1 },
    });
  }

  shouldPlanAReadWithNoOrderingAsAFindCursor() {
    expect(this.dialect.readPlan(Item, {})).toEqual({ sort: {} });
  }
  /** Every update is one pipeline, so a `null` or missing document or array counts as empty, as on SQL. */
  shouldWriteEveryUpdateAsAPipeline() {
    const tags = { $ifNull: ['$kind.tags', []] };
    const labels = { $ifNull: ['$kind.labels', []] };
    const label = { $literal: 'y' };
    const children = {
      private: { $literal: 1 },
      theme: {
        $mergeObjects: [
          { $cond: [{ $eq: [{ $type: '$kind.theme' }, 'object'] }, '$kind.theme', {}] },
          { color: { $literal: 'x' } },
        ],
      },
      tags: { $cond: [{ $isArray: tags }, { $concatArrays: [tags, [{ $literal: 'x' }]] }, '$kind.tags'] },
      labels: {
        $cond: [
          { $isArray: labels },
          { $concatArrays: [labels, { $cond: [{ $in: [label, labels] }, [], [label]] }] },
          '$kind.labels',
        ],
      },
    };
    expect(
      this.dialect.getUpdateFilter({
        name: 'plain',
        kind: {
          $set: { private: 1, 'theme.color': 'x' },
          $unset: ['public'],
          $push: { tags: 'x' },
          $addToSet: { labels: 'y' },
        },
      }),
    ).toEqual([
      {
        $set: {
          name: { $literal: 'plain' },
          kind: {
            $cond: [{ $eq: [{ $type: '$kind' }, 'object'] }, { $mergeObjects: ['$kind', children] }, children],
          },
        },
      },
      { $unset: ['kind.public'] },
    ]);
  }

  /** An update only removing keys is the `$unset` stage alone. */
  shouldWriteAnUnsetAloneAsItsOwnStage() {
    expect(this.dialect.getUpdateFilter({ kind: { $unset: ['public'] } })).toEqual([{ $unset: ['kind.public'] }]);
  }

  /** A dotted `$set` through `__proto__` or `constructor` writes a key of the document, never an object every other one inherits. */
  shouldNotWriteThroughAnObjectPrototype() {
    const pipeline = this.dialect.getUpdateFilter({
      data: { $set: { '__proto__.isAdmin': true, 'constructor.prototype.x': 1 } },
    });
    expect(Object.hasOwn(Object.prototype, 'isAdmin')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'x')).toBe(false);
    expect(JSON.stringify(pipeline)).toContain('"isAdmin"');
  }

  /** Native `$pull` fails on a value that is no array, which the pipeline puts back as it is. */
  /** A `$pull` alone reads the column as stored, so a NULL document stays NULL rather than becoming `{}`. */
  shouldUsePipelineForPull() {
    const labels = {
      $cond: [
        { $isArray: '$kind.labels' },
        { $filter: { input: '$kind.labels', cond: { $not: [{ $in: ['$$this', { $literal: ['y'] }] }] } } },
        '$kind.labels',
      ],
    };
    expect(this.dialect.getUpdateFilter({ kind: { $pull: { labels: 'y' } } })).toEqual([
      {
        $set: {
          kind: { $cond: [{ $eq: [{ $type: '$kind' }, 'object'] }, { $mergeObjects: ['$kind', { labels }] }, '$kind'] },
        },
      },
    ]);
  }

  /** A JSON array column is written whole, as an array key is: its pulls, then each append, one guarded per `$addToSet`. */
  shouldWriteAJsonArrayColumnAsAPipeline() {
    const array = { $ifNull: ['$entries', []] };
    expect(this.dialect.getUpdateFilter({ entries: { $pull: ['a', 'b'], $push: ['c'], $addToSet: ['d'] } })).toEqual([
      {
        $set: {
          entries: {
            $cond: [
              { $isArray: array },
              {
                $concatArrays: [
                  { $filter: { input: array, cond: { $not: [{ $in: ['$$this', { $literal: ['a', 'b'] }] }] } } },
                  [{ $literal: 'c' }],
                  { $cond: [{ $in: [{ $literal: 'd' }, array] }, [], [{ $literal: 'd' }]] },
                ],
              },
              '$entries',
            ],
          },
        },
      },
    ]);
  }

  /** A lookup puts a relation stored under its own name, as a Mongoose `ref` is, on a field of its own. */
  shouldLookUpARelationStoredUnderItsOwnNameApart() {
    const field = `${REL_FIELD_PREFIX}author`;
    const [lookup, unwind] = this.dialect.aggregationPipeline(Reply, { $populate: { author: true } });
    expect(lookup).toMatchObject({ $lookup: { localField: 'author', as: field } });
    expect(unwind).toEqual({ $unwind: { path: `$${field}`, preserveNullAndEmptyArrays: true } });
    const doc = { author: 'u1', [field]: { _id: 'u1', name: 'Ada' } };
    expect(this.dialect.normalizeId(getMeta(Reply), doc)).toEqual({
      authorId: 'u1',
      author: { id: 'u1', name: 'Ada' },
    });
  }

  /** Native `$inc` fails on a stored `null`, which the pipeline counts as 0, as SQL does. */
  shouldUsePipelineForIncrement() {
    expect(this.dialect.getUpdateFilter({ name: 'plain', salePrice: { $inc: -2 } })).toEqual([
      {
        $set: {
          name: { $literal: 'plain' },
          salePrice: { $add: [{ $ifNull: ['$salePrice', 0] }, { $literal: -2 }] },
        },
      },
    ]);
  }

  /** `sql()` renders SQL, which a document cannot hold: refused wherever a write persists a value, or steps by one. */
  shouldRefuseRawInAWrite() {
    expect(() => this.dialect.getPersistables(getMeta(Item), { name: sql`upper(name)` } as never, 'onInsert')).toThrow(
      'sql() in a write is not supported on MongoDB',
    );
    expect(() => this.dialect.getUpdateFilter({ salePrice: { $inc: sql`2` } })).toThrow(
      'sql() in a write is not supported on MongoDB',
    );
  }

  /** Their order would change the result, so a field takes one; an untyped payload naming both is refused, not halved. */
  shouldRefuseTwoUpdateOperatorsOnOneField() {
    expect(() => this.dialect.getUpdateFilter({ salePrice: { $inc: 1, $mul: 2 } as never })).toThrow(
      "'salePrice' takes one of $inc and $mul",
    );
  }

  /**
   * `textScore` becomes a field, which sorts either way where a `$meta` sort only descends: under the name
   * `$project` gives it, or under a temporary one taken back out.
   */
  shouldSortBy$textRelevance() {
    const pipeline = this.dialect.aggregationPipeline(Item, {
      $where: { $text: { $value: 'lamp' } },
      $sort: { $text: 'asc', name: 1 },
    });
    expect(pipeline).toContainEqual({ $addFields: { [TEXT_SCORE_ALIAS]: { $meta: 'textScore' } } });
    expect(pipeline).toContainEqual({ $sort: { [TEXT_SCORE_ALIAS]: 1, name: 1 } });
    expect(pipeline.at(-1)).toEqual({ $unset: [TEMP_FIELD] });
  }

  shouldProject$textRelevance() {
    const pipeline = this.dialect.aggregationPipeline(Item, {
      $where: { $text: { $value: 'lamp' } },
      $sort: { $text: { $project: 'score' } },
    });
    expect(pipeline).toContainEqual({ $addFields: { score: { $meta: 'textScore' } } });
    expect(pipeline).toContainEqual({ $sort: { score: -1 } });
    expect(pipeline).not.toContainEqual({ $unset: ['score'] });
    expect(() =>
      this.dialect.aggregationPipeline(Item, {
        $where: { $text: { $value: 'lamp' } },
        $sort: { $text: { $project: 'name' } },
      }),
    ).toThrow("$project 'name' collides with a field of 'Item'");
  }

  shouldRefuseToSortBy$textWithoutARootSearch() {
    expect(() => this.dialect.aggregationPipeline(Item, { $sort: { $text: 'desc' } })).toThrow(
      '$sort by $text ranks by the $text at the root of $where, which this query has none of',
    );
  }

  shouldUsePipelineForMultiply() {
    expect(this.dialect.getUpdateFilter({ salePrice: { $mul: 1.5 } })).toEqual([
      { $set: { salePrice: { $multiply: [{ $ifNull: ['$salePrice', 0] }, { $literal: 1.5 }] } } },
    ]);
  }

  /**
   * A document has one `_id`, and a compound key under it is a sub-document whose field order decides
   * equality - a different document shape rather than a translation. Refused on both sides, or a write
   * would store the columns flat while every read looked for them under `_id`.
   */
  shouldRefuseACompositeKey() {
    @Entity()
    class Enrolment {
      [idKey]?: 'studentId' | 'courseId';
      @Field(f.number().id()) studentId!: number;
      @Field(f.string().id()) courseId?: string;
      @Field(f.string().nullable()) grade?: string | null;
    }
    const meta = getMeta(Enrolment);
    expect(() => this.dialect.columnOf(meta, 'studentId')).toThrow(
      /composite primary key \(studentId, courseId\), which MongoDB does not support/,
    );
    expect(() => this.dialect.getPersistables(meta, [{ studentId: 1, courseId: 'c' }], 'onInsert')).toThrow(
      /which MongoDB does not support/,
    );
    // A field that is not part of the key still resolves, so the refusal is about the key alone.
    expect(this.dialect.columnOf(meta, 'grade')).toBe('grade');
  }

  /**
   * The one path whose columns are never id columns, so `columnOf` never sees the key: a many-to-one
   * names its own foreign key on this side and `_id` on the other. Left to itself it joined the first
   * FK column against `_id` and gathered the rows of every key agreeing on that column.
   */
  shouldRefuseAJoinToACompositeTarget() {
    @Entity()
    class Enrolment {
      [idKey]?: 'studentId' | 'courseId';
      @Field(f.number().id()) studentId!: number;
      @Field(f.string().id()) courseId?: string;
    }
    @Entity()
    class Attendance {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number().nullable()) enrolmentStudentId?: number | null;
      @Field(f.string().nullable()) enrolmentCourseId?: string | null;
      @ManyToOne(() => Enrolment, {
        references: (attendance, enrolment) => [
          { local: attendance.enrolmentStudentId, foreign: enrolment.studentId },
          { local: attendance.enrolmentCourseId, foreign: enrolment.courseId },
        ],
      })
      enrolment?: Enrolment;
    }

    expect(() => this.dialect.aggregationPipeline(Attendance, { $where: { enrolment: { studentId: 1 } } })).toThrow(
      /composite primary key \(studentId, courseId\), which MongoDB does not support/,
    );
  }

  /**
   * MongoDB mints one kind of key - an `ObjectId`, read back as its hex string - so a key declared
   * `Number` and left to the database is a promise it cannot keep. Refused rather than answered with
   * a string, which is what made `IdValue<E>` a lie on this backend. Prisma refuses the same shape.
   */
  shouldRefuseAKeyMongoDbCannotMint() {
    expect(() => this.dialect.getPersistables(getMeta(Invoice), [{ description: 'no key' }], 'onInsert')).toThrow(
      /'Invoice.id' is declared 'Number' and left to the database, which MongoDB cannot do/,
    );

    // Supplied, so there is nothing to mint - and a string key is what it can mint.
    expect(this.dialect.getPersistables(getMeta(Invoice), [{ id: 7, description: 'given' }], 'onInsert')).toEqual([
      { _id: 7, description: 'given' },
    ]);
    expect(this.dialect.getPersistables(getMeta(Doc), [{ title: 'minted' }], 'onInsert')).toEqual([
      { title: 'minted', parentId: null },
    ]);
  }

  /**
   * The seam into the driver. A key, and any field that references one, becomes an `ObjectId` when
   * it is a valid 24-hex string, so a write agrees with the filter that will later look for it;
   * anything else is stored as given, which is how a `uuidv7` or a number key keeps its value.
   * The key maps to `_id` on an insert and is left out of an update, where `_id` is immutable. A nullable
   * field an insert leaves out is written `null`, as SQL stores it.
   */
  shouldMapTheKeyAndReferencesIntoTheWire() {
    const meta = getMeta(Doc);
    const hex = '507f191e810c19729de860ea';

    expect(this.dialect.getPersistables(meta, [{ id: hex, parentId: hex, title: 'a' }], 'onInsert')).toEqual([
      { _id: new ObjectId(hex), parentId: new ObjectId(hex), title: 'a' },
    ]);
    expect(this.dialect.getPersistables(meta, [{ id: 'not-an-object-id', title: 'b' }], 'onInsert')).toEqual([
      { _id: 'not-an-object-id', title: 'b', parentId: null },
    ]);
    expect(this.dialect.getPersistables(getMeta(Invoice), [{ id: 5100, description: 'c' }], 'onInsert')).toEqual([
      { _id: 5100, description: 'c' },
    ]);
    expect(this.dialect.getPersistables(meta, [{ id: hex, title: 'd' }], 'onUpdate')).toEqual([{ title: 'd' }]);

    expect(this.dialect.where(Doc, { parentId: hex })).toEqual({ parentId: new ObjectId(hex) });
    expect(this.dialect.where(Doc, { parentId: [hex, 'plain'] })).toEqual({
      parentId: { $in: [new ObjectId(hex), 'plain'] },
    });
  }

  /** A foreign key a relation declares alone, a defined entity's always, holds an `ObjectId` as an `f.references()` one does. */
  shouldMapAForeignKeyARelationDeclaresIntoTheWire() {
    const Folder = defineEntity({ name: 'Folder', fields: { id: f.string().id() } });
    type Folder = InstanceType<typeof Folder>;
    const Sheet = defineEntity({
      name: 'Sheet',
      fields: { id: f.string().id(), folderId: f.string().name('folder') },
    }).relations((rel) => ({ folder: () => rel.manyToOne(Folder, { references: (sheet) => sheet.folderId }) }));
    @Entity()
    class Card {
      @Field(f.string().id()) id?: string;
      @Field(f.string().name('folder')) folderId!: string;
      @ManyToOne(() => Folder, { references: (card) => card.folderId }) folder?: Folder;
    }
    const hex = '507f191e810c19729de860ea';
    const stored = { _id: new ObjectId(hex), folder: new ObjectId(hex) };

    expect(this.dialect.getPersistables(getMeta(Sheet), [{ id: hex, folderId: hex }], 'onInsert')).toEqual([stored]);
    expect(this.dialect.getPersistables(getMeta(Card), [{ id: hex, folderId: hex }], 'onInsert')).toEqual([stored]);
    expect(this.dialect.where(Sheet, { folderId: hex })).toEqual({ folder: new ObjectId(hex) });
    expect(this.dialect.where(Card, { folderId: hex })).toEqual({ folder: new ObjectId(hex) });
    expect(this.dialect.normalizeId(getMeta(Sheet), { ...stored })).toEqual({ id: hex, folderId: hex });
    expect(this.dialect.normalizeId(getMeta(Card), { ...stored })).toEqual({ id: hex, folderId: hex });
  }

  /**
   * An operator's operand is converted as a bare value is: a key compared as its hex text matches no
   * `ObjectId`, since MongoDB orders a string apart from every `ObjectId`, which is how a cursor page
   * past a minted key came back empty.
   */
  shouldMapAKeyComparedByAnOperatorIntoTheWire() {
    const hex = '507f191e810c19729de860ea';

    expect(this.dialect.where(Doc, { id: { $gt: hex, $ne: 'plain' } })).toEqual({
      _id: { $gt: new ObjectId(hex), $ne: 'plain' },
    });
    expect(this.dialect.where(Doc, { parentId: { $in: [hex], $between: [hex, hex] } })).toEqual({
      parentId: { $in: [new ObjectId(hex)], $gte: new ObjectId(hex), $lte: new ObjectId(hex) },
    });
    expect(this.dialect.where(Doc, { id: { $not: { $gt: hex } } })).toEqual({
      _id: { $not: { $gt: new ObjectId(hex) } },
    });
    expect(this.dialect.where(Doc, { title: { $gt: hex } })).toEqual({ title: { $gt: hex } });
    // A pattern compares no value, so it is left as the text it is.
    expect(this.dialect.where(Doc, { parentId: { $startsWith: '507f' } })).toEqual({ parentId: { $regex: '^507f' } });
  }

  /**
   * The seam out of the driver: an `ObjectId` in `_id` or a reference becomes its hex string, the
   * "string in your code" the docs promise, so `doc.id === someId` holds and a reference joins.
   */
  shouldHandBackHexStringsFromTheWire() {
    const meta = getMeta(Doc);
    const id = new ObjectId('507f191e810c19729de860ea');
    const parentId = new ObjectId('507f191e810c19729de860eb');

    expect(this.dialect.normalizeId(meta, { _id: id, parentId, title: 'a' })).toEqual({
      id: '507f191e810c19729de860ea',
      parentId: '507f191e810c19729de860eb',
      title: 'a',
    });
    expect(this.dialect.normalizeId(meta, { _id: 'kept-as-is', parentId: 7 })).toEqual({
      id: 'kept-as-is',
      parentId: 7,
    });
  }

  /** A row is built in field order, its key first, keeping what the pipeline added, each 64-bit integer decoded. */
  shouldReadARowInFieldOrderKeepingWhatThePipelineAdded() {
    const row = this.dialect.normalizeId(getMeta(Doc), { title: 'a', score: 2n, _id: 'd1', parentId: 'd0' });

    expect(Object.keys(row)).toEqual(['id', 'parentId', 'title', 'score']);
    expect(row).toEqual({ id: 'd1', parentId: 'd0', title: 'a', score: 2 });
  }

  /** A lookup into a view runs the view's stages, then matches the key, as `localField` would, an array's elements too. */
  shouldLookUpAViewAfterItsStages() {
    const [lookup] = this.dialect.aggregationPipeline(DocPin, { $populate: { live: true } });

    expect(lookup).toEqual({
      $lookup: {
        from: 'Doc',
        let: { uql_key: '$liveId' },
        pipeline: [
          { $match: { title: 'live' } },
          { $project: { _id: 1 } },
          { $project: { _id: '$_id' } },
          { $match: { $expr: { $in: ['$_id', { $cond: [{ $isArray: '$$uql_key' }, '$$uql_key', ['$$uql_key']] }] } } },
        ],
        as: `${REL_FIELD_PREFIX}live`,
      },
    });
  }
}

createSpec(new MongoDialectSpec());
