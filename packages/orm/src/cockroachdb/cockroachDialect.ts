import { AGGREGATE_VALUE_ALIAS } from '../dialect/aliases.js';
import { PG_FEATURES, PG_VECTOR_METRICS, PgLikeSqlDialect } from '../dialect/pgLikeSqlDialect.js';
import { getMeta } from '../entity/index.js';
import type { IndexType } from '../schema/types.js';
import type { QueryContext, SqlDialectFeatures, AbstractType } from '../type/index.js';

/** CockroachDB: the Postgres wire and SQL, with native vectors. */
export class CockroachDialect extends PgLikeSqlDialect {
  override readonly dialectName = 'cockroachdb';

  /** Bare: a policy takes no subquery here. */
  override contextRead(key: string, type: string): string {
    return this.settingRead(key, type);
  }

  /** No `row_security_active` here: whether the role writing reads past row-level security, as the check asks. */
  override rowSecurityApplies(): string {
    return `NOT ${this.bypassesRowSecurity('current_user')}`;
  }

  /**
   * pgvector's but `l1`: `<+>` and `vector_l1_ops` answer "unimplemented: operator class ... is not
   * supported" (verified live on v26.4), tracked at https://github.com/cockroachdb/cockroach/issues/147839.
   * Re-check that issue before adding it.
   */
  override readonly vectorMetrics = new Map([...PG_VECTOR_METRICS].filter(([metric]) => metric !== 'l1'));

  /** Neither `regconfig` nor `WEBSEARCH_TO_TSQUERY` exist here (v26.4): the config goes as text, the search as plain words. */
  protected override readonly textConfigCast = '';
  protected override readonly textQueryFn = 'PLAINTO_TSQUERY';

  /** Its own beam for either type that builds its vector index; it refuses pgvector's `hnsw.ef_search`. */
  protected override readonly annSettings: ReadonlyMap<IndexType, string> = new Map<IndexType, string>([
    ['hnsw', 'vector_search_beam_size'],
    ['vector', 'vector_search_beam_size'],
  ]);

  /** Nulls sort lowest, whereas Postgres sorts them highest (verified on v26). */
  override readonly features: SqlDialectFeatures = {
    ...PG_FEATURES,
    nullsSortLowest: true,
    windowBesideRelations: false,
    distinctPlacesNulls: false,
    triggers: { ...PG_FEATURES.triggers, fires: 'eachRowIf', deferrable: false, transitionTables: false },
    namedLocks: 'journal',
    rowSecurity: { subqueries: false },
  };

  /**
   * Not Postgres' `pg_class.reltuples`, which CockroachDB answers `NULL` for even straight after an
   * `ANALYZE` (verified live on v26.4) - it keeps its optimizer's row counts in its own statistics
   * instead, and `SHOW STATISTICS` is how they are read. Bracketed so it can be selected from; the
   * newest row wins, and a table never analyzed has none at all, which reads as `0`.
   */
  override estimatedCount<E>(ctx: QueryContext, entity: AbstractType<E>): void {
    const table = this.escapedTableName(getMeta(entity));
    ctx.append(
      `SELECT row_count ${this.escapeId(AGGREGATE_VALUE_ALIAS, true)} FROM [SHOW STATISTICS FOR TABLE ${table}] ORDER BY created DESC LIMIT 1`,
    );
  }
}
