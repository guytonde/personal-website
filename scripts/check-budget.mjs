#!/usr/bin/env node
/**
 * Performance budget enforcement.
 *
 * Exits non-zero when a route exceeds its limit. That is the entire point: a
 * number in a dashboard decays, a failing build does not. Raising a budget
 * means editing src/config/site.ts under a comment explaining what the number
 * is for, and that edit shows up in review.
 *
 * Measured in Brotli-compressed bytes, because that is what a browser actually
 * downloads. Comparing uncompressed sizes flatters text and punishes anything
 * already compact.
 *
 * Also enforced, separately from the byte counts:
 *   - routes listed in `zeroJsRoutes` must load no external script at all
 *   - no page may load a framework runtime
 *   - no page may exceed the render-blocking request limit
 */

import { brotliCompressSync, constants } from 'node:zlib';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const dist = join(root, 'dist');

/** Kept in sync with src/config/site.ts by the test in test/budget.test.ts. */
const BUDGETS = {
  htmlBytes: 14_336,
  cssBytes: 10_240,
  jsBytes: 8_192,
  jsBytesDemoPages: 14_336,
  blockingRequests: 3,
};

const ZERO_JS_ROUTES = ['/', '/about', '/blog'];

/**
 * Substrings that indicate a UI framework runtime reached the browser.
 *
 * This site ships no framework by design. If one of these ever appears, some
 * dependency has pulled it in transitively and the architecture has quietly
 * changed — which is exactly the failure this whole file exists to catch.
 */
const FRAMEWORK_MARKERS = [
  // Distinctive internals, not generic DOM calls. An earlier version of this
  // list matched `createElement(` and flagged the site's own vanilla DOM code,
  // which is the classic way a check like this gets disabled instead of fixed.
  'react-dom',
  'ReactCurrentOwner',
  '__reactContainer',
  'useLayoutEffect',
  '__vue_app__',
  'svelte/internal',
  '$$invalidate',
  '__preactattr_',
  'solid-js/web',
  'ɵɵdefineComponent',
  'jQuery.fn',
];

const brotli = (buffer) =>
  brotliCompressSync(buffer, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
    },
  }).length;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** dist/blog/index.html -> /blog ; dist/index.html -> / */
function routeOf(file) {
  const rel = relative(dist, file).split(sep).join('/');
  const route = `/${rel.replace(/(^|\/)index\.html$/, '')}`.replace(/\/$/, '');
  return route === '' ? '/' : route;
}

/** Only same-origin subresources count; there should be no others. */
function extractRefs(html, attribute, pattern) {
  return [...html.matchAll(pattern)].map((m) => m[1]).filter((href) => href?.startsWith('/'));
}

function analysePage(file) {
  const html = readFileSync(file);
  const text = html.toString('utf8');

  const scripts = extractRefs(text, 'src', /<script[^>]*\bsrc=["']([^"']+)["']/gi);
  const styles = extractRefs(text, 'href', /<link[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["']/gi);

  // A module script is deferred by definition, so it never blocks rendering.
  const blockingScripts = [...text.matchAll(/<script[^>]*\bsrc=["'][^"']+["'][^>]*>/gi)].filter(
    (m) => !/\b(defer|async|type=["']module["'])/i.test(m[0])
  ).length;

  // A page that references a stylesheet or script missing from the build is
  // broken, and its sizes would be under-counted. Recorded and reported as a
  // failure rather than skipped: skipping is how a budget quietly lies.
  const missing = [];
  const sizeOf = (refs) =>
    refs.reduce((total, ref) => {
      const path = join(dist, ref.replace(/^\//, ''));
      if (!existsSync(path)) {
        missing.push(ref);
        return total;
      }
      return total + brotli(readFileSync(path));
    }, 0);

  return {
    route: routeOf(file),
    file,
    html: brotli(html),
    css: sizeOf(styles),
    js: sizeOf(scripts),
    scripts,
    missing,
    blockingRequests: blockingScripts + styles.length,
  };
}

function checkFrameworks(files) {
  const offenders = [];
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const text = readFileSync(file, 'utf8');
    for (const marker of FRAMEWORK_MARKERS) {
      if (text.includes(marker)) {
        offenders.push({ file: relative(dist, file), marker });
      }
    }
  }
  return offenders;
}

function pad(value, width) {
  return String(value).padStart(width);
}

function kb(bytes) {
  return bytes === 0 ? '0' : `${(bytes / 1024).toFixed(1)}K`;
}

export function checkBudget({ quiet = false } = {}) {
  const files = walk(dist);
  const pages = files.filter((f) => f.endsWith('.html')).map(analysePage);
  pages.sort((a, b) => a.route.localeCompare(b.route));

  const failures = [];

  for (const page of pages) {
    const isDemoPage = page.route.startsWith('/projects');
    const jsBudget = isDemoPage ? BUDGETS.jsBytesDemoPages : BUDGETS.jsBytes;

    if (page.html > BUDGETS.htmlBytes) {
      failures.push(`${page.route}: HTML ${kb(page.html)} exceeds ${kb(BUDGETS.htmlBytes)}`);
    }
    if (page.css > BUDGETS.cssBytes) {
      failures.push(`${page.route}: CSS ${kb(page.css)} exceeds ${kb(BUDGETS.cssBytes)}`);
    }
    if (page.js > jsBudget) {
      failures.push(`${page.route}: JS ${kb(page.js)} exceeds ${kb(jsBudget)}`);
    }
    if (page.blockingRequests > BUDGETS.blockingRequests) {
      failures.push(
        `${page.route}: ${page.blockingRequests} render-blocking requests exceeds ${BUDGETS.blockingRequests}`
      );
    }
    for (const ref of page.missing) {
      failures.push(`${page.route}: references ${ref}, which is not in the build`);
    }
    if (ZERO_JS_ROUTES.includes(page.route) && page.scripts.length > 0) {
      failures.push(
        `${page.route} is declared zero-JS but loads ${page.scripts.length} script(s): ${page.scripts.join(', ')}`
      );
    }
  }

  const frameworks = checkFrameworks(files);
  for (const offender of frameworks) {
    failures.push(`${offender.file} contains "${offender.marker}" — a framework runtime reached the browser`);
  }

  if (!quiet) {
    console.log('');
    console.log('  route                              html      css       js   blocking');
    console.log('  ' + '-'.repeat(70));
    for (const page of pages) {
      const isDemoPage = page.route.startsWith('/projects');
      const jsBudget = isDemoPage ? BUDGETS.jsBytesDemoPages : BUDGETS.jsBytes;
      const over =
        page.html > BUDGETS.htmlBytes ||
        page.css > BUDGETS.cssBytes ||
        page.js > jsBudget ||
        page.blockingRequests > BUDGETS.blockingRequests;
      console.log(
        `  ${page.route.padEnd(32)}${pad(kb(page.html), 7)}${pad(kb(page.css), 9)}${pad(kb(page.js), 9)}${pad(page.blockingRequests, 11)}  ${over ? 'OVER' : ''}`
      );
    }
    console.log('  ' + '-'.repeat(70));
    console.log(
      `  budgets (brotli): html ${kb(BUDGETS.htmlBytes)}  css ${kb(BUDGETS.cssBytes)}  ` +
        `js ${kb(BUDGETS.jsBytes)} (${kb(BUDGETS.jsBytesDemoPages)} under /projects)`
    );
    console.log('');
  }

  return { pages, failures };
}

if (process.argv[1] && import.meta.url.endsWith(relative(process.cwd(), process.argv[1]).split(sep).join('/'))) {
  const { failures } = checkBudget();

  if (failures.length > 0) {
    console.error('Performance budget exceeded:\n');
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    console.error('\nEither make the page smaller, or raise the budget in src/config/site.ts');
    console.error('and say why in the commit message. Do not raise it silently.\n');
    process.exit(1);
  }

  console.log('  ✓ every route is within budget\n');
}
