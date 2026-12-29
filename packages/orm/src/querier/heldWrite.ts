import { besideRowsWritten, getContext } from '../context/context.js';
import { getMeta } from '../entity/metadata/definition.js';
import { queriedView } from '../entity/metadata/lookup.js';
import {
  type EntityAccess,
  type EntityData,
  type EntityId,
  type EntityMeta,
  type FieldKey,
  PAST_POLICIES,
  type QueryWhere,
  type StatementOptions,
  type Type,
  type UpdatePayload,
} from '../type/index.js';
import { applyFilters } from '../util/dialect.util.js';
import { fieldKeys, isWrittenOn } from '../util/field.util.js';
import {
  type BoundWhere,
  conjunctParts,
  movesRefused,
  oldReads,
  onWritten,
  pairsRows,
  type PolicyEnforcement,
  policyTransitions,
} from '../util/policy.util.js';
import { readBack, type ReadBack, type ScopeOf, tableKey } from '../util/policyGraph.util.js';
import { whereEach, whereIds, whereNone } from '../util/query.util.js';
import { rowKey } from '../util/rowKey.util.js';
import { UqlSecurityError, UqlUsageError } from '../util/uqlError.js';
import { guardRows, isScalarValue } from './guardWrite.js';

/** A read of rows as they are stored, past their filters and policies: what checks a write the policies settled. */
export const AS_STORED: StatementOptions = { filters: false, [PAST_POLICIES]: true };

/** The ids of the rows a write wrote, `undefined` for one it cannot name. */
type WrittenIds<E> = readonly (EntityId<E> | undefined)[];

/** What a write run as its policies ask is told of it. */
type HeldRun<E, T> = {
  /** The rows an update found before writing them. An insert names none, each row it writes being new. */
  readonly found?: readonly EntityId<E>[];
  /** The ids of the rows it wrote, off what it answered. */
  written(result: T): WrittenIds<E>;
};

/** A write run as its policies ask, see {@link heldWrite}. */
export type HeldWrite<E> = {
  <T>(run: () => Promise<T>, of: HeldRun<E, T>): Promise<T>;
  /** Whether it reads rows around the write. */
  readonly reads: boolean;
  /** How many rows one check takes: bounded where it names each to every relation it reads back through. */
  readonly rowsPerCheck: number;
};

/** The rows a check reading its own table back takes at once, each bound to it again by every such relation. */
const ROWS_READ_BACK = 250;

/** The {@link rowKey} of the row `id` names. */
function keyOf<E>(meta: EntityMeta<E>, id: EntityId<E>): string {
  return rowKey(whereIds(meta, id), meta.ids);
}

/** What checking a write asks of the querier running it: reads of rows {@link AS_STORED}, undone with the write. */
type WriteHost<E> = {
  /** Runs `work` so its failure undoes it alone, in a transaction its caller goes on with too, else refuses it. */
  undoable<T>(work: () => Promise<T>): Promise<T>;
  /** The {@link rowKey}s of the rows among `ids` holding `where`. */
  keysHolding(ids: readonly EntityId<E>[], where: QueryWhere<E>): Promise<ReadonlySet<string>>;
  /** How many rows among `ids` hold every one of `where`. */
  countHolding(ids: readonly EntityId<E>[], where: readonly QueryWhere<E>[]): Promise<number>;
};

/** What a row an update found owes its transitions once written: its signature, and the conditions left for it. */
type Owed<E> = { signature: string; readonly left: QueryWhere<E>[] };

/**
 * How a statement doing `write` to `rows` runs where this pool reads rows to hold it to the check {@link guardWrite}
 * answers and, for an update, to the transitions: alone where neither applies; else undone whole on a refusal, reading
 * each found row before the write, then each written row after it. `stamped` is the field a soft delete sets.
 */
export function heldWrite<E extends object, R extends EntityData<E> | UpdatePayload<E>>(
  policies: PolicyEnforcement,
  entity: Type<E>,
  rows: readonly R[],
  write: EntityAccess,
  host: WriteHost<E>,
  stamped?: FieldKey<E>,
): HeldWrite<E> {
  const meta = getMeta(entity);
  const guarded = guardRows(policies, meta, rows, write);
  const check = policies.checks ? guarded : undefined;
  const transitions = pairsRows(write) ? heldTransitions(policies, meta) : [];
  const selfRead = check && readBack(meta, check, appScope);
  const reads = !!check || transitions.length > 0;
  const held = async <T>(run: () => Promise<T>, { found, written }: HeldRun<E, T>) => {
    if (!reads) {
      return run();
    }
    return host.undoable(async () => {
      const owed = await transitionsOwed(host, entity, found ?? [], transitions);
      // Every row is new where none was found, and none moves where the check reads no other of its table.
      const moved = selfRead?.any ? found && (await rowsMoved(host, entity, found, rows, selfRead, stamped)) : [];
      if (check && moved?.length) {
        await holdAsFound(host, entity, moved, check);
      }
      const result = await run();
      await holdWritten(host, entity, written(result), check, owed, moved);
      return result;
    });
  };
  return Object.assign(held, { reads, rowsPerCheck: selfRead?.any ? ROWS_READ_BACK : Infinity });
}

/** The scope the querier holds a relation to: see {@link applyFilters}. */
const appScope: ScopeOf = (meta) => [applyFilters(meta, {})];

/**
 * The rows among `found` an update moves by a field its check reads back: those a relation has to miss, for none to
 * vouch for itself as written. The database says which hold the values already, so a whole row sent back moves none.
 */
async function rowsMoved<E extends object>(
  host: WriteHost<E>,
  entity: Type<E>,
  found: readonly EntityId<E>[],
  rows: readonly (EntityData<E> | UpdatePayload<E>)[],
  selfRead: ReadBack,
  stamped: FieldKey<E> | undefined,
): Promise<readonly EntityId<E>[]> {
  const meta = getMeta(entity);
  if (stamped !== undefined && selfRead.reads(stamped)) {
    return found;
  }
  const values: Record<string, unknown> = Object.assign({}, ...rows);
  const set = fieldKeys(meta, (field) => isWrittenOn(field, 'onUpdate')).filter(
    (key) => values[key] !== undefined && selfRead.reads(key),
  );
  if (!set.length) {
    return [];
  }
  if (!set.every((key) => values[key] === null || isScalarValue(values[key]))) {
    return found;
  }
  const same = await host.keysHolding(
    found,
    whereEach(set, (key) => values[key]),
  );
  return found.filter((id) => !same.has(keyOf(meta, id)));
}

/**
 * Refuses rows an update moves that do not hold, as found, what of `check` another row could break: a row left out of
 * a negated relation or of a count would hold it by its own absence, where the database still sees it as it was.
 */
async function holdAsFound<E extends object>(
  host: WriteHost<E>,
  entity: Type<E>,
  moved: readonly EntityId<E>[],
  check: QueryWhere<E>,
): Promise<void> {
  const meta = getMeta(entity);
  const byAbsence = conjunctParts(check).filter((part) => {
    const { any, byAbsence } = readBack(meta, part, appScope);
    return any && byAbsence;
  });
  if (byAbsence.length && (await host.countHolding(moved, byAbsence)) < moved.length) {
    throw unheld(entity);
  }
}

function unheld<E>(entity: Type<E>): UqlSecurityError {
  return new UqlSecurityError(`a row written to '${entity.name}' does not hold its policies under this context`);
}

/** The transitions a pool holds an update of `meta` to under the context: none where the database holds them. */
export function heldTransitions<E>(policies: PolicyEnforcement, meta: EntityMeta<E>): (QueryWhere<E> | false)[] {
  return policies.checks && meta.policies?.length ? policyTransitions(meta, getContext()) : [];
}

/**
 * What each row `found` names owes `transitions` once written, by its {@link rowKey}: each reads the row as found
 * first, and one that lets it go nowhere refuses the write before it runs. Rows holding alike owe alike.
 */
async function transitionsOwed<E extends object>(
  host: WriteHost<E>,
  entity: Type<E>,
  found: readonly EntityId<E>[],
  transitions: readonly (QueryWhere<E> | false)[],
): Promise<Map<string, Owed<E>>> {
  const meta = getMeta(entity);
  const refused = () => new UqlSecurityError(movesRefused(entity.name));
  const live = transitions.filter((transition): transition is QueryWhere<E> => transition !== false);
  if (live.length < transitions.length) {
    throw refused();
  }
  const owed = new Map<string, Owed<E>>(found.map((id) => [keyOf(meta, id), { signature: '', left: [] }]));
  for (const transition of live) {
    const holding = await Promise.all(oldReads(transition).map((read) => host.keysHolding(found, read)));
    const folded = new Map<string, BoundWhere<E>>();
    for (const [key, row] of owed) {
      const signature = holding.map((keys) => (keys.has(key) ? '1' : '0')).join('');
      let left = folded.get(signature);
      if (left === undefined) {
        left = onWritten(transition, (at) => signature[at] === '1');
        folded.set(signature, left);
      }
      if (left === false) {
        throw refused();
      }
      row.signature += `${signature}.`;
      if (left !== true) {
        row.left.push(left);
      }
    }
  }
  return owed;
}

/**
 * Refuses, undoing the write, where any row `ids` names does not hold `check` and what `owed` holds it to once
 * written: one count per distinct predicate. A relation it reads finds none of the rows `moved` names, or of `ids`.
 */
async function holdWritten<E extends object>(
  host: WriteHost<E>,
  entity: Type<E>,
  ids: WrittenIds<E>,
  check: QueryWhere<E> | undefined,
  owed: ReadonlyMap<string, Owed<E>>,
  moved: readonly EntityId<E>[] | undefined,
): Promise<void> {
  const meta = getMeta(entity);
  const known = ids.filter((id): id is EntityId<E> => id !== undefined);
  if (known.length < ids.length) {
    throw new UqlUsageError(`'${entity.name}' wrote a row whose key it cannot read back to check against its policies`);
  }
  const owedBy = (id: EntityId<E>) => owed.get(keyOf(meta, id));
  const alike = Map.groupBy(known, (id) => owedBy(id)?.signature ?? '');
  const table = tableKey(meta);
  const unseen = moved ?? known;
  const others = <T>(read: EntityMeta<T>): QueryWhere<T> | undefined =>
    !queriedView(read) && tableKey(read) === table ? whereNone(read, unseen) : undefined;
  for (const group of alike.values()) {
    const left = owedBy(group[0])?.left ?? [];
    const where = check ? [check, ...left] : left;
    if (!where.length) {
      continue;
    }
    const count = () => host.countHolding(group, where);
    const holding = await (unseen.length ? besideRowsWritten(others, count) : count());
    if (holding < group.length) {
      throw unheld(entity);
    }
  }
}
