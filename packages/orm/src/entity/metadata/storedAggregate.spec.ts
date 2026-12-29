import { afterAll, describe, expect, it } from 'vitest';
import { $context } from '../../query/contextRefs.js';
import { untypedColumn } from '../../test/spec.util.js';
import { memberRefs, sql } from '../../util/sql.js';
import { Computed, defineView, Entity, f, Field, getMeta, ManyToMany, OneToMany, removeEntity } from '../index.js';

@Entity()
class Note {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) padId?: number | null;
  @Field(f.number()) words!: number;
  @Computed(() =>
    f
      .number()
      .as(sql`1`)
      .stored(),
  )
  readonly computedWords?: number;
}

@Entity({ policies: [{ allow: {}, ops: ['read'] }] })
class Secret {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) padId?: number | null;
}

@Entity({
  filters: { mine: { where: { ownerId: $context.tenantId } }, odd: { where: () => ({ ownerId: 1 }), default: false } },
})
class Owned {
  @Field(f.number().autoIncrement()) id?: number;
  @Field(f.number().nullable()) padId?: number | null;
  @Field(f.number().nullable()) ownerId?: number | null;
}

@Entity()
class Pad {
  @Field(f.number().autoIncrement()) id?: number;
  @OneToMany(() => Note, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] }) notes?: Note[];
  @OneToMany(() => Secret, { references: (pad, secret) => [{ local: pad.id, foreign: secret.padId }] })
  secrets?: Secret[];
  @OneToMany(() => Owned, { references: (pad, owned) => [{ local: pad.id, foreign: owned.padId }] }) owned?: Owned[];
  @Computed((pad) => pad.notes.count().stored()) readonly noteCount?: number;
  @Computed((pad) => pad.notes.sum((note) => note.words).stored()) readonly wordCount?: number;
  @Computed((pad) => pad.notes.count()) readonly liveCount?: number;
}

@Entity()
class Tag {
  @Field(f.number().autoIncrement()) id?: number;
}

const NoteView = defineView({ name: 'NoteView', from: () => Note, find: { $select: { id: true, padId: true } } });

const declared: (abstract new () => object)[] = [Note, Secret, Owned, Pad, Tag, NoteView];
afterAll(() => declared.forEach(removeEntity));

/** Resolves `entity`, which reads its stored aggregates, removing it once the file ends. */
const resolving = (entity: abstract new () => object) => {
  declared.push(entity);
  return () => getMeta(entity);
};

describe('a stored aggregate', () => {
  it('should be a column typed by what it answers, never written, read by default', () => {
    const { fields, readKeys } = getMeta(Pad);
    expect(fields.noteCount).toMatchObject({ name: 'noteCount', type: Number, stored: true });
    expect(fields.wordCount).toMatchObject({ name: 'wordCount', type: Number, stored: true });
    expect(readKeys).toContain('noteCount');
  });

  it('should refuse a page, which only an order picks', () => {
    @Entity()
    class PagedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Note, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] }) notes?: Note[];
      @Computed((pad) => pad.notes.count({ $limit: 5 }).stored()) readonly kept?: number;
    }
    expect(resolving(PagedPad)).toThrow('a page of the related rows is read in order, which no trigger keeps');
  });

  it('should refuse a $where reading SQL, which no trigger can tell holds when the row is written', () => {
    @Entity()
    class SqlPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Note, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] }) notes?: Note[];
      @Computed((pad) => pad.notes.count({ $where: { words: sql`1` } }).stored()) readonly kept?: number;
    }
    expect(resolving(SqlPad)).toThrow('its $where reads past the row');
  });

  it('should refuse rows a policy holds, whose count would show what its reader cannot see', () => {
    @Entity()
    class SecretPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Secret, { references: (pad, secret) => [{ local: pad.id, foreign: secret.padId }] })
      secrets?: Secret[];
      @Computed((pad) => pad.secrets.count().stored()) readonly kept?: number;
    }
    expect(resolving(SecretPad)).toThrow("'Secret' has policies");
  });

  it('should refuse rows a filter holds by the context', () => {
    @Entity()
    class OwnedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Owned, { references: (pad, owned) => [{ local: pad.id, foreign: owned.padId }] })
      owned?: Owned[];
      @Computed((pad) => pad.owned.count().stored()) readonly kept?: number;
    }
    expect(resolving(OwnedPad)).toThrow("'Owned' filters its rows by 'mine'");
  });

  it('should refuse a sum over a column the database writes', () => {
    @Entity()
    class WrittenPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Note, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] }) notes?: Note[];
      @Computed((pad) => pad.notes.sum((note) => note.computedWords).stored()) readonly kept?: number;
    }
    expect(resolving(WrittenPad)).toThrow("'computedWords' is written by the database");
  });

  it('should refuse its own rows, a table no trigger writes on every engine', () => {
    @Entity()
    class Folder {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.references(() => Folder).nullable()) parentId?: number | null;
      @OneToMany(() => Folder, { mappedBy: (folder) => folder.parentId }) children?: Folder[];
      @Computed((folder) => folder.children.count().stored()) readonly kept?: number;
    }
    expect(resolving(Folder)).toThrow('its rows are its own entity');
  });

  it('should refuse an aggregate no write moves by a delta, through its data form', () => {
    @Entity()
    class MaxPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Note, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] }) notes?: Note[];
      @Field(untypedColumn({ computed: memberRefs<{ notes: Note[] }>().notes.max((note) => note.words), stored: true }))
      readonly kept?: number;
    }
    expect(resolving(MaxPad)).toThrow('only a count or a sum moves by what each write changes');
  });

  it("should refuse a $where on the target's own aggregate, which its rows' writes move unseen", () => {
    @Entity()
    class NestedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => Pad, { references: (nested, pad) => [{ local: nested.id, foreign: pad.id }] }) pads?: Pad[];
      @Computed((nested) => nested.pads.count({ $where: { liveCount: { $gt: 0 } } }).stored()) readonly kept?: number;
    }
    expect(resolving(NestedPad)).toThrow('its $where reads past the row');
  });

  it('should refuse a view, on whose rows no trigger fires', () => {
    @Entity()
    class ViewPad {
      @Field(f.number().autoIncrement()) id?: number;
      @OneToMany(() => NoteView, { references: (pad, note) => [{ local: pad.id, foreign: note.padId }] })
      notes?: InstanceType<typeof NoteView>[];
      @Computed((pad) => pad.notes.count().stored()) readonly kept?: number;
    }
    expect(resolving(ViewPad)).toThrow("'NoteView' is a view");
  });

  it("should store a many-to-many's plain count, and refuse one its junction cannot answer", () => {
    @Entity()
    class TaggedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @ManyToMany(() => Tag, { through: () => TaggedPadTag }) tags?: Tag[];
      @Computed((pad) => pad.tags.count({ $where: { id: 1 } }).stored()) readonly kept?: number;
    }
    @Entity()
    class TaggedPadTag {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.references(() => TaggedPad)) padId!: number;
      @Field(f.references(() => Tag)) tagId!: number;
    }
    declared.push(TaggedPadTag);
    expect(resolving(TaggedPad)).toThrow('a many-to-many stores a plain count only');
  });

  // The triggers watch the junction's rows, so they count only the links the subquery filling the column does.
  it("should count a many-to-many's links by its junction's own filters, and refuse a junction with policies", () => {
    @Entity()
    class LinkedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @ManyToMany(() => Tag, { through: () => LinkedPadTag }) tags?: Tag[];
      @Computed((pad) => pad.tags.count().stored()) readonly tagCount?: number;
    }
    @Entity()
    class LinkedPadTag {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.references(() => LinkedPad)) padId!: number;
      @Field(f.references(() => Tag)) tagId!: number;
      @Field(
        f
          .number()
          .nullable()
          .softDelete(() => Date.now()),
      )
      deletedAt?: number | null;
    }
    declared.push(LinkedPadTag);
    expect(resolving(LinkedPad)().storedAggregates?.[0]).toMatchObject({ where: { deletedAt: null } });

    @Entity()
    class GuardedPad {
      @Field(f.number().autoIncrement()) id?: number;
      @ManyToMany(() => Tag, { through: () => GuardedPadTag }) tags?: Tag[];
      @Computed((pad) => pad.tags.count().stored()) readonly tagCount?: number;
    }
    @Entity({ policies: [{ allow: {}, ops: ['read'] }] })
    class GuardedPadTag {
      @Field(f.number().autoIncrement()) id?: number;
      @Field(f.references(() => GuardedPad)) padId!: number;
      @Field(f.references(() => Tag)) tagId!: number;
    }
    declared.push(GuardedPadTag);
    expect(resolving(GuardedPad)).toThrow("'GuardedPadTag' has policies");
  });
});
