/**
 * Thin wrappers over the Web Crypto API.
 *
 * Nothing here implements a cryptographic primitive. Every operation is
 * delegated to `crypto.subtle`; this file exists only to paper over import
 * formats and to give the call sites names that describe intent.
 *
 * Works unchanged in a browser, a Web Worker and a Cloudflare Worker.
 */

import { concatBytes, timingSafeEqual, utf8 } from './encoding';

// ------------------------------------------------------------ the one cast

/**
 * A single typed view of `crypto.subtle`.
 *
 * This module is compiled twice: once against DOM lib types for the browser,
 * once against `@cloudflare/workers-types` for the Worker. Those two describe
 * the same runtime API with different type names (`KeyUsage` vs a string
 * union, `public` vs `$public` on the X25519 parameters, `exportKey` returning
 * a union), so code written against either set fails to compile under the
 * other.
 *
 * Rather than scatter casts through every call site, the whole surface is
 * narrowed once, here, to the shape both runtimes actually implement. This is
 * the only unchecked boundary in the cryptography code, it is four lines long,
 * and every function below is fully typed against it.
 */
export type Usage = 'encrypt' | 'decrypt' | 'sign' | 'verify' | 'deriveKey' | 'deriveBits' | 'wrapKey' | 'unwrapKey';

interface SubtleFacade {
  generateKey(alg: unknown, extractable: boolean, usages: readonly Usage[]): Promise<CryptoKey | CryptoKeyPair>;
  importKey(
    format: 'raw' | 'pkcs8' | 'spki' | 'jwk',
    keyData: ArrayBuffer | Record<string, unknown>,
    alg: unknown,
    extractable: boolean,
    usages: readonly Usage[]
  ): Promise<CryptoKey>;
  exportKey(format: 'raw' | 'pkcs8' | 'spki', key: CryptoKey): Promise<ArrayBuffer>;
  exportKey(format: 'jwk', key: CryptoKey): Promise<{ x?: string; d?: string; [k: string]: unknown }>;
  deriveBits(alg: unknown, key: CryptoKey, length: number): Promise<ArrayBuffer>;
  deriveKey(
    alg: unknown,
    base: CryptoKey,
    derived: unknown,
    extractable: boolean,
    usages: readonly Usage[]
  ): Promise<CryptoKey>;
  encrypt(alg: unknown, key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer>;
  decrypt(alg: unknown, key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer>;
  sign(alg: unknown, key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer>;
  verify(alg: unknown, key: CryptoKey, signature: ArrayBuffer, data: ArrayBuffer): Promise<boolean>;
  digest(alg: string, data: ArrayBuffer): Promise<ArrayBuffer>;
}

const subtle = crypto.subtle as unknown as SubtleFacade;

/** Shared with src/server/auth/webauthn.ts, which needs ECDSA and RSA too. */
export { subtle as subtleCrypto };
export type { SubtleFacade };

// ---------------------------------------------------------------- DER prefixes

/**
 * PKCS#8 and SPKI wrappers for the modern curves.
 *
 * Web Crypto will import a raw 32-byte X25519/Ed25519 *public* key in most
 * engines, but private keys must be PKCS#8 everywhere, and a few engines still
 * refuse `raw` for public keys. Both structures are fixed-length for these
 * algorithms, so prepending a constant prefix is exact — not a hand-rolled
 * ASN.1 encoder.
 *
 *   X25519  OID 1.3.101.110 -> 06 03 2B 65 6E
 *   Ed25519 OID 1.3.101.112 -> 06 03 2B 65 70
 */
const PKCS8_PREFIX = {
  X25519: new Uint8Array([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
  ]),
  Ed25519: new Uint8Array([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
  ]),
} as const;

const SPKI_PREFIX = {
  X25519: new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]),
  Ed25519: new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]),
} as const;

export type CurveName = keyof typeof PKCS8_PREFIX;

// ------------------------------------------------------------- availability

export interface CryptoSupport {
  readonly subtle: boolean;
  readonly x25519: boolean;
  readonly ed25519: boolean;
}

let cachedSupport: CryptoSupport | null = null;

/**
 * Probe for the algorithms the vault needs.
 *
 * X25519 and Ed25519 in Web Crypto are recent. Rather than throwing an opaque
 * `NotSupportedError` deep inside an enrolment flow, detect once and let the
 * UI say plainly that this browser cannot participate.
 */
export async function detectCryptoSupport(): Promise<CryptoSupport> {
  if (cachedSupport) return cachedSupport;

  const hasSubtle = typeof crypto !== 'undefined' && typeof crypto.subtle?.generateKey === 'function';
  let x25519 = false;
  let ed25519 = false;

  if (hasSubtle) {
    for (const [name, set] of [
      ['X25519', (v: boolean) => (x25519 = v)],
      ['Ed25519', (v: boolean) => (ed25519 = v)],
    ] as const) {
      try {
        await subtle.generateKey(
          { name },
          false,
          name === 'X25519' ? ['deriveBits'] : ['sign', 'verify']
        );
        set(true);
      } catch {
        set(false);
      }
    }
  }

  cachedSupport = { subtle: hasSubtle, x25519, ed25519 };
  return cachedSupport;
}

// ----------------------------------------------------------------- key import

export async function importPublicKey(
  curve: CurveName,
  raw: Uint8Array,
  usages: readonly Usage[]
): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error(`${curve} public key must be 32 bytes`);
  try {
    return await subtle.importKey('raw', bufferOf(raw), { name: curve }, true, usages);
  } catch {
    // Older engines only accept SPKI for these curves.
    const spki = concatBytes(SPKI_PREFIX[curve], raw);
    return subtle.importKey('spki', bufferOf(spki), { name: curve }, true, usages);
  }
}

export async function importPrivateKeyFromSeed(
  curve: CurveName,
  seed: Uint8Array,
  usages: readonly Usage[],
  extractable = false
): Promise<CryptoKey> {
  if (seed.length !== 32) throw new Error(`${curve} private key seed must be 32 bytes`);
  const pkcs8 = concatBytes(PKCS8_PREFIX[curve], seed);
  return subtle.importKey('pkcs8', bufferOf(pkcs8), { name: curve }, extractable, usages);
}

export async function exportPublicRaw(key: CryptoKey): Promise<Uint8Array> {
  const raw = await subtle.exportKey('raw', key);
  return new Uint8Array(raw);
}

// --------------------------------------------------------------- key exchange

export interface KeyPairRaw {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicKeyRaw: Uint8Array;
}

/**
 * Generate a long-lived device key pair.
 *
 * `extractable: false` is the important argument. The private key becomes a
 * handle that can be stored in IndexedDB and used, but whose bytes JavaScript
 * can never read — so an XSS on this origin cannot exfiltrate the device
 * identity, only borrow it for as long as it runs.
 */
export async function generateDeviceKeyPair(
  curve: CurveName,
  extractable = false
): Promise<KeyPairRaw> {
  const usages: Usage[] = curve === 'X25519' ? ['deriveBits'] : ['sign'];
  const pair = (await subtle.generateKey({ name: curve }, extractable, usages)) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyRaw: await exportPublicRaw(pair.publicKey),
  };
}

/** X25519 raw shared secret. Never used directly as a key — always via HKDF. */
export async function deriveSharedSecret(
  privateKey: CryptoKey,
  peerPublicKey: CryptoKey
): Promise<Uint8Array> {
  const bits = await subtle.deriveBits({ name: 'X25519', public: peerPublicKey }, privateKey, 256);
  return new Uint8Array(bits);
}

// ------------------------------------------------------------------ HKDF/AEAD

export interface KdfContext {
  /** Domain-separation label from KDF_LABELS. */
  readonly label: string;
  /** Extra context bound into the derivation (ids, epoch numbers). */
  readonly context?: readonly (string | number)[];
}

function infoBytes(ctx: KdfContext): Uint8Array {
  const parts = [ctx.label, ...(ctx.context ?? []).map(String)];
  return utf8(parts.join('\u001f'));
}

/** HKDF-SHA256 to a 256-bit AES-GCM key. */
export async function deriveAesKey(
  ikm: Uint8Array,
  salt: Uint8Array,
  ctx: KdfContext,
  extractable = false
): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', bufferOf(ikm), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: bufferOf(salt), info: bufferOf(infoBytes(ctx)) },
    base,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

/** HKDF-SHA256 to raw bytes, for seeding a key pair. */
export async function deriveBytes(
  ikm: Uint8Array,
  salt: Uint8Array,
  ctx: KdfContext,
  length = 32
): Promise<Uint8Array> {
  const base = await subtle.importKey('raw', bufferOf(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: bufferOf(salt), info: bufferOf(infoBytes(ctx)) },
    base,
    length * 8
  );
  return new Uint8Array(bits);
}

export async function importAesKey(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  return subtle.importKey('raw', bufferOf(raw), { name: 'AES-GCM' }, extractable, [
    'encrypt',
    'decrypt',
  ]);
}

export async function aesGcmEncrypt(
  key: CryptoKey,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array
): Promise<Uint8Array> {
  const params: Record<string, unknown> = { name: 'AES-GCM', iv: bufferOf(iv), tagLength: 128 };
  if (aad) params.additionalData = bufferOf(aad);
  return new Uint8Array(await subtle.encrypt(params, key, bufferOf(plaintext)));
}

export async function aesGcmDecrypt(
  key: CryptoKey,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  aad?: Uint8Array
): Promise<Uint8Array> {
  const params: Record<string, unknown> = { name: 'AES-GCM', iv: bufferOf(iv), tagLength: 128 };
  if (aad) params.additionalData = bufferOf(aad);
  return new Uint8Array(await subtle.decrypt(params, key, bufferOf(ciphertext)));
}

// ------------------------------------------------------------------ signatures

export async function signEd25519(privateKey: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privateKey, bufferOf(message)));
}

export async function verifyEd25519(
  publicKey: CryptoKey,
  signature: Uint8Array,
  message: Uint8Array
): Promise<boolean> {
  return subtle.verify({ name: 'Ed25519' }, publicKey, bufferOf(signature), bufferOf(message));
}

// ----------------------------------------------------------------- HMAC / hash

export async function importHmacKey(secret: Uint8Array, usages: readonly Usage[] = ['sign']): Promise<CryptoKey> {
  return subtle.importKey('raw', bufferOf(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

export async function hmacSha256(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.sign('HMAC', key, bufferOf(message)));
}

export async function hmacVerify(
  key: CryptoKey,
  tag: Uint8Array,
  message: Uint8Array
): Promise<boolean> {
  // Compute-and-compare rather than subtle.verify so the comparison is ours
  // and provably constant time across engines.
  const expected = await hmacSha256(key, message);
  return timingSafeEqual(expected, tag);
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest('SHA-256', bufferOf(data)));
}

// ------------------------------------------------------------------ randomness

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/**
 * Unbiased integer in [0, max). Rejection sampling; never `% max`, which
 * skews the low values whenever `max` does not divide 2^32.
 */
export function randomInt(max: number): number {
  if (max <= 0 || max > 0x1_0000_0000) throw new RangeError('max out of range');
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buf = new Uint32Array(1);
  let v: number;
  do {
    crypto.getRandomValues(buf);
    v = buf[0]!;
  } while (v >= limit);
  return v % max;
}

/**
 * `Uint8Array` views into a larger buffer confuse some Web Crypto
 * implementations, which read the whole underlying `ArrayBuffer`. Every
 * `subarray()` in the vault codec is such a view, so normalise at the boundary.
 */
function bufferOf(b: Uint8Array): ArrayBuffer {
  if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength) return b.buffer as ArrayBuffer;
  return b.slice().buffer as ArrayBuffer;
}
