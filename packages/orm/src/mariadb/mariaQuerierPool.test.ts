import { describe, expect, it, onTestFinished } from 'vitest';
import { SqlQuerierPoolIt } from '../querier/abstractSqlQuerierPool-test.js';
import { createSpec, mariadbConnection } from '../test/index.js';
import { MariadbQuerierPool } from './mariadbQuerierPool.js';

createSpec(new SqlQuerierPoolIt(() => new MariadbQuerierPool({ ...mariadbConnection(), trace: true })));

describe('MariadbQuerierPool', () => {
  /** The primary's own `mariadb` pool, which a caller reaches for what the querier does not wrap. */
  it('should expose the primary driver pool', async () => {
    const pool = new MariadbQuerierPool(mariadbConnection(), { logger: false });
    onTestFinished(() => pool.end());

    const rows = await pool.pool.query('SELECT 1 AS one');

    expect(rows).toEqual([{ one: 1 }]);
  });
});
