import { describe, expect, it } from 'vitest';
import { decodeFloat32s, encodeFloat32s, parseVectorLiteral, toSparsevecLiteral } from './vectorLiteral.js';

/**
 * Reading a vector back: pgvector returns text where the field promises `number[]`, and a string still
 * satisfies the compiler. Its two literals share no text, so either is read for what it is.
 */
describe('parseVectorLiteral', () => {
  it('should read a dense literal back as the array that was written', () => {
    expect(parseVectorLiteral('[1,0,2.5]')).toEqual([1, 0, 2.5]);
    expect(parseVectorLiteral('[-1,2e-3]')).toEqual([-1, 0.002]);
    expect(parseVectorLiteral(' [1,0,2] ')).toEqual([1, 0, 2]);
    expect(parseVectorLiteral('[]')).toEqual([]);
  });

  it('should expand a sparse literal to the dense array the field type promises', () => {
    // The exact inverse of toSparsevecLiteral, including the zeros it drops.
    expect(parseVectorLiteral(toSparsevecLiteral([1, 0, 2]))).toEqual([1, 0, 2]);
    expect(parseVectorLiteral('{}/3')).toEqual([0, 0, 0]);
  });

  it('should round-trip whatever the write side produced, in either literal', () => {
    const dense = [0.5, 0, -2, 0, 1];
    expect(parseVectorLiteral(`[${dense.join(',')}]`)).toEqual(dense);
    expect(parseVectorLiteral(toSparsevecLiteral(dense))).toEqual(dense);
  });

  it('should keep out of the way when the text is no vector literal', () => {
    // Returning undefined lets the caller keep the raw value instead of inventing one.
    expect(parseVectorLiteral('not a vector')).toBeUndefined();
    expect(parseVectorLiteral('[1,two]')).toBeUndefined();
    expect(parseVectorLiteral('[1,"a"]')).toBeUndefined(); // valid JSON, but no number
    expect(parseVectorLiteral('[1,,2]')).toBeUndefined(); // a hole is not a zero
    expect(parseVectorLiteral('{1:}/3')).toBeUndefined(); // nor is a missing value
    expect(parseVectorLiteral('{9:1}/3')).toBeUndefined(); // index past the dimension
  });
});

describe('decodeFloat32s', () => {
  const packed = (values: number[]) => new Uint8Array(new Float32Array(values).buffer);

  /** The shortest decimal that reads back to the stored float32, as pgvector prints one. */
  it('should read each float32 as its shortest decimal', () => {
    expect(decodeFloat32s(packed([0.1234567, 3.14159265, 0.5, -2, 0]))).toEqual([0.1234567, 3.1415927, 0.5, -2, 0]);
  });

  it('should read back exactly the float32 each element stored', () => {
    const values = [1e-7, 123456.789, -0.30000001, 16777217, 3.4e38];

    const decoded = decodeFloat32s(packed(values));

    expect(decoded.map(Math.fround)).toEqual(values.map(Math.fround));
  });

  it('should read bytes that start inside a larger buffer', () => {
    const buffer = new Uint8Array(12);
    buffer.set(packed([1.5, -1]), 4);

    expect(decodeFloat32s(buffer.subarray(4))).toEqual([1.5, -1]);
  });
});

describe('encodeFloat32s', () => {
  it('should pack each element as a little-endian float32', () => {
    expect([...encodeFloat32s([1, -2])]).toEqual([0, 0, 128, 63, 0, 0, 0, 192]);
  });

  it('should round-trip through decodeFloat32s', () => {
    expect(decodeFloat32s(encodeFloat32s([0.1234567, 3.1415927, 0.5, -2, 0]))).toEqual([
      0.1234567, 3.1415927, 0.5, -2, 0,
    ]);
  });

  it('should pack an empty vector as no bytes', () => {
    expect(encodeFloat32s([]).byteLength).toBe(0);
  });
});
