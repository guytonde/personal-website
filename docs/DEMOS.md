# Browser code execution

Four runtimes, one runner, nothing on a server.

```
DemoDefinition → runtime adapter → artifact → input → isolate → RunEvent stream
```

---

## The rule

**No user-submitted code executes on a Cloudflare Worker, ever.** There is no endpoint that
accepts source code, and the runner has no network path that could send it. Running arbitrary
code on your own infrastructure is a bad idea executed competently at best; running it in the
visitor's own browser is the design where "run this" is not an invitation to be compromised.

---

## Two isolates

The choice is made by whether the code is **ours** or **theirs**.

### Web Worker — trusted precompiled WebAssembly

```
C / C++ → wasi-sdk clang → .wasm → Web Worker on this origin
```

We compiled the artifact. The only risk is a runaway loop, and `worker.terminate()` handles
that cleanly, off the main thread.

### Sandboxed iframe — anything the user can edit

```
JavaScript / TypeScript / Python → <iframe sandbox="allow-scripts">
```

`allow-scripts` **without** `allow-same-origin` gives the frame an **opaque origin**. It cannot
read this site's cookies, localStorage or IndexedDB; it cannot touch the parent DOM; and a
request it makes to this site's own API is cross-origin and uncredentialed.

Adding `allow-same-origin` alongside `allow-scripts` would let the frame remove its own sandbox
attribute and reload. The two together are equivalent to no sandbox at all.

### Why user code does not get a Web Worker

A Web Worker cannot be constructed from an opaque origin: the worker script fetch fails the
same-origin check, and `blob:null/...` worker URLs are blocked. So user code runs on the
iframe's main thread.

That is fine. The frame is 1px and invisible, so blocking it blocks nothing anyone can see, and
the parent enforces the timeout by removing the element — which tears down the frame's event
loop and is the only thing that stops a synchronous infinite loop.

**Upgrade path:** serve the sandbox from a genuinely separate origin (a `*.workers.dev`
subdomain, or `sandbox.example.com`). Pass `sandboxPath` to `runDemo()`. The frame is then
same-origin with itself, Web Workers become available, and isolation improves from
"opaque origin" to "different origin entirely".

---

## Timeouts

```ts
timeoutMs: 5_000
```

The implementation is `worker.terminate()` or `iframe.remove()`. That is not a fallback — it is
the mechanism.

Neither WebAssembly nor a JavaScript event loop can be preempted from outside in a browser.
There is no fuel metering, no interrupt, no way to ask a tight loop to stop. Destroying the
isolate is the only option that works, and anything cooperative fails against exactly the code
you most need it to work against.

Output is capped separately (`maxOutputBytes`) so `while(1) console.log()` cannot exhaust
memory before the timeout fires.

---

## The four runtimes

### C and C++ — WASI

`native/sieve.c` compiles to `wasm32-wasi` and runs against a hand-written syscall shim in
`src/client/demos/wasi.ts` — about 200 lines covering the handful of `wasi_snapshot_preview1`
calls a console program actually makes.

Everything unimplemented returns `ENOSYS` rather than trapping. There is no filesystem and no
network: `path_open` returns `ENOENT` because there is nothing to open.

Two deliberate restrictions:

- **`clock_time_get` has millisecond resolution**, not `performance.now()`'s microseconds.
  High-resolution timers are the raw material for cache-timing side channels, and a demo
  benchmarking a sieve does not need better.
- **`random_get` is a real CSPRNG** (`crypto.getRandomValues`), because a demo that seeds a PRNG
  should get real entropy.

The artifact's SHA-256 is recorded at build time in `src/generated/artifacts.json` and verified
in the browser after download.

### Python — Pyodide

Lazily loaded on first run, never before. It is ~10 MB, it is not part of any page bundle, and
no other page on the site can pull it in. That is why it does not appear in the performance
budget.

It runs **inside the sandboxed iframe**, not a Web Worker. Pyodide exposes a `js` module that
can reach the host scope — in a Worker on our own origin that would include credentialed
`fetch` to our API. In the opaque-origin frame it reaches nothing.

By default it comes from jsDelivr, which is the one third-party request this site makes, and
only if you run that demo. To remove it:

```bash
curl -L https://github.com/pyodide/pyodide/releases/download/0.28.3/pyodide-0.28.3.tar.bz2 \
  | tar xj -C public/vendor/
# then in src/config/demos.ts:
export const PYODIDE_BASE_URL = '/vendor/pyodide/';
```

The CSP regenerates without the external origin on the next build.

### JavaScript

`AsyncFunction` rather than `eval` — the snippet gets its own scope instead of leaking bindings
into the frame, and top-level `await` works, which matters because half the interesting demos
are asynchronous.

`window`, `parent`, `top`, `self`, `globalThis` and `document` are shadowed as parameters. That
is defence in depth, not the isolation — the opaque origin is. It mainly stops an accidental
`parent.postMessage` from confusing the runner.

`console` is replaced so output streams to the visible pane rather than a devtools console
nobody has open.

### TypeScript

Types are erased in the browser by `src/client/demos/strip-types.ts`, a ~250-line scanner. The
result runs in the same sandbox as JavaScript.

**It is not a type checker.** It erases annotations; it does not validate them. Errors your
editor catches will reach runtime here, and the demo says so.

Known limitations, all deliberate and all tested:

- `enum` is rejected with a clear message rather than silently producing a `ReferenceError` —
  enums emit runtime code, so erasure is the wrong operation.
- Parameter properties (`constructor(private x: number)`) are not expanded. They are the one
  construct that cannot be erased, which is also why this codebase does not use them.
- Decorators pass through untouched.
- `a < b > (c)` is read as a generic call. It is genuinely ambiguous without a type checker, and
  every fast erasure tool makes the same choice.

If you want real transpilation, `esbuild-wasm` is the drop-in: lazily load it in
`src/client/demos/sandbox-host.ts` and replace the `stripTypes` call. The adapter interface
does not change. It was not the default because it is ~11 MB to erase annotations from a
fifty-line example, and `test/strip-types.test.ts` demonstrates the scanner handles the cases
that actually appear.

---

## Adding a demo

One entry in `src/config/demos.ts`:

```ts
{
  id: 'my-demo',
  title: 'What it shows',
  blurb: 'One sentence.',
  runtime: 'javascript',       // wasi | python | javascript | typescript
  timeoutMs: 5_000,
  maxOutputBytes: 32 * 1024,
  source: {
    language: 'javascript',
    editable: true,
    note: 'Anything the reader should know before pressing Run.',
    code: `console.log("hello");`,
  },
}
```

It appears at `/projects/demos` automatically, and can be attached to a project page with
`demo: 'my-demo'` in `src/config/projects.ts`.

**Zero JavaScript cost.** The panel reads what it needs from `data-` attributes on the rendered
element rather than importing the registry, so the demo source ships once — in the HTML, where
it is already visible — and never in a bundle.

## Adding a runtime

1. A case in `runtime` and an entry in `ISOLATE_FOR_RUNTIME` (`src/shared/demos.ts`).
2. A branch in `src/client/demos/sandbox-host.ts` (user code) or a worker like
   `wasi-worker.ts` (trusted artifacts).
3. Emit `RunEvent`s. The collector, timeout and output handling are shared.

---

## Building the WebAssembly artifacts

```bash
npm run wasm
```

**With wasi-sdk** — compiles `native/sieve.c` with clang:

```bash
export WASI_SDK_PATH=/opt/wasi-sdk
npm run wasm
```

**Without it** — emits a functionally equivalent module directly, via a small WebAssembly
encoder in `native/wasm-encode.mjs`, so a fresh clone runs the C demo without a 100 MB
download. Both paths export `_start` and import the same WASI functions; the shim cannot tell
them apart, which means the fallback genuinely exercises the same code path.

`test/wasi.test.ts` runs the real artifact through the real shim and checks π(100) = 25,
π(2,000,000) = 148,933 and π(5,000,000) = 348,513, plus argument clamping and the output limit.

See [native/README.md](../native/README.md).

---

## What a demo cannot do

- Reach the server with your source (no endpoint accepts it)
- Read this site's cookies, storage or DOM (opaque origin)
- Make a credentialed request to this site's API (cross-origin from the frame)
- Run past its timeout (the isolate is destroyed)
- Exhaust memory with output (capped, then truncated)
- Open a file or a socket from WASI (`ENOENT` / `ENOSYS`)

## What it can do

- Use CPU for the duration of its timeout
- Make uncredentialed cross-origin requests that the CSP's `connect-src` allows
- Crash itself
