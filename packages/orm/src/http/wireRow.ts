import { aggregatedFieldOf, fieldCodecOf } from '../entity/metadata/codec.js';
import { getMeta } from '../entity/metadata/definition.js';
import { valueFieldOf } from '../entity/metadata/relations.js';
import { isGroupOp, mapCompared } from '../query/operators.js';
import type { EntityMeta, FieldMeta } from '../type/index.js';
import { decodeDate } from '../util/date.js';
import { columnFamily, subqueryAggregateOf } from '../util/field.util.js';
import { cachedIn, definedEntries, isPlainObject } from '../util/object.util.js';
import type { FieldCodec } from '../util/valueCodec.js';
import { parseBigInt } from '../util/wideNumber.js';
import { unreadableFields } from '../util/wire.util.js';
import type { WireAnswer } from './wireCall.js';

type Convert = (value: unknown) => unknown;

/** How one way across JSON treats an entity's rows: each field it converts, and each relation it reads into. */
type Plan = {
  readonly fields: ReadonlyMap<string, Convert>;
  readonly relations: ReadonlyMap<string, EntityMeta<object>>;
  /** The fields a client may not read, dropped from a row sent: a join or a to-many reads its keys, hidden or not. */
  readonly hidden: readonly string[];
};

/** How a field converts one way, by the field it reads as and its value type, `undefined` where JSON carries it as it is. */
type FieldConvert = (field: FieldMeta, codec: FieldCodec | undefined) => Convert | undefined;

/** What JSON cannot hold as the server holds it: a `bigint`, sent as its digits. A value type's `toJSON` prints its own. */
const sent: FieldConvert = (field, codec) => (!codec && valueFieldOf(field).type === BigInt ? String : undefined);

/**
 * What JSON carried as text: a `bigint`'s digits, and a date's ISO text. A time of day stays the text it is, and so
 * does text no `bigint` spells, for the engine to refuse as it refuses any malformed value. A value type reads its
 * text back through the type's `from`.
 */
const received: FieldConvert = (field, codec) => {
  const { type } = valueFieldOf(field);
  if (codec) {
    // A transport carrying the value already read (superjson) hands it over as it is.
    return (value) => (typeof value === 'string' ? codec.from(value) : value);
  }
  if (type === BigInt) {
    return (text) => parseBigInt(String(text)) ?? text;
  }
  // A transport carrying a `Date` as one (superjson) hands it over read already.
  return columnFamily(type) === 'date' ? (text) => (text instanceof Date ? text : decodeDate(String(text))) : undefined;
};

/** `data` as JSON is to carry it, by what its route `answers`; the client reads it back by {@link readWireData}. */
export function writeWireData<E>(meta: EntityMeta<E>, data: unknown, answers: WireAnswer): unknown {
  return across(meta, data, answers, SENDING);
}

/** `data` JSON carried, a response, read back as the entity holds it by what it `answers`. */
export function readWireData<E>(meta: EntityMeta<E>, data: unknown, answers: WireAnswer): unknown {
  return across(meta, data, answers, RECEIVING);
}

/** A write's payload JSON carried, a row, a list of rows or an update's changes, read back as the entity holds it. */
export function readWirePayload<E>(meta: EntityMeta<E>, payload: unknown): unknown {
  return convert(meta, payload, RECEIVING);
}

/**
 * `query` with each value it compares a field with read back as the entity holds it, its `$populate` and `$count`
 * relations' included: JSON carried each date and `bigint` as text, which an engine would compare as text.
 */
export function readWireQuery<E, Q extends RelationClauses>(meta: EntityMeta<E>, query: Q): Q {
  const plan = planIn(RECEIVING, meta);
  const related = (clause: object) =>
    Object.fromEntries(
      Object.entries(clause).map(([key, nested]) => {
        const target = plan.relations.get(key);
        return [key, target && isPlainObject(nested) ? readWireQuery(target, nested) : nested];
      }),
    );
  return {
    ...query,
    ...(query.$where !== undefined && { $where: whereOf(meta, query.$where) }),
    ...(query.$populate !== undefined && { $populate: related(query.$populate) }),
    ...(query.$count !== undefined && { $count: related(query.$count) }),
  };
}

/** The clauses of a query that compare or reach a relation's rows. */
type RelationClauses = { readonly $where?: unknown; readonly $populate?: object; readonly $count?: object };

/** One way across JSON: how a field converts, and each entity's plan, worked out once. */
type Way = { readonly field: FieldConvert; readonly hides: boolean; readonly plans: WeakMap<object, Plan> };

const SENDING: Way = { field: sent, hides: true, plans: new WeakMap() };
const RECEIVING: Way = { field: received, hides: false, plans: new WeakMap() };

function planIn<E>(way: Way, meta: EntityMeta<E>): Plan {
  return cachedIn(way.plans, meta, () => planOf(meta, way));
}

function across<E>(meta: EntityMeta<E>, data: unknown, answers: WireAnswer, way: Way): unknown {
  switch (answers) {
    case 'count':
      return data;
    case 'rows':
      return convert(meta, data, way);
    case 'rowsAndCount': {
      if (!Array.isArray(data)) {
        return data;
      }
      const [rows, count] = data;
      const converted = convert(meta, rows, way);
      return converted === rows ? data : [converted, count];
    }
    case 'page': {
      if (!isPlainObject(data)) {
        return data;
      }
      const items = convert(meta, data['items'], way);
      return items === data['items'] ? data : { ...data, items };
    }
    case 'ids': {
      const [idKey] = meta.ids;
      const sole = meta.ids.length === 1 ? planIn(way, meta).fields.get(idKey) : undefined;
      // A composite key is a row of its columns; a sole one its value.
      const id = (key: unknown) =>
        isPlainObject(key) ? convert(meta, key, way, true) : sole && key != null ? sole(key) : key;
      return Array.isArray(data) ? data.map(id) : id(data);
    }
  }
}

/** `keyed` for a key an insert answers, whose every column names the row it wrote. */
function convert<E>(meta: EntityMeta<E>, rows: unknown, way: Way, keyed = false): unknown {
  if (Array.isArray(rows)) {
    const converted = rows.map((row) => convert(meta, row, way));
    return converted.every((row, index) => row === rows[index]) ? rows : converted;
  }
  if (!isPlainObject(rows)) {
    return rows;
  }
  const plan = planIn(way, meta);
  // Built of what stays: deleting a key leaves an object slow to serialize.
  let row =
    !keyed && plan.hidden.some((key) => key in rows)
      ? Object.fromEntries(Object.entries(rows).filter(([key]) => !plan.hidden.includes(key)))
      : undefined;
  for (const [key, to] of plan.fields) {
    const value = (row ?? rows)[key];
    if (value != null) {
      row ??= { ...rows };
      // An update's operator, `{ $inc: 1 }`, holds the values it applies.
      row[key] = isPlainObject(value)
        ? Object.fromEntries(Object.entries(value).map(([op, operand]) => [op, to(operand)]))
        : to(value);
    }
  }
  for (const [key, target] of plan.relations) {
    const read = convert(target, rows[key], way);
    if (read !== rows[key]) {
      row ??= { ...rows };
      row[key] = read;
    }
  }
  return row ?? rows;
}

function planOf<E>(meta: EntityMeta<E>, way: Way): Plan {
  return {
    hidden: way.hides ? unreadableFields(meta) : [],
    fields: new Map(
      definedEntries(meta.fields).flatMap(([key, field]): [string, Convert][] => {
        const spec = subqueryAggregateOf(field);
        const source = spec ? aggregatedFieldOf(meta, spec)?.field : field;
        const to = source && way.field(source, fieldCodecOf(meta, field));
        return to ? [[key, to]] : [];
      }),
    ),
    relations: new Map(definedEntries(meta.relations).map(([key, relation]) => [key, getMeta(relation.entity())])),
  };
}

/** A `$where` of `meta` with each value a field is compared with read back, through groups and relations. */
function whereOf<E>(meta: EntityMeta<E>, where: unknown): unknown {
  if (Array.isArray(where)) {
    return where.map((clause) => whereOf(meta, clause));
  }
  if (!isPlainObject(where)) {
    return where;
  }
  const plan = planIn(RECEIVING, meta);
  return Object.fromEntries(
    Object.entries(where).map(([key, value]) => {
      const to = plan.fields.get(key);
      if (to) {
        return [key, mapCompared(value, to)];
      }
      const target = plan.relations.get(key);
      return [key, target ? whereOf(target, value) : isGroupOp(key) ? whereOf(meta, value) : value];
    }),
  );
}
