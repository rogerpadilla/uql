<div align="center">

<a href="https://uql-orm.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rogerpadilla/uql/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/rogerpadilla/uql/main/assets/logo.svg" alt="UQL" width="72" height="72">
  </picture>
</a>

<h3>JSON-native ORM for TypeScript</h3>

<p>Queries are plain JSON, checked by the compiler, on every SQL database and MongoDB.</p>

<p>
  <a href="https://uql-orm.dev"><b>Website</b></a> ·
  <a href="https://uql-orm.dev/getting-started">Quick Start</a> ·
  <a href="https://uql-orm.dev/benchmark">Benchmark</a> ·
  <a href="https://uql-orm.dev/comparison">Compare ORMs</a> ·
  <a href="https://uql-orm.dev/blog/in-search-of-the-perfect-orm">Blog</a>
</p>

[![tests](https://github.com/rogerpadilla/uql/actions/workflows/tests.yml/badge.svg)](https://github.com/rogerpadilla/uql/actions/workflows/tests.yml)
[![Coverage Status](https://coveralls.io/repos/github/rogerpadilla/uql/badge.svg?branch=main)](https://coveralls.io/github/rogerpadilla/uql?branch=main)
[![npm version](https://img.shields.io/npm/v/uql-orm.svg)](https://www.npmjs.com/package/uql-orm)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/rogerpadilla/uql/blob/main/LICENSE.md)

</div>

---

```sh
npm install uql-orm pg
```

That is the whole install, `pg` swapped for your database's driver: `mysql2`, `mariadb`, `better-sqlite3`, `mongodb`, `@tursodatabase/serverless` or `@libsql/client` ([setup](https://uql-orm.dev/getting-started)). No compiler flags and no `reflect-metadata`.

<a href="https://uql-orm.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://uql-orm.dev/demo-dark.webp">
    <img src="https://uql-orm.dev/demo-light.webp" alt="A UQL query being typed: the compiler underlines the misspelled 'emial', then 'titel' three levels deep inside $populate, then '$like' on a numeric column">
  </picture>
</a>

The compiler catches each of those, with no codegen: the entities are the schema. Try the editor [on the home page](https://uql-orm.dev).

## How it fits together

### 1. The entities are the schema

```ts
// entities.ts
import { defineEntity, f } from 'uql-orm';

export const User = defineEntity({
  name: 'User',
  fields: {
    id: f.number().autoIncrement(),
    email: f.string().unique(),
  },
}).relations((rel) => ({
  posts: () => rel.oneToMany(Post, { mappedBy: (post) => post.author }),
}));
export interface User extends InstanceType<typeof User> {}

export const Post = defineEntity({
  name: 'Post',
  fields: {
    id: f.number().autoIncrement(),
    title: f.string(),
    likes: f.number().nullable(),
    authorId: f.number().nullable(),
  },
}).relations((rel) => ({
  author: () => rel.manyToOne(User, { references: (post) => post.authorId }),
}));
export interface Post extends InstanceType<typeof Post> {}
```

Or as [classes with standard TC39 decorators](https://uql-orm.dev/entities/basic).

### 2. A pool, and the migrations it drives

```ts
// uql.config.ts
import type { Config } from 'uql-orm';
import { PgQuerierPool } from 'uql-orm/postgres';
import { Post, User } from './entities.js';

export const pool = new PgQuerierPool({ connectionString: process.env.DATABASE_URL });

export default { pool, entities: [User, Post] } satisfies Config;
```

```sh
npm i -D tsx                                # Node only: the CLI loads uql.config.ts through it
npx uql-migrate generate:entities initial   # writes the diff against the database, to review
npx uql-migrate up                          # applies it
```

### 3. Query

```ts
import { Post } from './entities.js';
import { pool } from './uql.config.js';

const posts = await pool.findMany(Post, {
  $select: { title: true },
  $populate: { author: { $select: { email: true } } },
  $where: { likes: { $gte: 10 } },
  $sort: { likes: 'desc' },
  $limit: 10,
});
// SELECT "Post"."title", "author"."id" "author.id", "author"."email" "author.email"
// FROM "Post" LEFT JOIN "User" "author" ON "author"."id" = "Post"."authorId"
// WHERE "Post"."likes" >= $1 ORDER BY "Post"."likes" DESC LIMIT 10
```

The result is typed to what the query selected: `posts[0].author?.email` compiles, `posts[0].likes` does not.

The same queries run from the browser too: [serve them over HTTP, tRPC or oRPC](https://uql-orm.dev/http), each field exposed as its `wire` declares, held to the signed-in user by [row-level policies](https://uql-orm.dev/multi-tenancy) no call can turn off.

## Why UQL?

- **One API, everywhere it runs.** PostgreSQL, PGlite, CockroachDB, MySQL, MariaDB, MSSQL, SQLite, Turso, libSQL, Neon, Cloudflare D1, Bun's native SQL and MongoDB. The same code on Node 22.18+, Bun, [Cloudflare Workers](https://uql-orm.dev/cloudflare-d1), [AWS Lambda and Vercel](https://uql-orm.dev/serverless), and [the browser](https://uql-orm.dev/browser), with no native binaries on the `fetch`-based drivers.
- **Type-safe to the leaf, nothing to generate.** Every key is checked against your entity, down into populated relations and [JSON/JSONB](https://uql-orm.dev/querying/json) dot-paths, so `$like` on a numeric column is a compile error. No `.prisma` file, no generated client.
- **Plain data or decorators.** Declare entities with [`defineEntity`](https://uql-orm.dev/entities/define-entity), which needs no decorator transform, or as classes with [standard TC39 decorators](https://uql-orm.dev/entities/basic). Both are typed the same and mix in one project.
- **Light.** Zero runtime dependencies and every dialect in one package, yet `uql-orm/postgres` is about 57 kB gzipped. See [what we deleted to get there](https://uql-orm.dev/blog/zero-dependencies).
- **The hard things are built in.** [Semantic and vector search](https://uql-orm.dev/ai-semantic-search), [row-level policies](https://uql-orm.dev/multi-tenancy) holding every read and write on every engine, or enforced by Postgres's own row-level security, [soft-delete with restore](https://uql-orm.dev/entities/soft-delete), [views](https://uql-orm.dev/entities/views) typed by their query and held by their source's policies, [streaming](https://uql-orm.dev/querying/streaming), and [drift checks](https://uql-orm.dev/migrations) that catch a database that no longer matches.
- **Rules the database keeps.** [Checks](https://uql-orm.dev/entities/enum-checks) and [triggers](https://uql-orm.dev/entities/triggers) are declared on the entity in the same typed language as queries, not SQL strings, rendered for every SQL engine and kept in sync by migrations, so they hold for `psql`, a backfill or another service too.
- **Dates as dates.** [`.of(Temporal.PlainDate)`](https://uql-orm.dev/entities/basic#value-types) reads and writes a column as a `Temporal` type, a class of your own, or a library's such as decimal.js, on every engine and over HTTP.
- **SQL when you need it.** [`sql()`](https://uql-orm.dev/querying/raw-sql) fits anywhere a value or a field goes, [computed fields](https://uql-orm.dev/entities/computed-fields) are SQL you can filter and sort on, and a migration can be plain SQL.
- **The fastest ORM.** On a full PostgreSQL round trip it adds the least over hand-written driver code of any ORM in our open-source [benchmark](https://github.com/rogerpadilla/ts-orm-benchmark), on Bun and Node alike. The same benchmark [scores the types](https://github.com/rogerpadilla/ts-orm-benchmark#type-safety) by compiling ordinary mistakes in each ORM's API: UQL is the only one that catches them all.

## Get started

UQL is stable: since [1.0](https://uql-orm.dev/blog/uql-1), a patch never breaks code written from the docs. A minor rarely does, and then the [changelog](CHANGELOG.md) opens with it and the [upgrade guide](https://uql-orm.dev/upgrade-guide) says what to change. A major is kept for a large redesign.

Follow the [Quick Start](https://uql-orm.dev/getting-started), or [switch from](https://uql-orm.dev/switching-to-uql) Prisma, Drizzle, TypeORM or MikroORM. The [examples](https://github.com/rogerpadilla/uql/tree/main/examples) are runnable apps on Node, Bun, Next.js and Cloudflare D1, each checked in CI.

Using a coding agent? The package ships a [skill](https://github.com/rogerpadilla/uql/blob/main/.agents/skills/uql-orm/SKILL.md) for it, and every docs page is Markdown: [set it up](https://uql-orm.dev/ai-agents).

Release notes live in [CHANGELOG.md](https://github.com/rogerpadilla/uql/blob/main/CHANGELOG.md), and the build order for what comes next in [architecture/roadmap.md](https://github.com/rogerpadilla/uql/blob/main/architecture/roadmap.md).

---

## Enjoy UQL! ⭐

[![Star it on GitHub](https://img.shields.io/badge/Star_on_GitHub-3282b5?style=flat&logo=github)](https://github.com/rogerpadilla/uql)
