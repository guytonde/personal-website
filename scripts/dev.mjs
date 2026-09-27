#!/usr/bin/env node
/**
 * Local development: the site and the API together.
 *
 *   astro dev   → http://localhost:4321   pages, hot reload     ← open this
 *   wrangler dev → http://127.0.0.1:8788   /api/*, Durable Objects, D1, R2
 *
 * Astro proxies /api to wrangler (astro.config.mjs), so the browser sees one
 * origin. Anything that calls the API — the resume, sign-in, the family app,
 * the hub — needs both processes; `astro dev` alone answers /api with
 * ECONNREFUSED.
 *
 * First run also:
 *   - creates .dev.vars with fresh random secrets (never committed)
 *   - applies D1 migrations to the local database
 *   - builds the WebAssembly demo artifact
 *
 * Note: /hub and /family are gated by the Worker. Under `astro dev` the gate
 * does not run, so those pages render without a session and their API calls
 * return 401. Use `npm run dev:edge` to exercise the real gate.
 *
 * Usage: npm run dev
 */

import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
/** Must match wrangler.jsonc → dev.port and API_DEV_ORIGIN in astro.config.mjs. */
const API_PORT = 8788;
const bin = {
  astro: join(root, 'node_modules', 'astro', 'bin', 'astro.mjs'),
  wrangler: join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
};

// Same rule as scripts/build.mjs: invoke node with a script path, never a
// shell, so "C:\Program Files" cannot split the command line.
const runNode = (script, args) =>
  execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit', env: { ...process.env, CI: '1' } });

// ------------------------------------------------------------ port preflight

/*
 * Make sure nothing is already serving the API port.
 *
 * A `wrangler dev` that did not shut down cleanly (terminal closed, a crash,
 * a killed parent) leaves `workerd` running. On Windows a second workerd can
 * bind the same port alongside it, so the new one starts "fine" and requests
 * are then answered — or not answered at all — by the stale one. The symptom
 * is the resume and sign-in timing out with nothing in the logs.
 *
 * Leftovers from *this* project are stopped. Anything else on the port is not
 * ours to kill, so the script stops and says which process it is.
 */

const portInUse = (port) =>
  new Promise((resolvePort) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); resolvePort(true); });
    socket.once('timeout', () => { socket.destroy(); resolvePort(true); });
    socket.once('error', () => resolvePort(false));
  });

/** Processes listening on a port, with their command lines. */
function listenersOn(port) {
  try {
    if (process.platform === 'win32') {
      const script =
        `$ids = (Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess | Sort-Object -Unique; ` +
        `@($ids | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$_"; ` +
        `[pscustomobject]@{ pid = [int]$_; parent = [int]$p.ParentProcessId; cmd = [string]$p.CommandLine } }) | ConvertTo-Json -Compress`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    const pids = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter(Boolean);
    return pids.map((pid) => ({
      pid: Number(pid),
      parent: Number(execFileSync('ps', ['-o', 'ppid=', '-p', pid], { encoding: 'utf8' }).trim()),
      cmd: execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).trim(),
    }));
  } catch {
    return [];
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

async function ensureApiPortFree() {
  if (!(await portInUse(API_PORT))) return;

  const listeners = listenersOn(API_PORT);
  // Compared with forward slashes and case-folded: Windows reports paths with
  // either separator and in whatever case the process was started with.
  const norm = (s) => s.replace(/\\/g, '/').toLowerCase();
  const ours = (l) => norm(l.cmd ?? '').includes(norm(join(root, 'node_modules')));
  const foreign = listeners.filter((l) => !ours(l));

  if (listeners.length === 0 || foreign.length > 0) {
    const who = foreign.map((l) => `  pid ${l.pid}: ${(l.cmd ?? 'unknown').slice(0, 120)}`).join('\n');
    console.error(
      `[dev] Port ${API_PORT} is already in use${who ? ` by:\n${who}` : ' (could not tell by what)'}\n` +
        `[dev] Stop that process and run npm run dev again. The API must own ${API_PORT}; ` +
        'sharing it is what makes requests hang.'
    );
    process.exit(1);
  }

  console.log(`[dev] stopping ${listeners.length} leftover wrangler process(es) from an earlier run on :${API_PORT}`);
  // Kill the wrangler parent too when it is ours, or it respawns workerd.
  for (const l of listeners) {
    const parent = processInfo(l.parent);
    if (parent && ours(parent)) killTree(parent.pid);
    killTree(l.pid);
  }

  for (let i = 0; i < 20 && (await portInUse(API_PORT)); i++) await new Promise((r) => setTimeout(r, 150));
  if (await portInUse(API_PORT)) {
    console.error(`[dev] Port ${API_PORT} is still busy after cleanup. Stop the process holding it and try again.`);
    process.exit(1);
  }
}

/** Command line of a process by pid, or null. */
function processInfo(pid) {
  if (!pid) return null;
  try {
    if (process.platform === 'win32') {
      const cmd = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
        { encoding: 'utf8' }
      ).trim();
      return cmd ? { pid, cmd } : null;
    }
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return cmd ? { pid, cmd } : null;
  } catch {
    return null;
  }
}

await ensureApiPortFree();

// ---------------------------------------------------------------- one-time setup

const devVars = join(root, '.dev.vars');
if (!existsSync(devVars)) {
  const template = readFileSync(join(root, '.dev.vars.example'), 'utf8');
  // Each placeholder gets its own secret; sharing one would couple the
  // session, resume and agent keys for no reason.
  const filled = template.replace(/replace-me-with-32-random-bytes-base64url/g, () =>
    randomBytes(32).toString('base64url')
  );
  writeFileSync(devVars, filled, { mode: 0o600 });
  console.log('[dev] created .dev.vars with fresh local secrets');
}

// wrangler refuses to start if the assets directory is missing. In this mode
// Astro serves the pages, so an empty directory is enough.
mkdirSync(join(root, 'dist'), { recursive: true });

if (!existsSync(join(root, 'public', 'wasm', 'sieve.wasm'))) {
  console.log('[dev] building WebAssembly artifacts');
  runNode(join(root, 'native', 'build.mjs'), []);
}

console.log('[dev] applying local D1 migrations');
try {
  runNode(bin.wrangler, ['d1', 'migrations', 'apply', 'site-db', '--local']);
} catch {
  console.warn('[dev] D1 migrations failed — sign-in and the family app will not work until they apply.');
}

// ---------------------------------------------------------------- processes

const children = [];

function start(name, colour, script, args) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: '1' },
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  const prefix = `\u001b[${colour}m[${name}]\u001b[0m `;
  const relay = (stream, out) => {
    let buffered = '';
    stream.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) out.write(prefix + line + '\n');
    });
  };
  relay(child.stdout, process.stdout);
  relay(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${prefix}exited${code === null ? '' : ` with code ${code}`}`);
    shutdown(code ?? 0);
  });
  children.push(child);
}

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  // wrangler runs workerd as a grandchild; kill the whole tree or it keeps
  // the API port bound after we exit (see ensureApiPortFree above).
  for (const child of children) {
    if (child.exitCode === null && child.pid) killTree(child.pid);
  }
  process.exit(code);
}

// SIGHUP: the terminal window was closed. SIGBREAK: Ctrl+Break on Windows.
// Both used to skip cleanup and leave workerd holding the port.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => shutdown(0));
}

start('api', '35', bin.wrangler, ['dev', '--ip', '127.0.0.1', '--port', String(API_PORT), '--show-interactive-dev-session=false']);
// --ignore-lock keeps Astro in the foreground. Astro 7 otherwise detaches into
// a background daemon when it detects a coding agent, exits 0, and this script
// would read that as "the site stopped" and take the API down with it.
start('site', '36', bin.astro, ['dev', '--ignore-lock']);
