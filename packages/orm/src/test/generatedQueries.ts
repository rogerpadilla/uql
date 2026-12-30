import { defineEntity, f } from '../entity/index.js';
import type { Query, QueryUpsert, QuerySortDirection, QuerySortMap, QueryWhere } from '../type/index.js';
import { randomOf } from './hostileCalls.js';

/**
 * A small library whose every relation direction, relation aggregate and nullable column a generated query reads.
 * Ids are given, so the same rows are the same on every engine.
 */
export const GenAuthor = defineEntity({
  name: 'GenAuthor',
  fields: {
    id: f.string().id(),
    name: f.string(),
    rank: f.number().nullable(),
    mentorId: f.string().nullable(),
  },
}).relations(
  (rel) => ({
    mentor: () => rel.manyToOne(GenAuthor, { references: (author) => author.mentorId }),
    books: () => rel.oneToMany(GenBook, { mappedBy: (book) => book.author }),
  }),
  (author) => ({ bookCount: () => author.books.count() }),
);

export const GenBook = defineEntity({
  name: 'GenBook',
  fields: {
    id: f.string().id(),
    title: f.string(),
    genre: f.string().nullable(),
    pages: f.number(),
    price: f.number().nullable(),
    authorId: f.string().nullable(),
  },
}).relations(
  (rel) => ({
    author: () => rel.manyToOne(GenAuthor, { references: (book) => book.authorId }),
    reviews: () => rel.oneToMany(GenReview, { mappedBy: (review) => review.book }),
    shelves: () => rel.manyToMany(GenShelf, { through: () => GenPlacing }),
  }),
  (book) => ({
    reviewCount: () => book.reviews.count(),
    topStars: () => book.reviews.max((review) => review.stars),
  }),
);

export const GenReview = defineEntity({
  name: 'GenReview',
  fields: {
    id: f.string().id(),
    stars: f.number().nullable(),
    bookId: f.string(),
    deletedAt: f
      .number()
      .nullable()
      .softDelete(() => 1),
  },
}).relations((rel) => ({ book: () => rel.manyToOne(GenBook, { references: (review) => review.bookId }) }));

export const GenShelf = defineEntity({
  name: 'GenShelf',
  fields: { id: f.string().id(), label: f.string() },
});

export const GenPlacing = defineEntity({
  name: 'GenPlacing',
  fields: { id: f.string().id(), bookId: f.string(), shelfId: f.string() },
}).relations((rel) => ({
  book: () => rel.manyToOne(GenBook, { references: (placing) => placing.bookId }),
  shelf: () => rel.manyToOne(GenShelf, { references: (placing) => placing.shelfId }),
}));

/** A row an upsert finds by its code, with a fill of each kind; naming its parts makes the upsert read first. */
export const GenStock = defineEntity({
  name: 'GenStock',
  fields: {
    id: f.string().id(),
    code: f.string().unique(),
    title: f.string().nullable(),
    amount: f.number().default(0),
    made: f.string().nullable().onInsert('made'),
    edited: f.string().nullable().onUpdate('edited'),
    deletedAt: f
      .number()
      .nullable()
      .softDelete(() => 1),
  },
})
  .relations((rel) => ({
    parts: () => rel.oneToMany(GenPart, { mappedBy: (part) => part.stock, cascade: true }),
  }))
  .filters({ titled: { where: { title: { $isNotNull: true } } } });

export const GenPart = defineEntity({
  name: 'GenPart',
  fields: { id: f.string().id(), stockId: f.string().nullable() },
}).relations((rel) => ({ stock: () => rel.manyToOne(GenStock, { references: (part) => part.stockId }) }));

type Stock = InstanceType<typeof GenStock>;
type Author = InstanceType<typeof GenAuthor>;
type Book = InstanceType<typeof GenBook>;
type Review = InstanceType<typeof GenReview>;
type Shelf = InstanceType<typeof GenShelf>;

/** The rows an upsert meets: live, soft-deleted, and one a filter hides. */
export const STOCKED: readonly Pick<Stock, 'id' | 'code' | 'title' | 'amount' | 'deletedAt'>[] = [
  { id: 'k0', code: 'c0', title: 'old', amount: 1, deletedAt: null },
  { id: 'k1', code: 'c1', title: 'new', amount: 2, deletedAt: 1 },
  { id: 'k2', code: 'c2', title: null, amount: 3, deletedAt: null },
];

/** A seeded source of choices: one seed makes the same queries on every run and engine. */
class Choices {
  private readonly random: () => number;

  constructor(seed: number) {
    this.random = randomOf(seed);
  }

  below(count: number): number {
    return Math.floor(this.random() * count);
  }

  chance(percent: number): boolean {
    return this.below(100) < percent;
  }

  one<T>(options: readonly T[]): T {
    return options[this.below(options.length)];
  }

  /** The entries of `options` each kept at `percent`: some keys of a map. */
  some<T extends object>(options: T, percent: number): Partial<T> {
    return Object.fromEntries(Object.entries(options).filter(() => this.chance(percent))) as Partial<T>;
  }

  shuffled<T extends object>(map: T): T {
    const entries = Object.entries(map).map((entry) => [this.below(1000), entry] as const);
    return Object.fromEntries(entries.sort(([a], [b]) => a - b).map(([, entry]) => entry)) as T;
  }
}

/** The rows, spread so that nulls, ties, orphans, empty relations and soft-deleted children all occur. */
export function generatedRows() {
  const pick = new Choices(7);
  const list = <T>(count: number, row: (index: number) => T) => Array.from({ length: count }, (_, index) => row(index));
  const authors = list(7, (at) => ({
    id: `a${at}`,
    name: pick.one(['ann', 'bob', 'cat', 'dan']),
    rank: pick.one([null, 1, 2, 3]),
    mentorId: at && pick.chance(70) ? `a${pick.below(at)}` : null,
  }));
  const books = list(18, (at) => ({
    id: `b${String(at).padStart(2, '0')}`,
    title: pick.one(['ark', 'bay', 'cod', 'dew', 'elm']),
    genre: pick.one([null, 'art', 'bio', 'sci']),
    pages: pick.one([100, 200, 300]),
    price: pick.one([null, 5, 10, 20]),
    authorId: pick.chance(20) ? null : `a${pick.below(6)}`,
  }));
  const reviews = list(30, (at) => ({
    id: `r${String(at).padStart(2, '0')}`,
    stars: pick.one([null, 1, 2, 3, 4, 5]),
    bookId: books[pick.below(14)].id,
    deletedAt: pick.chance(25) ? 1 : null,
  }));
  const shelves = list(4, (at) => ({ id: `s${at}`, label: ['new', 'old', 'top', 'odd'][at] }));
  const placings = books.flatMap((book) =>
    shelves
      .filter(() => pick.chance(35))
      .map((shelf) => ({ id: `${book.id}${shelf.id}`, bookId: book.id, shelfId: shelf.id })),
  );
  return { authors, books, reviews, shelves, placings };
}

const PLACED: readonly QuerySortDirection[] = ['ascNullsFirst', 'ascNullsLast', 'descNullsFirst', 'descNullsLast'];
const PLAIN: readonly QuerySortDirection[] = [1, -1, 'asc', 'desc'];

/**
 * The queries of one seed. They keep to what every engine answers alike by design: a nullable column's order says where
 * nulls go, a negation reads a column holding none (SQL drops a null there, MongoDB keeps it), and an ordering ends in
 * the key, so a page is one page.
 */
export class QueryGenerator {
  private readonly pick: Choices;

  constructor(seed: number) {
    this.pick = new Choices(seed);
  }

  book(): Query<Book> {
    const { pick } = this;
    return this.paged({
      ...this.maybe(60, { $select: this.bookSelect() }),
      ...this.maybe(60, { $where: this.bookWhere(2) }),
      ...this.maybe(60, {
        $populate: pick.some(
          {
            author: this.authorJoin(2),
            reviews: this.paged({
              ...this.maybe(50, { $select: { stars: true } as const }),
              ...this.maybe(40, { $where: this.reviewWhere() }),
              $sort: { stars: pick.one(PLACED), id: pick.one(PLAIN) },
            }),
            shelves: this.paged({
              ...this.maybe(40, { $where: this.shelfWhere() }),
              $sort: { label: pick.one(PLAIN), id: 1 },
            }),
          },
          60,
        ),
      }),
      ...this.maybe(30, {
        $count: pick.some({ reviews: pick.one([true, { $where: this.reviewWhere() }]), shelves: true }, 70),
      }),
      $sort: this.bookSort(),
    });
  }

  author(): Query<Author> {
    const { pick } = this;
    return this.paged({
      ...this.maybe(50, { $select: this.authorSelect() }),
      ...this.maybe(60, { $where: this.authorWhere(2) }),
      ...this.maybe(60, {
        $populate: pick.some(
          {
            mentor: this.authorJoin(1),
            books: this.paged({
              ...this.maybe(60, { $select: this.bookSelect() }),
              ...this.maybe(40, { $where: this.bookWhere(1) }),
              ...this.maybe(40, { $populate: { author: this.authorJoin(1) } }),
              $sort: this.bookSort(),
            }),
          },
          70,
        ),
      }),
      ...this.maybe(30, { $count: { books: true } as const }),
      $sort: this.authorSort(2),
    });
  }

  /** Distinct rows, ordered by every column they hold, so their page is one page too. */
  distinct(): Query<Book> {
    const { pick } = this;
    const orders = {
      title: pick.one(PLAIN),
      genre: pick.one(PLACED),
      pages: pick.one(PLAIN),
      price: pick.one(PLACED),
      reviewCount: pick.one(PLAIN),
      topStars: pick.one(PLACED),
    };
    const $sort = { ...pick.some(orders, 50), title: pick.one(PLAIN) };
    return this.paged({
      $select: Object.fromEntries(Object.keys($sort).map((key) => [key, true])),
      $distinct: true,
      ...this.maybe(40, { $where: this.bookWhere(1) }),
      $sort: pick.shuffled($sort),
    });
  }

  /** A report, untyped as its columns are chosen at run time. */
  aggregate(): object {
    const { pick } = this;
    const $where = () => this.maybe(40, { $where: this.bookWhere(1) });
    const $group = pick.one([
      { genre: true },
      { title: true },
      { title: true, pages: true },
      { reviewCount: true },
      { by: { author: { name: true } } },
      { by: { author: { mentor: { name: true } } } },
      { by: { author: { name: true } }, mentor: { author: { mentor: { name: true } } } },
    ]);
    const functions = {
      rows: { $count: '*', ...$where() },
      priced: { $count: { price: true }, ...$where() },
      genres: { $countDistinct: { genre: true }, ...$where() },
      total: { $sum: { price: true }, ...$where() },
      most: { $max: { price: true }, ...$where() },
      least: { $min: { pages: true } },
      stars: { $sum: { reviewCount: true } },
    } as const;
    return this.paged({
      $group,
      $select: { n: { $count: '*' }, ...pick.some(functions, 50) },
      ...this.maybe(60, { $where: pick.one([this.bookWhere(1), { author: this.authorWhere(1) }]) }),
      ...this.maybe(40, { $having: { n: pick.one([{ $gt: 1 }, { $lte: 3 }, { $between: [1, 4] }]) } }),
      $sort: {
        ...this.maybe(50, { n: pick.one(PLAIN) }),
        ...Object.fromEntries(Object.keys($group).map((alias) => [alias, pick.one(PLACED)])),
      },
    });
  }

  /**
   * A condition of any shape on a book: every operator, alone or several on one field, negated and grouped, on columns
   * holding nulls too. Engines read some of these apart, a negated null above all, but one engine reads each one way.
   */
  condition(depth = 2): QueryWhere<Book> {
    const { pick } = this;
    if (depth && pick.chance(35)) {
      const clauses = Array.from({ length: pick.below(3) }, () => this.condition(depth - 1));
      return { [pick.one(['$and', '$or', '$not', '$nor'] as const)]: clauses };
    }
    const fields = {
      genre: this.fieldCondition(['art', 'bio', 'sci', 'b', null]),
      title: this.fieldCondition(['ark', 'bay', 'elm', 'a']),
      price: this.fieldCondition([5, 10, 20, null]),
    };
    return { ...pick.some(fields, 45), ...this.maybe(15, { reviews: this.reviewWhere() }) };
  }

  private fieldCondition<T extends string | number | null>(values: readonly T[], depth = 1): object | T | T[] {
    const { pick } = this;
    const list = () => values.filter(() => pick.chance(50));
    const value = () => pick.one(values.filter((it) => it !== null));
    const text = { $startsWith: 'b', $endsWith: 'o', $includes: 'i', $like: '%r_', $ilike: 'B%', $regex: '^[ab]' };
    const operators = {
      $eq: pick.one(values),
      $ne: pick.one(values),
      $gt: value(),
      $lte: value(),
      $between: [value(), value()],
      $in: list(),
      $nin: list(),
      $isNull: pick.chance(50),
      $isNotNull: pick.chance(50),
      ...(typeof value() === 'string' && text),
      ...(depth && { $not: this.fieldCondition(values, depth - 1) }),
    };
    return pick.chance(15) ? list() : pick.chance(15) ? pick.one(values) : pick.some(operators, 18);
  }

  /** An upsert of one to three rows, each of a code of its own, some found and some new. */
  upsert(): { readonly query: QueryUpsert<Stock>; readonly rows: Partial<Stock>[] } {
    const { pick } = this;
    const codes = Object.keys(pick.shuffled({ c0: 0, c1: 0, c2: 0, c3: 0, c4: 0 })).slice(0, 1 + pick.below(3));
    const values = () =>
      pick.some({ title: pick.one(['old', 'new', null, undefined]), amount: pick.one([5, 6, undefined]) }, 70);
    const $update = pick.one([
      undefined,
      undefined,
      false as const,
      {},
      { amount: { $inc: 2 } },
      { title: 'set' },
      { title: undefined, amount: 9 },
    ]);
    return {
      query: {
        $conflict: { code: true },
        ...($update !== undefined && { $update }),
        ...this.maybe(35, { $where: pick.one([{ title: 'old' }, { amount: { $gte: 2 } }, { title: null }]) }),
      },
      rows: codes.map((code) => ({ id: `n${code}`, code, ...values() })),
    };
  }

  private maybe<T extends object>(percent: number, part: T): T | Record<never, never> {
    return this.pick.chance(percent) ? part : {};
  }

  private paged<T extends object>(query: T): T {
    return {
      ...query,
      ...this.maybe(35, { $limit: this.pick.one([0, 1, 2, 3, 5]) }),
      ...this.maybe(20, { $skip: this.pick.one([0, 1, 2]) }),
    };
  }

  private bookSelect() {
    const { pick } = this;
    const all = {
      id: true,
      title: true,
      genre: true,
      pages: true,
      price: true,
      reviewCount: true,
      topStars: true,
    } as const;
    return { ...pick.some(all, 40), title: true } as const;
  }

  private authorSelect() {
    return { ...this.pick.some({ id: true, rank: true, bookCount: true } as const, 40), name: true } as const;
  }

  /** A populated to-one, its own relation nested in it `depth` levels down. */
  private authorJoin(depth: number): true | object {
    const { pick } = this;
    const join = {
      ...this.maybe(60, { $select: this.authorSelect() }),
      ...this.maybe(25, { $where: this.authorWhere(1) }),
      ...this.maybe(25, { $required: true }),
      ...(depth > 1 && this.maybe(40, { $populate: { mentor: this.authorJoin(depth - 1) } })),
      ...this.maybe(15, { $populate: { books: { $select: { title: true }, $sort: { id: 1 } } } }),
    };
    return pick.chance(25) || !Object.keys(join).length ? true : join;
  }

  private bookSort(): QuerySortMap<Book> {
    const { pick } = this;
    const orders = {
      title: pick.one(PLAIN),
      genre: pick.one(PLACED),
      price: pick.one(PLACED),
      reviewCount: pick.one(PLAIN),
      topStars: pick.one(PLACED),
      reviews: { $count: pick.one(PLAIN) },
      author: this.authorSort(1, true),
    } as const;
    return { ...pick.shuffled(pick.some(orders, 25)), id: pick.one(PLAIN) };
  }

  /** `joined`: an ordering of the rows holding an author, some of which hold none. */
  private authorSort(depth: number, joined = false): QuerySortMap<Author> {
    const { pick } = this;
    const orders = {
      name: pick.one(joined ? PLACED : PLAIN),
      rank: pick.one(PLACED),
      bookCount: pick.one(joined ? PLACED : PLAIN),
      ...(depth > 0 && { mentor: { name: pick.one(PLACED) } }),
    };
    return {
      ...pick.shuffled(pick.some(orders, 35)),
      ...(joined ? { name: pick.one(PLACED) } : { id: pick.one(PLAIN) }),
    };
  }

  private bookWhere(depth: number): QueryWhere<Book> {
    const { pick } = this;
    const nested = depth > 0 ? this.bookWhere(depth - 1) : { pages: 100 };
    const conditions: readonly QueryWhere<Book>[] = [
      { title: pick.one(['ark', 'bay']) },
      { title: { $in: ['ark', 'cod', 'elm'] } },
      { title: { $ne: 'bay' } },
      { title: { $startsWith: 'b', $endsWith: 'y' } },
      { title: { $includes: pick.one(['a', 'e']) } },
      { genre: null },
      { genre: { $isNotNull: true, $gte: 'bio' } },
      { pages: { $gte: 100, $lt: 300 } },
      { pages: { $between: [150, 300] } },
      { pages: { $not: { $eq: 200 } } },
      { price: { $gt: 5 } },
      { price: [5, 20] },
      { reviewCount: { $gt: pick.below(3) } },
      { topStars: { $gte: 3 } },
      { author: this.authorWhere(0) },
      { reviews: this.reviewWhere() },
      { reviews: { $size: pick.one([0, 1, { $gte: 2 }]) } },
      { shelves: this.shelfWhere() },
      { $or: [nested, { pages: 300 }] },
      { $and: [nested, { pages: { $lte: 200 } }] },
    ];
    return { ...pick.one(conditions), ...this.maybe(25, pick.one(conditions)) };
  }

  private authorWhere(depth: number): QueryWhere<Author> {
    const { pick } = this;
    const conditions: readonly QueryWhere<Author>[] = [
      { name: { $ne: 'bob' } },
      { name: ['ann', 'cat'] },
      { rank: { $gte: 2 } },
      { rank: null },
      { bookCount: { $gte: pick.below(4) } },
      { mentor: { name: { $lt: 'cat' } } },
      { books: { pages: { $gt: 100 } } },
      { $not: [{ name: 'ann' }] },
      ...(depth > 0 ? [{ $or: [this.authorWhere(depth - 1), { rank: 1 }] }] : []),
    ];
    return pick.one(conditions);
  }

  private reviewWhere(): QueryWhere<Review> {
    return this.pick.one<QueryWhere<Review>>([{ stars: { $gte: 3 } }, { stars: null }, { book: { pages: 200 } }]);
  }

  private shelfWhere(): QueryWhere<Shelf> {
    return this.pick.one<QueryWhere<Shelf>>([{ label: 'new' }, { label: { $startsWith: 'o' } }]);
  }
}
