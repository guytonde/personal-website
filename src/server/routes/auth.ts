/**
 * Authentication.
 *
 * Passkeys only. There is no password to phish, reuse, or leak, and no
 * password reset flow — which is the single most commonly abused path into an
 * account. The cost is that account recovery has to be explicit: see the
 * recovery key in docs/ZERO-KNOWLEDGE.md, which is a separate mechanism
 * because it protects data, not login.
 *
 * Registration is not open. The first account to exist becomes the owner; every
 * account after that needs an unexpired invite. A public sign-up form on a
 * personal site is a spam surface with no upside.
 */

import { toBase64Url } from '../../shared/encoding';
import { randomBytes } from '../../shared/webcrypto';
import type { AuthenticationResult, RegistrationResult, SessionScope } from '../../shared/types';
import { HttpError, isUniqueViolation, json, readJson, type Ctx } from '../http';
import {
  beginAuthentication,
  beginRegistration,
  finishAuthentication,
  finishRegistration,
} from '../auth/webauthn';
import {
  clearSessionCookie,
  clientFingerprint,
  createSession,
  requireScope,
  revokeSession,
} from '../session';
import { gatekeeperFor } from '../durable-clients';
import { audit, hashInviteCode } from './vault';

const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{1,30}$/;

/** Sessions get both scopes; the split exists so a future read-only or
 *  hub-only credential can be issued without touching this code. */
const FULL_SCOPES: readonly SessionScope[] = ['hub', 'vault'];

async function limit(ctx: Ctx, name: string, max: number, windowMs: number): Promise<void> {
  const result = await gatekeeperFor(ctx.env, ctx.clientId).consume(name, max, windowMs);
  if (!result.ok) {
    throw new HttpError('rate_limited', 'Too many attempts. Wait and try again.', result.retryAfterSeconds);
  }
}

// ------------------------------------------------------------- registration

export async function registerBegin(ctx: Ctx): Promise<Response> {
  await limit(ctx, 'register', 8, 15 * 60 * 1000);

  const input = await readJson<{ handle?: unknown; displayName?: unknown; invite?: unknown }>(
    ctx.request,
    2048
  );

  const handle = typeof input.handle === 'string' ? input.handle.trim().toLowerCase() : '';
  if (!HANDLE_RE.test(handle)) {
    throw new HttpError('bad_request', 'Handle must be 2-31 characters: letters, digits, dot, dash, underscore.');
  }
  const displayName =
    typeof input.displayName === 'string' && input.displayName.trim().length > 0
      ? input.displayName.trim().slice(0, 64)
      : handle;

  const count = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first<{ n: number }>();
  const isFirstAccount = (count?.n ?? 0) === 0;

  let familyId: string | null = null;
  let inviteId: string | null = null;

  if (!isFirstAccount) {
    if (typeof input.invite !== 'string' || input.invite.length < 8) {
      throw new HttpError('forbidden', 'An invite is required.');
    }
    const invite = await ctx.env.DB.prepare(
      `SELECT id, family_id, expires_at, max_uses, uses, revoked_at
         FROM invites WHERE code_hash = ?`
    )
      .bind(await hashInviteCode(input.invite))
      .first<{
        id: string;
        family_id: string;
        expires_at: number;
        max_uses: number;
        uses: number;
        revoked_at: number | null;
      }>();

    // One generic message for every failure mode, so this endpoint is not an
    // oracle for which invite codes exist.
    if (!invite || invite.revoked_at !== null || invite.expires_at <= Date.now() || invite.uses >= invite.max_uses) {
      throw new HttpError('forbidden', 'That invite is not valid.');
    }
    familyId = invite.family_id;
    inviteId = invite.id;
  }

  const existing = await ctx.env.DB.prepare('SELECT id FROM accounts WHERE handle = ?')
    .bind(handle)
    .first<{ id: string }>();
  if (existing) throw new HttpError('conflict', 'That handle is taken.');

  const accountId = toBase64Url(randomBytes(12));
  const now = Date.now();

  // The account is created before the ceremony completes, because WebAuthn
  // needs a stable user handle to bind the credential to. An account with no
  // credentials cannot sign in, so an abandoned registration is inert.
  try {
    if (isFirstAccount) {
      /*
       * The owner claim is made atomically. Checking "are there any accounts?"
       * and then inserting is a race: two first registrations arriving
       * together would both see zero and both become owner. The WHERE clause
       * makes the database decide, and exactly one insert wins.
       */
      const claimed = await ctx.env.DB.prepare(
        `INSERT INTO accounts (id, handle, display_name, role, created_at)
         SELECT ?, ?, ?, 'owner', ? WHERE NOT EXISTS (SELECT 1 FROM accounts)`
      )
        .bind(accountId, handle, displayName, now)
        .run();
      if (claimed.meta.changes !== 1) {
        throw new HttpError('conflict', 'Someone registered first. Ask them for an invite.');
      }
    } else {
      await ctx.env.DB.batch([
        ctx.env.DB.prepare(
          "INSERT INTO accounts (id, handle, display_name, role, created_at) VALUES (?, ?, ?, 'member', ?)"
        ).bind(accountId, handle, displayName, now),
        ctx.env.DB.prepare(
          "INSERT INTO family_members (family_id, account_id, role, joined_at) VALUES (?, ?, 'member', ?)"
        ).bind(familyId, accountId, now),
        ctx.env.DB.prepare('UPDATE invites SET uses = uses + 1 WHERE id = ?').bind(inviteId),
      ]);
    }
  } catch (error) {
    // Lost the race for this handle between the SELECT above and the insert.
    if (isUniqueViolation(error)) throw new HttpError('conflict', 'That handle is taken.');
    throw error;
  }

  const options = await beginRegistration(ctx.env, { id: accountId, handle, displayName });
  return json(options);
}

export async function registerFinish(ctx: Ctx): Promise<Response> {
  await limit(ctx, 'register-finish', 12, 15 * 60 * 1000);

  const input = await readJson<RegistrationResult>(ctx.request, 16 * 1024);
  const verified = await finishRegistration(ctx.env, input);

  const label =
    typeof input.label === 'string' && input.label.trim().length > 0
      ? input.label.trim().slice(0, 48)
      : 'passkey';

  const transports = Array.isArray(input.transports)
    ? input.transports.filter((t): t is string => typeof t === 'string' && t.length <= 32).slice(0, 8)
    : [];

  try {
    await ctx.env.DB.prepare(
      `INSERT INTO credentials
         (id, account_id, alg, public_key, sign_count, transports, backed_up, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        verified.credentialId,
        verified.accountId,
        verified.alg,
        verified.publicKey,
        verified.signCount,
        JSON.stringify(transports),
        verified.backedUp ? 1 : 0,
        label,
        Date.now()
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError('conflict', 'That passkey is already registered.');
    throw error;
  }

  const session = await createSession(
    ctx.env,
    verified.accountId,
    FULL_SCOPES,
    true,
    await clientFingerprint(ctx.request)
  );

  await audit(ctx, 'credential.register', verified.credentialId, label, verified.accountId);

  return json({ registered: true }, { headers: { 'set-cookie': session.cookie } });
}

// ------------------------------------------------------------ authentication

export async function loginBegin(ctx: Ctx): Promise<Response> {
  await limit(ctx, 'login', 20, 10 * 60 * 1000);

  const input = await readJson<{ handle?: unknown }>(ctx.request, 1024).catch(
    () => ({}) as { handle?: unknown }
  );
  let accountId: string | null = null;

  if (typeof input.handle === 'string' && HANDLE_RE.test(input.handle.trim().toLowerCase())) {
    const row = await ctx.env.DB.prepare('SELECT id FROM accounts WHERE handle = ? AND disabled_at IS NULL')
      .bind(input.handle.trim().toLowerCase())
      .first<{ id: string }>();
    accountId = row?.id ?? null;
    // Deliberately no error when the handle is unknown: the ceremony proceeds
    // with an empty credential list, so an attacker cannot enumerate handles.
  }

  return json(await beginAuthentication(ctx.env, accountId));
}

export async function loginFinish(ctx: Ctx): Promise<Response> {
  await limit(ctx, 'login-finish', 20, 10 * 60 * 1000);

  const input = await readJson<AuthenticationResult>(ctx.request, 16 * 1024);
  const verified = await finishAuthentication(ctx.env, input);

  const account = await ctx.env.DB.prepare(
    'SELECT id, handle, display_name, role, disabled_at FROM accounts WHERE id = ?'
  )
    .bind(verified.accountId)
    .first<{ id: string; handle: string; display_name: string; role: string; disabled_at: number | null }>();

  if (!account || account.disabled_at !== null) {
    throw new HttpError('unauthorized', 'Sign-in failed.');
  }

  await ctx.env.DB.prepare('UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?')
    .bind(verified.newSignCount, Date.now(), verified.credentialId)
    .run();

  if (verified.signCountRegressed) {
    /*
     * The counter went backwards while both values were non-zero, which
     * suggests two copies of a credential that is meant to be unclonable.
     * Recorded rather than enforced: hardware keys occasionally misbehave
     * after a firmware update, and locking someone out of their own location
     * data on a heuristic is the worse error. The event is in the audit log
     * where it can be reviewed.
     */
    await audit(
      ctx,
      'credential.signcount_regression',
      verified.credentialId,
      'signature counter did not increase',
      verified.accountId
    );
  }

  const session = await createSession(
    ctx.env,
    verified.accountId,
    FULL_SCOPES,
    verified.userVerified,
    await clientFingerprint(ctx.request)
  );

  return json(
    {
      handle: account.handle,
      displayName: account.display_name,
      role: account.role,
      expiresAt: session.expiresAt,
    },
    { headers: { 'set-cookie': session.cookie } }
  );
}

export async function logout(ctx: Ctx): Promise<Response> {
  await revokeSession(ctx.env, ctx.request);
  return json({ signedOut: true }, { headers: { 'set-cookie': clearSessionCookie() } });
}

export async function whoami(ctx: Ctx): Promise<Response> {
  if (!ctx.session) return json({ authenticated: false as const });
  return json({
    authenticated: true as const,
    handle: ctx.session.handle,
    displayName: ctx.session.displayName,
    role: ctx.session.role,
    scopes: ctx.session.scopes,
    expiresAt: ctx.session.expiresAt,
  });
}

// ----------------------------------------------------------------- invites

export async function createInvite(ctx: Ctx): Promise<Response> {
  const session = requireScope(ctx.session, 'vault');
  if (session.role !== 'owner') throw new HttpError('forbidden', 'Only the owner can invite.');

  const membership = await ctx.env.DB.prepare(
    'SELECT family_id FROM family_members WHERE account_id = ? AND removed_at IS NULL'
  )
    .bind(session.accountId)
    .first<{ family_id: string }>();
  if (!membership) throw new HttpError('conflict', 'Create a family first.');

  const input = await readJson<{ ttlHours?: unknown; maxUses?: unknown }>(ctx.request, 512).catch(
    () => ({}) as { ttlHours?: unknown; maxUses?: unknown }
  );
  const ttlHours = clampInt(input.ttlHours, 1, 168, 48);
  const maxUses = clampInt(input.maxUses, 1, 10, 1);

  // Shown once. Only its hash is stored, so a database leak does not yield
  // working invites.
  const code = toBase64Url(randomBytes(18));
  const now = Date.now();

  await ctx.env.DB.prepare(
    `INSERT INTO invites (id, family_id, created_by, code_hash, created_at, expires_at, max_uses)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      toBase64Url(randomBytes(9)),
      membership.family_id,
      session.accountId,
      await hashInviteCode(code),
      now,
      now + ttlHours * 3600_000,
      maxUses
    )
    .run();

  return json(
    {
      code,
      expiresAt: now + ttlHours * 3600_000,
      maxUses,
      note: 'Shown once. Send it over a channel you already trust.',
    },
    { status: 201 }
  );
}

/** A bounded integer from client input; anything unusable becomes the fallback. */
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
