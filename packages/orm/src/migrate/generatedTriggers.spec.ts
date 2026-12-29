import { afterAll, describe, expect, it } from 'vitest';
import { CockroachDialect } from '../cockroachdb/cockroachDialect.js';
import type { AbstractSqlDialect } from '../dialect/index.js';
import { Computed, Entity, f, Field, getMeta, ManyToMany, OneToMany, removeEntity } from '../entity/index.js';
import { MsSqlDialect } from '../mssql/mssqlDialect.js';
import { MySqlDialect } from '../mysql/mysqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { idKey, type Type } from '../type/index.js';
import { sql } from '../util/sql.js';
import { aggregateTriggers, keptAggregatesByRows, stampTriggers } from './generatedTriggers.js';
import { renderTrigger } from './triggerSql.js';

@Entity()
class Shelf {
  @Field(f.number().autoIncrement()) id?: number;
  @OneToMany(() => Book, { mappedBy: (book) => book.shelfId }) books?: Book[];
  @ManyToMany(() => Label, { through: () => ShelfLabel }) labels?: Label[];
  @Computed((shelf) => shelf.books.count().stored()) readonly bookCount?: number;
  @Computed((shelf) => shelf.books.sum((book) => book.pages, { $where: { lent: false } }).stored())
  readonly shelvedPages?: number;
  @Computed((shelf) => shelf.labels.count().stored()) readonly labelCount?: number;
  @Computed((shelf) => shelf.books.count({ $where: { $or: [{ lent: true }, { title: null }] } }).stored())
  readonly oddCount?: number;
}

@Entity()
class Book {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => Shelf).nullable()) shelfId?: number | null;
  @Field(f.number().nullable()) pages?: number | null;
  @Field(f.boolean()) lent!: boolean;
  @Field(f.string().nullable()) title?: string | null;
}

@Entity()
class Label {
  @Field(f.number().autoIncrement()) id?: number;
}

@Entity()
class ShelfLabel {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.references(() => Shelf)) shelfId!: number;
  @Field(f.references(() => Label)) labelId!: number;
}

afterAll(() => [Shelf, Book, Label, ShelfLabel].forEach(removeEntity));

/** Every statement keeping the shelf's aggregates on `rows`, in the order a migration installs them. */
const keeping = (dialect: AbstractSqlDialect, rows: Type<object>) => {
  const meta = getMeta(rows);
  const kept = keptAggregatesByRows([Shelf, Book, Label, ShelfLabel]).get(rows) ?? [];
  return aggregateTriggers(dialect, meta, kept).map((trigger, i) => renderTrigger(dialect, meta, trigger, i));
};

describe('aggregateTriggers', () => {
  it('should group each statement by parent on Postgres, over transition tables named as SQL Server names its own', () => {
    const [insert, update] = keeping(new PostgresDialect(), Book);
    expect(insert?.statements[1]).toContain(
      'AFTER INSERT ON "Book"\nREFERENCING NEW TABLE AS inserted\nFOR EACH STATEMENT',
    );
    expect(insert?.statements[0]).toContain(
      'UPDATE "Shelf" SET "bookCount" = "Shelf"."bookCount" + "_uql_delta"."_uql_value" FROM (SELECT ' +
        '"_uql_change"."_uql_k0", SUM("_uql_change"."_uql_value") "_uql_value" FROM (SELECT inserted."shelfId" "_uql_k0", ' +
        '1 "_uql_value" FROM inserted) "_uql_change" GROUP BY "_uql_change"."_uql_k0" HAVING SUM("_uql_change"."_uql_value") <> 0) ' +
        '"_uql_delta" WHERE "Shelf"."id" = "_uql_delta"."_uql_k0";',
    );
    expect(update?.statements[1]).toContain('REFERENCING OLD TABLE AS deleted NEW TABLE AS inserted');
    expect(update?.statements[0]).toContain(
      'FROM inserted UNION ALL SELECT deleted."shelfId" "_uql_k0", -1 "_uql_value" FROM deleted',
    );
  });

  it("should keep a filter's $or from counting a row under a parent it left", () => {
    const statements = keeping(new MySqlDialect(), Book).flatMap((trigger) => trigger.statements);
    expect(statements.join('\n')).toMatch(
      /CASE WHEN `Shelf`\.`id` = NEW\.`shelfId` AND \(NEW\.`lent` = 1 OR NEW\.`title` IS NULL\) THEN/,
    );
  });

  it('should fill the column from the rows already there as the insert trigger installs', () => {
    const [insert] = keeping(new PostgresDialect(), Book);
    expect(insert?.statements[2]).toBe(
      'UPDATE "Shelf" SET "bookCount" = (SELECT COUNT(*) FROM "Book" "books" WHERE "books"."shelfId" = "Shelf"."id")',
    );
  });

  it('should count by its $where, and sum a missing value as nothing', () => {
    const [, , , insert] = keeping(new PostgresDialect(), Book);
    expect(insert?.statements[0]).toContain(
      'SELECT inserted."shelfId" "_uql_k0", COALESCE(inserted."pages", 0) "_uql_value" FROM inserted WHERE inserted."lent" = false',
    );
  });

  it('should write the same set-based body on SQL Server, which fires no other way', () => {
    const [insert] = keeping(new MsSqlDialect(), Book);
    expect(insert?.statements[0]).toContain('ON "Book" AFTER INSERT\nAS');
    expect(insert?.statements[0]).toContain('FROM inserted) "_uql_change"');
    expect(insert?.statements[0]).not.toContain('REFERENCING');
  });

  // Before the write, the parent's lock comes ahead of the shared one the foreign key takes, which two writers
  // would otherwise each hold, waiting on the other's.
  it('should keep each row before it is written where the engine fires per row', () => {
    const [insert, update, remove] = keeping(new MySqlDialect(), Book);
    expect(insert?.statements[0]).toContain('BEFORE INSERT ON `Book`\nFOR EACH ROW');
    expect(insert?.statements[0]).toContain(
      'UPDATE `Shelf` SET `bookCount` = `Shelf`.`bookCount` + CASE WHEN `Shelf`.`id` = NEW.`shelfId` THEN 1 ELSE 0 END ' +
        'WHERE ((`Shelf`.`id` = NEW.`shelfId`)) AND CASE WHEN `Shelf`.`id` = NEW.`shelfId` THEN 1 ELSE 0 END <> 0;',
    );
    expect(remove?.statements[0]).toContain('BEFORE DELETE ON `Book`');
    expect(update?.statements[0]).toContain('IF NOT (OLD.`shelfId` <=> NEW.`shelfId`) THEN');
  });

  it('should fire only when a column it reads moves, on an engine that guards by a WHEN', () => {
    const [, , , , update] = keeping(new SqliteDialect(), Book);
    expect(update?.statements[0]).toContain('BEFORE UPDATE OF `shelfId`, `pages`, `lent` ON `Book`');
  });

  it('should watch the columns its $where reads through a group', () => {
    const update = keeping(new SqliteDialect(), Book).at(-2);
    expect(update?.statements[0]).toContain('BEFORE UPDATE OF `shelfId`, `lent`, `title` ON `Book`');
  });

  it('should keep each row on CockroachDB, which has no transition tables', () => {
    const [insert] = keeping(new CockroachDialect(), Book);
    expect(insert?.statements[1]).toContain('BEFORE INSERT ON "Book"\nFOR EACH ROW');
  });

  it("should count a many-to-many's links on its junction", () => {
    const [insert] = keeping(new PostgresDialect(), ShelfLabel);
    expect(insert?.statements[0]).toContain(
      'UPDATE "Shelf" SET "labelCount" = "Shelf"."labelCount" + "_uql_delta"."_uql_value"',
    );
    expect(insert?.statements[0]).toContain('SELECT inserted."shelfId" "_uql_k0", 1 "_uql_value" FROM inserted');
  });
});

describe('a stamp, which uql writes the body of', () => {
  @Entity({ name: 'Note' })
  class Note {
    @Field(f.number().autoIncrement()) id?: number;
    @Computed((row) =>
      f
        .number()
        .nullable()
        .as(sql`1`)
        .stored(['update']),
    )
    touched?: number | null;
  }

  const stampSql = (dialect: AbstractSqlDialect, meta = getMeta(Note)) =>
    stampTriggers(dialect, meta)
      .flatMap((trigger, i) => renderTrigger(dialect, meta, trigger, i).statements)
      .join('\n');

  afterAll(() => removeEntity(Note));

  it('should assign the incoming row where the engine lets a body write it', () => {
    expect(stampSql(new PostgresDialect())).toContain('NEW."touched" := 1;');
  });

  it('should spell the assignment as the MySQL family does', () => {
    expect(stampSql(new MySqlDialect())).toContain('SET NEW.`touched` = 1;');
  });

  // SQLite forbids writing `NEW`, so the row is restated after the write instead.
  it('should restate the row where a body may not assign to it', () => {
    const statement = stampSql(new SqliteDialect());
    expect(statement).toContain('AFTER UPDATE ON `Note`');
    expect(statement).toContain(
      'UPDATE `Note` SET `touched` = 1 WHERE `Note`.`id` = NEW.`id` AND `Note`.`touched` IS NOT 1;',
    );
  });

  // On a set-based engine the rows arrive as tables, which the `UPDATE` names as any write in the body does.
  it('should name the set in a FROM where the engine hands it a table', () => {
    expect(stampSql(new MsSqlDialect())).toContain(
      'UPDATE "Note" SET "touched" = 1 FROM inserted JOIN deleted ON inserted."id" = deleted."id"' +
        ' WHERE "Note"."id" = inserted."id" AND EXISTS (SELECT "Note"."touched" EXCEPT SELECT 1);',
    );
  });

  // A restated row is addressed by its whole key, or a composite one would restamp every row sharing a column.
  it('should address a restated row by every column of a composite key', () => {
    @Entity({ name: 'Pair' })
    class Pair {
      [idKey]?: 'left';
      @Field(f.text().id()) left?: string;
      @Field(f.text().id()) right?: string;
      @Computed((row) =>
        f
          .number()
          .nullable()
          .as(sql`1`)
          .stored(['update']),
      )
      touched?: number | null;
    }
    const statement = stampSql(new SqliteDialect(), getMeta(Pair));
    expect(statement).toContain('WHERE `Pair`.`left` = NEW.`left` AND `Pair`.`right` = NEW.`right` AND');
    removeEntity(Pair);
  });

  it('should install one trigger per event, so neither replaces the other', () => {
    @Entity({ name: 'Both' })
    class Both {
      @Field(f.number().autoIncrement()) id?: number;
      @Computed((row) =>
        f
          .number()
          .nullable()
          .as(sql`1`)
          .stored(['insert', 'update']),
      )
      touched?: number | null;
    }
    const names = stampTriggers(new PostgresDialect(), getMeta(Both)).map((it) => it.name);
    expect(names).toEqual(['touched_insert', 'touched_update']);
    removeEntity(Both);
  });
});
