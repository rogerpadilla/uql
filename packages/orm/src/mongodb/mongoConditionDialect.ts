import { ObjectId } from 'mongodb';
import { AbstractDialect } from '../dialect/abstractDialect.js';
import { tempField } from '../dialect/aliases.js';
import { assertSoleId, getMeta } from '../entity/index.js';
import { fieldCodecOf } from '../entity/metadata/codec.js';
import { queriedView, findField, findMember } from '../entity/metadata/lookup.js';
import { referenceKeys } from '../entity/metadata/relations.js';
import { isJsonObject } from '../query/clauses.js';
import {
  betweenBounds,
  inOperands,
  LIKE_OPS,
  mapCompared,
  likeRegex,
  whereOperators,
  sizeComparisons,
} from '../query/operators.js';
import type { EntityMeta, QueryWhereFieldOp } from '../type/index.js';
import { ColumnRef, QuerySql, REF_ENTITY, REF_KEY } from '../type/querySql.js';
import {
  subqueryAggregateOf,
  entityName,
  hasKeys,
  jsonPathKeys,
  isPlainObject,
  isOperatorObject,
} from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import type { FieldCodec } from '../util/valueCodec.js';
import { decodeBigIntsIn } from '../util/wideNumber.js';
import { ID_KEY } from './mongoPipeline.js';

/** What `toWireId` converts: the hex spelling of an `ObjectId`, and nothing looser. */
const HEX_24 = /^[0-9a-f]{24}$/i;

/** Where a statement can carry a `sql()`, as its refusal names it. */
type RawPlace = '$select' | '$where' | 'a write';

/** `sql()` renders SQL, which MongoDB has no equivalent of: refused rather than emitted as `{}`. */
export function rawRefusal(place: RawPlace): UqlUsageError {
  return new UqlUsageError(`sql() in ${place} is not supported on MongoDB`);
}

export function assertNoRaw<T>(value: T, place: RawPlace): asserts value is Exclude<T, QuerySql> {
  if (value instanceof QuerySql) {
    throw rawRefusal(place);
  }
}

/**
 * `value` as an expression reads it, verbatim: bare, a string could name a field (`'$name'`), an object
 * an operator, and an array its elements' expressions. A number reads as itself.
 */
function literal(value: unknown): unknown {
  return typeof value === 'number' ? value : { $literal: value };
}

/** Every term true: the term itself when it is the only one. */
export function allOf<T>(terms: T[]): T | { $and: T[] } {
  return terms.length === 1 ? terms[0] : { $and: terms };
}

/**
 * `terms`, each some operators on one field, as one map holding them all. A key two of them spell, the `$regex` of a
 * `$startsWith` and an `$endsWith`, is held once here and the rest under a double `$not`, the one `AND` a field takes.
 */
export function everyOperator(terms: readonly Record<string, unknown>[]): Record<string, unknown> {
  const held: Record<string, unknown> = {};
  const rest = terms.filter((term) => {
    const clashes = Object.keys(term).some((key) => Object.hasOwn(held, key));
    if (!clashes) {
      Object.assign(held, term);
    }
    return clashes;
  });
  if (!rest.length) {
    return held;
  }
  const { $not, ...others } = held;
  return { ...others, $not: { $not: everyOperator($not === undefined ? rest : [{ $not }, ...rest]) } };
}

/**
 * The array at `ref` has `size` elements, or a count in its bounds: an expression, since MongoDB's own
 * `$size` takes only a number. No other value has a size, and `$and` may evaluate every operand, so the
 * count reads an empty array in place of one.
 */
function arraySize(ref: string, size: unknown): Record<string, unknown> {
  const count = { $size: { $cond: [{ $isArray: ref }, ref, []] } };
  return { $and: [{ $isArray: ref }, compareCount(count, size)] };
}

/** `count` compared with `size`, a number or its bounds, as an aggregation expression. */
export function compareCount(count: unknown, size: unknown): Record<string, unknown> {
  const comparisons = sizeComparisons(size).flatMap(([op, bound]): Record<string, unknown>[] => {
    if (op !== '$between') {
      return [{ [op]: [count, literal(bound)] }];
    }
    const [min, max] = betweenBounds(bound);
    return [{ $gte: [count, literal(min)] }, { $lte: [count, literal(max)] }];
  });
  return allOf(comparisons);
}

/** Whether the array at `ref` has an element `test` passes, reading it as `$$this`. No other value has one. */
function anyElement(ref: string, test: unknown): Record<string, unknown> {
  return { $cond: [{ $isArray: ref }, { $anyElementTrue: [{ $map: { input: ref, in: test } }] }, false] };
}

/**
 * Whether `ref` holds a value of `operand`'s type, the only one a query's ordering compares it with: an
 * expression orders across types, every string above a number and a null below it. Another field, `other`,
 * may hold a number of another width, an int against a double, which still compares.
 */
function sameType(ref: string, operand: unknown, other: unknown): Record<string, unknown> {
  if (typeof operand === 'number' || typeof operand === 'bigint') {
    return { $isNumber: ref };
  }
  const typed = { $eq: [{ $type: ref }, { $type: other }] };
  return operand instanceof ColumnRef ? { $or: [{ $and: [{ $isNumber: ref }, { $isNumber: other }] }, typed] } : typed;
}

/** Whether the string at `ref` matches `regex`. Any other value matches none, where `$regexMatch` would fail. */
function regexMatch(ref: string, regex: string, insensitive = false): Record<string, unknown> {
  const match = { $regexMatch: { input: ref, regex: literal(regex), ...(insensitive && { options: 'i' }) } };
  return { $cond: [{ $eq: [{ $type: ref }, 'string'] }, match, false] };
}

/** Whether `ref` is null or missing: an expression compares a missing field as neither. */
export function isNullExpr(ref: string): Record<string, unknown> {
  return { $eq: [{ $ifNull: [ref, null] }, null] };
}

/** Whether a field's value is a key MongoDB stores as an `ObjectId`: its own `_id`, or a reference to one. */
export function holdsWireId(column: string, key: string, references: ReadonlyMap<string, unknown>): boolean {
  return column === ID_KEY || references.has(key);
}

/**
 * A `computed` field writing SQL is refused wherever a query names it, since no document engine
 * evaluates SQL and answering with the property name would hand back `undefined` for every row. One
 * computing a relation aggregate is read: `appendAggregateField` builds it.
 */
export function assertReadable<E>(meta: EntityMeta<E>, key: string): void {
  const field = findField(meta, key);
  if (field?.computed && !subqueryAggregateOf(field)) {
    throw new UqlUsageError(
      `cannot read '${meta.entity.name}.${key}' on MongoDB: a 'computed' field writing SQL is not something a document engine evaluates`,
    );
  }
}

/** How a value compares, as a native filter's operators and as an expression, and which path and key a field is stored by. */
export abstract class MongoConditionDialect extends AbstractDialect {
  /**
   * MongoDB stores the primary key as `_id`; everything else resolves as usual. Projections, sorts,
   * `$group` refs and `$where` keys all map through here, so no read path can address a property name
   * the document does not use.
   */
  override columnOf<E>(meta: EntityMeta<E>, key: string): string {
    if (findField(meta, key)?.isId && !(meta.ids.length > 1 && queriedView(meta))) {
      // A document has one `_id`. A composite key is a different document shape - a sub-document,
      // whose field order decides equality - rather than a translation, so it is refused here, which
      // every read reaches, and in `getPersistables`, which every write reaches. A plain view's rows are stored
      // nowhere, so its composite key stays its columns.
      assertSoleId(meta, 'MongoDB');
      return ID_KEY;
    }
    return super.columnOf(meta, key);
  }

  /**
   * {@link columnOf} for a possibly dotted key: only the root is a field key, the rest addresses an
   * embedded path (`kind.city` -> `<kind's column>.city`). A relation aggregate is read where the pipeline computes
   * it, and answered under its column only where it is selected.
   */
  protected pathOf<E>(meta: EntityMeta<E>, key: string): string {
    const member = findMember(meta, key);
    if (member?.kind === 'path') {
      return `${this.columnOf(meta, member.key)}.${jsonPathKeys(member.path).join('.')}`;
    }
    assertReadable(meta, key);
    return subqueryAggregateOf(findField(meta, key)) ? tempField('field', key) : this.columnOf(meta, key);
  }

  /**
   * A key as MongoDB stores it: a 24-hex string as an `ObjectId`, so a write matches the filter looking for
   * it, and anything else as given. Only 24-hex, not any 12-byte string.
   */
  public toWireId(value: unknown): unknown {
    return typeof value === 'string' && HEX_24.test(value) ? new ObjectId(value) : value;
  }

  /** The seam out of the driver: an `ObjectId` becomes its hex string, the type the code declares. */
  public fromWireId(value: unknown): unknown {
    return value instanceof ObjectId ? value.toHexString() : value;
  }

  /**
   * How a column's value reads: a key as its hex string, then through its value type. A 64-bit integer the pool reads as
   * a `bigint` stays one for a `BigInt` field, `exact`, and elsewhere decodes as every SQL driver decodes one.
   */
  protected columnDecoder(isKey: boolean, exact: boolean, codec: FieldCodec | undefined): (value: unknown) => unknown {
    return (value) => {
      const read = isKey ? this.fromWireId(value) : value;
      const decoded = exact ? read : decodeBigIntsIn(read);
      return codec ? codec.from(decoded) : decoded;
    };
  }

  /** Whether `key` holds ids the driver stores as `ObjectId`s: the entity's own `_id`, or a reference to one. */
  protected holdsKeys<E>(meta: EntityMeta<E>, key: string): boolean {
    return holdsWireId(this.pathOf(meta, key), key, referenceKeys(meta));
  }

  /**
   * The filter holding the field at `path` to `condition`: to a value itself, else to its operators as MongoDB's, and
   * to nothing where it asks nothing. A key that is no operator is refused as `refusal`.
   */
  protected fieldFilter(path: string, condition: unknown, refusal?: string): Record<string, unknown> {
    if (!Array.isArray(condition) && !isPlainObject(condition)) {
      return { [path]: condition };
    }
    const native = everyOperator(this.nativeOperators(condition, refusal));
    return hasKeys(native) ? { [path]: native } : {};
  }

  /** Each operator of `condition` as MongoDB's. */
  protected nativeOperators(condition: unknown, refusal = 'unknown operator'): Record<string, unknown>[] {
    return whereOperators(condition, refusal).map(([op, val]) => this.nativeOperator(op, val, refusal));
  }

  /** One operator as the MongoDB operators spelling it, most of them its own: none for a `$not` of nothing. */
  private nativeOperator(op: QueryWhereFieldOp, val: unknown, refusal: string): Record<string, unknown> {
    // The `$like` family, as the regex matching what its `LIKE` pattern matches on SQL.
    const like = LIKE_OPS.get(op);
    if (like) {
      assertNoRaw(val, '$where');
      return { $regex: likeRegex(like.pattern(String(val))), ...(like.insensitive && { $options: 'i' }) };
    }
    switch (op) {
      case '$regex':
        assertNoRaw(val, '$where');
        return { $regex: val };
      case '$in':
      case '$nin':
        return { [op]: inOperands(op, val) };
      case '$elemMatch':
        return this.elementHolding(val);
      // A value or a list as the operator it means, which native `$not` refuses, and a uql-only operator mapped.
      case '$not': {
        const negated = everyOperator(this.nativeOperators(val, refusal));
        return hasKeys(negated) ? { $not: negated } : {};
      }
      // An object or an array is matched by what it holds, as the SQL engines read it, where native `$all`
      // compares the whole element. MongoDB takes `$elemMatch` there only when every value is one.
      case '$all': {
        const values = inOperands(op, val);
        const nested = values.some((value) => Array.isArray(value) || isPlainObject(value));
        return { $all: nested ? values.map((value) => this.elementHolding(value)) : values };
      }
      case '$between': {
        const [min, max] = betweenBounds(val);
        return { $gte: min, $lte: max };
      }
      case '$isNull':
        return { [val ? '$eq' : '$ne']: null };
      case '$isNotNull':
        return { [val ? '$ne' : '$eq']: null };
      case '$near':
        // Atlas filters only before it ranks, by fields its index holds, never by a distance.
        throw new UqlUsageError(
          '$near is not supported on MongoDB: Atlas cannot filter by distance. ' +
            "Project the distance with $sort's $project and filter on it instead.",
        );
      default:
        return { [op]: val };
    }
  }

  /**
   * An element holding `value`, as the SQL engines read it: an operator map tests it, an array holds each of its values
   * alike, an object each key by {@link containment}, and a scalar is equal.
   */
  private elementHolding(value: unknown): Record<string, unknown> {
    if (Array.isArray(value)) {
      return { $elemMatch: { $all: value.map((it) => this.elementHolding(it)) } };
    }
    return { $elemMatch: isJsonObject(value) ? this.containment(value) : everyOperator(this.nativeOperators(value)) };
  }

  /** An object's keys as the conditions on each, a list held by `$all`, a nested object's by its dotted path rather than whole. */
  private containment(object: Record<string, unknown>, prefix = ''): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(object).flatMap(([key, value]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        const held = Array.isArray(value) ? { $all: value } : value;
        return Object.entries(isJsonObject(held) ? this.containment(held, path) : this.fieldFilter(path, held));
      }),
    );
  }

  /**
   * What {@link fieldFilter} states of the field at `ref`, as an expression matching the same values. `read` reads
   * what the field is compared with.
   */
  protected conditionExpression(ref: string, native: unknown, read: (value: unknown) => unknown = literal): unknown {
    const equals = (value: unknown) => (value === null ? isNullExpr(ref) : { $eq: [ref, read(value)] });
    if (!isOperatorObject(native)) {
      return equals(native);
    }
    const { $options, ...operators } = native;
    const terms = Object.entries(operators).map(([op, operand]): unknown => {
      switch (op) {
        case '$eq':
          return equals(operand);
        case '$ne':
          return { $not: [equals(operand)] };
        case '$not':
          return { $not: [this.conditionExpression(ref, operand, read)] };
        case '$in':
          return { $in: [{ $ifNull: [ref, null] }, inOperands(op, operand).map(read)] };
        case '$nin':
          return { $not: [this.conditionExpression(ref, { $in: operand }, read)] };
        case '$regex':
          return regexMatch(ref, String(operand), $options === 'i');
        case '$size':
          return arraySize(ref, operand);
        case '$all':
          return allOf(
            inOperands(op, operand).map((value) =>
              // A scalar by `$in`, which stops at the first match where testing each element would map them all.
              isOperatorObject(value)
                ? this.conditionExpression(ref, value, read)
                : { $cond: [{ $isArray: ref }, { $in: [read(value), ref] }, false] },
            ),
          );
        case '$elemMatch':
          return anyElement(ref, this.elementExpression(operand, read));
        default: {
          const other = read(operand);
          return { $and: [sameType(ref, operand, other), { [op]: [ref, other] }] };
        }
      }
    });
    return allOf(terms);
  }

  /** An `$elemMatch`'s operand read of the element `$$this`: its operators, or a condition on each of its paths. */
  private elementExpression(element: unknown, read: (value: unknown) => unknown): unknown {
    return isJsonObject(element)
      ? allOf(Object.entries(element).map(([path, held]) => this.conditionExpression(`$$this.${path}`, held, read)))
      : this.conditionExpression('$$this', element, read);
  }

  /**
   * How what a field of `meta` is compared with reads in an expression, the one reader of it on every path: a ref
   * as the field it names, of the same document; any other SQL refused; a value as itself, a key's in its wire form.
   */
  protected operandOf<E>(meta: EntityMeta<E>): (value: unknown) => unknown {
    return (value) => {
      if (!(value instanceof ColumnRef)) {
        assertNoRaw(value, '$where');
        return literal(value);
      }
      const owner = value[REF_ENTITY];
      if (owner && owner !== meta.entity) {
        throw new UqlUsageError(
          `MongoDB compares a field of '${entityName(meta)}' with another of its own document, not of '${entityName(getMeta(owner))}'`,
        );
      }
      return `$${this.pathOf(meta, value[REF_KEY])}`;
    };
  }

  /** `key`'s condition with each value it is compared with as the field stores it: a value type's, a key's wire form. */
  protected compared<E>(meta: EntityMeta<E>, key: string, condition: unknown): unknown {
    return this.comparedAs(this.holdsKeys(meta, key), fieldCodecOf(meta, findField(meta, key)), condition);
  }

  /** `condition` with each value in it as a column stores it, the way in that {@link columnDecoder} reads out. */
  protected comparedAs(isKey: boolean, codec: FieldCodec | undefined, condition: unknown): unknown {
    const stored = mapCompared(condition, codec?.to);
    return isKey ? mapCompared(stored, (value) => this.toWireId(value)) : stored;
  }
}
