import { getMeta } from '../entity/index.js';
import { findField, type Member } from '../entity/metadata/lookup.js';
import { isJsonObject } from '../query/clauses.js';
import { foldJson, type JsonArrayWrites, writesKeys } from '../query/jsonUpdate.js';
import { EQUALITY_OPS, inOperands, ORDERED_OPS, whereOperators } from '../query/operators.js';
import {
  type EntityMeta,
  type FieldOptions,
  type JsonArrayUpdateOp,
  type JsonUpdateOp,
  type QueryContext,
  type QueryRenderOptions,
  QuerySql,
  REF_ENTITY,
  REF_KEY,
  ColumnRef,
  type QuerySqlFnOptions,
  type QuerySizeComparisonOps,
  type QueryWhereFieldOp,
} from '../type/index.js';
import { ancestorPaths, jsonPathKeys } from '../util/field.util.js';
import { hasKeys, columnFamily, isJsonScalar, isPlainObject, isOperatorKey, refOwner } from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { JSON_ELEM_ALIAS, JSON_PULL_ALIAS } from './aliases.js';
import {
  holdsOperator,
  type JsonAccessMode,
  type JsonContainer,
  type JsonKeyWrite,
  chainedCall,
  jsonCompareMode,
  literalMode,
  jsonTypeMode,
  jsonElemExists,
  jsonPath,
  jsonRemoveCall,
  jsonSetCall,
  jsonSetTarget,
  type JsonSlot,
  unlessThen,
} from './jsonSql.js';
import { conjunction, chain, SyntaxSqlDialect } from './syntaxSqlDialect.js';

/**
 * A JSON value a condition compares: `read` spells it the way each operator reads it, and `slot` is
 * where an array operator finds it. A path of a column, an array element, or a field of one.
 */
type JsonTarget = { readonly read: (mode: JsonAccessMode) => string; readonly slot: JsonSlot };

/** `value`, where there is one; a `UqlUsageError` saying `refusal` where there is none. */
export function orRefuse<T>(value: T | undefined, refusal: string): T {
  if (value === undefined) {
    throw new UqlUsageError(refusal);
  }
  return value;
}

/**
 * How `op` reads a JSON value: an ordered comparison as a number, an equality as its operand compares,
 * and a pattern or a null check as text.
 */
function jsonOperatorMode(op: QueryWhereFieldOp, value: unknown, scope: QuerySqlFnOptions): JsonAccessMode {
  if (ORDERED_OPS.has(op)) {
    return 'numeric';
  }
  return EQUALITY_OPS.has(op) ? jsonCompareMode(value, (operand) => operandMode(operand, scope)) : 'text';
}

/** The mode an operand asks for: a ref by its column's declared type, as an index over the path reads it; else its own. */
function operandMode(operand: unknown, scope: QuerySqlFnOptions): JsonAccessMode {
  if (!(operand instanceof ColumnRef)) {
    return literalMode(operand);
  }
  const key = operand[REF_KEY];
  return jsonTypeMode(findField(getMeta(refOwner(operand[REF_ENTITY], key, scope)), key)?.type);
}

/** A JSON column's document read, compared, matched and updated by path: the layer above {@link SyntaxSqlDialect}. */
export abstract class JsonSqlDialect extends SyntaxSqlDialect {
  /** `$all`, `$size` and `$elemMatch`, which read the JSON array at `slot`; `undefined` for the rest. */
  protected jsonArrayCondition(
    ctx: QueryContext,
    slot: JsonSlot,
    op: QueryWhereFieldOp,
    val: unknown,
    scope: QuerySqlFnOptions,
  ): string | undefined {
    switch (op) {
      case '$all':
        return this.jsonAll(ctx, slot, val as readonly unknown[], scope);
      case '$size':
        return this.sizeCondition(
          ctx,
          (fragmentCtx) => fragmentCtx.append(this.jsonLength(slot)),
          val as number | QuerySizeComparisonOps,
        );
      case '$elemMatch':
        return this.jsonElemMatch(ctx, slot, val as Record<string, unknown>, scope);
      default:
        return undefined;
    }
  }

  /** A path of a JSON document, read the way each operator reads it. */
  protected jsonPathTarget(slot: JsonSlot): JsonTarget {
    return { slot, read: (mode) => this.jsonPathExpr(slot.base, slot.path, mode) };
  }

  /** Every operator `target` is compared with, `AND`-joined. */
  protected jsonConditions(ctx: QueryContext, target: JsonTarget, val: unknown, scope: QuerySqlFnOptions): string {
    return conjunction(
      whereOperators(val, 'unknown operator').map(([op, value]) => this.jsonCondition(ctx, target, op, value, scope)),
    );
  }

  private jsonCondition(
    ctx: QueryContext,
    target: JsonTarget,
    op: QueryWhereFieldOp,
    value: unknown,
    scope: QuerySqlFnOptions,
  ): string {
    if (op === '$not') {
      return `NOT (${this.jsonConditions(ctx, target, value, scope)})`;
    }
    const array = this.jsonArrayCondition(ctx, target.slot, op, value, scope);
    if (array !== undefined) {
      return array;
    }
    const mode = jsonOperatorMode(op, value, scope);
    const operand = target.read(mode);
    // Only a boolean compares as a JSON value, so the set holds two at most, and MySQL documents `IN()`
    // as unsupported on JSON values: the comparisons are spelled out.
    if (mode === 'json' && (op === '$in' || op === '$nin')) {
      const negate = op === '$nin';
      const comparisons = inOperands(op, value).map(
        (val) => `${operand} ${negate ? '<>' : '='} ${this.jsonOperand(ctx, val, mode, scope)}`,
      );
      return `(${comparisons.join(negate ? ' AND ' : ' OR ')})`;
    }
    const condition = this.operatorCondition(ctx, operand, op, value, (val) => this.jsonOperand(ctx, val, mode, scope));
    return orRefuse(condition, `unknown operator: ${op}`);
  }

  /**
   * An operand of a JSON comparison, read the way `mode` reads the path it is compared with. SQL in `json` mode
   * is a boolean column's ref, which no engine casts to JSON alike, so its value picks the JSON literal.
   */
  private jsonOperand(ctx: QueryContext, value: unknown, mode: JsonAccessMode, scope: QuerySqlFnOptions): string {
    if (value instanceof QuerySql) {
      const column = this.rawFragment(ctx, value, scope);
      if (mode !== 'json') {
        return mode === 'text' ? this.textOperand(column) : column;
      }
      const arms = [true, false].map((it) => `WHEN ${this.addValue(ctx, it)} THEN ${this.jsonScalarParam(ctx, it)}`);
      return `CASE ${column} ${arms.join(' ')} END`;
    }
    if (mode === 'json') {
      return this.jsonScalarParam(ctx, value);
    }
    const placeholder = this.addValue(ctx, value);
    return mode === 'numeric' ? this.numericCast(placeholder) : placeholder;
  }

  /** A column compared with a JSON path's text, as it compares: as it is, where the engine converts it. */
  protected textOperand(column: string): string {
    return column;
  }

  /** The JSON value at `slot`, as an array operator reads it. */
  protected jsonValue(slot: JsonSlot): string {
    return slot.path ? this.jsonPathExpr(slot.base, slot.path, 'json') : slot.base;
  }

  /**
   * `$all`: the JSON array at `slot` has an element holding each value, as Postgres's `@>` and MySQL's
   * `JSON_CONTAINS` read one: a scalar equal, an array each of its elements, an object each of its keys.
   * Plain JSON goes to {@link jsonContains}; an operator anywhere in it is matched element by element.
   */
  private jsonAll(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[], scope: QuerySqlFnOptions): string {
    return holdsOperator(values) ? this.jsonElemsHold(ctx, slot, values, scope) : this.jsonContains(ctx, slot, values);
  }

  /** `$all` over plain JSON, which an engine with containment of its own spells natively, for an index to serve. */
  protected jsonContains(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[]): string {
    return this.jsonElemsHold(ctx, slot, values, {});
  }

  /** One `EXISTS` per value, over the elements of the array at `slot`: a scalar equal, anything else held. */
  private jsonElemsHold(
    ctx: QueryContext,
    slot: JsonSlot,
    values: readonly unknown[],
    scope: QuerySqlFnOptions,
  ): string {
    const alias = ctx.claimAlias(JSON_ELEM_ALIAS);
    const from = this.jsonElemFrom(slot, alias);
    const element: JsonTarget = {
      slot: { base: this.jsonElemDoc(alias), path: '' },
      read: (mode) => this.jsonElemValue(slot, alias, mode),
    };
    const conditions = values.map((value) => {
      const holds =
        isPlainObject(value) || Array.isArray(value)
          ? this.jsonHolds(ctx, element, value, scope)
          : [this.jsonElemEquals(ctx, slot, alias, value)];
      return jsonElemExists(from, holds, this.jsonElemHint);
    });
    return conjunction(conditions);
  }

  /**
   * What the JSON `target` reads satisfies to hold `value`: an array each of its elements, an object each
   * of its keys as a path, and an operator map or a scalar compared as a path is.
   */
  private jsonHolds(ctx: QueryContext, target: JsonTarget, value: unknown, scope: QuerySqlFnOptions): string[] {
    if (Array.isArray(value)) {
      return [this.jsonAll(ctx, target.slot, value, scope)];
    }
    if (!isJsonObject(value)) {
      return [this.jsonConditions(ctx, target, value, scope)];
    }
    const { base, path } = target.slot;
    return Object.entries(value).flatMap(([key, item]) =>
      this.jsonHolds(ctx, this.jsonPathTarget({ base, path: path ? `${path}.${key}` : key }), item, scope),
    );
  }

  /** An element of the array at `slot` equal to `value`, both read as JSON. */
  protected jsonElemEquals(ctx: QueryContext, slot: JsonSlot, alias: string, value: unknown): string {
    return `${this.jsonElemValue(slot, alias, 'json')} = ${this.jsonScalarParam(ctx, value)}`;
  }

  /** The JSON array at `slot` contains at least one of `values`, each as `$all` reads it. */
  protected jsonAny(ctx: QueryContext, slot: JsonSlot, values: readonly unknown[]): string {
    const anyOf = values.map((value) => this.jsonContains(ctx, slot, [value]));
    return `(${chain(anyOf, 'OR')})`;
  }

  /** How many elements the JSON array at `slot` has, which `$size` compares. */
  protected abstract jsonLength(slot: JsonSlot): string;

  /**
   * Whether the value at `slot` is a JSON array, which the array operators match and `$pull` changes, or an
   * object, which a dotted `$set` writes into.
   */
  protected abstract jsonIs(slot: JsonSlot, kind: JsonContainer): string;

  /** Whether `slot` holds nothing: no value, or a JSON null. */
  protected abstract jsonIsNull(slot: JsonSlot): string;

  /** The JSON array at `slot` as one row per element under `alias`, the `FROM` of an `EXISTS`. */
  protected abstract jsonElemFrom(slot: JsonSlot, alias: string): string;

  /** An exploded element as a JSON document, which its fields are paths into. */
  protected abstract jsonElemDoc(alias: string): string;

  /** An element of the array at `slot` itself, read the way `mode` reads a path: its document, or its root. */
  protected jsonElemValue(_slot: JsonSlot, alias: string, mode: JsonAccessMode): string {
    const doc = this.jsonElemDoc(alias);
    return mode === 'json' ? doc : this.jsonPathExpr(doc, '', mode);
  }

  /**
   * `$elemMatch`: an element holds `match`, as `$all` reads one value, its operators testing the element
   * itself. An element equal to one value, or to one of several, is containment whatever the operator
   * says, which compares by JSON type and is what an array index serves.
   */
  protected jsonElemMatch(
    ctx: QueryContext,
    slot: JsonSlot,
    match: Record<string, unknown>,
    scope: QuerySqlFnOptions,
  ): string {
    const keys = Object.keys(match);
    if (keys.some(isOperatorKey) && !keys.every(isOperatorKey)) {
      throw new UqlUsageError(`$elemMatch cannot mix operators with field names: ${keys.join(', ')}`);
    }
    const single = keys.length === 1;
    const { $eq: equal, $in: within } = match;
    if (single && isJsonScalar(equal)) {
      return this.jsonAll(ctx, slot, [equal], scope);
    }
    if (single && Array.isArray(within) && within.length > 0 && within.every(isJsonScalar)) {
      return this.jsonAny(ctx, slot, within);
    }
    return this.jsonAll(ctx, slot, [match], scope);
  }

  /** The optimizer hint a `$elemMatch` subquery opens with, where the engine plans one wrong without it. */
  protected readonly jsonElemHint: string = '';

  /**
   * A JSON-encoded bound parameter, cast to the dialect's JSON type. Only the positional-placeholder
   * dialects use this - PostgreSQL binds JSON through {@link PgLikeSqlDialect.jsonScalarParam} instead.
   */
  protected jsonScalarParam(ctx: QueryContext, value: unknown): string {
    if (value instanceof QuerySql) {
      return this.rawFragment(ctx, value);
    }
    return this.jsonCast(this.addValue(ctx, JSON.stringify(value)));
  }

  /**
   * How a JSON path is sorted by: as the JSON value, which the engine orders by type and a number by its
   * value. An engine that orders JSON as text reads a number first, then the text.
   */
  protected readonly jsonSortModes: readonly JsonAccessMode[] = ['json'];

  /**
   * Reads `operand` as a JSON value. Passing the `?` placeholder yields the cast for a bound
   * parameter, and passing an expression re-reads text as JSON - the same SQL either way, which is
   * why this is one hook rather than a placeholder variant plus an expression variant.
   */
  protected jsonCast(operand: string): string {
    return `CAST(${operand} AS JSON)`;
  }

  /**
   * A JSON update's expression, folded to one write per path, on an empty document in place of a NULL column
   * where one writes a key. Each write reads `current`, the column as stored.
   */
  protected jsonUpdate(
    ctx: QueryContext,
    value: JsonUpdateOp | JsonArrayUpdateOp,
    field: FieldOptions | undefined,
    current: string,
  ): string {
    const update = foldJson(value);
    if ('array' in update) {
      const slot = { base: current, path: '' };
      return this.jsonOrStored(slot, this.jsonArrayWrite(ctx, slot, update.array));
    }
    const writes = update.object;
    const arrays = Object.entries(writes.arrays);
    const keyWrites = (appending: boolean) =>
      arrays
        .filter(([, write]) => write.appends.length > 0 === appending)
        .map(([key, write]): JsonKeyWrite => {
          const slot = { base: current, path: key };
          return [slot, this.jsonArrayWrite(ctx, slot, write)];
        });
    // Pulls alone first, through a write creating no key: each built before the next, as positional values bind.
    const pulled = this.jsonWriteKeys(
      writesKeys(writes) ? jsonSetTarget(current, field, this.jsonEmptyObject) : current,
      keyWrites(false),
      { create: false },
    );
    const withArrays = this.jsonWriteKeys(pulled, keyWrites(true), { create: true });
    const withSet = hasKeys(writes.set)
      ? this.jsonSet(
          ctx,
          this.jsonWriteKeys(withArrays, this.jsonParents(Object.keys(writes.set), current), { create: true }),
          writes.set,
        )
      : withArrays;
    return writes.unset.length > 0 ? this.jsonUnset(ctx, withSet, writes.unset) : withSet;
  }

  /**
   * The array at `slot` as `write` leaves it, or NULL where a value that is no array stays: its pulls, then each
   * append onto `[]` in place of a missing or null array, a `unique` one only where the stored array lacks its item.
   */
  private jsonArrayWrite(ctx: QueryContext, slot: JsonSlot, { pulls, appends }: JsonArrayWrites): string {
    const isArray = this.jsonIs(slot, 'array');
    const kept =
      pulls.length > 0
        ? `COALESCE(${this.jsonSubquery(this.jsonKept(ctx, slot, pulls))}, ${this.jsonEmptyArray})`
        : this.jsonValue(slot);
    if (appends.length === 0) {
      return `CASE WHEN ${isArray} THEN ${kept} END`;
    }
    const isNull = this.jsonIsNull(slot);
    const appended = appends.reduce(
      (array, { item, unique }) =>
        this.jsonAppended(ctx, array, item, unique ? this.jsonContains(ctx, slot, [item]) : undefined),
      `CASE WHEN ${isNull} THEN ${this.jsonEmptyArray} ELSE ${kept} END`,
    );
    return `CASE WHEN ${isNull} OR ${isArray} THEN ${appended} END`;
  }

  /**
   * `expr` with each key written, through as few `JSON_SET` calls, or `JSON_REPLACE` where a missing key stays
   * missing, as `maxFunctionArgs` allows: every value reads the column as stored, so none needs another's result.
   */
  protected jsonWriteKeys(expr: string, writes: readonly JsonKeyWrite[], { create }: { create: boolean }): string {
    const pairs = writes.map(([slot, value]) => `${jsonPath(slot.path)}, ${this.jsonOrStored(slot, value)}`);
    return chainedCall(create ? 'JSON_SET' : 'JSON_REPLACE', expr, pairs, 2, this.maxFunctionArgs);
  }

  /** `value`, or the one stored at `slot` where it is NULL. */
  protected jsonOrStored(slot: JsonSlot, value: string): string {
    return `COALESCE(${value}, ${this.jsonValue(slot)})`;
  }

  /** A subquery answering a JSON value, as an operand of a JSON function. */
  protected jsonSubquery(select: string): string {
    return `(${select})`;
  }

  /** The elements of `slot` no pulled item equals, as one array, or NULL where none is left. */
  protected jsonKept(ctx: QueryContext, slot: JsonSlot, items: readonly unknown[]): string {
    return `SELECT ${this.jsonKeptAggregate(slot)} FROM ${this.jsonKeptFrom(slot)} WHERE ${this.jsonEqualsNone(ctx, slot, items)}`;
  }

  /** The one row per element of `slot` a pull reads, each as {@link JSON_PULL_ALIAS}. */
  protected jsonKeptFrom(slot: JsonSlot): string {
    return this.jsonElemFrom(slot, JSON_PULL_ALIAS);
  }

  /** The row {@link jsonKept} returns: the elements that survive, aggregated into one array. */
  protected jsonKeptAggregate(slot: JsonSlot): string {
    return this.jsonArrayOf(this.jsonElemValue(slot, JSON_PULL_ALIAS, 'json'));
  }

  /** Whether the element a pull reads equals none of `items`, each compared as {@link jsonElemEquals} compares one. */
  protected jsonEqualsNone(ctx: QueryContext, slot: JsonSlot, items: readonly unknown[]): string {
    return chain(
      items.map((item) => `NOT (${this.jsonElemEquals(ctx, slot, JSON_PULL_ALIAS, item)})`),
      'AND',
    );
  }

  /** The elements a `$pull` keeps, aggregated into one array. */
  protected jsonArrayOf(elem: string): string {
    return `JSON_ARRAYAGG(${elem})`;
  }

  /** Each key or dotted path assigned, its parents already there, through `JSON_SET`. */
  protected jsonSet(ctx: QueryContext, expr: string, set: Record<string, unknown>): string {
    return jsonSetCall((value) => this.jsonScalarParam(ctx, value), expr, set, this.maxFunctionArgs);
  }

  /** The JSON `array` with `value` appended, unless the condition `unless` holds. */
  protected abstract jsonAppended(ctx: QueryContext, array: string, value: unknown, unless?: string): string;

  /** A JSON object with no keys, as a key write takes it. */
  protected readonly jsonEmptyObject: string = 'JSON_OBJECT()';

  /** A JSON array with no elements, as a key write takes it. */
  protected readonly jsonEmptyArray: string = 'JSON_ARRAY()';

  /**
   * A write at every parent of `paths`, outermost first, so a dotted `$set` has somewhere to write: an empty object
   * in place of anything that is no object, a missing value included, and NULL, the stored one kept, where it is.
   */
  private jsonParents(paths: readonly string[], current: string): JsonKeyWrite[] {
    const parents = new Set(paths.flatMap(ancestorPaths));
    return [...parents].map((path) => {
      const slot = { base: current, path };
      return [slot, unlessThen(this.jsonIs(slot, 'object'), 'NULL', this.jsonEmptyObject)];
    });
  }

  /** Remove object keys, through `JSON_REMOVE`. */
  protected jsonUnset(_ctx: QueryContext, expr: string, unset: readonly string[]): string {
    return jsonRemoveCall(expr, unset, this.maxFunctionArgs);
  }

  /** The path of a JSON field's document a member names, shared by `where` and `sort`; refused off any other field. */
  protected jsonSlotOf<E>(
    meta: EntityMeta<E>,
    { key, field, path }: Extract<Member, { kind: 'path' }>,
    opts: Pick<QueryRenderOptions, 'prefix' | 'escapedPrefix'>,
  ): JsonSlot {
    if (columnFamily(field.type) !== 'json') {
      throw new UqlUsageError(`'${meta.entity.name}' has no field '${key}.${path}': '${key}' holds no JSON`);
    }
    return { base: this.columnWithPrefix(meta, key, opts), path: jsonPathKeys(path).join('.') };
  }

  /**
   * One JSON path, read the way `mode` asks for: the one place the three readings are chosen between,
   * so `$where`, `$sort` and every operator reach a path the same way. Public because a JSON index
   * is matched back by its own text, so the migrator's `CREATE INDEX` has to spell it from here too.
   */
  jsonPathExpr(escapedColumn: string, path: string, mode: JsonAccessMode): string {
    return mode === 'numeric'
      ? this.numericCast(this.jsonPathReading(escapedColumn, path, 'text'))
      : this.jsonPathReading(escapedColumn, path, mode);
  }

  /** A path of the JSON in `escapedColumn`, `''` for the document itself, as its JSON value or its text. */
  protected abstract jsonPathReading(escapedColumn: string, path: string, mode: 'json' | 'text'): string;
}
