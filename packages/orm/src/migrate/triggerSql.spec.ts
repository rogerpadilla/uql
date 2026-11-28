import { afterAll, describe, expect, it } from 'vitest';
import { CockroachDialect } from '../cockroachdb/cockroachDialect.js';
import type { AbstractSqlDialect } from '../dialect/index.js';
import { Computed, Entity, f, Field, removeEntity } from '../entity/index.js';
import { getMeta } from '../entity/metadata/definition.js';
import { MariaDialect } from '../mariadb/mariaDialect.js';
import { MsSqlDialect } from '../mssql/mssqlDialect.js';
import { MySqlDialect } from '../mysql/mysqlDialect.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { SqliteDialect } from '../sqlite/sqliteDialect.js';
import { filledKey, fixedKey, idKey } from '../type/index.js';
import type { EntityTriggerMeta, Json } from '../type/index.js';
import { currentTimestamp, sql, refs } from '../util/sql.js';
import { deleteFrom, insertInto, refuse, type TriggerUpsert, updateTable, upsertInto } from '../util/triggerWrite.js';
import { dropTrigger, namesAny, renderTrigger, stampTriggers } from './triggerSql.js';

@Entity()
class Post {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.string().nullable()) body?: string | null;
  @Field(f.string().nullable()) searchVector?: string | null;
}

const stamp: EntityTriggerMeta<Post> = {
  on: 'beforeUpdate',
  of: ['body'],
  run: { postgres: (newRow) => sql`${newRow.searchVector} := ${newRow.body};` },
};

const plain: EntityTriggerMeta<object> = { on: 'beforeUpdate', run: { postgres: () => sql`SELECT 1;` } };

/** SQL Server has no BEFORE trigger, so anything rendered for it fires after the write. */
const setBased: EntityTriggerMeta<Post> = { on: 'afterUpdate', run: { mssql: () => sql`SELECT 1;` } };

const render = (dialect: AbstractSqlDialect, trigger: EntityTriggerMeta<Post>, i = 0) =>
  renderTrigger(dialect, getMeta(Post), trigger, i).statements;

const nameOf = (dialect: AbstractSqlDialect, trigger: EntityTriggerMeta<Post>, i = 0) =>
  renderTrigger(dialect, getMeta(Post), trigger, i).name;

@Entity()
class Tally {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable().unique()) postId?: number | null;
  @Field(f.number().nullable()) count?: number | null;
}

afterAll(() => {
  removeEntity(Post);
  removeEntity(Tally);
});

describe('renderTrigger', () => {
  it('should name it after the table, the event and its position, marked as uql owns it', () => {
    expect(nameOf(new PostgresDialect(), stamp)).toMatch(/^_uql_Post__beforeUpdate_0_[0-9a-f]{6}$/);
  });

  // A label, not the identifier: uql owns what it installs, or it could not tell its own objects from
  // hand-written ones, and two entities labelling a trigger alike would collide on a schema-scoped engine.
  it('should build the identifier from the label rather than installing it raw', () => {
    expect(nameOf(new PostgresDialect(), { ...stamp, name: 'searchVector' })).toMatch(/^_uql_Post__searchVector_/);
  });

  // Doubled between table and label, as `derivedConstraintName` does and for the same reason: joined by
  // one underscore, table `Post` labelled `a_b` and table `Post_a` labelled `b` are the same identifier.
  it('should separate the table from the label so neither can absorb the other', () => {
    expect(nameOf(new PostgresDialect(), { ...stamp, name: 'a_b' })).toMatch(/^_uql_Post__a_b_/);
  });

  it('should keep two entities sharing a label apart', () => {
    @Entity({ name: 'Page' })
    class Page {
      @Field(f.number().autoIncrement()) id?: number;
    }
    expect(nameOf(new PostgresDialect(), { ...stamp, name: 'audit' })).toMatch(/^_uql_Post__audit_/);
    expect(renderTrigger(new PostgresDialect(), getMeta(Page), { ...plain, name: 'audit' }, 0).name).toMatch(
      /^_uql_Page__audit_/,
    );
    removeEntity(Page);
  });

  // The hash is the whole of change detection: the same trigger is the same name on every run, and an
  // edited one a different name, which is what `sync` and `generate:entities` compare installed ones by.
  it('should keep its name while the trigger stays the same, and change it with the SQL', () => {
    const dialect = new PostgresDialect();
    expect(nameOf(dialect, stamp)).toBe(nameOf(dialect, stamp));
    expect(nameOf(dialect, { ...stamp, of: undefined })).not.toBe(nameOf(dialect, stamp));
    expect(nameOf(dialect, { ...stamp, run: { postgres: (newRow) => sql`${newRow.searchVector} := NULL;` } })).not.toBe(
      nameOf(dialect, stamp),
    );
  });

  it('should install it under the name it reports', () => {
    const { name, statements } = renderTrigger(new PostgresDialect(), getMeta(Post), stamp, 0);
    expect(statements.join('\n')).toContain(`CREATE TRIGGER "${name}"`);
  });

  it('should keep a name, hash included, inside the shortest identifier every engine accepts', () => {
    @Entity({ name: 'A'.repeat(60) })
    class Long {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const { name } = renderTrigger(new PostgresDialect(), getMeta(Long), plain, 0);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name).toMatch(/_[0-9a-f]{6}$/);
    removeEntity(Long);
  });

  // A name only ever stands for one trigger, so nothing is created where it already exists: no drop
  // first, and no `OR REPLACE`, which MySQL and SQLite do not have anyway.
  it('should create it outright, on every engine', () => {
    for (const dialect of [new PostgresDialect(), new MySqlDialect(), new MariaDialect(), new SqliteDialect()]) {
      const statement = render(dialect, { ...stamp, run: { [dialect.dialectName]: () => sql`SELECT 1;` } }).join('\n');
      expect(statement).toContain('CREATE TRIGGER');
      expect(statement).not.toContain('DROP TRIGGER');
    }
    expect(render(new MsSqlDialect(), setBased).join('\n')).toContain('CREATE TRIGGER');
  });
});

describe('dropTrigger', () => {
  // Only the Postgres family scopes a trigger name to its table; elsewhere `DROP TRIGGER x ON t` is a syntax error.
  it('should name the table only where the engine scopes the name to one', () => {
    expect(dropTrigger(new PostgresDialect(), 'Post', '_uql_Post__x')[0]).toContain('ON "Post"');
    expect(dropTrigger(new MySqlDialect(), 'Post', '_uql_Post__x')[0]).not.toContain(' ON ');
  });

  // Dropping a trigger leaves the function it called, which would pile up with every edited body.
  it('should drop the function holding the body where the engine keeps one', () => {
    expect(dropTrigger(new PostgresDialect(), 'Post', '_uql_Post__x')).toEqual([
      'DROP TRIGGER IF EXISTS "_uql_Post__x" ON "Post"',
      'DROP FUNCTION IF EXISTS "_uql_Post__x"()',
    ]);
    expect(dropTrigger(new MySqlDialect(), 'Post', '_uql_Post__x')).toEqual(['DROP TRIGGER IF EXISTS `_uql_Post__x`']);
  });
});

describe('the body, where the engine keeps it', () => {
  it('should wrap it in a function of its own on the Postgres family, named as the trigger is', () => {
    const { name, statements } = renderTrigger(new PostgresDialect(), getMeta(Post), stamp, 0);
    expect(statements.join('\n')).toContain(`CREATE OR REPLACE FUNCTION "${name}"() RETURNS trigger`);
    expect(statements.join('\n')).toContain(`EXECUTE FUNCTION "${name}"()`);
  });

  it('should quote the function with a dollar tag its body does not hold, so nothing in it ends the function', () => {
    const statement = render(new PostgresDialect(), { ...stamp, run: { postgres: () => sql`RAISE NOTICE '$uql$';` } });
    expect(statement.join('\n')).toContain("RETURNS trigger AS $uql1$\nBEGIN\nRAISE NOTICE '$uql$';");
  });

  it('should inline it everywhere else', () => {
    const create = render(new MySqlDialect(), {
      ...stamp,
      run: { mysql: (newRow) => sql`SET @x = ${newRow.body};` },
    });
    expect(create.join('\n')).not.toContain('CREATE FUNCTION');
    expect(create.join('\n')).toContain('SET @x = NEW.`body`;');
  });
});

describe('what a body opens with', () => {
  // A T-SQL trigger running its own DML sends a rowcount back, which the client reads as what the
  // original statement affected. `SET NOCOUNT ON` is what every hand-written one starts with.
  it('should quiet the rowcount on SQL Server, first thing in the body', () => {
    const statement = render(new MsSqlDialect(), setBased).join('\n');
    expect(statement).toContain('AS\nBEGIN\nSET NOCOUNT ON;\nSELECT 1;');
  });

  it('should open with nothing where the engine needs none', () => {
    for (const dialect of [new PostgresDialect(), new MySqlDialect(), new SqliteDialect()]) {
      expect(
        render(dialect, {
          ...stamp,
          run: { postgres: () => sql`SELECT 1;`, mysql: () => sql`SELECT 1;`, sqlite: () => sql`SELECT 1;` },
        }).join('\n'),
      ).not.toContain('NOCOUNT');
    }
  });
});

describe('the guard, however the engine states one', () => {
  it('should emit UPDATE OF and a null-safe WHEN where the engine takes both', () => {
    const statement = render(new PostgresDialect(), stamp).join('\n');
    expect(statement).toContain('BEFORE UPDATE OF "body" ON "Post"');
    expect(statement).toContain('WHEN (OLD."body" IS DISTINCT FROM NEW."body")');
  });

  it('should spell the comparison as SQLite does, beside its own UPDATE OF', () => {
    const statement = render(new SqliteDialect(), {
      ...stamp,
      run: { sqlite: (newRow) => sql`SELECT ${newRow.body};` },
    }).join('\n');
    expect(statement).toContain('BEFORE UPDATE OF `body` ON `Post`');
    expect(statement).toContain('WHEN (OLD.`body` IS NOT NEW.`body`)');
  });

  // SQL Server is handed the rows as tables, so the same comparison is made over a join between them
  // rather than dropped for `UPDATE(col)`, which would fire on a column merely assigned. `EXCEPT` is
  // what makes it null-safe on every version of the engine. It narrows the rows the write reads, so
  // the body writes for the rows whose column moved alone, as a per-row engine fires for those.
  const audited: EntityTriggerMeta<Post> = {
    on: 'afterUpdate',
    of: ['body'],
    run: (newRow) => insertInto(Post, { searchVector: newRow.body }),
  };

  it('should write for each row whose watched column moved on SQL Server, as other engines fire for it', () => {
    expect(render(new MsSqlDialect(), audited)).toEqual([
      expect.stringContaining(
        'AS\nBEGIN\nSET NOCOUNT ON;\nINSERT INTO "Post" ("searchVector") SELECT inserted."body" ' +
          'FROM inserted JOIN deleted ON inserted."id" = deleted."id" ' +
          'WHERE EXISTS (SELECT deleted."body" EXCEPT SELECT inserted."body");\nEND',
      ),
    ]);
  });

  it('should or two watched columns together on a set-based engine too', () => {
    const statement = render(new MsSqlDialect(), { ...audited, of: ['body', 'searchVector'] }).join('\n');
    expect(statement).toContain(
      'WHERE (EXISTS (SELECT deleted."body" EXCEPT SELECT inserted."body") ' +
        'OR EXISTS (SELECT deleted."searchVector" EXCEPT SELECT inserted."searchVector"));',
    );
  });

  it('should narrow the rows a write reads by a where on SQL Server, as other engines fire for them', () => {
    const statement = render(new MsSqlDialect(), {
      ...audited,
      of: undefined,
      where: { $old: { body: 'draft' }, $new: { body: 'published' } },
    }).join('\n');
    expect(statement).toContain(
      'FROM inserted JOIN deleted ON inserted."id" = deleted."id" ' +
        `WHERE deleted."body" = N'draft' AND inserted."body" = N'published';`,
    );
  });

  it('should pair both rows in a group on SQL Server, reading the two tables joined', () => {
    const statement = render(new MsSqlDialect(), {
      ...audited,
      of: undefined,
      where: { $or: [{ $old: { body: 'draft' } }, { $new: { body: 'draft' } }] },
    }).join('\n');
    expect(statement).toContain(
      'FROM inserted JOIN deleted ON inserted."id" = deleted."id" ' +
        `WHERE (deleted."body" = N'draft' OR inserted."body" = N'draft');`,
    );
  });

  it("should keep a where's $or from escaping the rows a write names on SQL Server", () => {
    const statement = render(new MsSqlDialect(), {
      ...audited,
      of: undefined,
      where: { $new: { $or: [{ body: 'a' }, { body: 'b' }] } },
      run: (newRow) => updateTable(Post, { $where: { id: newRow.id } }, { searchVector: newRow.body }),
    }).join('\n');
    expect(statement).toContain(
      `WHERE "Post"."id" = inserted."id" AND (inserted."body" = N'a' OR inserted."body" = N'b');`,
    );
  });

  it('should narrow an insert by a where on SQL Server, reading the one table it has', () => {
    const statement = render(new MsSqlDialect(), {
      on: 'afterInsert',
      where: { $new: { body: { $ne: null } } },
      run: (newRow) => insertInto(Post, { searchVector: newRow.body }),
    }).join('\n');
    expect(statement).toContain('SELECT inserted."body" FROM inserted WHERE inserted."body" IS NOT NULL;');
  });

  it('should keep the rows a write names beside the ones the trigger narrows to', () => {
    const statement = render(new MsSqlDialect(), {
      ...audited,
      run: (newRow) => updateTable(Post, { $where: { id: newRow.id } }, { searchVector: newRow.body }),
    }).join('\n');
    expect(statement).toContain(
      'UPDATE "Post" SET "searchVector" = inserted."body" FROM inserted JOIN deleted ON inserted."id" = deleted."id" ' +
        'WHERE "Post"."id" = inserted."id" AND EXISTS (SELECT deleted."body" EXCEPT SELECT inserted."body");',
    );
  });

  // SQL of its own reads `inserted` and `deleted` whole, where uql has no way in to narrow them, so it
  // would write for every row of the statement once one qualified: what a per-row engine never does.
  it('should refuse a body of SQL with of or where on SQL Server, whose rows uql cannot narrow', () => {
    expect(() => render(new MsSqlDialect(), { ...setBased, of: ['body'] })).toThrow(/once per statement/);
    expect(() => render(new MsSqlDialect(), { ...setBased, where: { $new: { body: { $ne: null } } } })).toThrow(
      /once per statement/,
    );
  });

  it('should narrow each of several writes joined in one raw on SQL Server, having no SQL of its own', () => {
    const statement = render(new MsSqlDialect(), {
      ...audited,
      run: (newRow) =>
        sql`${insertInto(Post, { searchVector: newRow.body })}
          ${deleteFrom(Post, { $where: { id: newRow.id } })}`,
    }).join('\n');
    const narrowed = 'WHERE EXISTS (SELECT deleted."body" EXCEPT SELECT inserted."body")';
    expect(statement).toContain(
      `SELECT inserted."body" FROM inserted JOIN deleted ON inserted."id" = deleted."id" ${narrowed};`,
    );
    expect(statement).toContain(
      `WHERE "Post"."id" = inserted."id" AND EXISTS (SELECT deleted."body" EXCEPT SELECT inserted."body");`,
    );
  });

  it('should refuse writes joined in one raw beside SQL of its own on SQL Server', () => {
    expect(() =>
      render(new MsSqlDialect(), {
        ...audited,
        run: (newRow) => sql`${insertInto(Post, { searchVector: newRow.body })} SELECT 1;`,
      }),
    ).toThrow(/once per statement/);
  });

  // Measured, not assumed: CockroachDB has no `UPDATE OF`, and its `WHEN` resolves neither OLD nor NEW,
  // so the guard has to go inside the body. The body itself is written once, for Postgres.
  it('should emulate the guard in the body on CockroachDB, which has no usable WHEN', () => {
    const statement = render(new CockroachDialect(), stamp).join('\n');
    expect(statement).toContain('BEFORE UPDATE ON "Post"');
    expect(statement).not.toContain('UPDATE OF');
    expect(statement).not.toContain('WHEN (');
    expect(statement).toContain('IF OLD."body" IS DISTINCT FROM NEW."body" THEN');
  });

  it('should emulate it inside the body where the engine has no WHEN', () => {
    const statement = render(new MySqlDialect(), {
      ...stamp,
      run: { mysql: (newRow) => sql`SET @x = ${newRow.body};` },
    }).join('\n');
    expect(statement).not.toContain('WHEN (');
    expect(statement).toContain('IF NOT (OLD.`body` <=> NEW.`body`) THEN');
  });

  it("should take MySQL's body on MariaDB, which runs MySQL's SQL", () => {
    const statement = render(new MariaDialect(), {
      ...stamp,
      run: { mysql: (newRow) => sql`SET @x = ${newRow.body};` },
    }).join('\n');
    expect(statement).toContain('SET @x = NEW.`body`;');
  });

  it('should emulate it on MariaDB as on MySQL, one family one rule', () => {
    const statement = render(new MariaDialect(), {
      ...stamp,
      run: { mariadb: (newRow) => sql`SET @x = ${newRow.body};` },
    }).join('\n');
    expect(statement).toContain('IF NOT (OLD.`body` <=> NEW.`body`) THEN');
  });

  it('should or two watched columns together, bracketed so a `where` beside them still ands', () => {
    const statement = render(new PostgresDialect(), {
      ...stamp,
      of: ['body', 'searchVector'],
      where: (newRow) => sql`${newRow.body} IS NOT NULL`,
    }).join('\n');
    expect(statement).toContain(
      'WHEN ((OLD."body" IS DISTINCT FROM NEW."body" OR OLD."searchVector" IS DISTINCT FROM NEW."searchVector")' +
        ' AND (NEW."body" IS NOT NULL))',
    );
  });

  it('should emit no guard at all where the trigger names no columns', () => {
    const statement = render(new PostgresDialect(), { ...stamp, of: undefined }).join('\n');
    expect(statement).not.toContain('WHEN (');
    expect(statement).toContain('BEFORE UPDATE ON "Post"');
  });
});

describe('the where guard', () => {
  @Entity({ name: 'Scoped', policies: [{ must: { tenantId: 7 } }, { allow: {} }] })
  class Scoped {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.number().nullable()) tenantId?: number | null;
    @Field(f.string().nullable()) status?: string | null;
    @Field(f.date().nullable().softDelete()) deletedAt?: Date | null;
  }

  afterAll(() => removeEntity(Scoped));

  const archived: EntityTriggerMeta<Post> = { ...stamp, where: (newRow) => sql`${newRow.body} IS NOT NULL` };

  it('should read the row it names, as the body does', () => {
    const statement = render(new PostgresDialect(), archived).join('\n');
    expect(statement).toContain('WHEN (');
    expect(statement).toContain('NEW."body" IS NOT NULL');
  });

  it('should compare a column of the row with another through its ref', () => {
    const post = refs(Post);
    const statement = render(new PostgresDialect(), {
      ...stamp,
      of: undefined,
      where: { $new: { body: { $ne: post.searchVector } } },
    }).join('\n');
    expect(statement).toContain('WHEN (NEW."body" <> NEW."searchVector")');
  });

  it('should stand alone where the trigger watches no columns', () => {
    const statement = render(new PostgresDialect(), { ...archived, of: undefined }).join('\n');
    expect(statement).toContain('WHEN (NEW."body" IS NOT NULL)');
  });

  it('should join the watched columns with AND, both having to hold', () => {
    const statement = render(new PostgresDialect(), archived).join('\n');
    expect(statement).toContain('WHEN (OLD."body" IS DISTINCT FROM NEW."body" AND (NEW."body" IS NOT NULL))');
  });

  it('should take a predicate object, rendered against the row it names', () => {
    const statement = render(new PostgresDialect(), {
      ...stamp,
      of: undefined,
      where: { $new: { body: { $ne: null } } },
    }).join('\n');
    expect(statement).toContain('WHEN (NEW."body" IS NOT NULL)');
  });

  it('should read the outgoing row where the predicate names it', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterDelete',
      where: { $old: { body: { $ne: null } } },
      run: { postgres: () => sql`SELECT 1;` },
    }).join('\n');
    expect(statement).toContain('WHEN (OLD."body" IS NOT NULL)');
  });

  it('should pair both rows in a group, and hold a condition beside neither on both', () => {
    const statement = render(new PostgresDialect(), {
      ...stamp,
      of: undefined,
      where: { body: { $ne: null }, $or: [{ $old: { body: 'draft' } }, { $new: { body: 'draft' } }] },
    }).join('\n');
    expect(statement).toContain(
      `WHEN ((OLD."body" IS NOT NULL AND NEW."body" IS NOT NULL) AND (OLD."body" = 'draft' OR NEW."body" = 'draft'))`,
    );
  });

  // Each piece bracketed, so an `$or` inside one never swallows the `AND` joining it to the next.
  it('should keep an $or in a predicate from escaping the watched columns beside it', () => {
    const statement = render(new PostgresDialect(), {
      ...stamp,
      where: { $new: { $or: [{ body: 'a' }, { body: 'b' }] } },
    }).join('\n');
    expect(statement).toContain(
      `WHEN (OLD."body" IS DISTINCT FROM NEW."body" AND (NEW."body" = 'a' OR NEW."body" = 'b'))`,
    );
  });

  // A transition, which `of` alone cannot state: changed, and from what to what.
  it('should hold a predicate on each row at once', () => {
    const statement = render(new PostgresDialect(), {
      ...stamp,
      of: undefined,
      where: { $old: { body: 'draft' }, $new: { body: { $in: ['published', 'featured'] } } },
    }).join('\n');
    expect(statement).toContain(`WHEN (OLD."body" = 'draft' AND NEW."body" IN ('published', 'featured'))`);
  });

  it('should spell a predicate as each engine does, from the one declaration', () => {
    const statement = render(new MySqlDialect(), {
      ...stamp,
      of: undefined,
      where: { $new: { body: { $ne: null } } },
      run: { mysql: () => sql`SET @x = 1;` },
    }).join('\n');
    expect(statement).toContain('IF NEW.`body` IS NOT NULL THEN');
  });

  it('should move into the body where the engine has no WHEN', () => {
    const statement = render(new MySqlDialect(), {
      ...archived,
      of: undefined,
      run: { mysql: () => sql`SET @x = 1;` },
    }).join('\n');
    expect(statement).toContain('IF NEW.`body` IS NOT NULL THEN');
  });

  // A filter scopes what a request reads, and a trigger serves no request: its guard holds what it states.
  it('should apply no entity filter, a soft delete or a security one', () => {
    const trigger: EntityTriggerMeta<Scoped> = {
      on: 'afterUpdate',
      where: { $new: { status: 'x' } },
      run: () => sql`SELECT 1;`,
    };
    const statement = renderTrigger(new PostgresDialect(), getMeta(Scoped), trigger, 0).statements.join('\n');
    expect(statement).toContain(`WHEN (NEW."status" = 'x')\n`);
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

describe('what a row trigger hands back', () => {
  const run = { postgres: () => sql`SELECT 1;` };

  it('should return the incoming row before an insert, or the write is discarded', () => {
    expect(render(new PostgresDialect(), { on: 'beforeInsert', run }).join('\n')).toContain('RETURN NEW;');
  });

  // `RETURN NULL` from a BEFORE DELETE cancels the delete, so the outgoing row is the only right answer.
  it('should return the outgoing row before a delete, or the delete is cancelled', () => {
    expect(render(new PostgresDialect(), { on: 'beforeDelete', run }).join('\n')).toContain('RETURN OLD;');
  });

  it('should return nothing after the write, where the value is ignored', () => {
    expect(render(new PostgresDialect(), { on: 'afterInsert', run }).join('\n')).toContain('RETURN NULL;');
  });
});

describe('the rows it reads', () => {
  it('should render each row it names as the record the engine hands a row trigger', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterUpdate',
      run: { postgres: (newRow, oldRow) => sql`PERFORM ${newRow.body}, ${oldRow.body};` },
    }).join('\n');
    expect(statement).toContain('PERFORM NEW."body", OLD."body";');
  });

  it('should render them as the tables a set-based engine hands it instead', () => {
    const statement = render(new MsSqlDialect(), {
      on: 'afterUpdate',
      run: { mssql: (newRow, oldRow) => sql`SELECT ${newRow.body}, ${oldRow.body} FROM inserted, deleted;` },
    }).join('\n');
    expect(statement).toContain('SELECT inserted."body", deleted."body" FROM inserted, deleted;');
  });

  // Named rather than positional, so one body reading the row two events share reads it on both.
  it('should read the outgoing row alike on an update and a delete', () => {
    const logOld: EntityTriggerMeta<Post>['run'] = { postgres: (_newRow, oldRow) => sql`PERFORM ${oldRow.body};` };
    for (const on of ['afterUpdate', 'afterDelete'] as const) {
      expect(render(new PostgresDialect(), { on, run: logOld }).join('\n')).toContain('PERFORM OLD."body";');
    }
  });

  it('should fire per row where the engine is row-based', () => {
    expect(render(new PostgresDialect(), stamp).join('\n')).toContain('FOR EACH ROW');
  });

  it('should refuse a before event on SQL Server, which has only AFTER and INSTEAD OF', () => {
    expect(() => render(new MsSqlDialect(), { ...stamp, run: { mssql: () => sql`SELECT 1;` } })).toThrow(/before/i);
  });

  it('should fire per statement on SQL Server, reading the set it touched', () => {
    const statement = render(new MsSqlDialect(), {
      on: 'afterUpdate',
      run: { mssql: () => sql`SELECT 1;` },
    }).join('\n');
    expect(statement).toContain('AFTER UPDATE');
    expect(statement).not.toContain('FOR EACH ROW');
  });

  // The table a trigger names is qualified: two schemas may hold a table of the same name.
  it('should name the table behind its schema where the entity claims one', () => {
    @Entity({ name: 'Note', schema: 'sales' })
    class Note {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const statement = renderTrigger(new PostgresDialect(), getMeta(Note), plain, 0).statements.join('\n');
    expect(statement).toContain('ON "sales"."Note"');
    removeEntity(Note);
  });

  // Postgres keeps a trigger's name under its table and refuses a schema on it; its function is a schema object.
  it("should put the function in the table's schema, leaving the trigger name bare, on Postgres", () => {
    @Entity({ name: 'Note', schema: 'sales' })
    class Note {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const meta = getMeta(Note);
    const { name, statements } = renderTrigger(new PostgresDialect(), meta, plain, 0);
    expect(statements.join('\n')).toContain(`CREATE OR REPLACE FUNCTION "sales"."${name}"()`);
    expect(statements.join('\n')).toContain(`CREATE TRIGGER "${name}"\n`);
    expect(dropTrigger(new PostgresDialect(), 'sales.Note', name)).toEqual([
      `DROP TRIGGER IF EXISTS "${name}" ON "sales"."Note"`,
      `DROP FUNCTION IF EXISTS "sales"."${name}"()`,
    ]);
    removeEntity(Note);
  });

  // MySQL keeps trigger names per database and SQL Server per schema, so both are named in the table's.
  it("should name the trigger in the table's schema where the engine keeps names per schema", () => {
    @Entity({ name: 'Note', schema: 'sales' })
    class Note {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const meta = getMeta(Note);
    const mysql = renderTrigger(new MySqlDialect(), meta, { on: 'afterInsert', run: () => sql`SET @x = 1;` }, 0);
    expect(mysql.statements.join('\n')).toContain(`CREATE TRIGGER \`sales\`.\`${mysql.name}\``);
    expect(dropTrigger(new MySqlDialect(), 'sales.Note', mysql.name)).toEqual([
      `DROP TRIGGER IF EXISTS \`sales\`.\`${mysql.name}\``,
    ]);
    const mssql = renderTrigger(new MsSqlDialect(), meta, { on: 'afterInsert', run: () => sql`SELECT 1;` }, 0);
    expect(mssql.statements.join('\n')).toContain(`CREATE TRIGGER "sales"."${mssql.name}"`);
    removeEntity(Note);
  });

  it('should refuse a body the engine in use has none of, naming the key that would hold one', () => {
    expect(() => render(new SqliteDialect(), stamp)).toThrow(
      /no body for SQLite, the engine in use\. Add one under 'sqlite',/,
    );
    expect(() => render(new MariaDialect(), stamp)).toThrow(/Add one under 'mariadb' or 'mysql',/);
  });
});

describe('a write in the body, to another table', () => {
  // Each option here is one a request's write applies and a trigger's must not: a policy, a soft
  // delete, a JavaScript fill standing on a column default.
  @Entity({ name: 'WriteAudit', policies: [{ must: { tenantId: 7 } }, { allow: {} }] })
  class WriteAudit {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.number().nullable().name('post_id')) postId?: number | null;
    @Field(f.string().nullable()) body?: string | null;
    @Field(
      f
        .number()
        .nullable()
        .default(0)
        .onInsert(() => 7),
    )
    hits?: number | null;
    @Field(f.jsonb().nullable()) tags?: Json<{ list?: string[] }> | null;
    @Field(f.number().nullable()) tenantId?: number | null;
    @Field(f.date().nullable().softDelete()) deletedAt?: Date | null;
  }

  @Entity({ name: 'UuidAudit' })
  class UuidAudit {
    @Field(
      f
        .uuid()
        .id()
        .onInsert(() => crypto.randomUUID()),
    )
    id?: string;
    @Field(f.number().nullable()) postId?: number | null;
  }

  @Entity({ name: 'PriceAudit' })
  class PriceAudit {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.number()) variantId!: number;
    @Field(f.number()) amount!: number;
    @Field(f.number().default(0)) attempts!: number;
    @Field(f.string().nullable()) note?: string | null;
    [filledKey]?: 'attempts';
    @Computed(() =>
      f
        .date()
        .as(sql`now()`)
        .stored(['insert']),
    )
    readonly stampedAt!: Date;
  }

  @Entity({ name: 'StateAudit' })
  class StateAudit {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.number().unique()) postId!: number;
    @Field(f.string().onInsert('open')) state!: string;
    @Field(f.date().onInsert(currentTimestamp)) at!: Date;
    [filledKey]?: 'state' | 'at';
  }

  afterAll(() => {
    removeEntity(WriteAudit);
    removeEntity(UuidAudit);
    removeEntity(PriceAudit);
    removeEntity(StateAudit);
  });

  const inserted: EntityTriggerMeta<Post> = {
    on: 'afterInsert',
    run: (newRow) => insertInto(WriteAudit, { postId: newRow.id, body: "it's" }),
  };
  const updated: EntityTriggerMeta<Post> = {
    on: 'afterUpdate',
    run: (newRow) => updateTable(WriteAudit, { $where: { postId: newRow.id } }, { body: newRow.body }),
  };
  const deleted: EntityTriggerMeta<Post> = {
    on: 'afterDelete',
    run: (_newRow, oldRow) => deleteFrom(WriteAudit, { $where: { postId: oldRow.id } }),
  };

  // Columns named by the table written (`post_id`), refs by the trigger's own entity, a literal escaped
  // as each engine escapes one, and `hits` left to its column's default. SQL Server reads its set.
  it.each([
    { dialect: new PostgresDialect(), sql: `INSERT INTO "WriteAudit" ("post_id", "body") VALUES (NEW."id", 'it''s');` },
    {
      dialect: new CockroachDialect(),
      sql: `INSERT INTO "WriteAudit" ("post_id", "body") VALUES (NEW."id", 'it''s');`,
    },
    { dialect: new MySqlDialect(), sql: "INSERT INTO `WriteAudit` (`post_id`, `body`) VALUES (NEW.`id`, 'it\\'s');" },
    { dialect: new MariaDialect(), sql: "INSERT INTO `WriteAudit` (`post_id`, `body`) VALUES (NEW.`id`, 'it\\'s');" },
    { dialect: new SqliteDialect(), sql: "INSERT INTO `WriteAudit` (`post_id`, `body`) VALUES (NEW.`id`, 'it''s');" },
    {
      dialect: new MsSqlDialect(),
      sql: `INSERT INTO "WriteAudit" ("post_id", "body") SELECT inserted."id", N'it''s' FROM inserted;`,
    },
  ])('should insert on $dialect.dialectName', ({ dialect, sql: statement }) => {
    expect(render(dialect, inserted).join('\n')).toContain(statement);
  });

  // No filter narrows the rows named: the security one would bake in the tenant of whoever ran `sync`.
  it.each([
    {
      dialect: new PostgresDialect(),
      sql: 'UPDATE "WriteAudit" SET "body" = NEW."body" WHERE "WriteAudit"."post_id" = NEW."id";',
    },
    {
      dialect: new CockroachDialect(),
      sql: 'UPDATE "WriteAudit" SET "body" = NEW."body" WHERE "WriteAudit"."post_id" = NEW."id";',
    },
    {
      dialect: new MySqlDialect(),
      sql: 'UPDATE `WriteAudit` SET `body` = NEW.`body` WHERE `WriteAudit`.`post_id` = NEW.`id`;',
    },
    {
      dialect: new MariaDialect(),
      sql: 'UPDATE `WriteAudit` SET `body` = NEW.`body` WHERE `WriteAudit`.`post_id` = NEW.`id`;',
    },
    {
      dialect: new SqliteDialect(),
      sql: 'UPDATE `WriteAudit` SET `body` = NEW.`body` WHERE `WriteAudit`.`post_id` = NEW.`id`;',
    },
    {
      dialect: new MsSqlDialect(),
      sql:
        'UPDATE "WriteAudit" SET "body" = inserted."body" FROM inserted JOIN deleted ON inserted."id" = deleted."id"' +
        ' WHERE "WriteAudit"."post_id" = inserted."id";',
    },
  ])('should update the rows it names, and no others, on $dialect.dialectName', ({ dialect, sql: statement }) => {
    expect(render(dialect, updated).join('\n')).toContain(statement);
  });

  // Outright, though the table soft-deletes, and with no filter narrowing the rows named.
  it.each([
    { dialect: new PostgresDialect(), sql: 'DELETE FROM "WriteAudit" WHERE "WriteAudit"."post_id" = OLD."id";' },
    { dialect: new CockroachDialect(), sql: 'DELETE FROM "WriteAudit" WHERE "WriteAudit"."post_id" = OLD."id";' },
    { dialect: new MySqlDialect(), sql: 'DELETE FROM `WriteAudit` WHERE `WriteAudit`.`post_id` = OLD.`id`;' },
    { dialect: new MariaDialect(), sql: 'DELETE FROM `WriteAudit` WHERE `WriteAudit`.`post_id` = OLD.`id`;' },
    { dialect: new SqliteDialect(), sql: 'DELETE FROM `WriteAudit` WHERE `WriteAudit`.`post_id` = OLD.`id`;' },
    {
      dialect: new MsSqlDialect(),
      sql: 'DELETE FROM "WriteAudit" FROM deleted WHERE "WriteAudit"."post_id" = deleted."id";',
    },
  ])('should delete the rows it names outright on $dialect.dialectName', ({ dialect, sql: statement }) => {
    expect(render(dialect, deleted).join('\n')).toContain(statement);
  });

  /** A fill a trigger can write, SQL or a value, lands on every write it makes, however the update is spelled. */
  it("should stamp an onUpdate fill on a trigger's update and on an upsert with an update", () => {
    @Entity({ name: 'TouchedAudit' })
    class TouchedAudit {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number().unique()) postId!: number;
      @Field(f.number().nullable()) hits?: number | null;
      @Field(f.date().nullable().onUpdate(currentTimestamp)) touchedAt?: Date | null;
    }
    const updated = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => updateTable(TouchedAudit, { $where: { postId: newRow.id } }, { hits: { $inc: 1 } }),
    }).join('\n');
    const upserted = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) =>
        upsertInto(
          TouchedAudit,
          { $conflict: { postId: true }, $update: { hits: { $inc: 1 } } },
          { postId: newRow.id },
        ),
    }).join('\n');
    removeEntity(TouchedAudit);

    expect(updated).toContain('"touchedAt" = CURRENT_TIMESTAMP');
    expect(upserted).toContain('"touchedAt" = CURRENT_TIMESTAMP');
  });

  it('should take a counter where the engine fires per row', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => updateTable(WriteAudit, { $where: { postId: newRow.id } }, { hits: { $inc: 1 } }),
    }).join('\n');
    expect(statement).toContain(
      'UPDATE "WriteAudit" SET "hits" = COALESCE("hits", 0) + 1 WHERE "WriteAudit"."post_id" = NEW."id";',
    );
  });

  it('should step a counter by a column of the incoming row', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => updateTable(WriteAudit, { $where: { postId: newRow.id } }, { hits: { $inc: newRow.id } }),
    }).join('\n');
    expect(statement).toContain('UPDATE "WriteAudit" SET "hits" = COALESCE("hits", 0) + (NEW."id") WHERE');
  });

  // A set-based UPDATE writes a target once however many rows of the set match it, so what accumulates
  // per row would apply once.
  it('should refuse a counter where the body reads a set', () => {
    expect(() =>
      render(new MsSqlDialect(), {
        on: 'afterInsert',
        run: (newRow) => updateTable(WriteAudit, { $where: { postId: newRow.id } }, { hits: { $inc: 1 } }),
      }),
    ).toThrow(`'WriteAudit.hits' cannot accumulate per row in a trigger fired once per statement`);
  });

  it('should refuse a push where the body reads a set', () => {
    expect(() =>
      render(new MsSqlDialect(), {
        on: 'afterInsert',
        run: (newRow) => updateTable(WriteAudit, { $where: { postId: newRow.id } }, { tags: { $push: { list: 'x' } } }),
      }),
    ).toThrow(`'WriteAudit.tags' cannot accumulate per row in a trigger fired once per statement`);
  });

  /** A constant added once per statement is the set it would be added once per row. */
  it('should take an $addToSet where the body reads a set', () => {
    const statement = render(new MsSqlDialect(), {
      on: 'afterInsert',
      run: (newRow) =>
        updateTable(WriteAudit, { $where: { postId: newRow.id } }, { tags: { $addToSet: { list: 'x' } } }),
    }).join('\n');
    expect(statement).toContain(
      `UPDATE "WriteAudit" SET "tags" = JSON_MODIFY(COALESCE("tags", '{}'), CASE WHEN CASE WHEN (SELECT "value" FROM OPENJSON("tags", '$')`,
    );
  });

  it('should run several writes in one body, each reading the rows it was handed', () => {
    const statement = render(new MsSqlDialect(), {
      on: 'afterDelete',
      run: (_newRow, oldRow) =>
        sql`${deleteFrom(WriteAudit, { $where: { postId: oldRow.id } })}
          ${insertInto(WriteAudit, { body: oldRow.body })}`,
    }).join('\n');
    expect(statement).toContain('DELETE FROM "WriteAudit" FROM deleted WHERE "WriteAudit"."post_id" = deleted."id";');
    expect(statement).toContain('INSERT INTO "WriteAudit" ("body") SELECT deleted."body" FROM deleted;');
  });

  // Left out, a uuid uql fills in JavaScript would be NULL, and every write firing the trigger would fail.
  it('should refuse an insert leaving out what uql fills on insert, with no column default to stand in', () => {
    expect(() =>
      render(new PostgresDialect(), {
        on: 'afterInsert',
        run: (newRow) => insertInto(UuidAudit, { postId: newRow.id }),
      }),
    ).toThrow(
      `a trigger's insert into 'UuidAudit' leaves out 'id', required with no default and no onInsert a trigger can write, a value or SQL: name it, or give it a default`,
    );
  });

  // The database refuses it on every write that fires the trigger, long after `sync` installed it.
  it('should refuse an insert leaving out a required column with no default, naming each', () => {
    expect(() =>
      // @ts-expect-error the type refuses it too; this is the guard for a row typed loosely
      render(new PostgresDialect(), { on: 'afterInsert', run: () => insertInto(PriceAudit, { note: 'x' }) }),
    ).toThrow(
      `a trigger's insert into 'PriceAudit' leaves out 'variantId', 'amount', required with no default and no onInsert a trigger can write, a value or SQL: name it, or give it a default`,
    );
  });

  it('should leave to the database a generated key, a default, a nullable column and a stamp', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => insertInto(PriceAudit, { variantId: newRow.id, amount: 1 }),
    }).join('\n');
    expect(statement).toContain('INSERT INTO "PriceAudit" ("variantId", "amount") VALUES (NEW."id", 1);');
  });

  it('should fill what an insert fills on insert, where it is a value or SQL', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => insertInto(StateAudit, { postId: newRow.id }),
    }).join('\n');
    expect(statement).toContain(
      `INSERT INTO "StateAudit" ("postId", "state", "at") VALUES (NEW."id", 'open', CURRENT_TIMESTAMP);`,
    );
  });

  // As `upsertOne` does: a value filled on insert is the new row's, and a row found keeps its own.
  it('should fill on insert what an upsert inserts, and touch a row it finds', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => upsertInto(StateAudit, { $conflict: { postId: true } }, { postId: newRow.id }),
    }).join('\n');
    expect(statement).toContain(
      `INSERT INTO "StateAudit" ("postId", "state", "at") VALUES (NEW."id", 'open', CURRENT_TIMESTAMP) ON CONFLICT ("postId") DO UPDATE SET "postId" = "StateAudit"."postId";`,
    );
  });

  it('should take SQL in place of what uql would fill', () => {
    const statement = render(new PostgresDialect(), {
      on: 'afterInsert',
      run: (newRow) => insertInto(UuidAudit, { id: sql`gen_random_uuid()`, postId: newRow.id }),
    }).join('\n');
    expect(statement).toContain('INSERT INTO "UuidAudit" ("id", "postId") VALUES (gen_random_uuid(), NEW."id");');
  });

  it('should refuse an update setting a field an update cannot change', () => {
    @Entity({ name: 'FixedAudit' })
    class FixedAudit {
      [fixedKey]?: 'postId';
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number().nullable().updatable(false)) postId?: number | null;
    }
    expect(() =>
      render(new PostgresDialect(), {
        on: 'afterInsert',
        // @ts-expect-error an untyped caller's, which run time refuses too
        run: (newRow) => updateTable(FixedAudit, { $where: { id: 1 } }, { postId: newRow.id }),
      }),
    ).toThrow("a trigger's update of 'FixedAudit' names 'postId', which an update cannot change");
  });

  it("should refuse an upsert's $update setting a field an update cannot change", () => {
    @Entity({ name: 'FixedTally' })
    class FixedTally {
      [fixedKey]?: 'firstCount';
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.number().unique()) postId!: number;
      @Field(f.number().nullable().updatable(false)) firstCount?: number | null;
    }
    expect(() =>
      render(new PostgresDialect(), {
        on: 'afterInsert',
        run: (newRow) =>
          // @ts-expect-error an untyped caller's, which run time refuses too
          upsertInto(FixedTally, { $conflict: { postId: true }, $update: { firstCount: 2 } }, { postId: newRow.id }),
      }),
    ).toThrow("a trigger's update of 'FixedTally' names 'firstCount', which an update cannot change");
  });

  it('should refuse a write naming no field', () => {
    expect(() => render(new PostgresDialect(), { on: 'afterInsert', run: () => insertInto(WriteAudit, {}) })).toThrow(
      `a trigger's write to 'WriteAudit' names no field`,
    );
  });

  // Every row of the table, each time the trigger fires, is what a forgotten filter looks like.
  it('should refuse an update or a delete naming no rows', () => {
    expect(() =>
      render(new PostgresDialect(), {
        on: 'afterDelete',
        run: () => deleteFrom(WriteAudit, { $where: { $or: [{}] } }),
      }),
    ).toThrow(`a trigger's delete over 'WriteAudit' names no rows, so it would address every one`);
    expect(() =>
      render(new PostgresDialect(), {
        on: 'afterDelete',
        run: () => deleteFrom(WriteAudit, { $where: { postId: undefined } }),
      }),
    ).toThrow(`the $where of a trigger's delete over 'WriteAudit' holds undefined at 'postId'`);
  });

  it('should refuse a field the table has not got', () => {
    expect(() =>
      // @ts-expect-error: the types refuse it first, and plain JavaScript reaches the dialect past them
      render(new PostgresDialect(), { on: 'afterInsert', run: () => insertInto(WriteAudit, { nope: 1 }) }),
    ).toThrow(`'WriteAudit' has no field 'nope' for a trigger to write`);
  });
});

describe('a refusal, which fails the write that fired it', () => {
  const guard: EntityTriggerMeta<Post> = { on: 'beforeDelete', run: () => refuse("posts are kept: 50% won't go") };
  const afterGuard: EntityTriggerMeta<Post> = { ...guard, on: 'afterDelete' };

  it('should raise as each engine raises, the message a literal and never a format', () => {
    expect(render(new PostgresDialect(), guard).join('\n')).toContain(
      "RAISE EXCEPTION USING MESSAGE = 'posts are kept: 50% won''t go';",
    );
    expect(render(new MySqlDialect(), guard).join('\n')).toContain(
      "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'posts are kept: 50% won\\'t go';",
    );
    expect(render(new SqliteDialect(), guard).join('\n')).toContain(
      "SELECT RAISE(ABORT, 'posts are kept: 50% won''t go');",
    );
  });

  /** SQL Server fires once per statement, even one touching no rows, so it refuses only where some were. */
  it('should refuse on SQL Server only where the statement touched a row the trigger selects', () => {
    expect(render(new MsSqlDialect(), afterGuard).join('\n')).toContain(
      "IF EXISTS (SELECT 1 FROM deleted) THROW 50000, N'posts are kept: 50% won''t go', 1;",
    );
  });
});

describe('a deferred trigger, which fires at commit', () => {
  const balance: EntityTriggerMeta<Post> = {
    on: 'afterInsert',
    deferred: true,
    run: { postgres: () => sql`PERFORM 1;` },
  };

  it('should be a constraint trigger deferred to commit on Postgres', () => {
    const statement = render(new PostgresDialect(), balance).join('\n');
    expect(statement).toMatch(
      /CREATE CONSTRAINT TRIGGER "[^"]+"\nAFTER INSERT ON "Post"\nDEFERRABLE INITIALLY DEFERRED\nFOR EACH ROW/,
    );
  });

  it('should refuse it where the engine cannot defer a trigger', () => {
    const portable = { ...balance, run: () => sql`SELECT 1;` };
    expect(() => render(new MySqlDialect(), portable)).toThrow(
      'MySQL cannot defer a trigger to commit, which Post asks for; only PostgreSQL can',
    );
    expect(() => render(new CockroachDialect(), portable)).toThrow('CockroachDB cannot defer a trigger to commit');
  });
});

describe('an upsert in the body, to another table', () => {
  const tally = (update?: TriggerUpsert<Tally>['$update']): EntityTriggerMeta<Post> => ({
    on: 'afterInsert',
    run: (newRow) =>
      upsertInto(Tally, { $conflict: { postId: true }, $update: update }, { postId: newRow.id, count: 1 }),
  });
  const counted = tally({ count: { $inc: 1 } });

  // As `upsertOne` reads it: a found row takes the update only where `$where` holds of it.
  it('should update a found row only where its $where holds, as each engine spells it', () => {
    const capped: EntityTriggerMeta<Post> = {
      on: 'afterInsert',
      run: (newRow) =>
        upsertInto(
          Tally,
          { $conflict: { postId: true }, $where: { count: { $lt: 10 } }, $update: { count: 5 } },
          { postId: newRow.id, count: 1 },
        ),
    };
    expect(render(new PostgresDialect(), capped).join('\n')).toContain(
      'ON CONFLICT ("postId") DO UPDATE SET "count" = 5 WHERE "Tally"."count" < 10;',
    );
    expect(render(new MySqlDialect(), capped).join('\n')).toContain(
      'ON DUPLICATE KEY UPDATE `count` = CASE WHEN `Tally`.`count` < 10 THEN 5 ELSE `Tally`.`count` END;',
    );
    expect(render(new MsSqlDialect(), capped).join('\n')).toContain(
      'WHEN MATCHED AND "Tally"."count" < 10 THEN UPDATE SET "count" = 5',
    );
  });

  it('should take the incoming row on a conflict, less the conflict keys, as each engine reads it', () => {
    expect(render(new PostgresDialect(), tally()).join('\n')).toContain(
      'INSERT INTO "Tally" ("postId", "count") VALUES (NEW."id", 1) ON CONFLICT ("postId") DO UPDATE SET "count" = EXCLUDED."count";',
    );
    expect(render(new MySqlDialect(), tally()).join('\n')).toContain(
      'INSERT INTO `Tally` (`postId`, `count`) VALUES (NEW.`id`, 1) AS `_uql_new` ON DUPLICATE KEY UPDATE `count` = `_uql_new`.`count`;',
    );
    expect(render(new MariaDialect(), tally()).join('\n')).toContain(
      'INSERT INTO `Tally` (`postId`, `count`) VALUES (NEW.`id`, 1) ON DUPLICATE KEY UPDATE `count` = VALUE(`count`);',
    );
    expect(render(new SqliteDialect(), tally()).join('\n')).toContain(
      'INSERT INTO `Tally` (`postId`, `count`) VALUES (NEW.`id`, 1) ON CONFLICT (`postId`) DO UPDATE SET `count` = EXCLUDED.`count`;',
    );
  });

  it('should take its update instead, reading the row already there', () => {
    expect(render(new PostgresDialect(), counted).join('\n')).toContain(
      'ON CONFLICT ("postId") DO UPDATE SET "count" = COALESCE("Tally"."count", 0) + 1;',
    );
    expect(render(new MySqlDialect(), counted).join('\n')).toContain(
      'ON DUPLICATE KEY UPDATE `count` = COALESCE(`Tally`.`count`, 0) + 1;',
    );
  });

  /** The engine has the incoming row in scope beside the one there, so a ref to the table is qualified by it. */
  it('should read the row already there through SQL in its update', () => {
    const summed = tally({ count: sql`${refs(Tally).count} + 1` });
    expect(render(new PostgresDialect(), summed).join('\n')).toContain('DO UPDATE SET "count" = "Tally"."count" + 1;');
    expect(render(new MySqlDialect(), summed).join('\n')).toContain(
      'ON DUPLICATE KEY UPDATE `count` = `Tally`.`count` + 1;',
    );
  });

  /** MySQL has no `DO NOTHING`: it assigns the row its key, where `INSERT IGNORE` would hide the insert's errors. */
  it('should leave a conflicting row as it is on an upsert taking no update', () => {
    expect(render(new PostgresDialect(), tally(false)).join('\n')).toContain(
      'VALUES (NEW."id", 1) ON CONFLICT ("postId") DO NOTHING;',
    );
    expect(render(new MySqlDialect(), tally(false)).join('\n')).toContain(
      'INSERT INTO `Tally` (`postId`, `count`) VALUES (NEW.`id`, 1) AS `_uql_new` ON DUPLICATE KEY UPDATE `postId` = `Tally`.`postId`;',
    );
  });

  /** SQL Server fires once per statement, so it merges the set it was handed. */
  it('should merge the rows it was handed on SQL Server', () => {
    expect(render(new MsSqlDialect(), tally()).join('\n')).toContain(
      'MERGE INTO "Tally" WITH (HOLDLOCK) USING (SELECT inserted."id", 1 FROM inserted) AS "_uql_src" ("postId", "count") ' +
        'ON "Tally"."postId" = "_uql_src"."postId" WHEN MATCHED THEN UPDATE SET "count" = "_uql_src"."count" ' +
        'WHEN NOT MATCHED THEN INSERT ("postId", "count") VALUES ("_uql_src"."postId", "_uql_src"."count");',
    );
  });

  it('should refuse a counter on SQL Server, which applies it once for the statement', () => {
    expect(() => render(new MsSqlDialect(), counted)).toThrow(
      "'Tally.count' cannot accumulate per row in a trigger fired once per statement",
    );
  });
});

describe('namesAny', () => {
  it('should find a column named quoted, bare or in another case', () => {
    expect(namesAny('WHEN (NEW."leftAt" IS NULL)', ['leftAt'])).toBe(true);
    expect(namesAny('left_at', ['left_at'])).toBe(true);
    expect(namesAny('SET `LEFT_AT` = 1', ['left_at'])).toBe(true);
  });

  it('should not take a longer identifier for the column it begins or ends with', () => {
    expect(namesAny('NEW."left_at_utc" + NEW."was_left_at"', ['left_at'])).toBe(false);
  });

  it('should find the column after a longer identifier containing it', () => {
    expect(namesAny('NEW.left_at_utc, NEW.left_at', ['left_at'])).toBe(true);
  });

  it('should read a name as written, not as a pattern, and find none of no columns', () => {
    expect(namesAny('NEW."a.b"', ['a.b'])).toBe(true);
    expect(namesAny('NEW."axb"', ['a.b'])).toBe(false);
    expect(namesAny('NEW."id"', [])).toBe(false);
  });
});
