# Resume privacy

## The limitation, first

**If a browser can render the resume, a sufficiently determined scraper can extract it.**

A headless Chrome instance executes the same JavaScript your browser does, solves the same
proof of work, decrypts the same sections and reads the same DOM. Everything below raises the
cost of doing that; none of it makes the content secret, and no amount of engineering will.

This is not a weakness in the implementation. It follows from the resume being readable at all.
Any vendor claiming otherwise is describing something that cannot exist.

**What the design actually achieves:** bulk and casual extraction become expensive and slow,
while a single human reader notices nothing. That is a real and useful distinction — most
unwanted collection is done by cheap crawlers doing millions of pages, not by someone
deliberately targeting you.

---

## The three modes

Set in `src/config/site.ts` (what the static shell renders) and `RESUME_PRIVACY_MODE` in
`wrangler.jsonc` (what the Worker enforces). The Worker's value is authoritative.

### `normal`

Ordinary semantic HTML, rendered at build time. Indexable, copy-pasteable, works without
JavaScript, degrades perfectly. Choose this if you want recruiters to find you through search.

### `scraper-resistant` (default)

- No resume content in the HTML source at all.
- Content split into five sections, each fetched separately.
- Each fetch requires a proof-of-work solution: SHA-256 with 14 leading zero bits, about
  16,000 hashes per section, roughly one second for the whole resume in a desktop browser
  (Web Crypto, batched; a phone is slower). Calibration notes are in `src/shared/pow.ts`.
- Each response is AES-256-GCM ciphertext whose key is derived from the winning nonce.
- Solutions are single-use per section, tracked in a Durable Object.
- Rate limited per client bucket (an IPv4 address, or an IPv6 /64): 150 resume loads and 750
  sections per 10 minutes. Sized so a room of people on one network (a career fair, campus
  Wi-Fi) can all read it; `npm run load:resume` simulates exactly that.
- `noindex` in both the meta tag and the `X-Robots-Tag` header; `Disallow` in `robots.txt`.

### `high-friction`

Everything above, plus:

- 17 bits of difficulty — roughly 131,000 hashes per section, about 7 s for the whole
  resume on a desktop.
- Sections must be requested **in order**, enforced server-side.
- A minimum 250 ms gap between sections.
- An explicit click to start, so the work is not spent on someone passing through.
- Optional Turnstile, **off by default** (`TURNSTILE_ENABLED`).

No CAPTCHA by default in any mode. A CAPTCHA taxes exactly the people you want to reach and is
solved for fractions of a cent by the people you do not.

---

## How each layer contributes

| Layer | Stops | Does not stop |
| --- | --- | --- |
| Not in HTML source | `curl`, `wget -r`, naive crawlers, view-source | A headless browser |
| Per-section fetch | Getting everything in one request | N requests |
| Proof of work | Cheap bulk crawling at scale | A determined scraper with CPU |
| Nonce-derived key | Reading a captured response body | Someone who did the work |
| Single-use tokens | Replaying one solution N times | Solving N times |
| Rate limiting | Fast enumeration from one address | A distributed pool |
| Positional tuples | Reading field names off the JSON | Reversing the layout once |
| Opaque class names | Selector-based scraping (`.job-title`) | Reading the text |
| `robots.txt` + `noindex` | Well-behaved crawlers, search indexing | Anything that ignores them |

Read the right-hand column. Each row is friction, and friction is cumulative but never
absolute.

### What the proof of work is actually for

It is a **cost function**, not an authentication mechanism.

One reader pays ~150 ms once. A crawler pulling ten thousand resumes pays ~25 CPU-minutes for
this one site — and crawlers are economical precisely because per-page cost is near zero. Making
it non-zero is the whole intervention.

It does not stop a targeted scrape. A targeted scrape of one document was never going to be
stopped by anything.

### What the encryption is actually for

Honest accounting: the server verifies the proof of work *before* returning a section, so the
encryption is not what gates access.

It does two narrower things. A captured response body — from a log, a cache, a proxy, a
mirrored session — is useless without the nonce that produced it. And it means no intermediary
between the Worker and the browser ever holds plaintext resume content.

That is defence in depth, not a secrecy claim, and it is listed as such rather than dressed up.

---

## Accessibility

Nothing here is traded against accessibility.

The rendered DOM uses ordinary `h1`/`h2`/`h3`, `ul`/`li`, `dl` and `<time>`. Screen readers get
a normal document. Only the **class names** are meaningless, and class names are not something
assistive technology reads.

Explicitly rejected, because they break real users for negligible gain against headless
browsers:

- Text as images or SVG paths (unreadable, unsearchable, unselectable)
- DOM order scrambled and restored with CSS (screen readers follow DOM order, so they get
  nonsense)
- `user-select: none` (hostile, and trivially bypassed)
- Character-level span splitting with pseudo-element content (destroys copy-paste)
- Invisible decoy text (screen readers announce it)

The `scraper-resistant` modes do require JavaScript, which is a genuine accessibility and
preference cost. It is mitigated by saying so on the page and offering to email a PDF — a real
offer, not a brush-off. If that trade is unacceptable for your situation, use `normal`.

---

## Cloudflare-side hardening

None of this is in the repository; it is dashboard configuration, listed so it is not forgotten.

**WAF custom rules**

```
# Challenge clients hitting the resume API with no browser fingerprint
(http.request.uri.path contains "/api/r/" and cf.bot_management.score lt 30)
  → Managed Challenge

# Block known crawler user agents outright on the resume path
(http.request.uri.path eq "/resume" and
 any(http.request.headers["user-agent"][*] contains "bot"))
  → Block
```

**Rate limiting rule** — 20 requests per minute per IP on `/api/r/*`, in addition to the
Durable Object limiter. Belt and braces: the WAF rule is cheaper and runs earlier, the Durable
Object rule is exact and survives a WAF misconfiguration.

**Bot Fight Mode** — on, if you are comfortable with the occasional false positive.

**AI Scrapers and Crawlers** — Cloudflare's managed block, under Security → Bots. This is the
single highest-leverage control available and takes one toggle.

---

## Configuration

```jsonc
// wrangler.jsonc — authoritative
"vars": {
  "RESUME_PRIVACY_MODE": "scraper-resistant",
  "TURNSTILE_ENABLED": "false"
}
```

```ts
// src/config/site.ts — what the static shell renders
resumePrivacyMode: 'scraper-resistant',
```

Keep them in sync. If the shell says `normal` and the Worker says `scraper-resistant`, the page
renders a plaintext resume *and* the API refuses to serve sections — the worst of both.

### The build-time guard

`src/server/data/resume.ts` carries a canary string. `scripts/check-leaks.mjs` greps `dist/`
for it after every build and fails if it appears while a protected mode is configured.

This exists because the property "the resume is not in the static output" is one nobody can
hold in their head across refactors. One careless `import { resume }` in a component and the
whole design is void while every page still looks correct.

---

## Adding your own content

Edit `src/server/data/resume.ts`. Keep the canary. If you restructure the data, update
`serialiseSection()` and the matching `renderSection()` in
`src/client/resume/renderer.ts` — they are two halves of one positional format, and there is no
schema keeping them honest, deliberately: a schema in the payload would hand a scraper the
field names back.
