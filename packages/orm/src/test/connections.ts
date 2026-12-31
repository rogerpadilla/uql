/**
 * The databases `docker-compose.yml` serves. Functions, so no two pools share one options object; each
 * takes the database, the shared one unless a file changing the schema names its own (AGENTS.md).
 */
export const postgresConnection = (database = 'test') => ({
  host: '0.0.0.0',
  port: 5442,
  user: 'test',
  password: 'test',
  database,
});

/** Postgres with `pg_search` and without pgvector. */
export const paradedbConnection = () => ({ ...postgresConnection(), port: 5452 });

const COCKROACH_PORT = 26257;

/** Where the CockroachDB container answers: set `UQL_COCKROACH_HOST` where something else holds the port on `0.0.0.0`. */
const cockroachHost = process.env['UQL_COCKROACH_HOST'] ?? '0.0.0.0';

/** The host as a connection string writes it, an IPv6 address bracketed. */
export const cockroachAddress = `${cockroachHost.includes(':') ? `[${cockroachHost}]` : cockroachHost}:${COCKROACH_PORT}`;

export const cockroachConnection = (database = 'defaultdb') => ({
  host: cockroachHost,
  port: COCKROACH_PORT,
  user: 'root',
  database,
});

/** `allowPublicKeyRetrieval`, which mysql2 now refuses by default: MySQL 8's login asks for the key, over no TLS here. */
export const mysqlConnection = (database = 'test') => ({
  host: '0.0.0.0',
  port: 3316,
  user: 'test',
  password: 'test',
  database,
  allowPublicKeyRetrieval: true,
});

export const mariadbConnection = (database = 'test') => ({
  host: '0.0.0.0',
  port: 3326,
  user: 'test',
  password: 'test',
  database,
  connectionLimit: 5,
});

export const mssqlConnection = (database = 'test') => ({
  server: 'localhost',
  port: 1434,
  user: 'sa',
  password: 'test!Test',
  database,
  options: { trustServerCertificate: true, encrypt: false },
});

/** The libSQL servers, one per suite reaching them, as Turso Cloud and a self-hosted sqld are reached. */
export const libsqlServerUrl = 'http://127.0.0.1:8090';
export const tursoServerUrl = 'http://127.0.0.1:8091';

/** `directConnection`, since the one-node replica set names a host only the container resolves. */
export const mongoUri = (database: string) => `mongodb://127.0.0.1:27027/${database}?directConnection=true`;
