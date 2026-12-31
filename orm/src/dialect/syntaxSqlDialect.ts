import { fieldOf, getMeta } from '../entity/index.js';
import { findField } from '../entity/metadata/lookup.js';
import { betweenBounds, inOperands, LIKE_OPS, ORDERED_SYMBOLS, sizeComparisons } from '../query/operators.js';
import {
  type IsolationLevel,
  type SavepointCommand,
  type EntityMeta,
  type FieldOptions,
  type TransactionOptions,
  type BoundStatement,
  type QueryBuildFn,
  type QueryContext,
  type QueryContextOptions,
  type QueryRenderOptions,
  QuerySql,
  type QuerySqlFnOptions,
  type QuerySizeComparisonOps,
  type QueryWhereFieldOp,
  type SqlDialectName,
  type SqlValues,
  type AbstractType,
} from '../type/index.js';
import { utcTimestamp } from '../util/date.js';
import { isInlinedExpression } from '../util/field.util.js';
import { escapeSqlId, isPlainObject, columnRef } from '../util/index.js';
import { cachedIn } from '../util/object.util.js';
import { escapeAnsiSqlLiteral } from '../util/sqlLiteral.js';
import { UqlUsageError } from '../util/uqlError.js';
import { VectorSqlDialect } from './vectorSqlDialect.js';

/** Conditions joined by `AND`, parenthesized where there is more than one. An empty one, a `$not` of nothing, is none. */
export function conjunction(conditions: readonly string[]): string {
  const parts = conditions.filter(Boolean);
  return parts.length > 1 ? `(${chain(parts, 'AND')})` : parts.join('');
}

/** The most operands one level of a chain holds. */
const CHAIN_WIDTH = 16;

/**
 * `parts` joined by `op`, a list past 16 split in parenthesized halves so its depth grows with the log of its
 * length: a flat chain is as deep as it is long, which the Rust Turso engine refuses past 100 and SQLite past 1000.
 */
export function chain(parts: readonly string[], op: 'AND' | 'OR'): string {
  if (parts.length <= CHAIN_WIDTH) {
    return parts.join(` ${op} `);
  }
  const half = Math.ceil(parts.length / 2);
  return `(${chain(parts.slice(0, half), op)}) ${op} (${chain(parts.slice(half), op)})`;
}

/** The ANSI spellings, which an engine overrides where it differs. No ANSI function makes a UUID. */
export const ANSI_SQL_VALUES: SqlValues = {
  currentTimestamp: 'CURRENT_TIMESTAMP',
  currentDate: 'CURRENT_DATE',
  currentTime: 'CURRENT_TIME',
  uuid: undefined,
  uuidv7: undefined,
};

/** `begin` after the statement setting the level, as T-SQL and the MySQL family take it, having no inline form. */
export function isolationSetBefore(isolationLevel: IsolationLevel | undefined, begin: string): string[] {
  return isolationLevel ? [`SET TRANSACTION ISOLATION LEVEL ${isolationLevel.toUpperCase()}`, begin] : [begin];
}

/**
 * What every SQL statement is written with: identifiers, bound values, raw fragments and the comparison operators, each
 * spelled as an engine spells it. The lowest of four layers, each reading only those below it.
 */
export abstract class SyntaxSqlDialect extends VectorSqlDialect {
  abstract override readonly dialectName: SqlDialectName;

  /** Itself, unless the engine is a fork running another's SQL, which is the only case that overrides. */
  get dialectFamily(): SqlDialectName {
    return this.dialectName;
  }

  abstract readonly escapeIdChar: '"' | '`';

  /**
   * The column type of a database-generated key: only the type, never the key itself, which the table
   * declares over its columns as one named constraint. SQLite is the exception: see
   * `SqlDialectFeatures.serialDeclaresPrimaryKey`.
   */
  abstract readonly autoIncrementSuffix: string;

  readonly beginTransactionCommand: string = 'BEGIN';

  readonly commitTransactionCommand: string = 'COMMIT';

  readonly rollbackTransactionCommand: string = 'ROLLBACK';

  /** The statement a savepoint command sends, `''` where the engine needs none. */
  savepointStatement(command: SavepointCommand, name: string): string {
    const statements: Record<SavepointCommand, string> = {
      open: `SAVEPOINT ${name}`,
      release: `RELEASE SAVEPOINT ${name}`,
      rollback: `ROLLBACK TO SAVEPOINT ${name}`,
    };
    return statements[command];
  }

  /**
   * How this engine declares a namespace, so a generated migration creates the schemas its tables
   * need before creating them. Only reached where {@link DialectFeatures.schemas} is on. MySQL and
   * MariaDB accept the same statement, where it means a database.
   */
  createSchemaSql(schema: string): string {
    return `CREATE SCHEMA IF NOT EXISTS ${this.escapeId(schema, true)}`;
  }

  readonly booleanLiteral: 'native' | 'integer' = 'native';

  readonly sqlValues: SqlValues = ANSI_SQL_VALUES;

  /** The most values one statement binds: a statement past it is refused, and a list the ORM builds is split. */
  abstract readonly maxBindValues: number;

  /** The most rows one `INSERT ... VALUES` takes, which a narrow row can reach before the bind budget. */
  readonly maxInsertRows: number = Infinity;

  /** A third of the bind budget: a statement may name parents and children by a list each, beside its own values. */
  override keyListCapacity(keyCount: number): number {
    return Math.max(1, Math.floor(this.maxBindValues / 3 / keyCount));
  }

  /**
   * The most arguments one SQL function call takes. A variadic call past it, a wide relation row or JSON
   * update, is spread over nested calls. No cap binds unless a dialect declares one.
   */
  readonly maxFunctionArgs: number = Infinity;

  /** The statements opening a transaction, its modes inline in the `BEGIN` as the Postgres family takes them. */
  getBeginTransactionStatements(opts?: TransactionOptions): string[] {
    const modes = this.transactionModes(opts);
    return [modes ? `${this.beginTransactionCommand} ${modes}` : this.beginTransactionCommand];
  }

  /** A transaction's modes as the Postgres family spells them after `BEGIN` or `SET TRANSACTION`, `''` for none. */
  transactionModes({ isolationLevel, readOnly }: TransactionOptions = {}): string {
    const modes = [isolationLevel && `ISOLATION LEVEL ${isolationLevel.toUpperCase()}`, readOnly && 'READ ONLY'];
    return modes.filter((mode) => typeof mode === 'string').join(', ');
  }

  /** A context a statement is written into. The whole dialect's to open, since raw SQL may render any part of it. */
  abstract createContext(options?: QueryContextOptions): QueryContext;

  /** A statement as it is sent: the SQL `build` writes, or a `sql` renders, and the values it binds. */
  compile(build: QueryBuildFn | QuerySql): { sql: string; values: unknown[] } {
    const ctx = this.createContext();
    if (build instanceof QuerySql) {
      this.getRawValue(ctx, { value: build });
    } else {
      build(ctx);
    }
    return { sql: ctx.sql, values: ctx.values };
  }

  /**
   * The SQL `build` writes, as text to embed rather than appended to `ctx`. It binds into `ctx`'s own values
   * and aliases, so `$n` placeholders number against the whole statement.
   */
  protected buildFragment(ctx: QueryContext, build: QueryBuildFn): string {
    const fragmentCtx = ctx.createFragment();
    build(fragmentCtx);
    return fragmentCtx.sql;
  }

  /** A `sql()` rendered in place, an operand or a projected term: bound, the driver would get the object. */
  protected rawFragment(ctx: QueryContext, value: QuerySql, scope: QuerySqlFnOptions = {}): string {
    return this.buildFragment(ctx, (fragmentCtx) => this.getRawValue(fragmentCtx, { ...scope, value }));
  }

  /**
   * Each operand rendered on its own, keeping those that emitted SQL: an empty one leaves no dangling
   * separator, and the count of what emitted decides the parentheses.
   */
  protected renderOperands<T>(
    ctx: QueryContext,
    operands: readonly T[],
    render: (ctx: QueryContext, operand: T) => void,
  ): string[] {
    return operands
      .map((operand) => this.buildFragment(ctx, (fragmentCtx) => render(fragmentCtx, operand)))
      .filter((part) => part !== '');
  }

  /** `value` bound, or SQL rendered where it stands, in `scope` where a field is compared with it, so a ref names its column as the field is named. */
  addValue(ctx: QueryContext, value: unknown, scope?: QuerySqlFnOptions): string {
    if (value instanceof QuerySql) {
      return this.rawFragment(ctx, value, scope);
    }
    if (ctx.inlineValues) {
      return this.escape(this.normalizeValue(value));
    }
    ctx.values.push(this.normalizeValue(value));
    return this.placeholder(ctx.values.length);
  }

  /** When set, a `Date` binds as UTC text with this zone suffix (`''` for none). Unset, the driver gets the `Date`. */
  protected readonly dateZone?: string;

  /**
   * A value as this engine's driver takes it: a `Date` per {@link dateZone}, a boolean as 1/0 where the engine has none,
   * a scalar or bytes unchanged, a `bigint` included. An array is refused, but by an engine with an array type, and so
   * is any other object, which a driver would expand into SQL (`mysql2`) or read as named parameters (`node:sqlite`).
   */
  normalizeValue(value: unknown): unknown {
    // First, since a list binds each of its values through here.
    if (typeof value !== 'object' || value === null) {
      return typeof value === 'boolean' && this.booleanLiteral !== 'native' ? Number(value) : value;
    }
    if (Array.isArray(value)) {
      throw new UqlUsageError(
        `${this.engineName} has no array type to bind one into: write a list with sql.join(values), or filter a field with $in`,
      );
    }
    if (value instanceof Date) {
      return this.dateZone === undefined ? value : utcTimestamp(value, this.dateZone);
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return value;
    }
    const got = isPlainObject(value)
      ? `one with keys [${Object.keys(value).join(', ')}]`
      : `a ${value.constructor?.name}`;
    throw new UqlUsageError(`cannot bind an object as a value: got ${got}, where a scalar, a date or bytes binds`);
  }

  placeholder(_index: number): string {
    return '?';
  }

  /**
   * The table as a statement writes it, each part escaped on its own rather than as one dotted
   * string taken apart again by {@link escapeId}.
   */
  escapedTableName<E>(meta: EntityMeta<E>): string {
    return this.escapeQualifiedId(this.resolveTableAlias(meta), this.resolveSchema(meta));
  }

  /** Memoizes {@link escapedColumnName}; see there for why it is per dialect instance. */
  private readonly escapedColumns = new WeakMap<FieldOptions, string>();

  /**
   * How the engine matches case-insensitively: `ilike` has the operator, `native` ignores case already
   * (SQLite, where folding in JS would break non-ASCII), and `fold` lowers both sides.
   */
  protected readonly caseInsensitiveMatch: 'ilike' | 'native' | 'fold' = 'fold';

  /**
   * A `$like`-family condition, or `undefined` when `op` is not one of them. Shared by columns and
   * JSON paths, and the only place a pattern is folded - always together with the column it is
   * compared against.
   */
  protected likeCondition(ctx: QueryContext, operand: string, op: QueryWhereFieldOp, val: unknown): string | undefined {
    const like = LIKE_OPS.get(op);
    if (!like) {
      return undefined;
    }
    const fold = like.insensitive && this.caseInsensitiveMatch === 'fold';
    const value = String(val);
    const ph = this.addValue(ctx, like.pattern(fold ? value.toLowerCase() : value));
    const matchOp = like.insensitive && this.caseInsensitiveMatch === 'ilike' ? 'ILIKE' : 'LIKE';
    // Stated on every engine, although only SQLite and SQL Server lack `\` as their default escape.
    return `${fold ? `LOWER(${operand})` : operand} ${matchOp} ${ph} ESCAPE ${this.escape('\\')}`;
  }

  /** What a column is read off: the qualifier already escaped, else the alias in scope escaped with its dot. */
  protected qualifierOf(opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>): string {
    return opts.escapedPrefix ?? this.escapeId(opts.prefix, true, true);
  }

  /** Builds `prefix.column` for a field, through the same memo writes use. */
  protected columnWithPrefix<E>(
    meta: EntityMeta<E>,
    key: string,
    opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>,
  ): string {
    return this.qualifierOf(opts) + this.escapedColumnName(meta, key);
  }

  /**
   * The SQL a field comparison reads its left-hand side from. An inlined field builds its expression
   * as text rather than appending it, so every operator gets a real operand to wrap - `LOWER(...)`,
   * `NOT (... <=> ...)` - instead of having to fall back to a form that takes none.
   */
  protected resolveOperandField<E>(
    ctx: QueryContext,
    entity: AbstractType<E>,
    key: string,
    opts: QueryRenderOptions,
  ): string {
    const meta = getMeta(entity);
    return this.inlinedOperand(ctx, meta, key, opts.prefix) ?? this.columnWithPrefix(meta, key, opts);
  }

  /**
   * The expression an inlined computed field stands for, or nothing when the field is a real column. Every
   * clause names it by the expression, never the output alias, which exists only when it was selected; and
   * qualified even when nothing else is, since one opening a correlated subquery has the inner table in scope.
   */
  protected inlinedOperand<E>(ctx: QueryContext, meta: EntityMeta<E>, key: string, prefix: string | undefined) {
    const field = findField(meta, key);
    return field && isInlinedExpression(field)
      ? this.rawFragment(ctx, columnRef(meta.entity, key), {
          prefix: prefix ?? this.resolveTableAlias(meta),
          entity: meta.entity,
        })
      : undefined;
  }

  /**
   * `<operand> <op> <value>` for every operator that needs only its left-hand SQL, shared by a column, a
   * JSON path, a `HAVING` expression, a count and a distance; `undefined` for the rest. `bind` renders
   * each compared value, a plain placeholder unless a JSON path reads it otherwise. NULL compares as the
   * engine compares it: `<>`, `NOT IN` and `NOT` are unknown on a NULL, which SQL drops.
   */
  protected operatorCondition(
    ctx: QueryContext,
    operand: string,
    op: QueryWhereFieldOp,
    val: unknown,
    bind: (value: unknown) => string = (value) => this.addValue(ctx, value),
  ): string | undefined {
    const like = this.likeCondition(ctx, operand, op, val);
    if (like) {
      return like;
    }

    switch (op) {
      case '$eq':
      case '$ne':
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
      case '$between':
        return this.comparisonCondition(operand, op, val, bind);
      case '$regex':
        return this.regexCondition(operand, this.addValue(ctx, val));
      case '$in':
      case '$nin':
        return this.formatIn(ctx, operand, inOperands(op, val), op === '$nin', bind);
      case '$isNull':
        return operand + (val ? ' IS NULL' : ' IS NOT NULL');
      case '$isNotNull':
        return operand + (val ? ' IS NOT NULL' : ' IS NULL');
      default:
        return undefined;
    }
  }

  /** `<operand> <op> <value>` for a comparison a number takes: an equality, an ordered one or `$between`. */
  private comparisonCondition(
    operand: string,
    op: keyof QuerySizeComparisonOps,
    val: unknown,
    bind: (value: unknown) => string,
  ): string {
    switch (op) {
      case '$eq':
        return val === null ? `${operand} IS NULL` : `${operand} = ${bind(val)}`;
      case '$ne':
        return val === null ? `${operand} IS NOT NULL` : `${operand} <> ${bind(val)}`;
      case '$between': {
        const [min, max] = betweenBounds(val);
        return `${operand} BETWEEN ${bind(min)} AND ${bind(max)}`;
      }
      default:
        return `${operand} ${ORDERED_SYMBOLS[op]} ${bind(val)}`;
    }
  }

  /** A predicate read as a value, to select or order by: the predicate itself, where booleans are values. */
  protected predicateValue(predicate: string): string {
    return predicate;
  }

  /** What answers, in a trigger on `meta`'s table, whether row-level security holds the role writing it. */
  rowSecurityApplies(_meta: EntityMeta<object>): string {
    throw new UqlUsageError(`${this.engineName} holds no row to a policy itself`);
  }

  escapeId(val: string | undefined, forbidQualified?: boolean, addDot?: boolean): string {
    return escapeSqlId(val, this.escapeIdChar, forbidQualified, addDot);
  }

  /**
   * A name behind its schema, each part escaped on its own rather than as one dotted string taken
   * apart again by {@link escapeId}. Tables and their indexes both use it, since an index lives in
   * the schema of the table it is on.
   */
  escapeQualifiedId(name: string, schema: string | undefined): string {
    const escaped = this.escapeId(name, true);
    return schema ? `${this.escapeId(schema, true)}.${escaped}` : escaped;
  }

  /** What `build` writes, its values as literals, as DDL and a migration carry SQL: none may be left bound. */
  compileInlined(build: QueryBuildFn): string {
    const ctx = this.createContext({ inlineValues: true });
    build(ctx);
    if (ctx.values.length) {
      throw new UqlUsageError(`DDL has no placeholder to bind a value into, and this SQL left one bound: ${ctx.sql}`);
    }
    return ctx.sql;
  }

  /** Writes a `sql()` into `ctx`, handing it the whole dialect. */
  abstract getRawValue(ctx: QueryContext, opts: QuerySqlFnOptions & { value: QuerySql }): void;

  /**
   * A field key's mapped column (`.name()`), escaped, memoized per dialect instance: field
   * metadata is shared between dialects while this result is not, since `escapeIdChar` and the naming
   * strategy differ. Weakly keyed so a transient entity's metadata stays collectable.
   */
  escapedColumnName<E>(meta: EntityMeta<E>, key: string): string {
    const field = fieldOf(meta, key);
    return cachedIn(this.escapedColumns, field, () => this.escapeId(this.resolveColumnName(key, field)));
  }

  protected escapedColumn<E>(table: string, meta: EntityMeta<E>, key: string): string {
    return this.escapeId(table, false, true) + this.escapedColumnName(meta, key);
  }

  /**
   * `<expr> <op> <value>` for each bound, `AND`-joined. `expr` is spelled once per bound because it is an
   * expression, not a column: a `WHERE` has no output alias to refer back to. A count for `$size`, a
   * distance for `$near`.
   */
  protected boundConditions(
    ctx: QueryContext,
    expr: QueryBuildFn,
    bounds: readonly (readonly [keyof QuerySizeComparisonOps, unknown])[],
  ): string {
    const bind = (value: unknown) => this.addValue(ctx, value);
    return conjunction(
      bounds.map(([op, val]) => this.comparisonCondition(this.buildFragment(ctx, expr), op, val, bind)),
    );
  }

  /** A count compared with `size`, a number or its bounds. */
  protected sizeCondition(ctx: QueryContext, count: QueryBuildFn, size: number | QuerySizeComparisonOps): string {
    return this.boundConditions(ctx, count, sizeComparisons(size));
  }

  /**
   * The statement binding `entries`, each a context key and its text, into the open transaction, where the policies
   * the engine holds read them: none on an engine holding none.
   */
  contextBinding(_entries: readonly (readonly [string, string])[]): BoundStatement | undefined {
    return undefined;
  }

  /** The role a statement runs as, ANSI's spelling. */
  readonly currentRole: string = 'current_user';

  /** A policy's read of context key `key` as a value of SQL type `type`, NULL where the transaction bound none. */
  contextRead(key: string, _type: string): string {
    throw new UqlUsageError(`${this.engineName} reads no context key in SQL, so '${key}' has no rendering`);
  }

  /**
   * What answers whether `role`, or the role a transaction runs as where it names none, reads past row-level
   * security, as one row's `bypasses`.
   */
  rowSecurityBypassQuery(_role?: string): string {
    throw new UqlUsageError(`${this.engineName} holds no row to a policy itself`);
  }

  /** ANSI-style single-quote escaping. */
  escape(value: unknown): string {
    return escapeAnsiSqlLiteral(value);
  }

  /** The `$regex` predicate, case-sensitive on every engine. */
  protected regexCondition(operand: string, placeholder: string): string {
    return `${operand} REGEXP ${placeholder}`;
  }

  /**
   * Two fragments compared null-safely: true where they differ, and where one side alone is NULL. What a
   * trigger compares a column's two rows with, where the portable `<>` would miss a column set to or
   * from NULL. Abstract, so no engine inherits that miss.
   */
  abstract neExpr(field: string, ph: string): string;

  /** `operand IN (...)` of each value as `bind` renders it, or the constant an empty set reduces to: no value is in it. */
  protected formatIn(
    _ctx: QueryContext,
    operand: string,
    values: unknown[],
    negate: boolean,
    bind: (value: unknown) => string,
  ): string {
    if (!values.length) {
      return negate ? '1 = 1' : '1 = 0';
    }
    const phs = values.map(bind).join(', ');
    return `${operand} ${negate ? 'NOT IN' : 'IN'} (${phs})`;
  }

  /** Reads extracted JSON text as a number, which every engine spells its own way. */
  protected abstract numericCast(expr: string): string;
}
