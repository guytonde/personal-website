/**
 * WebAuthn registration and authentication.
 *
 * Implemented directly against Web Crypto rather than pulling in a library.
 * No cryptographic primitive is written here — signature verification is
 * `crypto.subtle.verify`. What this file contains is the *protocol* checks,
 * and those are the part worth being able to read: every one of them exists
 * because skipping it breaks a specific property.
 *
 * Reference: W3C Web Authentication Level 3, §7.1 and §7.2.
 *
 * Attestation is requested as "none" and not verified. Verifying it would tell
 * us which authenticator model was used, which is a fleet-management concern
 * for enterprises, not a security property for a personal site — and it costs
 * a trust store of vendor root certificates to maintain.
 */

import { concatBytes, fromBase64Url, timingSafeEqual, toBase64Url, utf8 } from '../../shared/encoding';
import { randomBytes, sha256, subtleCrypto } from '../../shared/webcrypto';
import type {
  AuthenticationChallenge,
  AuthenticationResult,
  RegistrationChallenge,
  RegistrationResult,
} from '../../shared/types';
import { HttpError, decodeField } from '../http';
import { CborError, decodeCbor, expectBytes, expectInt, expectMap } from './cbor';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** COSE algorithm identifiers we accept, best first. */
const COSE_ES256 = -7;
const COSE_EDDSA = -8;
const COSE_RS256 = -257;

const SUPPORTED_ALGS = [COSE_ES256, COSE_EDDSA, COSE_RS256] as const;

/** Authenticator data flag bits. */
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_BACKUP_ELIGIBLE = 0x08;
const FLAG_BACKED_UP = 0x10;
const FLAG_ATTESTED_CREDENTIAL_DATA = 0x40;

// --------------------------------------------------------------- challenges

async function storeChallenge(
  env: Env,
  challenge: string,
  kind: 'registration' | 'authentication',
  accountId: string | null
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO webauthn_challenges (challenge, account_id, kind, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(challenge, accountId, kind, now, now + CHALLENGE_TTL_MS)
    .run();

  // Opportunistic sweep. Cheap, and avoids needing a scheduled job for this.
  await env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now).run();
}

/**
 * Consume a challenge. Single use, enforced by the delete returning a row.
 *
 * Without this, a captured assertion could be replayed indefinitely. The
 * signature is valid forever; it is the challenge's one-shot lifetime that
 * makes it a proof of *present* possession.
 */
async function consumeChallenge(
  env: Env,
  challenge: string,
  kind: 'registration' | 'authentication'
): Promise<{ accountId: string | null }> {
  const row = await env.DB.prepare(
    'DELETE FROM webauthn_challenges WHERE challenge = ? AND kind = ? RETURNING account_id, expires_at'
  )
    .bind(challenge, kind)
    .first<{ account_id: string | null; expires_at: number }>();

  if (!row) throw new HttpError('unauthorized', 'Unknown or already-used challenge.');
  if (row.expires_at <= Date.now()) throw new HttpError('token_expired', 'Challenge expired. Try again.');
  return { accountId: row.account_id };
}

// -------------------------------------------------------------- registration

export async function beginRegistration(
  env: Env,
  account: { id: string; handle: string; displayName: string }
): Promise<RegistrationChallenge> {
  const challenge = toBase64Url(randomBytes(32));
  await storeChallenge(env, challenge, 'registration', account.id);

  const existing = await env.DB.prepare('SELECT id FROM credentials WHERE account_id = ?')
    .bind(account.id)
    .all<{ id: string }>();

  return {
    challenge,
    rp: { id: env.RP_ID, name: env.RP_NAME },
    user: {
      // The user handle must not be personally identifying: it is stored on
      // the authenticator and may be shown in a browser's passkey list on a
      // device that is not yours.
      id: toBase64Url(utf8(account.id)),
      name: account.handle,
      displayName: account.displayName,
    },
    pubKeyCredParams: SUPPORTED_ALGS.map((alg) => ({ type: 'public-key' as const, alg })),
    // Stops the same authenticator silently registering twice, which produces
    // a confusing "which passkey is this?" list later.
    excludeCredentials: (existing.results ?? []).map((r) => ({ type: 'public-key' as const, id: r.id })),
    timeout: CHALLENGE_TTL_MS,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestation: 'none',
  };
}

interface ClientData {
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
  readonly crossOrigin?: boolean;
}

function parseClientData(bytes: Uint8Array, expectedType: string): ClientData {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new HttpError('bad_request', 'clientDataJSON is not valid JSON.');
  }
  if (data === null || typeof data !== 'object') {
    throw new HttpError('bad_request', 'clientDataJSON must be a JSON object.');
  }
  const d = data as Partial<ClientData>;
  if (typeof d.type !== 'string' || typeof d.challenge !== 'string' || typeof d.origin !== 'string') {
    throw new HttpError('bad_request', 'clientDataJSON is missing required fields.');
  }
  if (d.type !== expectedType) {
    // Binding the ceremony type prevents a registration response being
    // replayed as an authentication response.
    throw new HttpError('bad_request', `Expected a ${expectedType} ceremony.`);
  }
  return d as ClientData;
}

function assertOrigin(clientData: ClientData, env: Env): void {
  const expected = new URL(env.SITE_URL).origin;
  if (clientData.origin !== expected) {
    throw new HttpError('forbidden', 'Assertion origin does not match this site.');
  }
  if (clientData.crossOrigin === true) {
    throw new HttpError('forbidden', 'Cross-origin ceremonies are not accepted.');
  }
}

interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly flags: number;
  readonly signCount: number;
  readonly credentialId?: Uint8Array;
  readonly coseKey?: Map<number | string, unknown>;
}

function parseAuthenticatorData(bytes: Uint8Array): AuthenticatorData {
  if (bytes.length < 37) throw new HttpError('bad_request', 'authenticatorData is too short.');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32]!;
  const signCount = view.getUint32(33, false);

  if ((flags & FLAG_ATTESTED_CREDENTIAL_DATA) === 0) {
    return { rpIdHash, flags, signCount };
  }

  // Attested credential data: aaguid(16) credIdLen(2) credId(n) coseKey(rest)
  if (bytes.length < 55) throw new HttpError('bad_request', 'Attested credential data is truncated.');
  const credentialIdLength = view.getUint16(53, false);
  if (credentialIdLength > 1023 || bytes.length < 55 + credentialIdLength) {
    throw new HttpError('bad_request', 'Credential ID length is implausible.');
  }

  const credentialId = bytes.subarray(55, 55 + credentialIdLength);
  const keyBytes = bytes.subarray(55 + credentialIdLength);

  try {
    // Extensions may follow the COSE key, so trailing data is expected here.
    return { rpIdHash, flags, signCount, credentialId, coseKey: expectMap(decodeCbor(keyBytes, true)) };
  } catch (e) {
    throw new HttpError('bad_request', e instanceof CborError ? 'Malformed COSE key.' : 'Malformed authenticator data.');
  }
}

/**
 * Convert a COSE key to SPKI so Web Crypto can import it.
 *
 * The DER prefixes are fixed for each curve, so this is assembly rather than
 * an ASN.1 encoder — the same approach as src/shared/webcrypto.ts.
 */
/**
 * Run a parsing step over authenticator output, turning decoder failures into
 * a 400. `CborError` and friends are not `HttpError`s, so without this a
 * malformed attestation from the client surfaces as a 500.
 */
function malformed<T>(what: string, step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError('bad_request', error instanceof CborError ? `Malformed ${what}.` : `Could not parse ${what}.`);
  }
}

async function coseToSpki(cose: Map<number | string, unknown>): Promise<{ alg: number; spki: Uint8Array }> {
  return malformed('COSE key', () => coseKeyToSpki(cose));
}

function coseKeyToSpki(cose: Map<number | string, unknown>): { alg: number; spki: Uint8Array } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (typeof alg !== 'number') throw new HttpError('bad_request', 'COSE key has no algorithm.');
  if (!SUPPORTED_ALGS.includes(alg as (typeof SUPPORTED_ALGS)[number])) {
    throw new HttpError('unsupported', 'This authenticator uses an unsupported algorithm.');
  }

  if (alg === COSE_ES256) {
    if (kty !== 2 || cose.get(-1) !== 1) throw new HttpError('bad_request', 'ES256 key is not on P-256.');
    const x = expectBytes(cose.get(-2) as never, 'x');
    const y = expectBytes(cose.get(-3) as never, 'y');
    if (x.length !== 32 || y.length !== 32) throw new HttpError('bad_request', 'P-256 coordinates must be 32 bytes.');
    // SPKI header for id-ecPublicKey + prime256v1, then 0x04 || X || Y.
    const prefix = new Uint8Array([
      0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
      0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
    ]);
    return { alg, spki: concatBytes(prefix, x, y) };
  }

  if (alg === COSE_EDDSA) {
    if (kty !== 1 || cose.get(-1) !== 6) throw new HttpError('bad_request', 'EdDSA key is not Ed25519.');
    const x = expectBytes(cose.get(-2) as never, 'x');
    if (x.length !== 32) throw new HttpError('bad_request', 'Ed25519 key must be 32 bytes.');
    const prefix = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
    return { alg, spki: concatBytes(prefix, x) };
  }

  // RS256. Length-dependent DER, so this one is assembled properly.
  if (kty !== 3) throw new HttpError('bad_request', 'RS256 key is not RSA.');
  const n = expectBytes(cose.get(-1) as never, 'n');
  const e = expectBytes(cose.get(-2) as never, 'e');
  return { alg, spki: rsaSpki(n, e) };
}

function derLength(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  if (len <= 0xff) return new Uint8Array([0x81, len]);
  return new Uint8Array([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derInteger(bytes: Uint8Array): Uint8Array {
  // DER INTEGERs are signed; a leading high bit needs a zero byte in front.
  const body = bytes[0]! & 0x80 ? concatBytes(new Uint8Array([0]), bytes) : bytes;
  return concatBytes(new Uint8Array([0x02]), derLength(body.length), body);
}

function rsaSpki(n: Uint8Array, e: Uint8Array): Uint8Array {
  const sequence = concatBytes(derInteger(n), derInteger(e));
  const rsaKey = concatBytes(new Uint8Array([0x30]), derLength(sequence.length), sequence);
  const bitString = concatBytes(new Uint8Array([0x03]), derLength(rsaKey.length + 1), new Uint8Array([0x00]), rsaKey);
  const algId = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const body = concatBytes(algId, bitString);
  return concatBytes(new Uint8Array([0x30]), derLength(body.length), body);
}

export interface VerifiedRegistration {
  readonly credentialId: string;
  readonly alg: number;
  readonly publicKey: string;
  readonly signCount: number;
  readonly backedUp: boolean;
  readonly accountId: string;
}

export async function finishRegistration(
  env: Env,
  result: RegistrationResult
): Promise<VerifiedRegistration> {
  // Decode every client field before touching the database, so a malformed
  // request is a 400 and does not burn anything.
  const clientDataBytes = decodeField(result.clientDataJSON, 'clientDataJSON', { maxChars: 4096 });
  const attestationBytes = decodeField(result.attestationObject, 'attestationObject', { maxChars: 12_000 });

  const clientData = parseClientData(clientDataBytes, 'webauthn.create');
  assertOrigin(clientData, env);

  const { accountId } = await consumeChallenge(env, clientData.challenge, 'registration');
  if (!accountId) throw new HttpError('bad_request', 'Registration challenge has no account.');

  const authData = malformed('attestation object', () => {
    const attestation = expectMap(decodeCbor(attestationBytes));
    return parseAuthenticatorData(expectBytes(attestation.get('authData'), 'authData'));
  });

  // The RP ID hash binds the credential to this domain. Without this check, a
  // credential created for another site could be presented here.
  const expectedRpIdHash = await sha256(utf8(env.RP_ID));
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new HttpError('forbidden', 'Credential was not created for this domain.');
  }

  if ((authData.flags & FLAG_USER_PRESENT) === 0) {
    throw new HttpError('forbidden', 'Authenticator did not confirm user presence.');
  }
  if ((authData.flags & FLAG_USER_VERIFIED) === 0) {
    // We asked for userVerification: 'required'. An authenticator that ignored
    // that is not one we want holding access to location history.
    throw new HttpError('forbidden', 'Authenticator did not verify the user (PIN or biometric required).');
  }
  if (!authData.credentialId || !authData.coseKey) {
    throw new HttpError('bad_request', 'Registration response contains no credential.');
  }

  const { alg, spki } = await coseToSpki(authData.coseKey);

  // Import it once here, so a key that Web Crypto cannot use is rejected now
  // rather than at the user's next sign-in.
  await importVerificationKey(alg, spki);

  return {
    credentialId: toBase64Url(authData.credentialId),
    alg,
    publicKey: toBase64Url(spki),
    signCount: authData.signCount,
    backedUp: (authData.flags & FLAG_BACKED_UP) !== 0,
    accountId,
  };
}

// ------------------------------------------------------------ authentication

export async function beginAuthentication(
  env: Env,
  accountId: string | null
): Promise<AuthenticationChallenge> {
  const challenge = toBase64Url(randomBytes(32));
  await storeChallenge(env, challenge, 'authentication', accountId);

  // With discoverable credentials, allowCredentials stays empty for a
  // usernameless flow — and an empty list also avoids confirming to an
  // unauthenticated caller whether a given handle exists.
  let allowCredentials: Array<{ type: 'public-key'; id: string }> = [];
  if (accountId) {
    const rows = await env.DB.prepare('SELECT id FROM credentials WHERE account_id = ?')
      .bind(accountId)
      .all<{ id: string }>();
    allowCredentials = (rows.results ?? []).map((r) => ({ type: 'public-key' as const, id: r.id }));
  }

  return {
    challenge,
    rpId: env.RP_ID,
    allowCredentials,
    timeout: CHALLENGE_TTL_MS,
    userVerification: 'required',
  };
}

async function importVerificationKey(alg: number, spki: Uint8Array): Promise<CryptoKey> {
  const buffer = spki.slice().buffer as ArrayBuffer;
  try {
    if (alg === COSE_ES256) {
      return await subtleCrypto.importKey('spki', buffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    }
    if (alg === COSE_EDDSA) {
      return await subtleCrypto.importKey('spki', buffer, { name: 'Ed25519' }, false, ['verify']);
    }
    return await subtleCrypto.importKey(
      'spki',
      buffer,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
  } catch {
    throw new HttpError('unsupported', 'This credential uses a key this server cannot verify.');
  }
}

function verifyParams(alg: number): Record<string, unknown> {
  if (alg === COSE_ES256) return { name: 'ECDSA', hash: 'SHA-256' };
  if (alg === COSE_EDDSA) return { name: 'Ed25519' };
  return { name: 'RSASSA-PKCS1-v1_5' };
}

export interface CredentialRow {
  id: string;
  account_id: string;
  alg: number;
  public_key: string;
  sign_count: number;
}

export interface VerifiedAuthentication {
  readonly accountId: string;
  readonly credentialId: string;
  readonly newSignCount: number;
  readonly userVerified: boolean;
  /** True when the counter went backwards — a cloned-authenticator signal. */
  readonly signCountRegressed: boolean;
}

export async function finishAuthentication(
  env: Env,
  result: AuthenticationResult
): Promise<VerifiedAuthentication> {
  if (typeof result.credentialId !== 'string' || result.credentialId.length === 0 || result.credentialId.length > 1400) {
    throw new HttpError('bad_request', 'credentialId is required.');
  }
  const clientDataBytes = decodeField(result.clientDataJSON, 'clientDataJSON', { maxChars: 4096 });
  const authDataBytes = decodeField(result.authenticatorData, 'authenticatorData', { maxChars: 4096 });
  const signature = decodeField(result.signature, 'signature', { maxChars: 2048 });

  const clientData = parseClientData(clientDataBytes, 'webauthn.get');
  assertOrigin(clientData, env);
  await consumeChallenge(env, clientData.challenge, 'authentication');

  const credential = await env.DB.prepare(
    'SELECT id, account_id, alg, public_key, sign_count FROM credentials WHERE id = ?'
  )
    .bind(result.credentialId)
    .first<CredentialRow>();

  if (!credential) throw new HttpError('unauthorized', 'Unknown credential.');

  const authData = parseAuthenticatorData(authDataBytes);

  const expectedRpIdHash = await sha256(utf8(env.RP_ID));
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new HttpError('forbidden', 'Assertion is for a different domain.');
  }
  if ((authData.flags & FLAG_USER_PRESENT) === 0) {
    throw new HttpError('forbidden', 'Authenticator did not confirm user presence.');
  }

  const userVerified = (authData.flags & FLAG_USER_VERIFIED) !== 0;
  if (!userVerified) {
    throw new HttpError('forbidden', 'User verification is required for this site.');
  }

  // The signature covers authenticatorData || SHA-256(clientDataJSON). That
  // hash is what binds the challenge and origin to this signature.
  const signedData = concatBytes(authDataBytes, await sha256(clientDataBytes));
  const key = await importVerificationKey(credential.alg, fromBase64Url(credential.public_key));

  // A malformed signature (wrong length, bad DER) can make `verify` throw
  // rather than return false. Either way the answer is the same: not verified.
  let ok = false;
  try {
    ok = await subtleCrypto.verify(
      verifyParams(credential.alg),
      key,
      signature.slice().buffer as ArrayBuffer,
      signedData.slice().buffer as ArrayBuffer
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new HttpError('unauthorized', 'Signature verification failed.');

  /*
   * Signature counter.
   *
   * Many modern authenticators — notably iCloud Keychain and other synced
   * passkeys — always report zero, so a non-increasing counter cannot be
   * treated as fatal without locking out most users. A counter that goes
   * *backwards* while both values are non-zero is the meaningful signal: it
   * suggests two copies of a credential that was supposed to be unclonable.
   * We record it and let the caller decide, rather than silently allowing it.
   */
  const signCountRegressed =
    credential.sign_count > 0 && authData.signCount > 0 && authData.signCount <= credential.sign_count;

  return {
    accountId: credential.account_id,
    credentialId: credential.id,
    newSignCount: Math.max(authData.signCount, credential.sign_count),
    userVerified,
    signCountRegressed,
  };
}

export { FLAG_BACKUP_ELIGIBLE };
