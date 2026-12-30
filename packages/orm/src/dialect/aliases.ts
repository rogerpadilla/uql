import type { RelationAggregateSpec } from '../type/index.js';

// Every identifier UQL invents, `_uql`-prefixed to stay off a user's own, collected in one place:
// the ends writing and reading one sit in different modules, and a drift between them fails silently.

/**
 * What every schema object uql creates is named from, so a hand-written trigger or function is never
 * offered for dropping: ownership is the name, since no engine records who created one.
 */
export const OWNED_PREFIX = '_uql';

/** The column a paged read carries its own unpaged total in, from `COUNT(*) OVER ()`. */
export const TOTAL_ALIAS = `${OWNED_PREFIX}_total`;

/**
 * The derived table a statement wraps the rows it counts or aggregates in: a page, a `$distinct` set, or
 * rows computing an inlined field an aggregate names. MySQL requires the alias.
 */
export const ROWS_ALIAS = `${OWNED_PREFIX}_rows`;

/** The rows of a view's query, which a naming strategy's projection renames under the view's column names. */
export const VIEW_ROWS_ALIAS = `${OWNED_PREFIX}_view`;

/** The derived table a capped relation aggregate reads: the page is taken first, then aggregated over. */
export const AGGREGATE_PAGE_ALIAS = `${OWNED_PREFIX}_page`;

/**
 * The one value a statement that aggregates answers under: a `COUNT(*)` or an estimate, the column a
 * capped page carries out for the aggregate wrapping it, and the field a MongoDB `$group` or `$count`
 * leaves its result in. One name, since both ends of each are written and read here.
 */
export const AGGREGATE_VALUE_ALIAS = `${OWNED_PREFIX}_value`;

/** A stored aggregate's trigger, once per statement: each row's change, and each parent's sum of them, by key. */
export const AGGREGATE_CHANGE_ALIAS = `${OWNED_PREFIX}_change`;
export const AGGREGATE_DELTA_ALIAS = `${OWNED_PREFIX}_delta`;
export const aggregateDeltaKey = (position: number): string => `${OWNED_PREFIX}_k${position}`;

/** Beside each MongoDB `$sum`, how many values it read: `$sum` answers 0 over none, where SQL answers null. */
export const SUM_COUNT_ALIAS = `${OWNED_PREFIX}_count`;

/** The row a Postgres relation aggregates whole: a LATERAL projection of the columns it answers under. */
export const RELATION_ROW_ALIAS = `${OWNED_PREFIX}_row`;

/** The alias an exploded JSON array element is read through, `_uql_elem_2` and on where one nests in another. */
export const JSON_ELEM_ALIAS = `${OWNED_PREFIX}_elem`;

/** The alias a `$pull` reads its surviving elements through, kept distinct from {@link JSON_ELEM_ALIAS}. */
export const JSON_PULL_ALIAS = `${OWNED_PREFIX}_pull`;

/** The key a JSON write aims at where it writes nothing, there being none by that name, nor any key in an array. */
export const JSON_SKIP_KEY = `${OWNED_PREFIX}_skip`;

/** What a savepoint the querier names is called, its depth appended. */
export const SAVEPOINT_PREFIX = `${OWNED_PREFIX}_sp`;

/** The cursor a stream declares. Suffixed per call, so two streams on one connection cannot collide. */
export const CURSOR_ALIAS = `${OWNED_PREFIX}_cursor`;

/** The column reading a key's SQL default ahead of the insert writing it, where an engine reports only a generated key. */
export const KEY_DEFAULT_ALIAS = `${OWNED_PREFIX}_key_default`;

/** The SQL Server table variable an `OUTPUT` fills. */
export const OUTPUT_TABLE = `@${OWNED_PREFIX}_output`;

/** What SQL Server's report of a write's rows reads {@link OUTPUT_TABLE} as, the table its fields are projected off. */
export const OUTPUT_ALIAS = `${OWNED_PREFIX}_output`;

/**
 * The one field of a document a MongoDB pipeline keeps its own values under, whatever computes them: a caller is
 * answered none of them by the read taking it out, or projecting without it. See architecture/query-terms.md.
 */
export const TEMP_FIELD = `${OWNED_PREFIX}_temp`;

/** What a value under {@link TEMP_FIELD} is for. */
type TempKind = 'cond' | 'field' | 'sort' | 'count' | 'rel' | 'join' | 'key' | 'nulls' | 'score';

/**
 * The path of a value a MongoDB pipeline computes for itself, by what it is for and what it reads, so its writer and
 * its reader name one field. A dot becomes `_o` and an underscore `__`: `a.b` and `a_b` never share one.
 */
export function tempField(kind: TempKind, name: string | number): string {
  const escaped = String(name).replace(/[._]/g, (char) => (char === '.' ? '_o' : '__'));
  return `${TEMP_FIELD}.${kind}_${escaped}`;
}

/** Where a MongoDB `$sort` by `$text` reads `textScore` where it projects none. */
export const TEXT_SCORE_ALIAS = tempField('score', 'text');

/** A row's distance from the vector its `$sort` ranks by, where it projects none. */
export const NEAREST_DISTANCE_ALIAS = tempField('score', 'nearest');

/** Prefix for the field a MongoDB lookup puts a relation's rows on where a stored field has the relation's name. */
export const REL_FIELD_PREFIX = `${OWNED_PREFIX}_joined_`;

/** The field a ManyToMany lookup nests its target match under, inside the junction's own pipeline. */
export const REL_NESTED_KEY = `${OWNED_PREFIX}_target`;

/** The variable a MongoDB lookup into a view's rows passes its key in: a variable cannot start with `_`. */
export const LOOKUP_KEY_VAR = 'uql_key';

/**
 * The alias MySQL's upsert gives the row being inserted, so its `ON DUPLICATE KEY UPDATE`
 * assignments read `_uql_new.col` instead of the deprecated `VALUES(col)`. MariaDB has no such
 * syntax and reads `VALUE(col)`.
 */
export const UPSERT_NEW_ROW_ALIAS = `${OWNED_PREFIX}_new`;

/** The row source a `MERGE` upsert reads its incoming values from, on SQL Server and Oracle. */
export const UPSERT_SOURCE_ALIAS = `${OWNED_PREFIX}_src`;

/**
 * Where a `$sort` by a relation's aggregate - its size, or its nearest row - parks the value until the
 * ordering has run. A function, so the `$sort` that names the field and the stage that produces it cannot
 * spell it differently - MongoDB ranks a field that is not there as all-equal, so a drift would go unnoticed.
 */
export function sortAggregateField({ op, relation, field }: RelationAggregateSpec): string {
  return tempField('sort', `${op.slice(1)}.${relation}${field ? `.${field}` : ''}`);
}

/**
 * The column a relation's rows carry one sort term out in, beside the columns they answer under, for
 * the aggregate reading them to order by: `_uql_sort_createdAt`.
 */
export function relationSortColumn(path: string): string {
  return `${OWNED_PREFIX}_sort_${path}`;
}
