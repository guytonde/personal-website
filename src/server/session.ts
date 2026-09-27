/**
 * Session management.
 *
 * Opaque random tokens, not signed JWT-style cookies. The trade-off is one D1
 * read per authenticated request in exchange for instant revocation — and for
 * a private dashboard with single-digit concurrent users, revocation latency
 * is worth far more than the read.
 *
 * Only SHA-256(token) is stored, so a dump of the `sessions` table yields
 * nothing usable. The cookie is the only place the token itself exists.
 */

import { toBase64Url } from '../shared/encoding';
import { randomBytes, sha256 } from '../shared/webcrypto';
import { utf8 } from '../shared/encoding';
import type { Id, SessionInfo, SessionScope } from '../shared/types';
import { HttpError } from './http';

/**
 * `__Host-` is not decoration. The prefix makes the browser reject the cookie
 * unless it is Secure, Path=/ and has no Domain attribute — which means a
 * subdomain cannot set or overwrite it. Without it, an XSS on any subdomain
 * can fixate a session on the apex.
 */
export const SESSION_COOKIE = '__Host-sid';

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Sliding refresh: only touch the row when it is this stale, to avoid a
 *  write on every request. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export interface SessionRow {
  token_hash: string;
  account_id: string;
  scopes: string;
  user_verified: number;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  revoked_at: number | null;
}

async function hashToken(token: string): Promise<string> {
  return toBase64Url(await sha256(utf8(token)));
}

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'Secure',
    // Lax, not Strict: Strict means arriving from any external link shows a
    // logged-out page until you reload, which trains people to distrust the
    // app. Lax still withholds the cookie from cross-site POSTs, and every
    // state-changing route additionally validates the Origin header.
    'SameSite=Lax',
  ].join('; ');
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export interface CreatedSession {
  readonly token: string;
  readonly cookie: string;
  readonly expiresAt: number;
}

export async function createSession(
  env: Env,
  accountId: string,
  scopes: readonly SessionScope[],
  userVerified: boolean,
  clientHash: string | null
): Promise<CreatedSession> {
  // 256 bits. Long enough that guessing is not a consideration.
  const token = toBase64Url(randomBytes(32));
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO sessions
       (token_hash, account_id, scopes, user_verified, created_at, expires_at, last_seen_at, client_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      await hashToken(token),
      accountId,
      JSON.stringify(scopes),
      userVerified ? 1 : 0,
      now,
      expiresAt,
      now,
      clientHash
    )
    .run();

  return {
    token,
    cookie: sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)),
    expiresAt,
  };
}

interface AccountRow {
  id: string;
  handle: string;
  display_name: string;
  role: string;
  disabled_at: number | null;
}

/**
 * Resolve the session cookie, or null.
 *
 * Returns null rather than throwing for every failure mode — expired, revoked,
 * unknown, disabled account — because the caller decides whether that is a 401
 * or a redirect to the sign-in page, and because distinguishing those cases in
 * the response tells an attacker which tokens once existed.
 */
export async function resolveSession(env: Env, request: Request): Promise<SessionInfo | null> {
  const token = parseCookies(request.headers.get('cookie')).get(SESSION_COOKIE);
  if (!token || token.length < 40 || token.length > 128) return null;

  const tokenHash = await hashToken(token);
  const now = Date.now();

  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.account_id, s.scopes, s.user_verified, s.created_at,
            s.expires_at, s.last_seen_at, s.revoked_at,
            a.handle, a.display_name, a.role, a.disabled_at
       FROM sessions s
       JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = ?`
  )
    .bind(tokenHash)
    .first<SessionRow & AccountRow>();

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (row.expires_at <= now) return null;
  if (row.disabled_at !== null) return null;

  // Sliding activity timestamp, written at most once every few minutes. It
  // feeds the sessions list and nothing else, so a failed write is logged and
  // the request carries on — it must not turn a valid session into a 500.
  if (now - row.last_seen_at > TOUCH_INTERVAL_MS) {
    try {
      await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?')
        .bind(now, tokenHash)
        .run();
    } catch (error) {
      console.warn('session touch failed', { message: error instanceof Error ? error.message : String(error) });
    }
  }

  let scopes: SessionScope[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes);
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is SessionScope => s === 'hub' || s === 'vault');
  } catch {
    scopes = [];
  }

  return {
    accountId: row.account_id as Id,
    handle: row.handle,
    displayName: row.display_name,
    role: row.role === 'owner' ? 'owner' : 'member',
    scopes,
    expiresAt: row.expires_at,
    userVerified: row.user_verified === 1,
  };
}

export async function revokeSession(env: Env, request: Request): Promise<void> {
  const token = parseCookies(request.headers.get('cookie')).get(SESSION_COOKIE);
  if (!token) return;
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?')
    .bind(Date.now(), await hashToken(token))
    .run();
}

/** Sign out everywhere. Used after a credential is removed or a device lost. */
export async function revokeAllSessions(env: Env, accountId: string): Promise<void> {
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), accountId)
    .run();
}

export function requireScope(session: SessionInfo | null, scope: SessionScope): SessionInfo {
  if (!session) throw new HttpError('unauthorized', 'Sign in to continue.');
  if (!session.scopes.includes(scope)) {
    throw new HttpError('forbidden', 'This session is not authorised for that area.');
  }
  return session;
}

/**
 * CSRF defence for state-changing requests.
 *
 * SameSite=Lax already withholds the cookie from cross-site form posts, so
 * this is the second layer. It checks Origin rather than Referer because
 * Origin is sent on all cross-origin requests and carries no path — nothing
 * to leak, nothing to strip.
 */
export function assertSameOrigin(request: Request, env: Env): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;

  const origin = request.headers.get('origin');
  if (!origin) {
    // A same-origin fetch always sends Origin on non-GET. Its absence means
    // something unusual: an old client, or a request crafted outside a browser.
    throw new HttpError('forbidden', 'Missing Origin header.');
  }

  const allowed = new Set([new URL(env.SITE_URL).origin, new URL(request.url).origin]);
  if (!allowed.has(origin)) {
    throw new HttpError('forbidden', 'Cross-origin request rejected.');
  }
}

/** Coarse, non-identifying client fingerprint for the sessions list. */
export async function clientFingerprint(request: Request): Promise<string> {
  const ua = request.headers.get('user-agent') ?? '';
  return toBase64Url(await sha256(utf8(ua))).slice(0, 16);
}
