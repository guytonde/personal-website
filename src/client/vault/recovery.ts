/**
 * Account recovery.
 *
 * The recovery key is the answer to "my only phone fell in a lake". Because
 * the server holds no key material, there is nobody to ask for a reset — so
 * the user must hold a secret themselves, offline, from the moment they join.
 *
 * Encoding is Crockford base32 rather than BIP-39. A 2048-word list costs
 * ~13 KB on a page whose entire JavaScript budget is 8 KB, and Crockford's
 * alphabet already excludes I, L, O and U, folds case, and treats 1/I and 0/O
 * as equivalent on input — which covers the realistic transcription errors.
 * Swapping in BIP-39 later only changes this file.
 */

import { concatBytes, utf8 } from '../../shared/encoding';
import { KDF_LABELS } from '../../shared/vault-format';
import {
  deriveBytes,
  importPrivateKeyFromSeed,
  exportPublicRaw,
  randomBytes,
  sha256,
} from '../../shared/webcrypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_KEY_BYTES = 32;
const CHECKSUM_BYTES = 2;
const GROUP = 5;

/** Crockford's documented ambiguity folding. */
function normalizeChar(c: string): string {
  const u = c.toUpperCase();
  if (u === 'I' || u === 'L') return '1';
  if (u === 'O') return '0';
  if (u === 'U') return 'V';
  return u;
}

function encodeBase32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

function decodeBase32(text: string): Uint8Array {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const raw of text) {
    if (raw === '-' || raw === ' ' || raw === '\n' || raw === '\r' || raw === '\t') continue;
    const idx = ALPHABET.indexOf(normalizeChar(raw));
    if (idx < 0) throw new RecoveryKeyError('recovery key contains an unrecognised character');
    acc = (acc << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export class RecoveryKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryKeyError';
  }
}

/** Raw 256-bit account recovery key. Never sent anywhere. */
export type AccountRecoveryKey = Uint8Array & { readonly __ark?: never };

export function generateRecoveryKey(): AccountRecoveryKey {
  return randomBytes(RECOVERY_KEY_BYTES);
}

/**
 * Render as `XXXXX-XXXXX-...`, with a truncated SHA-256 checksum appended so a
 * mistyped key fails immediately rather than silently deriving the wrong
 * device and producing an unexplained decryption failure ten steps later.
 */
export async function formatRecoveryKey(ark: AccountRecoveryKey): Promise<string> {
  const check = (await sha256(ark)).subarray(0, CHECKSUM_BYTES);
  const body = encodeBase32(concatBytes(ark, check));
  return (body.match(new RegExp(`.{1,${GROUP}}`, 'g')) ?? []).join('-');
}

export async function parseRecoveryKey(input: string): Promise<AccountRecoveryKey> {
  const bytes = decodeBase32(input.trim());
  if (bytes.length < RECOVERY_KEY_BYTES + CHECKSUM_BYTES) {
    throw new RecoveryKeyError('recovery key is too short — check for missing characters');
  }
  const ark = bytes.subarray(0, RECOVERY_KEY_BYTES);
  const given = bytes.subarray(RECOVERY_KEY_BYTES, RECOVERY_KEY_BYTES + CHECKSUM_BYTES);
  const expected = (await sha256(ark)).subarray(0, CHECKSUM_BYTES);
  for (let i = 0; i < CHECKSUM_BYTES; i++) {
    if (given[i] !== expected[i]) {
      throw new RecoveryKeyError('recovery key checksum failed — it was mistyped or is not yours');
    }
  }
  return ark;
}

/**
 * The recovery key behaves as a virtual device.
 *
 * Every epoch is wrapped to this X25519 key alongside the real devices, so
 * recovery is an ordinary unwrap rather than a special server-side path. The
 * server stores only the public halves and cannot tell this apart from a phone.
 */
export interface RecoveryIdentity {
  readonly deviceId: string;
  readonly kemPrivate: CryptoKey;
  readonly kemPublicRaw: Uint8Array;
  readonly sigPrivate: CryptoKey;
  readonly sigPublicRaw: Uint8Array;
}

export async function deriveRecoveryIdentity(
  ark: AccountRecoveryKey,
  accountId: string
): Promise<RecoveryIdentity> {
  const salt = utf8(accountId);

  const kemSeed = await deriveBytes(ark, salt, { label: KDF_LABELS.recoveryKem, context: [accountId] });
  const sigSeed = await deriveBytes(ark, salt, { label: KDF_LABELS.recoverySig, context: [accountId] });

  const kemPrivate = await importPrivateKeyFromSeed('X25519', kemSeed, ['deriveBits']);
  const sigPrivate = await importPrivateKeyFromSeed('Ed25519', sigSeed, ['sign']);

  // Web Crypto cannot hand back the public half of an imported private key, so
  // re-derive both halves as an extractable pair purely to read the public key.
  const kemPublicRaw = await publicFromSeed('X25519', kemSeed);
  const sigPublicRaw = await publicFromSeed('Ed25519', sigSeed);

  // Stable, deterministic identifier: the same recovery key always names the
  // same virtual device, so re-running recovery is idempotent.
  const idBytes = (await sha256(concatBytes(utf8('recovery-device'), kemPublicRaw))).subarray(0, 12);
  const deviceId = encodeBase32(idBytes);

  return { deviceId, kemPrivate, kemPublicRaw, sigPrivate, sigPublicRaw };
}

async function publicFromSeed(curve: 'X25519' | 'Ed25519', seed: Uint8Array): Promise<Uint8Array> {
  const priv = await importPrivateKeyFromSeed(
    curve,
    seed,
    curve === 'X25519' ? ['deriveBits'] : ['sign'],
    true
  );
  const jwk = await crypto.subtle.exportKey('jwk', priv);
  if (!jwk.x) throw new RecoveryKeyError('unable to derive the recovery public key in this browser');
  // JWK `x` is the base64url public key for both curves.
  const pub = jwk.x.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pub.padEnd(Math.ceil(pub.length / 4) * 4, '='));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (out.length !== 32) throw new RecoveryKeyError('unexpected public key length');
  return out;
}

export { exportPublicRaw };
