import { afterEach, describe, expect, it, vi } from 'vitest';
import { withContext } from '../context/context.js';
import type { AbstractSqlDialect } from '../dialect/abstractSqlDialect.js';
import { AGGREGATE_VALUE_ALIAS } from '../dialect/aliases.js';
import { Entity, f, Field, ManyToOne, OneToMany } from '../entity/index.js';
import { MySqlDialect } from '../mysql/mysqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { $context } from '../query/contextRefs.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { Coupon } from '../test/entityMock.js';
import { createMockQuerierPool } from '../test/mockQuerierPool.js';
import { type ExtraOptions, type Json, type QueryWhere, type RawRow, versionKey } from '../type/index.js';
import { sql, uuid } from '../util/sql.js';
import type { SqlExecution } from '../util/sql.util.js';
import { UqlOptimisticLockError, UqlUsageError } from '../util/uqlError.js';
import { AbstractSqlQuerier } from './abstractSqlQuerier.js';
import type { QueryError } from './queryError.js';
import { TunedItem } from './vectorTuning-test.js';

@Entity()
class HydratedChild {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.jsonb().nullable())
  payload?: Json<{ b?: number }> | null;
  @Field(f.references(() => HydratedParent).nullable())
  parentId?: number | null;
  @ManyToOne(() => HydratedParent, { references: (hydratedChild) => hydratedChild.parentId })
  parent?: HydratedParent;
}

@Entity()
class HydratedParent {
  @Field(f.number().autoIncrement())
  id?: number;
  @Field(f.json().nullable())
  settings?: Json<{ a?: number }> | null;
  @Field(f.string().nullable())
  name?: string | null;
  @OneToMany(() => HydratedChild, { mappedBy: (hydratedChild) => hydratedChild.parent })
  children?: HydratedChild[];
}

/** Querier over canned driver rows: no database, so a read answers exactly what a test hands it. */
class StubSqlQuerier extends AbstractSqlQuerier {
  rows: RawRow[] = [];
  failOn?: string;
  failure: unknown = new Error('driver rejected the statement');
  readonly statements: string[] = [];
  releases = 0;
  handedBackWithOpenTransaction = false;

  constructor(extra?: ExtraOptions, dialect: AbstractSqlDialect = new SqliteDialect({})) {
    super(dialect, extra);
  }

  /** A read answers {@link rows}; any other statement is recorded, and the one {@link failOn} names fails. */
  protected override async execute(query: string): Promise<SqlExecution> {
    if (query.startsWith('SELECT')) {
      return { rows: this.rows };
    }
    this.statements.push(query);
    if (query === this.failOn) {
      throw this.failure;
    }
    return { rows: [], changes: 0 };
  }

  protected override async *internalStream(): AsyncIterable<RawRow> {
    yield* this.rows;
    throw new TypeError('driver stream failed');
  }

  /** Records the transaction state at hand-back, which is what `release` is responsible for. */
  protected override async internalRelease(): Promise<void> {
    this.handedBackWithOpenTransaction = this.hasOpenTransaction;
    this.releases += 1;
  }
}

describe('AbstractSqlQuerier JSON hydration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should parse JSON columns of the root entity', async () => {
    const querier = new StubSqlQuerier();
    querier.rows = [{ id: 1, settings: '{"a":1}', name: 'maz' }];

    const [found] = await querier.findMany(HydratedParent, {});

    expect(found.settings).toEqual({ a: 1 });
  });

  it('should keep the raw text when a JSON column does not hold JSON', async () => {
    const querier = new StubSqlQuerier();
    querier.rows = [{ id: 1, settings: 'not json' }];

    const [found] = await querier.findMany(HydratedParent, {});

    expect(found.settings).toBe('not json');
  });

  it('should parse JSON columns of a joined to-one relation', async () => {
    const querier = new StubSqlQuerier();
    querier.rows = [{ id: 2, payload: '{"b":2}', 'parent.id': 1, 'parent.settings': '{"a":1}' }];

    const [found] = await querier.findMany(HydratedChild, { $populate: { parent: true } });

    expect(found.payload).toEqual({ b: 2 });
    expect(found.parent?.settings).toEqual({ a: 1 });
  });

  /** A to-many relation arrives as an array of rows, each needing the same treatment. */
  it('should parse JSON columns of every element of a to-many relation', async () => {
    const querier = new StubSqlQuerier();
    querier.rows = [
      {
        id: 1,
        settings: '{"a":1}',
        children: [
          { id: 2, payload: '{"b":2}' },
          { id: 3, payload: '{"b":3}' },
        ],
      },
    ];

    const [found] = await querier.findMany(HydratedParent, { $populate: { children: true } });

    expect(found.children).toEqual([
      { id: 2, payload: { b: 2 } },
      { id: 3, payload: { b: 3 } },
    ]);
  });
});

describe('AbstractQuerier logger', () => {
  /** Exposes the logger a querier was built with, which is otherwise the querier's own business. */
  class LoggedQuerier extends StubSqlQuerier {
    get sharedLogger() {
      return this.logger;
    }
  }

  /** A pool builds a querier per statement, and each one logs by the pool's options alone. */
  it.each([
    ['no options', undefined],
    ['the same options', { logger: ['query'] } satisfies ExtraOptions],
  ])('should share one logger between queriers built with %s', (_, extra) => {
    expect(new LoggedQuerier(extra).sharedLogger).toBe(new LoggedQuerier(extra).sharedLogger);
  });
});

/** An insert whose `RETURNING` answers fewer rows than it wrote, which a driver must never do silently. */
describe('AbstractSqlQuerier insert report count', () => {
  class ShortReportingQuerier extends StubSqlQuerier {
    protected override async execute(query: string): Promise<SqlExecution> {
      return query.startsWith('INSERT') ? { rows: [] } : super.execute(query);
    }
  }

  it('should refuse an insert whose report names fewer rows than it wrote', async () => {
    await expect(
      new ShortReportingQuerier(undefined, new SqliteDialect({})).insertMany(
        HydratedParent,
        [{ name: 'a' }, { name: 'b' }],
        { returning: { name: true } },
      ),
    ).rejects.toThrow("reported 0 of the 2 'HydratedParent' rows its insert wrote");
  });
});

/** A row an upsert wrote or kept that no read matches by its key is refused, not dropped from what it reports. */
describe('AbstractSqlQuerier upsert report match', () => {
  it('should refuse a row it cannot match back by its conflict key', async () => {
    await expect(
      new StubSqlQuerier().upsertOne(
        HydratedParent,
        { $conflict: { id: true } },
        { id: 1, name: 'a' },
        {
          returning: { name: true },
        },
      ),
    ).rejects.toThrow("no 'HydratedParent' row reads back with 'id' 1");
  });

  it('should refuse a row whose key it cannot read back, rather than report none', async () => {
    await expect(
      new StubSqlQuerier().upsertOne(HydratedParent, { $conflict: { name: true } }, { name: 'a' }),
    ).rejects.toThrow("no 'HydratedParent' row reads back with 'name' a");
  });
});

/** No engine promises the order its `RETURNING` lists the rows written, so each is placed by its key, never by position. */
describe('AbstractSqlQuerier rows reported out of order', () => {
  class ReversingQuerier extends StubSqlQuerier {
    reported: RawRow[] = [];
    protected override async execute(query: string): Promise<SqlExecution> {
      const executed = await super.execute(query);
      return query.startsWith('INSERT') ? { rows: this.reported.toReversed() } : executed;
    }
  }

  @Entity()
  class DefaultedKey {
    @Field(f.uuid().id().default(uuid))
    id?: string;
    @Field(f.string())
    name!: string;
  }

  const reversing = (reported: RawRow[], dialect?: AbstractSqlDialect) => {
    const querier = new ReversingQuerier(undefined, dialect);
    querier.reported = reported;
    return querier;
  };

  it('should place the keys the engine generated in the order it listed the rows', async () => {
    const querier = reversing([{ id: 1 }, { id: 2 }]);

    expect(await querier.insertMany(HydratedParent, [{ name: 'a' }, { name: 'b' }])).toEqual([1, 2]);
  });

  it('should place a returned row by the key the engine generated', async () => {
    const querier = reversing([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);

    expect(
      await querier.insertMany(HydratedParent, [{ name: 'a' }, { name: 'b' }], { returning: { id: true, name: true } }),
    ).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);
  });

  it('should place a returned row by the key it was written with', async () => {
    const querier = reversing([
      { id: 7, name: 'a' },
      { id: 3, name: 'b' },
    ]);

    expect(
      await querier.insertMany(
        HydratedParent,
        [
          { id: 7, name: 'a' },
          { id: 3, name: 'b' },
        ],
        { returning: { name: true } },
      ),
    ).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('should write one row per statement where the key the database defaults orders nothing', async () => {
    const querier = reversing([{ id: 'k' }], new PostgresDialect());

    await querier.insertMany(DefaultedKey, [{ name: 'a' }, { name: 'b' }]);

    expect(querier.statements).toEqual([
      'BEGIN',
      'INSERT INTO "DefaultedKey" ("name") VALUES ($1) RETURNING "id" "id"',
      'INSERT INTO "DefaultedKey" ("name") VALUES ($1) RETURNING "id" "id"',
      'COMMIT',
    ]);
  });

  it('should place keys past 2^53, which arrive as their text, in the order the engine numbered them', async () => {
    const querier = reversing([{ id: '9007199254740992' }, { id: '9007199254740993' }]);

    expect(await querier.insertMany(HydratedParent, [{ name: 'a' }, { name: 'b' }])).toEqual([
      '9007199254740992',
      '9007199254740993',
    ]);
  });

  it('should return the one row a statement wrote where the database defaulted its key', async () => {
    const querier = reversing([{ id: 'u1', name: 'a' }], new PostgresDialect());

    expect(await querier.insertMany(DefaultedKey, [{ name: 'a' }], { returning: { id: true, name: true } })).toEqual([
      { id: 'u1', name: 'a' },
    ]);
  });

  it('should insert the rows naming no conflict key, which conflict with none, and report each key', async () => {
    const querier = reversing([
      { id: 2, name: null },
      { id: 1, name: null },
    ]);

    expect(
      await querier.upsertMany(HydratedParent, { $conflict: { name: true } }, [{ name: null }, { settings: {} }]),
    ).toEqual([1, 2]);
    expect(querier.statements).toEqual([
      'INSERT INTO `HydratedParent` (`name`, `settings`) VALUES (?, NULL), (NULL, ?) RETURNING `id` `id`',
    ]);
  });

  it('should return the rows naming no conflict key as their insert reports them', async () => {
    const querier = reversing([
      { id: 2, name: null },
      { id: 1, name: null },
    ]);

    expect(
      await querier.upsertMany(HydratedParent, { $conflict: { name: true } }, [{ name: null }, { name: null }], {
        returning: { id: true },
      }),
    ).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("should place an upsert's ids by the conflict key of each row", async () => {
    const querier = reversing([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);

    expect(
      await querier.upsertMany(HydratedParent, { $conflict: { name: true } }, [{ name: 'a' }, { name: 'b' }]),
    ).toEqual([1, 2]);
  });
});

describe('AbstractSqlQuerier returning by reading back', () => {
  const querier = () => new StubSqlQuerier(undefined, new MySqlDialect());

  /** A key the driver did not report cannot name the row to read back, which `returning` needs. */
  it('should refuse to return a row whose key the driver did not report', async () => {
    await expect(querier().insertOne(HydratedParent, { name: 'a' }, { returning: { name: true } })).rejects.toThrow(
      "an insert into 'HydratedParent' left its key empty",
    );
  });

  /** A row gone before it is read back, which a trigger can do, is not returned. */
  it('should return nothing for a written row it cannot read back', async () => {
    expect(
      await querier().insertOne(HydratedParent, { id: 1, name: 'a' }, { returning: { name: true } }),
    ).toBeUndefined();
  });
});

describe('AbstractSqlQuerier row locks', () => {
  /** Records every statement; a read answers one row, a write reports none of its ids. */
  class RecordingSqlQuerier extends AbstractSqlQuerier {
    readonly statements: string[] = [];

    protected override async execute(query: string): Promise<SqlExecution> {
      this.statements.push(query);
      return { rows: query.startsWith('SELECT') ? [{ id: 1, name: 'a' }] : [], changes: 1 };
    }
  }

  /** The ids of rows already written only name them, and a lock outside a transaction would hold nothing. */
  it('should read back the ids an upsert did not report with no lock and no transaction', async () => {
    const querier = new RecordingSqlQuerier(new PostgresDialect());

    await querier.upsertMany(HydratedParent, { $conflict: { name: true }, $update: false }, [{ name: 'a' }]);

    expect(querier.statements).toEqual([
      'INSERT INTO "HydratedParent" ("name") VALUES ($1) ON CONFLICT ("name") DO NOTHING RETURNING "id", "name"',
      'SELECT "id", "name" FROM "HydratedParent" WHERE "name" = ANY($1)',
    ]);
  });
});

describe('AbstractSqlQuerier error context', () => {
  /** Answers its first COMMIT as Postgres answers one for an aborted transaction. */
  class RollingBackSqlQuerier extends StubSqlQuerier {
    #rolledBack = false;

    protected override async execute(query: string): Promise<SqlExecution> {
      const result = await super.execute(query);
      if (query !== 'COMMIT' || this.#rolledBack) {
        return result;
      }
      this.#rolledBack = true;
      return { ...result, command: 'ROLLBACK' };
    }
  }

  /** Drains a stream query and returns the error the stub driver ends it with. */
  function streamError(querier: StubSqlQuerier, $where: QueryWhere<HydratedParent> = {}): Promise<QueryError> {
    const consume = async () => {
      for await (const _row of querier.findManyStream(HydratedParent, { $where })) {
        // drain until the stub driver throws
      }
    };
    return consume().then(
      () => expect.unreachable('the stub driver must end the stream with an error'),
      (err: QueryError) => err,
    );
  }

  /** Transaction statements are not run through `timed()`, so they attach their own query context. */
  it('should attach the failing BEGIN statement to the error and never run the callback', async () => {
    const querier = new StubSqlQuerier();
    querier.failOn = 'BEGIN TRANSACTION';
    const callback = vi.fn(async () => {});

    await expect(querier.transaction(callback)).rejects.toMatchObject({ query: 'BEGIN TRANSACTION' });
    expect(callback).not.toHaveBeenCalled();
    expect(querier.statements).toEqual(['BEGIN TRANSACTION']);
  });

  /** A COMMIT can be refused with the transaction left running (SQLITE_BUSY), and something still has to roll that back. */
  it('should attach the failing COMMIT to the error and roll the transaction back', async () => {
    const querier = new StubSqlQuerier();
    querier.failOn = 'COMMIT';

    await expect(querier.transaction(async () => {})).rejects.toMatchObject({ query: 'COMMIT' });
    await querier.release();

    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'COMMIT', 'ROLLBACK']);
    expect(querier.handedBackWithOpenTransaction).toBe(false);
    expect(querier.releases).toBe(1);
  });

  /** Postgres answers the COMMIT of a transaction a failed statement aborted with a rollback, not an error. */
  it('should refuse a COMMIT the engine answered with a rollback, ending the transaction', async () => {
    const querier = new RollingBackSqlQuerier();

    await expect(querier.transaction(async () => {})).rejects.toThrow(UqlUsageError);
    await querier.transaction(async () => {});

    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'COMMIT', 'BEGIN TRANSACTION', 'COMMIT']);
  });

  /** A refused ROLLBACK (SQL Server's, for a deadlock victim) left nothing open to roll back. */
  it('should attach the failing ROLLBACK to the error and end the transaction', async () => {
    const logError = vi.fn();
    const querier = new StubSqlQuerier({ logger: { logError } });
    querier.failOn = 'ROLLBACK';

    await expect(
      querier.transaction(async () => {
        throw new TypeError('what actually went wrong');
      }),
    ).rejects.toThrow('what actually went wrong');
    querier.failOn = undefined;
    await querier.transaction(async () => {});

    expect(logError).toHaveBeenCalledWith('rollback failed', expect.objectContaining({ query: 'ROLLBACK' }));
    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'ROLLBACK', 'BEGIN TRANSACTION', 'COMMIT']);
  });

  /**
   * A failing rollback is a consequence of the original error: that error surfaces, and the connection
   * still goes back to the pool.
   */
  it('should keep the original error and still release when the ROLLBACK fails too', async () => {
    const querier = new StubSqlQuerier();
    const pool = createMockQuerierPool(new SqliteDialect({}), async () => querier);

    await expect(
      pool.transaction(async () => {
        querier.failOn = 'ROLLBACK';
        throw new TypeError('what actually went wrong');
      }),
    ).rejects.toThrow('what actually went wrong');

    expect(querier.releases).toBe(1);
  });

  /**
   * Handing the connection back is the whole job of `release`, so a rollback that fails on the way
   * cannot be allowed to skip it. Reported through the logger rather than thrown, since the caller is
   * usually already unwinding the error that left the transaction open.
   */
  it('should still release when the rollback it does on the way out fails', async () => {
    const logError = vi.fn();
    const querier = new StubSqlQuerier({ logger: { logError } });

    await expect(
      querier.transaction(async () => {
        querier.failOn = 'ROLLBACK';
        await expect(querier.release()).resolves.toBeUndefined();
      }),
    ).rejects.toThrow(UqlUsageError);

    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'ROLLBACK']);
    expect(querier.releases).toBe(1);
    expect(logError).toHaveBeenCalled();
  });

  /** Its writes are gone, so the transaction cannot report a commit. */
  it('should reject a transaction whose callback released the querier, which rolled it back', async () => {
    const querier = new StubSqlQuerier();

    await expect(querier.transaction(() => querier.release())).rejects.toThrow('released inside its transaction');

    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'ROLLBACK']);
    expect(querier.releases).toBe(1);
  });

  /** The callback owns its transaction, so a release from another flow waits for it to end. */
  it('should release after the transaction another flow runs commits', async () => {
    const querier = new StubSqlQuerier();
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const held = querier.transaction(async () => {
      start();
      await gate;
    });
    await started;

    const released = querier.release();
    open();
    await Promise.all([held, released]);

    expect(querier.statements).toEqual(['BEGIN TRANSACTION', 'COMMIT']);
    expect(querier.handedBackWithOpenTransaction).toBe(false);
    expect(querier.releases).toBe(1);
  });

  it('should attach the query of a failed stream', async () => {
    const querier = new StubSqlQuerier();
    querier.rows = [{ id: 1, settings: '{"a":1}' }];

    const err = await streamError(querier);

    expect(err.query).toContain('SELECT');
    expect(err.values).toBeUndefined();
  });

  /** Bound values can carry PII, so they ride along only when the app already logs them. */
  it('should attach the values of a failed stream when the logger surfaces them', async () => {
    const querier = new StubSqlQuerier({ logger: { logQuery: vi.fn() }, logValues: true });

    const err = await streamError(querier, { name: 'maz' });

    expect(err.values).toEqual(['maz']);
  });

  it('should rethrow a non-Error driver rejection untouched', async () => {
    const querier = new StubSqlQuerier();
    querier.failOn = 'COMMIT';
    querier.failure = 'plain string failure';

    await expect(querier.transaction(async () => {})).rejects.toBe('plain string failure');
  });
});

/** `all` and `run` are tags themselves, binding what they interpolate as `sql` does. */
it('should take a statement written as a tag, binding each value', async () => {
  const seen: [query?: string, values?: unknown[]][] = [];
  class RecordingSqlQuerier extends StubSqlQuerier {
    protected override async execute(...statement: [query: string, values?: unknown[]]): Promise<SqlExecution> {
      seen.push(statement);
      return { rows: [] };
    }
  }
  const querier = new RecordingSqlQuerier();

  await querier.all`SELECT * FROM t WHERE id = ${1}`;
  await querier.run`DELETE FROM t WHERE id = ${2}`;

  expect(seen).toEqual([
    ['SELECT * FROM t WHERE id = ?', [1]],
    ['DELETE FROM t WHERE id = ?', [2]],
  ]);
});

/** Refused before the driver sees it, which would fail it, or on PGlite answer it and every read after it wrong. */
it('should refuse a statement past the bind budget', async () => {
  const querier = new StubSqlQuerier();
  const values = Array.from({ length: querier.dialect.maxBindValues + 1 }, (_, index) => index);

  await expect(querier.all(sql(({ ctx }) => ctx.append('SELECT 1').pushValue(...values)))).rejects.toThrow(
    UqlUsageError,
  );
});

describe('AbstractSqlQuerier upsert ids', () => {
  /** MySQL leaves `LAST_INSERT_ID` unset where the found row already holds every value, so the header names none. */
  it('should read back the id of a found row whose upsert reported none', async () => {
    const querier = new StubSqlQuerier(undefined, new MySqlDialect({}));
    querier.rows = [{ id: 5, code: 'a' }];

    expect(await querier.upsertOne(Coupon, { $conflict: { code: true } }, { code: 'a', label: 'x' })).toBe(5);
  });
});

describe('AbstractSqlQuerier vector tuning', () => {
  it('should open a transaction for a tuned read outside one, so its `SET LOCAL` applies', async () => {
    const querier = new StubSqlQuerier(undefined, new PostgresDialect({}));

    await querier.findMany(TunedItem, { $sort: { vec: { $vector: [0, 1, 0] } }, $limit: 3, $candidates: 100 });

    expect(querier.statements).toEqual(['BEGIN', 'SET LOCAL hnsw.ef_search = 100', 'COMMIT']);
  });

  it('should join an open transaction for a tuned read', async () => {
    const querier = new StubSqlQuerier(undefined, new PostgresDialect({}));

    await querier.transaction(() =>
      querier.findMany(TunedItem, { $sort: { vec: { $vector: [0, 1, 0] } }, $limit: 3, $candidates: 100 }),
    );

    expect(querier.statements).toEqual(['BEGIN', 'SET LOCAL hnsw.ef_search = 100', 'COMMIT']);
  });

  it('should refuse a tuned stream outside a transaction, which would stay open for its whole loop', async () => {
    const querier = new StubSqlQuerier(undefined, new PostgresDialect({}));
    const stream = querier.findManyStream(TunedItem, {
      $sort: { vec: { $vector: [0, 1, 0] } },
      $limit: 3,
      $candidates: 100,
    });

    await expect(Array.fromAsync(stream)).rejects.toThrow(
      'a stream of $candidates needs an open transaction on PostgreSQL; run it inside pool.transaction(...)',
    );
    expect(querier.statements).toEqual([]);
  });
});

describe('AbstractSqlQuerier stream', () => {
  /** A driver with no stream of its own, recording the first word of every statement it reads. */
  class ReadingSqlQuerier extends AbstractSqlQuerier {
    readonly reads: string[] = [];
    discarded?: boolean;

    protected override async execute(query: string): Promise<SqlExecution> {
      this.reads.push(query.split(' ')[0]);
      return { rows: [{ id: 1 }] };
    }

    protected override async internalRelease(discard: boolean): Promise<void> {
      this.discarded = discard;
    }
  }

  /** One whose connection drops as a cursor closes. */
  class ClosingSqlQuerier extends ReadingSqlQuerier {
    protected override async execute(query: string): Promise<SqlExecution> {
      if (query.startsWith('CLOSE')) {
        throw new Error('connection lost');
      }
      return super.execute(query);
    }
  }

  it('should page through a server-side cursor where the engine has one', async () => {
    const querier = new ReadingSqlQuerier(new PostgresDialect());

    const rows = await Array.fromAsync(querier.findManyStream(HydratedParent, {}));

    expect(rows).toEqual([{ id: 1 }]);
    expect(querier.reads).toContain('DECLARE');
  });

  it('should read the rows whole where the engine has no cursors', async () => {
    const querier = new ReadingSqlQuerier(new SqliteDialect());

    const rows = await Array.fromAsync(querier.findManyStream(HydratedParent, {}));

    expect(rows).toEqual([{ id: 1 }]);
    expect(querier.reads).toEqual(['SELECT']);
  });

  it('should log the statement a stream read, timed', async () => {
    const logQuery = vi.fn();
    const querier = new ReadingSqlQuerier(new SqliteDialect(), { logger: { logQuery } });

    await Array.fromAsync(querier.findManyStream(HydratedParent, {}));

    expect(logQuery).toHaveBeenCalledWith(expect.stringMatching(/^SELECT /), undefined, expect.any(Number));
  });

  /** A stream that cannot close leaves the connection mid-read, which the next borrower would inherit. */
  it('should discard the connection when a stream left open fails to close at release', async () => {
    const logError = vi.fn();
    const querier = new ClosingSqlQuerier(new PostgresDialect(), { logger: { logError } });
    await querier.findManyStream(HydratedParent, {})[Symbol.asyncIterator]().next();

    await querier.release();

    expect(querier.discarded).toBe(true);
    expect(logError).toHaveBeenCalledWith(
      'closing an open stream failed; discarding the connection',
      expect.any(Error),
    );
  });
});

describe('AbstractSqlQuerier policy checks read back', () => {
  @Entity({ policies: [{ allow: { $old: { ownerId: $context.userId }, $new: { title: { $ne: 'void' } } } }] })
  class HeldNote {
    @Field(f.number().autoIncrement())
    id?: number;
    @Field(f.string().nullable())
    ownerId?: string | null;
    @Field(f.string().nullable())
    title?: string | null;
    @Field(f.version())
    version?: number;
    [versionKey]?: 'version';
  }

  /** A querier whose writes report `written`, changing `changes` rows, and whose read-back counts no row holding the check. */
  class UnheldSqlQuerier extends AbstractSqlQuerier {
    constructor(
      private readonly written: RawRow[],
      private readonly changes = 1,
    ) {
      super(new PostgresDialect());
    }

    protected override async execute(query: string): Promise<SqlExecution> {
      return query.startsWith('SELECT')
        ? { rows: [{ [AGGREGATE_VALUE_ALIAS]: 0 }] }
        : { rows: this.written, changes: this.changes };
    }
  }

  const asOwner = <T>(run: () => Promise<T>) => withContext({ userId: 'u' }, run);

  it('should refuse a versioned update whose row does not hold the check once written', async () => {
    const querier = new UnheldSqlQuerier([]);

    await expect(asOwner(() => querier.updateOneById(HeldNote, 1, { title: 'void', version: 1 }))).rejects.toThrow(
      "a row written to 'HeldNote' does not hold its policies under this context",
    );
  });

  it('should refuse an update before writing where a transition reads a context key the context lacks', async () => {
    @Entity({
      policies: [
        {
          must: { $or: [{ $old: { ownerId: $context.userId } }, { $new: { ownerId: $context.userId } }] },
          ops: ['update'],
        },
      ],
    })
    class Claimed {
      @Field(f.number().autoIncrement())
      id?: number;
      @Field(f.string().nullable())
      ownerId?: string | null;
      @Field(f.version())
      version?: number;
      [versionKey]?: 'version';
    }
    const querier = new UnheldSqlQuerier([]);
    const claim = () => querier.updateOneById(Claimed, 1, { ownerId: 'v', version: 1 });

    await expect(querier.transaction(claim)).rejects.toThrow(
      "a row of 'Claimed' moves where its policies do not let it",
    );
  });

  it('should read nothing back where a versioned update under a check found its row moved on', async () => {
    const querier = new UnheldSqlQuerier([], 0);

    await expect(asOwner(() => querier.updateOneById(HeldNote, 1, { title: 'void', version: 1 }))).rejects.toThrow(
      UqlOptimisticLockError,
    );
  });

  it('should refuse a checked insert whose key the database did not report', async () => {
    const querier = new UnheldSqlQuerier([]);

    await expect(asOwner(() => querier.insertOne(HeldNote, { title: 'draft' }))).rejects.toThrow(
      "'HeldNote' wrote a row whose key it cannot read back to check against its policies",
    );
  });
});

describe('AbstractSqlQuerier native policy binding', () => {
  /** A Postgres querier whose database holds the policies: records each binding, its role held to them. */
  class NativeSqlQuerier extends AbstractSqlQuerier {
    readonly bindings: [sql: string, values: unknown[] | undefined][] = [];
    readonly roleChecks: string[] = [];
    roleCheck: () => Promise<SqlExecution> = async () => ({ rows: [{ bypasses: false }] });

    constructor(options: ExtraOptions = {}) {
      super(new PostgresDialect({ policies: 'native', ...options }));
    }

    protected override async execute(query: string, values?: unknown[]): Promise<SqlExecution> {
      if (query.includes('rolbypassrls')) {
        this.roleChecks.push(query);
        return this.roleCheck();
      }
      if (query.includes('set_config')) {
        this.bindings.push([query, values]);
      }
      return { rows: [], changes: 0 };
    }
  }

  const ping = sql.text('SELECT 1');

  it('should unbind a key an earlier context bound, past a savepoint rolled back', async () => {
    const querier = new NativeSqlQuerier();

    await querier.transaction(async () => {
      await withContext({ orgId: 1, userId: 'a' }, () => querier.run(ping));
      await querier
        .transaction(async () => {
          throw new Error('undo');
        })
        .catch(() => undefined);
      await withContext({ orgId: 2 }, () => querier.run(ping));
    });

    expect(querier.bindings.at(-1)).toEqual([
      'SELECT set_config($1, $2, true), set_config($3, $4, true)',
      ['uql.orgId', '2', 'uql.userId', ''],
    ]);
  });

  it("should ask again whether the role is held to the policies after the question's own failure", async () => {
    const querier = new NativeSqlQuerier();
    const held = querier.roleCheck;
    querier.roleCheck = async () => {
      throw new Error('connection lost');
    };

    await expect(withContext({ orgId: 1 }, () => querier.run(ping))).rejects.toThrow('connection lost');
    querier.roleCheck = held;
    await withContext({ orgId: 1 }, () => querier.run(ping));

    expect(querier.bindings).toHaveLength(1);
  });

  it('should run a transaction as the database role its context names, and as its own where the next names none', async () => {
    const querier = new NativeSqlQuerier({ role: $context.role });

    await querier.transaction(async () => {
      await withContext({ orgId: 1, role: 'reader' }, () => querier.run(ping));
      await withContext({ orgId: 1 }, () => querier.run(ping));
    });

    expect(querier.bindings).toEqual([
      [
        'SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)',
        ['uql.orgId', '1', 'uql.role', 'reader', 'role', 'reader'],
      ],
      [
        'SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)',
        ['uql.orgId', '1', 'uql.role', '', 'role', 'none'],
      ],
    ]);
  });

  it('should ask once per role whether the role a context names reads past the policies', async () => {
    const querier = new NativeSqlQuerier({ role: $context.role });

    await withContext({ role: 'reader' }, () => querier.run(ping));
    await withContext({ role: 'reader' }, () => querier.run(ping));
    await withContext({ orgId: 1 }, () => querier.run(ping));

    expect(querier.roleChecks).toEqual([
      "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = 'reader' AND (rolsuper OR rolbypassrls)) AS bypasses",
      'SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = session_user AND (rolsuper OR rolbypassrls)) AS bypasses',
    ]);
  });

  it('should refuse a statement when the bypass answer is no boolean, holding no tenant apart', async () => {
    const querier = new NativeSqlQuerier();
    querier.roleCheck = async () => ({ rows: [{ bypasses: 1 }] });

    await expect(withContext({ orgId: 1 }, () => querier.run(ping))).rejects.toThrow('lets past row-level security');
  });

  it('should hold an empty context to the policies, a caller nothing is known of, and none at all to the owner', async () => {
    const querier = new NativeSqlQuerier({ role: $context.role });
    querier.roleCheck = async () => ({ rows: [{ bypasses: true }] });

    await expect(withContext({}, () => querier.run(ping))).rejects.toThrow('lets past row-level security');
    await expect(withContext({ role: undefined }, () => querier.run(ping))).rejects.toThrow(
      'lets past row-level security',
    );
    await expect(withContext({}, () => Array.fromAsync(querier.findManyStream(HydratedParent, {})))).rejects.toThrow(
      'lets past row-level security',
    );
    await expect(querier.run(ping)).resolves.toBeDefined();
  });

  it('should bind nothing again for a statement under the context its transaction holds', async () => {
    const querier = new NativeSqlQuerier();

    await querier.transaction(async () => {
      await withContext({ orgId: 1 }, () => querier.run(ping));
      await querier.run(ping);
      await querier.run(ping);
    });

    expect(querier.bindings).toEqual([
      ['SELECT set_config($1, $2, true)', ['uql.orgId', '1']],
      ['SELECT set_config($1, $2, true)', ['uql.orgId', '']],
    ]);
  });

  it('should bind the context of a stream in its transaction, and refuse one outside any', async () => {
    const querier = new NativeSqlQuerier();
    const stream = (from: NativeSqlQuerier) =>
      withContext({ orgId: 1 }, () => Array.fromAsync(from.findManyStream(HydratedParent, {})));

    await expect(stream(new NativeSqlQuerier())).rejects.toThrow(
      'a stream binding its context for the policies needs an open transaction on PostgreSQL',
    );
    await querier.transaction(() => stream(querier));

    expect(querier.bindings).toHaveLength(1);
  });

  it('should stream under no context outside a transaction, there being nothing to bind', async () => {
    const querier = new NativeSqlQuerier();

    const rows = await Array.fromAsync(querier.findManyStream(HydratedParent, {}));

    expect(rows).toEqual([]);
  });
});
