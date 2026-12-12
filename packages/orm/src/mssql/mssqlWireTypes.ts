import type { RawRow } from '../type/index.js';
import { decodeWideNumber } from '../util/wideNumber.js';

/** The column metadata `tedious` reports beside a recordset, narrowed to the one field read here. */
export type ColumnTypes = Record<string, { readonly type: unknown }>;

/** A row of one recordset as every other engine reads it. */
export type WireRowDecoder = (row: RawRow) => RawRow;

/**
 * How a column of each type `tedious` mistranslates is read: a `BIGINT`, which it returns as text because
 * `type: Number` maps to BIGINT, by `decodeWideNumber`; a `UNIQUEIDENTIFIER`, which SQL Server returns in capitals,
 * lowercased; a `TIME`, which it returns as a `Date` on the epoch, as the text every other engine answers.
 */
const DECODERS = new Map<string, (value: unknown) => unknown>([
  ['BigInt', (value) => (typeof value === 'string' ? decodeWideNumber(value) : value)],
  ['UniqueIdentifier', (value) => (typeof value === 'string' ? value.toLowerCase() : value)],
  ['Time', (value) => (value instanceof Date ? timeOfDay(value) : value)],
]);

/** How each row of a recordset with `columns` decodes, `undefined` where none of its columns needs it. */
export function wireRowDecoder(columns: ColumnTypes | undefined): WireRowDecoder | undefined {
  const decoded = Object.keys(columns ?? {}).flatMap((name) => {
    const decode = DECODERS.get(typeName(columns?.[name]?.type));
    return decode ? [{ name, decode }] : [];
  });
  if (!decoded.length) {
    return undefined;
  }
  return (row) => {
    const values = { ...row };
    for (const { name, decode } of decoded) {
      values[name] = decode(values[name]);
    }
    return values;
  };
}

/** Decodes the columns {@link DECODERS} names, at the wire, which every result crosses. */
export function decodeWireTypes(rows: RawRow[] | undefined, columns: ColumnTypes | undefined): RawRow[] {
  const decode = wireRowDecoder(columns);
  // Without a column to decode, the overwhelmingly common case, an ordinary read copies nothing.
  return rows && decode ? rows.map(decode) : (rows ?? []);
}

/** A time of day read as a `Date` on the epoch, as `HH:mm:ss`, then its milliseconds where it has any. */
function timeOfDay(date: Date): string {
  const text = date.toISOString().slice(11, 23);
  return text.endsWith('.000') ? text.slice(0, 8) : text;
}

/** `tedious` reports a column's type as its factory function, whose `name` is the type's own. */
function typeName(type: unknown): string {
  return typeof type === 'function' ? type.name : '';
}
