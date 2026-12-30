# Changelog

Newest first, `[yyyy-mm-dd]`. One short paragraph per group of related changes: what changed for users, not how or why. `**Breaking (area):**` marks only a change most users must act on, or one that silently changes what a query reads or writes; a rename or tightening the compiler reports is a plain line. `**Fixed (area):**` marks a fix, and `**New (area):**` a feature. The area is what the change touches: `http`, `client`, `entity`, `querier`, `migrate`, `types`, `nestjs`, or an engine (`mariadb`). No internals, sizes or tests.

## [1.3.1] - 2026-12-30

On MongoDB, check any `$where` comparing a JSON field with a whole object, which was never documented: it is now refused, as on SQL.

- **Fixed (mongodb):** `{ kind: { public: 1 } }` on a JSON field is refused, as on SQL, where it matched only documents holding that exact object. Filter by path, `{ 'kind.public': 1 }`. On every engine it no longer compiles, and the error names the path form.
- **Fixed (mysql, mongodb):** `returning` on an insert or an upsert is the row as written, as on the other engines, where it also showed what an after hook then changed.
- **Fixed (querier):** a condition asking nothing is none on every engine: `{ $not: {} }` beside another operator, `{ $ne: 'a', $not: {} }`, and an empty one in `$having` were invalid SQL, and on MongoDB a read refused an empty `$not` and took an empty map as a value.
- **Fixed (mongodb):** an aggregate's own `$where` is read as a query's is, so the two match the same rows and refuse the same input: an `$in` given no list, or `sql` under a `$startsWith`, by name.

## [1.3.0] - 2026-12-30

Check each to-many or one-to-one with `cascade: 'persist'` that you update: the children left out are now unlinked, not deleted, and the update is refused where their foreign key is required.

- **Breaking (querier):** `cascade: 'persist'` deletes nothing: an update unlinks the children it leaves out, setting their foreign key to `null`, where it deleted them, moving a versioned one on, and is refused where that key cannot be `null`. A column of the key another relation reads too, a shared `tenantId`, keeps its value. Use `cascade: true` to delete them. Over HTTP, such an update needs the key's `wire` to take `'update'`, and no longer the children's to take `'delete'`.
- **Fixed (querier):** `findManyAndCount` counts only the rows a `$required` relation keeps where its page is empty, on every SQL engine.
- **Fixed (querier):** `$distinct` sorts by a relation aggregate or a JSON path it selects on every engine, where most refused it, and on CockroachDB and SQL Server places nulls (`ascNullsLast`). On CockroachDB, `findManyAndCount` populates a to-many whose rows join or sort by a to-one.
- **Fixed (mongodb):** a `$sort` through a to-one orders by a field its `$select` leaves out, a relation aggregate of it, or a relation of its own, where it was ignored or failed.
- **Fixed (mongodb):** a relation aggregate a read only filters or sorts by is left out of its rows, and one of a missing row sorts as SQL's does, a count as 0. A `$required` relation inside a populated one drops the rows with no match, as on SQL.
- **Fixed (mongodb):** `$text` works beside a condition on a relation or a sort by a relation aggregate, where it was refused, and an aggregate grouped through two relations with a `$where` on the first groups right, where every row fell in one group. `$distinct` keeps a vector search's order, and its total counts rows apart by a score it projects.
- **Fixed (mongodb):** an aggregate's `$sort` places nulls as it says (`ascNullsLast`), and a relation aggregate selected through a populated to-one is read, where it came back missing.
- On MongoDB, a relation aggregate a read only selects is computed for its page's rows alone, not for every row it matches.

## [1.2.0] - 2026-12-29

Check any query whose `$where` names a field one of its entity's filters reads: the filter now holds too. Upgrade if you use MongoDB, where two operators on one field could match more rows than asked, in a read, an update or a delete; or if a payload of yours can hold `undefined`, which an update wrote.

- **Fixed (querier):** an entity's filter holds beside a `$where` naming its field, and beside another filter on it, where it gave way: under a filter on `tenantId`, `{ tenantId: 'other' }` reads no row. Pass `{ filters: { name: false } }` to turn one off. `softDelete` still gives way, so `{ deletedAt: { $ne: null } }` lists deleted rows. A stored aggregate or a view whose own `$where` names a filtered field changes with it: sync the schema and recompute its stored values.
- **Fixed (querier):** a filter no longer gets in the way of a write reaching rows by key. Deleting a parent takes the children one hides, where it left them orphaned or failed on their foreign key, and an upsert updates and returns the row one hides, where it could fail on the duplicate key.
- **Fixed (querier):** `undefined` in an update or an upsert is a key left out, as in an insert: `{ name: undefined }` leaves the name and `{ posts: undefined }` the posts, where it cleared one and deleted the other, and on a policy's column moved the row out of it. Write `null`, or `[]` for a list, to clear.
- **Fixed (querier):** a many-to-many target listed twice is linked once, and an update listing one whose link was soft-deleted replaces that link, where it added a second beside it. Replacing a long list of children leaves those a filter hides, as a short one does, and fits what D1 and SQL Server bind.
- **Fixed (mongodb):** a field is held to every operator on it, where one overwrote another MongoDB spells the same way: `{ $startsWith: 'a', $endsWith: 'z' }`, `{ $isNotNull: true, $ne: 'x' }` or `$gte` beside `$between` kept the last alone.
- **Fixed (mongodb):** more answers as on SQL. In an aggregate, a grouped, `$min` or `$max` key is its string, `$having` compares it as one, `$countDistinct` leaves nulls out, and an empty group in its own `$where` is no condition. An upsert that inserts leaves its `onUpdate` fields unset. `$limit: 0` reads no row in a populated relation or an aggregate, where it was refused. An `ascNullsLast` or its like is held in a relation aggregate's page, and adds no key to `$distinct` rows.
- **Fixed (mongodb):** a vector search takes `$skip`, and reads the relation aggregates it selects or sorts by.
- **Fixed (mssql):** with `$limit: 0`, an aggregate answers no row, and `findManyAndCount` with `$distinct` the real total.

## [1.1.3] - 2026-12-29

Upgrade if a one-to-one child has its parent's key as its own primary key: an update naming that key deleted every other parent's child.

- **Fixed (querier):** an update replacing a child keyed by its parent's key deletes that parent's child alone. One listing more related rows than a statement binds, 2,098 on SQL Server, is written, where it was refused.
- **Fixed (querier):** `findOneById` keeps a `$where` condition on the key itself, where the id replaced it.
- The `mongodb` driver 8 is supported.

## [1.1.2] - 2026-12-29

- **Fixed (querier):** `returning` reports every row the write wrote, where one a filter or a policy hides from then on was left out on MySQL and MongoDB, and after an update with a `$limit` on every engine.

## [1.1.1] - 2026-12-29

- **Fixed (querier):** an insert, and a write to an entity with policies, are as fast as before 1.1.0.

## [1.1.0] - 2026-12-28

Upgrade if you serve an API with fields hidden by `wire`, or hold rows with policies: both could be got past. Run a migration afterwards, which replaces the policies, checks, partial indexes and triggers whose SQL was wrong. Some queries that were quietly misread are now refused, by name: see the [upgrade guide](https://uql-orm.dev/upgrade-guide).

- **Fixed (http):** a field hidden by `wire` can no longer be read, filtered, sorted or searched by, whether by its column's name, a dotted path, an empty `$select`, a `$text` or a populated row's key.
- **Fixed (http):** a call by id keeps the conditions a middleware adds on the key, and is refused where `wire` hides the key.
- **Fixed (http):** an update replacing a one-to-one row is refused where that entity's `wire` takes no `delete`.
- **Fixed (querier):** a policy is checked on what a write leaves: on computed columns too, with no row counting as proof for itself, and through relations held to their own policies.
- **Fixed (querier):** a row is checked before the children it is saved with: a project created with its first member needs a policy that lets its owner in.
- **Fixed (querier):** a write a policy refuses is undone even where its error is caught inside a transaction; on MongoDB that transaction no longer commits.
- **Fixed (querier):** a `sql` condition holding an `OR` no longer reaches past filters and policies from inside a group.
- **Fixed (querier):** `policies: 'native'` refuses an empty context where its role reads past row-level security, and a cascading delete keeps the children of a parent its delete policy keeps.
- **Fixed (querier):** policies and filters that read each other in a circle are refused by name, and a cascading delete ends where rows are each other's children.
- **Fixed (querier):** `restoreMany` keeps a condition on the soft-delete field, where it restored rows that condition left out.
- **Fixed (querier):** a `$sort` by a vector after one by a relation binds each its own values, and `{ $not: {} }` on a field is no condition on SQL, where it was invalid.
- **Fixed (migrate):** a native policy with a `when` holds exactly the rows it names, a `must`, an `$or` or several transitions included.
- **Fixed (migrate):** a stored aggregate filtered by an `$or` counts right as a row changes parent, on engines whose triggers fire per row.
- **Fixed (migrate):** `generate:from-db` writes any table or column name as valid code, where a hostile one could run its own.
- **Fixed (mongodb):** a vector search with no `$where` is held to filters and policies: list their columns in its Atlas `vectorSearch` index.
- **Fixed (mongodb):** a populated to-one filtered by one of its own relations, by the query or its policies, is read, where it was refused.
- **Fixed (mongodb, turso, mysql):** an update or a delete held to a policy reading a relation runs, a versioned one included.
- A key that names no field or relation is refused in every clause, where it was ignored or read as a column, and so is `$populate: { author: ['name'] }`: write `{ author: { $select: { name: true } } }`.
- A read left no field is refused, by its `$select` or with every field `eager(false)`, where it read every one.
- A `$text` on MongoDB whose `$fields` leave out a field its index covers is refused, where `$fields` was ignored.
- An object sent as a value, but for a date or bytes, is refused on MySQL, MariaDB, SQLite and SQL Server.
- `mysql2` 3.17 or later is required.
- `getMeta(Entity).fields` and `.relations` are typed by the entity's keys alone, and have no prototype.

## [1.0.3] - 2026-12-18

- No behaviour change; dependencies upgraded.

## [1.0.2] - 2026-12-17

- PGlite 0.6, which ships PostgreSQL 19, is supported.

## [1.0.1] - 2026-12-12

- The README and the coding-agent skill cover value types, including `.of({ from: (text) => new Decimal(text) })` over a library type whose `toJSON()` already prints its text, such as decimal.js.

## [1.0.0] - 2026-12-12

- uql is stable: from 1.0 a change that breaks code written from the docs takes a major version.
- **New (entity):** `.of(Type)` reads and writes a string, numeric or date column as a value type: `f.column('date').of(Temporal.PlainDate)`, `f.date().of(Temporal.Instant)`, `f.decimal(12, 2).of(Money)`, any class whose static `from(text)` reads what its `toJSON()` prints. Rows hold the type on every engine and over HTTP; filters, `$having`, `$min`/`$max`, cursors and defaults take it, and a value its column cannot hold, such as a `PlainDateTime` in a timestamp, is refused at the write.
- **Fixed (mssql):** `findManyStream` reads a `BIGINT`, a `UNIQUEIDENTIFIER` and a `TIME` as every other read does, and a `TIME` reads back as text, as on every other engine, where it was a `Date`.

## [0.122.1] - 2026-12-10

- **New (migrate):** `type: 'paradedb'` declares a ParadeDB BM25 search index on PostgreSQL, its tokenizer casts written as `sql` entries, which migrations create, rebuild and drop like any other index.

## [0.122.0] - 2026-12-06

- A JSON path no longer steps into an array, in filters, `$sort` and index refs, where SQL matched no row: `{ 'lines.sku': 'A1' }` is a compile error, written `{ lines: { $elemMatch: { sku: 'A1' } } }`. See the upgrade guide.
- **Fixed (types):** a JSON field over a recursive type, such as a `JsonValue` holding arrays of itself, type-checks again, where 0.121.1 failed with TS2589.
- `$all`, `$elemMatch` and `$size` take a key holding an array in only some members of a union payload. `$push`, `$pull` and `$addToSet` refuse every key on a payload holding no array, where they took any; `JsonArrayFields` is no longer exported.

## [0.121.1] - 2026-12-06

- **New (types):** a JSON payload that is a union, such as one discriminated by `kind`, takes the paths of every member in `$where`, `check()`, `$sort`, `$elemMatch`, the JSON update operators and its index refs, each typed by the members holding it.

## [0.121.0] - 2026-12-05

- **New (entity):** a nullable column is declared present, `@Field(f.string().nullable()) bio!: string | null`: an insert may still leave out any field holding `null`, and every read has it as `string | null`. A `defineEntity` row reads one so too, never `undefined`.
- `@Field` refuses `?` on a column nothing fills (NOT NULL, no default, no generator), which an insert has to name; `npx uql-codemod` writes `!` there. On Next.js, `!` needs the Babel config on the Next.js page.
- **New (types):** a `defineEntity` hook is typed by what its event hands it: an insert's write, an update's payload, a read's projected row. A function typed by the whole row still registers.
- **Breaking (mongodb):** a field an insert leaves out is stored as SQL stores it, its `.default()` else `null`, so it reads the same on every engine; a key's default is its `_id`. A default only SQL computes is refused where an insert needs it.

## [0.120.2] - 2026-12-02

- **New (entity):** `.stored()` on a relation's `count()` or `sum()` keeps it in a column of the parent, read, filtered, sorted and indexed like any field. Triggers on the related table keep it exact through every write, and the migration adding it fills it from the rows already there. Not on MongoDB.
- **New (migrate):** a migration installs its triggers and policies after all its table changes, so a trigger may use a column another table gains in the same migration.
- **New (entity):** `exists()` on a to-many relation, `(user) => user.posts.exists({ $where })`: a boolean field telling whether any related row matches, read as an `EXISTS` that stops at the first one, on every engine.

## [0.120.1] - 2026-12-01

- **Fixed (entity):** an entity inherits again a relation declared two or more plain base classes up, lost since 0.118.0.

## [0.120.0] - 2026-11-28

- **Breaking (querier):** `$update: false` keeps an upsert's found row; `$update: {}` now touches it, as `updateMany(Entity, q, {})` does. Write `$update: false` where you wrote `$update: {}`.
- **Fixed (querier):** an update naming an `updatable(false)` field writes the rest again, leaving that field as it is, so a whole row passed back updates, over the HTTP API too. Spelling one out is a compile error: `defineEntity` brands it, a decorated class lists it in `[fixedKey]?: 'accountId'`.

## [0.119.0] - 2026-11-28

- **Breaking (querier):** an update always updates. An upsert of only the conflict keys, and `updateMany(Entity, q, {})`, now touch the row, firing its stamps, `onUpdate` fields, triggers and update policies. Only `$update: {}` keeps a found row.
- **Breaking (querier):** an update naming an `updatable(false)` field is refused, where the field was dropped.
- **Fixed (mysql, mariadb):** keeping a found row no longer uses `INSERT IGNORE`, which turned the insert's errors into warnings; its update triggers now fire.

## [0.118.3] - 2026-11-20

- **Fixed (querier):** an insert into a composite primary key leaving a part of it out is refused by name before anything is written, where the database's `NOT NULL` error answered.

## [0.118.2] - 2026-11-20

- **Fixed (mongodb):** `$populate` of a relation selecting only its key, `{ $select: { id: true } }`, reads it, where MongoDB refused an empty projection.

## [0.118.1] - 2026-11-20

- `defineView({ ..., materialized: true })` keeps a view as a table, created and filled by migrations, indexed with `.indexes(...)`, and brought to its query's rows by `pool.refreshView(View)`, one write a reader sees all at once (`$out` on MongoDB). It is computed past every policy, so one over a source holding policies must declare its own. A stored `$sum` is as wide as a total needs, and an `$avg` a `double`.
- A view's query takes a top N: `$sort` with `$limit`.
- **Fixed (entity):** `tenant()` given anything but a context ref, such as a string, is refused by name, where it read `$context.tenantId`.
- **Fixed (mongodb):** a `Date` or an `ObjectId` in a migration command, a partial index's filter or a materialized view's fill, stays one, where it became text.

## [0.118.0] - 2026-11-20

- `defineView` declares a view as an `aggregate` or a `find` over an entity: its rows are typed by the query, and it is read by its query on every engine, its source's filters and policies included.
- `readOnly: true` on `@Entity` or `defineEntity` makes an entity with a key read-only, a view mapped by hand. A write to a read-only entity is a compile error: `defineEntity` brands one, and a decorated class declares `[readOnly]?: true`.
- MongoDB returns a row's fields in their declared order, its key first.
- **Breaking (mongodb):** with a naming strategy, reads and writes use the collection it names (`user_account`), as lookups and migrations already did, where they used the class name (`UserAccount`). Rename a collection written before: `db.UserAccount.renameCollection('user_account')`.
- **Fixed (entity):** a relation or a `.references()` column pointing at a class that is no entity is refused on first read with "is not an entity".

## [0.117.1] - 2026-11-19

- An entity with no primary key registers as read-only: reads work; writes and by-id calls are refused, on every engine and over the API.
- Custom dialects: `upsertReportsIds` is now `upsertReportedKey`.

## [0.117.0] - 2026-11-19

- Read replicas: the `pg`, CockroachDB, `mysql2`, `mariadb`, SQL Server and Bun SQL pools take `{ replicas: [config] }`. Reads, API reads and `readOnly` units of work run on a replica; the rest, and anything inside a transaction, on the primary.
- `API_OPS` entries drop `access`: use `opDoes(op, access)` from `uql-orm/http`.
- Custom pools implement `getMigrationQuerier`, now required; `AbstractQuerierPool` defaults it.

## [0.116.6] - 2026-11-18

- Dependencies upgraded: `mssql` 12.7.15 (an empty `Encrypt` in a connection string is no longer read as a value) and `better-sqlite3` 13.2.0 (musl detection on Linux no longer hangs on DNS lookups).

## [0.116.5] - 2026-11-18

- **Fixed (querier):** on the Postgres family, a commit the database rolled back, because a caught statement failed, rejects with `UqlUsageError` instead of resolving.
- **Fixed (pglite):** a transaction holds PGlite's lock, so other callers of the handle wait for it instead of writing into it.
- `PgliteQuerierPool` runs on a handle you open, such as a `PGliteWorker`: `new PgliteQuerierPool(() => PGliteWorker.create(worker))`. On PGlite, `findManyStream` reads in one statement. The `@electric-sql/pglite` peer is now `>=0.5.15`.

## [0.116.4] - 2026-11-18

- **Fixed (querier):** `estimatedCount` throws `UqlSecurityError` for an entity whose policies the pool holds, rather than counting the rows they hide: use `count`.
- **Fixed (postgres, cockroachdb):** an index option its type cannot take, such as `include` on a PostgreSQL `hash` index, is refused when the migration is generated rather than failing at the database.
- CockroachDB builds `type: 'hash'` as a hash-sharded index, and migrates an index to or from it.

## [0.116.3] - 2026-11-13

- No behaviour change.

## [0.116.2] - 2026-11-13

- No behaviour change: a doc comment on how cyclic foreign keys are ordered is corrected.
- Dependencies upgraded.
- Docs about RLS improved.

## [0.116.1] - 2026-11-13

- On `pg` and CockroachDB, a statement under a native policy context, or a split write, costs one round trip instead of up to four. The `pg` peer is now `>=8.5.0`.

## [0.116.0] - 2026-11-13

- **Breaking (entity):** `check` is removed. State the written row under `$new` and the found row under `$old`: `{ allow: W, check: C }` becomes `{ allow: { $old: W, $new: C } }`, which `uql-codemod` rewrites. `explainPolicies` returns `{ $old, $new, $and }` instead of `{ where, check }`. A policy key uql does not take is refused.
- **Breaking (querier):** a soft delete is an update to the policies, so `update` policies check it and `delete` policies cover hard deletes only.
- A `must` with `ops: ['update']` can compare each row's old and new values, such as `{ $old: { status: 'draft' } }` or `{ $new: { status: 'published' } }` in an `$or`, and every update must satisfy it. Native Postgres and CockroachDB refuse a violating update with SQLSTATE `42501`.

## [0.115.5] - 2026-11-13

- **Fixed (postgres):** a foreign key declared `onDelete: 'RESTRICT'` reports a refused delete as `foreignKeyViolation` on Postgres 18, which raises it as `23001`.

## [0.115.4] - 2026-11-13

- **Fixed (postgres):** with `role: $context.role`, a native policy's `when` on that key compares the role exactly, as app mode does. `TO` also held each role inheriting one it names, the login role among them, so a context naming no role passed. A context naming a role the database lacks gets the database's own error.
- **Fixed (migrate):** removing uql's last policy, or rolling back its first, no longer disables row-level security: it unforces it, or restores the table's earlier state, so a table you or Supabase enabled stays held to your own policies.

## [0.115.3] - 2026-11-12

- `{ policies: 'native', role: $context.role }` runs each transaction as the database role its context names, such as Supabase's `anon` or `authenticated`: a policy's `when` on that key installs as `CREATE POLICY ... TO` those roles, and a context naming a role that bypasses row-level security is refused.
- Row-level security is read back as table state: a migration switches it on where it was turned off under uql's policies, and drift reports that as critical.

## [0.115.2] - 2026-11-12

- `uql-codemod` rewrites a `security: true` filter that reads the context as data into the `must` policy replacing it, and reports the rest with where they are.

## [0.115.1] - 2026-11-12

- **Fixed (querier):** an update or a delete adds each policy's condition once, where one holding reads too was added twice to the SQL and to `explainPolicies`.

## [0.115.0] - 2026-11-12

- **Breaking (entity):** `security: true` filters are removed: what must hold whatever a call asks is a policy, `policies: [{ must: { tenantId: $context.tenantId } }, { allow: { ownerId: $context.userId } }]` in `@Entity` or `defineEntity(...).policies()`. A filter naming `security` is refused, and `onMissing` is gone: a filter is skipped where the context lacks a key it reads.
- Row-level policies on every engine: rows any `allow` reaches and every `must` holds, by statement (`ops`), with a `check` for written rows and a `when` on the context, reading relations too. An insert gets the fields a policy pins, and a write leaving its policies is refused.
- `f.number().tenant($context.orgId)` makes a column the row's tenant: every statement is held to the context's tenant, and an insert leaving it out is given it.
- `{ policies: 'native' }` on a Postgres or CockroachDB pool has the database hold them: migrations install each `CREATE POLICY` and switch row-level security with a table's first and last, each transaction binds the context, and a role that bypasses row-level security is refused under one. `{ policies: false }` holds none, for a trusted job.
- `$context` reads the context as data, typed by `UqlContext`, in a policy, a filter's `where` and `.tenant()`.
- `explainPolicies(Entity, access)` answers the `where` and `check` the policies hold a statement to.
- Drift reports a policy missing or stale.

## [0.114.4] - 2026-11-11

- `upsertOne` and `upsertMany` resolve to a defined key, as an insert does, so callers need no `undefined` check. A row naming no conflict key is inserted and reports its key on every engine, `returning` included.
- `WriteResults` names one result per write kind, `written`, in place of `inserted` and `upserted`.

## [0.114.3] - 2026-11-09

- Document better a trigger's `on` is one event, with a body shared across events passed to each entry, and that `exists` answers whether anything matches.

## [0.114.2] - 2026-11-08

- **Fixed (querier):** an array in a `sql` template means the same in triggers and checks as in queries: one Postgres array, as in `= ANY(${ids})`. Other engines reject it.
- `sql.join(values)` builds an `IN` list on any engine: `IN (${sql.join(ids)})`.

## [0.114.1] - 2026-11-07

- The skill's `contextOf` example reads the tenant off a verified session, typed as its `UqlContext` declares it.

## [0.114.0] - 2026-11-07

- **Breaking (http):** what a client may do is the definition's `wire`, replacing `serve`'s `ops` and `members`: `@Entity({ wire: ['read'] })` or `defineEntity({ wire })` for the entity, `f.string().wire(false)` or a relation's `wire` option for a member, on every route and relation reaching it. `serve(Entity, { use })` only adds middleware.
- **Breaking (http):** an API write the querier would drop, to a computed field or an update of an `updatable(false)` one, is refused with a 403.

## [0.113.0] - 2026-11-06

- **Breaking (http):** `createApi({ pool, include, contextOf, use })` replaces `createRequestHandler`: serve it with `toFetchHandler`, `toExpress` or `toRequestHandler`, or call `api.call(call, context)` from tRPC or oRPC. Middleware, `use: [(call, context, next) => next(call)]`, replaces the `pre`, `preSave`, `preFilter` and `post` hooks.
- **Breaking (http):** the wire is `{base}/:entity/:op`, the call one JSON object, read by `GET ?q=` and written by a JSON `POST`; the REST routes are gone.
- **Breaking (http):** a failure answers `{ error: { message, status, kind, path } }`, and only a `UqlError` answers its own status and message: refuse a client with `new UqlRequestError('unauthorized', 401)`.
- **Breaking (client):** `createClientQuerier(httpTransport(url))` replaces `HttpQuerier`, and answers what the pool answers, not `{ data, count }`.
- **Breaking (nestjs):** `getContext` is `contextOf`, and may be async.
- `serve(Entity, { ops, members })` declares what a client may do to each entity and field, `createQueryOptions` answers TanStack Query options keyed by the call a read makes, and a `security` filter's `ops` holds it to some statements: anyone reads a row, only its author writes it.
- `uql-codemod` unwraps the client's results, renames `getContext`, and names what replaces each removed export.

## [0.112.1] - 2026-11-05

- **Fixed (http):** a `Date` and a `bigint` cross HTTP as the entity holds them, in rows, the keys a write answers, filters and updates.
- **Fixed (querier):** a `$where` value that is a class instance, such as a `URL`, is compared instead of dropped.
- **Fixed (mariadb):** a `LOWER` or `UPPER` default no longer drifts on every sync.
- `uql-orm/browser` ships no prebuilt `uql-browser.min.js`.

## [0.112.0] - 2026-11-04

- A relation decorator takes its target first, as `rel.*` does: `@ManyToOne(() => User, { references: (post) => post.authorId })`. `uql-codemod` rewrites it.
- **Fixed (entity):** a defined entity's aggregate can read its own to-many, as `childCount: () => folder.children.count()` does.
- `uql-codemod` names a defined entity's rows `interface Post extends InstanceType<typeof Post> {}`, so hovers print `Post`.

## [0.111.2] - 2026-11-04

- **Fixed (types):** without `strictNullChecks`, a key you supply, such as a composite key's `.references()` column, can be declared with `!`.
- `@Field` refuses a key nothing fills typed `| undefined`, as it does one declared `?`.
- PGlite needs 0.5.10 or later, and binds 65535 values a statement, so a large insert splits into fewer.

## [0.111.1] - 2026-11-01

- An insert or a save resolves to a defined key, `number` for `id?: number`, with no `!`.
- An insert on a SQL engine refuses a key it leaves out unless the entity declares what fills it (`.autoIncrement()`, `.default()`, `.onInsert()`).

## [0.111.0] - 2026-11-01

- **Breaking (entity):** `f.number().autoIncrement()` is a generated key; `.id()` alone is a key you supply, and `.autoIncrement(false)` is gone. `uql-codemod` rewrites numeric keys.
- **Breaking (entity):** an insert must name a key nothing fills, and `@Field` refuses `?` on a numeric or `.references()` one.
- **Fixed (mysql):** ids a column default fills are reported, batches included.
- **Fixed (sqlite):** a supplied integer key is `INT`, so a missing one is refused, not numbered.
- **Fixed (types):** an `exactOptionalPropertyTypes` project can pass a pool to `Config`.

## [0.110.0] - 2026-10-31

- A column's type argument brands it: `f.uuid<UserId>()`, `f.json<Settings>()`, and the brand holds across a foreign key. `.narrow<T>()` is gone.
- `DateColumnType`, `BlobColumnType` and `VectorColumnType` are gone: `ColumnType` covers them.

## [0.109.2] - 2026-10-30

- The deprecated `raw` export is gone: `sql` replaces it, and `npx uql-codemod` renames it.

## [0.109.1] - 2026-10-29

- **Fixed:** on SQLite 3.54+ (Node 27's `node:sqlite`), a `$pull` stores the array it keeps as an array, not as its JSON text.

## [0.109.0] - 2026-10-29

- **Breaking:** an upsert's update is its query's `$update`, beside `$conflict` and `$where`, and the options follow the rows, as on every write: `upsertMany(Job, { $conflict: { key: true }, $update: { runs: { $inc: 1 } } }, rows)`. `upsertInto` alike, its query typed `TriggerUpsert<E>`. `npx uql-codemod` rewrites both.
- `{ returning: true }` reads back every field a read returns.
- On a querier, every method taking a query also takes the entity as its `$entity`, `updateMany`, `restoreMany`, `aggregate` and the upserts now included.
- `refs(() => Order, 'o')` reads an entity declared later, a computed field's SQL included. `aliasOf(o)` renders the name its columns are qualified by, for SQL reading the whole row or naming a derived table, and `sql.id(name)` quotes a name a statement makes up.
- `uql-codemod` keeps a column whose builder a `const` holds, `@Field(money.nullable())`, instead of reporting it.

## [0.108.1] - 2026-10-29

- The `uql-orm` skill has a pre-finish checklist, shows a `$where` comparing two columns, names the APIs it covers in its description, and repeats nothing.

## [0.108.0] - 2026-10-29

- **Breaking:** an upsert takes its conflict keys as a query, `upsertMany(Job, { $conflict: { key: true } }, rows, update)`, and a `$where` beside them limits which found rows take the update, in one statement on every SQL engine. `upsertInto` alike; `QueryConflictPaths` is `QueryConflictKeys`. `npx uql-codemod` rewrites both.
- **Breaking:** on MongoDB, a write of several steps (an upsert with an `update` or a `$where`, an `updateMany` or `deleteMany` that reads ids first, cascades or runs hooks) opens no transaction of its own: run it in `transaction()` to make it all-or-none.
- **Breaking:** a JSON column's default is a document: `.default('draft')` stores `"draft"`, and JSON text such as `.default('{}')` is refused.
- `returning` is read off the write's own statement, `RETURNING` or `OUTPUT`, on PostgreSQL, CockroachDB, SQLite, SQL Server and MariaDB (but for an update).
- Saves and upserts take a versioned entity: a stale row throws `UqlOptimisticLockError`.
- A `$where` operator takes a ref to another column wherever it takes a value, `{ effectiveTo: { $gt: rate.effectiveFrom } }`, on every engine. A ref of another entity than the one queried is refused.
- `tableOf(Entity)` names a table in raw SQL, its columns read off `refs(Entity, 'o')`.
- A trigger's `insertInto` and `upsertInto` fill `.onInsert()` values, and `tsc` and `sync` refuse a row missing a required column.
- An enum's check and MongoDB's validator keep its values sorted; the next migration renames each check declared out of order once.
- `DerivedFields` and `DerivedRow` are `AggregateFields` and `AggregateRow`. A custom SQL dialect has no `getComparisonKey`.
- **Fixed:** a multi-row insert or upsert matches each id and `returning` row to its row by key, never by the order the engine reports them in; rows a `.default(uuid)` key fills insert one per statement.
- **Fixed:** on SQLite and SQL Server, `returning` reports the value a stamp writes, and a stamp's SQL reading its own row syncs on every engine.
- **Fixed:** on SQL Server, a uuid reads back lowercase, as written.
- **Fixed:** on MongoDB, an upsert updates the soft-deleted document it finds instead of inserting a duplicate.

## [0.107.3] - 2026-10-28

- The `uql-orm` skill is shorter and covers every `$where` operator (`$exists`, `$text`, `$all`, `$size`, `$elemMatch`, `$near`, the case-insensitive text forms), relation filters, filters for soft delete and tenants, hooks, pool options and `sql` conditions over `refs()`.

## [0.107.2] - 2026-10-28

- The README's `defineEntity` example shows its imports and the `type Post = InstanceType<typeof Post>` line that names its rows. Also better formatting for the readme.md

## [0.107.1] - 2026-10-28

- The types `defineEntity` takes and returns are named for it: `SchemaEntity` is `DefinedEntity`. Its docs page is now [/entities/define-entity](https://uql-orm.dev/entities/define-entity).

## [0.107.0] - 2026-10-27

- **Breaking:** on MongoDB, a foreign key only a relation declares is stored as an `ObjectId`, as an `f.references()` one is, so `$populate` and `$count` find its rows. Convert documents written before: `db.posts.updateMany({ author: { $regex: '^[0-9a-fA-F]{24}$' } }, [{ $set: { author: { $toObjectId: '$author' } } }])`.
- **Fixed:** a numeric key a one-to-one shares with its target is no longer auto-incremented where only the relation declares it; `drift:check` reports an existing table that is.
- The `uql-orm` skill covers JSON properties as `Json<T>`, the codemod upgrade path, `abstract` in `defineEntity`, and the decorator and schema trade-offs.

## [0.106.1] - 2026-10-26

- Entities with indexes type-check about 5% faster.

## [0.106.0] - 2026-10-26

- **Breaking:** a JSON column's payload is a Standard Schema, `f.json(schema)`, typed by its output. The `shape` option is gone.
- **Breaking:** `defineEntity` has no `.references()` section. A foreign key is a relation in `.relations()`, checked against its key's type at compile time.
- **Feat:** `.relations()`' second callback reads the entity's own columns and relations, so a derived field may combine both. A computed or derived field is present on a default read; `.eager(false)` leaves it optional.
- A foreign key is checked by the kind a join compares: a bigint and a number are one kind, and a text column may reference an enum's literal key.
- `uql-codemod` converts a class registered with `defineEntity(Class, options)` into a schema, or leaves it as written with the reason. It moves a schema column's foreign key into its relation.
- **Fixed:** a schema entity extending a base takes the base's insert-optional fields as optional, and keeps its own `.default()` fields optional.

## [0.105.1] - 2026-10-25

- **Feat:** a schema's `.filters()` may follow `.relations()`, and filter through them at any depth, typed as a decorated entity's filters are.
- An abstract base (`abstract: true` or an `abstract class`) is a compile error as the target of a query, a write or a relation. A class typed `Type<E>` is now concrete: one that may be an abstract base is `AbstractType<E>`.

## [0.105.0] - 2026-10-25

Breaking changes; `uql-codemod` rewrites the code it can and reports the rest.

- **Breaking:** definitions are builders and folded options. Columns are `@Field(f.string().nullable())`, NOT NULL unless `.nullable()`, and keys are `.id()`, so `@Id` is gone. `@Index`, `@Filter` and `@Trigger` are gone too: a class lists `indexes`, `filters` and `triggers` in `@Entity({ ... })`, and `@Entity({ abstract: true })` declares a base that is never a table. `defineEntity(Class, options)` and the string-keyed definers are gone, as are `@Entity`'s `fields`, `relations`, `hooks` and `extends`. The migration builder uses the same methods.
- **Breaking:** index and JSON path entries are written by the helper their section hands over, `indexes: (post, index) => [index([post.title], 'by_title')]`. A JSON path is read off the column's ref, as a `$where` key is: `index([user.settings.theme])`, or `{ column: user.settings.rating, type: Number }`.
- **Breaking:** query API. `$exclude` is gone: `$select: { password: false }` leaves a field out. `QuerySql.render()` is `renderSql()`, and a column ref's key is `[REF_KEY]`. On MongoDB Atlas, a vector `$sort`'s `$project` answers the distance, lower nearer, as on the SQL engines, rather than Atlas's score.
- **Feat:** `defineEntity({ name, fields })` declares an entity as data, its row type derived from the columns, with chained sections for relations, indexes, checks, triggers, filters and hooks. Relations join by inference: a relation may leave out `references` or `mappedBy` where one member alone fits, and a schema's `.relations()` takes a second callback for aggregates. A find's row carries each number its `$sort` projects (`$project: 'distance'` or a `$text` score), and MongoDB indexes a path inside a document and the elements of an array there.
- **Fixed:** a foreign key holding its own type must hold the kind of key it references, in both forms and at run time, and a hook on a member that is no method throws where declared. `f.decimal(precision, scale)` takes its digits into its type, and a migration column refuses an option its type cannot take. `generate:entities` writes a JSON path index as its path and read type, with an unnamed one named after its path so two over one column do not collide. An empty `$project` throws on every SQL engine, and MongoDB refuses a `$text` search inside a populated relation by name.

## [0.104.1] - 2026-10-22

- **Fixed:** a generic function passing a `WireQuery<E>` it received to a read compiles again, as an oRPC or tRPC router does.

## [0.104.0] - 2026-10-22

- **Feat:** a find's row is narrowed at every depth of `$populate`: each relation's own `$select`, `$exclude` and `$populate` shape its rows, a nested to-many is a list, and a to-one populated with `$required: true` is present.
- **Feat:** a `$select` mixing positive and falsy entries narrows to its positive keys, as the runtime selects them, and an entry typed `boolean` to a field that may be absent.
- **Feat:** the `filledKey` brand lists the fields an insert may leave out because a default fills them, `[filledKey]?: 'stock'`, so they are declared `!` and present on every read.
- **Feat:** an aggregate checks every key it is given at any depth, an aggregate's own `$where` included.
- **Breaking:** a read captures its whole query: `QueryFindResult<E, Q>` takes the query (`typeof query`) or a key union, and `QueryProjected`, `QueryOneProjected`, `QueryKeysetProjected` and `ProjectedQuery` are gone. A wrapper forwarding a query types it `Captured<Query<E>, Q>`, an aggregate one `Captured<QueryAggregate<E, Q>, Q>`.
- `ReturningResult` is `WriteResults<E, S, V>`, keyed by the kind of write (`WriteResults<User, 'id', true>['inserted']`), and `ProjectedResult` and `ProjectedRead` are `ReadResults` and `EntityRead`.

## [0.103.2] - 2026-10-22

- **Fixed:** a populated to-many is typed as a list on a find with no `$select` or a mixed one too, so it maps without a guard.

## [0.103.1] - 2026-10-22

- **Feat:** the `uql-orm` agent skill covers aggregates, which compute distinct values and counts in SQL instead of loading rows.

## [0.103.0] - 2026-10-21

- **Feat:** `$candidates` works outside a transaction on Postgres, CockroachDB and Neon: the tuned read opens its own (one HTTP request on Neon). A tuned `findManyStream` still needs one.
- **Feat:** `NeonQuerierPool` holds no connection, so one pool at module scope serves every request on Cloudflare Workers, transactions included.
- **Fixed:** on Cloudflare Workers (`nodejs_compat`), a `transaction(callback)` hung, and `withContext` was lost after the first `await`.

## [0.102.7] - 2026-10-20

- **Feat:** a large `insertMany` or `upsertMany` is all-or-nothing on every database, Cloudflare D1 included, and takes one round trip on D1, libSQL, Turso and Neon.
- **Feat:** `NeonQuerierPool` queries over HTTP, so it runs on edge runtimes; transactions and streams still use a WebSocket.
- **Fixed:** an upsert without `update` no longer overwrites the key of the row it finds, and returns that row's id.
- **Fixed:** a foreign key with `references` and no `type` reads as the key it references, so a `BigInt` one comes back a `bigint`.

## [0.102.6] - 2026-10-15

- **Feat:** `keyOf` names a member from a selector and `sortOf` builds a `$sort` from `[key, direction]` pairs, for code generic over its entity.

## [0.102.5] - 2026-10-13

- **Fixed:** an unstored `computed` field is parenthesized wherever it's inlined, so a comparison used as a boolean (`$where: { onTime: true }`) no longer fails on Postgres.
- **Fixed:** `generate:entities` drops and recreates a table's triggers around a changed column only when they name that column.
- **Fixed:** a generated `down` re-adds a dropped required column with no default as nullable, with a warning, instead of failing on a table with rows.

## [0.102.4] - 2026-10-13

- **Feat:** on MongoDB, an aggregate's own `$where` takes every operator a query's `$where` takes except `$text`, adding the string operators, `$regex`, `$all`, `$size` and `$elemMatch`.
- **Fixed:** on MongoDB, an aggregate's own `$where` read a value starting with `$` as a field name, and let a string pass `$gt: 1`.
- **Fixed:** on MongoDB, a field's `$not` with a plain value or a list, `{ name: { $not: 'a' } }`, was refused by the server.

## [0.102.3] - 2026-10-13

- **Feat:** an aggregate's own `$where` filters through a relation, as a query's does: `{ $count: '*', $where: { lines: { title: 'x' } } }`.
- **Fixed:** on MongoDB, a find with no `$select` sorted by a relation's `$count` or nearest vector answered with an internal `_uql_rel_sort_` field on each row.

## [0.102.2] - 2026-10-12

- **Feat:** a JSON array column, `Json<T[]>` or `Json<T>[]`, takes `$pull`, `$push` and `$addToSet`, each a list of elements: `{ tags: { $addToSet: ['news'] } }`.
- **Fixed:** on MongoDB, a populated relation whose reference is stored under the relation's name (`@Field({ name: 'author' }) authorId`, as Mongoose stores a `ref`) came back in place of the reference.
- **Fixed:** on SQL Server, a JSON array filter or update failed on a column holding a bare string or number and missed an array stored after whitespace; `$pull` of `'1'` also removed `1`, and of an object or array removed nothing.
- **Fixed:** on embedded Turso, `$push` and `$addToSet` of `true` or `false` appended nothing.

## [0.102.1] - 2026-10-12

- **Fixed:** a JSON `null` in `$pull`, `$push` or `$set` now works as on MongoDB on every engine. Before, `$pull: { tags: null }` emptied the array on Postgres and CockroachDB.
- **Fixed:** `$push` onto a `NULL` JSON column creates the document, as `$set` does.
- **Feat:** `$addToSet` adds a string, number or boolean to a JSON array only if it isn't there yet.
- **Feat:** JSON `$set` and `$unset` take dotted paths, such as `{ $set: { 'billing.plan': 'pro' } }`; `$set` creates the missing parents.
- `$regex` patterns starting with `(?i)` ignore case, on every engine but an embedded libSQL file.

## [0.102.0] - 2026-10-11

- **Fixed:** `updateMany`/`deleteMany` with `returning`, paged writes and read-first upserts could report or write a row another writer changed meanwhile; they now hold the rows they read until they write.
- An update or hard delete with `returning` is one statement on Postgres, CockroachDB and SQLite.
- **Feat:** `transaction(fn, { readOnly: true })` opens a read-only transaction.
- On MongoDB, an `updateMany` or `deleteMany` that is paged, filtered through a relation, hooked, cascading or `returning` runs in a transaction, which needs a replica set.

## [0.101.6] - 2026-10-10

- An unnamed partial index's name carries a hash of its `where`, so editing the predicate replaces the index; adding or removing a `where` on any index rebuilds it.

## [0.101.5] - 2026-10-10

- A subclass inherits the indexes, checks and triggers its base declares, and may declare no field of its own.
- **Fixed:** a base's hook ran twice on a class two levels below it when the class between them was an entity.

## [0.101.4] - 2026-10-10

- `uql-orm/migrate` and `uql-orm/nestjs` no longer export the schema introspector classes or `UqlContextInterceptor`; the migrator and the Nest module use them as before.

## [0.48.2] - 2026-10-10

- The codemod renames `raw` to `sql` at the import and every use, and writes ``sql`...` `` and `sql.text` where it rewrites SQL.

## [0.101.3] - 2026-10-10

- Generated migrations write ``querier.run /*sql*/ `...` ``, the comment editors such as es6-string-html highlight as SQL.

## [0.101.2] - 2026-10-10

- Renamed: `raw` is now `sql`, the tag editors highlight as SQL: ``sql`...` ``, `sql.join`, `sql.text`. `raw` still works, deprecated.
- `generate:from-db` writes ``sql`...` `` in entities.

## [0.101.1] - 2026-10-10

- `uql-orm/migrate`, `uql-orm/http` and the driver entries export only what the docs use: the CLI helpers, DDL classes, drift detection and the dialects' feature tables are no longer exported.
- **Fixed:** an upsert of a composite-key row, found by another unique column, reports the key it has in the database.

## [0.101.0] - 2026-10-09

- Runs on Node 22.18 and newer, not only 24.
- Saving a relation works with a composite key on the parent, the target or both.

## [0.100.3] - 2026-10-09

- Reads and writes are faster and allocate less, on every engine.
- Deno is no longer officially supported: its team joined Cloudflare, and the runtime gets fixes for one more year only.
- Fixed: on the Postgres family, a raw query's `timestamp[]` and `date[]` read in the process's zone, `numeric[]` as rounded floats, and `int8[]` elements as a `BIGINT` does.

## [0.100.2] - 2026-10-09

- `uql-codemod` rewrites `run(sql, [values])` and `all(sql, [values])` with `?` or `$n` placeholders into tags.

## [0.100.1] - 2026-10-08

- Fixed: the migration CLI on Node with tsx shares the config's `uql-orm` instead of loading a second copy.

## [0.100.0] - 2026-10-08

- **Breaking:** entries renamed to `uql-orm/mariadb`, `uql-orm/mongodb` and `uql-orm/bun-sql`; `uql-orm/type`, `/dialect`, `/entity`, `/querier` and `/namingStrategy` are gone, import from `uql-orm`. [`uql-codemod`](https://uql-orm.dev/codemod) rewrites the imports.
- **Breaking:** raw SQL is a tag, ``pool.all`SELECT ... WHERE id = ${id}` ``, binding each value; `all` and `run` no longer take a plain string. `raw.join` composes fragments, `raw.text(sql)` runs trusted text.
- **Breaking:** `transaction()` inside another is a savepoint, and a pool call inside a transaction callback joins it.
- **Breaking:** a to-many update keeps the children the payload lists and removes the rest.
- **Breaking:** `upsertOne`/`upsertMany` resolve to ids, like inserts.
- **Breaking:** a `decimal` reads and writes as exact text (`string`) on every engine; `type: Number` opts in to a number.
- Renamed: `Sqlite3QuerierPool` is `SqliteQuerierPool`, the migration builder's types drop their `I` prefix, `/http`'s `HookContext` and `Hook` are `RequestHookContext` and `RequestHook`.
- Every write takes `{ returning: { ...fields } }` and resolves to those rows.
- `querier.onCommit(fn)` runs after the outermost commit.
- An untyped JSON column is a bare `Json`; `Json<unknown>` no longer compiles.
- An `undefined` in `$where` or `$having` throws instead of matching everything.
- `generate:entities` renames a column in place only when the names differ by case or underscores; it suggests other renames.
- MongoDB enforces checks and enums through a collection validator.
- A sync creating tables is several times faster on MySQL, MariaDB and CockroachDB.
- Fixed: concurrent transactions on SQLite, PGlite and local Turso; a cascade delete through a to-one deleting an unrelated row; MongoDB upserts dropping `onInsert` fields; `uql-orm/mssql` on Node; `/http` answers 400 to a malformed body.

## [0.99.0] - 2026-10-07

- A migration file that fails to load stops `up` and `down` before anything runs, instead of being skipped.

## [0.98.0] - 2026-10-07

- **Breaking:** `$regex` is case-sensitive on MySQL and MariaDB, as on every other engine.
- `$regex` runs on SQLite through `better-sqlite3` and `node:sqlite`.
- Fixed: `generate:from-db` and `drift:check` read partial indexes on SQLite and SQL Server and report fewer false drifts; changing a table's key works on CockroachDB.

## [0.97.0] - 2026-10-07

- Editing a check or an enum's values replaces it in the next migration or `sync`. Checks installed before are warned about: drop them by hand.
- `drift:check` reports a missing or stale check or trigger.

## [0.96.1] - 2026-10-06

- A long `$or` or `$and` nests shallower.

## [0.96.0] - 2026-10-06

- A foreign key covered only by a partial, fulltext, vector or prefix index gets its own index.
- `drift:check` on MongoDB refuses instead of always reporting drift.
- Fixed: a forced `sync` over a cycle of foreign keys on MySQL, MariaDB and SQL Server; a dropped Postgres connection crashing the process; a migration's `transaction: false`.

## [0.95.1] - 2026-10-01

- Fixed: a write split to fit the engine runs in one transaction; large mixed `insertMany` on D1 and SQL Server; leaving a `findManyStream` loop early on MariaDB; an upsert matching on a null conflict key.

## [0.95.0] - 2026-10-01

- **Breaking:** an upsert takes its update as the fourth argument instead of `{ update }`. `uql-codemod` rewrites it.
- Fixed: upserts and saves with a key write cascaded relations; boolean defaults no longer report drift.

## [0.94.0] - 2026-10-01

- A statement on a querier inside its own `findManyStream` loop throws instead of hanging. Streams run `@AfterLoad`.
- A statement binding more values than its engine allows throws `UqlUsageError`: split a long `$in`.
- Fixed: large batch writes and cascades on SQL Server, PGlite, MySQL, MariaDB and D1; JSON list defaults.

## [0.93.1] - 2026-10-01

- `$inc` and `$mul` step by another field: `{ total: { $inc: newRow.amount } }`.
- A generated migration alters a table's columns in one statement.

## [0.93.0] - 2026-10-01

- **Breaking:** the migration builder's `expr` is gone: use `currentTimestamp` and `raw` from `uql-orm`. `uql-codemod` rewrites them.
- New database defaults: `currentDate`, `currentTime`, `uuid` and `uuidv7`.
- Upserts take an update for a conflicting row: `{ uses: { $inc: 1 } }`.
- Triggers take `upsertInto`, `refuse(message)`, and `deferred: true` on Postgres.

## [0.92.0] - 2026-09-30

- **Breaking:** timestamps store milliseconds on every engine; `sync` migrates existing columns, `precision: 6` keeps one as is.
- **Breaking:** over HTTP, an update or delete answers the number of rows changed, not ids.
- `uql-orm/browser` no longer exports `getQuerier`, `getQuerierPool`, `setQuerierPool` or `ClientQuerierPool`: construct the `HttpQuerier` where it is used.
- On MongoDB, a `$select` without the key no longer returns `id`.
- Fixed: SQL defaults quoted by `generate:from-db`; `createTable('sales.orders')` schema; `ObjectId` comparisons on MongoDB; HTTP counts and `PATCH` from the browser client.

## [0.91.1] - 2026-09-28

- `Filled<T>` is gone: declare a field that `onInsert` or a `defaultValue` fills as optional, as before 0.91.0.

## [0.91.0] - 2026-09-28

- An insert requires every field declared `!`, except a single-column key and the `version`.
- A `type: 'time'` field is a `string`, as every driver returns it.

## [0.90.0] - 2026-09-26

- **Breaking:** `MongoQuerier` and the other MongoDB classes import from the MongoDB entry; `uql-codemod` moves them.
- Fixed: only the MongoDB entry's types need `mongodb` installed.

## [0.89.0] - 2026-09-26

- On SQL Server, a trigger's `where` works, and with `of` narrows the rows it writes for.

## [0.88.0] - 2026-09-26

- On the SQLite family, `sync` and `generate:entities` rebuild a table to retype a column, change its key or foreign keys, keeping its rows.
- A column made required fills its nulls with its default; without one, a table with rows is refused.

## [0.87.0] - 2026-09-26

- `generate:entities` renames a renamed field's column in place, keeping the data, and suggests `renameTable`.
- A retyped column casts its values on the Postgres family.

## [0.86.0] - 2026-09-26

- **Breaking:** `uql-orm/betterAuth` is gone, to return as a package of its own.

## [0.85.0] - 2026-09-25

- **Breaking:** `uql-orm/http` and `uql-orm/express` require `include` and serve only the entities it names; `exclude` is gone.
- `uql-orm/betterAuth` runs [Better Auth](https://better-auth.com) on every engine.

## [0.84.0] - 2026-09-25

- A `security` filter guards writes as it scopes reads: an insert gets its fields filled, an update cannot change them.
- Errors extend `UqlError`, carrying a `kind` and an HTTP `status`; `UqlSecurityError` answers `403`.
- Fixed: `uql-orm/http` answers `400` to a relation reaching an entity outside `include`.

## [0.83.1] - 2026-09-25

- Fixed: `$startsWith`, `$endsWith` and `$includes` match their text literally, and `$like` reads the same on every engine.

## [0.83.0] - 2026-09-24

- **Breaking:** a `Date` is the instant it names on every SQL engine, bound and read as UTC. Existing columns convert as the [upgrade guide](https://uql-orm.dev/upgrade-guide) says.
- `precision` on a `Date` field sets its fractional-second digits.

## [0.82.0] - 2026-09-24

- A trigger's `run` writes another table through its entity: one body for every engine.
- A field read off `refs(Entity)` carries its type.
- A `readonly` array or `as const` tuple is taken wherever a list is only read.
- Fixed: `updateMany` and `deleteMany` refuse a `$where` naming no rows instead of addressing the whole table.

## [0.81.0] - 2026-09-23

- A unique column is a unique index on every engine.
- `sync` and `generate:entities` rebuild an index that changed shape; a generated `down` restores a dropped column or foreign key.

## [0.80.0] - 2026-09-23

- **Breaking:** NULL compares the way each engine compares it: `$ne`, `$nin`, `$not` and `$nor` skip a NULL column on SQL. Add `{ col: null }` to an `$or` to include it.
- `@Trigger({ on, of, where, run })` declares database triggers on every SQL engine.
- `@Field({ computed, stored: ['update'] })` makes a column a stamp a trigger fills.

## [0.79.0] - 2026-09-21

- `columnType` takes an engine's own type as ``raw`tsvector` ``.
- Fixed: `length`, `precision`/`scale` and `dimensions` apply whichever option named the type.

## [0.78.0] - 2026-09-21

- `generate:from-db` carries a stored generated column over as `computed` plus `stored: true`.

## [0.77.1] - 2026-09-20

- A call the API cannot carry out throws `UqlUsageError`, answering `400` over HTTP.
- **Deprecated:** `UqlLockUsageError`, use `UqlUsageError`.

## [0.77.0] - 2026-09-19

- A versioned update is named by its id; `updateMany` over many rows is refused.
- `restoreMany` works on a versioned entity.

## [0.76.0] - 2026-09-19

- `@Field({ version: true })` makes a column an optimistic lock, throwing `UqlOptimisticLockError` (HTTP 409) when the row moved on.

## [0.75.0] - 2026-09-19

- `$sort` says where nulls land (`'ascNullsFirst'`, `'descNullsLast'`, ...), the same on every engine.

## [0.74.1] - 2026-09-19

- `generate:entities` and `sync` drop an index only when uql named it or the entity claims its name.

## [0.74.0] - 2026-09-19

- `$sort` ranks by a relation's row nearest a vector.
- A `computed` aggregate over a many-to-many needs no page.

## [0.73.1] - 2026-09-19

- Fixed: `uql-orm/migrate` loads without `mongodb` installed.

## [0.73.0] - 2026-09-18

- `WithDistance` and `WithScore` are one type, `WithProjection<E, K>`.
- On the SQLite family, a vector column created as `TEXT` before 0.71.0 reports drift: recreate it as `F32_BLOB`.

## [0.72.2] - 2026-09-18

- `$sort: { $text }` can return the relevance through `$project`.
- MongoDB reads a fulltext `config` as its language.

## [0.72.1] - 2026-09-18

- A fulltext index weighs its columns, which `$sort: { $text }` ranks by.

## [0.72.0] - 2026-09-18

- `$inc` and `$mul` update a numeric field in the statement.
- `$sort: { $text: 'desc' }` orders a `$text` search by relevance.

## [0.71.0] - 2026-09-18

- Vectors on the SQLite family and MariaDB are stored as float32 bytes, much faster; a vector index on libSQL and Turso Cloud is DiskANN.
- `@Index({ type: 'fulltext' })` works on Postgres and CockroachDB too.
- MongoDB migrations create Atlas vector search indexes.
- `uql-orm` ships an agent skill: point your `AGENTS.md` at `node_modules/uql-orm/skills/uql-orm/SKILL.md`.

## [0.70.0] - 2026-09-18

- **Breaking:** `deleteMany` and `updateMany` with no `$where` throw; pass `{ unfiltered: true }` to mean the whole table.
- A nullable column's property admits `null`, or declares `nullable: false`. `uql-codemod` rewrites it.
- `aggregate` groups by a to-one relation's field, and an aggregate filters its own rows with `$where`.
- Migrations take `transaction: false`.
- Removed: `$sumDistinct` and `$avgDistinct`.

## [0.69.0] - 2026-09-17

- Relation aggregates as fields: `@Field({ computed: (user) => user.posts.count() })`, plus `sum`, `min`, `max` and `avg`.
- Fixed: `$sum` over a BIGINT no longer rounds.

## [0.68.1] - 2026-09-17

- `WireQuery<E>` types an RPC input (tRPC, oRPC, TanStack Start).
- `D1Database` is renamed `D1Queryable`.

## [0.68.0] - 2026-09-17

- `$all` and `$elemMatch` match by content and JSON type on every engine.
- `$between` and `$not` work on JSON paths, and MySQL indexes a `jsonPath`.
- A vector search defaults to its index's metric.

## [0.67.1] - 2026-09-16

- Fixed: `HookContext` is exported from `uql-orm` again.

## [0.67.0] - 2026-09-16

- **Breaking:** the `uql-orm` root exports only the documented helpers; import the rest from `uql-orm/util`.
- `sync` and `generate:entities` read only your entities' tables.
- A cascaded write sends one statement per relation.

## [0.66.0] - 2026-09-16

- **Breaking:** every to-one declares its foreign key column and names it in `references`. `uql-codemod` adds the single-column ones.
- Definition mistakes no longer compile.

## [0.65.1] - 2026-09-14

- Fixed: relations resolve whichever entity is read first.

## [0.65.0] - 2026-09-14

- **Breaking:** a to-one names its foreign key column, `references: (post) => post.authorId`, and a `@Field({ references })` no longer adds a relation. The codemod adds it.
- A SQL querier without a native stream reads through a server-side cursor.

## [0.64.0] - 2026-09-14

- The migration builder runs on MongoDB, and MongoDB creates the indexes `@Index` declares.
- `migrationBuilderFor(querier)` replaces `new MigrationBuilder(querier)`.

## [0.63.0] - 2026-09-13

- An index expression is `raw` in the list itself: ``@Index((user) => [raw`lower(${user.email})`])``.
- Turso Cloud needs `@tursodatabase/serverless` 1.3+; a libSQL client you built goes to `LibsqlQuerierPool`.
- SQLite drivers read an integer past 2^53 as exact text.
- Removed: SQLite through `uql-orm/bunSql`; use `Sqlite3QuerierPool`.

## [0.62.0] - 2026-09-13

- `refs(Entity)` names a column in any `raw`, replacing `col()`.
- One spelling each: a check's and a filter's condition are `where`, `raw(fn, alias)` is `.as(alias)`, `$lock: { wait }` is `{ $wait }`.

## [0.61.0] - 2026-09-12

- `queryErrorKind(err)` names a failed query the same on every engine (`uniqueViolation`, `retryable`, ...).
- The HTTP handlers answer constraint violations with `409` or `400`.

## [0.60.0] - 2026-09-12

- Migrations run on MongoDB.
- `defineBuilderMigration` hands `up`/`down` the builder, the querier second.

## [0.59.0] - 2026-09-12

- `defineEntity` takes an `extends` base.

## [0.58.0] - 2026-09-11

- **Breaking:** a definition reads members off a map, `@Index((post) => [post.title])`, `mappedBy: (post) => post.author`, and an aggregate names fields by key in `$select`. `uql-codemod` rewrites them.
- Renaming a field or relation reaches every query that names it.

## [0.57.0] - 2026-09-11

- **Breaking:** a to-many `$populate` and `$count` read in the parent's statement, so MySQL needs 8.0.14+ and SQLite 3.44+.
- Every foreign key is indexed unless an index leads with it (`index: false` opts out).
- Relations and `$count` work in `findManyStream`.

## [0.56.0] - 2026-09-10

- `$text` without `$fields` searches the entity's fulltext index.
- `drift:check` reports a changed `ON DELETE` or `ON UPDATE`.

## [0.55.0] - 2026-09-10

- **Breaking:** a BIGINT past 2^53 reads as its exact text, where most drivers rounded it.
- A `bigint` past 2^53 is written exactly on every driver.
- `CrdbQuerier`/`NeonQuerier` are `PgQuerier`, `LibsqlQuerier`/`TursoQuerier` are `HranaQuerier`.
- SQL Server streams with backpressure, and a dropped connection no longer crashes the process.

## [0.54.0] - 2026-09-10

- An `after*` hook sees the row as written, generated id included.
- Every upsert reports every id, in payload order.
- Removed: `virtual` and `raw('sql')`. `uql-codemod` rewrites both.

## [0.53.0] - 2026-09-10

- **Breaking:** `$where` takes a map only: ids are `{ id: [1, 2] }`, a bare `raw()` goes in `$and`.
- `QueryWhereMap` is `QueryWhere`.
- Vector search on SQL Server 2025, and SQL Server migrations alter, rename and drop columns.

## [0.52.0] - 2026-09-09

- Microsoft SQL Server 2017+, through `uql-orm/mssql`.
- `findManyStream` streams for real on Bun SQL (Postgres, CockroachDB) and PGlite.

## [0.51.0] - 2026-09-09

- An upsert reports the entity's id, in payload order.

## [0.50.0] - 2026-09-09

- Every write method reports an id in one shape, and a composite insert reports its key.

## [0.49.0] - 2026-09-09

- **Breaking:** a key not called `id`, `_id` or `uuid` needs the `idKey` brand, a composite always. `uql-codemod` writes it.

## [0.48.0] - 2026-09-09

- **Breaking:** `saveOne`/`saveMany` upsert on the key a row names, and fire `@BeforeUpsert`/`@AfterUpsert` instead of the update hooks.
- **Breaking:** MongoDB stores and returns the key you declare; a minted one reads as a hex string.
- A one-to-one update replaces its child.

## [0.47.1] - 2026-09-09

- Fixed: `$not` and `$nor` at the root of a MongoDB `$where`; `{ $and: [] }`.

## [0.47.0] - 2026-09-09

- `$limit`/`$skip` inside a to-many `$populate` are per parent, and a many-to-many `$populate` can order and page.
- Bun SQL enforces foreign keys on SQLite.

## [0.46.0] - 2026-09-08

- `@Field({ computed, stored })` declares a column the database computes.
- **Deprecated:** `virtual`, renamed `computed`.
- `introspect(tables?)` reads just the tables named.

## [0.45.0] - 2026-09-08

- A sync applies foreign key changes, except on SQLite.
- A generated key is typed from its declaration, so MySQL and MariaDB keys lose `UNSIGNED`; a key filled by `onInsert` is not auto-increment.
- Removed: `serial`, `bigserial` and `smallserial` as `columnType`.

## [0.44.0] - 2026-09-07

- A schema can be defined at run time, `sync({ entity })` gives it a table. See [Runtime Schemas](https://uql-orm.dev/entities/runtime).
- `uql-migrate types` writes a `.d.ts` for the registered entities.
- `autoSync()`, `syncForce()` and `syncEntity(e)` are `sync()`, `sync({ force: true })` and `sync({ entity: e })`.

## [0.43.0] - 2026-09-07

- An option a column cannot use is an error instead of ignored.
- Fixed: drift misses a mismatched column type.

## [0.42.1] - 2026-09-05

- A migration can change a primary key.
- Constraint names read `<table>__<columns>_<kind>`; nothing existing is renamed.

## [0.42.0] - 2026-09-04

- Composite primary keys: a second `@Id` makes the key composite, addressed by an object naming every key.
- A typo'd `@Field` / `@Id` option is a compile error.

## [0.41.1] - 2026-09-04

- Enum fields, `@Field({ type: String, enum: [...] as const })`, enforced by a `CHECK` and by TypeScript.
- Table-level `CHECK` constraints through `@Entity({ checks })`.

## [0.40.0] - 2026-09-04

- `raw` is a tagged template, binding every interpolation.
- **Deprecated:** `raw('sql')`. `uql-codemod` rewrites it.

## [0.39.0] - 2026-09-03

- `$near` filters by vector distance in `$where`, and `$candidates` sets ANN recall per query.

## [0.38.0] - 2026-09-03

- Indexes inside a JSON column, through `jsonPath` and `jsonArray`.
- The dialects moved to their own entries (`uql-orm/postgres`, `/mysql`, `/maria`, `/sqlite`).

## [0.37.1] - 2026-09-02

- Fixed: `findManyAndCount` with a `$lock` on the Postgres family, and with `$distinct`.

## [0.37.0] - 2026-09-02

- `exists`, `estimatedCount`, a capped `count`, and `$count` on relations, sortable.
- `findManyAndCount` is one statement on SQL.

## [0.36.0] - 2026-09-01

- `expr` defaults resolve per dialect; `expr.uuidv7()` is new.

## [0.35.0] - 2026-09-01

- The migration expression helper is `expr`, freeing `t` for the table callback.

## [0.34.1] - 2026-08-31

- Migrations understand `schema`.

## [0.34.0] - 2026-08-31

- `@Entity({ schema })`, and a default `schema` per pool.

## [0.33.0] - 2026-08-30

- The HTTP handler takes its pool as an option, or a function choosing one per request.
- Removed: `setQuerierPool`, `getQuerierPool` and `getQuerier`: pass the pool where it is used.

## [0.32.1] - 2026-08-30

- A populated to-many is always a list.

## [0.32.0] - 2026-08-30

- Find results are narrowed to what `$select` and `$exclude` projected.

## [0.31.5] - 2026-08-30

- MongoDB orders by a relation you did not populate.
- Type-checking is about a quarter cheaper.

## [0.31.4] - 2026-08-28

- Fixed: MongoDB ignoring `$distinct`, and `$limit` on `updateMany`/`deleteMany`.

## [0.31.3] - 2026-08-27

- A vector `$sort` works on `updateMany`/`deleteMany`.
- Type-checking is about twice as fast.

## [0.31.2] - 2026-08-27

- `Json<T>[]` is a field, not a relation.

## [0.31.0] - 2026-08-23

- PGlite: Postgres in-process, through `uql-orm/pglite`.
- `$populate` checks a relation's own `$select`/`$exclude`/`$sort`.

## [0.30.0] - 2026-08-20

- `count()` takes a filter only; `$limit: 0` returns zero rows.
- `$sum`/`$avg`/`$min`/`$max` are `| null` and take numeric columns only.
- Fixed: `@BeforeDelete`/`@AfterDelete` receive the deleted rows; a nullish id throws instead of addressing every row.

## [0.29.0] - 2026-08-20

- **Breaking:** `@Transactional()` and `currentQuerier()` are gone: wrap the body in `pool.transaction(async (querier) => ...)`.
- Releasing a querier with a transaction open rolls it back.

## [0.28.1] - 2026-08-16

- Fixed: MongoDB queries that filter, order and populate at once.

## [0.28.0] - 2026-08-16

- Ordering by a related field no longer needs `$populate`.
- Fixed: a group nested in `$and`/`$or`/`$not` losing its parentheses; `$i*` operators on case-sensitive collations.

## [0.27.0] - 2026-08-15

- `$lock` locks the rows a read returns, with `skip` and `nowait`.

## [0.26.2] - 2026-08-10

- `deleteMany` spends one statement unless it cascades or pages.

## [0.26.0] - 2026-08-09

- `sync` creates an index added to an existing entity, and `drift:check` reports one that changed.

## [0.25.1] - 2026-08-08

- `@Field({ references, onDelete })` cascades without a relation.

## [0.25.0] - 2026-08-08

- `onDelete`/`onUpdate` per relation.
- `bun:sqlite` and Turso enforce foreign keys.
- Fixed: `sync` and `generate:entities` leaving out foreign keys; cascade delete order.

## [0.24.7] - 2026-08-07

- Reads decode each value to the type its field declares.

## [0.24.6] - 2026-08-05

- Fixed: MongoDB ignoring `$select`/`$exclude` beside a relation.

## [0.24.3] - 2026-08-03

- `onInsert`, `onUpdate` and `defaultValue` must produce the field's type.

## [0.24.2] - 2026-08-03

- Fixed: field names unchecked in a project without `@types/node`.

## [0.24.1] - 2026-08-02

- `mappedBy` callbacks no longer need a `!`.

## [0.24.0] - 2026-08-02

- The pool runs every operation, so a helper can take a querier or the pool.

## [0.23.0] - 2026-08-01

- **Breaking:** decorators are the standard TC39 ones: no `experimentalDecorators` or `reflect-metadata`, and `type` is required on every `@Field`/`@Id`. `uql-codemod` does most of it; see the [upgrade guide](https://uql-orm.dev/upgrade-guide).
- `NodeSqliteQuerierPool` runs on `node:sqlite`.
- `await using querier = await pool.getQuerier()` releases on scope exit.

## [0.22.0] - 2026-07-31

- Vector search on every engine that has it.
- Index entries take expressions, prefix lengths, order, `INCLUDE` and operator classes.
- Turso: `uql-orm/turso` and `uql-orm/turso/local`.
- `addColumn`/`alterColumn` take a callback declaring the column.

## [0.21.0] - 2026-07-30

- `reflect-metadata` and `jiti` are optional peers.
- Relation filtering and `$size` on MongoDB.
- Fixed: relation subqueries bypassing `security: true` filters.

## [0.20.1] - 2026-07-27

- Fixed: a `security: true` filter skipped by a `$populate` with no `$where`.

## [0.20.0] - 2026-07-26

- `$merge` is `$set`, and `$pull` removes matching elements.
- Vector indexes declare `distance`.
- Fixed: `$push` onto a missing key on MariaDB and MySQL; MongoDB JSON operators stored as data.

## [0.19.0] - 2026-07-24

- Operators are typed per field, and JSON dot-paths are checked.

## [0.18.0] - 2026-07-23

- `$countDistinct`.

## [0.17.1] - 2026-07-20

- Logging: `slowQuery: 200`, and `logValues` (default `false`) replaces `logParams`.

## [0.17.0] - 2026-07-19

- A typo'd query key is a compile error.
- The SQLite family uses `RETURNING`.

## [0.16.0] - 2026-07-19

- `$group` lists the grouped columns, `$agg` the functions.

## [0.15.2] - 2026-07-10

- `insertMany` mixes rows with different columns and splits past the driver's bind limit.

## [0.15.0] - 2026-07-09

- `pool.findMany`/`findOne`/`count`/`aggregate` run one operation each.

## [0.14.1] - 2026-07-09

- `captureContext()` and `pool.withQuerier(cb, { context })`.

## [0.14.0] - 2026-07-08

- Query filters, `@Filter`, and `security` filters for multi-tenancy.
- `restoreOneById`/`restoreMany` and `withDeleted()`.
- Permanent deletes use `hardDelete` (was `{ softDelete: false }`).

## [0.12.0] - 2026-07-06

- `softDelete` moves from `@Entity` to `@Field`.

## [0.11.0] - 2026-07-06

- Foreign key columns are created from relations.

## [0.10.1] - 2026-07-03

- Fixed: 0.10.0 shipped only the browser bundle.

## [0.10.0] - 2026-07-02

- `uql-orm/http`, a framework-agnostic handler, and `uql-orm/nestjs`.
- Hooks receive one `HookContext` and abort by throwing.

## [0.9.4] - 2026-06-29

- The `$entity` call form is restored.

## [0.9.2] - 2026-06-10

- Fixed: Express's `req.query` discarding the middleware's coercion.

## [0.8.4] - 2026-04-11

- `$populate` for relations and `$exclude` for subtractive projection.

## [0.8.2] - 2026-04-04

- Fixed: generated migrations with LibSQL.

## [0.8.0] - 2026-04-03

- `defineEntity`, `defineField`, `defineId` and `defineRelation` for decorator-free entities.

## [0.7.10] - 2026-04-02

- JSON columns returned as text are parsed back.

## [0.7.9] - 2026-03-31

- `MongoDialect` imports from `uql-orm/mongo`.

## [0.7.0] - 2026-03-19

- Bun SQL, through `uql-orm/bunSql`.
- **Breaking:** `$ne` is null-safe everywhere, so rows with `NULL` in the column are included.

## [0.6.0] - 2026-03-18

- `$push` appends to a JSON array atomically.

## [0.5.0] - 2026-03-15

- CockroachDB.

## [0.4.0] - 2026-03-13

- `findManyStream()`.
- Removed: the deprecated `reference` field option; use `references`.

## [0.3.1] - 2026-03-12

- MongoDB Atlas vector search.

## [0.3.0] - 2026-03-12

- Vector similarity search through `$sort`, and vector columns and indexes.

## [0.2.7] - 2026-03-11

- `$size` takes comparison operators.

## [0.2.2] - 2026-03-09

- `querier.aggregate()`.

## [0.2.0] - 2026-03-08

- Transaction isolation levels.

## [0.1.1] - 2026-03-08

- Fixed: columns containing underscores unflattened into nested objects.

## [0.1.0] - 2026-03-08

- `@uql/core` is renamed `uql-orm`, reset to `0.1.0`. New home: [uql-orm.dev](https://uql-orm.dev).

Releases before the rename were published as `@uql/core` (`3.15.0` and earlier). Steps between versions: the [upgrade guide](https://uql-orm.dev/upgrade-guide).
