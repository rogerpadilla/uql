import type { WireCall } from '../http/index.js';

/** Numbers in `[0, 1)` drawn off `seed` (mulberry32), so a failing run repeats. */
export function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000;
  };
}

/** Names a `GuardedAuthor` or a `GuardedNote` answers to, and names no client may reach a hidden column by. */
const HONEST = {
  'guarded-author': ['id', 'name', 'name'],
  'guarded-note': ['id', 'title', 'authorId', 'tenantId'],
} as const;
const HOSTILE = [
  // The names a hidden column could be reached by weigh the most.
  ...Array.from({ length: 6 }, () => 'secret_code'),
  ...Array.from({ length: 3 }, () => 'SECRET_CODE'),
  'secret',
  'author.secret',
  'author.secret_code',
  'notes.title',
  'GuardedAuthor.secret_code',
  '_id',
  '$ROOT',
  'constructor',
  '__proto__',
  'secret_code"',
  'secret_code`',
  'bogus',
];
/** Projections naming no field a client may read, which a lenient read answers with every one. */
const HOSTILE_SELECTS = [
  [],
  ['secret'],
  null,
  {},
  { bogus: true },
  { id: false, name: false },
  { id: 0, name: 0, title: 0 },
];
const VALUES = ['abc', 'abc', 'xyz', 'ana', 'one', 'theirs', 'a', 0, true, null, {}, {}, { a: 1 }, ['abc'], []];
const OPERATORS = ['$eq', '$ne', '$gt', '$lte', '$startsWith', '$like', '$includes', '$in', '$nin', '$not', '$bogus'];
const RELATION = { 'guarded-author': 'notes', 'guarded-note': 'author' } as const;

type Path = keyof typeof HONEST;

/**
 * `count` reads of the guarded fixtures as a hostile client sends them, the same ones each run: honest keys among
 * hidden, misspelled and mistyped ones, at every depth. Each is ordered by its key last, so its rows come in one order.
 */
export function hostileCalls(count: number): WireCall[] {
  const random = randomOf(count);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const chance = (odds: number) => random() < odds;
  const keyOf = (path: Path) => (chance(0.35) ? pick(HOSTILE) : pick<string>(HONEST[path]));
  const other = (path: Path): Path => (path === 'guarded-author' ? 'guarded-note' : 'guarded-author');

  const condition = (): unknown => (chance(0.4) ? pick(VALUES) : { [pick(OPERATORS)]: pick(VALUES) });
  const where = (path: Path, depth: number): object => {
    if (depth > 0 && chance(0.35)) {
      return { [pick(['$and', '$or', '$not', '$nor'])]: [where(path, depth - 1), where(path, depth - 1)] };
    }
    if (depth > 0 && chance(0.3)) {
      return { [RELATION[path]]: chance(0.2) ? { $size: pick([0, 1, 2]) } : where(other(path), depth - 1) };
    }
    return { [keyOf(path)]: condition() };
  };
  const select = (path: Path): unknown =>
    chance(0.4) ? pick(HOSTILE_SELECTS) : { [keyOf(path)]: pick([true, true, false, 0, 1]) };
  const sort = (path: Path, depth: number): object =>
    depth > 0 && path === 'guarded-note' && chance(0.3)
      ? { author: sort('guarded-author', 0) }
      : { [keyOf(path)]: pick([1, -1, 'asc', 'desc']) };
  const populate = (path: Path): object => ({
    [chance(0.15) ? pick(HOSTILE) : RELATION[path]]: chance(0.4)
      ? pick([true, 1, ['secret'], false])
      : {
          ...(chance(0.5) && { $select: select(other(path)) }),
          ...(chance(0.5) && { $where: where(other(path), 1) }),
          ...(path === 'guarded-author' && { $sort: { ...(chance(0.4) && sort('guarded-note', 0)), id: 1 } }),
        },
  });

  return Array.from({ length: count }, (): WireCall => {
    const path = pick<Path>(['guarded-author', 'guarded-note']);
    const filter = { ...(chance(0.7) && { $where: where(path, 2) }) };
    if (chance(0.1)) {
      return { entity: path, op: 'count', query: filter };
    }
    const query = {
      ...filter,
      ...(chance(0.35) && { $select: select(path) }),
      ...(chance(0.35) && { $populate: populate(path) }),
      ...(chance(0.1) && { $count: { [chance(0.3) ? pick(HOSTILE) : 'notes']: true } }),
      $sort: { ...(chance(0.5) && sort(path, 1)), id: 1 },
      ...(chance(0.3) && { $limit: pick([1, 2]) }),
    };
    return { entity: path, op: pick(['findMany', 'findMany', 'findOne', 'findManyAndCount']), query };
  });
}
