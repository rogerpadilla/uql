import { describe, expect, it } from 'vitest';
import { decodeBigInts, decodeWideNumber, parseBigInt } from './wideNumber.js';

describe('decodeWideNumber', () => {
  it('should answer a number wherever one is exact', () => {
    expect(decodeWideNumber('9')).toBe(9);
    expect(decodeWideNumber(9n)).toBe(9);
    expect(decodeWideNumber('12.50')).toBe(12.5);
    expect(decodeWideNumber(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('should answer the exact text past 2^53, where a number would round', () => {
    expect(decodeWideNumber('9007199254740993')).toBe('9007199254740993');
    expect(decodeWideNumber(9007199254740993n)).toBe('9007199254740993');
    expect(decodeWideNumber(-9007199254740993n)).toBe('-9007199254740993');
    expect(decodeWideNumber('12345678901234567890.99')).toBe('12345678901234567890.99');
  });
});

describe('decodeBigInts', () => {
  it('should decode every bigint cell in place, and leave the rest alone', () => {
    const row = { id: 5n, big: 9007199254740993n, name: 'a', total: 3 };

    expect(decodeBigInts(row)).toBe(row);
    expect(row).toEqual({ id: 5, big: '9007199254740993', name: 'a', total: 3 });
  });

  it('should decode every bigint element of an array cell, nested ones too', () => {
    const row = { ids: [1n, 9007199254740993n, null], grid: [[1n], [2n]], names: ['a'] };

    decodeBigInts(row);

    expect(row).toEqual({ ids: [1, '9007199254740993', null], grid: [[1], [2]], names: ['a'] });
  });
});

describe('parseBigInt', () => {
  it('should read an integer past 2^53 exactly, from text or a number', () => {
    expect(parseBigInt('9007199254740993')).toBe(9007199254740993n);
    expect(parseBigInt(-7)).toBe(-7n);
  });

  it('should answer nothing for what spells no integer, blank text included', () => {
    expect(parseBigInt('1.5')).toBeUndefined();
    expect(parseBigInt(1.5)).toBeUndefined();
    expect(parseBigInt('a lot')).toBeUndefined();
    expect(parseBigInt(' ')).toBeUndefined();
  });
});
