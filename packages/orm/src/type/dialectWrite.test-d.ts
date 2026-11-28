/**
 * A dialect's insert and upsert take a write as a caller supplies one, `EntityWrite`: what the entity fills, its
 * generated key included, may be left out, since the dialect fills it. Type-checked by `bun run ts` only.
 */
import { defineEntity, f } from '../entity/index.js';
import type { QueryContext, SqlQueryDialect } from './index.js';

const Tally = defineEntity({
  name: 'Tally',
  fields: { id: f.number().autoIncrement(), label: f.string().unique() },
});

declare const dialect: SqlQueryDialect;
declare const ctx: QueryContext;

export function anInsertLeavesOutTheGeneratedKey() {
  dialect.insert(ctx, Tally, { label: 'a' });
  dialect.insert(ctx, Tally, [{ label: 'a' }, { label: 'b' }]);
}

export function anUpsertLeavesOutTheGeneratedKey() {
  dialect.upsert(ctx, Tally, { $conflict: { label: true } }, { label: 'a' });
  dialect.upsert(ctx, Tally, { $conflict: { label: true } }, [{ label: 'a' }, { label: 'b' }]);
}

export function aWriteStillRefusesAKeyTheEntityLacks() {
  // @ts-expect-error not a field of `Tally`
  dialect.insert(ctx, Tally, { label: 'a', labl: 'typo' });
  // @ts-expect-error not a field of `Tally`
  dialect.upsert(ctx, Tally, { $conflict: { label: true } }, { label: 'a', labl: 'typo' });
}

export function aWriteStillNamesWhatNothingFills() {
  // @ts-expect-error `label` is required: nothing fills it
  dialect.insert(ctx, Tally, {});
  // @ts-expect-error `label` is required: nothing fills it
  dialect.upsert(ctx, Tally, { $conflict: { label: true } }, {});
}
