# Stored relation aggregates

**Built.** `.stored()` on a relation's `count()` or `sum()` makes it a column of the parent the database keeps by triggers on the related rows, read, filtered, sorted and indexed like any column. Its data form is `{ computed: aggregate, stored: true }`, as a generated column's is: `stored` says the database keeps it, a generated column by its expression and an aggregate by triggers.

## Why

An unstored aggregate is a correlated subquery each read runs: 7 ms on Postgres and 81 ms on MySQL for a parent holding 200,000 rows, against 0.2 ms for a column. Sorting parents by one is a subquery per parent, which no index serves; a stored one is an index scan. `exists` needs neither: `EXISTS` stops at the first row the foreign key's index finds.

## Measured

How to keep the aggregate was decided by prototyping each way in raw SQL: four writers, 2,000 rows each, a parent preloaded with 200,000 children, the median of three runs, on the engines `docker-compose.yml` serves. Laptop timings: compare within a column, not across them. What ships is measured by `scripts/stored-aggregate-bench.ts`, [below](#what-ships).

Postgres 18:

|                         | insert, 1/tx | insert, 100 stmts/tx | insert, 100 rows/stmt | update 1000 rows/stmt | move 1000 rows/stmt | read    |
| ----------------------- | ------------ | -------------------- | --------------------- | --------------------- | ------------------- | ------- |
| not stored (subquery)   | 4.74 s       | 0.86 s               | 0.10 s                | 0.37 s                | 0.38 s              | 7.2 ms  |
| parent column, per row  | 7.99 s       | 2.42 s               | 0.62 s                | **19.03 s**           | **21.32 s**         | 0.22 ms |
| parent column, per stmt | 6.51 s       | 2.35 s               | 0.08 s                | 0.37 s                | 0.45 s              | 0.22 ms |
| append-only deltas      | 2.17 s       | 0.60 s               | 0.04 s                | 0.44 s                | 0.39 s              | 0.56 ms |
| eight counter rows      | 2.39 s       | 0.96 s               | 0.08 s                | 0.38 s                | 0.40 s              | 0.18 ms |

MySQL 8, whose triggers fire per row only, deadlocks retried as an application would:

|                                | insert, 1/tx              | insert, 100 stmts/tx  | insert, 100 rows/stmt | update 1000 rows/stmt | move 1000 rows/stmt   | read    |
| ------------------------------ | ------------------------- | --------------------- | --------------------- | --------------------- | --------------------- | ------- |
| not stored (subquery)          | 2.74 s                    | 0.50 s                | 0.11 s                | 0.14 s                | 0.54 s                | 80.9 ms |
| parent column, after each row  | 10.19 s, 32,167 deadlocks | 2.12 s, 377 deadlocks | 0.32 s, 415 deadlocks | 1.19 s                | 1.17 s, 150 deadlocks | 0.16 ms |
| parent column, before each row | 21.02 s                   | 2.22 s                | 0.15 s                | 0.82 s                | 1.46 s                | 0.25 ms |
| append-only deltas             | 5.88 s                    | 0.60 s                | 0.08 s                | 0.62 s                | 0.53 s                | 1.20 ms |

Every way kept the count and the sum exact under concurrent inserts, updates and moves between parents.

- **The refused cost was the per-row trigger on Postgres, not keeping a column.** A statement changing 1,000 rows of one parent updates that parent 1,000 times in one transaction; each update leaves a dead version the next one walks past, so the statement is quadratic in its rows. Updating each parent once per statement, from the statement's transition tables, costs what no trigger costs.
- **On MySQL a per-row trigger after the write deadlocks.** Writing a child takes a shared lock on its parent for the foreign key, and the trigger's update then needs it exclusive: two writers holding the shared lock each wait for the other. A trigger _before_ the write takes the exclusive lock first and never deadlocks.
- **A kept column holds its parent's lock to commit**, so the writers of one parent serialize: on MySQL, four writers committing a row each into one parent take 8x as long. Every counter pays this, a hand-written `n = n + 1` included. Deltas and counter rows avoid it, at the cost of a read that sums, no index to sort by, and a fold to keep the deltas few: not worth it as the default. A parent written by many at once keeps its aggregate unstored, which costs nothing it pays today.

## What ships

`scripts/stored-aggregate-bench.ts [engine]`: the triggers uql generates for a stored count and sum, against the same aggregates read as subqueries, the same writes through uql against each, four writers, 2,000 rows each, a ledger preloaded with 100,000 entries, the median of three runs. Both stay exact.

|                       | Postgres, plain | Postgres, stored | MySQL, plain | MySQL, stored |
| --------------------- | --------------- | ---------------- | ------------ | ------------- |
| insert, 1/tx          | 2.21 s          | 3.77 s           | 2.84 s       | 5.51 s        |
| insert, 100 stmts/tx  | 0.59 s          | 2.39 s           | 0.59 s       | 1.76 s        |
| insert, 100 rows/stmt | 0.04 s          | 0.06 s           | 0.05 s       | 0.19 s        |
| update 1000 rows/stmt | 0.23 s          | 0.19 s           | 1.41 s       | 2.16 s        |
| move 1000 rows/stmt   | 0.22 s          | 0.28 s           | 1.58 s       | 3.29 s        |
| read, the hot ledger  | 9.92 ms         | 0.26 ms          | 38.79 ms     | 0.26 ms       |

Every write lands on one ledger, the worst case: its writers wait on each other's commit, up to 4x on Postgres with 100 statements a transaction. A statement writing many rows costs what no trigger costs on Postgres, and up to 2x on MySQL, which moves the parent once per row. A read is 38x to 150x faster.

## The design

One shape on every SQL engine: a column on the parent, `NOT NULL DEFAULT` its value over no rows (`0`), which triggers on the related rows (`migrate/generatedTriggers.ts`) move by what each write changed. Generated beside a stamp's from the definition, never authored, and installed after every other trigger, so adding one renames no unnamed trigger.

- **Once per statement where the engine fires so**: SQL Server always, Postgres over transition tables it names `inserted` and `deleted` as SQL Server names its own (`TriggerFeatures.transitionTables`), so one body serves both. Each row written adds its value and each row taken away subtracts it; grouped by parent, a parent whose rows cancel out is left alone.
- **Once per row elsewhere** (the MySQL family, SQLite, CockroachDB), before the write, so the parent's lock comes ahead of the foreign key's. An update fires only where it moves a column the aggregate reads, and moves both parents a moved row joins, in one statement.
- **What it counts**: the related rows its `$where` holds, plus each filter the target applies by default, a soft delete among them, as the subquery does. Refused where any reads what the row alone does not hold: `sql`, the context, a filter written as a callback. Refused too where the target has policies, since a stored count would count rows its reader cannot see.
- **Which**: `count` and `sum`, the two a write moves by a delta. `exists`, `min`, `max` and `avg` offer no `.stored()`: an existence needs none, a deleted extreme needs the rest read again, and a mean is a stored sum over a stored count. A sum over a column the database writes is refused, as its value is settled after the trigger reads it.
- **A many-to-many** stores a count of its junction's rows, with no `$where`: a junction's row knows no more of its target than its key. Its triggers count by the junction's own filters, a soft delete among them, as the subquery filling the column does, and a junction with policies is refused as a target is.
- **Refused**: a page (`$limit`), which only an order picks; a relation to the entity's own rows, since MySQL cannot write the table a trigger fires on; a target that is a view.
- **Migrating**: the column is added with the parent's table, and the insert trigger's install fills it from the subquery it replaces, so a trigger dropped by hand comes back with the column right. A migration creates or alters every table before any trigger or policy (`SchemaGenerator.generateChanges`), since a trigger may keep a column another table's change adds.
- **MongoDB** has no triggers: a statement over an entity storing one is refused, rather than read a value nothing kept.
- **Writes**: uql never writes the column, and a raw write by another app keeps it too, which is why it is a trigger and not the querier.
- **A parent's key does not move.** A foreign key the generator declares `ON UPDATE CASCADE` would move its children with it, and their triggers credit the parent again with what its column already holds. The default, `NO ACTION`, refuses the move while it has children.
