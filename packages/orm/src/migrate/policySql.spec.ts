import { describe, expect, it } from 'vitest';
import { Entity, f, Field, getMeta } from '../entity/index.js';
import { PostgresDialect } from '../postgres/postgresDialect.js';
import { $context } from '../query/contextRefs.js';
import type { PolicySchema, TableNode } from '../schema/types.js';
import { assertDefined } from '../test/index.js';
import type { Type } from '../type/index.js';
import { policyTriggers, renderPolicies } from './policySql.js';
import { reverseDiff } from './schemaChange.js';
import { SqlSchemaGenerator } from './schemaGenerator.js';

const dialect = new PostgresDialect({ policies: 'native' });
const text = () => 'text';

describe('renderPolicies', () => {
  it('should hold a policy whose when lists no value under no context', () => {
    @Entity({ policies: [{ allow: {}, when: { role: [] } }] })
    class Nobody {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const [policy] = renderPolicies(dialect, getMeta(Nobody), text);
    expect(policy!.statements.at(-1)).toContain('USING (false)');
  });

  it("should keep a policy's $or from escaping its when", () => {
    @Entity({
      policies: [{ allow: { $or: [{ ownerId: $context.userId }, { shared: true }] }, when: { role: 'member' } }],
    })
    class Shared {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) ownerId?: string | null;
      @Field(f.boolean().nullable()) shared?: boolean | null;
    }
    const [policy] = renderPolicies(dialect, getMeta(Shared), text);
    expect(policy!.statements.at(-1)).toMatch(
      / USING \(.+ IN \('member'\) AND \("ownerId" = .+ OR "shared" = true\)\) WITH/,
    );
  });

  it('should hold a must to those its when names alone', () => {
    @Entity({ policies: [{ must: { ownerId: $context.userId }, when: { role: 'member' } }] })
    class Ruled {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) ownerId?: string | null;
    }
    const restrictive = renderPolicies(dialect, getMeta(Ruled), text).flatMap(({ statements }) => statements);
    expect(restrictive.join('\n')).toMatch(
      /AS RESTRICTIVE .+ USING \(\(.+ IN \('member'\)\) IS NOT TRUE OR "ownerId" = .+\) WITH/,
    );
  });

  // The bracket would rename a policy that means the same, which a migration would then replace.
  it('should not bracket a predicate its when can only narrow', () => {
    @Entity({ policies: [{ allow: { ownerId: $context.userId, shared: true }, when: { role: 'member' } }] })
    class Owned {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) ownerId?: string | null;
      @Field(f.boolean().nullable()) shared?: boolean | null;
    }
    const [policy] = renderPolicies(dialect, getMeta(Owned), text);
    expect(policy!.statements.at(-1)).toMatch(
      / USING \(.+ IN \('member'\) AND "ownerId" = .+ AND "shared" = true\) WITH/,
    );
  });

  it('should keep one transition from escaping another', () => {
    @Entity({
      policies: [
        {
          must: {
            $and: [
              { $or: [{ $old: { status: 'a' } }, { $new: { status: 'b' } }] },
              { $or: [{ $old: { status: 'c' } }, { $new: { status: 'd' } }] },
            ],
          },
          ops: ['update'],
        },
      ],
    })
    class Moved {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) status?: string | null;
    }
    const [trigger] = new SqlSchemaGenerator(dialect).buildAST([Moved]).getTable('Moved')!.triggers;
    expect(trigger!.statements.join('\n')).toContain(
      `((OLD."status" = 'a' OR NEW."status" = 'b') AND (OLD."status" = 'c' OR NEW."status" = 'd')) IS NOT TRUE`,
    );
  });

  it('should hold a policy whose when names the role key to the database roles it lists, compared exactly', () => {
    @Entity({ policies: [{ allow: {}, when: { role: ['anon', 'authenticated'], userId: 'u1' } }] })
    class Listed {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const roled = new PostgresDialect({ policies: 'native', role: $context.role });

    const [policy] = renderPolicies(roled, getMeta(Listed), text);

    expect(policy!.statements).toEqual([
      expect.stringMatching(
        /^CREATE POLICY "\w+" ON "Listed" AS PERMISSIVE FOR ALL TO PUBLIC USING \(current_user IN \('anon', 'authenticated'\) AND \(SELECT nullif\(current_setting\('uql\.userId', true\), ''\)::text\) IN \('u1'\)\) WITH CHECK/,
      ),
    ]);
  });

  it('should hold a policy whose when lists no database role under no role', () => {
    @Entity({ policies: [{ allow: {}, when: { role: [] } }] })
    class NoRole {
      @Field(f.number().autoIncrement()) id?: number;
    }
    const roled = new PostgresDialect({ policies: 'native', role: $context.role });

    const [policy] = renderPolicies(roled, getMeta(NoRole), text);

    expect(policy!.statements.at(-1)).toMatch(/ TO PUBLIC USING \(false\)/);
  });

  it('should refuse a role bound for policies the database does not hold', () => {
    expect(() => new PostgresDialect({ role: $context.role }).policies).toThrow(
      "a pool's role is a database role its transactions run as, which only policies: 'native' binds",
    );
  });

  it('should hold no USING or WITH CHECK to a transition, which a trigger holds instead', () => {
    @Entity({
      policies: [
        {
          must: { $or: [{ $old: { status: 'draft' } }, { $new: { status: { $ne: 'draft' } } }] },
          ops: ['update'],
          name: 'forward',
        },
      ],
    })
    class Staged {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) status?: string | null;
    }

    expect(renderPolicies(dialect, getMeta(Staged), text)[0]!.statements).toEqual([
      expect.stringMatching(/ AS RESTRICTIVE FOR UPDATE TO PUBLIC USING \(true\) WITH CHECK \(true\)$/),
    ]);
    expect(policyTriggers(dialect, getMeta(Staged), text)).toEqual([
      expect.objectContaining({ on: 'beforeUpdate', name: 'forward_update' }),
    ]);
  });

  it('should hold both rows of a transition to a condition beside either side', () => {
    @Entity({
      policies: [{ must: { $or: [{ status: 'open' }, { $new: { status: 'void' } }] }, ops: ['update'] }],
    })
    class Kept {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) status?: string | null;
    }
    const [trigger] = new SqlSchemaGenerator(dialect).buildAST([Kept]).getTable('Kept')!.triggers;

    expect(trigger!.statements[0]).toContain(
      `((OLD."status" = 'open' AND NEW."status" = 'open') OR NEW."status" = 'void') IS NOT TRUE`,
    );
  });

  it('should refuse a row moving where no transition lets it, only where row-level security holds the role', () => {
    @Entity({
      policies: [
        {
          must: { $or: [{ $old: { status: 'draft' } }, { $new: { status: $context.userId } }] },
          ops: ['update'],
          when: { role: 'editor' },
        },
      ],
    })
    class Owned {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.string().nullable()) status?: string | null;
    }
    const [trigger] = new SqlSchemaGenerator(dialect)
      .buildAST([Owned])
      .getTable('Owned')!
      .triggers.filter((it) => it.name.includes('must_0_update'));

    expect(trigger!.statements[0]).toContain(
      `IF row_security_active('"Owned"') AND (SELECT nullif(current_setting('uql.role', true), '')::text) IN ('editor') AND (OLD."status" = 'draft' OR NEW."status" = (SELECT nullif(current_setting('uql.userId', true), '')::TEXT)) IS NOT TRUE THEN`,
    );
    expect(trigger!.statements[0]).toContain(
      "RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'a row of ''Owned'' moves where its policies do not let it';",
    );
  });

  it('should refuse a context key compared with what is no field', () => {
    const unknownField = { allow: { ghost: { $context: 'userId' } } } as const;
    @Entity({ policies: [unknownField as never] })
    class Haunted {
      @Field(f.number().autoIncrement()) id?: number;
    }
    expect(() => renderPolicies(dialect, getMeta(Haunted), text)).toThrow(
      "a policy of 'Haunted' compares context key 'userId' with no field",
    );
  });
});

describe('policy migrations', () => {
  const generator = new SqlSchemaGenerator(dialect);

  @Entity({
    name: 'Ticket',
    policies: [{ must: { ownerId: { $ne: '' } } }, { allow: { ownerId: $context.userId } }],
  })
  class Ticket {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.string()) ownerId!: string;
    @Field(f.string().nullable()) note?: string | null;
  }

  @Entity({ name: 'Ticket' })
  class OpenTicket {
    @Field(f.number().autoIncrement()) id?: number;
    @Field(f.string()) ownerId!: string;
    @Field(f.string().nullable()) note?: string | null;
  }

  /** `entity`'s table as the database reports it, holding `installed` for policies, row-level security forced with them. */
  const installed = (entity: Type<object>, ...policies: PolicySchema[]) => {
    const table = generator.buildAST([entity]).getTable('Ticket');
    assertDefined(table);
    table.policies.splice(0, table.policies.length, ...policies);
    table.rowSecurity = policies.length ? 'forced' : 'off';
    return table;
  };
  const declared = () => generator.buildAST([Ticket]).getTable('Ticket')!.policies;
  const alter = (entity: Type<object>, table: TableNode) => {
    const diff = generator.diffSchema(entity, table);
    assertDefined(diff);
    return generator.generateAlterTable(diff);
  };

  it('should enable and force row-level security once per table, ahead of its policies', () => {
    const sql = generator.generateCreateSchema([Ticket]);
    expect(sql.filter((statement) => statement.includes('ROW LEVEL SECURITY'))).toEqual([
      'ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
    ]);
    expect(sql.findIndex((it) => it.includes('ENABLE ROW'))).toBeLessThan(
      sql.findIndex((it) => it.startsWith('CREATE POLICY')),
    );
  });

  it('should enable row-level security where a table gets its first policy', () => {
    expect(alter(Ticket, installed(Ticket))).toEqual([
      'ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      ...declared().flatMap((policy) => policy.statements.map((statement) => `${statement};`)),
    ]);
  });

  // Never disabled: a table someone else enabled would be left open. Unforced, its owner reads it again.
  it('should leave row-level security enabled, unforced, where a table loses its last policy', () => {
    expect(alter(OpenTicket, installed(OpenTicket, ...declared()))).toEqual([
      ...declared().map((policy) => `DROP POLICY IF EXISTS "${policy.name}" ON "Ticket";`),
      'ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY;',
    ]);
  });

  it('should force row-level security where the database has it enabled alone under its policies', () => {
    const table = installed(Ticket, ...declared());
    table.rowSecurity = 'enabled';

    expect(alter(Ticket, table)).toEqual(['ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;']);
  });

  it('should leave alone row-level security a table holding no policy of its own has on', () => {
    const table = installed(OpenTicket);
    table.rowSecurity = 'forced';

    expect(generator.diffSchema(OpenTicket, table)).toBeUndefined();
  });

  it.each([
    ['off', 'ALTER TABLE "Ticket" NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY;'],
    ['enabled', 'ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY;'],
  ] as const)('should put row-level security back %s, as a rollback found it', (found, restored) => {
    const table = installed(Ticket);
    table.rowSecurity = found;
    const diff = generator.diffSchema(Ticket, table);
    assertDefined(diff);

    expect(generator.generateAlterTable(reverseDiff(diff))).toEqual([
      ...declared().map((policy) => `DROP POLICY IF EXISTS "${policy.name}" ON "Ticket";`),
      restored,
    ]);
  });

  // Postgres refuses to retype or drop a column a policy reads, so a kept one comes off and goes back on.
  it('should take a kept policy off around a column it reads', () => {
    const table = installed(Ticket, ...declared());
    const ownerId = table.columns.get('ownerId');
    assertDefined(ownerId);
    table.columns.set('ownerId', { ...ownerId, nullable: true });
    const sql = alter(Ticket, table);
    expect(sql[0]).toMatch(/^DROP POLICY IF EXISTS "_uql_Ticket__/);
    expect(sql.at(-1)).toMatch(/^CREATE POLICY/);
  });

  it('should leave a kept policy on around a column it does not read', () => {
    const table = installed(Ticket, ...declared());
    const note = table.columns.get('note');
    assertDefined(note);
    table.columns.set('note', { ...note, nullable: false });
    expect(alter(Ticket, table)).toEqual(['ALTER TABLE "Ticket" ALTER COLUMN "note" DROP NOT NULL;']);
  });
});
