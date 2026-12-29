import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SchemaAST } from '../../schema/schemaAST.js';
import { SqlExpression } from '../../schema/sqlExpression.js';
import type { RelationshipNode, TableNode } from '../../schema/types.js';
import { assertDefined, columnsOf, mockGeneratedSchema, mockTableNode } from '../../test/index.js';
import { EntityCodeGenerator } from './entityCodeGenerator.js';

describe('EntityCodeGenerator', () => {
  /**
   * The entities checked in under `test/generated/` are what `bun run ts` compiles, so output that stops
   * compiling against the decorators fails the gate rather than a user's first `generate:from-db`.
   */
  it('should generate the entities checked in under test/generated', () => {
    const generated = new EntityCodeGenerator(mockGeneratedSchema(), { addSyncComments: false }).generateAll();
    const checkedIn = (fileName: string) =>
      readFileSync(new URL(`../../test/generated/${fileName}`, import.meta.url), 'utf8');

    expect(Object.fromEntries(generated.map((it) => [it.fileName, it.code]))).toEqual({
      'User.ts': checkedIn('User.ts'),
      'Post.ts': checkedIn('Post.ts'),
      'Region.ts': checkedIn('Region.ts'),
    });
  });

  describe('names the database holds', () => {
    const hostile = `a;static{globalThis.pwned=1}b`;
    /** A table of integer columns, its first the key. */
    const tableOf = (name: string, ...columns: string[]) =>
      mockTableNode(
        name,
        columns.map((column, at) => ({ name: column, type: { category: 'integer' }, isPrimaryKey: at === 0 })),
      );
    const indexed = (table: TableNode, name: string, ...columns: string[]) => {
      table.indexes.push({ name, table, unique: false, entries: columns.map((column) => ({ column })) });
      return table;
    };
    const generate = (...tables: TableNode[]) => {
      const ast = new SchemaAST();
      tables.forEach((table) => ast.addTable(table));
      return new EntityCodeGenerator(ast).generateAll();
    };

    it('should quote a column no property can be named after, running none of it', () => {
      const [entity] = generate(tableOf('users', hostile, `${hostile}2`));
      expect(entity?.code).toContain(`  ${JSON.stringify(hostile)}!: number;`);
      expect(entity?.code).toContain(`  ${JSON.stringify(`${hostile}2`)}?: number | null;`);
    });

    it('should name a class and its file by an identifier alone, its table quoted', () => {
      const name = "../../x'{}y";
      const [plain] = generate(tableOf(name, 'id'));
      expect(plain?.fileName).toBe('xy.ts');
      expect(plain?.code).toContain("@Entity({ name: '../../x\\'{}y' })");
      expect(plain?.code).toContain('export class xy {');

      const [withIndex] = generate(indexed(tableOf(name, 'a', 'b'), 'ab', 'a', 'b'));
      expect(withIndex?.code).toContain("  name: '../../x\\'{}y',\n");
    });

    it('should not let a name end the comment it is written in', () => {
      expect(generate(tableOf('users', 'id*/evil()/*'))[0]?.code).toContain('* Column: id*\\/evil()/* (INTEGER)');
    });

    it('should write a name holding a line break as one', () => {
      expect(generate(tableOf('a\r\nb', 'id'))[0]?.code).toContain("@Entity({ name: 'a\\r\\nb' })");
    });

    it.each([
      ['classes', 'Class', '(classRow, index) => [ index([classRow.a, classRow.b]'],
      ['indices', 'Indice', '(indice, index) =>'],
      ['entities', 'Entity2', '(entity2, index) =>'],
      ['dates', 'Date2', '(date2, index) =>'],
    ])('should call nothing by a word its file has taken: %s', (name, className, source) => {
      const [entity] = generate(indexed(tableOf(name, 'a', 'b'), 'ab', 'a', 'b'));
      expect(entity?.className).toBe(className);
      expect(entity?.code.replace(/\s+/g, ' ')).toContain(source);
    });

    it('should name each column apart, and none the constructor', () => {
      const [entity] = generate(tableOf('people', 'user_name', 'userName', 'constructor', '---'));
      expect([...entity!.code.matchAll(/^ {2}(\S+)[?!]: number/gm)].map(([, name]) => name)).toEqual([
        'userName',
        'userName2',
        'constructor2',
        'unnamed',
      ]);
      expect(entity?.code).toContain(".name('constructor')");
    });

    it('should name an index column the role cannot see as it names any other', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      table.indexes.push({ name: 'by', table, unique: false, entries: [{ column: 'id' }, { column: 'org_id' }] });
      ast.addTable(table);
      expect(new EntityCodeGenerator(ast).generateAll()[0]?.code).toContain('index([user.id, user.orgId]');
    });

    it('should call a member by the name it settled on wherever another names it', () => {
      const ast = new SchemaAST();
      const users = tableOf('users', 'user_id', 'userId', 'posts');
      const posts = indexed(tableOf('posts', 'id', 'author', 'author_id'), 'by', 'id', 'author_id');
      ast.addTable(users);
      ast.addTable(posts);
      ast.addRelationship({
        name: 'fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'user_id') },
      });
      const code = (table: string) => new EntityCodeGenerator(ast).generateForTable(table)?.code.replace(/\s+/g, ' ');

      expect(code('users')).toContain("[idKey]?: 'userId';");
      expect(code('users')).toContain('userId2?: number');
      expect(code('users')).toContain('@OneToMany(() => Post, { mappedBy: (post) => post.author2 }) posts2?: Post[]');
      expect(code('posts')).toContain('references: (post) => post.authorId }) author2?: User');
      expect(code('posts')).toContain("index([post.id, post.authorId], 'by')");
    });

    it.each([
      ['by more than case, each being a file', ['user_role', 'userrole'], ['UserRole.ts', 'Userrole2.ts']],
      ['where they share a name', ['user', 'users'], ['User.ts', 'User2.ts']],
    ])('should name two classes apart %s', (_, names, files) => {
      expect(generate(...names.map((name) => tableOf(name, 'id'))).map((it) => it.fileName)).toEqual(files);
    });
  });

  describe('generateForTable', () => {
    it('should generate a basic entity class', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
        { name: 'name', type: { category: 'string', length: 255 } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);
      expect(result.code).toContain('@Entity(');
      expect(result.code).toContain('class User');
      expect(result.code).toContain("@Field(f.column('int').autoIncrement())");
      expect(result.code).toContain('id?: number;');
      expect(result.code).toContain('@Field(');
      expect(result.code).toContain('name?: string | null;');
    });

    it('should type a blob column as the bytes the drivers return', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('files', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'body', type: { category: 'blob' } },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('files');

      assertDefined(result);

      // Not `Buffer`: the drivers hand back a `Uint8Array`, and a generated file has to compile in a
      // project with no `@types/node`.
      expect(result.code).toContain('body?: Uint8Array | null');
      expect(result.code).not.toContain('Buffer');
    });

    it('should use PascalCase for class name', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('user_profiles', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('user_profiles');
      assertDefined(result);

      expect(result.className).toBe('UserProfile');
      expect(result.code).toContain('class UserProfile');
    });

    it('should use camelCase for property names', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'first_name', type: { category: 'string' } },
        { name: 'last_name', type: { category: 'string' } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('firstName?:');
      expect(result.code).toContain('lastName?:');
    });

    it('should add @Field with name when column name differs', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'first_name', type: { category: 'string' } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      // Column name is preserved in @Field decorator when different from property
      expect(result.code).toContain('firstName');
    });

    it('should handle different column types', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('test', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'amount', type: { category: 'decimal', precision: 10, scale: 2 } },
        { name: 'is_active', type: { category: 'boolean' } },
        { name: 'data', type: { category: 'json' } },
        { name: 'created_at', type: { category: 'timestamp' } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain('amount?: string | null;');
      expect(result.code).toContain('boolean');
      expect(result.code).toContain('Date'); // for timestamp
    });

    it('should add unique constraint', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'email', type: { category: 'string' }, isUnique: true },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('.unique()');
    });

    it('should mark a nullable column, its property admitting null', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'bio', type: { category: 'string' }, nullable: true },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('.nullable())');
      expect(result.code).toContain('bio?: string | null;');
    });

    it('should handle explicit entity name for non-standard table names', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('tbl_users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('tbl_users');
      assertDefined(result);

      expect(result.code).toContain("name: 'tbl_users'");
    });
  });

  describe('generateAll', () => {
    it('should generate multiple entity files', () => {
      const ast = new SchemaAST();
      ast.addTable(mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]));
      ast.addTable(mockTableNode('posts', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]));

      const generator = new EntityCodeGenerator(ast);
      const entities = generator.generateAll();

      expect(entities.length).toBe(2);
      expect(entities.some((e) => e.className === 'User')).toBe(true);
      expect(entities.some((e) => e.className === 'Post')).toBe(true);
    });
  });

  describe('imports', () => {
    it('should include necessary imports', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'name', type: { category: 'string' } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('import {');
      expect(result.code).toContain("from 'uql-orm'");
    });

    it('should generate relation imports and decorators', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_id', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain('import { User } from');
      expect(result.code).toContain('@ManyToOne');
      expect(result.code).toContain('author?: User');
    });

    it('should name a relation after its foreign key only where the column ends in an id suffix', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const orders = mockTableNode('orders', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'buyerId', type: { category: 'integer' } },
        { name: 'paid', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(orders);
      for (const column of ['buyerId', 'paid']) {
        ast.addRelationship({
          name: `orders_${column}_fk`,
          type: 'ManyToOne',
          from: { table: orders, columns: columnsOf(orders, column) },
          to: { table: users, columns: columnsOf(users, 'id') },
        });
      }

      const result = new EntityCodeGenerator(ast).generateForTable('orders');
      assertDefined(result);

      expect(result.code).toContain('buyer?: User;');
      expect(result.code).toContain('user?: User;');
    });

    it('should carry a real referential action from introspection into the relation decorator', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_id', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain(
        "@ManyToOne(() => User, { references: (post) => post.authorId, onDelete: 'CASCADE', onUpdate: 'CASCADE' })",
      );
    });

    it('should omit the referential action when introspection found none', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_id', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain('@ManyToOne(() => User, { references: (post) => post.authorId })');
    });

    it('should name the foreign key a relation joins on, so no column has to be named after the relation', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'written_by', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'written_by') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('posts');

      assertDefined(result);

      expect(result.code).toContain('@ManyToOne(() => User, { references: (post) => post.writtenBy })');
      expect(result.code).toContain('user?: User;');
    });

    it('should pair the columns of a foreign key pointing at a column other than the primary key', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'code', type: { category: 'integer' } },
      ]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_code', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_code') },
        to: { table: users, columns: columnsOf(users, 'code') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('posts');

      assertDefined(result);

      expect(result.code).toContain(
        '@ManyToOne(() => User, { references: (post, user) => [{ local: post.authorCode, foreign: user.code }] })',
      );
    });

    it('should pair the columns of a foreign key pointing at a table with no primary key', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'code', type: { category: 'integer' }, isUnique: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_code', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_code') },
        to: { table: users, columns: columnsOf(users, 'code') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('posts');

      assertDefined(result);

      expect(result.code).toContain('references: (post, user) => [{ local: post.authorCode, foreign: user.code }]');
    });

    it('should pair a self-referencing foreign key over two parameters, since one name cannot be both sides', () => {
      const ast = new SchemaAST();
      const employees = mockTableNode('employees', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'code', type: { category: 'integer' } },
        { name: 'mentor_code', type: { category: 'integer' } },
      ]);
      ast.addTable(employees);

      ast.addRelationship({
        name: 'employees_mentor_fk',
        type: 'ManyToOne',
        from: { table: employees, columns: columnsOf(employees, 'mentor_code') },
        to: { table: employees, columns: columnsOf(employees, 'code') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('employees');

      assertDefined(result);

      expect(result.code).toContain(
        'references: (local, foreign) => [{ local: local.mentorCode, foreign: foreign.code }]',
      );
    });

    it('should pair every column of a composite foreign key', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [
        { name: 'tenant_id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
      ]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'tenant_id', type: { category: 'integer' } },
        { name: 'author_id', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'tenant_id', 'author_id') },
        to: { table: users, columns: columnsOf(users, 'tenant_id', 'id') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('posts');

      assertDefined(result);

      expect(result.code).toContain(
        'references: (post, user) => [{ local: post.tenantId, foreign: user.tenantId }, { local: post.authorId, foreign: user.id }]',
      );
    });

    it('should generate OneToMany relations on the inverse side', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_id', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);

      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('@OneToMany');
      expect(result.code).toContain('posts?: Post[]');
    });

    it('should generate Id with custom name', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'user_id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('int').autoIncrement().name('user_id'))");
      // No conventional name to read the key by, so the entity names it.
      expect(result.code).toContain("[idKey]?: 'userId';");
    });

    it('should generate field with default value', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'status', type: { category: 'string' }, defaultValue: 'active' },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain(".default('active')");
    });

    it('should carry a plain single-column index on the field itself', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'email', type: { category: 'string' } },
      ]);
      ast.addTable(table);
      ast.addIndex({ name: 'email_idx', table, entries: [{ column: 'email' }], unique: false });

      const result = new EntityCodeGenerator(ast).generateForTable('users');

      assertDefined(result);

      expect(result.code).toContain(".index('email_idx')");
    });

    // `@Field({ index })` builds a plain index, so writing a unique one there would silently drop the
    // uniqueness the database has.
    /** A unique column is a unique index, so the field declares both, and no `@Index` declares it again. */
    it('should carry a unique single-column index on its unique field', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'email', type: { category: 'string' }, isUnique: true },
      ]);
      ast.addTable(table);
      ast.addIndex({ name: 'email_idx', table, entries: [{ column: 'email' }], unique: true });

      const result = new EntityCodeGenerator(ast).generateForTable('users');

      assertDefined(result);

      expect(result.code).toContain(".unique().index('email_idx')");
      expect(result.code).not.toContain('@Index');
    });

    it('should declare a key nothing fills required, which an insert then names', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('regions', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: false, nullable: false },
        ]),
      );
      const result = new EntityCodeGenerator(ast).generateForTable('regions');
      assertDefined(result);
      expect(result.code).toContain('id!: number;');
    });

    it('should declare a key the database fills optional, which an insert may leave out', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('counters', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
        ]),
      );
      ast.addTable(
        mockTableNode('tickets', [{ name: 'id', type: { category: 'uuid' }, isPrimaryKey: true, defaultValue: 'x' }]),
      );
      const generator = new EntityCodeGenerator(ast);
      const counters = generator.generateForTable('counters');
      const tickets = generator.generateForTable('tickets');
      assertDefined(counters);
      assertDefined(tickets);
      expect(counters.code).toContain('id?: number;');
      expect(tickets.code).toContain('id?: string;');
    });

    it('should generate composite index', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
        { name: 'first_name', type: { category: 'string' } },
        { name: 'last_name', type: { category: 'string' } },
      ]);
      ast.addTable(table);
      ast.addIndex({
        name: 'name_idx',
        table,
        entries: [{ column: 'first_name' }, { column: 'last_name' }],
        unique: false,
      });

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain(
        "indexes: (user, index) => [\n    index([user.firstName, user.lastName], 'name_idx'),\n  ],",
      );
      expect(result.code).toContain('import { Entity, Field, f }');
    });

    it('should leave a serial on a column that is no key to the database', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('tickets', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'seq', type: { category: 'integer' }, isAutoIncrement: true, nullable: false },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('tickets');
      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('int'))\n  seq?: number;");
    });

    it('should handle boolean and Date types', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('test', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'is_active', type: { category: 'boolean' } },
        { name: 'created_at', type: { category: 'timestamp' } },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain('isActive?: boolean | null');
      expect(result.code).toContain('createdAt?: Date | null');
    });

    /** A MySQL `DATETIME` holds whole seconds, where an unstated precision would declare uql's three digits. */
    it('should write the fractional-second digits a timestamp column has', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('test', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'at', type: { category: 'timestamp', precision: 0 } },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('timestamp').precision(0)");
    });

    /** Three digits is what a `Date` field declares stating none, so writing them says nothing. */
    it("should leave off the precision a timestamp has where it is a Date's own", () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('test', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'at', type: { category: 'timestamp', precision: 3 } },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('timestamp').nullable())");
    });

    it('should format complex default values correctly', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('test', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'config', type: { category: 'json' }, defaultValue: '{"a":1}' },
        { name: 'tags', type: { category: 'json' }, defaultValue: '["tag1"]' },
        { name: 'val', type: { category: 'string' }, defaultValue: null },
        { name: 'expr', type: { category: 'timestamp' }, defaultValue: 'CURRENT_TIMESTAMP' },
        { name: 'bool_val', type: { category: 'boolean' }, defaultValue: true },
        { name: 'num_val', type: { category: 'integer' }, defaultValue: 123 },
      ]);
      ast.addTable(table);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain('.default({"a":1})');
      expect(result.code).toContain('.default(["tag1"])');
      expect(result.code).toContain('.default(null)');
      expect(result.code).toContain(".default('CURRENT_TIMESTAMP')");
      expect(result.code).toContain('.default(true)');
      expect(result.code).toContain('.default(123)');
    });

    it('should write a JSON default whose text is itself a JSON string as SQL, which the runtime takes as stored', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('test', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'code', type: { category: 'json' }, defaultValue: '"123"' },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('test');
      assertDefined(result);

      expect(result.code).toContain(`.default(sql\`'"123"'\`)`);
      expect(result.code).toMatch(/import \{[^}]*\bsql\b[^}]*\} from 'uql-orm'/);
    });

    /** A JSON column's default comes back from the database as its text, which an entity declares as the document. */
    it('should write a JSON default read back as text as the document it is', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('doc', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'settings', type: { category: 'json' }, defaultValue: '{"theme": "dark"}' },
          { name: 'state', type: { category: 'json' }, defaultValue: '"draft"' },
          { name: 'loose', type: { category: 'json' }, defaultValue: 'not json' },
        ]),
      );
      const result = new EntityCodeGenerator(ast).generateForTable('doc');
      assertDefined(result);

      expect(result.code).toContain('.default({"theme":"dark"})');
      expect(result.code).toContain(`.default("draft")`);
      expect(result.code).toContain(".default('not json')");
    });

    /** A literal is text, whatever it spells; SQL is what an entity declares SQL with, imported with it. */
    it('should write an SQL default as SQL, the clock as currentTimestamp, and a literal spelling one as text', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('stamped', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
          { name: 'spelled', type: { category: 'string' }, defaultValue: 'CURRENT_TIMESTAMP' },
          { name: 'created', type: { category: 'timestamp' }, defaultValue: SqlExpression.named('currentTimestamp') },
          { name: 'derived', type: { category: 'string' }, defaultValue: SqlExpression.parenthesized("lower('A')") },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('stamped');
      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('text').nullable().default('CURRENT_TIMESTAMP'))");
      expect(result.code).toContain('.default(currentTimestamp)');
      expect(result.code).toContain(".default(sql`(lower('A'))`)");
      expect(result.code).toContain("import { Entity, Field, currentTimestamp, f, sql } from 'uql-orm';");
    });

    it('should handle OneToOne and ManyToMany relations', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const profiles = mockTableNode('profiles', []);
      const tags = mockTableNode('tags', []);
      const userTags = mockTableNode('user_tags', []);

      const [userId] = columnsOf(users, 'id');

      const profileRel: RelationshipNode = {
        name: 'profile',
        type: 'OneToOne',
        from: { table: users, columns: [userId] },
        to: { table: profiles, columns: [] },
      };

      const tagsRel: RelationshipNode = {
        name: 'tags',
        type: 'ManyToMany',
        from: { table: users, columns: [userId] },
        to: { table: tags, columns: [] },
      };

      users.outgoingRelations.push(profileRel);
      users.outgoingRelations.push(tagsRel);

      ast.addTable(users);
      ast.addTable(profiles);
      ast.addTable(tags);
      ast.addTable(userTags);

      const generator = new EntityCodeGenerator(ast);
      const result = generator.generateForTable('users');
      assertDefined(result);

      expect(result.code).toContain('@OneToOne');
      expect(result.code).toContain('@ManyToMany');
    });
  });

  describe('options', () => {
    /** `users` + `posts.author_id -> users.id`, plus an index and a comment to switch off. */
    function createBlogAst() {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'author_id', type: { category: 'integer' } },
        { name: 'title', type: { category: 'string', length: 255 }, comment: 'headline', nullable: false },
      ]);
      ast.addTable(users);
      ast.addTable(posts);
      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'author_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });
      ast.addIndex({
        name: 'posts_title_idx',
        table: posts,
        entries: [{ column: 'title' }],
        unique: false,
      });
      return ast;
    }

    it('should return undefined for a table the schema does not have', () => {
      expect(new EntityCodeGenerator(new SchemaAST()).generateForTable('ghost')).toBeUndefined();
    });

    it('should omit relations, their imports and their decorators when disabled', () => {
      const result = new EntityCodeGenerator(createBlogAst(), { includeRelations: false }).generateForTable('posts');
      assertDefined(result);

      expect(result.code).not.toContain('@ManyToOne');
      expect(result.code).not.toContain('Relation');
      expect(result.code).not.toContain("from './User.js'");
      expect(result.code).toContain('authorId?: number | null;');
    });

    it('should omit index decorators and index field options when disabled', () => {
      const result = new EntityCodeGenerator(createBlogAst(), { includeIndexes: false }).generateForTable('posts');
      assertDefined(result);

      expect(result.code).not.toContain('@Index');
      expect(result.code).not.toContain('index:');
    });

    it('should omit the generated JSDoc when sync comments are disabled', () => {
      const result = new EntityCodeGenerator(createBlogAst(), { addSyncComments: false }).generateForTable('posts');
      assertDefined(result);

      expect(result.code).not.toContain('@sync-added');
      expect(result.code).not.toContain('/**');
    });

    /**
     * The decorator owns the comment, not the JSDoc: only the option survives a regenerate and reaches
     * the `COMMENT ON` the next sync emits, and writing the text in both places put one comment in the
     * file twice.
     */
    it('should carry a column comment into the decorator rather than the JSDoc', () => {
      const result = new EntityCodeGenerator(createBlogAst()).generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain(".comment('headline')");
      expect(result.code).not.toContain('   * headline');
    });

    it('should declare a non-nullable column as required', () => {
      const result = new EntityCodeGenerator(createBlogAst()).generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain(
        "@Field(f.column('varchar').length(255).comment('headline').index('posts_title_idx'))",
      );
      expect(result.code).toContain('title!: string;');
    });

    it('should use a custom import path for the uql-orm imports', () => {
      const result = new EntityCodeGenerator(createBlogAst(), { uqlImportPath: '@acme/orm' }).generateForTable('posts');
      assertDefined(result);

      expect(result.code).toContain("from '@acme/orm'");
    });
  });

  /**
   * Every option a {@link ColumnNode} can carry has to reach the decorator, or regenerating an entity
   * hands back a weaker one than the database holds and the next sync writes the difference away.
   * `OPTION_SOURCE`'s `satisfies` is what forces the answer; these are the answers it forces.
   */
  describe('round trip', () => {
    it('should carry a generated column as a stored computed field, and import sql for it', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('lines', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true, isAutoIncrement: true },
          { name: 'qty', type: { category: 'integer' } },
          { name: 'total', type: { category: 'integer' }, generatedAs: 'qty * 2' },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('lines');

      assertDefined(result);

      expect(result.code).toContain('.as(sql`qty * 2`).stored()');
      expect(result.code).toContain("import { Computed, Entity, Field, f, sql } from 'uql-orm';");
      // The database writes it, so a write payload leaves it out rather than dropping what it names.
      expect(result.code).toContain('readonly total?: number | null;');
      expect(result.code).toContain('  qty?: number | null;');
    });

    it('should escape what a database reprints inside the source it emits', () => {
      const ast = new SchemaAST();
      ast.addTable(
        mockTableNode('quotes', [
          { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
          { name: 'label', type: { category: 'string' }, comment: "the buyer's name" },
          { name: 'tick', type: { category: 'string' }, generatedAs: 'concat(`a`, ${1})' },
        ]),
      );

      const result = new EntityCodeGenerator(ast).generateForTable('quotes');

      assertDefined(result);

      expect(result.code).toContain(".comment('the buyer\\'s name')");
      expect(result.code).toContain('.as(sql`concat(\\`a\\`, \\${1})`)');
    });
  });

  describe('generated details', () => {
    it('should describe the column type in the JSDoc, size and signedness included', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('orders', [
        { name: 'id', type: { category: 'integer', size: 'big', unsigned: true }, isPrimaryKey: true },
        { name: 'total', type: { category: 'decimal', precision: 10, scale: 2 } },
        { name: 'ratio', type: { category: 'decimal', precision: 5 } },
      ]);
      ast.addTable(table);

      const result = new EntityCodeGenerator(ast).generateForTable('orders');

      assertDefined(result);

      expect(result.code).toContain('Column: id (BIGINTEGER UNSIGNED)');
      expect(result.code).toContain('Column: total (DECIMAL(10,2))');
      expect(result.code).toContain('Column: ratio (DECIMAL(5))');
      expect(result.code).toContain('.precision(10)');
      expect(result.code).toContain('.scale(2)');
    });

    /** A foreign key not named `<something>id` has no base name to reuse, so the target table names it. */
    it('should name a relation after its target table when the column name has no id suffix', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const posts = mockTableNode('posts', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'owner', type: { category: 'integer' } },
      ]);
      ast.addTable(users);
      ast.addTable(posts);
      ast.addRelationship({
        name: 'posts_users_fk',
        type: 'ManyToOne',
        from: { table: posts, columns: columnsOf(posts, 'owner') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('posts');

      assertDefined(result);

      expect(result.code).toContain('user?: User;');
    });

    /** The inverse of a OneToOne is a single entity, not a list. */
    it('should declare the inverse side of a OneToOne as a single relation', () => {
      const ast = new SchemaAST();
      const users = mockTableNode('users', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const profiles = mockTableNode('profiles', [
        { name: 'id', type: { category: 'integer' }, isPrimaryKey: true },
        { name: 'user_id', type: { category: 'integer' }, isUnique: true },
      ]);
      ast.addTable(users);
      ast.addTable(profiles);
      ast.addRelationship({
        name: 'profiles_users_fk',
        type: 'OneToOne',
        from: { table: profiles, columns: columnsOf(profiles, 'user_id') },
        to: { table: users, columns: columnsOf(users, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('users');

      assertDefined(result);

      expect(result.code).toContain('@OneToOne(() => Profile, { mappedBy: (profile) => profile.user })');
      expect(result.code).toContain('profiles?: Profile;');
    });

    /** The relation already keeps a key shared with the row it references from being generated. */
    it('should not state that a key shared with the row it references is not generated', () => {
      const ast = new SchemaAST();
      const people = mockTableNode('people', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      const passports = mockTableNode('passports', [{ name: 'id', type: { category: 'integer' }, isPrimaryKey: true }]);
      ast.addTable(people);
      ast.addTable(passports);
      ast.addRelationship({
        name: 'passports_people_fk',
        type: 'OneToOne',
        from: { table: passports, columns: columnsOf(passports, 'id') },
        to: { table: people, columns: columnsOf(people, 'id') },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });

      const result = new EntityCodeGenerator(ast).generateForTable('passports');

      assertDefined(result);

      expect(result.code).toContain("@Field(f.column('int').id())");
    });

    it('should emit a bare index entry for a composite index with no name and no unique flag', () => {
      const ast = new SchemaAST();
      const table = mockTableNode('users', [
        { name: 'first_name', type: { category: 'string' } },
        { name: 'last_name', type: { category: 'string' } },
      ]);
      ast.addTable(table);
      ast.addIndex({
        name: '',
        table,
        entries: [{ column: 'first_name' }, { column: 'last_name' }],
        unique: false,
      });

      const result = new EntityCodeGenerator(ast).generateForTable('users');

      assertDefined(result);

      expect(result.code).toContain('index([user.firstName, user.lastName]),');
    });
  });
});
