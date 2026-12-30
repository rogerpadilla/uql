import { describe, expect, it } from 'vitest';
import { defineEntity, f, getMeta } from '../entity/index.js';
import { Item, MeasureUnit } from '../test/index.js';
import type { QueryPopulate } from '../type/index.js';
import { countedRead, dropsRows, resolveQueryJoins } from './queryJoins.js';

/** Only a `$required` join changes how many parents a read returns; any other only widens them. */
it('should tell a read dropping the parents a join has no match for', () => {
  const meta = getMeta(Item);

  expect(dropsRows(meta, { $populate: { tax: true, measureUnit: true } })).toBe(false);
  expect(dropsRows(meta, { $populate: { tax: true, measureUnit: { $required: true } } })).toBe(true);
});

/** A match its own join drops for want of one is no match, so the relation over a `$required` one is required too. */
it('should require the relation a $required one hangs off', () => {
  const joins = (populate: QueryPopulate<Item>) =>
    [...resolveQueryJoins(getMeta(Item), { $populate: populate }).values()].map(({ path, required }) => [
      path,
      required,
    ]);

  expect(joins({ measureUnit: { $populate: { category: { $required: true } } }, tax: true })).toEqual([
    ['measureUnit', true],
    ['measureUnit.category', true],
    ['tax', false],
  ]);
});

describe('countedRead', () => {
  it('should read the keys of the rows a filter and the $required relations keep, and nothing else', () => {
    expect(
      countedRead(getMeta(MeasureUnit), {
        $select: { name: true },
        $where: { name: 'kg' },
        $populate: { category: { $required: true, $select: { name: true }, $populate: { measureUnits: true } } },
        $sort: { name: 1 },
        $limit: 1,
      }),
    ).toEqual({
      $select: { id: true },
      $where: { name: 'kg' },
      $populate: { category: { $required: true, $select: { id: true } } },
    });
  });

  it('should read an entity with no key as it stands', () => {
    const Gauge = defineEntity({ name: 'CountedGauge', readOnly: true, fields: { level: f.number() } });

    expect(countedRead(getMeta(Gauge), { $where: { level: 1 } })).toEqual({ $where: { level: 1 } });
  });
});
