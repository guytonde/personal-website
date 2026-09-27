/**
 * Homelab hub.
 *
 * The trust direction here is worth stating plainly: the dashboard trusts the
 * Worker, the Worker trusts nothing. An agent's snapshot is accepted only if
 * it carries a valid Ed25519 signature over a canonical serialisation, by a
 * key enrolled in advance. A stolen session cookie cannot forge metrics, and
 * neither can anything that manages to reach the ingest endpoint.
 */

import { fromBase64Url, toBase64Url, utf8 } from '../../shared/encoding';
import { importPublicKey, randomBytes, sha256, verifyEd25519 } from '../../shared/webcrypto';
import { timingSafeEqual } from '../../shared/encoding';
import type { HomelabView } from '../../shared/types';
import { MAX_SNAPSHOT_CHARS, normaliseSnapshot } from '../../shared/homelab';
import { HttpError, decodeField, json, readJson, type Ctx } from '../http';
import { gatekeeperFor, homelabHubFor } from '../durable-clients';
import { requireScope } from '../session';
import { STALENESS_MS } from '../../../worker/durable/homelab-hub';

interface AgentRow {
  id: string;
  label: string;
  sig_public_key: string;
  revoked_at: number | null;
  last_seen_at: number | null;
}

/**
 * Canonical bytes an agent signs.
 *
 * `JSON.stringify` is not canonical — key order depends on insertion order, so
 * the agent and the Worker can serialise the same object differently and the
 * signature fails for no visible reason. Sorting keys recursively makes the
 * encoding deterministic. Any future native agent must do the same.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

// ------------------------------------------------------------- enrolment

/**
 * Enrol an agent.
 *
 * Authenticated by a bootstrap secret rather than a session, because the agent
 * is a daemon on a NAS with no browser. The secret is single-purpose and is
 * never used again: after enrolment the agent authenticates with its own key.
 */
export async function enrolAgent(ctx: Ctx): Promise<Response> {
  const limitResult = await gatekeeperFor(ctx.env, ctx.clientId).consume('agent-enrol', 5, 60 * 60 * 1000);
  if (!limitResult.ok) {
    throw new HttpError('rate_limited', 'Too many enrolment attempts.', limitResult.retryAfterSeconds);
  }

  const presented = ctx.request.headers.get('x-enrolment-secret') ?? '';
  const expected = ctx.env.AGENT_ENROLLMENT_SECRET ?? '';
  if (expected.length === 0) throw new HttpError('internal', 'Agent enrolment is not configured.');

  // Constant-time, and via a hash so unequal lengths do not short-circuit.
  const [a, b] = await Promise.all([sha256(utf8(presented)), sha256(utf8(expected))]);
  if (!timingSafeEqual(a, b)) throw new HttpError('unauthorized', 'Invalid enrolment secret.');

  const input = await readJson<{ label?: unknown; sigPublicKey?: unknown }>(ctx.request, 2048);
  const keyBytes = decodeField(input.sigPublicKey, 'sigPublicKey', { maxChars: 64, bytes: 32 });
  try {
    await importPublicKey('Ed25519', keyBytes, ['verify']);
  } catch {
    throw new HttpError('bad_request', 'sigPublicKey is not a usable Ed25519 key.');
  }

  const label = typeof input.label === 'string' ? input.label.slice(0, 48) : 'agent';
  const agentId = toBase64Url(randomBytes(9));

  await ctx.env.DB.prepare(
    'INSERT INTO agents (id, label, sig_public_key, enrolled_at) VALUES (?, ?, ?, ?)'
  )
    .bind(agentId, label, input.sigPublicKey as string, Date.now())
    .run();

  return json({ agentId, label }, { status: 201 });
}

async function loadAgent(env: Env, agentId: string): Promise<AgentRow> {
  const row = await env.DB.prepare(
    'SELECT id, label, sig_public_key, revoked_at, last_seen_at FROM agents WHERE id = ?'
  )
    .bind(agentId)
    .first<AgentRow>();

  if (!row || row.revoked_at !== null) throw new HttpError('unauthorized', 'Unknown or revoked agent.');
  return row;
}

async function verifyAgentSignature(
  agent: AgentRow,
  signatureB64: string | null,
  message: string
): Promise<void> {
  if (!signatureB64) throw new HttpError('unauthorized', 'Missing signature.');

  let signature: Uint8Array;
  try {
    signature = fromBase64Url(signatureB64);
  } catch {
    throw new HttpError('bad_request', 'Signature is not valid base64url.');
  }
  if (signature.length !== 64) throw new HttpError('bad_request', 'Signature must be 64 bytes.');

  const key = await importPublicKey('Ed25519', fromBase64Url(agent.sig_public_key), ['verify']);
  if (!(await verifyEd25519(key, signature, utf8(message)))) {
    throw new HttpError('unauthorized', 'Signature verification failed.');
  }
}

// ---------------------------------------------------------------- ingest

/**
 * Accept a signed snapshot over plain HTTP.
 *
 * The WebSocket path is the primary transport; this exists for agents behind
 * networks that break long-lived connections, and for `curl`-based testing.
 */
export async function ingestSnapshot(ctx: Ctx): Promise<Response> {
  const agentId = ctx.request.headers.get('x-agent-id');
  if (!agentId) throw new HttpError('bad_request', 'Missing X-Agent-Id.');

  const agent = await loadAgent(ctx.env, agentId);

  const declared = Number(ctx.request.headers.get('content-length') ?? 0);
  if (declared > MAX_SNAPSHOT_CHARS) throw new HttpError('payload_too_large', 'Snapshot too large.');
  const body = await ctx.request.text();
  if (body.length > MAX_SNAPSHOT_CHARS) throw new HttpError('payload_too_large', 'Snapshot too large.');

  await verifyAgentSignature(agent, ctx.request.headers.get('x-agent-signature'), body);

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new HttpError('bad_request', 'Snapshot is not valid JSON.');
  }

  // Signed is not the same as well formed; see src/shared/homelab.ts.
  const snapshot = normaliseSnapshot(parsed, agentId);
  if (!snapshot) throw new HttpError('bad_request', 'Snapshot is missing required fields.');

  /*
   * Reject stale or future-dated snapshots.
   *
   * Without a freshness window, a captured snapshot could be replayed
   * indefinitely to make a dead host look alive — which is exactly the lie a
   * monitoring dashboard must never tell.
   */
  if (Math.abs(Date.now() - snapshot.capturedAt) > 5 * 60_000) {
    throw new HttpError('bad_request', 'Snapshot timestamp is outside the accepted window.');
  }

  await homelabHubFor(ctx.env, agentId).ingest(snapshot);
  await ctx.env.DB.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
    .bind(Date.now(), agentId)
    .run();

  return json({ accepted: true });
}

/**
 * Upgrade an agent to a WebSocket.
 *
 * The agent proves possession of its key by signing a server-issued nonce, so
 * the handshake cannot be replayed from a captured URL. After the upgrade the
 * connection is the authentication — the socket belongs to that agent.
 */
export async function agentSocket(ctx: Ctx): Promise<Response> {
  if (ctx.request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    throw new HttpError('bad_request', 'Expected a WebSocket upgrade.');
  }

  const agentId = ctx.url.searchParams.get('agent') ?? '';
  const nonce = ctx.url.searchParams.get('nonce') ?? '';
  const signature = ctx.url.searchParams.get('sig');

  if (!agentId || nonce.length < 16) throw new HttpError('bad_request', 'agent and nonce are required.');

  const agent = await loadAgent(ctx.env, agentId);

  // The nonce is spent in the Durable Object, so a captured upgrade URL cannot
  // be reused even within its freshness window.
  const spend = await gatekeeperFor(ctx.env, `agent:${agentId}`).spendSection({
    challengeId: `ws:${nonce}`,
    index: 0,
    sections: 1,
    sequential: false,
    minIntervalMs: 0,
  });
  if (!spend.ok) throw new HttpError('token_replayed', 'That handshake nonce has already been used.');

  await verifyAgentSignature(agent, signature, `ws:${agentId}:${nonce}`);

  return homelabHubFor(ctx.env, agentId).openAgentSocket(agentId);
}

// ----------------------------------------------------------------- reading

export async function hubView(ctx: Ctx): Promise<Response> {
  requireScope(ctx.session, 'hub');

  const rows = await ctx.env.DB.prepare(
    'SELECT id, label, sig_public_key, revoked_at, last_seen_at FROM agents WHERE revoked_at IS NULL ORDER BY label'
  ).all<AgentRow>();

  const agents = await Promise.all(
    (rows.results ?? []).map(async (row) => {
      try {
        const state = await homelabHubFor(ctx.env, row.id).state();
        return {
          agentId: row.id,
          label: row.label,
          online: state.online,
          snapshot: state.snapshot,
          lastSeenAt: state.lastSeenAt ?? row.last_seen_at,
        };
      } catch (error) {
        // One unreachable Durable Object shows as one offline host, rather
        // than taking the whole dashboard down with a 500.
        console.warn('hub.state failed', { agentId: row.id, message: error instanceof Error ? error.message : String(error) });
        return { agentId: row.id, label: row.label, online: false, snapshot: null, lastSeenAt: row.last_seen_at };
      }
    })
  );

  const body: HomelabView = { agents, serverTime: Date.now() };

  return json(body, {
    headers: {
      // Short-lived cache so a dashboard left open on three devices does not
      // multiply Durable Object reads, without ever showing stale-looking data.
      'cache-control': 'private, max-age=5',
      'x-staleness-threshold-ms': String(STALENESS_MS),
    },
  });
}

export async function agentHistory(ctx: Ctx): Promise<Response> {
  requireScope(ctx.session, 'hub');
  const agentId = ctx.params['agentId']!;
  await loadAgent(ctx.env, agentId);
  return json({ agentId, points: await homelabHubFor(ctx.env, agentId).history() });
}
