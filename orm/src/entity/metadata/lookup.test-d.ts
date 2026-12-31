/**
 * An entity's members are read by its own keys, or through `lookup.ts`: a key only known at run time, a client's among
 * them, does not index the maps. Type-checked by `bun run ts` only.
 */
import type { EntityMeta } from '../../type/index.js';

export function reads(meta: EntityMeta<{ id: number; name: string }>, key: string): void {
  void meta.fields.name;
  // @ts-expect-error: any string, which `findField` or `fieldOf` reads
  void meta.fields[key];
  // @ts-expect-error: any string, which `findRelation` or `relationOf` reads
  void meta.relations[key];
}
