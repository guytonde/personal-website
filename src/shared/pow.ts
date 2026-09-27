/**
 * Hashcash-style proof of work, and the key derivation bound to it.
 *
 * Purpose, stated precisely: make retrieving the resume cost measurable CPU
 * per section, per client, so that fetching it once is unnoticeable and
 * fetching it ten thousand times is not. It is a cost function, not an
 * authentication mechanism, and it does not make anything secret.
 *
 * Shared between the browser (solve) and the Worker (verify) so the two can
 * never disagree about what a valid solution is.
 */

import { concatBytes, leadingZeroBits, utf8 } from './encoding';
import { deriveAesKey, sha256 } from './webcrypto';

/**
 * Difficulty is in leading zero *bits*, so each step doubles the work.
 *
 * Calibrated against Web Crypto as the browser actually runs it, which is the
 * only SHA-256 the solver may use (no hand-written hash). Measured in a Web
 * Worker in desktop Edge: ~19 µs per hash awaited one at a time, ~11 µs when
 * batched (see SOLVE_BATCH). A phone is slower again, perhaps 2-4x.
 *
 *   14 bits ~ 16k hashes per section  ~ 0.2 s  → ~1 s for five sections
 *   17 bits ~ 131k hashes per section ~ 1.4 s  → ~7 s for five sections
 *
 * These numbers used to be 17 and 20, sized for native-speed hashing (~1 µs).
 * In a browser that meant 12+ seconds for a page promising "a second or two",
 * and a request timeout on slower machines.
 *
 * Either way this is a speed bump, not a wall: a scraper hashing natively
 * clears 17 bits in milliseconds. What it buys is that fetching the resume
 * requires executing JavaScript and holding a fresh single-use ticket per
 * section, which together with the rate limits is what stops the cheap crawl.
 */
export const POW_DIFFICULTY = {
  normal: 0,
  'scraper-resistant': 14,
  'high-friction': 17,
} as const;

/**
 * Candidates hashed concurrently per round. Each `crypto.subtle.digest` is an
 * async round trip whose overhead dwarfs the hash itself; issuing a batch
 * together amortises it. 64 was fastest in measurement; much larger batches
 * got slower again from allocation pressure.
 */
const SOLVE_BATCH = 64;

export const POW_LABEL = 'resume/section/v1';

/**
 * The exact bytes hashed. Both sides call this; there is no second definition.
 * Index is included so a solution for one section cannot be reused for another.
 */
export function powPreimage(seed: Uint8Array, index: number, nonce: string): Uint8Array {
  return concatBytes(seed, utf8(`:${index}:${nonce}`));
}

export async function powDigest(seed: Uint8Array, index: number, nonce: string): Promise<Uint8Array> {
  return sha256(powPreimage(seed, index, nonce));
}

export async function verifyPow(
  seed: Uint8Array,
  index: number,
  nonce: string,
  difficulty: number
): Promise<boolean> {
  if (difficulty <= 0) return true;
  // Bound the nonce length: an unbounded string is free memory for the caller
  // and a hashing cost for us.
  if (nonce.length === 0 || nonce.length > 32) return false;
  const digest = await powDigest(seed, index, nonce);
  return leadingZeroBits(digest) >= difficulty;
}

/**
 * Solve. Runs in a Web Worker so a slow device does not freeze the page.
 *
 * `onProgress` is called every 4096 attempts; the caller uses it to show that
 * something is happening and to honour an abort.
 */
export async function solvePow(
  seed: Uint8Array,
  index: number,
  difficulty: number,
  options: { signal?: { aborted: boolean }; onProgress?: (attempts: number) => void } = {}
): Promise<string> {
  if (difficulty <= 0) return '0';

  let attempts = 0;
  // Random start, so two clients solving the same challenge do not walk the
  // same nonce space and produce identical work.
  let nonce = Math.floor(Math.random() * 0xffffffff);

  for (;;) {
    const candidates: string[] = [];
    for (let i = 0; i < SOLVE_BATCH; i++) {
      candidates.push(nonce.toString(36));
      nonce = (nonce + 1) >>> 0;
    }

    const digests = await Promise.all(candidates.map((c) => powDigest(seed, index, c)));
    // Checked in order, so the result does not depend on which digest the
    // engine happened to finish first.
    for (let i = 0; i < digests.length; i++) {
      if (leadingZeroBits(digests[i]!) >= difficulty) return candidates[i]!;
    }

    attempts += SOLVE_BATCH;
    if (attempts % 4096 === 0) {
      options.onProgress?.(attempts);
      if (options.signal?.aborted) throw new Error('proof-of-work aborted');
    }
    // Refuse to spin forever on a difficulty somebody typo'd.
    if (attempts > 1 << 26) throw new Error('proof-of-work exceeded the attempt ceiling');
  }
}

/**
 * Derive the key a section's ciphertext is encrypted under.
 *
 * The key depends on the winning nonce, so a captured response body is
 * unreadable without the solution that produced it. Note what this does *not*
 * do: the client that did the work holds the key and the plaintext. This binds
 * ciphertext to effort; it does not keep a secret from the requester.
 */
export async function deriveSectionKey(
  seed: Uint8Array,
  index: number,
  nonce: string
): Promise<CryptoKey> {
  const ikm = await sha256(powPreimage(seed, index, nonce));
  return deriveAesKey(ikm, seed, { label: POW_LABEL, context: [index] });
}
