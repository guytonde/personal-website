# Deployment

From a fresh clone to a live site. Roughly twenty minutes, most of it waiting for DNS.

---

## Prerequisites

- Node 20.11 or newer
- A Cloudflare account
- A domain on Cloudflare (needed for passkeys — see §5)

```bash
npm install
npx wrangler login
```

If `npm install` reports packages with unapproved install scripts, approve the two that need
them — they download platform binaries:

```bash
npm install-scripts approve esbuild
npm install-scripts approve workerd
```

---

## 1. Local development

```bash
npm run dev          # http://localhost:4321  — astro dev + wrangler dev, started together
npm run dev:edge     # http://localhost:8788  — the production build behind the real Worker
```

`npm run dev` (scripts/dev.mjs) starts Astro for pages and hot reload, and `wrangler dev` on
8788 for `/api`, which Astro proxies. On first run it creates `.dev.vars` with fresh random
secrets, applies local D1 migrations and builds the WebAssembly artifact. Ctrl+C stops both.

`npm run dev:site` and `npm run dev:api` run each half on its own. Running Astro alone is fine
for static pages, but the resume and every authenticated page then fail with
`ECONNREFUSED 127.0.0.1:8788`.

The proxy rewrites a loopback `Origin` header to the Worker's, because the Worker's CSRF check
would otherwise reject every POST coming from Astro's port. Production has no proxy and keeps
the check. Under `astro dev` the Worker's auth gate does not run for `/hub` and `/family`
pages, so use `dev:edge` to test the gate itself.

`wrangler dev` emulates D1, R2 and Durable Objects locally in `.wrangler/state`. Nothing
touches your Cloudflare account until you deploy.

### Local secrets

Create `.dev.vars` (git-ignored) from the example:

```bash
cp .dev.vars.example .dev.vars
```

Generate real values — do not ship the placeholders:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

### Local database

```bash
npm run db:migrate:local
```

---

## 2. Create the Cloudflare resources

### D1

```bash
npx wrangler d1 create site-db
```

Copy the printed `database_id` into `wrangler.jsonc`, replacing
`REPLACE_WITH_YOUR_D1_DATABASE_ID`. Then:

```bash
npm run db:migrate          # applies db/migrations to the remote database
```

### R2

```bash
npx wrangler r2 bucket create site-vault
npx wrangler r2 bucket create site-vault-preview
```

**Do not make this bucket public.** It holds ciphertext, so a leak is not catastrophic, but the
object keys and sizes are metadata (see ZERO-KNOWLEDGE.md §6) and there is no reason to publish
them.

A lifecycle rule is worth adding for retention:

```bash
npx wrangler r2 bucket lifecycle add site-vault \
  --name expire-location-blobs --prefix "f/" --expire-days 90
```

### Durable Objects

Nothing to create. The `migrations` block in `wrangler.jsonc` declares the three SQLite-backed
classes and `wrangler deploy` applies it on the first deploy.

---

## 3. Configure

### `wrangler.jsonc`

| Variable | Set to | Notes |
| --- | --- | --- |
| `name` | your Worker name | Also the `*.workers.dev` subdomain |
| `SITE_URL` | `https://example.com` | Exact origin. WebAuthn compares against it byte for byte. |
| `RP_ID` | `example.com` | Registrable domain. **No scheme, no port, no path.** |
| `RP_NAME` | display name | Shown in the browser's passkey prompt |
| `RESUME_PRIVACY_MODE` | `scraper-resistant` | See RESUME-PRIVACY.md |
| `TURNSTILE_ENABLED` | `false` | Leave off unless you have a reason |
| `ACCESS_TEAM_DOMAIN` | `""` | Optional Cloudflare Access gate on `/hub` |
| `ACCESS_AUD` | `""` | The Access application audience tag |
| `database_id` | from step 2 | |

### Secrets

Never in `wrangler.jsonc`. Generate each independently:

```bash
for s in SESSION_SECRET RESUME_TOKEN_SECRET AGENT_ENROLLMENT_SECRET; do
  echo "$s:"
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
done
```

```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put RESUME_TOKEN_SECRET
npx wrangler secret put AGENT_ENROLLMENT_SECRET
# only if TURNSTILE_ENABLED is "true"
npx wrangler secret put TURNSTILE_SECRET_KEY
```

| Secret | Used for | Rotating it |
| --- | --- | --- |
| `SESSION_SECRET` | Reserved for future signed-cookie use | Harmless today |
| `RESUME_TOKEN_SECRET` | HMAC on resume proof-of-work tickets | Invalidates in-flight challenges; users reload |
| `AGENT_ENROLLMENT_SECRET` | One-time agent enrolment | **Rotate after each agent enrols.** It is single-purpose. |
| `TURNSTILE_SECRET_KEY` | Turnstile verification | From the Turnstile dashboard |

### Build-time environment

`PUBLIC_SITE_URL` is read by `astro.config.mjs` at build time for canonical URLs, the sitemap
and the feed. Set it in `.env` or in CI:

```bash
echo "PUBLIC_SITE_URL=https://example.com" > .env
```

If it is unset the build warns loudly and falls back to `http://localhost:8788`. The leak check
will not fail a local build for that, but you will ship a sitemap full of localhost URLs.

---

## 4. Deploy

```bash
npm run deploy
```

Which runs: WebAssembly build → `astro build` → `_headers` generation → leak check → budget
check → `wrangler deploy`. Any of the checks failing stops the deploy.

First deploy output should list all six bindings. If one is missing, the corresponding feature
returns a 500 at runtime rather than failing at deploy time — check the list.

### Custom domain

```bash
npx wrangler deployments list
```

Then in the dashboard: **Workers & Pages → your worker → Settings → Domains & Routes → Add
custom domain.** Cloudflare provisions the certificate.

Update `SITE_URL`, `RP_ID` and `PUBLIC_SITE_URL` to the real domain and deploy again. Passkeys
registered against a `workers.dev` subdomain will not work on the custom domain — the RP ID is
bound into each credential — so do this before registering any.

---

## 5. Passkeys and the RP ID

The single most common deployment failure.

- `RP_ID` must be the **registrable domain**: `example.com`, not `https://example.com`, not
  `www.example.com` unless that is where the site actually lives.
- `SITE_URL` must be the **exact origin**, scheme included.
- Credentials are bound to the RP ID at creation. Changing it invalidates every existing
  passkey — there is no migration.
- Passkeys require a secure context. `localhost` counts; a LAN IP over plain HTTP does not.

For local development against `wrangler dev`, leave `RP_ID` as `localhost` in `.dev.vars` and
use `http://localhost:8788`.

---

## 6. First account

The very first account on a fresh deployment becomes the owner. Every account after it needs an
invite.

1. Visit `https://example.com/family/sign-in`
2. Under "First time here", enter a handle and press **Create passkey**
3. You are signed in as owner

Then create the family and invite others:

```bash
# from the browser console on any page of your site, while signed in
await fetch('/api/vault/family', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  .then(r => r.json())

await fetch('/api/auth/invites', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ ttlHours: 48, maxUses: 1 }) }).then(r => r.json())
```

The invite code is shown once. Only its hash is stored, so a database leak yields no working
invites — and there is no way to recover a lost code. Send it over a channel you already trust.

---

## 7. The homelab agent

On a machine inside your network:

```bash
export HUB_ENDPOINT=https://example.com
export AGENT_ENROLLMENT_SECRET=<the secret you set above>
node agent/agent.mjs enrol
node agent/agent.mjs run
```

Then rotate `AGENT_ENROLLMENT_SECRET` — it is single-purpose and the agent authenticates with
its own key from then on.

See [agent/README.md](../agent/README.md) for the systemd unit.

---

## 8. Optional hardening

### Cloudflare Access on `/hub`

A second gate in front of the homelab area, on top of the passkey. Worth it for the section
that fronts infrastructure rather than data.

1. **Zero Trust → Access → Applications → Add a self-hosted application**
2. Path: `example.com/hub`
3. Add a policy (email, device posture, whatever fits)
4. Copy the **Application Audience (AUD) tag**
5. Set `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc` and redeploy

With both set, `/hub` requires a valid Access JWT *and* a site session.

### WAF rules for the resume

See [RESUME-PRIVACY.md](RESUME-PRIVACY.md) for the rule set. The highest-leverage item is
**Security → Bots → AI Scrapers and Crawlers**, which is one toggle.

### Compression

Brotli is on by default for Workers static assets. Nothing to configure — the budget check
measures Brotli sizes because that is what is actually served.

### Cross-origin isolation

Not enabled. `COEP: require-corp` would unlock `SharedArrayBuffer`, and would also break the
Pyodide CDN fetch (it does not send `Cross-Origin-Resource-Policy`). If you self-host Pyodide
(see DEMOS.md) you can turn it on in `src/server/headers.ts` via `crossOriginIsolated: true`.

---

## 9. Environment variable reference

### Build time (`.env`, or CI)

| Name | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PUBLIC_SITE_URL` | for production | `http://localhost:8788` | Canonical URLs, sitemap, feed |
| `WASI_SDK_PATH` | no | — | Builds `sieve.wasm` from C instead of the fallback |

### Worker vars (`wrangler.jsonc`)

| Name | Required | Purpose |
| --- | --- | --- |
| `ENVIRONMENT` | yes | `production` or `development`; gates stack traces in logs |
| `SITE_URL` | yes | WebAuthn origin check, absolute redirects |
| `RP_ID` | yes | WebAuthn relying party ID |
| `RP_NAME` | yes | Shown in the passkey prompt |
| `RESUME_PRIVACY_MODE` | yes | `normal` / `scraper-resistant` / `high-friction` |
| `TURNSTILE_ENABLED` | yes | `"true"` or `"false"` |
| `ACCESS_TEAM_DOMAIN` | no | Cloudflare Access team domain |
| `ACCESS_AUD` | no | Access application audience tag |

### Worker secrets (`wrangler secret put`)

| Name | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | yes | Reserved for signed-cookie use |
| `RESUME_TOKEN_SECRET` | yes | HMAC on resume tickets |
| `AGENT_ENROLLMENT_SECRET` | if using the hub | One-time agent enrolment |
| `TURNSTILE_SECRET_KEY` | if Turnstile on | Turnstile verification |

### Agent (environment)

| Name | Default | Purpose |
| --- | --- | --- |
| `HUB_ENDPOINT` | `http://127.0.0.1:8788` | Site base URL |
| `HUB_STATE` | `./.agent-state.json` | Key and agent id, mode 0600 |
| `HUB_INTERVAL` | `30` | Seconds between snapshots |
| `HUB_LABEL` | hostname | Dashboard label |
| `HUB_DOCKER_SOCKET` | `/var/run/docker.sock` | Empty string disables containers |
| `HUB_MOUNTS` | `/` | Comma-separated filesystems |
| `HUB_SERVICES` | — | `name=url,name=url` health checks |

---

## 10. Troubleshooting

**`Error 1101` / Worker threw an exception.** `npx wrangler tail` and reproduce. Almost always a
missing binding or an unapplied migration.

**Passkey registration fails with `SecurityError`.** `RP_ID` does not match the origin. It must
be the registrable domain with no scheme.

**`no such table: accounts`.** `npm run db:migrate` was not run against the remote database.

**The budget check fails after adding a dependency.** Working as intended. Either the
dependency is heavier than the page's budget, or it pulled in a framework runtime. The error
names the route and the bytes.

**The resume shows "Too many requests".** The `GateKeeper` limit is 12 challenges per 10
minutes per client bucket. During development, either wait or raise it in
`worker/durable/gatekeeper.ts`.

**The C demo says the artifact failed to fetch.** `npm run wasm` was not run, or `dist/` was
built without it. `npm run build` does it first.
