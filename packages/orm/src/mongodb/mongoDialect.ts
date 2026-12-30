import type { Document } from 'mongodb';
import { fieldOf, getMeta, soleIdOf } from '../entity/index.js';
import { codecOf, fieldCodecOf } from '../entity/metadata/codec.js';
import { findField } from '../entity/metadata/lookup.js';
import { referenceKeys } from '../entity/metadata/relations.js';
import { foldJson, type JsonArrayWrites, type JsonWrites, writesKeys, isJsonUpdateOp } from '../query/jsonUpdate.js';
import { fieldUpdateOf, fillOnFields, filterFieldKeys, isFieldUpdateOp } from '../query/writtenRow.js';
import type {
  DialectFeatures,
  EntityData,
  UpdatePayload,
  EntityMeta,
  FieldKey,
  FieldOptions,
  FieldUpdateOp,
} from '../type/index.js';
import {
  type CallbackKey,
  columnFamily,
  entityName,
  fieldKeys,
  omittedValue,
  definedEntries,
  getKeys,
  jsonPathKeys,
  hasKeys,
  isRecord,
  cachedIn,
} from '../util/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { decodeBigIntsIn } from '../util/wideNumber.js';
import { MongoAggregateDialect } from './mongoAggregateDialect.js';
import { assertNoRaw, holdsWireId } from './mongoConditionDialect.js';
import { unsetOf, relationField, ID_KEY } from './mongoPipeline.js';

/** How a document of an entity reads as a row: see {@link MongoDialect.rowPlan}. */
type RowPlan = {
  readonly columns: readonly {
    readonly column: string;
    readonly key: string;
    readonly decode: (value: unknown) => unknown;
  }[];
  readonly relations: readonly { readonly key: string; readonly field: string; readonly meta: EntityMeta<object> }[];
  readonly read: ReadonlySet<string>;
};

/** A scalar field's operator as the aggregation operator computing it. */
const MONGO_ARITHMETIC = { $inc: '$add', $mul: '$multiply' } as const satisfies Record<keyof FieldUpdateOp, string>;

/**
 * One array's writes at `path`, as SQL writes them: the pulls, then each append onto `[]` in place of a
 * missing or null array, a `unique` one only where the array lacks its item; a value that is no array stays.
 */
function arrayWrite(path: string, { pulls, appends }: JsonArrayWrites): Document {
  const stored = `$${path}`;
  const kept = (array: Document | string) =>
    pulls.length > 0
      ? { $filter: { input: array, cond: { $not: [{ $in: ['$$this', { $literal: pulls }] }] } } }
      : array;
  if (appends.length === 0) {
    return { $cond: [{ $isArray: stored }, kept(stored), stored] };
  }
  const array = { $ifNull: [stored, []] };
  const addends = appends.map(({ item, unique }) => {
    const literal = [{ $literal: item }];
    return unique ? { $cond: [{ $in: [{ $literal: item }, array] }, [], literal] } : literal;
  });
  return { $cond: [{ $isArray: array }, { $concatArrays: [kept(array), ...addends] }, stored] };
}

/** The value at `path`: a `$literal` one as it is, or the object of its nested children, merged in. */
function assignedAt(path: string, node: Document): Document {
  return '$literal' in node ? node : mergedObject(path, node);
}

/** The object at `path` with `children` merged in: as SQL, a stored value that is no object counts as `{}`. */
function mergedObject(path: string, children: Document): Document {
  return {
    $mergeObjects: [
      { $cond: [{ $eq: [{ $type: `$${path}` }, 'object'] }, `$${path}`, {}] },
      Object.fromEntries(Object.entries(children).map(([key, child]) => [key, assignedAt(`${path}.${key}`, child)])),
    ],
  };
}

/**
 * A JSON column's one assignment: each path's write merged into its object, the nested `$set` paths under one
 * key merged into that key's. A column that is no object becomes one where a key is written, and else stays.
 */
function jsonAssignments(column: string, writes: JsonWrites): Document {
  // Prototype-free, so a key such as `__proto__` is a key of the document and not an object's prototype.
  const nested: Document = Object.create(null);
  for (const [key, item] of Object.entries(writes.set)) {
    const keys = jsonPathKeys(key);
    const parent = keys.slice(0, -1).reduce<Document>((node, part) => (node[part] ??= Object.create(null)), nested);
    parent[keys[keys.length - 1]] = { $literal: item };
  }
  const children = Object.fromEntries([
    ...Object.entries(nested).map(([key, node]) => [key, assignedAt(`${column}.${key}`, node)]),
    ...Object.entries(writes.arrays).map(([key, write]) => [key, arrayWrite(`${column}.${key}`, write)]),
  ]);
  if (!hasKeys(children)) {
    return {};
  }
  const isObject = { $eq: [{ $type: `$${column}` }, 'object'] };
  const otherwise = writesKeys(writes) ? children : `$${column}`;
  return { [column]: { $cond: [isObject, { $mergeObjects: [`$${column}`, children] }, otherwise] } };
}

/** Default {@link DialectFeatures} for MongoDB. */
export const mongoDialectFeatures: DialectFeatures = {
  indexIfNotExists: false,
  textSearchReadsIndex: true,
  schemas: false, // the connection picks the database, and a collection name takes no dot
  dropTableCascade: false,
  rebuildsTables: false,
  vectorIndexRequiresNotNull: false,
  vectorSupportsLength: false,
  vectorBytes: false,
  supportsTimestamptz: false,
  stringSizing: 'boundedText',
  supportsUnsigned: false,
  serverSideCursors: false,
  correlatedWrites: false,
  rowLocks: false, // its concurrency control is atomic document updates, plus a transaction the caller opens
  reportsWrites: [],
  nullsSortLowest: true,
  rowSecurity: false,
  transactions: false,
};

/** How a declared column type reads in a message: `Number`, `uuid` - not its whole source. */
function declaredTypeName(type: unknown): string {
  return typeof type === 'function' ? type.name : String(type);
}

/** MongoDB's dialect, a layer over {@link MongoAggregateDialect}: what a document holds of a row, read and written. */
export class MongoDialect extends MongoAggregateDialect {
  override readonly features: DialectFeatures = mongoDialectFeatures;

  readonly dialectName = 'mongodb';

  /**
   * How a document of `meta` reads as a row, compiled once per entity: each field's stored column, the key it reads
   * under and how its value decodes, then each relation's joined field. Anything else the pipeline left, a score
   * or a projected distance, is kept as it came.
   */
  private rowPlan<E>(meta: EntityMeta<E>): RowPlan {
    return cachedIn(this.#rowPlans, meta, () => {
      const references = referenceKeys(meta);
      const columns = getKeys(meta.fields).map((key) => {
        const column = this.columnOf(meta, key);
        const wireId = holdsWireId(column, key, references);
        const field = findField(meta, key);
        return { column, key, decode: this.columnDecoder(wireId, field?.type === BigInt, fieldCodecOf(meta, field)) };
      });
      const relations = definedEntries(meta.relations).map(([key, relation]) => ({
        key,
        field: relationField(key),
        meta: getMeta(relation.entity()),
      }));
      // `_id` is read even where no field takes it: an entity with no key drops it, as on SQL.
      const read = new Set([ID_KEY, ...columns.map(({ column }) => column), ...relations.map(({ field }) => field)]);
      return { columns, relations, read };
    });
  }

  // Keyed by the meta object itself; entity metadata is immutable once defined.
  readonly #rowPlans = new WeakMap<object, RowPlan>();

  public normalizeIds<E extends Document>(meta: EntityMeta<E>, docs: Document[]): E[] {
    const plan = this.rowPlan(meta);
    return docs.map((doc) => this.normalizeRow<E>(plan, doc));
  }

  /** `doc` is the wire shape - `_id`, stored names, `ObjectId`s - and what comes back is the code's, in field order. */
  public normalizeId<E extends Document>(meta: EntityMeta<E>, doc: Document): E;

  public normalizeId<E extends Document>(meta: EntityMeta<E>, doc: Document | undefined): E | undefined;

  public normalizeId<E extends Document>(meta: EntityMeta<E>, doc: Document | undefined): E | undefined {
    if (!doc) {
      return doc;
    }
    return this.normalizeRow(this.rowPlan(meta), doc);
  }

  private normalizeRow<E>({ columns, relations, read }: RowPlan, doc: Document): E {
    const row: Document = {};
    for (const { column, key, decode } of columns) {
      // `!== undefined`, not truthiness: `0` is a key MongoDB accepts.
      if (doc[column] !== undefined) {
        row[key] = decode(doc[column]);
      }
    }
    // Before the relations, which a stored field of the same name (a Mongoose `ref`) gives way to.
    for (const column in doc) {
      if (!read.has(column)) {
        row[column] = decodeBigIntsIn(doc[column]);
      }
    }
    for (const { key, field, meta: relMeta } of relations) {
      const value: unknown = doc[field];
      if (Array.isArray(value)) {
        row[key] = this.normalizeIds(relMeta, value);
      } else if (isRecord(value)) {
        row[key] = this.normalizeId(relMeta, value);
      }
    }
    return row as E;
  }

  public getPersistable<E extends Document, R extends EntityData<E> | UpdatePayload<E>>(
    meta: EntityMeta<E>,
    payload: R,
    callbackKey: CallbackKey,
  ): Partial<E> {
    return this.getPersistables(meta, payload, callbackKey)[0];
  }

  /**
   * A payload as one update pipeline, so every engine's answer holds: a `null` or missing document or array
   * counts as empty, and values go in as `$literal`, so `$x` stays data.
   */
  public getUpdateFilter<E extends Document>(persistable: Partial<E>): Document[] {
    const assignments: Document = {};
    const unset: string[] = [];
    for (const [key, value] of Object.entries(persistable)) {
      if (isFieldUpdateOp(value)) {
        const [op, operand] = fieldUpdateOf(key, value);
        assertNoRaw(operand, 'a write');
        assignments[key] = { [MONGO_ARITHMETIC[op]]: [{ $ifNull: [`$${key}`, 0] }, { $literal: operand }] };
      } else if (isJsonUpdateOp(value)) {
        const update = foldJson(value);
        if ('array' in update) {
          assignments[key] = arrayWrite(key, update.array);
        } else {
          Object.assign(assignments, jsonAssignments(key, update.object));
          unset.push(...update.object.unset.map((path) => `${key}.${path}`));
        }
      } else {
        assignments[key] = { $literal: value };
      }
    }
    return [...(hasKeys(assignments) ? [{ $set: assignments }] : []), ...unsetOf(unset)];
  }

  /** Refuses a key left to MongoDB that it cannot mint: only an `ObjectId`, read back as a string, so not a `Number`. */
  private assertMintableKey<E>(meta: EntityMeta<E>, field: FieldOptions): void {
    if (columnFamily(field.type) === 'string') {
      return;
    }
    throw new UqlUsageError(
      `'${entityName(meta)}.${soleIdOf(meta, 'MongoDB')}' is declared '${declaredTypeName(field.type)}' and left to the ` +
        'database, which MongoDB cannot do: the only key it generates is an ObjectId, read back as a string. ' +
        "Declare the key as a string, or give it an 'onInsert' generator.",
    );
  }

  public getPersistables<E extends Document, R extends EntityData<E> | UpdatePayload<E>>(
    meta: EntityMeta<E>,
    payload: R | R[],
    callbackKey: CallbackKey,
  ): Partial<E>[] {
    // What `columnOf` refuses, a write has to refuse too.
    const idKey = soleIdOf(meta, 'MongoDB');
    const payloads = fillOnFields(meta, payload, callbackKey);
    // Keys are resolved per document so heterogeneous payloads keep every provided field.
    const inserting = callbackKey === 'onInsert';
    // MongoDB has no defaults: what SQL stores in a field an insert leaves out is written here.
    const omitted = new Set(inserting ? fieldKeys(meta, (field) => omittedValue(field) !== undefined) : []);
    // A value-typed field stores the column's own JS value, as every SQL engine does.
    const persist = (key: FieldKey<E>, value: unknown) => {
      const codec = codecOf(findField(meta, key));
      return codec ? codec.to(value) : value;
    };
    const refKeys = referenceKeys(meta);
    return payloads.map((it) => {
      const valueOf = (key: FieldKey<E>) =>
        it[key] === undefined && omitted.has(key) ? omittedValue(fieldOf(meta, key)) : it[key];
      // The key is `_id` on an insert and immutable on an update, so it is left out of one: written under its
      // own name beside the `_id` the driver minted, it would be unreachable by the value the caller held.
      const id = inserting ? persist(idKey, valueOf(idKey)) : undefined;
      assertNoRaw(id, 'a write');
      if (inserting && id == null) {
        // Nothing gave the key a value, so the database is being asked to mint one.
        this.assertMintableKey(meta, fieldOf(meta, idKey));
      }
      const doc: Document = id == null ? {} : { [ID_KEY]: this.toWireId(id) };
      for (const key of new Set([...filterFieldKeys(meta, it, callbackKey), ...omitted])) {
        if (key === idKey) continue;
        const value = persist(key, valueOf(key));
        assertNoRaw(value, 'a write');
        doc[this.columnOf(meta, key)] = refKeys.has(key) ? this.toWireId(value) : value;
      }
      // Keyed by column, which the driver's types read as `E`'s keys: they name the same fields.
      return doc as Partial<E>;
    });
  }
}
