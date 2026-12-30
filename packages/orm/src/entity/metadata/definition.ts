import {
  contextKeys,
  EVERY_ROW_POLICY,
  POLICY_CONTEXT_KEY,
  POLICY_OPS,
  pairsRows,
  POLICY_SIDES,
  policyMeta,
  TENANT_POLICY,
  tenantPolicy,
  isRowSide,
  sidesOf,
  transitionsOf,
} from '../../query/policy.js';
import { findVectorIndex, fulltextWeights } from '../../query/search.js';
import { whereWith } from '../../query/where.js';
import { readsBeyondRow } from '../../query/whereReads.js';
import {
  type CheckOptions,
  type Column,
  COLUMN_OPTIONS,
  type EntityIndexInput,
  type EntityIndexOptions,
  type EntityMeta,
  type EntityOptions,
  type Except,
  type FieldKey,
  type FieldMeta,
  type Merge,
  type FieldOptions,
  type FilterOptions,
  type Policy,
  type PolicyOptions,
  type RowSide,
  type PolicyMeta,
  type HookDeclaration,
  type HookEvent,
  type HookRegistration,
  type HookFunction,
  type IdKey,
  type KeyMap,
  type RelationMeta,
  type RelationOptions,
  type RelationBuilder,
  type RelationRegistration,
  type DefinedClass,
  type DefineEntityOptions,
  type Brands,
  type EntityBrand,
  type ColumnRow,
  type DefinedFields,
  type DefinedKey,
  type DefinedRelation,
  type TriggerOptions,
  type Type,
  type AbstractType,
  REF_KEY,
  RelationAggregate,
  SECTION_ENTRY,
  type SectionEntry,
  type AggregateFields,
  type DefinedEntity,
  type AggregateView,
  type AggregateViewOptions,
  type FindView,
  type FindViewOptions,
  type ViewAggregate,
  type ViewFind,
  type ViewMeta,
  type ViewOptions,
  type StoredAggregateMeta,
  SOFT_DELETE_FILTER,
  PLAIN_VIEW_SECTIONS,
  VIEW_SECTIONS,
} from '../../type/index.js';
import {
  aggregateField,
  defaultReadKeys,
  fieldKeys,
  isInlinedExpression,
  storedAggregateOf,
} from '../../util/field.util.js';
import {
  fieldOptionConflict,
  hasKeys,
  indexRefs,
  memberRefs,
  normalizeIndexColumn,
  definedEntries,
  isRecord,
  isPlainObject,
} from '../../util/index.js';
import { UqlUsageError } from '../../util/uqlError.js';
import { type MemberRegistrations, ownRegistrations } from '../decorator/bag.js';
import { codecOf } from './codec.js';
import { type ViewSources } from './columnShape.js';
import { whyReadOnly, soleId } from './key.js';
import { queriedView, findRelation } from './lookup.js';
import { fillRelations, referenceKeys } from './relations.js';
import { storedAggregate } from './storedAggregate.js';
import { aggregateColumns, findColumns } from './viewColumns.js';

// oxlint-disable-next-line typescript/no-explicit-any -- heterogeneous registry - stores EntityMeta for all entity types
type Meta = Map<AbstractType<unknown>, EntityMeta<any>>;
/**
 * A map held on `globalThis` through the global symbol registry, so a single one survives multiple
 * evaluations of this module (HMR, duplicated/federated bundles, ESM+CJS dual-loading). The keys are
 * version-suffixed because v1 changed the `FieldOptions` shape: a tree holding both majors gets two
 * maps rather than one map with entries the other major cannot read.
 */
function globalMap<K, V>(key: string): Map<K, V> {
  const holder = globalThis as unknown as Record<symbol, Map<K, V>>;
  const symbol = Symbol.for(key);
  holder[symbol] ??= new Map();
  return holder[symbol];
}

const metas: Meta = globalMap('uql-orm/entity/metadata/v1');

function addField<E>(meta: EntityMeta<E>, key: string, opts: FieldOptions): void {
  const { entity } = meta;
  // A stored computed column is a real column and still needs a type; only an inlined one is exempt, its
  // expression being spliced in rather than declared, and a stored aggregate, whose relation settles its type.
  if (!opts.type && !opts.references && !isInlinedExpression(opts) && !storedAggregateOf(opts)) {
    throw new UqlUsageError(
      `'${entity.name}.${key}' needs a 'type'. Declare it - 'f.string()' - or point the field ` +
        "at another entity with 'f.references()', which resolves the column type from its primary key.",
    );
  }
  const conflict = fieldOptionConflict(opts);
  if (conflict) {
    throw new UqlUsageError(`'${entity.name}.${key}' ${conflict}.`);
  }
  // Flagged when the author gave `references` but no `type`, so schema generation knows to resolve the
  // column from the referenced primary key (picking up its `columnType`, length and chained keys)
  // instead of treating whatever ends up in `type` as deliberate.
  const field: FieldMeta = { name: key, ...opts, ...(!opts.type && { typeFromReference: true }) };
  // A literal default is stored as the column's own value, which the DDL and MongoDB's fill write.
  const codec = opts.of && opts.defaultValue !== undefined ? codecOf(field) : undefined;
  fieldStore(meta)[key] = codec ? { ...field, defaultValue: codec.to(opts.defaultValue) } : field;
}

/** `meta`'s fields as a store a key is written into: a generic entity's fields are read-only by type. */
function fieldStore<E>(meta: EntityMeta<E>): Record<string, FieldMeta | undefined> {
  return meta.fields;
}

/**
 * `opts` as the registry takes them: `mappedBy` and `references` read off their key maps down to the
 * names they give. The callbacks only read properties, so they run here, before any entity has to
 * exist, and the registry holds data alone.
 */
export function relationRegistration<T extends object, O>({
  mappedBy,
  references,
  ...opts
}: RelationOptions<T, O>): RelationRegistration {
  const joined = references?.(keyMap<O>(), keyMap<T>());
  return {
    ...opts,
    ...(mappedBy && { mappedBy: keyOf(mappedBy) }),
    ...(joined && { references: typeof joined === 'string' ? joined : [...joined] }),
  };
}

/** Every entity's key map: a callback only reads one property off it, and that property is its own key. */
function keyMap<E>(): KeyMap<E> {
  return KEY_MAP as KeyMap<E>;
}

/**
 * The member `pick` reads, `keyOf((post: KeyMap<Post>) => post.title)` answering `'title'`: how code generic over its
 * entity names one, since a selector follows a rename and a string does not.
 */
export function keyOf<E, K extends keyof E>(pick: (keys: KeyMap<E>) => K): K {
  return pick(keyMap<E>());
}

const KEY_MAP = new Proxy({}, { get: (_, key) => key });

function addRelation<E>(meta: EntityMeta<E>, key: string, registration: RelationRegistration): void {
  const { entity } = meta;
  if (typeof registration.entity !== 'function') {
    throw new UqlUsageError(`'${entity.name}.${key}' needs its target first, e.g. '@ManyToOne(() => Company)'.`);
  }
  if (registration.through && registration.references) {
    throw new UqlUsageError(
      `'${entity.name}.${key}' joins through a junction, whose column referencing each side is the join; ` +
        "'references' pairs the declaring entity's columns with the target's instead.",
    );
  }
  // Registration writes into a map declared as resolved: `getMeta` runs `fillRelations`, which settles
  // `references` or throws. Bridging the two shapes here is what lets every consumer read `RelationMeta`
  // without asserting.
  const relations = meta.relations as Record<string, RelationRegistration>;
  relations[key] = registration;
}

/**
 * Declares a composite index, its columns read off the entity's refs. `unique` and the authored column
 * sugar are normalized here, which is what lets the dialects render one shape instead of re-parsing it.
 */
function addIndex<E>(
  meta: EntityMeta<E>,
  { columns, include, where, [SECTION_ENTRY]: _entry, ...index }: SectionEntry<EntityIndexInput<E>, 'index'>,
): void {
  const entries = columns.map(normalizeIndexColumn);
  fulltextWeights({ type: index.type, entries });
  (meta.indexes ??= []).push({
    ...index,
    unique: index.unique ?? false,
    where,
    entries,
    include: include?.map((ref) => ref[REF_KEY]),
  });
}

/**
 * Registers a trigger, its watched columns read off the entity's refs so a rename reaches them and a
 * column the entity has not got does not compile. Appended, since triggers fire in the order written.
 */
function addTrigger<E>(
  meta: EntityMeta<E>,
  { [SECTION_ENTRY]: _entry, ...trigger }: SectionEntry<TriggerOptions<E>, 'trigger'>,
): void {
  const { entity } = meta;
  // The type already refuses an empty map; this is the same answer for plain JavaScript.
  if (typeof trigger.run !== 'function' && !hasKeys(trigger.run)) {
    throw new UqlUsageError(`'${entity.name}' has a trigger whose body names at least one engine to run on`);
  }
  assertUnnamed(meta, 'trigger', meta.triggers, trigger.name);
  (meta.triggers ??= []).push({ ...trigger, of: trigger.of?.map((ref) => ref[REF_KEY]) });
}

function addFilter<E>(meta: EntityMeta<E>, name: string, opts: FilterOptions<E>): void {
  const { entity } = meta;
  if (name === SOFT_DELETE_FILTER) {
    throw new UqlUsageError(
      `'${entity.name}' filter name '${SOFT_DELETE_FILTER}' is reserved; a 'softDelete()' column registers it`,
    );
  }
  // Widened for a caller the types did not reach: a filter that held security is a policy now.
  if (Object.hasOwn(opts, 'security')) {
    throw new UqlUsageError(
      `'${entity.name}' filter '${name}' names security: what must hold whatever a call asks is a policy, in .policies()`,
    );
  }
  (meta.filters ??= {})[name] = opts;
}

/** What a policy states: anything else is refused, never ignored, since an ignored condition reaches more rows. */
const POLICY_KEYS = { allow: true, must: true, ops: true, when: true, name: true } as const satisfies Record<
  keyof PolicyOptions<object> | 'allow' | 'must',
  true
>;

/**
 * Refuses a policy's rows read where none can be: a side none of its statements has; one inside a relation or another
 * side; and a pair of both rows anywhere but a `must` holding updates alone.
 */
function assertSides<E>(meta: EntityMeta<E>, policy: PolicyMeta<E>): void {
  const { entity } = meta;
  for (const side of sidesOf(policy.where)) {
    if (!policy.ops.some((op) => POLICY_SIDES[op][side])) {
      const verb = side === '$old' ? 'finds' : 'writes';
      throw new UqlUsageError(
        `'${entity.name}' has a policy holding ${policy.ops.join(', ')} that reads '${side}', a row none of them ${verb}`,
      );
    }
  }
  const buried = buriedSide(meta, policy.where);
  if (buried) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy reading '${buried}' inside a relation or another row: state it at the predicate's root`,
    );
  }
  const transitions = transitionsOf(policy.where);
  if (!transitions.length) {
    return;
  }
  if (policy.effect !== 'must' || !policy.ops.every(pairsRows)) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy pairing the row as found with the row as written: only a must holding updates alone may`,
    );
  }
  if (transitions.some((transition) => readsBeyondRow(meta, transition))) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy pairing both rows through a relation or SQL: a transition reads the entity's own fields`,
    );
  }
}

/** A side `where` reads inside a relation's predicate or another side's, where none is read. */
function buriedSide<E>(meta: EntityMeta<E>, where: unknown, buried = false): RowSide | undefined {
  if (Array.isArray(where)) {
    return where.map((item) => buriedSide(meta, item, buried)).find(Boolean);
  }
  if (!isPlainObject(where)) {
    return undefined;
  }
  for (const [key, value] of Object.entries(where)) {
    if (isRowSide(key) && buried) {
      return key;
    }
    const deeper = buried || isRowSide(key) || !!findRelation(meta, key);
    const found = buriedSide(meta, value, deeper);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Registers a policy, refusing one stating no single effect, a name taken and a statement no policy holds. */
function addPolicy<E>(meta: EntityMeta<E>, declared: Policy<E>): void {
  const { entity } = meta;
  const stray = Object.keys(declared).find((key) => !Object.hasOwn(POLICY_KEYS, key));
  if (stray !== undefined) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy stating '${stray}': a policy states allow or must, with ops, when and name`,
    );
  }
  const policy = policyMeta(declared);
  if (!policy || (declared.allow !== undefined && declared.must !== undefined)) {
    throw new UqlUsageError(`'${entity.name}' has a policy stating none or both of allow and must: state one`);
  }
  const unknown = policy.ops.find((op) => !POLICY_OPS.includes(op));
  if (unknown !== undefined || !policy.ops.length) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy holding '${String(unknown ?? 'no statement')}': name read, insert, update or delete`,
    );
  }
  assertSides(meta, policy);
  if (policy.name === TENANT_POLICY || policy.name === EVERY_ROW_POLICY) {
    throw new UqlUsageError(`'${entity.name}' policy name '${policy.name}' is reserved for the policies uql derives`);
  }
  assertUnnamed(meta, 'policy', meta.policies, policy.name);
  const misnamed = [...contextKeys(policy.where), ...Object.keys(policy.when ?? {})].find(
    (key) => !POLICY_CONTEXT_KEY.test(key),
  );
  if (misnamed !== undefined) {
    throw new UqlUsageError(
      `'${entity.name}' has a policy reading context key '${misnamed}': name keys as identifiers`,
    );
  }
  (meta.policies ??= []).push(policy);
}

/** The one field of `meta` `marks` picks, refusing a second: a row has one of each `option`. */
function soleMarked<E>(
  meta: EntityMeta<E>,
  option: 'softDelete' | 'tenant' | 'version',
  marks: (field: FieldMeta) => unknown,
): FieldKey<E> | undefined {
  const keys = fieldKeys(meta, marks);
  if (keys.length > 1) {
    throw new UqlUsageError(`'${meta.entity.name}' must have at most one field with '${option}'`);
  }
  return keys[0];
}

/** Refuses `name` where one of `taken`, the entity's triggers or policies, already has it. */
function assertUnnamed(
  { entity }: { readonly entity: AbstractType<unknown> },
  kind: 'trigger' | 'policy',
  taken: readonly { readonly name?: string }[] | undefined,
  name: string | undefined,
): void {
  if (name && taken?.some((it) => it.name === name)) {
    throw new UqlUsageError(`'${entity.name}' already has a ${kind} named '${name}'`);
  }
}

/** Registers the fields, relations and hooks decorators or `defineEntity` declared, before anything is finalized. */
function applyMembers<E>(meta: EntityMeta<E>, members: Partial<MemberRegistrations> | undefined): void {
  for (const [key, spec] of definedEntries(members?.fields ?? {})) {
    addField(meta, key, spec);
  }
  for (const [key, spec] of definedEntries(members?.relations ?? {})) {
    addRelation(meta, key, spec);
  }
  for (const [event, hooks] of definedEntries(members?.hooks ?? {})) {
    const runs = hooks.map((hook) => resolvedHook(meta.entity, event, hook));
    ((meta.hooks ??= {})[event] ??= []).push(...runs);
  }
}

/** A hook method, run with the row as `this`, read off `entity` so an entity overriding it runs its own. */
function methodHook<E>(entity: AbstractType<E>, event: HookEvent, methodName: string): HookRegistration {
  // A prototype is typed `any`, so what is read off it is typed here, where it enters.
  const prototype: Record<string, unknown> = entity.prototype;
  const method = prototype[methodName];
  if (typeof method !== 'function') {
    throw new UqlUsageError(`'${entity.name}' runs '${methodName}' on ${event}, but has no such method`);
  }
  return { methodName, run: (row, ctx) => method.call(row, ctx) };
}

/**
 * A hook naming a method, by any name, `''` included, is read off `entity` again as {@link methodHook} does, so an
 * entity overriding it runs its own; a hook given as a function is kept as it is.
 */
function resolvedHook<E>(
  entity: AbstractType<E>,
  event: HookEvent,
  hook: HookDeclaration | HookRegistration,
): HookRegistration {
  if (!('run' in hook)) {
    return methodHook(entity, event, hook.methodName);
  }
  return 'methodName' in hook && hook.methodName !== undefined ? methodHook(entity, event, hook.methodName) : hook;
}

/** A row as the registry reads it, every key a column's. */
type ErasedRow = Readonly<Record<string, unknown>>;

/** A defined entity's relations as the registry reads them. */
type ErasedRelations = Readonly<Record<string, () => DefinedRelation<ErasedRow>>>;

/** What a defined entity's sections declared, as the registry reads them. */
type ErasedSections = {
  computed?: (refs: object) => Readonly<Record<string, Column>>;
  indexes?: EntityOptions<object>['indexes'];
  checks?: EntityOptions<object>['checks'];
  triggers?: EntityOptions<object>['triggers'];
  filters?: EntityOptions<object>['filters'];
  policies?: EntityOptions<object>['policies'];
  hooks?: { readonly [E in HookEvent]?: readonly HookFunction[] };
  relations?: (rel: RelationBuilder<object>) => ErasedRelations;
  aggregates?: (refs: object) => AggregateFields;
};

/** A defined class as the registry reads it, abstract or not. */
type ErasedClass = DefinedClass<object, unknown, unknown, boolean>;

/** `defineEntity`'s options as the registry reads them, its row erased to {@link ErasedRow}. */
type ErasedOptions = Merge<
  DefineEntityOptions<DefinedFields>,
  {
    readonly extends?: ErasedClass;
    readonly readOnly?: true;
    readonly fields: Readonly<Record<string, Column>>;
  }
>;

/**
 * What a defined entity declared: its sections are open while its meta is `'declared'`, its relations are read on
 * first lookup of it or of an entity extending it, once each target exists, and its columns are a view's off its query.
 */
type DeclaredEntity = {
  readonly options: ErasedOptions;
  readonly sections: ErasedSections;
  readonly columns: () => Record<string, FieldOptions>;
  readonly view?: ViewMeta;
};

const declaredEntities = new WeakMap<object, DeclaredEntity>();

type DeclaredRow<F extends DefinedFields, B, R> = Except<B, EntityBrand & keyof B> & ColumnRow<F> & Brands<F, B, R>;

/**
 * Declares an entity by its options and returns its class, whose row type the columns derive, so nothing is
 * written twice: its columns now, then each section, `.indexes()` and so on, `.relations()` last but for
 * `.filters()`. It registers on first read, with every section in, and its relations once each target exists.
 */
export function defineEntity<const F extends DefinedFields, B = object, BK = unknown, BC = unknown>(
  options: DefineEntityOptions<F, B, BK, BC> & { readonly abstract: true },
): DefinedEntity<DeclaredRow<F, B, undefined>, DefinedKey<F, BK>, BC & ColumnRow<F>, B, true>;
export function defineEntity<
  const F extends DefinedFields,
  B = object,
  BK = unknown,
  BC = unknown,
  R extends true | undefined = undefined,
>(
  options: DefineEntityOptions<F, B, BK, BC, R>,
): DefinedEntity<DeclaredRow<F, B, R>, DefinedKey<F, BK>, BC & ColumnRow<F>, B>;
export function defineEntity(options: ErasedOptions): ErasedClass {
  return declareClass(options, SECTIONS, () => fieldsOf(options.name, options.fields));
}

/**
 * Declares a view by its query and returns its class, whose row type the query derives: an aggregate or a find over
 * `from`. Read-only, and read by its query, or from the table it refreshes where materialized. See architecture/views.md.
 */
export function defineView<S extends object, const Q extends ViewAggregate<S>, M extends boolean = false>(
  options: AggregateViewOptions<S, Q, M>,
): AggregateView<S, Q, M>;
export function defineView<S extends object, const Q extends ViewFind<S>, M extends boolean = false>(
  options: FindViewOptions<S, Q, M>,
): FindView<S, Q, M>;
export function defineView(options: ErasedViewOptions): ErasedClass {
  const { name, table, schema, wire, from, materialized } = options;
  const common = { from, ...(materialized && { materialized }) };
  const view: ViewMeta =
    options.aggregate === undefined
      ? { ...common, kind: 'find', query: options.find }
      : { ...common, kind: 'aggregate', query: options.aggregate };
  const declared: ErasedOptions = { name, table, schema, wire, readOnly: true, fields: {} };
  const sections = materialized ? VIEW_SECTIONS : PLAIN_VIEW_SECTIONS;
  return declareClass(declared, sections, () => viewFields(view), view);
}

/**
 * Declares a class whose sections stay open until its first read registers it. Its columns are a thunk, so only
 * `defineView` reaches the view's derivation, and a bundle defining none leaves it out.
 */
function declareClass(
  options: ErasedOptions,
  sections: readonly Section[],
  columns: () => Record<string, FieldOptions>,
  view?: ViewMeta,
): ErasedClass {
  const base = options.extends ?? Object;
  // Its rows are read by key alone, which is what the registry types erased options' columns by.
  const entity = {
    [options.name]: class extends base {
      [key: string]: unknown;
    },
  }[options.name];
  metas.set(entity, { ...emptyMeta(entity), stage: 'declared' });
  declaredEntities.set(entity, { options, sections: {}, columns, ...(view && { view }) });
  for (const section of sections) {
    Object.defineProperty(entity, section, {
      value(this: AbstractType<object>, declared: unknown, aggregates?: unknown) {
        declareSection(this, section, declared);
        if (section === 'relations' && aggregates) {
          declareSection(this, 'aggregates', aggregates);
        }
        return this;
      },
    });
  }
  return entity;
}

/** The sections a defined entity declares as methods. `aggregates` is no method: `relations` takes it as its second argument. */
const SECTIONS = ['computed', 'indexes', 'checks', 'triggers', 'filters', 'policies', 'hooks', 'relations'] as const;

type Section = (typeof SECTIONS)[number];

/** `defineView`'s options as the registry reads them, each query erased. */
type ErasedViewOptions = ViewOptions & { readonly from: () => AbstractType<object> } & (
    | { readonly aggregate: ViewAggregate<object>; readonly find?: undefined }
    | { readonly find: ViewFind<object>; readonly aggregate?: undefined }
  );

/** Records one section of a pending defined entity, refusing a second of it and one declared after the entity was read. */
function declareSection(entity: AbstractType<object>, section: string, declared: unknown): void {
  const pending = pendingEntity(entity);
  if (!pending) {
    throw new UqlUsageError(`'${entity.name}' was read already: declare its ${section} before its first use`);
  }
  if (section in pending.sections) {
    throw new UqlUsageError(`'${entity.name}' declares its ${section} twice: declare them in one call`);
  }
  Object.assign(pending.sections, { [section]: declared });
}

/** What `entity` declared with `defineEntity`, while it is not registered yet. */
function pendingEntity(entity: AbstractType<unknown>): DeclaredEntity | undefined {
  return metas.get(entity)?.stage === 'declared' ? declaredEntities.get(entity) : undefined;
}

/** Registers a pending defined entity, its base's first; a failure leaves it pending, so a later read reports it again. */
function settleEntity(entity: AbstractType<unknown>): void {
  const pending = pendingEntity(entity);
  if (!pending) {
    return;
  }
  const { options, sections, columns, view } = pending;
  const fields = columns();
  const refs = memberRefs();
  for (const added of [
    fieldsOf(options.name, sections.computed?.(refs) ?? {}),
    fieldsOf(options.name, readAggregates(sections.aggregates, refs)),
  ]) {
    const taken = Object.keys(added).find((key) => key in fields);
    if (taken) {
      throw new UqlUsageError(`'${options.name}.${taken}' is declared twice: name each member once`);
    }
    Object.assign(fields, added);
  }
  registerEntity(
    entity,
    {
      name: options.table,
      schema: options.schema,
      abstract: options.abstract,
      wire: options.wire,
      readOnly: options.readOnly,
      view,
      indexes: sections.indexes,
      checks: sections.checks,
      triggers: sections.triggers,
      filters: sections.filters,
      policies: sections.policies,
    },
    {
      fields,
      hooks: Object.fromEntries(
        definedEntries(sections.hooks ?? {}).map(([event, runs]) => [event, runs.map((run) => ({ run }))]),
      ),
    },
  );
}

/**
 * Refuses a materialized view refreshed past a source's policies unless it holds its own: a refresh computes every
 * row, under no caller, so a source's policies cannot hold its rows. A plain view it reads passes its source's on.
 */
function assertOwnPolicies<E>(meta: EntityMeta<E>, view: ViewMeta): void {
  if (meta.policies?.length) {
    return;
  }
  const holder = policyHolder(registeredMeta(view.from()));
  if (holder) {
    throw new UqlUsageError(
      `'${meta.entity.name}' is refreshed past the policies of '${holder.entity.name}': declare its own, which hold its rows`,
    );
  }
}

/** The entity whose policies hold `meta`'s rows: its own, or through the plain views it reads, its source's. */
function policyHolder(meta: EntityMeta<object>): EntityMeta<object> | undefined {
  const read = queriedView(meta);
  return meta.policies?.length ? meta : read && policyHolder(registeredMeta(read.from()));
}

/** A view's columns, off its query over its source, whose relations it may group through. */
function viewFields(view: ViewMeta): Record<string, FieldOptions> {
  const source = registeredMeta(view.from());
  return view.kind === 'aggregate'
    ? aggregateColumns(source, view.query, VIEW_SOURCES)
    : findColumns(source, view.query, VIEW_SOURCES);
}

/** How a view reads its sources: their registered meta, and the entity whose key each column holds. */
const VIEW_SOURCES: ViewSources = {
  metaOf: registeredMeta,
  keyOwnerOf(meta, key) {
    const { entity } = meta;
    return soleId(meta)?.key === key && isConcrete(entity) ? () => entity : referenceKeys(meta).get(key);
  },
};

/** An index as a section's `index(columns, options)` writes it, a bare string its name. */
function indexEntry<E>(
  columns: EntityIndexInput<E>['columns'],
  options?: string | EntityIndexOptions<E>,
): SectionEntry<EntityIndexInput<E>, 'index'> {
  const stated = typeof options === 'string' ? { name: options } : options;
  return { ...stated, columns, [SECTION_ENTRY]: 'index' };
}

function checkEntry<E>(where: CheckOptions<E>['where'], name?: string): SectionEntry<CheckOptions<E>, 'check'> {
  return { where, ...(name !== undefined && { name }), [SECTION_ENTRY]: 'check' };
}

function triggerEntry<E>(trigger: TriggerOptions<E>): SectionEntry<TriggerOptions<E>, 'trigger'> {
  return { ...trigger, [SECTION_ENTRY]: 'trigger' };
}

/** The fields a section's values define: a column's options, or an aggregate, which reads as a computed column. */
function fieldsOf(name: string, values: Readonly<Record<string, unknown>>): Record<string, FieldOptions> {
  return Object.fromEntries(
    Object.entries(values).map(([key, field]): [string, FieldOptions] => {
      if (field instanceof RelationAggregate) {
        return [key, aggregateField(field)];
      }
      // The types refuse anything else, but for an aggregate thunk, whose constraint cannot read what it returns.
      if (!isColumn(field)) {
        throw new UqlUsageError(`'${name}.${key}' is neither a column nor an aggregate: declare it as one`);
      }
      return [key, field[COLUMN_OPTIONS]];
    }),
  );
}

function isColumn(field: unknown): field is Column {
  return isRecord(field) && COLUMN_OPTIONS in field;
}

/** A relation's aggregate fields, each a thunk read lazily; a value that is no thunk is passed on to be refused. */
function readAggregates(aggregates: ErasedSections['aggregates'], refs: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(aggregates?.(refs) ?? {}).map(([key, read]) => [key, typeof read === 'function' ? read() : read]),
  );
}

const RELATION_BUILDER: RelationBuilder<object> = {
  oneToOne: (target, options) => ({ target, cardinality: '11', options }),
  manyToOne: (target, options) => ({ target, cardinality: 'm1', options }),
  oneToMany: (target, options) => ({ target, cardinality: '1m', options }),
  manyToMany: (target, options) => ({ target, cardinality: 'mm', options }),
};

/**
 * Settles an entity's relations, once: those `defineEntity` declared, read now that each target exists, beside those its decorators
 * registered, then a copy of each its base settled that it does not declare itself. The one place either form
 * inherits a relation. Marked after, so a read after a failure reports the same mistake again.
 */
function settleRelations<E>(meta: EntityMeta<E>): void {
  if (meta.stage === 'settled' || meta.stage === 'resolved') {
    return;
  }
  const parent = parentOf(meta.entity);
  const inherited: EntityMeta<object>['relations'] =
    parent && parent !== Object ? registeredMeta(parent).relations : {};
  const declared = declaredEntities.get(meta.entity)?.sections.relations;
  for (const [key, read] of Object.entries(declared?.(RELATION_BUILDER) ?? {})) {
    const { target, cardinality, options } = read();
    addRelation(
      meta,
      key,
      relationRegistration<ErasedRow, object>({
        ...options,
        cardinality,
        entity: () => relationTable<ErasedRow>(target),
      }),
    );
  }
  // A copy per entity: resolving a relation writes the columns it joins on into it, and those are the resolving
  // entity's, so one shared object would leave every later entity without them.
  meta.relations = bareMap(
    Object.fromEntries(
      definedEntries<string, RelationMeta>(inherited).map(([key, relation]) => [key, { ...relation }]),
    ),
    meta.relations,
  );
  meta.stage = 'settled';
}

/** What registration reads: a decorator's options, read-only and view as the registry states them for either form. */
type RegistrationOptions<E> = Merge<EntityOptions<E>, { readonly readOnly?: true; readonly view?: ViewMeta }>;

/**
 * The registration both forms share, a defined entity's `members` given as the decorators would register them. Built
 * apart and stored once it passes, so a rejected definition leaves the registry as it was.
 */
export function registerEntity<E>(
  entity: AbstractType<E>,
  opts: RegistrationOptions<E> = {},
  members?: Partial<MemberRegistrations>,
): EntityMeta<E> {
  // A dotted name reads like a schema and is not one: it escapes as a single identifier, so the
  // statement builds and then fails at the database. `schema` is the way to say it.
  const table = opts.name ?? entity.name;
  if (table.includes('.')) {
    const [schema, ...rest] = table.split('.');
    throw new UqlUsageError(
      `'${entity.name}' has a dotted name '${table}'. Name the schema separately as ` +
        `{ schema: '${schema}', name: '${rest.join('.')}' }.`,
    );
  }
  const meta = emptyMeta(entity);
  applyMembers(meta, members);
  // Unnamed checks are named by the generator, as unnamed indexes are.
  for (const check of opts.checks?.(memberRefs<E>(), checkEntry) ?? []) {
    (meta.checks ??= []).push({ name: check.name, where: check.where });
  }
  for (const index of opts.indexes?.(indexRefs<E>(), indexEntry) ?? []) {
    addIndex(meta, index);
  }
  for (const trigger of opts.triggers?.(memberRefs<E>(), triggerEntry) ?? []) {
    addTrigger(meta, trigger);
  }
  for (const [name, filter] of definedEntries(opts.filters ?? {})) {
    addFilter(meta, name, filter);
  }
  for (const policy of opts.policies ?? []) {
    addPolicy(meta, policy);
  }

  // `derivedName` records that the class name stood in, which is what a naming strategy derives from.
  meta.name = table;
  meta.derivedName = opts.name === undefined;
  meta.schema = opts.schema;
  meta.abstract = opts.abstract;
  meta.wire = opts.wire;
  inheritFrom(meta, parentOf(entity));

  if (!hasKeys(meta.fields)) {
    throw new UqlUsageError(`'${entity.name}' must have fields`);
  }
  for (const [key, field] of definedEntries(meta.fields)) {
    const ranked = field.distance && findVectorIndex(meta, key)?.distance;
    if (ranked && ranked !== field.distance) {
      throw new UqlUsageError(
        `'${entity.name}.${key}' measures by '${field.distance}', but its vector index ranks by '${ranked}': name one metric`,
      );
    }
  }

  // Each marker is derived from the inheritance-merged fields, own and inherited alike, and marks one field at most.
  // Soft delete registers the reserved `softDelete` filter (see addFilter), so it never clobbers a user's own.
  const softDelete = soleMarked(
    meta,
    'softDelete',
    ({ softDelete }) => softDelete !== undefined && softDelete !== false,
  );
  if (softDelete) {
    meta.softDelete = softDelete;
    (meta.filters ??= {})[SOFT_DELETE_FILTER] = { where: whereWith(softDelete, null), default: true };
  }

  // The tenant: a `must` holding each row to the context's tenant, replacing an inherited one.
  const tenant = soleMarked(meta, 'tenant', (field) => field.tenant !== undefined);
  if (tenant) {
    const contextKey = meta.fields[tenant]!.tenant!;
    if (!POLICY_CONTEXT_KEY.test(contextKey)) {
      throw new UqlUsageError(
        `'${entity.name}' reads its tenant off context key '${contextKey}': name it as an identifier`,
      );
    }
    const own = (meta.policies ?? []).filter((policy) => policy.name !== TENANT_POLICY);
    meta.policies = [tenantPolicy(tenant, contextKey), ...own];
  }

  // The optimistic lock, a default stated rather than implied: the DDL default covers a row written around the ORM,
  // and `onInsert` covers MongoDB, which has no DDL to default, so every backend starts a row at the same 0.
  const version = soleMarked(meta, 'version', (field) => field.version);
  if (version) {
    meta.version = version;
    meta.fields[meta.version] = { ...meta.fields[meta.version]!, defaultValue: 0, onInsert: 0 };
  }

  if (opts.view) {
    meta.view = opts.view;
    if (opts.view.materialized) {
      assertOwnPolicies(meta, opts.view);
    }
  }

  meta.ids = getIdKeys(meta);
  if ((opts.readOnly || !meta.ids.length) && !meta.abstract) {
    meta.readOnly = true;
    if (meta.wire && meta.wire.some((access) => access !== 'read')) {
      throw new UqlUsageError(`'${entity.name}' ${whyReadOnly(meta)}: its wire takes 'read' alone`);
    }
  }

  metas.set(entity, meta);
  return meta;
}

/**
 * Forgets an entity, and reports whether there was one - for a registry that grows at runtime, where a
 * deleted content type would otherwise keep its metadata for the life of the process. Nothing rewrites
 * what pointed at it, and a decorated class does not come back (its decorators drained at first
 * registration). See the Runtime Entities guide.
 */
export function removeEntity<E>(entity: AbstractType<E>): boolean {
  return metas.delete(entity);
}

export function getEntities(): Type<object>[] {
  for (const entity of metas.keys()) {
    settleEntity(entity);
  }
  return [...metas.values()]
    .filter((meta) => meta.name !== undefined)
    .map((meta) => meta.entity)
    .filter(isConcrete);
}

/** The class a defined relation targets, refused where it is abstract: a relation needs a table to join. */
function relationTable<E extends object>(target: AbstractType<E>): Type<E> {
  if (!isConcrete(target)) {
    throw new UqlUsageError(`'${target.name}' is abstract: a relation needs a table to join`);
  }
  return target;
}

/** Whether `entity` is concrete: not marked abstract, so a query can take it. */
function isConcrete<E extends object>(entity: AbstractType<E>): entity is Type<E> {
  return !metas.get(entity)?.abstract;
}

/** The materialized views among `entities`, each after the views it reads, the order a migration fills them in. */
export function refreshOrder(entities: readonly AbstractType<object>[]): EntityMeta<object>[] {
  return entities
    .map((entity) => registeredMeta(entity))
    .filter((meta) => meta.view?.materialized)
    .sort((a, b) => viewDepth(a) - viewDepth(b));
}

/** How many views `meta` reads through to reach a table's rows. */
function viewDepth(meta: EntityMeta<object>): number {
  return meta.view ? 1 + viewDepth(registeredMeta(meta.view.from())) : 0;
}

/** Whether `entity` is a table in the database: concrete, and no plain view, which is read by its query. */
export function isTable(entity: AbstractType<object>): boolean {
  const meta = registeredMeta(entity);
  return !meta.abstract && !queriedView(meta);
}

/**
 * `own` over `base` with no prototype, so a key a client sends reads a member or nothing, never one of `Object`'s. Taken
 * off a filled object: one created with none builds a small entity's insert slower on V8.
 */
function bareMap<T extends object>(base?: object, own?: object): T {
  return Object.setPrototypeOf({ ...base, ...own }, null);
}

function emptyMeta<E>(entity: AbstractType<E>): EntityMeta<E> {
  return { entity, ids: [], fields: bareMap(), relations: bareMap() };
}

export function getMeta<E>(entity: AbstractType<E>): EntityMeta<E> {
  const resolved = metas.get(entity);
  if (resolved?.stage === 'resolved') {
    return resolved;
  }
  const meta = registeredMeta(entity);
  if (meta.abstract) {
    throw new UqlUsageError(`'${entity.name}' is abstract: read an entity extending it`);
  }
  // Stamped once finalizing succeeds, so a read after a failure reports the same mistake again. Finalizing
  // reads other entities without resolving them, so no entity is ever read half resolved.
  fillRelations(meta);
  settleStoredAggregates(meta);
  meta.readKeys = defaultReadKeys(meta);
  // A column `references` names is a foreign key with or without a relation over it, and one cannot point
  // at a composite key: refused on first read, as a relation that cannot join is, not at the schema build.
  meta.referenceKeys = referenceKeys(meta);
  meta.stage = 'resolved';
  return meta;
}

/** The metadata `entity` registered, however much of it is resolved. */
export function registeredMeta<E>(entity: AbstractType<E>): EntityMeta<E> {
  settleEntity(entity);
  const meta = metas.get(entity);
  if (!meta) {
    throw new UqlUsageError(`'${entity.name}' is not an entity`);
  }
  settleRelations(meta);
  return meta;
}

/**
 * Each stored aggregate's column, typed by what it answers now that its relation resolves, as a view's columns are,
 * and how its triggers keep it, read once for every engine and schema build.
 */
function settleStoredAggregates<E>(meta: EntityMeta<E>): void {
  const store = fieldStore(meta);
  const kept: StoredAggregateMeta[] = [];
  for (const [key, field] of definedEntries(meta.fields)) {
    const stored = storedAggregate(meta, key, VIEW_SOURCES);
    if (stored) {
      store[key] = { ...field, ...stored.column };
      kept.push(stored.kept);
    }
  }
  if (kept.length) {
    meta.storedAggregates = kept;
  }
}

/** Every key the entity marks, in declaration order. More than one is a composite primary key. */
function getIdKeys<E>(meta: EntityMeta<E>): IdKey<E>[] {
  return fieldKeys(meta, (field) => field.isId) as IdKey<E>[];
}

/**
 * Merges `ancestor` and its ancestors into `meta`, nearest first, draining an undecorated base's
 * registrations. Walks the class chain, since not every compiler chains decorator metadata.
 */
function inheritFrom<E>(meta: EntityMeta<E>, ancestor: AbstractType<object> | undefined): void {
  for (let parent = ancestor; parent && parent !== Object; parent = parentOf(parent)) {
    const base = parent as AbstractType<E>;
    settleEntity(base);
    const baseMeta = metas.get(base) ?? emptyMeta(base);
    metas.set(base, baseMeta);
    applyMembers(baseMeta, ownRegistrations(base));
    if (baseMeta.view) {
      throw new UqlUsageError(`'${meta.entity.name}' extends '${base.name}', a view: an entity extends an entity`);
    }
    extendMeta(meta, baseMeta);
  }
}

/** The class `entity` extends, `Object` where it extends nothing. */
function parentOf(entity: AbstractType<unknown>): AbstractType<object> | undefined {
  return Object.getPrototypeOf(entity.prototype)?.constructor;
}

function extendMeta<E>(target: EntityMeta<E>, source: EntityMeta<E>): void {
  const sourceFields = { ...source.fields };
  // A subclass declaring its own primary key drops the parent's - every column of it, or a composite
  // parent would leave its remaining keys marked and silently widen the child's key.
  if (getIdKeys(target).length) {
    for (const key of getIdKeys(source)) {
      delete sourceFields[key];
    }
  }
  target.fields = bareMap(sourceFields, target.fields);
  target.wire ??= source.wire;

  // Inherit user-defined filters from the parent (child overrides by name). The built-in soft-delete
  // filter + `meta.softDelete` are (re)derived from the merged fields at registration.
  if (source.filters) {
    target.filters = { ...source.filters, ...target.filters };
  }

  // A base's hooks fire first, as its triggers do: they are the entries written before the child's own.
  for (const [event, sourceList] of definedEntries(source.hooks ?? {})) {
    const rebound = sourceList.map((hook) => resolvedHook(target.entity, event, hook));
    (target.hooks ??= {})[event] = inheritedEntries(rebound, target.hooks?.[event], (hook) => hook.methodName);
  }
  target.indexes = inheritedEntries(source.indexes, target.indexes, (index) => index.name);
  target.checks = inheritedEntries(source.checks, target.checks, (check) => check.name);
  target.policies = inheritedEntries(source.policies, target.policies, (policy) => policy.name);
  target.triggers = inheritedEntries(source.triggers, target.triggers, (trigger) => trigger.name);
}

/** `source`'s entries ahead of `own`, each once, and a same-named `own` entry replaces its base's. */
function inheritedEntries<T extends object>(
  source: readonly T[] | undefined,
  own: readonly T[] | undefined,
  nameOf: (entry: T) => string | undefined,
): T[] | undefined {
  if (!source?.length) {
    return own && [...own];
  }
  const taken = new Set((own ?? []).map(nameOf));
  const inherited = source.filter((entry) => nameOf(entry) === undefined || !taken.has(nameOf(entry)));
  return [...new Set([...inherited, ...(own ?? [])])];
}
