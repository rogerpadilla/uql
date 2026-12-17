import { describe, expect, it } from 'vitest';
import { SqliteDialect } from '../../sqlite/sqliteDialect.js';
import { createMockQuerier, createMockQuerierPool } from '../../test/index.js';
import type { TableRowReader } from './abstractSqlSchemaIntrospector.js';
import { generatedExpression, namedChecks, SqliteSchemaIntrospector } from './sqliteIntrospector.js';

/**
 * SQLite reports no generated column's expression, so it is read out of the `CREATE TABLE` it kept
 * verbatim - whichever of the forms it accepts the author wrote.
 */
describe('generatedExpression', () => {
  const ddl =
    'CREATE TABLE "t" (\n' +
    '  "id" INTEGER PRIMARY KEY,\n' +
    '  qty INTEGER NOT NULL,\n' +
    '  price DECIMAL(10, 2),\n' +
    '  "total" DECIMAL(10, 2) GENERATED ALWAYS AS ((qty * price) - 1) STORED,\n' +
    "  [label] TEXT AS ('a, b') STORED,\n" +
    '  CHECK (qty > 0)\n' +
    ')';

  it('should read the expression of a column declared GENERATED ALWAYS', () => {
    expect(generatedExpression(ddl, 'total')).toBe('(qty * price) - 1');
  });

  it('should read the short form, and keep a string holding a comma whole', () => {
    expect(generatedExpression(ddl, 'label')).toBe("'a, b'");
  });

  it('should skip a column whose type carries a comma', () => {
    expect(generatedExpression(ddl, 'price')).toBe(undefined);
  });

  it('should report nothing for a plain column', () => {
    expect(generatedExpression(ddl, 'qty')).toBe(undefined);
  });

  it('should report nothing for a column the statement does not declare', () => {
    expect(generatedExpression(ddl, 'missing')).toBe(undefined);
  });
});

/** SQLite keeps a check only in the `CREATE TABLE`, where uql names each, inline on a column it added or not. */
describe('namedChecks', () => {
  it('should read each named check, its expression to the parenthesis closing it', () => {
    const ddl =
      'CREATE TABLE `t` (\n' +
      "  `s` TEXT CONSTRAINT `_uql_t__s_1a2b3c` CHECK (`s` IN ('a)', 'b')),\n" +
      '  `n` INTEGER,\n' +
      '  CHECK (n > 0),\n' +
      '  CONSTRAINT "_uql_t__ck_4d5e6f" CHECK ((n * 2) < 10)\n' +
      ')';

    expect(namedChecks(ddl)).toEqual([
      { name: '_uql_t__s_1a2b3c', expression: "`s` IN ('a)', 'b')" },
      { name: '_uql_t__ck_4d5e6f', expression: '(n * 2) < 10' },
    ]);
  });
});

/** The catalogue reads a defensive shape: an expression entry whose text the statement keeps none of, and a table gone. */
describe('SqliteSchemaIntrospector defensive reads', () => {
  class Probe extends SqliteSchemaIntrospector {
    readIndexes(read: TableRowReader, table: string) {
      return this.getIndexes(read, table);
    }
    readChecks(read: TableRowReader, table: string) {
      return this.getChecks(read, table);
    }
  }
  const probe = new Probe(createMockQuerierPool(new SqliteDialect(), async () => createMockQuerier()));
  const readerOf = (responses: readonly unknown[][]) => {
    let at = 0;
    return async () => responses[at++] as never;
  };

  it('should read an expression entry whose text the CREATE INDEX keeps none of as empty', async () => {
    const read = readerOf([
      [{ seq: 0, name: 'ix', unique: 0, origin: 'c', partial: 0 }],
      [{ kind: 'table', name: 't', sql: 'CREATE TABLE t (a)' }],
      [{ name: null }],
    ]);

    expect(await probe.readIndexes(read, 't')).toEqual([{ name: 'ix', entries: [{ expression: '' }], unique: false }]);
  });

  it('should read no check of a table whose definition is gone', async () => {
    expect(await probe.readChecks(readerOf([[]]), 't')).toEqual([]);
  });
});
