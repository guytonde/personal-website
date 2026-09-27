/**
 * Test-only module resolution.
 *
 * The source is written for bundler resolution (Vite and wrangler's esbuild):
 * extensionless relative imports and JSON imports without an attribute. Node's
 * native ESM loader accepts neither, so this hook maps `./foo` to `./foo.ts`
 * and marks `.json` as JSON. It exists so the tests run the real source files
 * unmodified rather than a transpiled copy.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?[jt]s$|\.json$/.test(specifier)) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  if (specifier.endsWith('.json')) {
    return next(specifier, { ...context, importAttributes: { ...context.importAttributes, type: 'json' } });
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.endsWith('.json')) {
    return next(url, { ...context, importAttributes: { ...context.importAttributes, type: 'json' } });
  }
  return next(url, context);
}
