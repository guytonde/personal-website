# personal-site

A static personal site and two private applications, deployed as one Cloudflare Worker.

A handful of build-time npm dependencies, none shipped to the browser. No UI framework, no web
fonts, no analytics, no third-party requests. The build fails if a page goes over budget.

```
public                         private
──────                         ───────
/            home              /hub          homelab dashboard
/blog        writing           /family       encrypted location sharing
/projects    projects + demos  /family/sign-in
/resume      scraper-resistant
/about       about
```

## Quick start

```bash
npm install
npm run dev          # site + API at http://localhost:4321 (astro dev + wrangler dev together)
npm run dev:edge     # the production build behind the real Worker at http://localhost:8788
```

`npm run dev` runs both servers: Astro on 4321 for pages and hot reload, and `wrangler dev` on
8788 for `/api`, which Astro proxies. The first run creates `.dev.vars` with random local
secrets and applies the local D1 migrations. `npm run dev:site` runs Astro alone; anything that
calls the API, including the resume, then fails with `ECONNREFUSED 127.0.0.1:8788`.

```bash
npm run build        # wasm -> astro -> headers -> leak check -> budget check
npm run check        # typecheck both halves (site and Worker)
npm test             # unit tests
npm run deploy       # build, then wrangler deploy
```

## Writing posts

Markdown in `src/content/blog/`, images in `src/content/blog/images/`. The draft post
`rendering-reference.md` (at `/blog/rendering-reference`, never listed) shows every supported
construct and is the page to check after touching the Markdown pipeline.

- **Math**: `$…$` inline, `$$…$$` or a ` ```math ` fence for display. Rendered to MathML at
  build time (temml), with no math JavaScript or fonts. Posts without math don't load its CSS.
  Write `\$` for a literal dollar sign. A LaTeX error fails the build with file and line.
- **Code**: fenced blocks with a language, highlighted by Shiki at build time in both themes.
- **Images**: `![alt](./images/x.png "optional caption")`. Resized into a WebP srcset with
  width/height set. A title becomes a `<figcaption>`.

## What is where

```
src/
  config/       everything personal — edit here, not in components
    site.ts       identity, nav, budgets, resume privacy mode
    profile.ts    home and about copy
    projects.ts   project catalogue
    demos.ts      demo registry
    homelab.ts    internal service links
  pages/        Astro routes; every one is prerendered
  layouts/      the single page shell
  components/   server-rendered, zero runtime
  content/blog/ Markdown posts
  styles/       one stylesheet
  client/       browser TypeScript, loaded only where needed
    demos/        runner, WASI shim, sandbox host, type stripper
    vault/        E2EE location: crypto, keystore, sync, UI
    resume/       proof-of-work renderer
    auth/         passkey ceremonies
    hub/          homelab dashboard
  server/       Worker-only TypeScript
    routes/       auth, resume, vault, hub
    auth/         WebAuthn + CBOR, written directly against Web Crypto
    data/         resume content (never reaches the browser)
  shared/       used by both sides; no DOM, no Worker globals
worker/
  index.ts      Worker entry: routing, edge auth gate, DO exports
  durable/      GateKeeper, FamilyRoom, HomelabHub
native/         C source + the WASM build
agent/          homelab agent (Node, zero dependencies)
db/migrations/  D1 schema
scripts/        build, header generation, budget and leak checks
docs/           architecture and threat models
```

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Why static + one Worker, request flow, where state lives |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Cloudflare setup, bindings, every environment variable |
| [docs/ZERO-KNOWLEDGE.md](docs/ZERO-KNOWLEDGE.md) | Threat model, key hierarchy, what removal actually does |
| [docs/RESUME-PRIVACY.md](docs/RESUME-PRIVACY.md) | The three modes, and the limit that cannot be engineered away |
| [docs/DEMOS.md](docs/DEMOS.md) | Isolation model, adding a language, the WASM toolchain |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | Every budget and the reasoning behind each number |
| [agent/README.md](agent/README.md) | Running the homelab agent |
| [native/README.md](native/README.md) | Building the WebAssembly artifacts |

## The parts worth knowing before you change anything

**The public site is 100% prerendered.** `output: 'static'`. Cloudflare serves those files
without invoking the Worker, so a visitor reading the home page costs zero Worker invocations.
Only `/api/*`, `/hub*` and `/family*` reach code, via `run_worker_first` in `wrangler.jsonc`.

**The budget check will fail your build.** `scripts/check-budget.mjs` measures Brotli-compressed
HTML, CSS and JS per route and exits non-zero over the limit. It also fails if a route declared
zero-JS grows a script, or if a framework runtime appears in any bundle. Raise the numbers in
`src/config/site.ts` deliberately, or not at all.

**The Worker cannot decrypt vault data.** Not by policy — there is no binding that holds a key
and no code path that produces a coordinate. `db/migrations/0001_init.sql` is the definitive
statement of what the server knows.

**The resume is not in the build.** In the default mode it is served as encrypted sections from
the Worker. `scripts/check-leaks.mjs` greps `dist/` for a canary and fails the build if that
ever stops being true.

**Nothing executes user code on the server.** Demos run in a Web Worker (our own precompiled
WebAssembly) or a sandboxed opaque-origin iframe (anything you can edit). There is no endpoint
that accepts source code.

## Status

The public site, the demo runner, the resume delivery path and the authentication layer are
complete and tested. The homelab dashboard and the location vault are working end to end and
are the parts still being built out — invitations, recovery flows and retention sweeps have
server support and minimal UI. See the TODO notes in `docs/ZERO-KNOWLEDGE.md`.
