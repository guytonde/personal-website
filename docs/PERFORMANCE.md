# Performance

## The budgets

Enforced by `scripts/check-budget.mjs`, which exits non-zero. Sizes are **Brotli-compressed
bytes**, because that is what a browser actually downloads.

| Budget | Limit | Current worst route |
| --- | --- | --- |
| HTML per document | 14 KB | 5.8 KB (`/projects/demos`) |
| CSS per page | 10 KB | 4.6 KB (every page — one shared stylesheet) |
| JS on first paint | 8 KB | 5.4 KB (`/family`) |
| JS on `/projects/*` | 14 KB | 2.2 KB |
| Render-blocking requests | 3 | 2 (a post with math: + `math.css`) |
| Routes that must ship zero external JS | — | `/`, `/about`, `/blog` |

Field targets, which follow from the above rather than being independent goals:

| Metric | Target (p75, mobile) |
| --- | --- |
| First Contentful Paint | < 0.8 s |
| Largest Contentful Paint | < 1.0 s |
| Total Blocking Time | < 50 ms |
| Interaction to Next Paint | < 200 ms |
| Cumulative Layout Shift | < 0.02 |

---

## Where each number comes from

Budgets copied from a blog post are worthless. Here is the derivation.

**HTML: 14 KB.** TCP slow start gives an initial congestion window of about ten segments —
roughly 14 KB. A document that fits arrives in one round trip. Above that you pay an extra RTT
before the browser has even seen the stylesheet link, which on a high-latency mobile connection
is the difference between 60 ms and 180 ms to first byte of CSS.

**CSS: 10 KB.** One hand-written stylesheet, shared by every page, `immutable` cached. The real
usage is 4.6 KB; the headroom exists so a genuine addition does not require a budget change,
and the ceiling exists to catch the day somebody adds a utility framework.

**JS on first paint: 8 KB.** Most routes ship zero. This is the ceiling for the interactive
pages, not a target to grow into. `/`, `/about` and `/blog` are separately enforced at *no
external script at all*, so that limit cannot be quietly consumed by the home page.

**Render-blocking requests: 3.** Currently 1 — the stylesheet. Module scripts are deferred by
definition and do not count. Each additional blocking request is a serialised round trip before
first paint.

**LCP < 1.0 s, FCP < 0.8 s.** Static HTML from an edge CDN, one render-blocking stylesheet, no
web fonts, no late-arriving content. There is nothing structurally left to be slow, so an LCP
regression means something architectural changed — which is exactly when you want to know.

**TBT < 50 ms.** Zero JavaScript on most routes makes this trivial. The 50 ms figure is the
threshold above which a task visibly blocks input.

**CLS < 0.02.** Handled entirely in CSS: `scrollbar-gutter: stable`, explicit `width`/`height`
on images, `clamp()` for type scaling rather than breakpoint jumps, and no content that arrives
after first paint. The only animation is a 180 ms fade on resume sections as they decrypt, and
it does not move layout.

---

## What makes it fast

Not tuning. Decisions taken early that left nothing to tune.

**Everything is prerendered.** `output: 'static'`. Cloudflare serves the files from its asset
CDN without invoking a Worker. Server response time is not a variable.

**No framework in the browser.** No hydration, no virtual DOM, no client router. Interactive
pieces are plain TypeScript modules loaded only on the pages that need them.

**No web fonts.** The system font stack, which means zero network cost, zero FOIT/FOUT and zero
font-swap layout shift. A variable font subset is 15–30 KB and a render-blocking dependency; the
typography here is carried by scale, measure and rhythm instead.

**One stylesheet.** `inlineStylesheets: 'never'` — inline `<style>` would force
`style-src 'unsafe-inline'` into the CSP on every page. One cacheable file beats a weaker
policy.

**Syntax highlighting at build time.** Shiki runs during the build and emits styled HTML with
dual-theme custom properties. Zero highlighting JavaScript is shipped, and theme switching is
`light-dark()` in CSS.

**Aggressive, honest caching.**

| Asset | Policy |
| --- | --- |
| `/_a/*` (fingerprinted) | `max-age=31536000, immutable` |
| `/wasm/*` | `max-age=31536000, immutable` |
| HTML | `max-age=0, must-revalidate, stale-while-revalidate=86400` |
| `/feed.xml` | `max-age=1800, stale-while-revalidate=86400` |
| `/api/*` | `no-store` |
| `/resume`, `/hub`, `/family` | `no-store, private` |

`stale-while-revalidate` on HTML means a repeat visitor gets the cached copy instantly while
the refresh happens behind them.

**Code splitting that actually splits.** The WASI worker, the Pyodide loader, the proof-of-work
worker and the sandbox host are each separate chunks, downloaded on use. The Python runtime is
10 MB and appears in no bundle.

**No prefetching.** Speculative prefetch spends the reader's bandwidth on a guess. On a site
where every page is under 5 KB compressed and served from an edge cache, navigation is already
close to instant. It would be adding cost to buy something already free.

---

## What is deliberately absent

No analytics. No tag manager. No consent banner (nothing to consent to). No web fonts. No
icon font. No CSS framework. No client-side router. No image CDN. No hero video. No
scroll-driven animation. No third-party request of any kind from a public page.

The one exception: the Python demo fetches Pyodide from jsDelivr, only when you run it, and
[DEMOS.md](DEMOS.md) explains how to self-host it.

---

## Slow connections and low-end devices

**Slow connections.** The home page is 1.7 KB of HTML and 4.6 KB of CSS — two requests, both
inside the initial congestion window. On a 2G connection that is roughly one second to fully
rendered. There is no JavaScript to block on and nothing that arrives late.

**Low-end devices.** The binding constraint on a cheap Android phone is usually main-thread
JavaScript, and there is almost none. The heaviest page executes 5.4 KB compressed. The
expensive things — WebAssembly, proof of work, Pyodide — run in Web Workers or a hidden frame,
so the main thread stays free.

**Reduced motion** is respected; the only animations are short fades.

**Reduced data.** Nothing loads speculatively, so there is nothing to suppress.

---

## Checking it yourself

```bash
npm run build     # prints the per-route table and fails if anything is over
npm run budget    # just the check, against an existing dist/
```

```
  route                              html      css       js   blocking
  ----------------------------------------------------------------------
  /                                  1.7K     4.6K        0          1
  /about                             1.6K     4.6K        0          1
  /blog                              1.4K     4.6K        0          1
  /projects/demos                    5.8K     4.6K     2.2K          1
  /family                            1.9K     4.6K     5.4K          1
  /resume                            1.5K     4.6K     1.9K          1
```

The check also fails if a framework runtime appears in any bundle — `react-dom`,
`svelte/internal`, `__vue_app__` and friends. That catches a dependency pulling one in
transitively, which is how a site like this normally stops being a site like this.

---

## Load

Public pages are static files on Cloudflare's CDN; the Worker never runs for them, so visitor
count is not a meaningful limit. The one public path that does run code is the resume, and
it is load-tested:

```bash
npx wrangler dev                                    # in one terminal
npm run load:resume -- --readers 100                # in another
npm run load:resume -- --readers 100 --url https://your-site
```

It simulates N people loading the resume at the same moment **from one IP address**, the
worst case for per-client rate limits. Measured locally (`wrangler dev`, Windows, fresh state):

| Readers at once | Got the full resume | Server time per request (avg) |
| --- | --- | --- |
| 1 | 1/1 | 12 ms |
| 100 | 100/100 | ~0.3–0.4 s |
| 200 | 150/200 — the rest refused by the 150-per-10-minutes limit | ~1.2 s |

Under a burst, requests from one network queue on that network's rate-limiter Durable Object,
which is what the per-request time reflects. Real visitors arrive spread over minutes rather
than in the same second. Cloudflare's free plan allows 100,000 Worker requests a day; one
resume view is six, so roughly 16,000 views a day before a paid plan is needed.

The limit of 150 per network was 12 until this test showed that the 13th person on a shared
Wi-Fi network was refused. Re-run the test after changing anything in `src/server/routes/resume.ts`
or `worker/durable/gatekeeper.ts`.

---

## Raising a budget

Edit `src/config/site.ts` and `scripts/check-budget.mjs` — both, and keep them in sync.

Do it under the comment explaining what the number is for, and say why in the commit message.
The point of the mechanism is that the edit shows up in review: *"we made the home page 40%
heavier"* becomes a decision somebody made on purpose rather than an emergent property of the
codebase.

If you find yourself raising a budget more than once, the architecture has changed and the
budget is no longer the thing to fix.
