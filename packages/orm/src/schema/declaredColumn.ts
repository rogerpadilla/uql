import type { Except, FieldMeta, QuerySql } from '../type/index.js';
import { declaresNotNull, fieldFamily, generatedExpression } from '../util/field.util.js';
import { resolveColumnCanonicalType } from './canonicalType.js';
import { schemaDefault } from './sqlExpression.js';
import type { ColumnNode } from './types.js';

/**
 * The column a field's options declare, whether an entity's table or a migration holds it: `compile` renders its SQL.
 */
export function declaredColumn(
  field: FieldMeta,
  { name, compile }: { readonly name: string; readonly compile: (sql: QuerySql) => string },
): Except<ColumnNode, 'table'> {
  const generated = generatedExpression(field);
  return {
    name,
    type: resolveColumnCanonicalType(field),
    nullable: !declaresNotNull(field),
    defaultValue: schemaDefault(field.defaultValue, compile, fieldFamily(field) === 'json'),
    isPrimaryKey: field.isId === true,
    isAutoIncrement: field.autoIncrement === true,
    isUnique: field.unique ?? false,
    // A stamp or a stored aggregate is kept by triggers, so it is a column like any other.
    generatedAs: generated && compile(generated),
    comment: field.comment,
  };
}
