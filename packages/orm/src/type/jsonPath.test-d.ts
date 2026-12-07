/**
 * Typed JSON dot-paths in `$where` and `$sort`: a `Json<T>` field gives one typed path per nested key,
 * checked against that key's type; `Json` takes any path. Relations filter by nested objects,
 * never dotted keys, as the runtime does. Type-checked by `bun run ts` only.
 */
import { Entity, f, Field } from '../entity/index.js';
import type { Json, Querier } from '../index.js';

class Writer {
  id?: number;
  name!: string;
}

class Post {
  id?: number;
  title!: string;
  kind?: Json<{
    public?: 0 | 1;
    theme?: { color?: string };
    labels?: string[];
    items?: { id: string }[];
    misc?: unknown[];
  }>;
  data?: Json;
  attachments?: Json<unknown[]>;
  items?: Json<{ id: string; count: number; tags: string[] }>[];
  writer?: Writer;
}

declare const querier: Querier;

export async function jsonDotPathSafety() {
  // Typed paths resolve their value type: string paths get string operators, numeric paths
  // numeric operators, array paths array operators.
  await querier.findMany(Post, {
    $where: {
      'kind.public': { $gt: 0 },
      'kind.theme.color': { $startsWith: 'da' },
      'kind.labels': { $size: 2 },
    },
    $sort: { 'kind.public': 1 },
  });

  // Untyped Json payloads keep dot-path ergonomics: any suffix, and the FULL operator set stays
  // available - including the array operators, whose values are permissive on untyped paths.
  await querier.findMany(Post, { $where: { 'data.anything.deep': { $like: '%x%' } } });
  await querier.findMany(Post, { $where: { 'data.list': { $all: [1, 'x'] } } });
  await querier.findMany(Post, { $where: { 'data.list': { $elemMatch: { anyKey: { $gt: 1 } } } } });

  // A column holding a list of documents is read by `$elemMatch`, each key typed by the element's: a path
  // never steps into an array, which SQL would read as NULL.
  await querier.findMany(Post, {
    $where: { items: { $elemMatch: { id: { $startsWith: 'a' }, count: { $gte: 2 }, tags: { $size: 3 } } } },
  });
  // @ts-expect-error a path never steps into an array
  await querier.findMany(Post, { $where: { 'items.id': 'a' } });
  // @ts-expect-error nor sorts through one
  await querier.findMany(Post, { $sort: { 'items.count': 1 } });
  // @ts-expect-error nor through an array a document holds
  await querier.findMany(Post, { $where: { 'kind.items.id': 'a' } });
  // @ts-expect-error 'id' holds a string, not a number
  await querier.findMany(Post, { $where: { items: { $elemMatch: { id: 7 } } } });
  // @ts-expect-error 'nope' is not a key of Post.items' element
  await querier.findMany(Post, { $where: { items: { $elemMatch: { nope: 1 } } } });

  // @ts-expect-error an array of Json has no keys to $set
  await querier.updateOneById(Post, 1, { items: { $set: { id: 'a' } } });

  // Untyped array elements accept any keys, but $elemMatch still requires an object of conditions.
  await querier.findMany(Post, { $where: { attachments: { $elemMatch: { anyKey: 'x' } } } });
  // @ts-expect-error $elemMatch takes an object of conditions, not a bare scalar
  await querier.findMany(Post, { $where: { attachments: { $elemMatch: 5 } } });

  // JSON update operators are exclusive to Json fields.
  await querier.updateOneById(Post, 1, { kind: { $set: { public: 1 } } });
  // @ts-expect-error a plain string field does not accept JSON update operators
  await querier.updateOneById(Post, 1, { title: {} });

  // `$push`/`$pull` target array keys only, with the value typed as the element.
  await querier.updateOneById(Post, 1, { kind: { $push: { labels: 'new' } } });
  await querier.updateOneById(Post, 1, { kind: { $pull: { labels: 'stale' } } });
  await querier.updateOneById(Post, 1, {
    kind: { $pull: { labels: 'a' }, $unset: ['public'] },
  });
  // @ts-expect-error 'public' is not an array key, so it is not a $pull target
  await querier.updateOneById(Post, 1, { kind: { $pull: { public: 1 } } });
  // @ts-expect-error labels holds strings, not numbers
  await querier.updateOneById(Post, 1, { kind: { $pull: { labels: 7 } } });
  // @ts-expect-error $pull takes one element value per key, not an array of them
  await querier.updateOneById(Post, 1, { kind: { $pull: { labels: ['a', 'b'] } } });

  // A dotted `$set`/`$unset` names a nested object's key, its value typed by the path.
  await querier.updateOneById(Post, 1, { kind: { $set: { 'theme.color': 'dark' }, $unset: ['theme.color'] } });
  await querier.updateOneById(Post, 1, { data: { $set: { 'any.depth': 1 }, $unset: ['any.depth'] } });
  // @ts-expect-error 'theme.color' holds a string
  await querier.updateOneById(Post, 1, { kind: { $set: { 'theme.color': 7 } } });
  // @ts-expect-error 'theme.nope' is not a path of Post.kind
  await querier.updateOneById(Post, 1, { kind: { $set: { 'theme.nope': 'x' } } });
  // @ts-expect-error a dotted path never steps into an array
  await querier.updateOneById(Post, 1, { kind: { $unset: ['items.id'] } });

  // `$addToSet` targets an array of scalars, with the value typed as the element.
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { labels: 'new' }, $set: { public: 1 } } });
  // @ts-expect-error labels holds strings, not numbers
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { labels: 7 } } });
  // @ts-expect-error 'public' is not an array key
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { public: 1 } } });
  // @ts-expect-error an element that is a document has no equality every engine shares
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { items: { id: 'a' } } } });
  // An untyped element takes any scalar, as on a JSON array column.
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { misc: 'x' } } });
  // @ts-expect-error nor a document there
  await querier.updateOneById(Post, 1, { kind: { $addToSet: { misc: { a: 1 } } } });

  // A payload that is itself an array takes `$push`, `$pull` and `$addToSet`, each a list of its elements.
  await querier.updateOneById(Post, 1, { attachments: ['a', 'b'] });
  await querier.updateOneById(Post, 1, { attachments: { $pull: ['a'], $push: [{ any: 1 }], $addToSet: ['b', 2] } });
  await querier.updateOneById(Post, 1, { items: { $pull: [{ id: 'a', count: 1, tags: [] }] } });
  // @ts-expect-error each operand is a list of elements, not one
  await querier.updateOneById(Post, 1, { attachments: { $push: 'a' } });
  // @ts-expect-error items holds documents, so a string is no element of it
  await querier.updateOneById(Post, 1, { items: { $push: ['a'] } });
  // @ts-expect-error an element that is a document has no equality every engine shares
  await querier.updateOneById(Post, 1, { items: { $addToSet: [{ id: 'a', count: 1, tags: [] }] } });
  // @ts-expect-error an array has no keys to $set
  await querier.updateOneById(Post, 1, { attachments: { $set: { 0: 'x' } } });
  // @ts-expect-error an array has no keys to $unset
  await querier.updateOneById(Post, 1, { attachments: { $unset: ['length'] } });

  // An untyped payload is not an array, so it keeps the full operator set.
  await querier.updateOneById(Post, 1, { data: { $set: { anything: 1 }, $unset: ['other'] } });

  // An untyped column takes any JSON value whole.
  await querier.insertOne(Post, { title: 'a', data: { anything: 1 } });
  await querier.insertOne(Post, { title: 'a', data: 'text' });
  await querier.insertOne(Post, { title: 'a', data: [1, 'x'] });
  await querier.updateOneById(Post, 1, { data: { replaced: true } });

  // Unknown path on a typed JSON payload is a compile error.
  // @ts-expect-error 'nope' is not a key of Post.kind
  await querier.findMany(Post, { $where: { 'kind.nope': 1 } });

  // Dot-paths on non-JSON scalar fields are compile errors.
  // @ts-expect-error 'title' is not a JSON field
  await querier.findMany(Post, { $where: { 'title.foo': 1 } });

  // Relations are filtered via nested objects, not dotted keys.
  await querier.findMany(Post, { $where: { writer: { name: 'x' } } });
  // @ts-expect-error relation dot-paths are not supported
  await querier.findMany(Post, { $where: { 'writer.name': 'x' } });

  // Typed path values reject mismatched operators and values.
  // @ts-expect-error $size (array-only) is not applicable to a string-typed path
  await querier.findMany(Post, { $where: { 'kind.theme.color': { $size: 5 } } });
  // @ts-expect-error $gt value must match the path's type (string), not a number
  await querier.findMany(Post, { $where: { 'kind.theme.color': { $gt: 5 } } });
  // @ts-expect-error value must match the path's type
  await querier.findMany(Post, { $where: { 'kind.public': 'nope' } });

  // $sort dot-paths are restricted to JSON fields too.
  // @ts-expect-error 'title' is not a JSON field
  await querier.findMany(Post, { $sort: { 'title.foo': 1 } });
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

class Setting {
  id?: number;
  value?: Json<JsonValue>;
}

/** A `Json<T>` whose `T` holds `null`, a common `JsonValue`, is a field that may be `null`. */
export async function nullableJsonValue() {
  await querier.insertOne(Setting, { value: null });
  await querier.insertOne(Setting, { value: { theme: 'dark' } });
  const [row] = await querier.findMany(Setting, { $select: { value: true } });
  const value: JsonValue | undefined = row?.value;
  return value;
}

type JsonObject = { [key: string]: JsonValue };

class Sheet {
  id?: number;
  body?: Json<JsonObject>;
}

/** A recursive JSON value takes any path, each holding a JSON value. */
export async function recursiveJsonValue() {
  await querier.findMany(Sheet, {
    $select: { body: true },
    $where: { 'body.a.b': 'x', 'body.c': { $elemMatch: { d: 1 } } },
    $sort: { 'body.a': 1 },
  });
  await querier.findMany(Setting, { $where: { 'value.c': { $gt: 1 } } });
  await querier.aggregate(Sheet, { $group: { body: true }, $select: { count: { $count: '*' } } });
  await querier.deleteMany(Sheet, { $where: { 'body.a': null } });
  await querier.updateOneById(Sheet, 1, { body: { $set: { 'a.b': [1, 'x'] }, $unset: ['c.d'], $push: { e: 1 } } });
  // @ts-expect-error a JSON value is no Date
  await querier.findMany(Sheet, { $where: { 'body.a': new Date() } });
}

type Benefit =
  | { kind: 'commissionRate'; commissionBps: number; months: number }
  | { kind: 'percentOff'; bps: number; covers: { kind: 'seller'; sellerId: string } | { kind: 'all' } };

type Note = { v: string | { charAt: boolean } };

type Shelf = { kind: 'list'; items: string[] } | { kind: 'one'; items: { id: string } };

type Labels = { kind: 'none' } | { kind: 'tagged'; tags: string[] };

/** A union payload takes each member's paths, typed by the members holding it. */
@Entity({
  checks: (promo, check) => [
    check({
      $or: [
        { 'benefit.kind': 'commissionRate', 'benefit.commissionBps': { $gt: 0 } },
        { 'benefit.bps': { $lte: 10_000 } },
      ],
    }),
  ],
  indexes: (promo, index) => [
    index([promo.benefit.kind, { column: promo.benefit.commissionBps, type: Number }, promo.benefit.covers.sellerId]),
  ],
})
export class Promotion {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.json<Benefit>()) benefit!: Json<Benefit>;
  @Field(f.json<Benefit[]>().nullable()) history!: Json<Benefit[]> | null;
  @Field(f.json<Labels>().nullable()) labels!: Json<Labels> | null;
  @Field(f.json<(string | { id: string })[]>().nullable()) mixed!: Json<(string | { id: string })[]> | null;
  @Field(f.json<Note>().nullable()) note!: Json<Note> | null;
  @Field(f.json<Shelf>().nullable()) shelf!: Json<Shelf> | null;
}

// @ts-expect-error no member of Benefit holds 'nope'
@Entity({ checks: (unchecked, check) => [check({ 'benefit.nope': 1 })] })
export class UncheckedPromotion extends Promotion {}

// @ts-expect-error no member of covers holds 'nope'
@Entity({ indexes: (promo, index) => [index([promo.benefit.covers.nope])] })
export class UnindexedPromotion extends Promotion {}

export async function discriminatedUnionPaths() {
  await querier.findMany(Promotion, {
    $where: {
      'benefit.kind': 'percentOff',
      'benefit.commissionBps': { $gte: 100 },
      'benefit.months': 3,
      'benefit.bps': { $gte: 500 },
      'benefit.covers.kind': 'seller',
      'benefit.covers.sellerId': { $startsWith: 's' },
    },
    $sort: { 'benefit.bps': -1 },
  });
  // @ts-expect-error no member of Benefit holds 'nope'
  await querier.findMany(Promotion, { $where: { 'benefit.nope': 1 } });
  // @ts-expect-error no member of covers holds 'nope'
  await querier.findMany(Promotion, { $where: { 'benefit.covers.nope': 1 } });
  // @ts-expect-error 'benefit.bps' holds a number
  await querier.findMany(Promotion, { $where: { 'benefit.bps': 'x' } });
  // @ts-expect-error 'benefit.kind' holds one of the members' kinds
  await querier.findMany(Promotion, { $where: { 'benefit.kind': 'other' } });

  await querier.updateOneById(Promotion, 1, {
    benefit: { $set: { bps: 500, 'covers.sellerId': 's1' }, $unset: ['months', 'covers.sellerId'] },
  });
  // `$elemMatch` and the array operators take each member's keys too.
  await querier.findMany(Promotion, { $where: { history: { $elemMatch: { bps: { $gte: 500 }, months: 3 } } } });
  // @ts-expect-error no member of Benefit holds 'nope'
  await querier.findMany(Promotion, { $where: { history: { $elemMatch: { nope: 1 } } } });
  await querier.updateOneById(Promotion, 1, { labels: { $push: { tags: 'x' }, $addToSet: { tags: 'y' } } });
  // @ts-expect-error tags holds strings
  await querier.updateOneById(Promotion, 1, { labels: { $push: { tags: 1 } } });
  // @ts-expect-error a member that is a scalar holds no key
  await querier.findMany(Promotion, { $where: { mixed: { $elemMatch: { charAt: 1 } } } });
  await querier.findMany(Promotion, { $where: { mixed: { $elemMatch: { id: 'a' } } } });
  // A key holding an array in one member reads its elements, whatever another member holds there.
  await querier.findMany(Promotion, {
    $where: { 'shelf.items': { $all: ['a'], $elemMatch: { $startsWith: 'a' } }, 'shelf.items.id': 'b' },
  });
  // @ts-expect-error its elements are strings
  await querier.findMany(Promotion, { $where: { 'shelf.items': { $all: [1] } } });
  // @ts-expect-error a payload holding no array has nothing to push to
  await querier.updateOneById(Promotion, 1, { benefit: { $push: { kind: 'x' } } });
  await querier.findMany(Promotion, { $where: { 'note.v.charAt': true } });
  // @ts-expect-error a string member holds no key, so 'note.v.charAt' holds only the object member's boolean
  await querier.findMany(Promotion, { $where: { 'note.v.charAt': () => 'x' } });

  // @ts-expect-error 'covers.sellerId' holds a string
  await querier.updateOneById(Promotion, 1, { benefit: { $set: { 'covers.sellerId': 1 } } });
  // @ts-expect-error no member of Benefit holds 'nope'
  await querier.updateOneById(Promotion, 1, { benefit: { $unset: ['nope'] } });
}
