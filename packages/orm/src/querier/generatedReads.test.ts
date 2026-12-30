// The same generated reads on every engine, each answering what SQLite answers. A seed is one run's queries: set
// `UQL_SEED` to try others, and `UQL_READS` for how many of each kind.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongodbQuerierPool } from '../mongodb/mongodbQuerierPool.js';
import { NodeSqliteQuerierPool } from '../sqlite/nodeSqliteQuerierPool.js';
import {
  GenAuthor,
  GenBook,
  GenPlacing,
  generatedRows,
  GenReview,
  GenShelf,
  QueryGenerator,
} from '../test/generatedQueries.js';
import { mongoUri, provisioningTimeout } from '../test/index.js';
import { sqlPools, syncedPool } from '../test/sqlPools.js';
import type { UniversalQuerier } from '../type/index.js';
import { byCodeUnit, isRecord, omitKeys } from '../util/object.util.js';

const SEED = Number(process.env['UQL_SEED'] ?? 1);
const READS = Number(process.env['UQL_READS'] ?? 150);
const ENTITIES = [GenAuthor, GenBook, GenReview, GenShelf, GenPlacing];

type Read = (querier: UniversalQuerier, query: object) => Promise<unknown>;

const KINDS: readonly (readonly [string, (generate: QueryGenerator) => object, Read])[] = [
  ['books', (generate) => generate.book(), (querier, query) => querier.findManyAndCount(GenBook, query)],
  ['authors', (generate) => generate.author(), (querier, query) => querier.findManyAndCount(GenAuthor, query)],
  ['distinct rows', (generate) => generate.distinct(), (querier, query) => querier.findManyAndCount(GenBook, query)],
  [
    'groups',
    (generate) => generate.aggregate(),
    (querier, query) => querier.aggregate(GenBook, query as Parameters<UniversalQuerier['aggregate']>[1]),
  ],
];

async function seed(querier: UniversalQuerier): Promise<void> {
  const { authors, books, reviews, shelves, placings } = generatedRows();
  await querier.insertMany(GenAuthor, authors);
  await querier.insertMany(GenBook, books);
  await querier.insertMany(GenReview, reviews);
  await querier.insertMany(GenShelf, shelves);
  await querier.insertMany(GenPlacing, placings);
}

/** What `read` answers, an absent value being none: MongoDB leaves out what SQL answers as `null`. */
async function answerOf(read: Read, querier: UniversalQuerier, query: object): Promise<string> {
  try {
    return JSON.stringify(sorted(await read(querier, query)));
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The least queries `here` answers otherwise than `sqlite` does, one per shape: a cause shows once. */
async function differences(
  queries: readonly object[],
  sqlite: (query: object) => Promise<string>,
  here: (query: object) => Promise<string>,
): Promise<object[]> {
  const differs = async (query: object) => (await sqlite(query)) !== (await here(query));
  const different = new Map<string, object>();
  for (const query of queries) {
    if (await differs(query)) {
      const fewest = await least(query, differs);
      const answers = { sqlite: await sqlite(fewest), here: await here(fewest) };
      different.set(shapeOf(fewest), { query: JSON.stringify(fewest), ...answers });
    }
  }
  return [...different.values()];
}

/** `value` with each map's keys in one order and its nulls left out. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value).filter(([, held]) => held != null);
  return Object.fromEntries(entries.sort(([a], [b]) => byCodeUnit(a, b)).map(([key, held]) => [key, sorted(held)]));
}

/** The keys an answer's order rests on, without which two engines may order its ties apart. */
const ORDERING: readonly string[] = ['id', '$sort', '$distinct'];

/** The keys of `query` its order rests on: with no `id` to end in, distinct rows' columns and a group's whole `$sort`. */
function orderedBy(query: object): readonly string[] {
  return '$distinct' in query || '$group' in query ? [...ORDERING, '$select', '$group'] : ORDERING;
}

/** Each way of leaving one key of `value` out, at any depth, but the `fixed` ones and a map's last key. */
function* smaller(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) {
    for (const [index, element] of value.entries()) {
      for (const less of smaller(element)) {
        yield value.with(index, less);
      }
    }
  } else if (isRecord(value)) {
    const entries = Object.entries(value);
    const fixed = orderedBy(value);
    for (const [at, [key, held]] of entries.entries()) {
      if (!fixed.includes(key) && entries.length > 1) {
        yield omitKeys(value, [key]);
      }
      if (fixed === ORDERING || !fixed.includes(key)) {
        for (const less of smaller(held)) {
          yield Object.fromEntries(entries.with(at, [key, less]));
        }
      }
    }
  }
}

/** `query` with every part taken out that `differs` without: the least that still answers otherwise. */
async function least(query: object, differs: (query: object) => Promise<boolean>): Promise<object> {
  for (const candidate of smaller(query)) {
    if (await differs(candidate as object)) {
      return least(candidate as object, differs);
    }
  }
  return query;
}

/** The keys a query names, whatever they hold. */
function shapeOf(query: object): string {
  return JSON.stringify(query, (_key, value) => (isRecord(value) || Array.isArray(value) ? value : 0));
}

const reference = new NodeSqliteQuerierPool(':memory:');

/** The queries of one kind the seed makes. */
function queriesOf(next: (generate: QueryGenerator) => object): object[] {
  const generate = new QueryGenerator(SEED);
  return Array.from({ length: READS }, () => next(generate));
}

function suite(pool: () => UniversalQuerier) {
  const expected = syncedPool(() => reference, ENTITIES);
  beforeAll(async () => {
    await seed(expected());
    await seed(pool());
  }, provisioningTimeout);

  it(
    'should hold a condition alike in a read and in an aggregate',
    async () => {
      const matched: Read = async (querier, query) =>
        (await querier.findMany(GenBook, { $select: { id: true }, $where: query })).map((book) => book.id).sort();
      const tallied: Read = async (querier, $where) => {
        const $select = { n: { $count: '*', $where } } as const;
        const books = await querier.aggregate(GenBook, { $group: { id: true }, $select });
        return books.flatMap((book) => (book.n ? [book.id] : [])).sort();
      };
      const conditions = queriesOf((generate) => generate.condition());
      // A refusal is told apart by where it came from, so two are no agreement.
      const answers = (where: string, read: Read) => async (query: object) =>
        (await answerOf(read, pool(), query)).replace(/^refused/, `refused in ${where}`);
      expect(await differences(conditions, answers('a read', matched), answers('an aggregate', tallied))).toEqual([]);
    },
    provisioningTimeout,
  );

  it.each(KINDS)(
    'should answer %s as SQLite does',
    async (_kind, next, read) => {
      const answers = (querier: UniversalQuerier) => (query: object) => answerOf(read, querier, query);
      expect(await differences(queriesOf(next), answers(expected()), answers(pool()))).toEqual([]);
    },
    provisioningTimeout,
  );
}

/** One it refused would be compared by nothing: every engine refuses it alike, and says so in its own words. */
describe('generated reads on SQLite', () => {
  const pool = syncedPool(() => new NodeSqliteQuerierPool(':memory:'), ENTITIES);
  beforeAll(() => seed(pool()));

  it('should answer every condition', async () => {
    const read: Read = (querier, query) => querier.findMany(GenBook, { $where: query });
    const conditions = queriesOf((generate) => generate.condition());
    const answers = await Promise.all(conditions.map((query) => answerOf(read, pool(), query)));
    expect(answers.filter((answer) => answer.startsWith('refused'))).toEqual([]);
  });

  it.each(KINDS)('should answer every one of the %s', async (_kind, next, read) => {
    const queries = queriesOf(next);
    const answers = await Promise.all(queries.map((query) => answerOf(read, pool(), query)));
    expect(answers.filter((answer) => answer.startsWith('refused'))).toEqual([]);
  });
});

describe.each(sqlPools('test_generated', 'sqlite'))('generated reads on %s', (_engine, connect) => {
  suite(syncedPool(connect, ENTITIES));
});

describe('generated reads on MongoDB', () => {
  const pool = new MongodbQuerierPool(mongoUri('uql_generated'));
  beforeAll(() => pool.withQuerier((querier) => querier.db.dropDatabase()), provisioningTimeout);
  afterAll(() => pool.end());
  suite(() => pool);
});
