/**
 * On-the-wire binary formats for the encrypted vault.
 *
 * This file is the contract. A future native iOS/Android client must produce
 * bytes that match this exactly; nothing else about the web client is load
 * bearing. Keep it dependency-free, pure, and versioned.
 *
 * Two object kinds live in R2:
 *
 *   VKE1  key envelope   — an epoch key wrapped to one device's X25519 key
 *   VLB1  location blob  — a padded batch of fixes encrypted under an epoch key
 *
 * The Worker can parse these headers (to check sizes, epochs and signatures)
 * and is structurally unable to read the bodies. That asymmetry is the whole
 * point of the design; see docs/ZERO-KNOWLEDGE.md.
 */

import { concatBytes } from './encoding';

// ----------------------------------------------------------------- constants

export const VAULT_PROTOCOL_VERSION = 1 as const;

export const MAGIC_ENVELOPE = /*#__PURE__*/ new Uint8Array([0x56, 0x4b, 0x45, 0x31]); // "VKE1"
export const MAGIC_BLOB = /*#__PURE__*/ new Uint8Array([0x56, 0x4c, 0x42, 0x31]); // "VLB1"

export const X25519_KEY_BYTES = 32;
export const ED25519_KEY_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const HKDF_SALT_BYTES = 16;
export const EPOCH_KEY_BYTES = 32;

/** HKDF `info` labels. Changing one of these is a protocol break. */
export const KDF_LABELS = {
  epochWrap: 'vault/epoch-wrap/v1',
  blobContent: 'vault/blob-content/v1',
  recoveryKem: 'vault/recovery-kem/v1',
  recoverySig: 'vault/recovery-sig/v1',
} as const;

/**
 * Ciphertext is padded up to one of these sizes before encryption so that an
 * observer of R2 cannot infer how many fixes a batch holds, or tell a roster
 * update from a location update.
 */
export const PAD_BUCKETS: readonly number[] = [512, 1024, 2048, 4096, 8192, 16384, 32768];

/** Hard ceiling the Worker enforces on any single uploaded object. */
export const MAX_OBJECT_BYTES = 64 * 1024;

// --------------------------------------------------------------------- types

export interface EnvelopeHeader {
  readonly version: number;
  readonly epoch: number;
  /** Ephemeral X25519 public key, raw 32 bytes. */
  readonly ephemeralPublicKey: Uint8Array;
  readonly iv: Uint8Array;
}

export interface ParsedEnvelope extends EnvelopeHeader {
  /** AES-GCM ciphertext of the epoch key, including the tag. */
  readonly ciphertext: Uint8Array;
  readonly signature: Uint8Array;
  /** Exact bytes the signature covers. */
  readonly signedRegion: Uint8Array;
}

export interface BlobHeader {
  readonly version: number;
  readonly epoch: number;
  readonly salt: Uint8Array;
  readonly iv: Uint8Array;
}

export interface ParsedBlob extends BlobHeader {
  readonly ciphertext: Uint8Array;
  readonly signature: Uint8Array;
  readonly signedRegion: Uint8Array;
  /** Header bytes, used verbatim as AES-GCM additional authenticated data. */
  readonly aad: Uint8Array;
}

// --------------------------------------------------------- plaintext shapes

/**
 * A single position report. Every field beyond `t`/`lat`/`lon`/`acc` is
 * optional because the client is expected to collect as little as the user's
 * settings allow. This type only ever exists inside a decrypted buffer.
 */
export interface LocationFix {
  /** Epoch milliseconds. */
  readonly t: number;
  readonly lat: number;
  readonly lon: number;
  /** Horizontal accuracy, metres. */
  readonly acc: number;
  /** Altitude, metres above the WGS-84 ellipsoid. */
  readonly alt?: number;
  readonly altAcc?: number;
  /** Ground speed, metres per second. */
  readonly spd?: number;
  /** Heading, degrees clockwise from true north. */
  readonly hdg?: number;
  /** Battery charge, 0..1. */
  readonly bat?: number;
  readonly chg?: boolean;
  readonly src?: 'gps' | 'net' | 'fused' | 'manual';
}

export interface LocationBatch {
  readonly v: 1;
  /** Originating device. Bound inside the ciphertext, not merely asserted. */
  readonly dev: string;
  readonly fixes: readonly LocationFix[];
}

/**
 * Names, device labels and saved places. Encrypted under the same epoch key,
 * which is why the server's `FamilyMetadata` has no names in it.
 */
export interface EncryptedRoster {
  readonly v: 1;
  readonly members: ReadonlyArray<{
    readonly accountId: string;
    readonly name: string;
    readonly devices: ReadonlyArray<{ readonly deviceId: string; readonly label: string }>;
  }>;
  readonly places: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly lat: number;
    readonly lon: number;
    readonly radiusM: number;
  }>;
  readonly updatedAt: number;
}

// -------------------------------------------------------------------- codecs

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function readU32be(b: Uint8Array, off: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(off, false);
}

function magicMatches(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
  return true;
}

export class VaultFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultFormatError';
  }
}

// Envelope: magic(4) ver(1) epoch(4) ephPub(32) iv(12) ct(..) sig(64)
const ENV_PREFIX = 4 + 1 + 4 + X25519_KEY_BYTES + AES_GCM_IV_BYTES;

export function encodeEnvelope(
  header: Omit<EnvelopeHeader, 'version'>,
  ciphertext: Uint8Array,
  signature: Uint8Array
): Uint8Array {
  if (header.ephemeralPublicKey.length !== X25519_KEY_BYTES) {
    throw new VaultFormatError('ephemeral public key must be 32 bytes');
  }
  if (header.iv.length !== AES_GCM_IV_BYTES) throw new VaultFormatError('iv must be 12 bytes');
  if (signature.length !== ED25519_SIG_BYTES) throw new VaultFormatError('signature must be 64 bytes');
  return concatBytes(
    MAGIC_ENVELOPE,
    new Uint8Array([VAULT_PROTOCOL_VERSION]),
    u32be(header.epoch),
    header.ephemeralPublicKey,
    header.iv,
    ciphertext,
    signature
  );
}

/** Bytes an envelope signature covers: everything except the signature itself. */
export function envelopeSignedRegion(bytes: Uint8Array): Uint8Array {
  return bytes.subarray(0, bytes.length - ED25519_SIG_BYTES);
}

export function parseEnvelope(bytes: Uint8Array): ParsedEnvelope {
  if (!magicMatches(bytes, MAGIC_ENVELOPE)) throw new VaultFormatError('not a VKE1 envelope');
  const minimum = ENV_PREFIX + EPOCH_KEY_BYTES + AES_GCM_TAG_BYTES + ED25519_SIG_BYTES;
  if (bytes.length < minimum) throw new VaultFormatError('envelope truncated');

  const version = bytes[4]!;
  if (version !== VAULT_PROTOCOL_VERSION) {
    throw new VaultFormatError(`unsupported envelope version ${version}`);
  }

  return {
    version,
    epoch: readU32be(bytes, 5),
    ephemeralPublicKey: bytes.subarray(9, 9 + X25519_KEY_BYTES),
    iv: bytes.subarray(9 + X25519_KEY_BYTES, ENV_PREFIX),
    ciphertext: bytes.subarray(ENV_PREFIX, bytes.length - ED25519_SIG_BYTES),
    signature: bytes.subarray(bytes.length - ED25519_SIG_BYTES),
    signedRegion: envelopeSignedRegion(bytes),
  };
}

// Blob: magic(4) ver(1) epoch(4) salt(16) iv(12) ct(..) sig(64)
const BLOB_AAD_LEN = 4 + 1 + 4 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES;

export function encodeBlob(
  header: Omit<BlobHeader, 'version'>,
  ciphertext: Uint8Array,
  signature: Uint8Array
): Uint8Array {
  if (header.salt.length !== HKDF_SALT_BYTES) throw new VaultFormatError('salt must be 16 bytes');
  if (header.iv.length !== AES_GCM_IV_BYTES) throw new VaultFormatError('iv must be 12 bytes');
  if (signature.length !== ED25519_SIG_BYTES) throw new VaultFormatError('signature must be 64 bytes');
  return concatBytes(
    blobAad({ ...header, version: VAULT_PROTOCOL_VERSION }),
    ciphertext,
    signature
  );
}

/** The header region, used verbatim as AES-GCM AAD so it cannot be rewritten. */
export function blobAad(header: BlobHeader): Uint8Array {
  return concatBytes(
    MAGIC_BLOB,
    new Uint8Array([header.version]),
    u32be(header.epoch),
    header.salt,
    header.iv
  );
}

export function parseBlob(bytes: Uint8Array): ParsedBlob {
  if (!magicMatches(bytes, MAGIC_BLOB)) throw new VaultFormatError('not a VLB1 blob');
  const minimum = BLOB_AAD_LEN + AES_GCM_TAG_BYTES + ED25519_SIG_BYTES;
  if (bytes.length < minimum) throw new VaultFormatError('blob truncated');
  if (bytes.length > MAX_OBJECT_BYTES) throw new VaultFormatError('blob exceeds maximum size');

  const version = bytes[4]!;
  if (version !== VAULT_PROTOCOL_VERSION) {
    throw new VaultFormatError(`unsupported blob version ${version}`);
  }

  return {
    version,
    epoch: readU32be(bytes, 5),
    salt: bytes.subarray(9, 9 + HKDF_SALT_BYTES),
    iv: bytes.subarray(9 + HKDF_SALT_BYTES, BLOB_AAD_LEN),
    ciphertext: bytes.subarray(BLOB_AAD_LEN, bytes.length - ED25519_SIG_BYTES),
    signature: bytes.subarray(bytes.length - ED25519_SIG_BYTES),
    signedRegion: bytes.subarray(0, bytes.length - ED25519_SIG_BYTES),
    aad: bytes.subarray(0, BLOB_AAD_LEN),
  };
}

// -------------------------------------------------------------------- padding

/**
 * Length-prefix then zero-pad to the next bucket.
 *
 * Padding happens before encryption, so the ciphertext length reveals only
 * which bucket the plaintext fell into. Without this, "3 fixes" and "40 fixes"
 * are trivially distinguishable in an R2 listing, which is a movement signal
 * even though the contents stay secret.
 */
export function padPlaintext(plaintext: Uint8Array): Uint8Array {
  const needed = plaintext.length + 4;
  const bucket = PAD_BUCKETS.find((b) => b >= needed);
  if (bucket === undefined) {
    throw new VaultFormatError(
      `plaintext of ${plaintext.length} bytes exceeds the largest pad bucket; split the batch`
    );
  }
  const out = new Uint8Array(bucket);
  new DataView(out.buffer).setUint32(0, plaintext.length, false);
  out.set(plaintext, 4);
  return out;
}

export function unpadPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.length < 4) throw new VaultFormatError('padded plaintext truncated');
  const len = readU32be(padded, 0);
  if (len > padded.length - 4) throw new VaultFormatError('declared length exceeds buffer');
  return padded.subarray(4, 4 + len);
}

// --------------------------------------------------------------- object keys

/**
 * R2 object key layout.
 *
 *   f/{familyId}/e/{epoch}/env/{deviceId}     wrapped epoch key
 *   f/{familyId}/d/{deviceId}/{bucket}/{seq}  location blob
 *   f/{familyId}/roster/{epoch}               encrypted roster
 *
 * Only opaque identifiers appear. `bucket` is an hour-granularity UTC stamp,
 * which is the coarsest partition that still allows cheap range listing.
 * Retention deletes whole buckets, so it never needs to read an object.
 */
export const objectKeys = {
  envelope: (familyId: string, epoch: number, deviceId: string): string =>
    `f/${familyId}/e/${epoch}/env/${deviceId}`,

  envelopePrefix: (familyId: string, epoch: number): string => `f/${familyId}/e/${epoch}/env/`,

  blob: (familyId: string, deviceId: string, bucket: string, seq: string): string =>
    `f/${familyId}/d/${deviceId}/${bucket}/${seq}`,

  devicePrefix: (familyId: string, deviceId: string): string => `f/${familyId}/d/${deviceId}/`,

  familyPrefix: (familyId: string): string => `f/${familyId}/`,

  roster: (familyId: string, epoch: number): string => `f/${familyId}/roster/${epoch}`,
} as const;

/** UTC hour bucket, e.g. "2026-09-22T14". */
export function hourBucket(atMillis: number): string {
  return new Date(atMillis).toISOString().slice(0, 13);
}

const OBJECT_KEY_RE =
  /^f\/[A-Za-z0-9_-]{1,64}\/(e\/\d{1,10}\/env\/[A-Za-z0-9_-]{1,64}|d\/[A-Za-z0-9_-]{1,64}\/\d{4}-\d{2}-\d{2}T\d{2}\/[A-Za-z0-9_-]{1,64}|roster\/\d{1,10})$/;

/**
 * Validate an object key before it reaches R2.
 *
 * Client-supplied keys are attacker-controlled. Without this, `..` segments or
 * a key pointing at another family's prefix would turn an upload endpoint into
 * a cross-tenant write.
 */
export function isValidObjectKey(key: string): boolean {
  return key.length <= 256 && OBJECT_KEY_RE.test(key);
}

/** Extract the family id from a validated key, or null. */
export function familyIdFromKey(key: string): string | null {
  if (!isValidObjectKey(key)) return null;
  return key.split('/', 2)[1] ?? null;
}

/** Extract the device id from a validated location-blob key, or null. */
export function deviceIdFromBlobKey(key: string): string | null {
  if (!isValidObjectKey(key)) return null;
  const parts = key.split('/');
  return parts[2] === 'd' ? (parts[3] ?? null) : null;
}
