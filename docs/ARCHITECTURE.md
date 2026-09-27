# Architecture

## The shape

```
                    ┌──────────────────────────────────────┐
  browser  ────────▶│  Cloudflare edge                     │
                    │                                      │
                    │  /, /blog, /projects, /resume, ...   │
                    │    └─▶ static assets, no Worker run  │
                    │                                      │
                    │  /api/*, /hub*, /family*             │
                    │    └─▶ Worker (worker/index.ts)      │
                    │          ├─ D1    metadata only      │
                    │          ├─ R2    ciphertext only    │
                    │          └─ DOs   coordination       │
                    └──────────────────────────────────────┘
                                     ▲
                                     │ outbound WebSocket
                    ┌────────────────┴─────────────────────┐
                    │  homelab agent, inside the LAN       │
                    │  no inbound ports                    │
                    └──────────────────────────────────────┘
```

## Why static + one hand-written Worker

The alternatives considered, and why they lost.

**Next.js with OpenNext** (what this replaced). Ships a React runtime and hydrates by default.
Structurally at odds with a zero-JS budget — you can fight it, but every upgrade re-opens the
fight.

**Astro with the Cloudflare SSR adapter.** Tempting, and rejected: it couples the Worker entry
to adapter internals, and this project needs Durable Object class exports, an edge auth gate
that runs before assets are served, and a router whose behaviour is auditable line by line.
Owning `worker/index.ts` outright is worth more than the convenience.

**Astro as a pure static site generator + a dependency-free Worker.** Chosen. Astro does what it
is unambiguously best at — content collections, build-time Shiki, islands that ship nothing
unless asked — and the dynamic half is 400 lines of TypeScript with no framework underneath it.

The consequence worth internalising: **the public site costs zero Worker invocations.** Cloudflare
serves those files from its asset CDN. The Worker only wakes for the three prefixes in
`run_worker_first`.

## Dependencies

Seven, all `devDependencies`, none shipped to a browser:

| Package | Why |
| --- | --- |
| `astro` | Static generation, content collections, build-time syntax highlighting |
| `typescript` | Types |
| `wrangler` | Deploy and local emulation |
| `@cloudflare/workers-types` | Worker type definitions |
| `temml` | LaTeX → MathML for blog math, at build time. A LaTeX parser is not a bounded problem |
| `@astrojs/markdown-satteri`, `satteri` | Astro's default Markdown processor, already installed by `astro`; listed explicitly because the math and image plugins import them |

Written in-repo rather than installed: the router, the Atom feed, the sitemap, the WASI shim,
the CBOR decoder, WebAuthn verification, the rate limiter, the TypeScript type stripper, and
the WebAssembly encoder. Each of those is a bounded problem where the library would have been a
larger surface than the solution — and several sit directly in the authentication path, where a
transitive dependency update is a supply-chain event.

## Request flow

### A public page

```
GET /blog/some-post
  → Cloudflare asset CDN
  → dist/blog/some-post/index.html
  → headers from dist/_headers
```

The Worker is never invoked. `dist/_headers` is generated at build time by
`scripts/gen-headers.mjs`, which computes the SHA-256 of every inline script in the build and
pins those hashes into the CSP — so the policy can never drift from the markup.

### An API call

```
POST /api/vault/objects/:deviceId
  → run_worker_first matches /api/*
  → worker/index.ts
      ├─ route match (src/server/http.ts)
      ├─ Origin check (CSRF, src/server/session.ts)
      ├─ session resolve (one D1 read)
      ├─ handler
      └─ security headers, api profile
```

### A private page

```
GET /hub
  → run_worker_first matches /hub
  → worker/index.ts
      ├─ resolve session; no session → 302 to /family/sign-in?next=/hub
      ├─ scope check
      ├─ optional Cloudflare Access JWT check
      ├─ env.ASSETS.fetch(request)   ← only now are bytes fetched
      └─ noindex + no-store + Vary: cookie
```

The ordering matters: the asset is fetched **after** authentication. There is no window in
which markup for a private area exists in an anonymous response.

## Where state lives, and why

| Store | Holds | Why not somewhere else |
| --- | --- | --- |
| **Static assets** | Every public page | Cacheable at the edge, zero compute |
| **D1** | Accounts, credentials, sessions, membership, device registry, epoch pointers, the R2 index | Relational queries with joins. The vault manifest is a paginated range scan — an R2 bucket listing cannot do that cheaply. |
| **R2** | Ciphertext blobs and wrapped key envelopes | Large opaque objects with no egress fee. Never read by the Worker beyond header parsing. |
| **GateKeeper DO** | PoW replay set, rate-limit windows | Needs strong consistency. "Has this nonce been spent?" must be correct when fifty requests arrive at fifty colos in the same millisecond. KV would let all fifty through. |
| **FamilyRoom DO** | Epoch transitions, live fan-out | Single-threaded per family, which makes the rotation read-modify-write atomic. See ZERO-KNOWLEDGE.md §4. |
| **HomelabHub DO** | Agent socket, latest snapshot, history | A WebSocket has to terminate somewhere specific. A stateless Worker is per-request and per-colo; it cannot hold a connection a dashboard reads from minutes later at a different colo. |
| **KV** | — | **Not used.** Every candidate need was either strongly-consistent (Durable Object) or relational (D1). Adding KV for session lookup was considered and rejected: revocation lag is a security property, not a latency trade. |

## Sessions

Opaque 256-bit random tokens in a `__Host-` prefixed cookie. Only `SHA-256(token)` is stored,
so a dump of the `sessions` table yields nothing usable.

The trade is one D1 read per authenticated request in exchange for instant revocation. For a
private dashboard with single-digit concurrent users, revocation latency is worth far more than
the read. A signed stateless token would avoid the read and make "sign out everywhere" take
fifteen minutes to take effect.

CSRF has two layers: `SameSite=Lax` withholds the cookie from cross-site POSTs, and every
non-GET request validates the `Origin` header before the handler runs.

## Content Security Policy

Four profiles, because giving every route the loosest one defeats the exercise.

| Profile | `script-src` | Notes |
| --- | --- | --- |
| default | `'self'` + inline hashes | Every public page |
| demos | `+ 'wasm-unsafe-eval'`, `frame-src 'self'` | May compile WASM and embed the sandbox |
| sandbox | `+ 'unsafe-eval'` | Opaque origin, `frame-ancestors 'self'` |
| api | `'none'` everywhere | A JSON endpoint should be inert if rendered |

`style-src-attr 'unsafe-inline'` is the single concession, site-wide. Shiki emits per-token
colours as inline `style` attributes with no class-based dual-theme output. Scoping the
exception to *attributes* keeps `<style>` elements blocked — the more dangerous of the two,
because injected style elements enable CSS-selector exfiltration of attribute values.

`'unsafe-eval'` exists only at `/sandbox/*`, a document whose entire purpose is running
arbitrary code, and which has an opaque origin with no credentials to steal.

## Theming

One set of tokens using the CSS `light-dark()` function. Switching themes changes only
`color-scheme` on `:root` — no duplicated blocks, no class cascade.

A ~450-byte inline script in `<head>` applies a stored preference before first paint and binds
the toggle by event delegation. It is inline (so there is no blocking request) and its hash is
pinned in the CSP. It is the only script on most pages, and it is counted against the HTML
budget rather than the JS budget.

## Error handling

The goal is not "catch everything". It is that every exception has an owner: a
boundary that turns it into a deliberate outcome. Swallowing errors is how bugs
hide. The build once imported a config file inside `.catch(() => '')`, and
that one catch silently removed the Python runtime from the production CSP.

| Where | Rule |
| --- | --- |
| Worker entry | One `try` around every request. `HttpError` becomes its status. Anything else is logged and returned as a generic 500, so internals never reach a response body. |
| Client input | Decoded through `readJson` (objects only) and `decodeField` (base64url → 400). Decoder errors (`EncodingError`, `CborError`) never reach the 500 handler. |
| Races | The database constraint is the truth. A unique violation after a check-then-insert is a 409. The owner claim is a single conditional `INSERT`. |
| Multi-step writes | Either compensated (a failed D1 insert deletes the R2 object it described) or idempotent (key-rotation commit and envelope upload converge on retry). |
| Side effects after success | Best effort and logged: audit rows, "last seen" timestamps, WebSocket fan-out. Failing them would report a completed action as failed and invite a duplicate retry. |
| Durable Objects | Socket handlers never throw (`safeClose` / `safeSend`). Snapshots are normalised (`src/shared/homelab.ts`) because signed does not mean well formed. |
| Browser | Every async entry point ends in a visible state: an error message, a retry button, or a retry on the next tick. Network calls have timeouts. Waits on workers listen for `error`. |
| Vault sync | Failures are classified: expected ones are skipped, integrity failures are counted and shown to the user, and transient ones stop the sync so it retries from the same place. |
| Build and agent | Fail loudly with one line and a non-zero exit. A build that cannot read its config does not guess a default. |

`test/errors.test.ts` pins these down.

## Guardrails

Three, all enforced at build time, all capable of failing the build:

1. **`scripts/check-budget.mjs`** — per-route Brotli sizes, zero-JS routes, framework-runtime
   detection, render-blocking request count.
2. **`scripts/check-leaks.mjs`** — the resume canary, private keys, cloud credentials, source
   maps, hard-coded localhost URLs.
3. **`npm run check`** — two TypeScript projects, because the site and the Worker compile
   against different global types and a single config would have to lie about one of them.

The intent is that the architecture is difficult to erode by accident. Adding a UI framework,
leaking the resume into the build, or letting the home page grow a bundle all fail loudly at
the moment they happen rather than being discovered six months later.

## Adding things

**A page** — `src/pages/*.astro`. It is static automatically. If it needs interactivity, write a
`src/client/` module and a `<script>` tag; Astro code-splits it per page.

**An API route** — a handler in `src/server/routes/`, one line in the router in
`worker/index.ts`. Handlers take `Ctx` and return `Response`, and throw `HttpError` for
anything the client should see.

**A demo** — one entry in `src/config/demos.ts`. See DEMOS.md.

**A private area** — add the prefix to `PRIVATE_PREFIXES` in `worker/index.ts` *and* to
`run_worker_first` in `wrangler.jsonc`. Both. Missing the second means the page is served
before the gate runs.
