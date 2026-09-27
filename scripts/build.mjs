#!/usr/bin/env node
/**
 * The build.
 *
 *   1. compile the WebAssembly artifacts
 *   2. run `astro build`
 *   3. generate dist/_headers, pinning inline-script hashes into the CSP
 *   4. fail if anything leaked into the output that should not have
 *   5. fail if any route is over its performance budget
 *
 * Steps 4 and 5 are not advisory. A build that produces a site with the resume
 * in the HTML, or a home page that has quietly grown a JavaScript bundle, is a
 * failed build — because those are the exact regressions that otherwise go
 * unnoticed for months.
 *
 * Usage: npm run build
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');

/**
 * Run a Node script directly.
 *
 * Never with `shell: true`. On Windows that hands the command line back to
 * cmd.exe for re-parsing, and the default interpreter path — which contains a
 * space, as "Program Files" does — splits in half. Invoking the interpreter
 * with an explicit script path sidesteps shells, `.cmd` shims and quoting
 * rules on every platform at once.
 */
function runNode(script, args, label) {
  process.stdout.write(`\n[build] ${label}\n`);
  execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit' });
}

/**
 * The origin the Python sandbox must be allowed to load from, or undefined
 * when Pyodide is self-hosted on this origin. Throws on anything malformed.
 */
function pyodideOriginFrom(path) {
  const { pyodideBaseUrl } = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof pyodideBaseUrl !== 'string' || pyodideBaseUrl.length === 0) {
    throw new Error(`${path}: pyodideBaseUrl is missing`);
  }
  if (pyodideBaseUrl.startsWith('/')) return undefined; // same origin; 'self' covers it
  const url = new URL(pyodideBaseUrl);
  if (url.protocol !== 'https:') throw new Error(`${path}: pyodideBaseUrl must be https:// or a root-relative path`);
  return url.origin;
}

function step(n, total, text) {
  console.log(`\n\u001b[1m[${n}/${total}] ${text}\u001b[0m`);
}

const TOTAL = 5;

try {
  step(1, TOTAL, 'WebAssembly artifacts');
  runNode(join(root, 'native', 'build.mjs'), [], 'native/build.mjs');

  step(2, TOTAL, 'Static site');
  if (!process.env.PUBLIC_SITE_URL) {
    console.warn(
      '\n  PUBLIC_SITE_URL is not set. The build will use http://localhost:8788, and\n' +
        '  the leak check will reject that for a production build. Set it in .env.\n'
    );
  }
  runNode(join(root, 'node_modules', 'astro', 'bin', 'astro.mjs'), ['build'], 'astro build');

  if (!existsSync(join(root, 'dist', 'index.html'))) {
    throw new Error('astro build produced no dist/index.html');
  }

  step(3, TOTAL, 'Security headers');
  const { generateHeaders } = await import('./gen-headers.mjs');
  // Read directly, and never defaulted. This used to import demos.ts inside a
  // `.catch(() => '')`; the import failed on a JSON import attribute, the
  // catch hid it, and the sandbox CSP silently lost the Python runtime's
  // origin, breaking the Python demo in production only.
  const pyodideOrigin = pyodideOriginFrom(join(root, 'src', 'config', 'runtimes.json'));

  const headers = generateHeaders({ pyodideOrigin });
  console.log(`  ✓ dist/_headers (${headers.bytes} bytes, ${headers.scriptHashes.length} inline hash(es))`);
  for (const hash of headers.scriptHashes) console.log(`    ${hash}`);

  step(4, TOTAL, 'Leak check');
  const { checkLeaks } = await import('./check-leaks.mjs');
  const leaks = checkLeaks();
  if (leaks.failures.length > 0) {
    console.error('');
    for (const failure of leaks.failures) {
      console.error(`  ✗ ${failure.file}: ${failure.message}`);
    }
    throw new Error('leak check failed');
  }
  if (!leaks.isDeployBuild) {
    console.log('  ! PUBLIC_SITE_URL is unset or local — absolute-URL check skipped');
  }
  console.log(`  ✓ clean (${leaks.scanned} files, resume mode: ${leaks.mode})`);

  step(5, TOTAL, 'Performance budget');
  const { checkBudget } = await import('./check-budget.mjs');
  const budget = checkBudget();
  if (budget.failures.length > 0) {
    console.error('Performance budget exceeded:\n');
    for (const failure of budget.failures) console.error(`  ✗ ${failure}`);
    console.error('\nMake the page smaller, or raise the budget in src/config/site.ts and say');
    console.error('why in the commit message. Do not raise it silently.\n');
    throw new Error('budget check failed');
  }
  console.log('  ✓ every route is within budget\n');

  console.log('\u001b[32mBuild complete.\u001b[0m Deploy with: npx wrangler deploy\n');
} catch (error) {
  console.error(`\n\u001b[31mBuild failed:\u001b[0m ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
}
