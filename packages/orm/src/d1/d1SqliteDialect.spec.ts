import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { DECODERS } from '../dialect/hydrateColumn.js';
import { Entity, f, Field, getEntities } from '../entity/index.js';
import { SqlSchemaGenerator } from '../migrate/schemaGenerator.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { SqliteQuerier } from '../sqlite/sqliteQuerier.js';
import { Item, ItemTag, Tag, Tax, VectorDoc, VectorItem } from '../test/index.js';
import type { Json } from '../type/index.js';
import { D1SqliteDialect } from './d1SqliteDialect.js';

/** A document with open keys, so one update can touch more of them than a D1 call takes. */
@Entity()
class Preferences {
  @Field(f.string().id())
  id?: string;

  @Field(f.json().nullable())
  values?: Json<Record<string, number>> | null;

  @Field(f.json().nullable())
  lists?: Json<Record<string, number[]>> | null;
}

const dialect = new D1SqliteDialect();
/** A statement naming parents and children binds two full lists, and its filters' values beside them. */
it('should leave room beside two key lists in the bind budget', () => {
  expect(2 * dialect.keyListCapacity(1)).toBeLessThan(dialect.maxBindValues - 10);
});

const keys = Array.from({ length: 40 }, (_, at) => `k${at}`);
const wide = Object.fromEntries(keys.slice(0, 20).map((key, at) => [key, at]));

/** The most arguments any function call in `sql` takes, counted at the call's own depth, outside literals. */
function mostCallArgs(sql: string): number {
  const open: number[] = [];
  let most = 0;
  let quoted = false;
  for (let at = 0; at < sql.length; at++) {
    const char = sql[at];
    if (char === "'") {
      quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (char === '(') {
      open.push(/\w/.test(sql[at - 1] ?? '') ? 1 : 0);
    } else if (char === ')') {
      most = Math.max(most, open.pop() ?? 0);
    } else if (char === ',' && open.at(-1)) {
      open[open.length - 1]++;
    }
  }
  return most;
}

/** D1 caps a function call at 32 arguments, which a wide object or JSON update would pass in one call. */
describe('D1SqliteDialect', () => {
  /** An item and the tax it joins, read as a to-many: 44 arguments in one `json_object`. */
  it('should keep each call of a wide relation read within 32 arguments', () => {
    const ctx = dialect.createContext();
    dialect.find(ctx, Tag, { $populate: { items: { $populate: { tax: true } } } });

    expect(mostCallArgs(ctx.sql)).toBeLessThanOrEqual(32);
  });

  it('should keep each call of a wide JSON update within 32 arguments', () => {
    const ctx = dialect.createContext();
    const lists = Object.fromEntries(keys.slice(0, 20).map((key) => [key, 1]));
    dialect.update(
      ctx,
      Preferences,
      { $where: { id: 'p' } },
      { values: { $set: wide, $unset: keys.slice(20) }, lists: { $push: lists } },
    );

    expect(mostCallArgs(ctx.sql)).toBeLessThanOrEqual(32);
  });

  /** The split calls read and write what one call would, on a real SQLite. */
  it('should read and update through the split calls', async () => {
    const db = new BetterSqlite3(':memory:');
    for (const sql of new SqlSchemaGenerator(new SqliteDialect()).generateCreateSchema(getEntities())) {
      db.exec(sql);
    }
    const d1 = new SqliteQuerier(db, dialect);
    const taxId = await d1.insertOne(Tax, { name: 'VAT', percentage: 16 });
    const itemId = await d1.insertOne(Item, { name: 'pen', taxId });
    const tagId = await d1.insertOne(Tag, { name: 'office' });
    await d1.insertOne(ItemTag, { itemId, tagId });
    await d1.insertOne(Preferences, { id: 'p', values: {} });

    await d1.updateOneById(Preferences, 'p', { values: { $set: wide } });
    await d1.updateOneById(Preferences, 'p', { values: { $unset: keys.slice(2) } });
    const [tag] = await d1.findMany(Tag, { $where: { id: tagId }, $populate: { items: { $populate: { tax: true } } } });

    expect(tag.items).toMatchObject([{ id: itemId, name: 'pen', tax: { id: taxId, name: 'VAT', percentage: 16 } }]);
    expect(await d1.findOneById(Preferences, 'p', { $select: { values: true } })).toEqual({ values: { k0: 0, k1: 1 } });
    db.close();
  });
});

/** D1 answers a BLOB as an array of its byte values, which a read would take for the vector itself. */
describe('D1 vectors', () => {
  it('should write a vector as its text', () => {
    const ctx = dialect.createContext();
    dialect.insert(ctx, VectorItem, { vec: [1, 2, 3] });
    expect(ctx.values).toEqual(['[1,2,3]']);
  });

  it('should read a vector back from its text', () => {
    const terms = dialect.selectTerms(dialect.createContext(), VectorItem, undefined);
    expect(terms.find(({ key }) => key === 'vec')?.decode).toBe(DECODERS.vector);
  });

  /** Its text crosses JSON as it is, rather than as hex bytes. */
  it('should read a populated vector as its text', () => {
    const ctx = dialect.createContext();
    dialect.find(ctx, VectorDoc, { $select: { id: true }, $populate: { chunks: { $select: { vec: true } } } });
    expect(ctx.sql).toBe(
      "SELECT `VectorDoc`.`id`, (SELECT json_group_array(json_object('vec', `chunks`.`vec`)) FROM (SELECT `chunks`.`vec`" +
        ' FROM `VectorChunk` `chunks` WHERE `chunks`.`vectorDocId` = `VectorDoc`.`id`) `chunks`) `chunks` FROM `VectorDoc`',
    );
  });
});
