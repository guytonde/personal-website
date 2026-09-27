/**
 * Models and API payloads shared between the browser and the Worker.
 *
 * Rule for this file: nothing in here may describe plaintext location data.
 * If a type in this file could hold a latitude, something has gone wrong
 * architecturally — the Worker is never supposed to be able to name one.
 */

// ---------------------------------------------------------------- primitives

/** Opaque server-assigned identifier. Base64url, 128 bits of entropy. */
export type Id = string & { readonly __brand: unique symbol };

/** Milliseconds since the Unix epoch. */
export type Millis = number;

export const asId = (s: string): Id => s as Id;

// ------------------------------------------------------------- API envelope

export interface ApiOk<T> {
  readonly ok: true;
  readonly data: T;
}

export interface ApiErr {
  readonly ok: false;
  /** Stable machine-readable code. Safe to branch on. */
  readonly error: ApiErrorCode;
  /** Human-readable, non-sensitive. Never contains internal detail. */
  readonly message: string;
  /** Present on 429; seconds until the caller may retry. */
  readonly retryAfter?: number;
}

export type ApiResponse<T> = ApiOk<T> | ApiErr;

export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'proof_required'
  | 'proof_invalid'
  | 'token_expired'
  | 'token_replayed'
  | 'payload_too_large'
  | 'unsupported'
  | 'internal';

// --------------------------------------------------------------- identity

export type Role = 'owner' | 'member';

export interface Account {
  readonly id: Id;
  /** Login handle. Not an email; we do not want one in the database. */
  readonly handle: string;
  readonly displayName: string;
  readonly role: Role;
  readonly createdAt: Millis;
  readonly disabledAt: Millis | null;
}

/** A registered WebAuthn credential. Public key material only. */
export interface WebAuthnCredential {
  readonly id: string; // base64url credential ID
  readonly accountId: Id;
  /** COSE algorithm identifier, e.g. -7 (ES256) or -8 (EdDSA). */
  readonly alg: number;
  /** SPKI-encoded public key, base64url. */
  readonly publicKey: string;
  readonly signCount: number;
  readonly transports: readonly string[];
  readonly backedUp: boolean;
  readonly label: string;
  readonly createdAt: Millis;
  readonly lastUsedAt: Millis | null;
}

export interface SessionInfo {
  readonly accountId: Id;
  readonly handle: string;
  readonly displayName: string;
  readonly role: Role;
  /** Scopes granted to this session. Hub and vault are separately gated. */
  readonly scopes: readonly SessionScope[];
  readonly expiresAt: Millis;
  /** True when the browser proved possession of a passkey this session. */
  readonly userVerified: boolean;
}

export type SessionScope = 'hub' | 'vault';

// ------------------------------------------------- WebAuthn ceremony wire

export interface RegistrationChallenge {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: 'public-key'; readonly alg: number }>;
  readonly excludeCredentials: ReadonlyArray<{ readonly type: 'public-key'; readonly id: string }>;
  readonly timeout: number;
  readonly authenticatorSelection: {
    readonly residentKey: 'required' | 'preferred' | 'discouraged';
    readonly userVerification: 'required' | 'preferred' | 'discouraged';
  };
  readonly attestation: 'none';
}

export interface AuthenticationChallenge {
  readonly challenge: string;
  readonly rpId: string;
  readonly allowCredentials: ReadonlyArray<{ readonly type: 'public-key'; readonly id: string }>;
  readonly timeout: number;
  readonly userVerification: 'required' | 'preferred';
}

export interface RegistrationResult {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
  readonly transports?: readonly string[];
  readonly label?: string;
}

export interface AuthenticationResult {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly userHandle?: string | null;
}

// ------------------------------------------------------------ resume API

export type ResumePrivacyMode = 'normal' | 'scraper-resistant' | 'high-friction';

/** Issued before any resume content is served. */
export interface ResumeChallenge {
  readonly mode: ResumePrivacyMode;
  /** Opaque, HMAC-signed. Echoed back with the solution. */
  readonly ticket: string;
  /** Random bytes the client must hash against, base64url. */
  readonly seed: string;
  /** Required leading zero bits in SHA-256(seed || nonce). */
  readonly difficulty: number;
  /** Number of sections the resume is split across. */
  readonly sections: number;
  /** Server-enforced ordering, when the mode demands it. */
  readonly sequential: boolean;
  readonly expiresAt: Millis;
}

export interface ResumeSectionRequest {
  readonly ticket: string;
  /** Decimal string of the winning nonce. */
  readonly nonce: string;
  readonly index: number;
}

/**
 * A resume section as it crosses the wire.
 *
 * `body` is AES-GCM ciphertext. The key is derived from the proof-of-work
 * solution, so possessing this response without having done the work is
 * useless. See docs/RESUME-PRIVACY.md: this is friction, not secrecy.
 */
export interface ResumeSectionResponse {
  readonly index: number;
  readonly iv: string;
  readonly body: string;
  /** Padded length, so ciphertext size does not fingerprint the section. */
  readonly pad: number;
  readonly last: boolean;
}

// ------------------------------------------------------------- homelab

export type ServiceState = 'up' | 'degraded' | 'down' | 'unknown';

export interface HostMetrics {
  readonly cpuPct: number;
  readonly memUsedBytes: number;
  readonly memTotalBytes: number;
  readonly swapUsedBytes?: number;
  /** 1/5/15-minute averages. Not a tuple: Durable Object RPC round-trips
   *  arrays structurally and widens fixed-length types. */
  readonly loadAvg?: readonly number[];
  readonly uptimeSec: number;
  readonly tempC?: number;
}

export interface FilesystemUsage {
  readonly mount: string;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly fsType?: string;
}

export interface ContainerInfo {
  readonly name: string;
  readonly image: string;
  readonly state: ServiceState;
  readonly status: string;
  readonly restarts?: number;
  readonly cpuPct?: number;
  readonly memBytes?: number;
}

export interface ServiceCheck {
  readonly name: string;
  readonly state: ServiceState;
  readonly latencyMs?: number;
  readonly detail?: string;
}

export interface NetworkInfo {
  readonly hostname: string;
  readonly rxBytesPerSec?: number;
  readonly txBytesPerSec?: number;
  readonly wanReachable?: boolean;
  readonly interfaces?: ReadonlyArray<{ readonly name: string; readonly up: boolean }>;
}

/**
 * One push from a homelab agent. Signed with the agent's Ed25519 key and
 * verified at the edge before it is stored.
 */
export interface HomelabSnapshot {
  readonly agentId: string;
  readonly capturedAt: Millis;
  readonly host: HostMetrics;
  readonly filesystems: readonly FilesystemUsage[];
  readonly containers: readonly ContainerInfo[];
  readonly services: readonly ServiceCheck[];
  readonly network: NetworkInfo;
  /** Free-form agent-defined facts rendered as a key/value table. */
  readonly facts?: Readonly<Record<string, string>>;
}

export interface HomelabView {
  readonly agents: ReadonlyArray<{
    readonly agentId: string;
    readonly label: string;
    readonly online: boolean;
    /** null until the agent has ever reported. */
    readonly snapshot: HomelabSnapshot | null;
    readonly lastSeenAt: Millis | null;
  }>;
  readonly serverTime: Millis;
}

// ----------------------------------------------------- vault (metadata only)

/**
 * Everything the server knows about a family. Note what is absent: no member
 * names, no home addresses, no place labels. Those live inside the encrypted
 * roster blob, which the Worker can move but not read.
 */
export interface FamilyMetadata {
  readonly familyId: Id;
  readonly currentEpoch: number;
  readonly createdAt: Millis;
  readonly memberCount: number;
}

export interface DeviceMetadata {
  readonly deviceId: Id;
  readonly accountId: Id;
  /** X25519 public key (SPKI, base64url) used to wrap epoch keys to it. */
  readonly kemPublicKey: string;
  /** Ed25519 public key (SPKI, base64url) used to verify what it uploads. */
  readonly sigPublicKey: string;
  readonly label: string;
  readonly enrolledAt: Millis;
  readonly revokedAt: Millis | null;
  readonly lastSeenAt: Millis | null;
}

/** Pointer record; the envelope body itself lives in R2. */
export interface EpochEnvelopeRef {
  readonly epoch: number;
  readonly deviceId: Id;
  readonly objectKey: string;
  readonly createdAt: Millis;
}

/** Response to "what has changed since I last synced?". Opaque to the server. */
export interface VaultManifest {
  readonly familyId: Id;
  readonly currentEpoch: number;
  readonly objects: ReadonlyArray<{
    readonly key: string;
    readonly epoch: number;
    readonly deviceId: Id;
    readonly size: number;
    readonly uploadedAt: Millis;
  }>;
  /** Opaque cursor for the next page. */
  readonly cursor: string | null;
  readonly truncated: boolean;
}

export interface VaultUploadTicket {
  readonly objectKey: string;
  readonly maxBytes: number;
  readonly expiresAt: Millis;
}
