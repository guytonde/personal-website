import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Guards against drift between values that live in two places.
 *
 * The budget check is a plain .mjs script (it runs before any TypeScript
 * tooling is involved), so it cannot import src/config/site.ts. These tests
 * make a mismatch fail CI instead of silently enforcing stale numbers.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

function numberAfter(source: string, key: string): number {
  const match = source.match(new RegExp(`${key}:\\s*([0-9_]+)`));
  assert.ok(match, `${key} not found`);
  return Number(match[1]!.replace(/_/g, ''));
}

test('budget numbers match between site.ts and check-budget.mjs', () => {
  const site = read('../src/config/site.ts');
  const script = read('../scripts/check-budget.mjs');

  for (const key of ['htmlBytes', 'cssBytes', 'jsBytes', 'jsBytesDemoPages', 'blockingRequests']) {
    assert.equal(numberAfter(script, key), numberAfter(site, key), `${key} differs`);
  }
});

test('zero-JS routes match between site.ts and check-budget.mjs', () => {
  const site = read('../src/config/site.ts');
  const script = read('../scripts/check-budget.mjs');
  const extract = (s: string, marker: string): string =>
    s.slice(s.indexOf(marker)).match(/\[([^\]]*)\]/)![1]!.replace(/\s/g, '');

  assert.equal(extract(script, 'ZERO_JS_ROUTES'), extract(site, 'zeroJsRoutes:'));
});

test('the resume canary matches between the data module and the leak check', () => {
  const data = read('../src/server/data/resume.ts');
  const check = read('../scripts/check-leaks.mjs');
  const canary = data.match(/RESUME_CANARY = '([^']+)'/)![1]!;
  assert.ok(check.includes(`'${canary}'`), 'check-leaks.mjs looks for a different canary');
});

test('every private prefix in the Worker is also in run_worker_first', () => {
  // Missing one means the page is served from the asset CDN *before* the
  // auth gate runs — the gate would exist in code and never execute.
  const worker = read('../worker/index.ts');
  const wrangler = read('../wrangler.jsonc');

  const prefixes = worker.match(/PRIVATE_PREFIXES = \[([^\]]*)\]/)![1]!.match(/'[^']+'/g)!;
  const runFirst = wrangler.match(/"run_worker_first":\s*\[([^\]]*)\]/)![1]!;

  for (const quoted of prefixes) {
    const prefix = quoted.slice(1, -1);
    assert.ok(runFirst.includes(`"${prefix}"`), `${prefix} missing from run_worker_first`);
    assert.ok(runFirst.includes(`"${prefix}/*"`), `${prefix}/* missing from run_worker_first`);
  }
  assert.ok(runFirst.includes('"/api/*"'), '/api/* missing from run_worker_first');
});

test('asset trailing-slash handling matches the URLs Astro generates', () => {
  // Astro links pages without a slash but writes dir/index.html. With
  // Cloudflare's default handling every page 307s to "/x/" — an extra round
  // trip on each navigation, and a redirect loop at the sign-in gate.
  const astro = read('../astro.config.mjs');
  const wrangler = read('../wrangler.jsonc');
  assert.match(astro, /trailingSlash:\s*'never'/);
  assert.match(wrangler, /"html_handling":\s*"drop-trailing-slash"/);
});

test('the Worker entry exports only its handler and Durable Object classes', () => {
  // workerd treats every named export of the main module as an entrypoint and
  // refuses to start if one is a plain value. `wrangler deploy --dry-run` does
  // not catch this; only starting the runtime does.
  const worker = read('../worker/index.ts');
  const named = [...worker.matchAll(/^export\s+(?!default)(?:\{([^}]*)\}|(?:const|let|function|class)\s+(\w+))/gm)]
    .flatMap((m) => (m[1] ?? m[2]!).split(',').map((s) => s.trim()).filter(Boolean));
  assert.deepEqual(named.sort(), ['FamilyRoom', 'GateKeeper', 'HomelabHub']);
});

test('canonicalJson is identical in the agent and the Worker', () => {
  // A divergence here makes every agent signature fail with no visible cause.
  const body = (s: string): string =>
    s
      .slice(s.indexOf('function canonicalJson'))
      .split('\n')
      .slice(1, 8)
      .join('\n')
      .replace(/\s+/g, ' ')
      .replace(/ as Record<string, unknown>/g, '');

  assert.equal(body(read('../agent/agent.mjs')), body(read('../src/server/routes/hub.ts')));
});
