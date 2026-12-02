import { expect, it } from 'vitest';
import { getMeta } from '../entity/index.js';
import { Reading, Tax, User } from '../test/index.js';
import type { QueryWhere } from '../type/index.js';
import { memberRefs, refs, sql } from '../util/sql.js';
import {
  fieldsRead,
  groupClauses,
  likePattern,
  likeLiteral,
  likeRegex,
  namesRows,
  sizeComparisons,
} from './operators.js';

class Row {
  id?: number;
  at?: Date | null;
}

// What a WHERE renders from: an `undefined` value, an empty operator map and a group none of whose
// clauses names a row all render nothing, and a write rendering nothing addresses the whole table.
it.each<{ where: QueryWhere<Row> | undefined; names: boolean }>([
  { where: undefined, names: false },
  { where: {}, names: false },
  { where: { id: {} }, names: false },
  { where: { $and: [] }, names: false },
  { where: { $not: [{}] }, names: false },
  { where: { $and: [{}, { $or: [] }] }, names: false },
  { where: { id: null }, names: true },
  { where: { id: 0 }, names: true },
  { where: { at: new Date(0) }, names: true },
  { where: { id: { $in: [] } }, names: true },
  { where: { $or: [{ id: 1 }, {}] }, names: true },
  { where: { $and: [sql`1 = 1`] }, names: true },
])('should read $where as naming rows: $names', ({ where, names }) => {
  expect(namesRows(where)).toBe(names);
});

it.each([
  { value: 'plain', pattern: 'plain' },
  { value: '50%_off', pattern: String.raw`50\%\_off` },
  { value: String.raw`a\b`, pattern: String.raw`a\\b` },
  { value: '[x]', pattern: String.raw`\[x]` },
])('should escape $value as a literal $like pattern', ({ value, pattern }) => {
  expect(likeLiteral(value)).toBe(pattern);
});

it.each([
  { pattern: 'abc', regex: String.raw`^abc\z` },
  { pattern: '%', regex: '' },
  { pattern: 'a%', regex: '^a' },
  { pattern: '%a', regex: String.raw`a\z` },
  { pattern: 'a_c', regex: String.raw`^a[\s\S]c\z` },
  { pattern: String.raw`a\%`, regex: String.raw`^a%\z` },
  { pattern: String.raw`a\\`, regex: String.raw`^a\\\z` },
  { pattern: 'a.(b)', regex: String.raw`^a\.\(b\)\z` },
])('should read the $like pattern $pattern as $regex', ({ pattern, regex }) => {
  expect(likeRegex(pattern)).toBe(regex);
});

it.each(['a\\', 'a\\\\\\'])(
  'should refuse the $like pattern %s, whose last escape has nothing to escape',
  (pattern) => {
    expect(() => likePattern(pattern)).toThrow(
      "a $like pattern cannot end in a '\\' with nothing after it to escape: write '\\\\' to match a backslash",
    );
  },
);

it.each(['a', String.raw`a\\`, String.raw`a\%`])('should pass the $like pattern %s as written', (pattern) => {
  expect(likePattern(pattern)).toBe(pattern);
});

it("should escape a $like pattern's own [, keeping an escaped one", () => {
  expect(likePattern(String.raw`a[b]\[%`)).toBe(String.raw`a\[b]\[%`);
});

it('should read a $size as the comparisons of a length, the same on every engine', () => {
  expect(sizeComparisons(2)).toEqual([['$eq', 2]]);
  expect(sizeComparisons({ $gte: 1, $lt: undefined, $between: [1, 3] })).toEqual([
    ['$gte', 1],
    ['$between', [1, 3]],
  ]);
  expect(() => sizeComparisons('2')).toThrow('$size expects a number or bounds, got string');
  expect(() => sizeComparisons({})).toThrow('$size needs at least one comparison');
  expect(() => sizeComparisons({ $like: 1 })).toThrow('unsupported $size comparison operator: $like');
});

// Read off the query: a JSON path is its column, a ref to the row its field, and what the query does not show unknown.
it('should name the fields a $where reads, or none where it reads what it does not show', () => {
  const reading = getMeta(Reading);
  const read = (where: QueryWhere<Reading>) => {
    const fields = fieldsRead(reading, where);
    return fields && [...fields];
  };
  expect(read({ 'doc.name': 'a', $or: [{ low: { $lt: refs(Reading).high } }, { $not: [{ open: true }] }] })).toEqual([
    'doc',
    'low',
    'high',
    'open',
  ]);
  expect(read({ name: { $in: [refs(Tax).name] } })).toEqual(['name']);
  // A definition's ref names no entity: it is the row's own.
  expect(read({ low: { $lt: memberRefs<Reading>().high } })).toEqual(['low', 'high']);
  expect(read({ $and: [sql`1 = 1`] })).toBeUndefined();
  expect(read({ name: sql`'a'` })).toBeUndefined();
  expect(read({ $exists: sql`SELECT 1` })).toBeUndefined();
  expect(fieldsRead(getMeta(Tax), { category: { name: 'a' } })).toBeUndefined();
  expect(fieldsRead(getMeta(User), {})).toEqual(new Set());
});

it('should read a group naming no clauses as none, and refuse one that is no list', () => {
  expect(groupClauses('$and', undefined)).toEqual([]);
  // @ts-expect-error a group holds a list of clauses
  expect(() => groupClauses('$or', { id: 1 })).toThrow('$or expects an array, got object');
});
