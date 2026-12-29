// What a client may send that no typed caller would, over a real database: each query here once read a hidden column
// or another tenant's row.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEntity, f } from '../entity/index.js';
import { Migrator } from '../migrate/migrator.js';
import { $context } from '../query/contextRefs.js';
import { NodeSqliteQuerierPool } from '../sqlite/nodeSqliteQuerierPool.js';
import { sql } from '../util/sql.js';
import { createApi } from './api.js';

const Author = defineEntity({
  name: 'HostileAuthor',
  fields: {
    id: f.number().autoIncrement(),
    name: f.string(),
    token: f.string().name('api_token').wire(false),
  },
}).relations((rel) => ({ letters: () => rel.oneToMany(Letter, { mappedBy: (letter) => letter.author }) }));

const Letter = defineEntity({
  name: 'HostileLetter',
  fields: {
    id: f.number().autoIncrement(),
    title: f.string().nullable(),
    tenantCode: f.string(),
    body: f.string().nullable(),
    authorId: f.number().nullable(),
  },
})
  .policies([{ must: { tenantCode: $context.tenantCode } }])
  .relations((rel) => ({ author: () => rel.manyToOne(Author, { references: (letter) => letter.authorId }) }));

/** A key hidden with the column that points at it, and a text index reaching past what is shown. */
const Vault = defineEntity({
  name: 'HostileVault',
  fields: { id: f.number().autoIncrement().wire(false), title: f.string(), secret: f.string().wire(false) },
}).indexes((vault, index) => [index([vault.title, vault.secret], { type: 'fulltext' })]);
const Door = defineEntity({
  name: 'HostileDoor',
  fields: { id: f.number().autoIncrement(), vaultId: f.number().wire(false) },
}).relations((rel) => ({ vault: () => rel.manyToOne(Vault, { references: (door) => door.vaultId }) }));

describe('a hostile client', () => {
  const pool = new NodeSqliteQuerierPool(':memory:');
  const api = createApi({ pool, include: [Author, Letter, Vault, Door], contextOf: () => ({ tenantCode: 'mine' }) });
  const findMany = (entity: string, query: object) => api.call({ entity, op: 'findMany', query }, undefined);

  beforeAll(async () => {
    await new Migrator(pool, { entities: [Author, Letter, Door] }).sync({ safe: false });
    await pool.run(sql`CREATE TABLE HostileVault (id INTEGER PRIMARY KEY, title TEXT, secret TEXT)`);
    await pool.insertOne(Door, { vaultId: await pool.insertOne(Vault, { title: 'v', secret: 's' }) });
    await pool.insertOne(Author, { name: 'ana', token: 'secret' });
  });

  afterAll(() => pool.end());

  it.each([
    { $select: { api_token: true } },
    { $select: [] },
    { $select: ['token'] },
    { $select: { id: false, name: false } },
    { $where: { api_token: { $startsWith: 's' } } },
    { $where: { API_TOKEN: 'secret' } },
    { $sort: { api_token: 1 } },
  ])('should be refused a hidden field however it names it: %j', async (query) => {
    await expect(findMany('hostile-author', query)).rejects.toMatchObject({ kind: 'usage', status: 400 });
  });

  it.each([
    { $populate: { author: { $select: { api_token: true } } } },
    { $populate: { author: true }, $sort: { 'author.api_token': 1 } },
    { $populate: { author: true }, $sort: { 'author.token': 1 } },
    { $where: { author: { api_token: 'secret' } } },
  ])('should be refused a hidden field through a relation: %j', async (query) => {
    await expect(findMany('hostile-letter', query)).rejects.toMatchObject({ kind: 'usage', status: 400 });
  });

  it('should not shift the values a policy binds by sending an object as one', async () => {
    const refused = { message: expect.stringContaining('cannot bind an object as a value') };
    await expect(
      findMany('hostile-author', { $populate: { letters: { $where: { title: { $ne: {} } } } } }),
    ).rejects.toMatchObject(refused);
    await expect(
      api.call(
        { entity: 'hostile-letter', op: 'insertOne', payload: { title: {}, tenantCode: 'mine', body: 'theirs' } },
        undefined,
      ),
    ).rejects.toMatchObject(refused);
  });

  it('should be refused a text search that is none', async () => {
    const searched = findMany('hostile-vault', { $where: { $text: null } });
    await expect(searched).rejects.toMatchObject({ kind: 'usage', status: 400 });
  });

  it('should be refused a row by a hidden key, which would tell whether it is there', async () => {
    const asked = api.call({ entity: 'hostile-vault', op: 'findOneById', id: 1 }, undefined);
    await expect(asked).rejects.toMatchObject({ kind: 'security', status: 403 });
  });

  it('should be refused a text search reading a hidden field by default', async () => {
    const searched = findMany('hostile-vault', { $where: { $text: { $value: 's' } } });
    await expect(searched).rejects.toMatchObject({ kind: 'security', status: 403 });
  });

  it('should not read a hidden key off the relation a join reads it for', async () => {
    const doors = await findMany('hostile-door', { $populate: { vault: true } });
    expect(doors).toEqual([{ id: 1, vault: { title: 'v' } }]);
    await expect(findMany('hostile-door', { $populate: { vault: ['title'] } })).rejects.toMatchObject({ status: 400 });
  });

  it('should read what it may, the hidden field left out', async () => {
    await expect(findMany('hostile-author', {})).resolves.toEqual([{ id: 1, name: 'ana' }]);
  });
});
