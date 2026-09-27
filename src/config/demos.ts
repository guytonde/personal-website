/**
 * Demo registry.
 *
 * Adding a demo is adding an entry here. The runner reads `runtime` to pick an
 * adapter and `ISOLATE_FOR_RUNTIME` to pick where it executes; no component
 * knows about any individual demo.
 */

import runtimes from './runtimes.json';
import type { DemoDefinition } from '../shared/demos';
import artifacts from '../generated/artifacts.json';

/**
 * Sizes and digests come from the build, not from a number typed by hand.
 * `native/build.mjs` regenerates src/generated/artifacts.json on every
 * `npm run wasm`, so the integrity check the browser performs can never drift
 * from the bytes actually deployed.
 */
const sieve = artifacts['sieve.wasm'];

/**
 * Where Pyodide is fetched from.
 *
 * Defaults to jsDelivr so the Python demo works on a fresh clone. Self-hosting
 * is better — it removes a third-party origin from the CSP and stops a CDN
 * learning which of your visitors opened the Python demo. `npm run vendor:pyodide`
 * downloads it into R2 or /public; then set this to that path.
 */
export const PYODIDE_BASE_URL: string = runtimes.pyodideBaseUrl;

export const demos: readonly DemoDefinition[] = [
  // ----------------------------------------------------------------- C/WASI
  {
    id: 'sieve-c',
    title: 'Prime sieve in C',
    blurb:
      'A segmented sieve of Eratosthenes, compiled ahead of time to WASI-targeted WebAssembly ' +
      'and executed in a Web Worker against a hand-written syscall shim.',
    runtime: 'wasi',
    runtimeWeight: 'small',
    artifact: {
      url: '/wasm/sieve.wasm',
      bytes: sieve.bytes,
      ...(sieve.sha256 ? { sha256: sieve.sha256 } : {}),
    },
    args: ['2000000'],
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
    source: {
      language: 'c',
      editable: false,
      note:
        'Compiled with wasi-sdk clang at build time. The editor is read-only because the ' +
        'artifact is precompiled — there is no C compiler in your browser. Change the argument ' +
        'below to change the upper bound.',
      code: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Segmented sieve: counts primes below N without allocating N bits at once. */
static int count_primes(long n) {
  if (n < 2) return 0;

  long limit = 1;
  while ((limit + 1) * (limit + 1) <= n) limit++;

  char *base = calloc(limit + 1, 1);
  long *primes = malloc(sizeof(long) * (limit + 1));
  long np = 0;

  for (long i = 2; i <= limit; i++) {
    if (base[i]) continue;
    primes[np++] = i;
    for (long j = i * i; j <= limit; j += i) base[j] = 1;
  }

  const long SEG = 1 << 16;
  char *seg = malloc(SEG);
  long count = 0;

  for (long lo = 2; lo <= n; lo += SEG) {
    long hi = lo + SEG - 1;
    if (hi > n) hi = n;
    memset(seg, 0, SEG);

    for (long k = 0; k < np; k++) {
      long p = primes[k];
      if (p * p > hi) break;
      long start = (lo + p - 1) / p * p;
      if (start < p * p) start = p * p;
      for (long j = start; j <= hi; j += p) seg[j - lo] = 1;
    }

    for (long j = lo; j <= hi; j++) if (!seg[j - lo]) count++;
  }

  free(seg); free(primes); free(base);
  return (int)count;
}

int main(int argc, char **argv) {
  long n = argc > 1 ? atol(argv[1]) : 1000000;
  if (n < 0 || n > 200000000L) {
    fprintf(stderr, "n out of range\\n");
    return 1;
  }
  printf("counting primes below %ld\\n", n);
  printf("pi(%ld) = %d\\n", n, count_primes(n));
  return 0;
}`,
    },
  },

  // ------------------------------------------------------------------ Python
  {
    id: 'crypto-python',
    title: 'Birthday collisions in Python',
    blurb:
      'Pyodide, lazily loaded the moment you press Run and never before. Demonstrates why a ' +
      '64-bit truncated hash is not a safe identifier.',
    runtime: 'python',
    runtimeWeight: 'large',
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
    source: {
      language: 'python',
      editable: true,
      note:
        'The Python runtime is roughly 10 MB and downloads only when this demo runs. It is not ' +
        'part of any page bundle, and no other page on this site can pull it in.',
      code: `import hashlib, math, os

def truncated_collision(bits, trials=200_000):
    """Find the first collision in a hash truncated to \`bits\` bits."""
    seen = {}
    mask = (1 << bits) - 1
    for i in range(trials):
        payload = os.urandom(16)
        h = int.from_bytes(hashlib.sha256(payload).digest()[:8], "big") & mask
        if h in seen:
            return i, h
        seen[h] = payload
    return None, None

for bits in (24, 32, 40):
    expected = math.sqrt(math.pi / 2) * 2 ** (bits / 2)
    n, h = truncated_collision(bits)
    if n is None:
        print(f"{bits:>3} bits: no collision in the trial budget "
              f"(expected around {expected:,.0f} draws)")
    else:
        print(f"{bits:>3} bits: collided after {n:,} draws "
              f"(expected around {expected:,.0f})")

print()
print("The birthday bound is sqrt(pi/2) * 2^(n/2), not 2^n.")
print("Truncating SHA-256 to 64 bits gives you ~2^32 of collision resistance.")`,
    },
  },

  // -------------------------------------------------------------- JavaScript
  {
    id: 'scheduler-js',
    title: 'Cooperative scheduling in JavaScript',
    blurb:
      'Runs in a sandboxed iframe with an opaque origin. Shows why chunking work beats a long ' +
      'synchronous loop, and why the timeout below can still save you.',
    runtime: 'javascript',
    runtimeWeight: 'none',
    timeoutMs: 5_000,
    maxOutputBytes: 32 * 1024,
    source: {
      language: 'javascript',
      editable: true,
      note:
        'This iframe has no access to the page around it: no cookies, no storage, no DOM. Try ' +
        'an infinite loop — the runner destroys the isolate when the timeout expires and the ' +
        'page you are reading stays responsive.',
      code: `// Long tasks are the thing that actually makes pages feel broken.
// Anything over 50ms blocks input; this measures the difference.

function work(n) {
  let acc = 0;
  for (let i = 0; i < n; i++) acc += Math.sqrt(i) % 7;
  return acc;
}

function timed(label, fn) {
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  console.log(label.padEnd(28), ms.toFixed(1).padStart(7) + "ms");
  return out;
}

timed("one 8M-iteration task", () => work(8e6));

// The same work, split so the event loop can breathe between slices.
async function chunked(total, slice) {
  let acc = 0;
  let longest = 0;
  for (let done = 0; done < total; done += slice) {
    const t0 = performance.now();
    acc += work(Math.min(slice, total - done));
    longest = Math.max(longest, performance.now() - t0);
    await new Promise((r) => setTimeout(r, 0));
  }
  return longest;
}

const longest = await timed("chunked into 250k slices", () => chunked(8e6, 250_000));
console.log();
console.log("longest single task:", longest.toFixed(1) + "ms");
console.log(longest < 50
  ? "Under 50ms — input stays responsive throughout."
  : "Still over 50ms. Use smaller slices.");`,
    },
  },

  // -------------------------------------------------------------- TypeScript
  {
    id: 'types-ts',
    title: 'Branded types in TypeScript',
    blurb:
      'Type annotations are stripped in the browser, then the result executes in the same ' +
      'sandboxed iframe. Shows the pattern this codebase uses for opaque identifiers.',
    runtime: 'typescript',
    runtimeWeight: 'none',
    timeoutMs: 5_000,
    maxOutputBytes: 32 * 1024,
    source: {
      language: 'typescript',
      editable: true,
      note:
        'Types are erased by a small in-browser stripper, not a full compiler — it handles the ' +
        'annotation syntax, not type checking. Errors your editor would catch will reach ' +
        'runtime here.',
      code: `// The bug this prevents: passing a FamilyId where a DeviceId belongs.
// Both are strings, so the compiler has nothing to object to — unless you
// give it something.

type Brand<T, B extends string> = T & { readonly __brand: B };

type FamilyId = Brand<string, "FamilyId">;
type DeviceId = Brand<string, "DeviceId">;

const familyId = (s: string): FamilyId => s as FamilyId;
const deviceId = (s: string): DeviceId => s as DeviceId;

function objectKey(family: FamilyId, device: DeviceId, seq: number): string {
  return \`f/\${family}/d/\${device}/\${seq}\`;
}

const f: FamilyId = familyId("7Q2M9");
const d: DeviceId = deviceId("K4T1X");

console.log(objectKey(f, d, 1));

// Uncomment the next line. Your editor rejects it; this runtime does not,
// because stripping types is not type checking.
// console.log(objectKey(d, f, 2));

interface Fix {
  readonly t: number;
  readonly lat: number;
  readonly lon: number;
  readonly acc: number;
}

const fixes: readonly Fix[] = [
  { t: Date.now(), lat: 30.2672, lon: -97.7431, acc: 12 },
  { t: Date.now() + 60_000, lat: 30.2685, lon: -97.7419, acc: 8 },
];

// Reduce precision before encryption — afterwards is far too late.
const coarse = fixes.map((fix): Fix => ({
  ...fix,
  lat: Math.round(fix.lat * 1e3) / 1e3,
  lon: Math.round(fix.lon * 1e3) / 1e3,
}));

console.log();
for (const fix of coarse) {
  console.log(new Date(fix.t).toISOString(), fix.lat, fix.lon, \`±\${fix.acc}m\`);
}
console.log();
console.log("3 decimal places is about 110m of ambiguity at the equator.");`,
    },
  },

  // ------------------------------------------- vault envelope (JS, real code)
  {
    id: 'vault-envelope',
    title: 'Wrap and unwrap an epoch key',
    blurb:
      'The actual envelope construction the location vault uses, running against your browser’s ' +
      'Web Crypto implementation. Nothing here is a mock.',
    runtime: 'javascript',
    runtimeWeight: 'none',
    timeoutMs: 15_000,
    maxOutputBytes: 32 * 1024,
    source: {
      language: 'javascript',
      editable: true,
      note:
        'If this fails, your browser lacks X25519 in Web Crypto — which is exactly the check the ' +
        'real enrolment flow performs before letting you join a family.',
      code: `// Ephemeral-static X25519 -> HKDF-SHA256 -> AES-256-GCM.
// This is the construction in src/client/vault/vault.ts, minus the framing.

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");

try {
  await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
} catch {
  console.error("This browser has no X25519 in Web Crypto. The vault cannot run here.");
  throw new Error("unsupported");
}

// A family device. In the real system this private key is non-extractable
// and lives in IndexedDB; it never exists as bytes in the JS heap.
const device = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
const devicePubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", device.publicKey));
console.log("device X25519 public :", hex(devicePubRaw).slice(0, 32) + "...");

// The secret every member shares for this epoch.
const epochKey = crypto.getRandomValues(new Uint8Array(32));
console.log("epoch key            :", hex(epochKey).slice(0, 32) + "...");

// --- wrap -----------------------------------------------------------------
const ephemeral = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
const sharedWrap = await crypto.subtle.deriveBits(
  { name: "X25519", public: device.publicKey }, ephemeral.privateKey, 256);

async function wrapKeyFrom(shared, epoch, deviceId) {
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256",
      salt: enc.encode("family-7Q2M9"),
      info: enc.encode(["vault/epoch-wrap/v1", epoch, deviceId].join("\\u001f")) },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const iv = crypto.getRandomValues(new Uint8Array(12));
const wrapKey = await wrapKeyFrom(sharedWrap, 4, "K4T1X");
const envelope = new Uint8Array(await crypto.subtle.encrypt(
  { name: "AES-GCM", iv }, wrapKey, epochKey));

console.log("envelope             :", envelope.length, "bytes (32 key + 16 tag)");
console.log();

// --- unwrap ---------------------------------------------------------------
// The device derives the SAME shared secret from the other side of the
// exchange. Note that the ephemeral private key is never transmitted.
const ephPubImported = await crypto.subtle.importKey(
  "raw", await crypto.subtle.exportKey("raw", ephemeral.publicKey),
  { name: "X25519" }, true, []);

const sharedOpen = await crypto.subtle.deriveBits(
  { name: "X25519", public: ephPubImported }, device.privateKey, 256);

console.log("shared secrets match :", hex(sharedWrap) === hex(sharedOpen));

const openKey = await wrapKeyFrom(sharedOpen, 4, "K4T1X");
const recovered = new Uint8Array(await crypto.subtle.decrypt(
  { name: "AES-GCM", iv }, openKey, envelope));

console.log("epoch key recovered  :", hex(recovered) === hex(epochKey));
console.log();

// --- and what an attacker gets -------------------------------------------
const wrongDevice = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
const wrongShared = await crypto.subtle.deriveBits(
  { name: "X25519", public: ephPubImported }, wrongDevice.privateKey, 256);
const wrongKey = await wrapKeyFrom(wrongShared, 4, "K4T1X");

try {
  await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrongKey, envelope);
  console.error("decrypted with the wrong key — that would be a catastrophe");
} catch {
  console.log("revoked device       : cannot open this envelope");
  console.log();
  console.log("That is the whole removal mechanism: mint a new epoch, wrap it");
  console.log("to the remaining devices only. No server cooperation required,");
  console.log("and no server involvement possible.");
}`,
    },
  },
];

export const demoById = (id: string): DemoDefinition | undefined => demos.find((d) => d.id === id);
