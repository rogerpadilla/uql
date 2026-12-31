import { PG_FEATURES } from '../dialect/pgLikeSqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import type { SqlDialectFeatures } from '../type/index.js';

/** Postgres as PGlite runs it, one session shared by every querier. */
export class PgliteDialect extends PostgresDialect {
  /** Every querier shares the one session, which an advisory lock it already holds never makes wait. */
  override readonly features: SqlDialectFeatures = { ...PG_FEATURES, namedLocks: 'journal' };
}
