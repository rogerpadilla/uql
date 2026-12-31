import { AGGREGATE_VALUE_ALIAS } from '../dialect/aliases.js';
import { PG_SQL_VALUES, PgLikeSqlDialect } from '../dialect/pgLikeSqlDialect.js';
import { toSparsevecLiteral } from '../dialect/vectorLiteral.js';
import { getMeta } from '../entity/index.js';
import {
  type AbstractType,
  type FieldOptions,
  type QueryContext,
  QuerySql,
  type SqlDialectName,
  type SqlValues,
} from '../type/index.js';
import { constantSql } from '../util/sql.js';

/** Whether a field's column is a `sparsevec`, named or written out as SQL, `public.sparsevec(3)`. */
function isSparsevec(field: FieldOptions | undefined): boolean {
  const type = field?.columnType ?? field?.type;
  const name = type instanceof QuerySql ? constantSql(type) : type;
  return typeof name === 'string' && /\bsparsevec\b/i.test(name);
}

/** PostgreSQL, under every driver: `pg`, Neon, PGlite, `bun:sql`. Adds pgvector. */
export class PostgresDialect extends PgLikeSqlDialect {
  override readonly dialectName: SqlDialectName = 'postgres';

  override readonly vectorExtension: string | undefined = 'vector';

  /** `uuidv7()` is Postgres 18+; an older server refuses it itself. */
  override readonly sqlValues: SqlValues = { ...PG_SQL_VALUES, uuidv7: 'uuidv7()' };

  /** pgvector's `sparsevec` refuses the dense literal every other vector type takes. */
  protected override appendVectorValue(ctx: QueryContext, value: readonly unknown[], field?: FieldOptions): void {
    if (isSparsevec(field)) {
      ctx.addValue(toSparsevecLiteral(value));
      return;
    }
    super.appendVectorValue(ctx, value, field);
  }

  /**
   * `to_regclass` rather than a `::regclass` cast: it answers `NULL` for a table that does not exist
   * (mid-migration, say) where the cast throws. `GREATEST` because a table nothing has analyzed yet
   * carries `reltuples = -1`, Postgres' "no statistic" (not `NULL`, and not `0`) since PG 14 - handed
   * back raw it would read as a negative row count.
   */
  override estimatedCount<E>(ctx: QueryContext, entity: AbstractType<E>): void {
    ctx.append(
      `SELECT GREATEST(reltuples, 0)::bigint ${this.escapeId(AGGREGATE_VALUE_ALIAS, true)} FROM pg_class WHERE oid = to_regclass(`,
    );
    ctx.addValue(this.escapedTableName(getMeta(entity)));
    ctx.append(')');
  }
}
