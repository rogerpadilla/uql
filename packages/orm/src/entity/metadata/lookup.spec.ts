import { describe, expect, it } from 'vitest';
import { User } from '../../test/entityMock.js';
import { getMeta } from './definition.js';
import { fieldOf, findField, findMember, findRelation, memberOf, relationOf } from './lookup.js';

const meta = getMeta(User);

describe('a member lookup', () => {
  it('should read a key as the relation, field or path it names', () => {
    expect(findMember(meta, 'company')).toEqual({ kind: 'relation', key: 'company', relation: meta.relations.company });
    expect(findMember(meta, 'name')).toEqual({ kind: 'field', key: 'name', field: meta.fields.name });
    expect(findMember(meta, 'name.first')).toEqual({
      kind: 'path',
      key: 'name',
      field: meta.fields.name,
      path: 'first',
    });
  });

  it.each(['nope', 'nope.first', 'company.name', '.name', '', 'constructor', '__proto__', 'toString'])(
    'should name nothing by %j',
    (key) => {
      expect(findMember(meta, key)).toBeUndefined();
      expect(findField(meta, key)).toBeUndefined();
      expect(findRelation(meta, key)).toBeUndefined();
      expect(() => memberOf(meta, key)).toThrow(`'User' has no field '${key}'`);
      expect(() => fieldOf(meta, key)).toThrow(`'User' has no field '${key}'`);
      expect(() => relationOf(meta, key)).toThrow(`'User' has no relation '${key}'`);
    },
  );
});
