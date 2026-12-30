import type {
  FieldKey,
  FieldKeyOf,
  JsonFieldPaths,
  JsonFieldPathValue,
  RelationKey,
  RelationTarget,
} from './entity.js';
import type { QuerySelect } from './query.js';
import type { QuerySql, SqlFor } from './querySql.js';
import type {
  ArrayElement,
  AtLeastOne,
  ExpandScalar,
  HoldsArray,
  IsJson,
  MergedMembers,
  QueryComparableScalar,
  Scalar,
} from './utility.js';
import type { QueryVectorQuery } from './vector.js';

/**
 * options for full-text-search operator.
 */
export type QueryTextSearchOptions<E> = {
  /**
   * text to search for.
   */
  $value: string;
  /**
   * the string fields to search, `{ title: true, body: true }`, in the order a MySQL `FULLTEXT` index lists them.
   */
  $fields?: QuerySelect<E, FieldKeyOf<E, string>>;
  /**
   * The language the search is parsed in (e.g. `'english'`, or `'simple'` for no stemming), else that of
   * the fulltext index over its fields: the Postgres family's text-search config, MongoDB's `$language`.
   * MySQL and SQLite parse by their index alone.
   */
  $config?: string;
};

/**
 * A filter by fields, JSON paths (typed by their payload) and relations, one mapped type over the
 * entity's keys so each stays linked for rename. An object and nothing else, so a wrong value is
 * reported on its key: ids go through `{ id: 1 }` or the by-id methods.
 */
export type QueryWhere<E, Sql = QuerySql, K extends keyof E = FieldKey<E> | RelationKey<E>> = QueryWhereRootOperator<
  E,
  Sql
> &
  QueryWhereFields<E, Sql, K>;

/** The rows a write's predicate reads, as a trigger names them: `$old`, the row as found, and `$new`, as written. */
export type RowSide = '$old' | '$new';

/**
 * A predicate over a write's rows, grouped as any condition is: its `Fields` hold every row, `$old` the row as found
 * and `$new` the row as written alone, each a `Row`. A trigger's on an update, and a policy's.
 */
export type RowsWhere<Fields, Row, Sql = never> = Fields & {
  readonly [Op in QueryGroupOp]?: readonly (RowsWhere<Fields, Row, Sql> | Sql)[];
} & { readonly [S in RowSide]?: Row };

/** {@link QueryWhere}'s conditions on fields, JSON paths and relations, without its root operators. */
export type QueryWhereFields<E, Sql = QuerySql, K extends keyof E = FieldKey<E> | RelationKey<E>> = {
  [P in K]?: P extends FieldKey<E> ? QueryWhereFieldValue<E[P], Sql> : QueryWhereRelation<RelationTarget<E[P]>, Sql>;
} & ([JsonFieldPaths<E>] extends [never]
  ? unknown
  : { [P in JsonFieldPaths<E>]?: QueryWhereFieldValue<JsonFieldPathValue<E, P>, Sql> });

/**
 * Filter a to-many relation by its row count, and by nothing beside it: the target's keys and the root
 * operators are refused, as the engine refuses them at run time.
 * @example { users: { $size: 2 } }
 * @example { users: { $size: { $gte: 2 } } }
 */
export type QueryRelationSizeFilter<T = object> = { readonly $size: number | QuerySizeComparisonOps } & {
  readonly [K in (keyof T & string) | keyof QueryWhereRootOperator<object>]?: never;
};

/**
 * A relation key's filter: a where over the target's rows, or its row count, never both. A target keyed
 * by an index signature declares no keys to refuse, so there the run-time check alone answers a mix.
 */
export type QueryWhereRelation<T, Sql = QuerySql> = string extends keyof T
  ? QueryWhere<T, Sql> | QueryRelationSizeFilter
  : (QueryWhere<T, Sql> & { readonly $size?: never }) | QueryRelationSizeFilter<T>;

export type QueryWhereRootOperator<E, Sql = QuerySql> = {
  /**
   * joins query clauses with a logical `AND`, returns records that match all the clauses.
   */
  $and?: QueryWhereArray<E, Sql>;
  /**
   * joins query clauses with a logical `OR`, returns records that match any of the clauses.
   */
  $or?: QueryWhereArray<E, Sql>;
  /**
   * joins query clauses with a logical `AND`, returns records that do not match all the clauses.
   * @see {@link QueryWhereFieldOperatorMap.$not} for per-field negation.
   */
  $not?: QueryWhereArray<E, Sql>;
  /**
   * joins query clauses with a logical `OR`, returns records that do not match any of the clauses.
   */
  $nor?: QueryWhereArray<E, Sql>;
  /**
   * whether the specified fields match against a full-text search of the given string.
   */
  $text?: QueryTextSearchOptions<E>;
  /**
   * whether the record exists in the given sub-query.
   */
  $exists?: Sql;
  /**
   * whether the record does not exists in the given sub-query.
   */
  $nexists?: Sql;
};

/**
 * Per-field negation operators. `Pick`'s constraint ties this back to
 * {@link QueryWhereRootOperator} so a rename there breaks this union at compile time.
 */
export type QueryNegateOp = keyof Pick<QueryWhereRootOperator<unknown>, '$not' | '$nor'>;

/**
 * The root operators that join their clauses instead of negating them, tied back to
 * {@link QueryWhereRootOperator} on the same terms as {@link QueryNegateOp}.
 */
export type QueryJoinOp = keyof Pick<QueryWhereRootOperator<unknown>, '$and' | '$or'>;

/**
 * Every root operator whose value is a {@link QueryWhereArray} rather than a field condition: the
 * two that join their clauses and the two that negate the join.
 */
export type QueryGroupOp = QueryJoinOp | QueryNegateOp;

/**
 * Comparison operators accepted by `$size` for range queries: {@link QueryHavingOp} plus `$between`.
 * Strips `null` from picked operators since array size is always numeric.
 */
export type QuerySizeComparisonOps = {
  [K in QueryHavingOp | '$between']?: NonNullable<QueryWhereFieldOperatorMap<number, never>[K]>;
};

/**
 * Filter by distance to a vector, `{ $near: { $vector: v, $lt: 0.35 } }`: ordered bounds only, since a
 * distance is a float, and at least one, since none would filter nothing. Each clause names its own
 * `$vector`, and `$distance` falls back to the field's. `/http` input is untyped, so the dialect
 * checks it again at run time.
 */
export type QueryVectorNear = QueryVectorQuery &
  AtLeastOne<{ [K in QueryOrderedOp]: NonNullable<QueryWhereFieldOperatorMap<number, never>[K]> }>;

/**
 * What an operator compares a field of type `T` with: a value of it, or SQL holding one, a ref to another
 * column most often, `{ effectiveTo: { $gt: rate.effectiveFrom } }`. The wire's `never` keeps it a value.
 */
export type QueryOperand<T, Sql = QuerySql> = ExpandScalar<T> | SqlFor<Sql, T>;

export type QueryWhereFieldOperatorMap<T, Sql = QuerySql> = {
  /**
   * whether a value is equal to the given value.
   */
  $eq?: QueryOperand<T, Sql> | null;
  /**
   * whether a value is not equal to the given value.
   */
  $ne?: QueryOperand<T, Sql> | null;
  /**
   * negates the given comparison for a single field.
   * @see {@link QueryWhereRootOperator.$not} for root-level clause negation.
   */
  $not?: QueryWhereFieldValue<T, Sql>;
  /**
   * whether a value is less than the given value.
   */
  $lt?: QueryOperand<T, Sql>;
  /**
   * whether a value is less than or equal to the given value.
   */
  $lte?: QueryOperand<T, Sql>;
  /**
   * whether a value is greater than the given value.
   */
  $gt?: QueryOperand<T, Sql>;
  /**
   * whether a value is greater than or equal to the given value.
   */
  $gte?: QueryOperand<T, Sql>;
  /**
   * whether a value is between two values (inclusive). Shorthand for $gte + $lte.
   * @example { age: { $between: [18, 65] } }
   */
  $between?: readonly [QueryOperand<T, Sql>, QueryOperand<T, Sql>];
  /**
   * whether a string begins with the given text, taken literally (case sensitive).
   */
  $startsWith?: string;
  /**
   * whether a string begins with the given text, taken literally (case insensitive).
   */
  $istartsWith?: string;
  /**
   * whether a string ends with the given text, taken literally (case sensitive).
   */
  $endsWith?: string;
  /**
   * whether a string ends with the given text, taken literally (case insensitive).
   */
  $iendsWith?: string;
  /**
   * whether a string contains the given text, taken literally (case sensitive).
   */
  $includes?: string;
  /**
   * whether a string contains the given text, taken literally (case insensitive).
   */
  $iincludes?: string;
  /**
   * whether a whole string matches the given pattern, the same on every engine: `%` is any run of
   * characters, `_` any one, and `\` makes the next one literal; a last `\` with nothing after it to
   * escape, `'John\'`, is refused (case sensitive).
   */
  $like?: string;
  /**
   * whether a whole string matches the given pattern, as `$like` reads it (case insensitive).
   */
  $ilike?: string;
  /**
   * whether a string matches the given regular expression.
   */
  $regex?: string;
  /**
   * whether a value matches any of the given values.
   */
  $in?: readonly QueryOperand<T, Sql>[];
  /**
   * whether a value does not match any of the given values.
   */
  $nin?: readonly QueryOperand<T, Sql>[];
  /**
   * whether a value is null.
   * @example { deletedAt: { $isNull: true } }
   */
  $isNull?: boolean;
  /**
   * whether a value is not null.
   * @example { email: { $isNotNull: true } }
   */
  $isNotNull?: boolean;
  /**
   * whether an array contains all the specified values.
   * @example { tags: { $all: ['typescript', 'orm'] } }
   */
  $all?: unknown extends T
    ? readonly unknown[]
    : HoldsArray<T> extends true
      ? readonly ExpandScalar<ArrayElement<T>>[]
      : never;
  /** whether an array has the given length, or one in range: `{ roles: { $size: { $gte: 2 } } }`. */
  $size?: number | QuerySizeComparisonOps;
  /**
   * whether an array contains at least one element matching all specified conditions.
   * Each key of the element type maps to a value or an operator map for that key.
   * @example { addresses: { $elemMatch: { city: 'NYC', zip: '10001' } } }
   * @example { addresses: { $elemMatch: { city: { $like: 'New%' } } } }
   */
  $elemMatch?: unknown extends T
    ? QueryWhereElemMatch<unknown, Sql>
    : HoldsArray<T> extends true
      ? QueryWhereElemMatch<ArrayElement<T>, Sql>
      : never;
  /**
   * whether a vector is within a given distance of the query vector. `$sort` ranks by distance;
   * this filters by it, so "the closest ten" and "everything closer than 0.35" are separate asks.
   * @example { embedding: { $near: { $vector: queryVec, $lt: 0.35 } } }
   */
  $near?: QueryVectorNear;
};

/**
 * Element-level conditions for `$elemMatch`. Scalar elements take an operator map for the element
 * itself (`{ tags: { $elemMatch: { $startsWith: 'ad' } } }`); object elements map each key any of them
 * has to a field comparison. An untyped element (`unknown`) accepts any keys but still requires the
 * object-of-conditions shape (a bare scalar is rejected).
 */
export type QueryWhereElemMatch<U, Sql = QuerySql> = unknown extends U
  ? { [key: string]: QueryWhereFieldValue<unknown, Sql> | undefined }
  : NonNullable<U> extends Scalar
    ? QueryWhereFieldOperators<NonNullable<U>, Sql>
    : { [K in keyof MergedMembers<U>]?: QueryWhereFieldValue<MergedMembers<U>[K], Sql> };

/** Every operator a field condition takes, which is what a key of one is once checked. */
export type QueryWhereFieldOp = keyof QueryWhereFieldOperatorMap<unknown>;

/**
 * Simple relational comparison operators. `Pick`'s constraint ties this back to
 * {@link QueryWhereFieldOperatorMap} so a rename there breaks this union at compile time.
 */
export type QueryCompareOp = keyof Pick<QueryWhereFieldOperatorMap<unknown>, '$gt' | '$gte' | '$lt' | '$lte'>;

/**
 * String pattern-matching operators. `Pick`'s constraint ties this back to
 * {@link QueryWhereFieldOperatorMap} so a rename there breaks this union at compile time.
 */
export type QueryLikeOp = keyof Pick<
  QueryWhereFieldOperatorMap<unknown>,
  '$startsWith' | '$istartsWith' | '$endsWith' | '$iendsWith' | '$includes' | '$iincludes' | '$like' | '$ilike'
>;

/**
 * `HAVING` clause operators: {@link QueryCompareOp} plus `$eq`/`$ne`. `Pick`'s constraint ties the
 * latter back to {@link QueryWhereFieldOperatorMap} so a rename there breaks this union at compile time.
 */
export type QueryHavingOp = QueryCompareOp | keyof Pick<QueryWhereFieldOperatorMap<number>, '$eq' | '$ne'>;

/**
 * String pattern-matching operators: {@link QueryLikeOp} plus `$regex`. `Pick`'s constraint ties
 * the latter back to {@link QueryWhereFieldOperatorMap} so a rename there breaks this union.
 */
type QueryStringOp = QueryLikeOp | keyof Pick<QueryWhereFieldOperatorMap<unknown>, '$regex'>;

/**
 * Array-only operators. `Pick`'s constraint ties this back to {@link QueryWhereFieldOperatorMap}
 * so a rename there breaks this union at compile time.
 */
type QueryArrayOp = keyof Pick<QueryWhereFieldOperatorMap<unknown>, '$all' | '$size' | '$elemMatch'>;

/**
 * Ordering operators: {@link QueryCompareOp} plus `$between`.
 */
export type QueryOrderedOp = QueryCompareOp | keyof Pick<QueryWhereFieldOperatorMap<unknown>, '$between'>;

/**
 * Vector-only operators. `Pick`'s constraint ties this back to {@link QueryWhereFieldOperatorMap}
 * so a rename there breaks this union at compile time.
 */
type QueryVectorOp = keyof Pick<QueryWhereFieldOperatorMap<unknown>, '$near'>;

/**
 * The operators every field takes. A subtraction, so an operator added to the map without being
 * classified above is offered on every field: classify it first.
 */
type QueryCommonOp = Exclude<QueryWhereFieldOp, QueryStringOp | QueryArrayOp | QueryOrderedOp | QueryVectorOp>;

/**
 * Operator keys applicable to a field of type `T`. Brackets prevent union distribution so an
 * optional field (`string | undefined`) or a literal union (`'a' | 'b'`) gates as one type.
 */
type QueryAllowedOp<T> =
  | QueryCommonOp
  | ([NonNullable<T>] extends [QueryComparableScalar] ? QueryOrderedOp : never)
  | ([NonNullable<T>] extends [string] ? QueryStringOp : never)
  | ([NonNullable<T>] extends [readonly number[] | Uint8Array] ? QueryVectorOp : never)
  | (HoldsArray<T> extends true ? QueryArrayOp : never);

/**
 * The operators a field of type `T` takes. `unknown`, and a column typed as every scalar at once (a
 * runtime-defined entity), take all of them, since nothing narrows what they hold.
 */
export type QueryWhereFieldOperators<T, Sql = QuerySql> = unknown extends T
  ? QueryWhereFieldOperatorMap<T, Sql>
  : IsUntypedColumn<T> extends true
    ? QueryWhereFieldOperatorMap<T, Sql>
    : Pick<QueryWhereFieldOperatorMap<T, Sql>, QueryAllowedOp<T>>;

/**
 * Whether a column admits every scalar at once, which is what an entity keyed by an index signature
 * says about all of its columns. `Scalar` is the yardstick rather than a parameter: the question is
 * whether `T` is at least that wide, and nothing narrower than the whole union answers it.
 */
type IsUntypedColumn<T> = [Scalar] extends [NonNullable<T>] ? true : false;

/**
 * A field's filter value: the value, `null` where it is optional, a list as an implicit `$in` (not on
 * an array field, where it would be ambiguous), or an operator map.
 */
export type QueryWhereFieldValue<T, Sql = QuerySql> =
  | (IsJson<NonNullable<T>> extends true ? Extract<T, Scalar | null | undefined> : T)
  | (undefined extends T ? null : never)
  | (HoldsArray<T> extends true ? never : readonly T[])
  | QueryWhereFieldOperators<T, Sql>
  | SqlFor<Sql, T>;

/**
 * query filter array - the value every {@link QueryGroupOp} takes.
 */
export type QueryWhereArray<E, Sql = QuerySql> = readonly (QueryWhere<E, Sql> | Sql)[];
