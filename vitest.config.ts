import { transform } from 'esbuild';
import { defineConfig } from 'vitest/config';

/**
 * Transforms TypeScript with esbuild, because Oxc (Vite 8's own transformer) implements no decorators
 * at all: it preserves `@Entity()` verbatim at every target, so the suite would run undecorated code.
 *
 * esbuild rather than SWC for two measured reasons. It is the faster of the two on this repo's 359
 * source files (39 ms against 63 ms), and more importantly it is *conformant*: it prototype-chains a
 * subclass's `context.metadata` to its parent's, matching tsc and the Babel reference implementation,
 * where SWC does not do so in any decorator version. uql deliberately does not depend on that chain
 * (inheritance is resolved through the class prototype chain instead), but the tests should still run
 * on the same semantics as the published `dist`, which tsc builds. Babel was measured too and rejected:
 * 14x slower and it fails outright on 14 of these files.
 */
function esbuildTypeScript() {
  return {
    name: 'uql:esbuild-typescript',
    async transform(code: string, id: string) {
      if (!/\.m?ts$/.test(id) || id.includes('node_modules')) {
        return null;
      }
      const result = await transform(code, {
        loader: 'ts',
        target: 'es2025',
        sourcefile: id,
        sourcemap: true,
        tsconfigRaw: { compilerOptions: { experimentalDecorators: false, useDefineForClassFields: true } },
      });
      return { code: result.code, map: result.map };
    },
  };
}

export default defineConfig({
  oxc: false,
  plugins: [esbuildTypeScript()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    environment: 'node',
    // Vitest 5 defaults this to `true`; bun's runner has no equivalent, and the shared suites run under
    // both. Pinning it keeps one mock semantics, so a suite cannot come to lean on clearing only one does.
    clearMocks: false,
    // The same 10s `bunfig.toml` settled on, and for the same reason: these suites drive the Docker
    // databases, and on a cold CI runner the slowest of them lands on vitest's 5s default rather than
    // past it. One CockroachDB drift check failed at 5007ms while the other two matrix legs passed the
    // same commit, which is a timeout to raise and not a test to annotate. Setup and teardown take
    // `provisioningTimeout` from `test/spec.util.ts` instead.
    testTimeout: 10_000,
    hookTimeout: 10_000,
    include: ['{orm,codemod}/**/*.spec.ts', '{orm,codemod}/**/*.test.ts'],
    // `bun:sql` and `*.bun.test.ts` run only under Bun, which measures them; see `test:bun`.
    exclude: ['orm/src/bunSql/**', '{orm,codemod}/**/*.bun.test.ts'],
    server: {
      // `loadTsDefaultExport` writes generated migrations to a temp dir to prove they run on a real
      // runtime. Externalizing them keeps this run's esbuild transform out of the way, so Node's own
      // type stripping does the work a user's would.
      deps: { external: [/[\\/]uql-ts-[^\\/]*[\\/]/] },
    },
    coverage: {
      provider: 'v8',
      reporter: ['lcov', 'text', 'text-summary'],
      reportsDirectory: 'coverage',
      // A failing run reports too, or Coveralls shows the Bun leg's figure alone.
      reportOnFailure: true,
      include: ['{orm,codemod}/src/**/*.ts'],
      exclude: [
        'orm/src/bunSql/**',
        '{orm,codemod}/src/**/*.spec.ts',
        '{orm,codemod}/src/**/*-spec.ts',
        '{orm,codemod}/src/**/*.test.ts',
        '{orm,codemod}/src/**/*-test.ts',
        '{orm,codemod}/src/**/*.test-d.ts',
        '{orm,codemod}/src/test/**/*.ts',
        '{orm,codemod}/src/**/index.ts',
        'orm/src/turso/local.ts',
        // Argv shims over an exported `run()`, which its own spec covers.
        '{orm,codemod}/src/bin.ts',
        '{orm,codemod}/src/**/*.d.ts',
        '{orm,codemod}/src/type/**/*.ts',
        '{orm,codemod}/src/browser/type/**/*.ts',
        '{orm,codemod}/src/**/types.ts', // Pure type definition files
      ],
      // 100% of what this leg measures. Bun-only code (`bunSql/`, the `bun:sqlite` branch of `sqliteQuerierPool`)
      // runs in the bun leg, which Coveralls merges with this one; the `bun:sqlite` branch is `v8 ignore`d here so
      // each leg reports 100% of what it alone can run.
      thresholds: { 100: true },
    },
    css: false,
  },
});
