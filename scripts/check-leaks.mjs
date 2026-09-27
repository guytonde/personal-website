#!/usr/bin/env node
/**
 * Build-output leak check.
 *
 * The resume's scraper resistance rests entirely on the content not being in
 * the static build. That is a property nobody can hold in their head across
 * refactors: one careless `import { resume }` in a component, or one switch of
 * `resumePrivacyMode` that gets committed by accident, and the whole design is
 * silently void while every page still looks correct.
 *
 * So it is asserted. The resume module carries a canary string; this script
 * greps `dist/` for it and fails the build if it appears anywhere.
 *
 * It also checks the things that would be embarrassing rather than dangerous:
 * secrets in client bundles, absolute localhost URLs, source maps in
 * production.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const dist = join(root, 'dist');

/** Must match RESUME_CANARY in src/server/data/resume.ts. */
const RESUME_CANARY = 'rsm-canary-8f2a1c6b-do-not-remove';

const RULES = [
  {
    id: 'resume-content',
    // Only a violation in a protected mode; `normal` publishes on purpose.
    appliesWhen: (mode) => mode !== 'normal',
    pattern: RESUME_CANARY,
    message:
      'Resume content reached the build output. In scraper-resistant and high-friction modes ' +
      'src/server/data/resume.ts must be imported only by the Worker. Something now imports it ' +
      'from a page or a component.',
  },
  {
    id: 'private-key',
    appliesWhen: () => true,
    pattern: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    message: 'A private key block is present in the build output.',
  },
  {
    id: 'aws-key',
    appliesWhen: () => true,
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    message: 'What looks like an AWS access key ID is present in the build output.',
  },
  {
    id: 'cloudflare-token',
    appliesWhen: () => true,
    // Wrangler API tokens are 40 chars of base62 preceded by a recognisable name.
    pattern: /CLOUDFLARE_API_TOKEN\s*[:=]\s*["'][A-Za-z0-9_-]{30,}/,
    message: 'A Cloudflare API token appears to be embedded in the build output.',
  },
  {
    id: 'session-secret',
    appliesWhen: () => true,
    pattern: /\b(SESSION_SECRET|RESUME_TOKEN_SECRET|AGENT_ENROLLMENT_SECRET)\s*[:=]\s*["'][^"']{8,}/,
    message: 'A Worker secret name appears with a value attached in the build output.',
  },
  {
    id: 'localhost-url',
    // Only meaningful once a real site URL has been configured. A local build
    // with PUBLIC_SITE_URL unset is supposed to contain localhost URLs, and
    // failing on that would make `npm run build` useless during development.
    appliesWhen: (_mode, ctx) => ctx.isDeployBuild,
    pattern: /https?:\/\/(localhost|127\.0\.0\.1)/,
    message:
      'A localhost URL is baked into a build that has PUBLIC_SITE_URL set. Something is ' +
      'hard-coding a development origin.',
  },
];

const TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.xml', '.txt', '.svg', '.map']);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

export function checkLeaks({
  mode = process.env.RESUME_PRIVACY_MODE ?? 'scraper-resistant',
  siteUrl = process.env.PUBLIC_SITE_URL ?? '',
} = {}) {
  const isDeployBuild =
    siteUrl.length > 0 && !/^https?:\/\/(localhost|127\.0\.0\.1)/.test(siteUrl);

  const ctx = { isDeployBuild, siteUrl };
  const files = walk(dist);
  const failures = [];

  for (const file of files) {
    const extension = file.slice(file.lastIndexOf('.'));
    if (!TEXT_EXTENSIONS.has(extension)) continue;

    // Source maps should not ship at all; flag and skip scanning them.
    if (extension === '.map') {
      failures.push({
        id: 'source-map',
        file: relative(dist, file),
        message: 'A source map is in the build output. It reveals your unminified source.',
      });
      continue;
    }

    const text = readFileSync(file, 'utf8');

    for (const rule of RULES) {
      if (!rule.appliesWhen(mode, ctx)) continue;
      const matched =
        typeof rule.pattern === 'string' ? text.includes(rule.pattern) : rule.pattern.test(text);
      if (matched) {
        failures.push({ id: rule.id, file: relative(dist, file), message: rule.message });
      }
    }
  }

  return { failures, scanned: files.length, mode, isDeployBuild };
}

if (process.argv[1] && import.meta.url.endsWith(relative(process.cwd(), process.argv[1]).split(sep).join('/'))) {
  const { failures, scanned, mode, isDeployBuild } = checkLeaks();

  if (!isDeployBuild) {
    console.log('  ! PUBLIC_SITE_URL is unset or local — skipping the absolute-URL check');
  }

  if (failures.length > 0) {
    console.error(`\nLeak check failed (resumePrivacyMode: ${mode}):\n`);
    for (const failure of failures) {
      console.error(`  ✗ ${failure.file}`);
      console.error(`    ${failure.message}\n`);
    }
    process.exit(1);
  }

  console.log(`  ✓ leak check clean (${scanned} files, mode: ${mode})`);
}
