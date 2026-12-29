import { expect } from 'vitest';
import { withContext } from '../context/context.js';
import { Entity, f, Field, getEntities, getMeta } from '../entity/index.js';
import { AbstractQuerierIt } from '../querier/abstractQuerier-test.js';
import {
  assertDefined,
  createSpec,
  DefaultedKey,
  MeasureUnitCategory,
  mongoUri,
  Parcel,
  Profile,
  TypedRow,
  User,
} from '../test/index.js';
import { currentTimestamp, sql } from '../util/index.js';
import type { MongodbQuerier } from './mongodbQuerier.js';
import { MongodbQuerierPool } from './mongodbQuerierPool.js';

/** The fixtures MongoDB can hold: a composite key is refused, so those collections are never made. */
function soleKeyed() {
  return getEntities().filter((entity) => getMeta(entity).ids.length === 1);
}

/** A string key left to the driver, so MongoDB mints the `ObjectId` and the read converts it. */
@Entity()
class Ticket {
  @Field(f.string().id())
  id?: string;

  @Field(f.string().nullable())
  subject?: string | null;
}

/** What an insert leaves out, which MongoDB stores as SQL does: the default, else `null`. */
@Entity()
class Draft {
  @Field(f.string().id()) id?: string;
  @Field(f.string().default('open')) status?: string;
  @Field(f.number().nullable().default(3)) rank?: number | null;
  @Field(f.string().nullable()) note?: string | null;
}

/** A default only SQL can compute. */
@Entity()
class Stamped {
  @Field(f.string().id()) id?: string;
  @Field(f.date().default(currentTimestamp)) at?: Date;
}

/** Two vectors, of which `$vectorSearch` can rank by only one. */
@Entity()
class TwoVectorDoc {
  @Field(f.string().id()) id?: string;
  @Field(f.vector(2).nullable()) title?: number[] | null;
  @Field(f.vector(2).nullable()) body?: number[] | null;
}

class MongodbQuerierIt extends AbstractQuerierIt<MongodbQuerier> {
  override async recreateTables(querier: MongodbQuerier) {
    await querier.db.dropDatabase();
    await Promise.all(
      soleKeyed().map((entity) => {
        const { name } = getMeta(entity);
        assertDefined(name);
        return querier.db.createCollection(name);
      }),
    );
  }

  /** For good, and under a system context, so neither a soft delete nor the tenant filter leaves a row behind. */
  override async clearTables() {
    await withContext({ system: true }, () =>
      Promise.all(
        soleKeyed().map((entity) => this.querier.deleteMany(entity, {}, { unfiltered: true, hardDelete: true })),
      ),
    );
  }

  protected override nestedTransactionError(): string {
    return 'MongoDB has no savepoint to nest a transaction in another';
  }

  /** Placing the nulls of a `$distinct` read adds no key to its rows. */
  async shouldPlaceTheNullsOfDistinctRows() {
    await this.querier.insertMany(Parcel, [{ content: null }, { content: 'a' }, { content: 'a' }]);

    const rows = await this.querier.findMany(Parcel, {
      $select: { content: true },
      $distinct: true,
      $sort: { content: 'ascNullsLast' },
    });

    expect(rows.map((row) => Object.keys(row))).toEqual([['content'], ['content']]);
    expect(rows.map((row) => row.content ?? 'null')).toEqual(['a', 'null']);
  }

  async shouldStoreWhatAnInsertLeavesOutAsSqlDoes() {
    const id = await this.querier.insertOne(Draft, {});
    const named = await this.querier.insertOne(Draft, { status: 'closed', rank: null, note: 'n' });

    expect(await this.querier.findMany(Draft, { $sort: { status: 1 } })).toEqual([
      { id: named, status: 'closed', rank: null, note: 'n' },
      { id, status: 'open', rank: 3, note: null },
    ]);
    const keyed = await this.querier.insertOne(DefaultedKey, { code: 'defaulted' });
    expect(await this.querier.findOneById(DefaultedKey, keyed)).toEqual({ id: 'fixed', code: 'defaulted' });
  }

  async shouldRefuseADefaultOnlySqlComputes() {
    await expect(this.querier.insertOne(Stamped, {})).rejects.toThrow('sql() in a write is not supported on MongoDB');
    const at = new Date(0);
    const id = await this.querier.insertOne(Stamped, { at });
    expect(await this.querier.findOneById(Stamped, id)).toEqual({ id, at });
  }

  /** The open transaction's session reaches a raw call through `db`, which then runs inside it. */
  async shouldHandARawCallTheTransactionsSession() {
    await this.querier
      .transaction(async () => {
        await this.querier.db.collection('Label').insertOne({ name: 'raw' }, { session: this.querier.session });
        throw new Error('undo');
      })
      .catch((err: unknown) => err);
    expect(await this.querier.db.collection('Label').countDocuments()).toBe(0);
  }

  /**
   * A wide integer stays exact, as every SQL driver keeps it: a `BigInt` field reads back as one, `$inc`
   * included, and a number past 2^53 in any other field as its exact text rather than a rounded number.
   */
  async shouldKeepAWideIntegerExact() {
    const id = await this.querier.insertOne(TypedRow, { id: 1, name: 'wide', wide: 9007199254740993n });
    await this.querier.updateOneById(TypedRow, id, { wide: { $inc: 1n } });
    const collection = this.querier.db.collection<{ _id: number; count?: bigint }>('TypedRow');
    await collection.updateOne({ _id: 1 }, { $set: { count: 9007199254740993n } });

    const found = await this.querier.findOneById(TypedRow, id, { $select: { wide: true, count: true } });

    expect(found).toEqual({ wide: 9007199254740994n, count: '9007199254740993' });
  }

  /** An aggregate decodes as a document does: a total over a `BigInt` field a `bigint`, over any other the number it is. */
  async shouldTotalAWideIntegerAsItsField() {
    const collection = this.querier.db.collection<{ _id: number; name: string; count: bigint; wide: bigint }>(
      'TypedRow',
    );
    await collection.insertMany([
      { _id: 1, name: 'a', count: 5n, wide: 9007199254740993n },
      { _id: 2, name: 'a', count: 2n, wide: 1n },
    ]);

    const rows = await this.querier.aggregate(TypedRow, {
      $group: { name: true },
      $select: { total: { $sum: { count: true } }, wideTotal: { $sum: { wide: true } } },
    });

    expect(rows).toEqual([{ name: 'a', total: 7, wideTotal: 9007199254740994n }]);
  }

  /** A raw projection is SQL, which MongoDB refuses, a tally beside it included. */
  async shouldRefuseARawSelect() {
    await expect(
      this.querier.findMany(MeasureUnitCategory, { $select: [sql`name`], $count: { measureUnits: true } }),
    ).rejects.toThrow('sql() in $select is not supported on MongoDB');
  }

  /**
   * A key MongoDB minted pages by the `ObjectId` it is: the cursor carries its hex text, which has to reach
   * the next page's comparison as an `ObjectId` again, or it matches none, strings ordering apart.
   */
  async shouldPageByAKeyMongoDBMinted() {
    await this.querier.insertMany(
      Ticket,
      [1, 2, 3, 4, 5].map((at) => ({ subject: `ticket ${at}` })),
    );
    const q = { $select: { subject: true }, $sort: { id: 1 } } as const;

    const pages = await this.walkPages(Ticket, { ...q, $limit: 2 });

    expect(pages.flatMap((page) => page.items)).toEqual(await this.querier.findMany(Ticket, q));
  }

  /** A key the driver minted comes back as its hex string, the type the docs promise, not the `ObjectId` itself. */
  async shouldHandBackAMintedKeyAsAHexString() {
    const id = await this.querier.insertOne(Ticket, { subject: 'minted' });

    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(await this.querier.findOneById(Ticket, id, { $select: { subject: true } })).toEqual({
      subject: 'minted',
    });
  }

  /** Upserted on a field that is not the key, so only the database knows the id it minted. */
  async shouldReportTheIdAnUpsertMinted() {
    const id = await this.querier.upsertOne(Ticket, { $conflict: { subject: true } }, { subject: 'upserted' });

    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(await this.querier.findOne(Ticket, { $select: { id: true }, $where: { subject: 'upserted' } })).toEqual({
      id,
    });
  }

  /** A payload of the key alone updates nothing it finds, and inserts the key where it finds none. */
  async shouldUpsertADocumentByItsKeyAlone() {
    const id = '65f0c0ffee0000000000beef';

    const inserted = await this.querier.upsertOne(Ticket, { $conflict: { id: true } }, { id });
    const found = await this.querier.upsertOne(Ticket, { $conflict: { id: true } }, { id });

    expect([inserted, found]).toEqual([id, id]);
    expect(await this.querier.findMany(Ticket, {})).toEqual([{ id, subject: null }]);
  }

  /** A found document given only its conflict key, under a `$where` it holds, has nothing to set: none is written. */
  async shouldKeepADocumentAnUpsertsWhereHoldsGivenOnlyItsKey() {
    const id = await this.querier.insertOne(Ticket, { subject: 'only' });

    const kept = await this.querier.upsertOne(
      Ticket,
      { $conflict: { subject: true }, $where: { subject: 'only' } },
      { subject: 'only' },
    );

    expect(kept).toBe(id);
  }

  /** An update of nothing has no stamp to fire here, so it writes nothing, answering the documents it matches. */
  async shouldAnswerTheDocumentsAnUpdateOfNothingMatches() {
    await this.querier.insertOne(Ticket, { subject: 'untouched' });

    expect(await this.querier.updateMany(Ticket, { $where: { subject: 'untouched' } }, {})).toBe(1);
  }

  /** The first vector a `$sort` names is lifted into `$vectorSearch`; a second has nothing left to rank it. */
  async shouldRefuseASecondVectorToRankBy() {
    await expect(
      this.querier.findMany(TwoVectorDoc, { $sort: { title: { $vector: [1, 0] }, body: { $vector: [0, 1] } } }),
    ).rejects.toThrow("cannot $sort by a second vector 'body' on MongoDB: $vectorSearch ranks by one");
  }

  /** `bulkWrite` names only the documents it inserted, so the one it updated is read back by `subject`. */
  async shouldReportEveryIdAnUpsertManyWrote() {
    const existingId = await this.querier.insertOne(Ticket, { subject: 'kept' });

    const ids = await this.querier.upsertMany(Ticket, { $conflict: { subject: true } }, [
      { subject: 'kept' },
      { subject: 'fresh' },
    ]);

    const fresh = await this.querier.findOne(Ticket, { $select: { id: true }, $where: { subject: 'fresh' } });
    expect(ids).toEqual([existingId, fresh?.id]);
  }

  /**
   * A reference crosses both seams: written as the `ObjectId` the `$lookup` joins on, read back as
   * the same hex string the parent's own key reads as, so the two compare equal in code.
   */
  async shouldRoundTripAReferenceThroughTheWire() {
    const creatorId = await this.querier.insertOne(User, { name: 'creator', createdAt: 1 });
    await this.querier.insertOne(Profile, { picture: 'pic', createdAt: 1, creatorId });

    const user = await this.querier.findOneById(User, creatorId, {
      $populate: { profile: { $select: { picture: true } } },
    });
    expect(user?.profile).toMatchObject({ picture: 'pic' });

    const profile = await this.querier.findOne(Profile, { $select: { creatorId: true }, $where: { creatorId } });
    expect(profile?.creatorId).toBe(creatorId);
  }
}

createSpec(new MongodbQuerierIt(new MongodbQuerierPool(mongoUri('uql_querier'))));
