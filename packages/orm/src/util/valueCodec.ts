import { type FieldOptions, QuerySql, type ValueInstance, type ValueType } from '../type/index.js';
import { decodeDate } from './date.js';
import { fieldFamily, isExactDecimal } from './field.util.js';
import { UqlUsageError } from './uqlError.js';
import { parseBigInt } from './wideNumber.js';

/** A column's own JS value, which a value type converts to and from. */
type ColumnValue = string | number | bigint | Date;

/** A field's {@link ValueType} as `codecOf` resolves it: to the column's own JS value and back. */
export type FieldCodec = {
  to<T>(value: T): T | ColumnValue;
  from(value: unknown): unknown;
};

/** How a column kind takes a value type's text, `undefined` where it is no such value, and prints its own value back. */
type ColumnText = {
  readonly holds: string;
  parse(text: string): ColumnValue | undefined;
  print(value: unknown): string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const INSTANT = /^[+-]?\d{4,6}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const matching = (pattern: RegExp, read: (text: string) => ColumnValue | undefined) => (text: string) =>
  pattern.test(text) ? read(text) : undefined;

/** The `Date` a matched day or instant names, `undefined` where `Date` cannot read it. */
const dateOf = (text: string): Date | undefined => {
  const date = decodeDate(text);
  return date instanceof Date ? date : undefined;
};

const TEXT: ColumnText = { holds: 'text', parse: String, print: String };

const COLUMN_TEXT = {
  day: {
    holds: 'a day, as `Temporal.PlainDate` prints one',
    parse: matching(DAY, dateOf),
    print: (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value)),
  },
  time: { holds: 'a time of day, as `Temporal.PlainTime` prints one', parse: matching(TIME, String), print: String },
  instant: {
    holds: 'an instant naming its offset, as `Temporal.Instant` prints one',
    parse: matching(INSTANT, dateOf),
    print: (value) => (value instanceof Date ? value.toISOString() : String(value)),
  },
  number: {
    holds: 'a number',
    parse: (text) => {
      const number = Number(text);
      return text.trim() && Number.isFinite(number) ? number : undefined;
    },
    print: String,
  },
  bigint: { holds: 'an integer', parse: parseBigInt, print: String },
} as const satisfies Record<string, ColumnText>;

/** The text a column of `field`'s type takes and prints: a `DATE` a bare day, a timestamp its UTC instant. */
function columnText(field: FieldOptions): ColumnText {
  const column = field.columnType ?? field.type;
  switch (fieldFamily(field)) {
    case 'date':
      return column === 'date' ? COLUMN_TEXT.day : column === 'time' ? COLUMN_TEXT.time : COLUMN_TEXT.instant;
    case 'numeric':
      return isExactDecimal(field) ? TEXT : field.type === BigInt ? COLUMN_TEXT.bigint : COLUMN_TEXT.number;
    default:
      return TEXT;
  }
}

/**
 * The codec `field`'s value type resolves to: `to` reads an instance's `toJSON()` text as the column's own value,
 * refusing text the column cannot hold, and `from` prints that value back for the type's `from`. Both pass the rest
 * through, `null` and SQL included, so `to` is idempotent.
 */
export function resolveCodec(of: ValueType, field: FieldOptions): FieldCodec {
  const text = columnText(field);
  return {
    to: (value) => {
      if (!isValueInstance(value)) {
        return value;
      }
      const json = value.toJSON();
      const read = text.parse(json);
      if (read === undefined) {
        throw new UqlUsageError(`'${field.name}' holds ${text.holds}, and its value type printed '${json}'`);
      }
      return read;
    },
    from: (value) => (value == null ? value : of.from(text.print(value))),
  };
}

/** An object printing itself through `toJSON`, but a `Date`, which is a column's own value, and SQL. */
function isValueInstance(value: unknown): value is ValueInstance {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Date) &&
    !(value instanceof QuerySql) &&
    'toJSON' in value &&
    typeof value.toJSON === 'function'
  );
}
