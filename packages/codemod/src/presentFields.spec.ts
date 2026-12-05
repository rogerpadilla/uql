import { describe, expect, it } from 'vitest';
import { toPresentFields } from './presentFields.js';

const rewrite = (text: string) => toPresentFields('/entities.ts', text);

describe('toPresentFields', () => {
  it('should declare present a column nothing fills, which an insert names', () => {
    expect(rewrite(`class Post { @Field(f.string()) title?: string; }`)).toBe(
      `class Post { @Field(f.string()) title!: string; }`,
    );
    expect(rewrite(`class Post { @Field(f.number().id()) id?: number; }`)).toBe(
      `class Post { @Field(f.number().id()) id!: number; }`,
    );
    expect(rewrite(`class Post { @Field(f.string().id().references(() => User)) id?: string; }`)).toBe(
      `class Post { @Field(f.string().id().references(() => User)) id!: string; }`,
    );
  });

  it('should leave optional what an insert may leave out', () => {
    const text = [
      `class Post {`,
      `  @Field(f.number().autoIncrement()) id?: number;`,
      `  @Field(f.string().id()) code?: string;`,
      `  @Field(f.string().nullable()) title?: string | null;`,
      `  @Field(f.number().default(0)) views?: number;`,
      `  @Field(f.date().onInsert(() => new Date())) at?: Date;`,
      `  @Field(f.number().tenant()) companyId?: number;`,
      `  @Field(f.version()) version?: number;`,
      `  @Field(f.text().eager(false)) body?: string;`,
      `  @Other() note?: string;`,
      `  @Field(shared) other?: string;`,
      `}`,
    ].join('\n');
    expect(rewrite(text)).toBe(text);
  });

  it('should read a column written across lines', () => {
    expect(rewrite(`class Post {\n  @Field(\n    f\n      .string()\n      .unique(),\n  )\n  code?: string;\n}`)).toBe(
      `class Post {\n  @Field(\n    f\n      .string()\n      .unique(),\n  )\n  code!: string;\n}`,
    );
  });
});
