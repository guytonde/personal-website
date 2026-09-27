/**
 * Worker bindings.
 *
 * Hand-written rather than generated, because the comments are the
 * documentation. `npm run cf-typegen` would overwrite this file — run it into
 * a scratch path if you want to diff against Wrangler's view.
 *
 * Note what is absent: there is no binding holding a key that could decrypt
 * vault data. That is an invariant, not an omission. If you ever find yourself
 * adding `VAULT_MASTER_KEY` here, the zero-knowledge property is gone and
 * docs/ZERO-KNOWLEDGE.md becomes a lie.
 */

interface Env {
  // ------------------------------------------------------------- bindings

  /** Static assets from `dist/`. Bound so private routes can serve a shell
   *  only after the request has been authenticated. */
  readonly ASSETS: Fetcher;

  /** Metadata only: accounts, credentials, sessions, membership, devices. */
  readonly DB: D1Database;

  /** Ciphertext only. The Worker moves these bytes and cannot read them. */
  readonly VAULT: R2Bucket;

  /** One per family. Serialises epoch transitions and fans out live updates. */
  readonly FAMILY_ROOM: DurableObjectNamespace;

  /** One per homelab agent. Holds the outbound WebSocket and latest snapshot. */
  readonly HOMELAB_HUB: DurableObjectNamespace;

  /** Sharded by client. Proof-of-work challenges, replay prevention, limits. */
  readonly GATEKEEPER: DurableObjectNamespace;

  // ------------------------------------------------------------ variables

  readonly ENVIRONMENT: 'development' | 'production';
  /** Canonical origin. Used for WebAuthn origin checks — must be exact. */
  readonly SITE_URL: string;
  /** WebAuthn Relying Party ID: the registrable domain, no scheme or port. */
  readonly RP_ID: string;
  readonly RP_NAME: string;
  /** Authoritative resume mode. Overrides the value baked into the static shell. */
  readonly RESUME_PRIVACY_MODE: 'normal' | 'scraper-resistant' | 'high-friction';
  readonly TURNSTILE_ENABLED: string;
  /** Optional Cloudflare Access gate in front of /hub. Empty disables it. */
  readonly ACCESS_TEAM_DOMAIN: string;
  readonly ACCESS_AUD: string;

  // -------------------------------------------------------------- secrets
  // Set with `wrangler secret put NAME`. Never in wrangler.jsonc.

  /** HMAC key for session cookies. Rotating it invalidates every session. */
  readonly SESSION_SECRET: string;
  /** HMAC key for resume proof-of-work tickets. Independent of sessions. */
  readonly RESUME_TOKEN_SECRET: string;
  /** Shared secret an agent presents once to enrol. Not used afterwards. */
  readonly AGENT_ENROLLMENT_SECRET: string;
  /** Only read when TURNSTILE_ENABLED is "true". */
  readonly TURNSTILE_SECRET_KEY?: string;
}

/** Cloudflare adds this to `request.cf` on the edge; absent in local dev. */
interface IncomingRequestCfProperties {
  readonly country?: string;
  readonly colo?: string;
  readonly asn?: number;
  readonly botManagement?: { readonly score?: number; readonly verifiedBot?: boolean };
}
