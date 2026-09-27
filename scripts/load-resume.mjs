#!/usr/bin/env node
/**
 * Load test for the resume: N simulated readers loading it at once.
 *
 * Each reader does what the browser does — fetch a challenge, solve the proof
 * of work for each section, redeem it — and the script reports how many got
 * the whole resume, how long it took, and what failed.
 *
 * All readers come from this machine, so they share one IP address: the
 * worst case for per-client rate limits, and exactly what a room of people on
 * the same campus or office Wi-Fi looks like to the server.
 *
 * The proof of work is solved with node:crypto on a pool of worker threads,
 * so the load generator's own CPU does not stall its requests and inflate the
 * latency it reports.
 *
 *   node scripts/load-resume.mjs                        # 100 readers, local API
 *   node scripts/load-resume.mjs --readers 250 --url https://example.com
 */

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

const args = new Map(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith('--') ? [[a.slice(2), all[i + 1]]] : []))
);
const BASE = (args.get('url') ?? 'http://127.0.0.1:8788').replace(/\/$/, '');
const READERS = Number(args.get('readers') ?? 100);

const b64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** Same preimage as src/shared/pow.ts: seed || ":index:nonce". Runs in a worker thread. */
const SOLVER = `
  const { parentPort } = require('node:worker_threads');
  const { createHash } = require('node:crypto');
  const zeros = (b) => { let n = 0; for (const x of b) { if (x === 0) { n += 8; continue; } return n + Math.clz32(x) - 24; } return n; };
  parentPort.on('message', ({ id, seed, index, difficulty }) => {
    let nonce = Math.floor(Math.random() * 1e9);
    for (;;) {
      const c = (nonce++).toString(36);
      if (zeros(createHash('sha256').update(Buffer.from(seed)).update(':' + index + ':' + c).digest()) >= difficulty) {
        parentPort.postMessage({ id, nonce: c });
        return;
      }
    }
  });`;

const pool = Array.from({ length: Math.max(1, availableParallelism() - 1) }, () => new Worker(SOLVER, { eval: true }));
const waiting = new Map();
let nextJob = 0;
for (const w of pool) w.on('message', ({ id, nonce }) => { waiting.get(id)?.(nonce); waiting.delete(id); });

function solve(seed, index, difficulty) {
  if (difficulty <= 0) return Promise.resolve('0');
  const id = nextJob++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    pool[id % pool.length].postMessage({ id, seed, index, difficulty });
  });
}

/** Server response times, per request, in ms. */
const requestTimes = [];

async function call(path, init) {
  const started = performance.now();
  const response = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', origin: BASE, ...init?.headers },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => null);
  requestTimes.push(performance.now() - started);
  return { status: response.status, body };
}

async function reader() {
  const started = performance.now();
  const challenge = await call('/api/r/c');
  if (!challenge.body?.ok) return { ok: false, stage: 'challenge', status: challenge.status, error: challenge.body?.error };

  const { ticket, seed, difficulty, sections } = challenge.body.data;
  const seedBytes = b64url(seed);

  for (let index = 0; index < sections; index++) {
    const nonce = await solve(seedBytes, index, difficulty);
    const section = await call('/api/r/s', { method: 'POST', body: JSON.stringify({ ticket, nonce, index }) });
    if (!section.body?.ok) {
      return { ok: false, stage: `section ${index}`, status: section.status, error: section.body?.error };
    }
  }
  return { ok: true, ms: performance.now() - started };
}

console.log(`${READERS} readers → ${BASE} (all from one IP)\n`);
const t0 = performance.now();
const results = await Promise.all(
  Array.from({ length: READERS }, () => reader().catch((e) => ({ ok: false, stage: 'network', error: `${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ''}` })))
);
const wall = performance.now() - t0;
for (const w of pool) void w.terminate();

const ok = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
const pct = (list, p) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted.length ? `${Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))])} ms` : '—';
};

console.log(`  full resume:       ${ok.length}/${READERS}`);
console.log(`  requests:          ${requestTimes.length}`);
console.log(`  server latency:    p50 ${pct(requestTimes, 0.5)}   p95 ${pct(requestTimes, 0.95)}   max ${pct(requestTimes, 1)}`);
console.log(`  wall time:         ${Math.round(wall)} ms`);
if (failed.length) {
  const tally = new Map();
  for (const f of failed) {
    const key = `${f.stage}: ${f.status ?? ''} ${f.error ?? ''}`.trim();
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  console.log('  failures:');
  for (const [key, n] of tally) console.log(`    ${n} × ${key}`);
}
process.exit(failed.length ? 1 : 0);
