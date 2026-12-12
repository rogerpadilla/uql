import { describe, expect, it } from 'vitest';
import { decodeWireTypes } from './mssqlWireTypes.js';

/** The shape `tedious` reports: a column's type is its factory function. */
const columnsOf = (types: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(types).map(([name, type]) => [
      name,
      { type: Object.defineProperty(() => 0, 'name', { value: type }) },
    ]),
  );

describe('decodeWireTypes', () => {
  it('should decode a BIGINT to a number and leave every other column alone', () => {
    const rows = [{ id: '9', total: '1.50', n: 3 }];
    const columns = columnsOf({ id: 'BigInt', total: 'Decimal', n: 'Int' });

    expect(decodeWireTypes(rows, columns)).toEqual([{ id: 9, total: '1.50', n: 3 }]);
  });

  /** Past 2^53 a number cannot represent the value, so the exact text the driver gave is kept. */
  it('should keep a value no number can hold', () => {
    const columns = columnsOf({ id: 'BigInt' });

    expect(decodeWireTypes([{ id: '9007199254740991' }], columns)).toEqual([{ id: 9007199254740991 }]);
    expect(decodeWireTypes([{ id: '9007199254740993' }], columns)).toEqual([{ id: '9007199254740993' }]);
  });

  /** SQL Server prints a `UNIQUEIDENTIFIER` in capitals, where every other engine reads a uuid back as written. */
  it('should decode a UNIQUEIDENTIFIER to lowercase', () => {
    const columns = columnsOf({ id: 'UniqueIdentifier', name: 'NVarChar' });

    expect(decodeWireTypes([{ id: '01A188A5-6B08-77E7-B72C-9C470CB429B5', name: 'A' }], columns)).toEqual([
      { id: '01a188a5-6b08-77e7-b72c-9c470cb429b5', name: 'A' },
    ]);
  });

  /** `tedious` reads a `TIME` as a `Date` on the epoch, where every other engine answers its text. */
  it('should decode a TIME to the text every other engine answers', () => {
    const columns = columnsOf({ opens: 'Time' });

    expect(
      decodeWireTypes(
        [{ opens: new Date('1970-01-01T09:30:15.000Z') }, { opens: new Date('1970-01-01T09:30:15.120Z') }],
        columns,
      ),
    ).toEqual([{ opens: '09:30:15' }, { opens: '09:30:15.120' }]);
  });

  it('should return the rows untouched when no column needs decoding', () => {
    const rows = [{ n: 1 }];

    expect(decodeWireTypes(rows, columnsOf({ n: 'Int' }))).toBe(rows);
  });

  it('should answer an empty list for nothing to decode', () => {
    expect(decodeWireTypes(undefined, columnsOf({ id: 'BigInt' }))).toEqual([]);
    expect(decodeWireTypes([{ id: '1' }], undefined)).toEqual([{ id: '1' }]);
  });

  /** The driver's types also allow a type object rather than its factory, which names no type to decode by. */
  it('should leave a column whose type is no factory alone', () => {
    const rows = [{ id: '9' }];

    expect(decodeWireTypes(rows, { id: { type: { name: 'BigInt' } } })).toBe(rows);
  });

  /** A NULL stays NULL, and a value already in the form its type reads as is kept. */
  it('should leave a null and an already-decoded value as they are', () => {
    const columns = columnsOf({ id: 'BigInt', uuid: 'UniqueIdentifier', opens: 'Time' });

    expect(
      decodeWireTypes(
        [
          { id: null, uuid: null, opens: null },
          { id: 7, uuid: 7, opens: '09:30:15' },
        ],
        columns,
      ),
    ).toEqual([
      { id: null, uuid: null, opens: null },
      { id: 7, uuid: 7, opens: '09:30:15' },
    ]);
  });
});
