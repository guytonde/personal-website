#!/usr/bin/env node
/**
 * Homelab agent.
 *
 * Runs on a machine inside your network and pushes signed metric snapshots
 * out to the site. Zero npm dependencies — everything here is Node standard
 * library, so there is no supply chain to audit on a box that can see your
 * whole LAN.
 *
 * Direction of travel
 * -------------------
 * Outbound only. This process opens connections; it never accepts one. There
 * is no listening socket, no forwarded port, and no firewall rule to add.
 * Nothing on the internet can reach this machine because of this agent, which
 * is the entire reason the architecture is shaped this way.
 *
 * Authentication
 * --------------
 * An Ed25519 key pair generated on first run and stored with 0600 permissions.
 * The public half is registered once, using the one-time enrolment secret; the
 * private half never leaves this machine. Every snapshot carries a signature
 * over a canonical serialisation, verified at the edge. A stolen session
 * cookie can read the dashboard but cannot forge what appears on it.
 *
 * Usage:
 *   node agent/agent.mjs enrol      # once, with AGENT_ENROLLMENT_SECRET set
 *   node agent/agent.mjs run        # the long-running mode
 *
 * See agent/README.md for the systemd unit and the container variant.
 */

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// ----------------------------------------------------------------- config

const CONFIG = {
  /** Base URL of the site, e.g. https://example.com */
  endpoint: process.env.HUB_ENDPOINT ?? 'http://127.0.0.1:8788',
  /** Where the key pair and agent id live. */
  statePath: resolve(process.env.HUB_STATE ?? join(process.cwd(), '.agent-state.json')),
  /** Seconds between snapshots. The dashboard marks an agent stale at 90s. */
  intervalSeconds: parseInterval(process.env.HUB_INTERVAL),
  label: process.env.HUB_LABEL ?? hostname(),
  /** Docker's socket. Set to an empty string to skip container collection. */
  dockerSocket: process.env.HUB_DOCKER_SOCKET ?? '/var/run/docker.sock',
  /** Filesystems to report, comma separated. */
  mounts: (process.env.HUB_MOUNTS ?? '/').split(',').map((m) => m.trim()).filter(Boolean),
  /**
   * HTTP health checks, as `name=url` pairs.
   * Example: HUB_SERVICES="grafana=http://grafana.lan/api/health,dns=http://dns.lan"
   */
  services: (process.env.HUB_SERVICES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf('=');
      return { name: eq > 0 ? entry.slice(0, eq).trim() : '', url: entry.slice(eq + 1).trim() };
    }),
};

/**
 * HUB_INTERVAL, validated.
 *
 * `Number('abc')` is NaN, and `setInterval(fn, NaN)` fires about every
 * millisecond: a typo in a systemd unit would turn the agent into a flood
 * against your own site. Bad values fail at startup instead.
 */
function parseInterval(raw) {
  if (raw === undefined || raw === '') return 30;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 5 || n > 3600) {
    fatal(`HUB_INTERVAL must be a number of seconds between 5 and 3600 (got "${raw}").`);
  }
  return n;
}

/** Everything that can be checked before the first network call. */
function validateConfig() {
  let endpoint;
  try {
    endpoint = new URL(CONFIG.endpoint);
  } catch {
    fatal(`HUB_ENDPOINT is not a valid URL (got "${CONFIG.endpoint}").`);
  }
  if (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
    fatal('HUB_ENDPOINT must use https:// (plain http is only accepted for localhost).');
  }
  for (const service of CONFIG.services) {
    let ok = service.name.length > 0;
    try {
      new URL(service.url);
    } catch {
      ok = false;
    }
    if (!ok) fatal(`HUB_SERVICES entries must look like name=url (problem with "${service.name}=${service.url}").`);
  }
}

/** Print a one-line reason and exit, instead of a stack trace. */
function fatal(message) {
  console.error(`[agent] ${message}`);
  process.exit(1);
}

// ------------------------------------------------------------------ state

function loadState() {
  if (!existsSync(CONFIG.statePath)) return null;
  try {
    return JSON.parse(readFileSync(CONFIG.statePath, 'utf8'));
  } catch (error) {
    // Treating a corrupt or unreadable key file as "not enrolled" would lead
    // straight to generating a new identity over the old one.
    fatal(`Cannot read ${CONFIG.statePath}: ${error.message}. Fix or remove it.`);
  }
}

function saveState(state) {
  mkdirSync(dirname(CONFIG.statePath), { recursive: true });
  // 0600: this file holds the private key that authenticates as this agent.
  writeFileSync(CONFIG.statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function createIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');

  // Raw 32-byte public key: the SPKI DER for Ed25519 is a fixed 12-byte
  // prefix followed by the key, so the tail is exactly the raw bytes.
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const raw = spki.subarray(spki.length - 32);

  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyB64: base64url(raw),
  };
}

const base64url = (buffer) =>
  Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Canonical JSON: keys sorted recursively.
 *
 * `JSON.stringify` orders keys by insertion, so the agent and the Worker can
 * serialise the same object differently and the signature fails for no visible
 * reason. This must stay byte-identical to `canonicalJson` in
 * src/server/routes/hub.ts.
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Per request. Comfortably under the shortest allowed push interval. */
const REQUEST_TIMEOUT_MS = 15_000;

function signBody(state, body) {
  // `null` algorithm: Ed25519 signs the message directly, without a separate
  // pre-hash. Passing a hash name here would produce a signature the Worker
  // cannot verify.
  return base64url(cryptoSign(null, Buffer.from(body, 'utf8'), state.privateKeyPem));
}

// ------------------------------------------------------------- collectors

/**
 * CPU usage from /proc/stat.
 *
 * A single read gives cumulative jiffies since boot, which is a useless
 * average over the machine's whole uptime. Two reads a moment apart give the
 * usage over that interval, which is what anyone means by "CPU usage".
 */
let previousCpu = null;

function readCpu() {
  try {
    const line = readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const values = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = values[3] + (values[4] ?? 0);
    const total = values.reduce((a, b) => a + b, 0);

    const current = { idle, total };
    if (!previousCpu) {
      previousCpu = current;
      return 0;
    }

    const idleDelta = current.idle - previousCpu.idle;
    const totalDelta = current.total - previousCpu.total;
    previousCpu = current;

    return totalDelta > 0 ? Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) : 0;
  } catch {
    return 0;
  }
}

function readMemory() {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    const field = (name) => {
      const match = text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'));
      return match ? Number(match[1]) * 1024 : 0;
    };
    const total = field('MemTotal');
    // MemAvailable, not MemFree: free memory excludes reclaimable page cache,
    // so on any healthy Linux box it reads as "almost none left" and panics
    // whoever is looking at the dashboard.
    const available = field('MemAvailable');
    return {
      memTotalBytes: total,
      memUsedBytes: Math.max(0, total - available),
      swapUsedBytes: Math.max(0, field('SwapTotal') - field('SwapFree')),
    };
  } catch {
    return { memTotalBytes: 0, memUsedBytes: 0 };
  }
}

function readLoad() {
  try {
    const parts = readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
  } catch {
    return undefined;
  }
}

function readUptime() {
  try {
    return Math.floor(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
  } catch {
    return 0;
  }
}

function readTemperature() {
  for (const path of [
    '/sys/class/thermal/thermal_zone0/temp',
    '/sys/class/hwmon/hwmon0/temp1_input',
  ]) {
    try {
      const millidegrees = Number(readFileSync(path, 'utf8').trim());
      if (Number.isFinite(millidegrees) && millidegrees > 0) return millidegrees / 1000;
    } catch {
      // Not every machine exposes one.
    }
  }
  return undefined;
}

function readFilesystems() {
  const out = [];
  for (const mount of CONFIG.mounts) {
    try {
      const stats = statfsSync(mount);
      const total = stats.blocks * stats.bsize;
      // `bavail`, not `bfree`: the difference is the root-reserved blocks,
      // which a non-root process cannot actually use.
      const free = stats.bavail * stats.bsize;
      out.push({ mount, totalBytes: total, usedBytes: Math.max(0, total - free) });
    } catch {
      // Unmounted or permission denied; omit rather than report zeroes.
    }
  }
  return out;
}

/**
 * Container list, read from the Docker socket.
 *
 * Over the unix socket directly rather than shelling out to `docker`: no
 * subprocess, no PATH assumptions, and no output parsing.
 */
function readContainers() {
  if (!CONFIG.dockerSocket || !existsSync(CONFIG.dockerSocket)) return Promise.resolve([]);

  return new Promise((resolve) => {
    const req = httpRequest(
      {
        socketPath: CONFIG.dockerSocket,
        path: '/v1.43/containers/json?all=true',
        method: 'GET',
        timeout: 4000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          // A machine with hundreds of containers should not be able to make
          // this agent allocate without bound.
          if (body.length > 2 * 1024 * 1024) req.destroy();
        });
        res.on('end', () => {
          try {
            const containers = JSON.parse(body);
            resolve(
              containers.map((c) => ({
                name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
                image: c.Image,
                state: c.State === 'running' ? 'up' : c.State === 'restarting' ? 'degraded' : 'down',
                status: c.Status ?? c.State,
              }))
            );
          } catch {
            resolve([]);
          }
        });
      }
    );

    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
    req.end();
  });
}

async function probeServices() {
  return Promise.all(
    CONFIG.services.map(async ({ name, url }) => {
      const started = Date.now();
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
        // Only the status matters. Releasing the body frees the connection
        // now rather than whenever the garbage collector gets to it.
        await response.body?.cancel().catch(() => undefined);

        return {
          name,
          state: response.status < 500 ? 'up' : 'degraded',
          latencyMs: Date.now() - started,
          detail: `HTTP ${response.status}`,
        };
      } catch (error) {
        return {
          name,
          state: 'down',
          latencyMs: Date.now() - started,
          detail: error instanceof Error ? error.message.slice(0, 80) : 'unreachable',
        };
      }
    })
  );
}

async function collect(agentId) {
  const [containers, services] = await Promise.all([readContainers(), probeServices()]);
  const memory = readMemory();

  return {
    agentId,
    capturedAt: Date.now(),
    host: {
      cpuPct: Math.round(readCpu() * 10) / 10,
      ...memory,
      loadAvg: readLoad(),
      uptimeSec: readUptime(),
      tempC: readTemperature(),
    },
    filesystems: readFilesystems(),
    containers,
    services,
    network: { hostname: hostname() },
    facts: {
      agent: 'node/stdlib',
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      interval: `${CONFIG.intervalSeconds}s`,
    },
  };
}

// ---------------------------------------------------------------- commands

async function enrol() {
  const secret = process.env.AGENT_ENROLLMENT_SECRET;
  if (!secret) {
    console.error('AGENT_ENROLLMENT_SECRET is not set. It must match the Worker secret.');
    process.exit(1);
  }

  const existing = loadState();
  if (existing?.agentId) {
    console.log(`Already enrolled as ${existing.agentId}. Delete ${CONFIG.statePath} to re-enrol.`);
    return;
  }

  // Reuse the key from an earlier attempt that never finished enrolling;
  // otherwise make one and put it on disk *before* registering it. If the
  // write is going to fail (permissions, read-only filesystem), it fails here,
  // before the server knows about a key this machine could not keep.
  const identity =
    existing?.pending && existing.privateKeyPem && existing.publicKeyB64
      ? { privateKeyPem: existing.privateKeyPem, publicKeyB64: existing.publicKeyB64 }
      : createIdentity();
  try {
    saveState({ pending: true, ...identity, label: CONFIG.label });
  } catch (error) {
    fatal(`Cannot write ${CONFIG.statePath}: ${error.message}. Set HUB_STATE to a writable path.`);
  }

  const response = await fetch(`${CONFIG.endpoint}/api/hub/agents`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-enrolment-secret': secret,
      // The Worker checks Origin on every state-changing request; a daemon has
      // to assert its own.
      origin: new URL(CONFIG.endpoint).origin,
    },
    body: JSON.stringify({ label: CONFIG.label, sigPublicKey: identity.publicKeyB64 }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    console.error(`Enrolment failed: ${payload?.message ?? `HTTP ${response.status}`}`);
    process.exit(1);
  }

  saveState({
    agentId: payload.data.agentId,
    label: CONFIG.label,
    privateKeyPem: identity.privateKeyPem,
    publicKeyB64: identity.publicKeyB64,
    enrolledAt: new Date().toISOString(),
  });

  console.log(`Enrolled as ${payload.data.agentId}`);
  console.log(`Key stored in ${CONFIG.statePath} (mode 0600)`);
  console.log('');
  console.log('Now rotate AGENT_ENROLLMENT_SECRET — it is single-purpose and no longer needed:');
  console.log('  npx wrangler secret put AGENT_ENROLLMENT_SECRET');
}

async function pushOnce(state) {
  const snapshot = await collect(state.agentId);
  const body = canonicalJson(snapshot);

  const response = await fetch(`${CONFIG.endpoint}/api/hub/ingest`, {
    // Without a timeout, a connection that stalls mid-request hangs this
    // push forever while the interval keeps starting new ones on top of it.
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agent-id': state.agentId,
      'x-agent-signature': signBody(state, body),
      origin: new URL(CONFIG.endpoint).origin,
    },
    body,
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message ?? `HTTP ${response.status}`);
  }
}

async function run() {
  const state = loadState();
  if (!state?.agentId) {
    console.error(`Not enrolled. Run: node ${process.argv[1]} enrol`);
    process.exit(1);
  }

  console.log(`[agent] ${state.agentId} -> ${CONFIG.endpoint} every ${CONFIG.intervalSeconds}s`);

  // Prime the CPU sampler so the first published reading is an interval
  // average rather than an uptime average.
  readCpu();

  let consecutiveFailures = 0;
  let inFlight = false;

  const tick = async () => {
    // Belt and braces with the request timeout: never two pushes at once.
    if (inFlight) return;
    inFlight = true;
    try {
      await pushOnce(state);
      if (consecutiveFailures > 0) {
        console.log(`[agent] recovered after ${consecutiveFailures} failure(s)`);
        consecutiveFailures = 0;
      }
    } catch (error) {
      consecutiveFailures++;
      // Log the first few, then go quiet. An agent that cannot reach the
      // endpoint for a week should not fill the journal with identical lines.
      if (consecutiveFailures <= 3 || consecutiveFailures % 20 === 0) {
        console.error(`[agent] push failed (${consecutiveFailures}): ${describe(error)}`);
      }
    } finally {
      inFlight = false;
    }
  };

  await tick();

  const interval = setInterval(() => void tick(), CONFIG.intervalSeconds * 1000);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      clearInterval(interval);
      console.log('\n[agent] stopped');
      process.exit(0);
    });
  }
}

function fingerprint() {
  const state = loadState();
  if (!state) {
    console.log('Not enrolled.');
    return;
  }
  const digest = createHash('sha256').update(state.publicKeyB64).digest('hex');
  console.log(`agent id    : ${state.agentId}`);
  console.log(`label       : ${state.label}`);
  console.log(`public key  : ${state.publicKeyB64}`);
  console.log(`fingerprint : ${digest.slice(0, 32)}`);
  console.log(`enrolled    : ${state.enrolledAt}`);
}

/** A readable reason for a failure, including the cause fetch hides. */
function describe(error) {
  if (error?.name === 'TimeoutError') return 'request timed out';
  const cause = error?.cause?.code ?? error?.cause?.message;
  return cause ? `${error.message} (${cause})` : String(error?.message ?? error);
}

// Last line of defence. Anything reaching these is a bug in this file; a
// daemon should say so and exit non-zero so systemd restarts it cleanly,
// rather than keep running in an unknown state.
process.on('unhandledRejection', (error) => fatal(`unexpected error: ${describe(error)}`));
process.on('uncaughtException', (error) => fatal(`unexpected error: ${describe(error)}`));

const command = process.argv[2] ?? 'run';
if (!['info', 'dump'].includes(command)) validateConfig();

try {
  switch (command) {
  case 'enrol':
  case 'enroll':
    await enrol();
    break;
  case 'run':
    await run();
    break;
  case 'once': {
    const state = loadState();
    if (!state) {
      console.error('Not enrolled.');
      process.exit(1);
    }
    readCpu();
    await new Promise((r) => setTimeout(r, 300));
    await pushOnce(state);
    console.log('[agent] one snapshot sent');
    break;
  }
  case 'info':
    fingerprint();
    break;
  case 'dump': {
    // Print what would be sent, without sending it. Useful for checking what
    // the dashboard is about to learn about this machine.
    readCpu();
    await new Promise((r) => setTimeout(r, 300));
    console.log(JSON.stringify(await collect('(dry-run)'), null, 2));
    break;
  }
  default:
    console.error(`Unknown command: ${command}`);
    console.error('Usage: agent.mjs [enrol|run|once|info|dump]');
    process.exit(1);
  }
} catch (error) {
  fatal(`${command} failed: ${describe(error)}`);
}
