/**
 * Passkey ceremonies, browser side.
 *
 * Thin by design: the browser's `navigator.credentials` does the cryptography,
 * and this module only translates between the API's ArrayBuffers and the
 * base64url the server speaks. Every security decision — challenge freshness,
 * origin binding, user verification, replay — is enforced in
 * src/server/auth/webauthn.ts, because a check performed only in the client is
 * not a check.
 */

import { fromBase64Url, toBase64Url } from '../../shared/encoding';
import type {
  ApiResponse,
  AuthenticationChallenge,
  RegistrationChallenge,
} from '../../shared/types';

export class PasskeyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PasskeyError';
    this.code = code;
  }
}

export function passkeysAvailable(): boolean {
  return (
    typeof PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.create === 'function' &&
    // Passkeys require a secure context. localhost counts as one.
    window.isSecureContext
  );
}

/** Whether this device has a built-in authenticator (Touch ID, Windows Hello). */
export async function platformAuthenticatorAvailable(): Promise<boolean> {
  if (!passkeysAvailable()) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const payload = (await response.json().catch(() => null)) as ApiResponse<T> | null;
  if (!payload) throw new PasskeyError('transport', `Unexpected response (HTTP ${response.status}).`);
  if (!payload.ok) throw new PasskeyError(payload.error, payload.message);
  return payload.data;
}

const buffer = (b64: string): ArrayBuffer => {
  const bytes = fromBase64Url(b64);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

// ------------------------------------------------------------- registration

export async function register(options: {
  handle: string;
  displayName?: string;
  invite?: string;
  label?: string;
}): Promise<void> {
  if (!passkeysAvailable()) {
    throw new PasskeyError('unsupported', 'This browser does not support passkeys.');
  }

  const challenge = await api<RegistrationChallenge>('/api/auth/register/begin', {
    handle: options.handle,
    displayName: options.displayName,
    invite: options.invite,
  });

  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        challenge: buffer(challenge.challenge),
        rp: challenge.rp,
        user: {
          id: buffer(challenge.user.id),
          name: challenge.user.name,
          displayName: challenge.user.displayName,
        },
        pubKeyCredParams: challenge.pubKeyCredParams as PublicKeyCredentialParameters[],
        excludeCredentials: challenge.excludeCredentials.map((c) => ({
          type: 'public-key' as const,
          id: buffer(c.id),
        })),
        timeout: challenge.timeout,
        authenticatorSelection: challenge.authenticatorSelection,
        attestation: challenge.attestation,
      },
    });
  } catch (error) {
    throw translate(error);
  }

  if (!(credential instanceof PublicKeyCredential)) {
    throw new PasskeyError('cancelled', 'No passkey was created.');
  }

  const response = credential.response as AuthenticatorAttestationResponse;

  await api('/api/auth/register/finish', {
    credentialId: credential.id,
    clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
    attestationObject: toBase64Url(new Uint8Array(response.attestationObject)),
    transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    label: options.label,
  });
}

// ------------------------------------------------------------ authentication

export async function signIn(handle?: string): Promise<{ displayName: string; role: string }> {
  if (!passkeysAvailable()) {
    throw new PasskeyError('unsupported', 'This browser does not support passkeys.');
  }

  const challenge = await api<AuthenticationChallenge>('/api/auth/login/begin', { handle });

  let assertion: Credential | null;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge: buffer(challenge.challenge),
        rpId: challenge.rpId,
        // Empty means "offer any discoverable credential for this site", which
        // is the usernameless flow. The server sends an empty list for an
        // unknown handle too, so this endpoint is not a handle oracle.
        allowCredentials: challenge.allowCredentials.map((c) => ({
          type: 'public-key' as const,
          id: buffer(c.id),
        })),
        timeout: challenge.timeout,
        userVerification: challenge.userVerification,
      },
    });
  } catch (error) {
    throw translate(error);
  }

  if (!(assertion instanceof PublicKeyCredential)) {
    throw new PasskeyError('cancelled', 'Sign-in was cancelled.');
  }

  const response = assertion.response as AuthenticatorAssertionResponse;

  return api<{ displayName: string; role: string }>('/api/auth/login/finish', {
    credentialId: assertion.id,
    clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
    authenticatorData: toBase64Url(new Uint8Array(response.authenticatorData)),
    signature: toBase64Url(new Uint8Array(response.signature)),
    userHandle: response.userHandle ? toBase64Url(new Uint8Array(response.userHandle)) : null,
  });
}

export async function signOut(): Promise<void> {
  await api('/api/auth/logout', {});
}

/**
 * Turn a WebAuthn DOMException into something worth showing a person.
 *
 * The browser deliberately returns the same `NotAllowedError` for "the user
 * declined" and "no credential matched", so that a site cannot probe which
 * passkeys someone holds. That means this message has to cover both.
 */
function translate(error: unknown): PasskeyError {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
        return new PasskeyError('cancelled', 'Cancelled, or no matching passkey on this device.');
      case 'InvalidStateError':
        return new PasskeyError('exists', 'This device already has a passkey for this account.');
      case 'SecurityError':
        return new PasskeyError(
          'origin',
          'The site origin does not match its passkey configuration. Check RP_ID.'
        );
      case 'NotSupportedError':
        return new PasskeyError('unsupported', 'This authenticator is not supported.');
      case 'AbortError':
        return new PasskeyError('cancelled', 'Sign-in was cancelled.');
      default:
        return new PasskeyError('unknown', error.message || 'Passkey ceremony failed.');
    }
  }
  return new PasskeyError('unknown', error instanceof Error ? error.message : 'Passkey ceremony failed.');
}
