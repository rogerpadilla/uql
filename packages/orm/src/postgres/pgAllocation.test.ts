import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { provisioningTimeout } from '../test/spec.util.js';
import { getKeys } from '../util/object.util.js';

/** KB per call on Node 24, about 4% over what each measures: room for a Node patch, none for a regression. */
const BUDGET_KB = { readMany: 137, readNested: 94, readOne: 32.5, insertMany: 49.5 };

/** `test/pgAllocation.ts` bundled with its decorators lowered, as the tests run it, and run by plain Node. */
async function measured(): Promise<Partial<Record<keyof typeof BUDGET_KB, number>>> {
  const outfile = resolve(import.meta.dirname, '../../node_modules/.cache/uql/pgAllocation.mjs');
  await build({
    entryPoints: [resolve(import.meta.dirname, '../test/pgAllocation.ts')],
    outfile,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'es2025',
    logLevel: 'silent',
  });
  const { stdout } = await promisify(execFile)(process.execPath, [outfile]);
  return JSON.parse(stdout);
}

/**
 * The steps over budget, measured again while any is, at most `attempts` times, each kept at its least: a database
 * other suites keep busy splits a result into more reads, never fewer, so only a regression stays over every time.
 */
async function overBudget(attempts: number): Promise<string[]> {
  const least: Partial<Record<keyof typeof BUDGET_KB, number>> = {};
  let over: (keyof typeof BUDGET_KB)[] = getKeys(BUDGET_KB);
  for (let attempt = 0; attempt < attempts && over.length; attempt++) {
    const kb = await measured();
    for (const step of over) {
      least[step] = Math.min(least[step] ?? Infinity, Number(kb[step]));
    }
    over = over.filter((step) => !(Number(least[step]) < BUDGET_KB[step]));
  }
  return over.map((step) => `${step}: ${least[step]}KB`);
}

it.skipIf(Number(process.versions.node.split('.')[0]) < 24)(
  'should keep each step of a lifecycle within its allocation budget (PostgreSQL)',
  async () => {
    expect(await overBudget(3)).toEqual([]);
  },
  provisioningTimeout,
);
