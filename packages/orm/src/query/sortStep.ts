import { findField, type Member, memberOf } from '../entity/metadata/lookup.js';
import {
  type EntityMeta,
  type Query,
  type QuerySortMap,
  type QueryVectorSearch,
  RAW_ALIAS,
  type RelationAggregateSpec,
} from '../type/index.js';
import { UqlUsageError } from '../util/uqlError.js';
import { isSelectList } from './clauses.js';
import { type QueryJoin, type QueryJoins, relationSortTerms, resolveSortableJoin } from './queryJoins.js';
import { isVectorSearch, textSortOf } from './search.js';
import { parseSortDirection, type SortDirection } from './where.js';

/** Where a step reads: a `key` of the entity `join` reached, or of the queried one, and the whole path to it. */
type SortPlace = {
  readonly key: string;
  readonly path: string;
  readonly join: QueryJoin | undefined;
};

/** What a column's ordering reads: a field, or a path into the document one holds. */
export type ColumnMember = Exclude<Member, { kind: 'relation' }>;

/** One ordering a `$sort` asks for, in the order it asks. */
export type SortStep =
  | { readonly kind: 'text'; readonly project: string | undefined; readonly direction: SortDirection }
  | MemberSortStep;

/** An ordering by a member of an entity: a column, its distance from a vector, or an aggregate over a relation. */
export type MemberSortStep =
  | (SortPlace & { readonly kind: 'vector'; readonly search: QueryVectorSearch })
  // No `member` where the column is one the statement projects under `key`, not a field.
  | (SortPlace & { readonly kind: 'column'; readonly member?: ColumnMember; readonly direction: SortDirection })
  | (SortPlace & {
      readonly kind: 'aggregate';
      readonly spec: RelationAggregateSpec;
      readonly direction?: SortDirection;
    });

/** A relation aggregate a `$sort` orders by, as an error or a carried column names it: `posts.$count`. */
export function sortAggregateName({ path, spec }: Extract<MemberSortStep, { kind: 'aggregate' }>): string {
  return `${path}.${spec.field ?? '$count'}`;
}

/** Refuses an ordering distinct rows cannot take: by what they hold alone, which a join for the sort is not. */
export function assertDistinctStep(step: MemberSortStep): void {
  if (step.join && !step.join.projected) {
    const { path } = step.join;
    throw new UqlUsageError(
      `cannot $sort by relation '${path}' with $distinct unless '${path}' is populated: distinct rows are ordered only by selected columns`,
    );
  }
  if (step.kind === 'aggregate') {
    throw new UqlUsageError(`cannot $sort by '${sortAggregateName(step)}' with $distinct: it is not a selected column`);
  }
}

/** Whether a step orders by nearness to a vector, which is the primary ordering wherever it appears. */
export function ranksByVector(step: SortStep): boolean {
  return step.kind === 'vector' || (step.kind === 'aggregate' && step.spec.search !== undefined);
}

/** The names a read projects that are no field's: its raw expressions' aliases, and what its `$sort` projects. */
export function projectedAliases<E>(
  $select: Query<E>['$select'],
  $sort: QuerySortMap<E>,
): ReadonlySet<string | undefined> {
  const raw = isSelectList($select) ? $select.map((item) => item[RAW_ALIAS]) : [];
  const scores = Object.values($sort).map((value) => (isVectorSearch(value) ? value.$project : undefined));
  return new Set([...raw, ...scores, textSortOf($sort)?.project]);
}

type SortScope = {
  readonly joins: QueryJoins;
  /** The names the statement projects beside its fields, which its own `$sort` may order by. */
  readonly aliases: () => ReadonlySet<string | undefined>;
  /** What the engine says of a relation the statement does not join. */
  readonly unjoinable: (path: string) => string;
};

/**
 * `$sort` as the orderings it asks for, each key read against the entity its level addresses and refused where it
 * names nothing: so a related column resolves through its own `.name()`, on every engine alike.
 */
export function sortSteps<E>(
  meta: EntityMeta<E>,
  sort: QuerySortMap<E> | undefined,
  scope: SortScope,
  join?: QueryJoin,
): SortStep[] {
  const steps: SortStep[] = [];
  for (const [key, value] of Object.entries<unknown>(sort ?? {})) {
    if (key === '$text') {
      if (join) {
        throw new UqlUsageError(
          `$sort by $text is only supported on the queried entity, not on relation '${join.path}'`,
        );
      }
      const { order, project } = textSortOf(sort)!;
      steps.push({ kind: 'text', project, direction: parseSortDirection(order) });
      continue;
    }
    if (!join && !findField(meta, key) && scope.aliases().has(key)) {
      steps.push({ kind: 'column', key, path: key, join, direction: parseSortDirection(value) });
      continue;
    }
    const member = memberOf(meta, key);
    const path = join ? `${join.path}.${key}` : key;
    if (member.kind !== 'relation') {
      steps.push(
        isVectorSearch(value)
          ? { kind: 'vector', key, path, join, search: value }
          : { kind: 'column', key, path, join, member, direction: parseSortDirection(value) },
      );
      continue;
    }
    const { aggregates, rest } = relationSortTerms(key, path, value);
    for (const { spec, direction } of aggregates) {
      // A distance has no direction: the nearest comes first.
      const ordered = spec.search ? undefined : parseSortDirection(direction);
      steps.push({ kind: 'aggregate', key, path, join, spec, direction: ordered });
    }
    if (rest !== undefined) {
      const joined = resolveSortableJoin(member.relation, path, rest, scope.joins, scope.unjoinable(path));
      steps.push(...sortSteps(joined.join.meta, joined.sort, scope, joined.join));
    }
  }
  return steps;
}
