import { lowerFirst } from '../../util/string.util.js';

/** Whether `text` can name a property unquoted, in any script: `dueño` can, `first-name` cannot. */
export function isIdentifierName(text: string): boolean {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u.test(text);
}

/** `names`, each one already taken numbered, `fold` saying which two are the same. */
export function uniqueNames(
  names: readonly string[],
  reserved: Iterable<string> = [],
  fold: (name: string) => string = (name) => name,
): string[] {
  const kept = new Set(reserved);
  const taken = new Set<string>();
  return names.map((base) => {
    let name = base;
    for (let n = 2; kept.has(name) || taken.has(fold(name)); n++) {
      name = `${base}${n}`;
    }
    taken.add(fold(name));
    return name;
  });
}

/** A type name per item, off the text `nameOf` gives it: what no identifier holds is dropped, what starts none prefixed. */
export function typeNames<T>(
  items: Iterable<T>,
  nameOf: (item: T) => string,
  reserved?: Iterable<string>,
  fold?: (name: string) => string,
): Map<T, string> {
  const list = [...items];
  const names = uniqueNames(
    list.map((item) => identifier(nameOf(item))),
    reserved,
    fold,
  );
  return new Map(list.map((item, at) => [item, names[at]]));
}

/** {@link typeNames} for classes each in a file of its name: two differ by more than case, and none is `reserved`. */
export function classNames<T>(
  items: Iterable<T>,
  nameOf: (item: T) => string,
  reserved: Iterable<string>,
): Map<T, string> {
  return typeNames(items, nameOf, reserved, (name) => name.normalize().toLowerCase());
}

function identifier(text: string): string {
  const stripped = text.replace(/[^\p{ID_Continue}$\u200C\u200D]/gu, '');
  return isIdentifierName(stripped) ? stripped : `Entity${stripped}`;
}

/** The words no parameter may be called, and the names a generated callback has in scope. */
const RESERVED_PARAMS = new Set(
  (
    'arguments await break case catch class const continue debugger default delete do else enum eval export extends ' +
    'false finally for function if implements import in instanceof interface let new null package private protected ' +
    'public return static super switch this throw true try typeof var void while with yield index sql'
  ).split(' '),
);

/** The callback parameter reading a row of `typeName`: `user` for `User`, `classRow` where the word is taken. */
export function paramName(typeName: string): string {
  const name = lowerFirst(typeName);
  return RESERVED_PARAMS.has(name) ? `${name}Row` : name;
}

/** A property's name as a type or a class declares it: quoted where it is no identifier, as `hero-image` is. */
export function propertyKey(key: string): string {
  return isIdentifierName(key) ? key : JSON.stringify(key);
}

/** Introspected text as one line of a block comment, which it can neither end nor break. */
export function commentLine(text: string): string {
  return text.replace(/\s+/g, ' ').replaceAll('*/', '*\\/');
}

/**
 * A string as single-quoted source. Introspected text is arbitrary - a comment, a default expression or a name can
 * hold a quote, a backslash or a line break - and only escaping each keeps the generated file parsing.
 */
export function quoted(text: string): string {
  return `'${text.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
}

/** `user.email`, or `user['first-name']` for a property name that is no identifier. */
export function memberSource(param: string, property: string): string {
  return isIdentifierName(property) ? `${param}.${property}` : `${param}[${quoted(property)}]`;
}

/**
 * SQL as a template literal binding nothing. A database reprints an expression as arbitrary text, and
 * exactly three sequences can end or interpolate a template, so escaping those is the whole job. Newlines
 * need none, which keeps multi-line SQL readable in the generated file.
 */
export function templateOf(sql: string): string {
  return `\`${sql.replace(/[\\`]|\$\{/g, (char) => `\\${char}`)}\``;
}

/** SQL as a `sql` tagged template. */
export function sqlTag(sql: string): string {
  return `sql${templateOf(sql)}`;
}
