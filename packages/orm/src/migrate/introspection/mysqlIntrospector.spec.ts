import { describe, expect, it } from 'vitest';
import { MySqlDialect } from '../../mysql/mysqlDialect.js';
import { createMockQuerier, createMockQuerierPool } from '../../test/index.js';
import type { TableRowReader } from './abstractSqlSchemaIntrospector.js';
import { MysqlSchemaIntrospector } from './mysqlIntrospector.js';

/** A key part the catalogue reports with neither a column nor an expression text: it reads as an empty expression. */
describe('MysqlSchemaIntrospector defensive reads', () => {
  class Probe extends MysqlSchemaIntrospector {
    readIndexes(read: TableRowReader, table: string) {
      return this.getIndexes(read, table);
    }
  }
  const probe = new Probe(createMockQuerierPool(new MySqlDialect(), async () => createMockQuerier()));

  it('should read a key part with no column and no expression as an empty expression', async () => {
    const read = async () =>
      [{ index_name: 'ix', column_name: null, expression: null, is_unique: 0, method: 'BTREE' }] as never;

    expect(await probe.readIndexes(read, 't')).toEqual([{ name: 'ix', entries: [{ expression: '' }], unique: false }]);
  });
});
