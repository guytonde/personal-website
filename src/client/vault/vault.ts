/**
 * End-to-end encryption for family location data.
 *
 * Everything in this file runs in the browser. The server never executes any
 * of it, never receives a key, and never sees a plaintext coordinate.
 *
 * Key hierarchy
 * -------------
 *
 *   Account Recovery Key (ARK)      256 random bits, shown once, user-held
 *     |-- HKDF -> recovery X25519   a virtual device that every epoch is also wrapped to
 *     '-- HKDF -> recovery Ed25519  signs enrolments performed during recovery
 *
 *   Device keys                     generated on-device, non-extractable
 *     |-- X25519 (KEM)              receives wrapped epoch keys
 *     '-- Ed25519 (identity)        signs every object this device uploads
 *
 *   Epoch key  E_n                  256 random bits per epoch, per family
 *     wrapped to each member device via X25519 + HKDF + AES-GCM
 *
 *   Blob content key                HKDF(E_n, random salt) -> AES-256-GCM
 *
 * A new epoch is minted on every membership change. See `docs/ZERO-KNOWLEDGE.md`
 * for exactly what that does and does not accomplish for a removed member.
 */

import { concatBytes, fromUtf8, utf8 } from '../../shared/encoding';
import {
  AES_GCM_IV_BYTES,
  EPOCH_KEY_BYTES,
  HKDF_SALT_BYTES,
  KDF_LABELS,
  type LocationBatch,
  encodeBlob,
  encodeEnvelope,
  padPlaintext,
  parseBlob,
  parseEnvelope,
  unpadPlaintext,
} from '../../shared/vault-format';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveAesKey,
  deriveSharedSecret,
  exportPublicRaw,
  generateDeviceKeyPair,
  importAesKey,
  importPublicKey,
  randomBytes,
  signEd25519,
  verifyEd25519,
} from '../../shared/webcrypto';

export class VaultCryptoError extends Error {
  readonly reason: unknown;

  constructor(message: string, reason?: unknown) {
    super(message);
    this.name = 'VaultCryptoError';
    this.reason = reason;
  }
}

// ------------------------------------------------------------------ identity

export interface DeviceIdentity {
  readonly kemPrivate: CryptoKey;
  readonly kemPublicRaw: Uint8Array;
  readonly sigPrivate: CryptoKey;
  readonly sigPublicRaw: Uint8Array;
}

/**
 * Mint a fresh device identity.
 *
 * Both private keys are non-extractable. The consequence worth stating: this
 * device's identity cannot be backed up or migrated. Moving to a new phone is
 * an *enrolment*, not a restore, which is why the recovery key exists.
 */
export async function createDeviceIdentity(): Promise<DeviceIdentity> {
  const kem = await generateDeviceKeyPair('X25519');
  const sig = await generateDeviceKeyPair('Ed25519');
  return {
    kemPrivate: kem.privateKey,
    kemPublicRaw: kem.publicKeyRaw,
    sigPrivate: sig.privateKey,
    sigPublicRaw: sig.publicKeyRaw,
  };
}

// --------------------------------------------------------------- epoch keys

export function createEpochKeyMaterial(): Uint8Array {
  return randomBytes(EPOCH_KEY_BYTES);
}

export interface WrapTarget {
  readonly deviceId: string;
  /** Recipient's X25519 public key, raw 32 bytes. */
  readonly kemPublicKey: Uint8Array;
}

/**
 * Wrap one epoch key to one device.
 *
 * Ephemeral-static X25519: a throwaway key pair per envelope means two
 * envelopes to the same device share no key material, and the sender's own
 * long-term key is not needed to *wrap* — only to sign. The signature is what
 * stops a compromised server from swapping in an epoch key it chose.
 */
export async function wrapEpochKeyFor(
  target: WrapTarget,
  epoch: number,
  epochKeyMaterial: Uint8Array,
  familyId: string,
  signingKey: CryptoKey,
  signerDeviceId: string
): Promise<Uint8Array> {
  if (epochKeyMaterial.length !== EPOCH_KEY_BYTES) {
    throw new VaultCryptoError('epoch key must be 32 bytes');
  }

  const ephemeral = await generateDeviceKeyPair('X25519', true);
  const recipient = await importPublicKey('X25519', target.kemPublicKey, []);
  const shared = await deriveSharedSecret(ephemeral.privateKey, recipient);

  const wrapKey = await deriveAesKey(shared, utf8(familyId), {
    label: KDF_LABELS.epochWrap,
    context: [epoch, target.deviceId, signerDeviceId],
  });

  const iv = randomBytes(AES_GCM_IV_BYTES);
  const ciphertext = await aesGcmEncrypt(wrapKey, iv, epochKeyMaterial);

  // Sign the header and ciphertext together so neither can be substituted.
  const unsigned = encodeEnvelope(
    { epoch, ephemeralPublicKey: ephemeral.publicKeyRaw, iv },
    ciphertext,
    new Uint8Array(64)
  );
  const signedRegion = unsigned.subarray(0, unsigned.length - 64);
  const signature = await signEd25519(signingKey, signedRegion);

  return encodeEnvelope({ epoch, ephemeralPublicKey: ephemeral.publicKeyRaw, iv }, ciphertext, signature);
}

/**
 * Open an envelope addressed to this device.
 *
 * `senderSigPublicKey` must come from a source the caller trusts — the device
 * registry, cross-checked against a device the user has actually seen. If the
 * caller skips that check, a hostile server can mint its own epoch and read
 * everything uploaded afterwards.
 */
export async function unwrapEpochKey(
  envelopeBytes: Uint8Array,
  self: { deviceId: string; kemPrivate: CryptoKey },
  familyId: string,
  senderSigPublicKey: Uint8Array,
  senderDeviceId: string
): Promise<{ epoch: number; keyMaterial: Uint8Array }> {
  const env = parseEnvelope(envelopeBytes);

  const signerKey = await importPublicKey('Ed25519', senderSigPublicKey, ['verify']);
  const signatureOk = await verifyEd25519(signerKey, env.signature, env.signedRegion);
  if (!signatureOk) {
    throw new VaultCryptoError('epoch envelope signature did not verify — refusing to use this key');
  }

  const ephemeral = await importPublicKey('X25519', env.ephemeralPublicKey, []);
  const shared = await deriveSharedSecret(self.kemPrivate, ephemeral);

  const wrapKey = await deriveAesKey(shared, utf8(familyId), {
    label: KDF_LABELS.epochWrap,
    context: [env.epoch, self.deviceId, senderDeviceId],
  });

  let keyMaterial: Uint8Array;
  try {
    keyMaterial = await aesGcmDecrypt(wrapKey, env.iv, env.ciphertext);
  } catch (cause) {
    throw new VaultCryptoError('epoch envelope failed to decrypt', cause);
  }
  if (keyMaterial.length !== EPOCH_KEY_BYTES) {
    throw new VaultCryptoError('epoch envelope contained a malformed key');
  }
  return { epoch: env.epoch, keyMaterial };
}

// -------------------------------------------------------------- location blobs

export interface SealOptions {
  readonly familyId: string;
  readonly deviceId: string;
  readonly epoch: number;
  readonly epochKeyMaterial: Uint8Array;
  readonly signingKey: CryptoKey;
}

/**
 * Encrypt a batch of fixes into an uploadable object.
 *
 * Order of operations matters: pad, then encrypt, then sign. Padding after
 * encryption would leak the true length; signing before encryption would let
 * the server strip the signature and re-sign nothing.
 */
export async function sealBatch(batch: LocationBatch, opts: SealOptions): Promise<Uint8Array> {
  if (batch.dev !== opts.deviceId) {
    throw new VaultCryptoError('batch device id does not match the sealing device');
  }

  const salt = randomBytes(HKDF_SALT_BYTES);
  const iv = randomBytes(AES_GCM_IV_BYTES);

  const contentKey = await deriveAesKey(opts.epochKeyMaterial, salt, {
    label: KDF_LABELS.blobContent,
    context: [opts.familyId, opts.deviceId, opts.epoch],
  });

  const padded = padPlaintext(utf8(JSON.stringify(batch)));

  // The header doubles as AAD, so epoch/salt/iv are authenticated even though
  // they travel in the clear.
  const draft = encodeBlob({ epoch: opts.epoch, salt, iv }, new Uint8Array(0), new Uint8Array(64));
  const aad = draft.subarray(0, draft.length - 64);

  const ciphertext = await aesGcmEncrypt(contentKey, iv, padded, aad);
  const signedRegion = concatBytes(aad, ciphertext);
  const signature = await signEd25519(opts.signingKey, signedRegion);

  return encodeBlob({ epoch: opts.epoch, salt, iv }, ciphertext, signature);
}

export interface OpenOptions {
  readonly familyId: string;
  /** The device that produced the blob, from the object key. */
  readonly deviceId: string;
  readonly epochKeyMaterial: Uint8Array;
  /** Uploading device's Ed25519 public key, from the device registry. */
  readonly senderSigPublicKey: Uint8Array;
}

export async function openBatch(blobBytes: Uint8Array, opts: OpenOptions): Promise<LocationBatch> {
  const blob = parseBlob(blobBytes);

  const signerKey = await importPublicKey('Ed25519', opts.senderSigPublicKey, ['verify']);
  if (!(await verifyEd25519(signerKey, blob.signature, blob.signedRegion))) {
    throw new VaultCryptoError('location blob signature did not verify');
  }

  const contentKey = await deriveAesKey(opts.epochKeyMaterial, blob.salt, {
    label: KDF_LABELS.blobContent,
    context: [opts.familyId, opts.deviceId, blob.epoch],
  });

  let padded: Uint8Array;
  try {
    padded = await aesGcmDecrypt(contentKey, blob.iv, blob.ciphertext, blob.aad);
  } catch (cause) {
    throw new VaultCryptoError('location blob failed to decrypt (wrong epoch key, or tampering)', cause);
  }

  const parsed: unknown = JSON.parse(fromUtf8(unpadPlaintext(padded)));
  if (!isLocationBatch(parsed)) throw new VaultCryptoError('decrypted payload is not a location batch');
  if (parsed.dev !== opts.deviceId) {
    // The device id inside the ciphertext must match the one in the object key.
    // Otherwise a member could upload a batch that renders as somebody else.
    throw new VaultCryptoError('batch device id does not match its object key');
  }
  return parsed;
}

function isLocationBatch(v: unknown): v is LocationBatch {
  if (typeof v !== 'object' || v === null) return false;
  const b = v as Record<string, unknown>;
  if (b.v !== 1 || typeof b.dev !== 'string' || !Array.isArray(b.fixes)) return false;
  return b.fixes.every((f: unknown) => {
    if (typeof f !== 'object' || f === null) return false;
    const fix = f as Record<string, unknown>;
    return (
      Number.isFinite(fix.t) &&
      Number.isFinite(fix.lat) &&
      Number.isFinite(fix.lon) &&
      Number.isFinite(fix.acc) &&
      Math.abs(fix.lat as number) <= 90 &&
      Math.abs(fix.lon as number) <= 180
    );
  });
}

// ------------------------------------------------------------ generic sealing

/**
 * Seal arbitrary JSON under an epoch key — used for the encrypted roster.
 * Same construction as a location blob so there is one format to audit.
 */
export async function sealJson(
  value: unknown,
  opts: SealOptions & { readonly purpose: string }
): Promise<Uint8Array> {
  const salt = randomBytes(HKDF_SALT_BYTES);
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const contentKey = await deriveAesKey(opts.epochKeyMaterial, salt, {
    label: KDF_LABELS.blobContent,
    context: [opts.familyId, opts.purpose, opts.epoch],
  });
  const padded = padPlaintext(utf8(JSON.stringify(value)));
  const draft = encodeBlob({ epoch: opts.epoch, salt, iv }, new Uint8Array(0), new Uint8Array(64));
  const aad = draft.subarray(0, draft.length - 64);
  const ciphertext = await aesGcmEncrypt(contentKey, iv, padded, aad);
  const signature = await signEd25519(opts.signingKey, concatBytes(aad, ciphertext));
  return encodeBlob({ epoch: opts.epoch, salt, iv }, ciphertext, signature);
}

export async function openJson<T>(
  blobBytes: Uint8Array,
  opts: { familyId: string; purpose: string; epochKeyMaterial: Uint8Array; senderSigPublicKey: Uint8Array }
): Promise<T> {
  const blob = parseBlob(blobBytes);
  const signerKey = await importPublicKey('Ed25519', opts.senderSigPublicKey, ['verify']);
  if (!(await verifyEd25519(signerKey, blob.signature, blob.signedRegion))) {
    throw new VaultCryptoError('sealed object signature did not verify');
  }
  const contentKey = await deriveAesKey(opts.epochKeyMaterial, blob.salt, {
    label: KDF_LABELS.blobContent,
    context: [opts.familyId, opts.purpose, blob.epoch],
  });
  const padded = await aesGcmDecrypt(contentKey, blob.iv, blob.ciphertext, blob.aad);
  return JSON.parse(fromUtf8(unpadPlaintext(padded))) as T;
}

// ---------------------------------------------------------- precision control

/**
 * Snap a coordinate to a coarser grid *before* it is encrypted.
 *
 * Reducing precision after upload would be theatre: the exact value is already
 * in the ciphertext forever. This is the only place precision can honestly be
 * reduced, which is why it lives next to the sealing code.
 *
 * Roughly: 3 decimals ~ 110 m, 2 ~ 1.1 km, 1 ~ 11 km at the equator.
 */
export function reducePrecision(fixLat: number, fixLon: number, decimals: number): [number, number] {
  const f = 10 ** Math.max(0, Math.min(7, Math.trunc(decimals)));
  return [Math.round(fixLat * f) / f, Math.round(fixLon * f) / f];
}

/** Re-export so callers need only import this module. */
export { exportPublicRaw, importAesKey };
