import type {
  AggregationCursor,
  AnyBulkWriteOperation,
  ClientSession,
  Document,
  Filter,
  FindCursor,
  MongoClient,
  OptionalUnlessRequiredId,
  Sort,
  UpdateFilter,
} from 'mongodb';
import { AGGREGATE_VALUE_ALIAS } from '../dialect/aliases.js';
import { getMeta, soleIdOf } from '../entity/index.js';
import { AbstractQuerier } from '../querier/index.js';
import { deletionOf, PAST_FILTERS } from '../query/filters.js';
import { hasRequiredJoin } from '../query/queryJoins.js';
import { foundRowWhere } from '../query/where.js';
import { filledKeys, foundRowAssigned, keepsFoundRow } from '../query/writtenRow.js';
import type {
  EntityData,
  EntityMeta,
  ExtraOptions,
  IdValue,
  WrittenId,
  Query,
  QueryAggregate,
  QueryUpsert,
  QueryWhere,
  QueryPage,
  StatementOptions,
  QueryPager,
  QuerySearch,
  RawRow,
  TransactionOptions,
  Type,
  AbstractType,
  UpdatePayload,
} from '../type/index.js';
import { clone, hasKeys, hasTriggers } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';

import type { MongoDialect } from './mongoDialect.js';
import type { MongoQuerier } from './mongoQuerier.js';

/**
 * `$limit: 0` asks for no rows, the way it does on every SQL dialect - but MongoDB reads `limit(0)`
 * as *unlimited*, so a read that passed it straight to the driver came back with the whole
 * collection. The reads answer it here instead, since no cursor can express it.
 */
function asksForNoRows(q: QueryPager): boolean {
  return q.$limit === 0;
}

/**
 * MongoDB runs no trigger within a write (Atlas Database Triggers fire after the commit), so a write to
 * an entity declaring one - a stamp included - would skip it silently. Refused instead, as a query naming
 * SQL is.
 */
function refuseTriggers(entity: AbstractType<object>): void {
  if (hasTriggers(getMeta(entity))) {
    throw new UqlUsageError(
      `'${entity.name}' declares triggers, which MongoDB cannot run within a write: a write here would skip them. ` +
        'Keep the entity on a SQL engine, or drop its triggers and stamps.',
    );
  }
}

export class MongodbQuerier extends AbstractQuerier implements MongoQuerier {
  #session?: ClientSession;

  /** The open transaction's session, for a raw call through `db` to run inside it: `{ session: querier.session }`. */
  get session(): ClientSession | undefined {
    return this.#session;
  }

  constructor(
    readonly dialect: MongoDialect,
    readonly conn: MongoClient,
    extra?: ExtraOptions,
  ) {
    super(extra);
  }

  /** Runs `task` on the open transaction's session, if any, after everything queued before it, timed as `label`. */
  private execute<T>(label: string, task: (session: ClientSession | undefined) => Promise<T>): Promise<T> {
    return this.serialize(() => this.timed(label, undefined, () => task(this.#session)));
  }

  protected override async internalFindMany<E extends Document>(entity: Type<E>, q: Query<E>, opts?: StatementOptions) {
    if (asksForNoRows(q)) {
      return [];
    }
    const docs = await this.execute('internalFindMany', (session) =>
      this.readCursor(entity, q, opts, session).toArray(),
    );
    return this.dialect.normalizeIds(getMeta(entity), docs);
  }

  protected override async *internalFindManyStream<E extends Document>(
    entity: Type<E>,
    q: Query<E>,
    opts?: StatementOptions,
  ) {
    if (asksForNoRows(q)) {
      return;
    }
    const meta = getMeta(entity);
    const cursor = this.readCursor(entity, q, opts, this.#session);
    for await (const doc of this.timedStream('internalFindManyStream', undefined, cursor)) {
      yield this.dialect.normalizeId(meta, doc);
    }
  }

  /**
   * The cursor a read runs on: the aggregation pipeline for a clause only a stage can express - a
   * lookup, a grouping, a vector search - and the plain `find` cursor for everything else. One routing
   * for a read and a stream alike, so both load the same relations.
   */
  private readCursor<E extends Document>(
    entity: Type<E>,
    q: Query<E>,
    opts: StatementOptions | undefined,
    session: ClientSession | undefined,
  ): AggregationCursor<E> | FindCursor<E> {
    const read = this.dialect.readPlan(entity, q, opts);
    return 'pipeline' in read
      ? this.aggregateRows<E>(entity, read.pipeline, session)
      : this.buildFindCursor(entity, q, read.sort, opts, session);
  }

  private buildScalarProjection<E extends Document>(entity: Type<E>, q: Query<E>) {
    return this.dialect.select(entity, q.$select);
  }

  /** Build a MongoDB FindCursor with filter, projection, skip, and limit from the query, ordered by `sort`. */
  private buildFindCursor<E extends Document>(
    entity: Type<E>,
    q: Query<E>,
    sort: Sort,
    opts: StatementOptions | undefined,
    session: ClientSession | undefined,
  ) {
    const cursor = this.collection(entity).find<E>({}, { session });

    const filter = this.dialect.where(entity, q.$where, opts);
    if (hasKeys(filter)) {
      cursor.filter(filter);
    }
    const select = this.buildScalarProjection(entity, q);
    if (hasKeys(select)) {
      cursor.project(select);
    }
    if (hasKeys(sort)) {
      cursor.sort(sort);
    }
    if (q.$skip) {
      cursor.skip(q.$skip);
    }
    // Only a positive limit reaches the driver; `asksForNoRows` took the zero.
    if (q.$limit) {
      cursor.limit(q.$limit);
    }

    return cursor;
  }

  protected override async internalAggregate<E extends Document>(
    entity: Type<E>,
    q: QueryAggregate<E>,
    opts?: StatementOptions,
  ): Promise<RawRow[]> {
    const pipeline = this.dialect.buildAggregateStages(entity, q, opts);
    if (asksForNoRows(q)) {
      return [];
    }
    const rows = await this.execute('internalAggregate', (session) =>
      this.aggregateRows(entity, pipeline, session).toArray(),
    );
    return this.dialect.normalizeAggregateRows(entity, q, rows);
  }

  /**
   * A `$required` relation drops parents that have no match, and `$distinct` collapses them, so both
   * totals have to be taken after the stage that does it - which only the read pipeline builds. Every
   * other query counts through {@link internalCount}, which needs no pipeline of its own.
   */
  protected override async internalFindManyAndCount<E extends Document>(
    entity: Type<E>,
    q: Query<E>,
    opts?: StatementOptions,
  ): Promise<[E[], number]> {
    if (!q.$distinct && !hasRequiredJoin(getMeta(entity), q)) {
      return super.internalFindManyAndCount(entity, q, opts);
    }
    const { $sort: _sort, $skip: _skip, $limit: _limit, ...unpaged } = q;
    const [founds, counted] = await Promise.all([
      this.internalFindMany(entity, q, opts),
      this.execute('internalFindManyAndCount', (session) =>
        this.aggregateRows<Record<typeof AGGREGATE_VALUE_ALIAS, number>>(
          entity,
          [...this.dialect.aggregationPipeline(entity, unpaged, opts), { $count: AGGREGATE_VALUE_ALIAS }],
          session,
        ).toArray(),
      ),
    ]);
    return [founds, counted[0]?.[AGGREGATE_VALUE_ALIAS] ?? 0];
  }

  /** The pipeline `countDocuments` runs, spelled out so a relation condition gets its lookups and a page its stages. */
  protected override async internalCount<E extends Document>(
    entity: Type<E>,
    q: QueryPage<E>,
    opts?: StatementOptions,
  ) {
    if (asksForNoRows(q)) {
      return 0;
    }
    const pipeline = [
      ...this.dialect.matchStages(entity, q.$where, opts),
      ...this.dialect.pagerStages(q),
      { $count: AGGREGATE_VALUE_ALIAS },
    ];
    const [counted] = await this.execute('internalCount', (session) =>
      this.aggregateRows<Record<typeof AGGREGATE_VALUE_ALIAS, number>>(entity, pipeline, session).toArray(),
    );
    return counted?.[AGGREGATE_VALUE_ALIAS] ?? 0;
  }

  /**
   * The collection's metadata count, which the driver exposes as its own call and which takes no
   * filter - the reason {@link UniversalQuerier.estimatedCount} takes none either.
   */
  protected override async internalEstimatedCount<E extends Document>(entity: Type<E>) {
    return this.execute('estimatedCount', (session) => this.collection(entity).estimatedDocumentCount({ session }));
  }

  /** `$out` replaces the collection at once; it runs outside a transaction, so one open is refused. */
  protected override async internalRefreshView<E extends Document>(entity: Type<E>) {
    if (this.hasOpenTransaction) {
      throw new UqlUsageError(`MongoDB refreshes '${entity.name}' with $out, which runs outside a transaction`);
    }
    const { collection, stages } = this.dialect.refreshPipeline(getMeta(entity));
    await this.execute('refreshView', () => this.collectionNamed(collection).aggregate(stages).toArray());
  }

  override async internalInsertMany<E extends Document>(entity: Type<E>, rows: EntityData<E>[]) {
    refuseTriggers(entity);
    const meta = getMeta(entity);
    const persistables = this.dialect.getPersistables(meta, rows, 'onInsert') as OptionalUnlessRequiredId<E>[];
    const { insertedIds } = await this.execute('internalInsertMany', (session) =>
      this.collection(entity).insertMany(persistables, { session }),
    );
    const ids = Object.values(insertedIds).map((id) => this.dialect.fromWireId(id)) as IdValue<E>[];
    const idKey = soleIdOf(meta, 'insert');
    for (let index = 0; index < rows.length; index++) {
      rows[index][idKey] = ids[index];
    }
  }

  override async internalUpdateMany<E extends Document>(
    entity: Type<E>,
    qm: QuerySearch<E>,
    payload: UpdatePayload<E>,
    opts?: StatementOptions,
  ) {
    refuseTriggers(entity);
    const { filter, update } = this.updateOperation(entity, qm.$where, payload, opts);
    // Nothing to set: MongoDB has no stamps for an update to fire, and refuses an empty pipeline.
    if (!update.length) {
      return this.internalCount(entity, { $where: qm.$where }, opts);
    }
    const { matchedCount } = await this.execute('internalUpdateMany', (session) =>
      this.collection(entity).updateMany(filter, update, { session }),
    );
    return matchedCount;
  }

  /** The filter and update of an update of the documents matching `where` with `payload`, its `onUpdate` fills included. */
  private updateOperation<E extends Document>(
    entity: Type<E>,
    where: QueryWhere<E> | undefined,
    payload: UpdatePayload<E>,
    opts?: StatementOptions,
  ): { filter: Filter<E>; update: Document[] } {
    const persistable = this.dialect.getPersistable(getMeta(entity), payload, 'onUpdate');
    return { filter: this.dialect.where(entity, where, opts), update: this.dialect.getUpdateFilter<E>(persistable) };
  }

  /**
   * What an upsert writes in one operation: a found document takes the payload, and only an inserted one the
   * `onInsert` fills and the key, which is immutable, so in `$set` it would refuse every match. Updating a found
   * document `apart`, as an entity with an `onUpdate` fill always does, it writes only an inserted one.
   */
  private upsertUpdate<E extends Document>(meta: EntityMeta<E>, payload: E, apart: boolean): UpdateFilter<E> {
    const inserted: Document = this.dialect.getPersistable(meta, clone(payload), 'onInsert');
    const update: Document = {};
    if (apart) {
      update['$setOnInsert'] = inserted;
      return update;
    }
    const updated: Document = this.dialect.getPersistable(meta, payload, 'onUpdate');
    const insertOnly = Object.fromEntries(Object.entries(inserted).filter(([column]) => !(column in updated)));
    if (hasKeys(updated)) {
      update['$set'] = updated;
    }
    if (hasKeys(insertOnly)) {
      update['$setOnInsert'] = insertOnly;
    }
    return update;
  }

  protected override async internalUpsertMany<E extends Document>(
    entity: Type<E>,
    q: QueryUpsert<E>,
    payload: E[],
  ): Promise<(WrittenId<E> | undefined)[]> {
    refuseTriggers(entity);
    // A found document is updated apart from the insert when the upsert names an `$update`, its own or `false`, as
    // `$setOnInsert` and `$inc` on one field conflict in one operation, or a `$where`, or where an `onUpdate` fills a
    // field, which `$set` would write into an inserted one too. The two batches are not atomic on their own: a
    // transaction the caller opens makes them so.
    const meta = getMeta(entity);
    const fillsFound = filledKeys(meta, 'onUpdate').length > 0;
    const apart = fillsFound || q.$update !== undefined || q.$where !== undefined;
    const { $conflict } = q;
    // A document a filter hides, a soft-deleted one included, conflicts as any other does: its unique key holds across both.
    const upserts = payload.map((row): AnyBulkWriteOperation<E> => ({
      updateOne: {
        filter: this.dialect.where(entity, foundRowWhere({ $conflict }, row), PAST_FILTERS),
        update: this.upsertUpdate(meta, row, apart),
        upsert: true,
      },
    }));
    const res = await this.execute('upsertMany', (session) => this.collection(entity).bulkWrite(upserts, { session }));
    // `upsertedIds` names only the documents inserted, keyed by operation index, so each lands on its own row; an
    // updated document's `_id` is read back by the conflict fields instead.
    const reported = payload.map((_, index) => {
      const id = res.upsertedIds[index];
      return id === undefined ? undefined : (this.dialect.fromWireId(id) as WrittenId<E>);
    });
    const updates: AnyBulkWriteOperation<E>[] =
      apart && !keepsFoundRow(q)
        ? payload.flatMap((row, index) => {
            if (reported[index] !== undefined) {
              return [];
            }
            const updateOne = this.updateOperation(
              entity,
              foundRowWhere(q, row),
              foundRowAssigned(meta, q, row),
              PAST_FILTERS,
            );
            return updateOne.update.length ? [{ updateOne }] : [];
          })
        : [];
    if (updates.length) {
      await this.execute('upsertMany', (session) => this.collection(entity).bulkWrite(updates, { session }));
    }
    return reported;
  }

  protected override async internalDeleteMany<E extends Document>(
    entity: Type<E>,
    qm: QuerySearch<E>,
    opts: StatementOptions = {},
  ) {
    refuseTriggers(entity);
    const { stamp, opts: read } = deletionOf(getMeta(entity), opts);
    const filter = this.dialect.where(entity, qm.$where, read);
    if (!stamp) {
      const { deletedCount } = await this.execute('internalDeleteMany', (session) =>
        this.collection(entity).deleteMany(filter, { session }),
      );
      return deletedCount;
    }
    // The mapped column, which reads filter on: a `.name()` mismatch would leave the row visible.
    const column = this.dialect.resolveColumnName(stamp.key, stamp.field);
    const update = { $set: { [column]: stamp.value() } } as UpdateFilter<E>;
    const { matchedCount } = await this.execute('internalDeleteMany', (session) =>
      this.collection(entity).updateMany(filter, update, { session }),
    );
    return matchedCount;
  }

  override get hasOpenTransaction(): boolean {
    return !!this.#session?.inTransaction();
  }

  /** Every read and write goes through here, which makes it where a released querier is caught. */
  collection<E extends Document>(entity: Type<E>) {
    return this.collectionNamed<E>(this.dialect.resolveTableName(getMeta(entity)));
  }

  /** `pipeline` over `entity`'s rows: its collection's, or a plain view's, computed by its stages first. */
  private aggregateRows<T extends Document>(
    entity: Type<object>,
    pipeline: Document[],
    session: ClientSession | undefined,
  ): AggregationCursor<T> {
    const { collection, stages } = this.dialect.rowSource(getMeta(entity));
    return this.collectionNamed(collection).aggregate<T>(stages.length ? [...stages, ...pipeline] : pipeline, {
      session,
    });
  }

  private collectionNamed<E extends Document>(name: string) {
    this.assertActive();
    return this.db.collection<E>(name);
  }

  get db() {
    return this.conn.db();
  }

  protected override async openTransaction(_opts?: TransactionOptions) {
    this.logger.logInfo('startTransaction');
    await this.#session?.endSession();
    this.#session = this.conn.startSession();
    this.#session.startTransaction();
  }

  /**
   * The driver owns the transaction state here and settles it in its own `finally`, so a failed commit
   * or abort still leaves `inTransaction()` false and the querier releasable.
   */
  protected override async endTransaction(commit: boolean) {
    this.logger.logInfo(commit ? 'commitTransaction' : 'abortTransaction');
    await (commit ? this.#session?.commitTransaction() : this.#session?.abortTransaction());
  }

  override async internalRelease() {
    const session = this.#session;
    // Cleared first, so a failing `endSession` cannot leave the querier holding a session it already
    // tried to end.
    this.#session = undefined;
    await session?.endSession();
  }
}
