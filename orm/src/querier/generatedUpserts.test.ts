// The same generated upserts on every engine, through its own statement and through a read then writes, each leaving and
// answering what SQLite's statement does. See `generatedReads.test.ts` for `UQL_SEED`.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongodbQuerierPool } from '../mongodb/mongodbQuerierPool.js';
import { withDeleted } from '../query/filters.js';
import { NodeSqliteQuerierPool } from '../sqlite/nodeSqliteQuerierPool.js';
import { GenPart, GenStock, QueryGenerator, STOCKED } from '../test/generatedQueries.js';
import { mongoUri, provisioningTimeout } from '../test/index.js';
import { sqlPools, syncedPool } from '../test/sqlPools.js';
import type { UniversalQuerier } from '../type/index.js';

const SEED = Number(process.env['UQL_SEED'] ?? 1);
const UPSERTS = Number(process.env['UQL_UPSERTS'] ?? 60);
const ENTITIES = [GenStock, GenPart];
const COLUMNS = { id: true, code: true, title: true, amount: true, made: true, edited: true, deletedAt: true } as const;

type Upsert = ReturnType<QueryGenerator['upsert']>;

/** What `upsert` answers and leaves, starting from the same rows, `parts` given to make it read first. */
async function outcome(querier: UniversalQuerier, { query, rows }: Upsert, parts?: []): Promise<object> {
  await querier.deleteMany(GenStock, {}, { hardDelete: true, unfiltered: true, filters: false });
  await querier.insertMany(GenStock, STOCKED);
  const payload = rows.map((row) => ({ ...row, parts })) as InstanceType<typeof GenStock>[];
  const answered = await querier.upsertMany(GenStock, query, payload, { returning: COLUMNS });
  const stored = await querier.findMany(
    GenStock,
    { $select: COLUMNS, $sort: { code: 1 } },
    withDeleted({ filters: { titled: false } }),
  );
  return { answered, stored };
}

/** The upserts of the seed that `here`, given `parts`, answers or leaves otherwise than `sqlite`. */
async function differences(sqlite: UniversalQuerier, here: UniversalQuerier, parts?: []): Promise<object[]> {
  const generate = new QueryGenerator(SEED);
  const different: object[] = [];
  for (let at = 0; at < UPSERTS; at++) {
    const upsert = generate.upsert();
    const outcomes = {
      sqlite: await outcome(sqlite, upsert),
      here: await outcome(here, upsert, parts).catch((error: Error) => ({ refused: error.message })),
    };
    if (JSON.stringify(outcomes.here) !== JSON.stringify(outcomes.sqlite)) {
      different.push({ upsert, ...outcomes });
    }
  }
  return different;
}

function suite(pool: () => UniversalQuerier) {
  const expected = syncedPool(() => new NodeSqliteQuerierPool(':memory:'), ENTITIES);

  it.each([
    ['its own statement', undefined],
    ['a read then writes', [] as []],
  ])(
    'should upsert by %s as SQLite does',
    async (_route, parts) => {
      expect(await differences(expected(), pool(), parts)).toEqual([]);
    },
    provisioningTimeout,
  );
}

describe.each(sqlPools('test_generated_upsert'))('generated upserts on %s', (_engine, connect) => {
  suite(syncedPool(connect, ENTITIES));
});

describe('generated upserts on MongoDB', () => {
  const pool = new MongodbQuerierPool(mongoUri('uql_generated_upsert'));
  beforeAll(() => pool.withQuerier((querier) => querier.db.dropDatabase()), provisioningTimeout);
  afterAll(() => pool.end());
  suite(() => pool);
});
