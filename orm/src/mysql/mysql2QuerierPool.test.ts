import { describe, expect, it, onTestFinished } from 'vitest';
import { SqlQuerierPoolIt } from '../querier/abstractSqlQuerierPool-test.js';
import { createSpec, mysqlConnection } from '../test/index.js';
import { sql } from '../util/sql.js';
import { MySql2QuerierPool } from './mysql2QuerierPool.js';

createSpec(new SqlQuerierPoolIt(() => new MySql2QuerierPool(mysqlConnection())));

describe('MySql2QuerierPool', () => {
  /** The primary's own `mysql2` pool, which a caller reaches for what the querier does not wrap. */
  it('should expose the primary driver pool', async () => {
    const pool = new MySql2QuerierPool(mysqlConnection(), { logger: false });
    onTestFinished(() => pool.end());

    const [rows] = await pool.pool.query('SELECT 1 AS one');

    expect(rows).toEqual([{ one: 1 }]);
  });

  /** A rollback that fails leaves a session nothing here can name, so the connection is dropped, not reused. */
  it('should drop a connection whose rollback failed at release, and serve on a new one', async () => {
    const pool = new MySql2QuerierPool({ ...mysqlConnection(), connectionLimit: 1 }, { logger: false });
    onTestFinished(() => pool.end());
    const querier = await pool.getQuerier();
    const [{ id }] = await querier.all<{ id: number }>`SELECT CONNECTION_ID() AS id`;

    await querier.beginTransaction();
    await expect(querier.all(sql.text(`KILL ${id}`))).rejects.toThrow();
    await querier.release();

    const [next] = await pool.all<{ id: number; tz: string }>`SELECT CONNECTION_ID() AS id, @@session.time_zone AS tz`;
    expect(next.id).not.toBe(id);
    expect(next.tz).toBe('+00:00');
  });
});
