# API layer

**Built** (0.113.0). One operation layer every transport shares, an HTTP protocol uql owns, one client over any transport, and a declared exposure policy.

## The problem

- **Routing and running are one function.** `createRequestHandler` matches a method and a sub-path, then decodes, scopes and runs the operation. tRPC, oRPC, a server action or a NestJS controller needs only the running, and cannot reach it.
- **The client speaks REST alone, and answers differently from the server.** `HttpQuerier` builds URLs itself and resolves to `{ data, count }`, where the pool resolves to the value: code calling both branches on which it holds.
- **Hooks speak HTTP.** They see `method`, and `preSave` and `preFilter` are `pre` split by verb. They mutate the query in place.
- **Exposure is a hook's job.** A `post` hook stripping `passwordHash` from rows still lets `$where: { passwordHash: { $startsWith: 'a' } }` read it a character at a time; `$sort`, `$distinct` and aggregates leak it too. A body setting `role: 'admin'` is refused only by a `preSave` the user remembers to write.
- **A 500 answers the error's message**, a driver's included.

ZenStack v3 has the same handler-plus-adapters shape and enforces its policies in the ORM client. Remult declares exposure on the entity (`includeInApi`, `allowApiUpdate`). oRPC and Hono compose a middleware chain. None of them narrows a client's result by the server's policy without codegen.

## The design

### One call

```ts
type WireCall = {
  entity: string;
  op: ApiOp;
  id?: string | number;
  query?: object;
  payload?: unknown;
  hardDelete?: boolean;
};
```

Plain JSON, so it crosses any transport. `entity` is the entity's path (`entityPath`), `op` a querier method the API serves (`API_OPS`, which says what each does and answers). The flags leave the query: `findManyAndCount` is an op of its own, `hardDelete` a field of the call. `api.call` takes it as `unknown` and checks it with `parseWireCall`, so a transport that checks nothing (a tRPC procedure's input) is safe. A key the op does not take is refused, never ignored, so a client learns its call was not the one run.

`createApi({ pool, include, contextOf, use })` returns `api.call(call, context)`: JSON in, JSON out. It decodes its input by the entity (`parseWireQuery` refuses a clause the wire does not carry or a value of another type, and `readWireQuery` reads values back as the entity holds them), checks it, runs the middleware and the querier, and resolves to the result as JSON carries it (`writeWireData`: a `bigint` as its digits). So a transport needs no serializer of its own, and one that has one (superjson) hands over values the decoding reads as they are.

### Transports

- **HTTP, the protocol uql owns**: `{base}/:entity/:op`, the rest of the call one JSON object. A read is `GET ?q=`, which caches and an `EventSource` can open, or the object as the body of a `QUERY` (RFC 10008) or `POST`, past a URL's length limit; a write is a `POST`. The methods follow `API_OPS[op].access`, so a method an op does not take answers 405 with `Allow`. A body must be `application/json` (415 otherwise), which a cross-site form cannot send. An adapter hands `decodeRequest` the body as text, which it parses only once the method and the content type are taken, so a form's body never reaches a JSON parser; a body a framework parsed already passes as it is. Each refusal is a thrown `UqlRequestError` (404, 405, 415) or `UqlUsageError`, so an adapter answers them as it answers any failure. `http/route.ts` holds `encodeCall(call, readMethod)` and `decodeRequest(req)`, so a round trip is one test, and a client in another language reads the protocol off them. The server wrappers are `toFetchHandler(api)` (the last two path segments, so it mounts on a catch-all under any base), `toExpress(api)` (an unknown entity or op falls through to `next()`, its body unread) and `toRequestHandler(api)` (`undefined` for a route not served). Each asks `api.serves(entityPath, op)` once, then `answerRequest(api, req)`, which answers a served request, a failure included.
- **Any other** is user code over `api.call`: a tRPC or oRPC procedure, a server action, a NestJS controller. They integrate over `api.call`; the HTTP protocol stays uql's own, versioned under its base.

**What changes the result lives in the call; headers carry the request.** `hardDelete`, and later `returning`, are keys of the call; a different result shape is a different op (`count`, `findManyAndCount`). Headers carry `Authorization`, tracing, `Accept: text/event-stream`. So a call is one JSON value, identical over HTTP, tRPC or oRPC, checked by name, and a `GET` caches on its URL alone.

**Errors** answer `{ error: { message, status, kind, path } }`: `kind` is `queryErrorKind`'s, and `path` points at the refused value in the call (`['query', '$where', 'password']`, `['payload', 1, 'email']`), as FastAPI's `loc` does, so a form highlights the field. A querier's refusal names its place within the query (`['$limit']`), and the API answers it under `query`. A driver's message never leaves: an unknown failure is a generic 500.

### One client

`createClientQuerier(transport, { entityPath })`, where a transport is `(call, opts?) => Promise<unknown>`. It answers what the pool answers (rows, counts, ids, `[rows, count]`), reading each row back by the entity. `httpTransport(baseUrl, { headers, readMethod })` is the HTTP one, throwing `RequestError` with the status, kind and path; `(call) => trpc.uql.mutate(call)` is a tRPC one.

A cache keys a read by the call it makes: `createQueryOptions(transport)` records that call without sending it, so `['uql', entityPath, op, rest]` is the key and the read itself the fetch, and the two cannot drift. A read of more than one call has no single key and is refused.

Request notifications are a wrapper around the transport, not a process-wide bus, so a server rendering two requests keeps them apart.

### Middleware

`use: [(call, ctx, next) => next(call)]` replaces `pre`, `preSave`, `preFilter` and `post`. A middleware reshapes the call, aborts by throwing (a `UqlRequestError` answers its status), or reshapes the result it awaits. It runs before the pool resolves, and sees the result as the entity holds it.

- **The call is one member per op** (`ApiCall<E>`), so narrowing on `op` types the payload: a row, a list of rows, or an update's changes. It carries the entity's class, not its metadata, so a call to `User` is a call to `object` and the chain needs no cast.
- **The API's `use` runs on every call, a `serve`'s on its entity's alone**, after the API's, typed by the entity: what reads or writes members (stamping an author, scoping a read) belongs to the entity, what reads none (logging, a refusal) to the API.
- **Context**: with `contextOf`, the call runs inside `withContext` of what it resolved; without it, the call keeps the context its caller runs in, a tRPC middleware's included, so a procedure that set the tenant is not undone.

### Exposure

```ts
const User = defineEntity({
  name: 'User',
  wire: ['read', 'update'],
  fields: {
    id: f.number().autoIncrement(),
    passwordHash: f.string().wire(false),
    role: f.string().wire(['read']),
  },
}).relations((rel) => ({ sessions: () => rel.oneToMany(Session, { mappedBy: (s) => s.user, wire: false }) }));

include: [Post, User];
```

- **Nothing is served by default**: an entity reaches the wire only when an API's `include` names it, so one holding secrets (a session's token) stays off it unless named. `wire` narrows a served entity's members.
- **A member's exposure is its definition's `wire`**, on a field's builder or a relation's options, decorated or defined alike. It holds wherever the entity is reached, its own route and every relation into it, so no path can forget it. An entity's own `wire` lists the operations it takes, and `false` keeps it off every API, so `createApi` refuses one in `include`. The API names what it serves; `serve` adds middleware, nothing about exposure.
- **Operations are the querier's words.** An entity takes `('read' | 'insert' | 'update' | 'delete')[]`; a member `('read' | 'insert' | 'update')[]` or `false`, since a delete removes a row, never a field. `insert`, not `create`: the querier says `insertOne`.
- **`read` is everything that reads the value**: select, filter, sort, distinct, an aggregate.
- **A save carries both**: every field it names needs `insert` and `update`. So does a relation a write nests, which the cascade saves whatever the op; an update nesting a relation whose rows hold the key, a to-many or a one-to-one, also drops those it stops listing: it needs `delete` on the target where the cascade deletes them, and `update` on their key where it only unlinks them.
- **A JSON path reads its member**: `'meta.plan'` in a filter or a sort is checked as `meta`.
- **A key naming no member is refused in a query**, at every depth, so a hidden column is not reached by its own name or another casing. The dialects refuse it too, whoever sends it: see [query-terms.md](query-terms.md).
- **What states none takes every operation**: a member or an entity with no `wire`. A subclass declaring none takes its base's.
- **A write the querier would drop is taken and dropped, as a server call is**: a computed field, an `updatable(false)` one in an update. A whole row sent back, as an edit form sends it, updates; the field-level `wire` is what refuses.

One pure function, `exposedQuery`, gives the query a call runs with. Its walk refuses a relation out of `include`, an operation the entity does not take, and a field at any depth of the query or the body, with a `UqlSecurityError` naming the path. It reads the client's call, before any middleware, so what a middleware adds is the server's own. A read whose `$select` names no field to read leaves the hidden ones out at every depth, a `$text` naming none is held to those its index covers, and what is sent back carries none, a key a join reads for itself included (`writeWireData`).

Every API serving an entity shows it with the same members. A server that needs more, an admin tool, calls the pool directly or reshapes rows in a middleware. A policy resolved per request waits for a case that cannot.

### Errors

`toErrorResponse` answers a `UqlError` with its message, status, kind and path, a middleware's or a hook's `UqlRequestError` included. It takes no `status` off any other error, since libSQL's HTTP errors carry one and name tables: it answers a constraint violation with a generic 409 or 400, a retryable failure (a deadlock, a serialization failure) with a 503, and anything else with a 500 saying `Internal Server Error`: a driver's message names tables and echoes values.

## Rejected

- **Answers named after ops** (`findAndCount`). An answer is a shape, `rows`, `page`, `rowsAndCount`, `ids` or `count`: several ops share one, and the conversion switches on the shape.
- **Exposure per API** (`serve(User, { ops, members })`). A secret is one by nature, wherever it is served: a map beside the definition is a second place to keep in step, and a per-path rule (`company.employees` hiding `address`) is one more for each relation reaching it. Two APIs showing the same entity differently lost its only case.
- **REST routes per op** (`GET /user`, `PATCH /user/:id`, `DELETE /user/:id`). uql's ops do not map onto verbs (`saveOne` is an upsert, two ops would be `PATCH`), an option would need a header, and a filter on a write would have to fit a URL. One rule, `POST /:entity/:op`, holds every write.
- **Delegating the protocol to tRPC or oRPC.** They integrate through `api.call`; the HTTP contract stays uql's, so it does not change with a framework's version.
- **A client typed by the server's exposure** (`createClientQuerier<typeof api>`). Measured at about 26% more type instantiations a call, to turn a 403 that names the field into a compile error.
- **Options in headers** (a `Prefer` header). A header does not cross tRPC or oRPC, costs a CORS preflight, and needs `Vary` to cache.

## Open

- **Live queries.** A read the client subscribes to, answered again when a write changes it. Re-running each subscription after uql's own writes, under the subscriber's context (Remult's way), misses any other writer and needs a pub/sub across instances; reading each engine's change stream (logical replication, binlog, change streams) sees every writer but SQLite, D1 and libSQL have none. A `GET ?q=` with `Accept: text/event-stream` is the shape the wire leaves room for.
- **Procedures.** Custom logic beside the ops, declared in `serve` per entity or at the top level, a name never shadowing an op.
- **OpenAPI.** A spec generated from `API_OPS`, entity metadata and `serve`.
