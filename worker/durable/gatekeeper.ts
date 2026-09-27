import { DurableObject } from 'cloudflare:workers';

/**
 * Per-client gate: rate limiting, proof-of-work replay prevention, pacing.
 *
 * This is a Durable Object rather than KV or a counter in D1 because the
 * property it provides is *strong consistency under concurrency*. "Has this
 * exact proof of work already been spent?" has to be answered correctly when
 * fifty requests carrying the same nonce arrive at fifty edge locations in the
 * same millisecond. KV is eventually consistent and would let all fifty
 * through; a D1 transaction would work but adds a round trip to a single
 * region on every request. A Durable Object is single-threaded per key by
 * construction, which makes the check-and-set free.
 *
 * One instance per client bucket. Instances are cheap and evict themselves.
 */

interface Window {
  count: number;
  resetAt: number;
}

export interface SpendRequest {
  readonly challengeId: string;
  readonly index: number;
  readonly sections: number;
  readonly sequential: boolean;
  readonly minIntervalMs: number;
}

export type SpendResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'replay' | 'order' | 'rate' | 'pace';
      readonly retryAfterSeconds?: number;
    };

/**
 * Challenge issuance, per client bucket (an IPv4 address or an IPv6 /64).
 *
 * Sized for a room, not a person. A career fair, a lecture hall or an office
 * puts a hundred readers behind one IPv4 address, and they all count here.
 * The old limit of 12 served the first dozen and refused everyone else —
 * measured with scripts/load-resume.mjs.
 *
 * Still a ceiling for a scraper: one resume every four seconds from one
 * network, each costing a proof of work per section. A crawler after many
 * sites' resumes gains nothing from fetching this one 150 times.
 */
const CHALLENGE_LIMIT = 150;
const CHALLENGE_WINDOW_MS = 10 * 60 * 1000;

/** Section redemption: five sections per read, same room-sized headroom. */
const SECTION_LIMIT = CHALLENGE_LIMIT * 5;
const SECTION_WINDOW_MS = 10 * 60 * 1000;

/** How long a spent-section record is retained. Must exceed the ticket TTL. */
const SPEND_TTL_MS = 15 * 60 * 1000;

export class GateKeeper extends DurableObject<Env> {
  /**
   * Fixed-window counter.
   *
   * A sliding window would be smoother, but a fixed window is one read and one
   * write and its worst case — 2x the limit across a boundary — is irrelevant
   * at these numbers.
   */
  async #consume(key: string, limit: number, windowMs: number): Promise<{ ok: boolean; retryAfterSeconds: number }> {
    const now = Date.now();
    const current = (await this.ctx.storage.get<Window>(key)) ?? { count: 0, resetAt: now + windowMs };

    if (current.resetAt <= now) {
      current.count = 0;
      current.resetAt = now + windowMs;
    }

    if (current.count >= limit) {
      return { ok: false, retryAfterSeconds: Math.ceil((current.resetAt - now) / 1000) };
    }

    current.count += 1;
    await this.ctx.storage.put(key, current);
    await this.#ensureAlarm();
    return { ok: true, retryAfterSeconds: 0 };
  }

  async checkChallenge(): Promise<{ ok: boolean; retryAfterSeconds: number }> {
    return this.#consume('w:challenge', CHALLENGE_LIMIT, CHALLENGE_WINDOW_MS);
  }

  /**
   * Spend one (challenge, section) pair.
   *
   * Order of checks matters: rate limit first (cheapest, and the thing an
   * attacker is most likely to be hitting), then replay, then ordering and
   * pacing. Replay is checked before ordering so that a duplicate request
   * reports the accurate reason.
   */
  async spendSection(req: SpendRequest): Promise<SpendResult> {
    const rate = await this.#consume('w:section', SECTION_LIMIT, SECTION_WINDOW_MS);
    if (!rate.ok) return { ok: false, reason: 'rate', retryAfterSeconds: rate.retryAfterSeconds };

    const now = Date.now();
    const stateKey = `c:${req.challengeId}`;
    const state = (await this.ctx.storage.get<{ spent: number[]; lastAt: number; expiresAt: number }>(stateKey)) ?? {
      spent: [],
      lastAt: 0,
      expiresAt: now + SPEND_TTL_MS,
    };

    if (state.spent.includes(req.index)) return { ok: false, reason: 'replay' };

    if (req.sequential && req.index !== state.spent.length) {
      return { ok: false, reason: 'order' };
    }

    if (req.minIntervalMs > 0 && state.lastAt > 0 && now - state.lastAt < req.minIntervalMs) {
      return {
        ok: false,
        reason: 'pace',
        retryAfterSeconds: Math.ceil((req.minIntervalMs - (now - state.lastAt)) / 1000) || 1,
      };
    }

    state.spent.push(req.index);
    state.lastAt = now;
    await this.ctx.storage.put(stateKey, state);
    await this.#ensureAlarm();

    return { ok: true };
  }

  /** Generic limiter used by the auth and vault routes. */
  async consume(
    name: string,
    limit: number,
    windowMs: number
  ): Promise<{ ok: boolean; retryAfterSeconds: number }> {
    return this.#consume(`w:${name}`, limit, windowMs);
  }

  async #ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + SPEND_TTL_MS);
    }
  }

  /**
   * Sweep expired state.
   *
   * Without this the object accumulates one record per challenge forever. The
   * alarm reschedules itself only while there is something left to clean, so
   * an idle instance costs nothing and is evicted.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const entries = await this.ctx.storage.list<{ expiresAt?: number; resetAt?: number }>({ prefix: 'c:' });
    const doomed: string[] = [];
    for (const [key, value] of entries) {
      if ((value.expiresAt ?? 0) <= now) doomed.push(key);
    }
    if (doomed.length > 0) await this.ctx.storage.delete(doomed);

    const remaining = await this.ctx.storage.list({ prefix: 'c:', limit: 1 });
    if (remaining.size > 0) await this.ctx.storage.setAlarm(now + SPEND_TTL_MS);
  }
}
