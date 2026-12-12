import type { RawRow } from '../type/index.js';

/**
 * A wide number as a JS number where that number is exact, and as its exact decimal text where it is
 * not - past 2^53, where a number silently rounds. The one rule every driver decodes a BIGINT by, and
 * hydration a numeric column a driver handed back as text: never a wrong number. `type: BigInt` is the
 * declared way to a typed exact integer.
 */
export function decodeWideNumber(value: string | bigint): number | string {
  const decoded = Number(value);
  return Math.abs(decoded) <= Number.MAX_SAFE_INTEGER ? decoded : String(value);
}

/** The `bigint` an integer's text or number spells, `undefined` for what spells none: blank text, a fraction, words. */
export function parseBigInt(value: string | number): bigint | undefined {
  if (typeof value === 'string' && !value.trim()) {
    return undefined;
  }
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

/**
 * {@link decodeWideNumber} over every `bigint` cell of a row, an array's elements included, for the
 * drivers that hand a BIGINT back as one (`bun:sql`, `mariadb`, and every SQLite driver but D1). In
 * place: the row is the driver's fresh object, and a copy per row cost more than the decode it carried.
 * One argument, so it maps rows as is.
 */
export function decodeBigInts(row: RawRow): RawRow {
  return decodeBigIntsExcept(row, () => false);
}

/** {@link decodeBigInts}, keeping the cells `exact` names: what MongoDB reads a `BigInt` field into. */
export function decodeBigIntsExcept(row: RawRow, exact: (key: string) => boolean): RawRow {
  for (const key in row) {
    if (!exact(key)) {
      row[key] = decodeBigIntsIn(row[key]);
    }
  }
  return row;
}

/** `value` with each 64-bit integer in it decoded by {@link decodeWideNumber}, an array's elements included. */
export function decodeBigIntsIn(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return decodeWideNumber(value);
  }
  if (Array.isArray(value)) {
    value.forEach((element, index) => {
      value[index] = decodeBigIntsIn(element);
    });
  }
  return value;
}
