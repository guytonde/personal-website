/**
 * Resume delivery.
 *
 * Two endpoints, deliberately terse paths so they do not advertise themselves
 * in a crawl of the JavaScript bundle:
 *
 *   GET  /api/r/c    issue a challenge
 *   POST /api/r/s    exchange a solved challenge for one encrypted section
 *
 * There is no endpoint that returns the whole resume, in any format. Getting
 * all of it costs one challenge plus N proofs of work, each rate limited and
 * each single-use.
 *
 * The honest limit, repeated here so nobody reading only this file misses it:
 * a real browser renders this resume, therefore a headless browser can too.
 * See docs/RESUME-PRIVACY.md.
 */

import { fromBase64Url, timingSafeEqual, toBase64Url, utf8 } from '../../shared/encoding';
import { POW_DIFFICULTY, deriveSectionKey, verifyPow } from '../../shared/pow';
import { aesGcmEncrypt, hmacSha256, importHmacKey, randomBytes } from '../../shared/webcrypto';
import type { ResumeChallenge, ResumePrivacyMode, ResumeSectionResponse } from '../../shared/types';
import { HttpError, decodeField, json, readJson, type Ctx } from '../http';
import { RESUME_SECTION_COUNT, serialiseSection } from '../data/resume';
import { gatekeeperFor } from '../durable-clients';

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
/** Ciphertext is padded to a multiple of this, so section sizes do not
 *  fingerprint which section was fetched. */
const PAD_MULTIPLE = 256;

function modeOf(env: Env): ResumePrivacyMode {
  const mode = env.RESUME_PRIVACY_MODE;
  return mode === 'normal' || mode === 'high-friction' ? mode : 'scraper-resistant';
}

// ------------------------------------------------------------------ tickets

interface TicketPayload {
  /** Challenge id, for replay tracking in the Durable Object. */
  readonly c: string;
  readonly exp: number;
  readonly d: number;
  readonly n: number;
  readonly q: boolean;
  /** Bucket the challenge was issued to; rechecked on redemption. */
  readonly b: string;
}

async function ticketKey(env: Env): Promise<CryptoKey> {
  if (!env.RESUME_TOKEN_SECRET) {
    throw new HttpError('internal', 'Resume delivery is not configured.');
  }
  return importHmacKey(utf8(env.RESUME_TOKEN_SECRET), ['sign']);
}

async function signTicket(env: Env, payload: TicketPayload): Promise<string> {
  const body = toBase64Url(utf8(JSON.stringify(payload)));
  const tag = await hmacSha256(await ticketKey(env), utf8(body));
  return `${body}.${toBase64Url(tag)}`;
}

async function verifyTicket(env: Env, ticket: string): Promise<TicketPayload> {
  if (typeof ticket !== 'string' || ticket.length > 512) {
    throw new HttpError('bad_request', 'Malformed ticket.');
  }
  const dot = ticket.indexOf('.');
  if (dot < 1) throw new HttpError('bad_request', 'Malformed ticket.');

  const body = ticket.slice(0, dot);
  const tag = ticket.slice(dot + 1);

  let given: Uint8Array;
  try {
    given = fromBase64Url(tag);
  } catch {
    throw new HttpError('bad_request', 'Malformed ticket.');
  }

  const expected = await hmacSha256(await ticketKey(env), utf8(body));
  if (!timingSafeEqual(expected, given)) {
    throw new HttpError('proof_invalid', 'Ticket signature is invalid.');
  }

  let payload: TicketPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as TicketPayload;
  } catch {
    throw new HttpError('bad_request', 'Malformed ticket.');
  }

  if (typeof payload.c !== 'string' || typeof payload.exp !== 'number') {
    throw new HttpError('bad_request', 'Malformed ticket.');
  }
  if (payload.exp <= Date.now()) {
    throw new HttpError('token_expired', 'Challenge expired. Reload the page.');
  }
  return payload;
}

// ---------------------------------------------------------------- endpoints

export async function issueChallenge(ctx: Ctx): Promise<Response> {
  const mode = modeOf(ctx.env);

  if (mode === 'normal') {
    // In `normal` mode the content is already in the static HTML; there is
    // nothing for this endpoint to protect.
    throw new HttpError('not_found', 'Not in use.');
  }

  const gate = gatekeeperFor(ctx.env, ctx.clientId);
  const allowed = await gate.checkChallenge();
  if (!allowed.ok) {
    throw new HttpError('rate_limited', 'Too many requests. Wait a moment.', allowed.retryAfterSeconds);
  }

  const seed = randomBytes(24);
  const challengeId = toBase64Url(randomBytes(12));
  const difficulty = POW_DIFFICULTY[mode];
  const sequential = mode === 'high-friction';

  const payload: TicketPayload = {
    c: challengeId,
    exp: Date.now() + CHALLENGE_TTL_MS,
    d: difficulty,
    n: RESUME_SECTION_COUNT,
    q: sequential,
    b: await bucketFor(ctx),
  };

  const body: ResumeChallenge = {
    mode,
    ticket: `${await signTicket(ctx.env, payload)}~${toBase64Url(seed)}`,
    seed: toBase64Url(seed),
    difficulty,
    sections: RESUME_SECTION_COUNT,
    sequential,
    expiresAt: payload.exp,
  };

  return json(body);
}

export async function serveSection(ctx: Ctx): Promise<Response> {
  const mode = modeOf(ctx.env);
  if (mode === 'normal') throw new HttpError('not_found', 'Not in use.');

  const input = await readJson<{ ticket?: unknown; nonce?: unknown; index?: unknown }>(ctx.request, 4096);

  if (typeof input.ticket !== 'string' || typeof input.nonce !== 'string') {
    throw new HttpError('bad_request', 'ticket and nonce are required.');
  }
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0 || index >= RESUME_SECTION_COUNT) {
    throw new HttpError('bad_request', 'index out of range.');
  }

  // The seed travels with the ticket so the Worker holds no per-challenge
  // state; the Durable Object tracks only which (challenge, section) pairs
  // have been spent.
  const tilde = input.ticket.lastIndexOf('~');
  if (tilde < 1) throw new HttpError('bad_request', 'Malformed ticket.');
  const signed = input.ticket.slice(0, tilde);
  const seed = decodeField(input.ticket.slice(tilde + 1), 'ticket seed', { maxChars: 64, bytes: 24 });

  const payload = await verifyTicket(ctx.env, signed);

  // A ticket issued to one client must not be usable from another. This is a
  // coarse check — the bucket is derived from the IP — but it stops a ticket
  // being farmed out across a proxy pool from one solver.
  if (payload.b !== (await bucketFor(ctx))) {
    throw new HttpError('forbidden', 'Ticket was issued to a different client.');
  }

  if (!(await verifyPow(seed, index, input.nonce, payload.d))) {
    throw new HttpError('proof_invalid', 'Proof of work is invalid for this section.');
  }

  // Single use per (challenge, section), plus ordering and pacing when the
  // mode asks for them. Strongly consistent, so two parallel requests with the
  // same nonce cannot both succeed.
  const gate = gatekeeperFor(ctx.env, ctx.clientId);
  const spend = await gate.spendSection({
    challengeId: payload.c,
    index,
    sections: payload.n,
    sequential: payload.q,
    minIntervalMs: mode === 'high-friction' ? 250 : 0,
  });

  if (!spend.ok) {
    if (spend.reason === 'replay') {
      throw new HttpError('token_replayed', 'That section has already been delivered for this ticket.');
    }
    if (spend.reason === 'order') {
      throw new HttpError('bad_request', 'Sections must be requested in order.');
    }
    throw new HttpError('rate_limited', 'Slow down.', spend.retryAfterSeconds ?? 1);
  }

  const plaintext = utf8(JSON.stringify(serialiseSection(index)));
  const padded = padTo(plaintext, PAD_MULTIPLE);

  const key = await deriveSectionKey(seed, index, input.nonce);
  const iv = randomBytes(12);
  const ciphertext = await aesGcmEncrypt(key, iv, padded);

  const body: ResumeSectionResponse = {
    index,
    iv: toBase64Url(iv),
    body: toBase64Url(ciphertext),
    pad: padded.length,
    last: index === RESUME_SECTION_COUNT - 1,
  };

  return json(body, {
    headers: {
      'cache-control': 'no-store, private',
      'x-robots-tag': 'noindex, nofollow, noarchive, nosnippet',
    },
  });
}

// ----------------------------------------------------------------- helpers

/** Length-prefixed, zero-padded to a fixed multiple. Mirrors the vault. */
function padTo(bytes: Uint8Array, multiple: number): Uint8Array {
  const needed = bytes.length + 4;
  const size = Math.ceil(needed / multiple) * multiple;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

/**
 * Coarse client bucket.
 *
 * Hashed with the ticket secret so the value is not a reversible IP, and
 * truncated so it is a bucket rather than an identifier. Used only to bind a
 * ticket to roughly the client it was issued to.
 */
async function bucketFor(ctx: Ctx): Promise<string> {
  const key = await ticketKey(ctx.env);
  const tag = await hmacSha256(key, utf8(`bucket:${ctx.clientId}`));
  return toBase64Url(tag).slice(0, 12);
}
