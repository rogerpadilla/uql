import ts from 'typescript';
import { applyEdits, type Edit } from './edits.js';
import { chainOf, fieldColumn, hasModifier, isNumericColumn } from './syntax.js';

/** Methods after which an insert may leave a column out: something fills it, `null` included. */
const FILLED = ['default', 'onInsert', 'autoIncrement', 'tenant', 'version', 'nullable'];

/** Whether an insert has to name a builder's column: nothing fills it, a read loads it, and it is no text key MongoDB mints. */
function insertNames(column: ts.Expression): boolean {
  const { root, methods } = chainOf(column);
  const has = (name: string) => methods.some((method) => method.name === name);
  const lazy = methods.some(({ name, call }) => name === 'eager' && call.arguments[0]?.getText() === 'false');
  const mintedKey = has('id') && !has('references') && !isNumericColumn(methods);
  return root.getText() === 'f' && !FILLED.some(has) && !lazy && !mintedKey;
}

/** Turns `?` into `!` on each `@Field` an insert cannot leave out, which `@Field` refuses as optional. */
export function toPresentFields(fileName: string, text: string): string {
  if (!text.includes('@Field')) return text;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const edits: Edit[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyDeclaration(node) &&
      node.questionToken &&
      node.type &&
      !hasModifier(node, ts.SyntaxKind.DeclareKeyword)
    ) {
      const column = fieldColumn(node);
      if (column && insertNames(column)) {
        edits.push({ start: node.questionToken.getStart(), end: node.questionToken.getEnd(), text: '!' });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return applyEdits(text, edits);
}
