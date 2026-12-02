// What a stored aggregate costs concurrent writers and saves a reader, measured on the triggers uql generates: one
// schema storing a count and a sum, one reading them as subqueries, the same writes through uql against each. On the
// engines `docker-compose.yml` serves, in a database of its own. See architecture/stored-aggregates.md.
// Run: bun scripts/stored-aggregate-bench.ts [engine] [rowsPerWriter] [repeats], engine a name `sqlPools` lists.
import { Computed, Entity, f, Field, OneToMany } from '../packages/orm/src/entity/index.js';
import { sqlPools, syncAfresh } from '../packages/orm/src/test/sqlPools.js';
import type { SqlQuerier, SqlQuerierPool } from '../packages/orm/src/type/index.js';
import { refs, sql } from '../packages/orm/src/util/sql.js';

// The suites' own database for stored aggregates, whose tables these are not.
const POOLS = sqlPools('test_kept', 'pglite', 'sqlite');

const WRITERS = 4;
const ROWS = Number(process.argv[3] ?? 2000);
const REPEATS = Number(process.argv[4] ?? 3);
const PRELOAD = 100_000;
const OWNED = 1000;
const READS = 300;

@Entity({ name: 'BenchStoredLedger' })
class StoredLedger {
  @Field(f.number().id()) id!: number;
  @OneToMany(() => StoredEntry, { mappedBy: (entry) => entry.ledgerId }) entries?: StoredEntry[];
  @Computed((ledger) => ledger.entries.count().stored()) readonly entryCount?: number;
  @Computed((ledger) => ledger.entries.sum((entry) => entry.amount).stored()) readonly total?: number;
  @Computed((ledger) => ledger.entries.count()) readonly liveCount?: number;
  @Computed((ledger) => ledger.entries.sum((entry) => entry.amount)) readonly liveTotal?: number;
}

@Entity({ name: 'BenchStoredEntry' })
class StoredEntry {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => StoredLedger)) ledgerId!: number;
  @Field(f.number()) amount!: number;
  @Field(f.number()) owner!: number;
}

@Entity({ name: 'BenchPlainLedger' })
class PlainLedger {
  @Field(f.number().id()) id!: number;
  @OneToMany(() => PlainEntry, { mappedBy: (entry) => entry.ledgerId }) entries?: PlainEntry[];
  @Computed((ledger) => ledger.entries.count()) readonly entryCount?: number;
  @Computed((ledger) => ledger.entries.sum((entry) => entry.amount)) readonly total?: number;
}

@Entity({ name: 'BenchPlainEntry' })
class PlainEntry {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => PlainLedger)) ledgerId!: number;
  @Field(f.number()) amount!: number;
  @Field(f.number()) owner!: number;
}

/** One side of the comparison: a ledger entity and its entries. */
type Side = { readonly ledger: typeof StoredLedger | typeof PlainLedger; readonly entry: typeof StoredEntry };
const SIDES: Record<'plain' | 'stored', Side> = {
  plain: { ledger: PlainLedger, entry: PlainEntry },
  stored: { ledger: StoredLedger, entry: StoredEntry },
};

/** Every row one statement writes, for `writer`, its entries owned so the updates of two writers touch apart. */
type Workload = {
  readonly name: string;
  readonly statements: number;
  readonly perTransaction: number;
  readonly write: (querier: SqlQuerier, side: Side, writer: number) => Promise<unknown>;
};

const entries = (writer: number, count: number, ledgerId = 0) =>
  Array.from({ length: count }, (_, i) => ({ ledgerId, amount: i % 100, owner: writer }));

const WORKLOADS: readonly Workload[] = [
  {
    name: 'insert 1/tx',
    statements: ROWS,
    perTransaction: 1,
    write: (querier, { entry }, writer) => querier.insertMany(entry, entries(writer, 1)),
  },
  {
    name: 'insert 100 stmts/tx',
    statements: ROWS,
    perTransaction: 100,
    write: (querier, { entry }, writer) => querier.insertMany(entry, entries(writer, 1)),
  },
  {
    name: 'insert 100 rows/stmt',
    statements: ROWS / 100,
    perTransaction: 1,
    write: (querier, { entry }, writer) => querier.insertMany(entry, entries(writer, 100)),
  },
  {
    name: `update ${OWNED} rows/stmt`,
    statements: 20,
    perTransaction: 1,
    write: (querier, { entry }, writer) =>
      querier.updateMany(entry, { $where: { owner: writer } }, { amount: { $inc: 1 } }),
  },
  {
    name: `move ${OWNED} rows/stmt`,
    statements: 20,
    perTransaction: 1,
    write: (querier, { entry }, writer) => {
      const { ledgerId } = refs(entry);
      return querier.updateMany(
        entry,
        { $where: { owner: writer } },
        { ledgerId: sql`CASE WHEN ${ledgerId} = 0 THEN ${writer + 1} ELSE 0 END` },
      );
    },
  },
];

async function setup(pool: SqlQuerierPool, side: Side): Promise<void> {
  await syncAfresh(pool, [side.ledger, side.entry]);
  await pool.insertMany(
    side.ledger,
    Array.from({ length: WRITERS + 1 }, (_, id) => ({ id })),
  );
  for (let done = 0; done < PRELOAD; done += 1000) {
    await pool.insertMany(side.entry, entries(-1, 1000));
  }
  for (let writer = 0; writer < WRITERS; writer++) {
    await pool.insertMany(side.entry, entries(writer, OWNED));
  }
}

/** The seconds `workload` takes, its writers running at once, each in transactions of its own. */
async function timed(pool: SqlQuerierPool, side: Side, workload: Workload): Promise<number> {
  const started = performance.now();
  await Promise.all(
    Array.from({ length: WRITERS }, async (_, writer) => {
      for (let done = 0; done < workload.statements; done += workload.perTransaction) {
        await pool.transaction(async (querier) => {
          for (let i = 0; i < workload.perTransaction; i++) {
            await workload.write(querier, side, writer);
          }
        });
      }
    }),
  );
  return (performance.now() - started) / 1000;
}

const median = (runs: number[]) => runs.toSorted((a, b) => a - b)[Math.floor(runs.length / 2)]!;

const engine = process.argv[2] ?? 'postgres';
const [, connect] = POOLS.find(([name]) => name === engine) ?? [];
if (!connect) {
  throw new Error(`no engine '${engine}': one of ${POOLS.map(([name]) => name).join(', ')}`);
}
const pool = connect();
const results: Record<string, Record<string, string>> = {};
for (const workload of WORKLOADS) {
  results[workload.name] = {};
  for (const [name, side] of Object.entries(SIDES)) {
    const runs: number[] = [];
    for (let r = 0; r < REPEATS; r++) {
      await setup(pool, side);
      runs.push(await timed(pool, side, workload));
    }
    results[workload.name]![name] = `${median(runs).toFixed(2)} s`;
  }
}
const read: Record<string, string> = {};
for (const [name, side] of Object.entries(SIDES)) {
  const started = performance.now();
  for (let i = 0; i < READS; i++) {
    await pool.findOneById(side.ledger, 0, { $select: { entryCount: true, total: true } });
  }
  read[name] = `${((performance.now() - started) / READS).toFixed(2)} ms`;
}
results['read, hot ledger'] = read;
const ledgers = await pool.findMany(StoredLedger, {
  $select: { entryCount: true, total: true, liveCount: true, liveTotal: true },
});
const exact = ledgers.every((it) => it.entryCount === it.liveCount && Number(it.total) === Number(it.liveTotal));
await pool.end();
console.table(results);
console.log(
  `${engine}: writers=${WRITERS} rowsPerWriter=${ROWS} preload=${PRELOAD} repeats=${REPEATS}, exact=${exact}`,
);
