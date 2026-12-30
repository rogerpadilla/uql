# Reading a query's keys

**Built.** A query is JSON a client may have written, so what each of its keys means is decided in one place, before any engine renders it.

- **A key names a member or nothing.** `findMember(meta, key)` answers a relation, a field, or a path into the document a field holds; `memberOf` refuses anything else. The API's exposure check, the policies and every engine read keys through it, so none can reach what another would refuse. `fieldOf` is the same rule where a column is written. `meta.fields[...]` takes the entity's own keys alone, so any other read does not compile, and the maps have no prototype, so a plain read is safe.
- **A `$where` key is a term.** `whereTerm` answers a group, a full-text search, a subquery's existence or a member, and each engine renders the term.
- **What a `$where` reads is one walk.** `someRead` answers each field, relation, SQL or unnamed field a predicate reads, and stops where its caller has what it asked. Whether a filter needs a lookup, whether a write can carry it, which fields a stored aggregate follows, whether a written row could vouch for itself and whether policies read each other in a circle all ask it, so a new operator is taught once.
- **A `$sort` is a list of steps.** `sortSteps` walks it across the joined relations, each step with its direction parsed, and each engine renders the steps.

**Rejected: resolving a whole query into a tree first.** Every scope merges its own filters and policies, a relation's subquery included, so the tree would be built again at each, and paid for on every read. Reading one key at a time costs what the lookups it replaced did.

**Verified** by `shouldAnswerNoHostileCallByWhatItHides`, on every engine: 150 generated calls mix honest keys with hidden, misspelled and mistyped ones, and must answer the same whatever the hidden columns and other tenants' rows hold. So a hidden value that is only filtered or sorted by fails it as one returned does.

## Where it lives

`query/` holds the query language: operators, conditions, sorting, joins, projections, filters, policies, and what a write puts in a row. It reads the entity metadata and imports no dialect, querier or migration, so every engine, the HTTP API and the migrator read a query through the same code. `util/` holds what knows nothing of queries.

## The SQL dialect's layers

Each reads only those below it, and an engine overrides any. They sit on `VectorSqlDialect`, which spells distances and tunes indexes.

1. `SyntaxSqlDialect`: identifiers, bound values, raw fragments, comparison operators.
2. `JsonSqlDialect`: a JSON column's document read, matched and updated by path.
3. `ReadSqlDialect`: projection, filter, ordering, page, aggregates and relations.
4. `AbstractSqlDialect`: inserts, updates, upserts, deletes, and the writes a trigger runs.

## The MongoDB dialect's layers

The same shape, on `AbstractDialect`: each file reads only those before it. One question goes up, `rowSource`, since a lookup reads a plain view's rows, which are a query's.

1. `MongoConditionDialect`: how a value compares, as a filter's operators and as an expression, and the path a field is stored by.
2. `MongoFilterDialect`: a `$where` with the lookups its relations need, a relation's aggregate, and ordering.
3. `MongoReadDialect`: a find's pipeline: projection, joins, page, vector and text search.
4. `MongoAggregateDialect`: groups, and the views read by a find or a group.
5. `MongoDialect`: what a document holds of a row, read and written.

**A condition is read once.** `renderFilter` writes a `$where` as a filter of MongoDB's own operators, and where no `$match` can sit, an aggregate's own `$where`, `filterExpression` turns that filter into an expression. So an expression knows only the few operators a filter is made of, and never what a uql operator means.

**What a pipeline computes for itself lives under one field**, `_uql_temp`: a relation condition's rows, a relation aggregate, a null flag, a score, the row of a relation only a `$sort` reads. Every clause reads a value there through `pathOf` or `joinedPath`, and `answerStages` alone puts one under a name the caller asked for. So a read cannot leak a value it only filtered or ordered by, and takes them all out with one `$unset`, or none where it projects. `readStages` holds the one order the stages run in; a new clause adds its stages to a part of it, and no removal of its own.
