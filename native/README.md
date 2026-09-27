# WebAssembly artifacts

```bash
npm run wasm        # also runs as step 1 of `npm run build`
```

Output: `public/wasm/sieve.wasm` and `src/generated/artifacts.json` (size + SHA-256, which the
browser verifies after download).

## Two build paths

### With wasi-sdk — the real one

```bash
# Linux
curl -L https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-27/wasi-sdk-27.0-x86_64-linux.tar.gz \
  | sudo tar xz -C /opt
sudo mv /opt/wasi-sdk-27.0-x86_64-linux /opt/wasi-sdk

# macOS (Homebrew has it)
brew install wasi-sdk

export WASI_SDK_PATH=/opt/wasi-sdk
npm run wasm
```

`native/build.mjs` finds clang and compiles `sieve.c` for `wasm32-wasi` with `-O2`, LTO,
`--gc-sections` and `--strip-all`.

`sieve.c` is ordinary freestanding C. `cc sieve.c -o sieve && ./sieve 2000000` works natively
and prints the same thing — the browser is just another target, and the shim in
`src/client/demos/wasi.ts` is the libc it links against at runtime.

### Without it — the generated fallback

If no clang is found, the build emits a functionally equivalent module directly, using a small
WebAssembly encoder in `native/wasm-encode.mjs`. A fresh clone therefore runs the C demo
without first downloading a 100 MB toolchain.

Both paths export `_start` and import the same four WASI functions, so the shim cannot tell
them apart — which means the fallback genuinely exercises the same code path the real artifact
does, rather than being a mock.

Differences worth knowing:

| | wasi-sdk | generated |
| --- | --- | --- |
| Source | `sieve.c` | `buildFallbackModule()` in `build.mjs` |
| Algorithm | Segmented sieve | Flat sieve |
| Upper bound | 200,000,000 | 5,000,000 (clamped, not trapped) |
| Size | ~15 KB | 897 bytes |
| libc | wasi-libc | none — raw `fd_write` |

The generated module is hand-encoded rather than compiled, so the segmented version was not
worth the opcodes. `sieve.c` remains the reference implementation.

## `wasm-encode.mjs`

A ~200-line encoder covering the sections a WASI command module needs: types, imports,
functions, memory, exports, code and data. No optimiser, no validator, no name section.

The binary format is a handful of LEB128 vectors — about as complicated as a JSON serialiser.
It exists so the repository has no build-time dependency on a toolchain that most people
cloning it will not have installed.

## Tests

```bash
node --test --experimental-strip-types test/wasi.test.ts
```

Runs the real artifact through the real shim and checks π(100) = 25, π(1,000) = 168,
π(10,000) = 1,229, π(2,000,000) = 148,933 and π(5,000,000) = 348,513 — plus argument clamping,
non-numeric input, the output limit, `fd_read`, and that unimplemented syscalls return `ENOSYS`
rather than trapping.

If you change `sieve.c`, these values do not change. They are mathematics, not fixtures.

## Adding another artifact

1. Write the C in `native/`.
2. Add it to the clang invocation in `build.mjs` and to the manifest it writes.
3. Reference it from a demo in `src/config/demos.ts`:

```ts
artifact: {
  url: '/wasm/yours.wasm',
  bytes: manifest['yours.wasm'].bytes,
  sha256: manifest['yours.wasm'].sha256,
}
```

If it needs syscalls the shim does not implement, add them to
`src/client/demos/wasi.ts`. Anything unimplemented currently returns `ENOSYS`, so a program
using an unsupported call degrades rather than trapping — check stderr before assuming the
module is broken.

## Limits of the shim

No filesystem (`path_open` → `ENOENT`), no network (`sock_*` → `ENOSYS`), no threads
(`poll_oneoff` → `ENOSYS`). `clock_time_get` is deliberately millisecond-resolution: a
high-resolution timer in a shared context is the raw material for cache-timing side channels,
and a sieve benchmark does not need better. `random_get` is a real CSPRNG.
