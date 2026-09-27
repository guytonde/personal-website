/**
 * Vault client: enrolment, sync, and the location collection policy.
 *
 * The rule that shapes this whole module: plaintext never leaves it. Fixes are
 * sealed by src/client/vault/vault.ts before any `fetch` happens, and the only
 * thing that crosses the network is a ciphertext blob and an opaque device id.
 *
 * Browser background-location limits, stated plainly
 * --------------------------------------------------
 * A web page cannot track location in the background on iOS. Safari suspends
 * timers and `watchPosition` the moment the tab is not frontmost, and there is
 * no Background Geolocation API and no equivalent to a background fetch that
 * fires on significant location change. Android Chrome is better but still
 * throttles hard and is killed freely under memory pressure.
 *
 * That is a platform constraint, not something this code can work around, and
 * anyone claiming otherwise for a web app is wrong. What the web client
 * honestly provides is foreground tracking, plus a "share my location now"
 * action. The wire format in src/shared/vault-format.ts is deliberately
 * platform-neutral so a native iOS/Android app — which *can* register for
 * significant-location-change events — produces identical blobs against the
 * same API.
 */

import { fromBase64Url, toBase64Url } from '../../shared/encoding';
import type { ApiResponse, DeviceMetadata, VaultManifest } from '../../shared/types';
import { hourBucket, type LocationBatch, type LocationFix } from '../../shared/vault-format';
import { detectCryptoSupport } from '../../shared/webcrypto';
import * as keystore from './keystore';
import {
  createDeviceIdentity,
  createEpochKeyMaterial,
  openBatch,
  reducePrecision,
  sealBatch,
  unwrapEpochKey,
  wrapEpochKeyFor,
  VaultCryptoError,
} from './vault';

export class VaultClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VaultClientError';
    this.code = code;
  }
}

// ------------------------------------------------------------ tracking policy

export type TrackingMode = 'off' | 'manual' | 'balanced' | 'precise';

export interface TrackingPolicy {
  readonly mode: TrackingMode;
  /** Minimum seconds between uploads. */
  readonly intervalSeconds: number;
  /** Metres of movement below which a new fix is not worth uploading. */
  readonly minDistanceM: number;
  /** Decimal places retained before encryption. 3 ≈ 110 m. */
  readonly precisionDecimals: number;
  /** Fixes buffered before an upload, so one drive is one object, not forty. */
  readonly batchSize: number;
  /** Below this battery fraction, drop to the battery-saving profile. */
  readonly lowBatteryThreshold: number;
  readonly includeBattery: boolean;
  readonly includeSpeedHeading: boolean;
}

/**
 * Presets.
 *
 * `manual` is the default, not `balanced`. Continuous tracking should be a
 * decision somebody makes, not something that starts happening because they
 * opened a page.
 */
export const TRACKING_PRESETS: Readonly<Record<TrackingMode, TrackingPolicy>> = {
  off: {
    mode: 'off',
    intervalSeconds: 0,
    minDistanceM: 0,
    precisionDecimals: 0,
    batchSize: 0,
    lowBatteryThreshold: 0,
    includeBattery: false,
    includeSpeedHeading: false,
  },
  manual: {
    mode: 'manual',
    intervalSeconds: 0,
    minDistanceM: 0,
    precisionDecimals: 4,
    batchSize: 1,
    lowBatteryThreshold: 0.15,
    includeBattery: true,
    includeSpeedHeading: false,
  },
  balanced: {
    mode: 'balanced',
    intervalSeconds: 180,
    // Significant-change tracking, approximated: a fix within 150 m of the
    // last one is not news, and suppressing it saves both battery and a blob.
    minDistanceM: 150,
    precisionDecimals: 4,
    batchSize: 6,
    lowBatteryThreshold: 0.15,
    includeBattery: true,
    includeSpeedHeading: true,
  },
  precise: {
    mode: 'precise',
    intervalSeconds: 30,
    minDistanceM: 25,
    precisionDecimals: 5,
    batchSize: 4,
    lowBatteryThreshold: 0.1,
    includeBattery: true,
    includeSpeedHeading: true,
  },
};

/** Battery-saving fallback, applied automatically below the threshold. */
const LOW_BATTERY_POLICY: Partial<TrackingPolicy> = {
  intervalSeconds: 900,
  minDistanceM: 500,
  precisionDecimals: 3,
  batchSize: 8,
};

// --------------------------------------------------------------------- api

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * fetch, with a timeout and with transport failures named.
 *
 * The raw exception for "offline" is a TypeError reading "Failed to fetch",
 * which is what the user would otherwise see in the status line. The timeout
 * matters too: a hung upload would hold the tracking loop's lock forever.
 */
async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...(typeof AbortSignal.timeout === 'function' && { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
      ...init,
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    throw new VaultClientError(
      'network',
      timedOut ? 'The server took too long to answer. Will retry.' : 'Offline, or the server is unreachable. Will retry.'
    );
  }
}

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await request(url, {
    ...init,
    headers: { accept: 'application/json', ...init.headers },
  });

  if (response.status === 401) {
    throw new VaultClientError('unauthorized', 'Your session expired. Sign in again.');
  }

  const payload = (await response.json().catch(() => null)) as ApiResponse<T> | null;
  if (!payload) throw new VaultClientError('transport', `Unexpected response (HTTP ${response.status}).`);
  if (!payload.ok) throw new VaultClientError(payload.error, payload.message);
  return payload.data;
}

const postJson = <T>(url: string, body: unknown): Promise<T> =>
  api<T>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

// ------------------------------------------------------------------ enrolment

export interface FamilyState {
  readonly familyId: string;
  readonly currentEpoch: number;
  readonly memberCount: number;
  readonly role: 'owner' | 'member';
  readonly retentionDays: number;
}

/**
 * Register this device with the family.
 *
 * Only public keys are sent. The private halves were generated with
 * `extractable: false` and stay in IndexedDB as opaque handles — which also
 * means this device cannot be "restored" onto another one. A replacement phone
 * enrols fresh; that is what the recovery key is for.
 */
export async function enrolThisDevice(label: string): Promise<keystore.StoredDevice> {
  const support = await detectCryptoSupport();
  if (!support.x25519 || !support.ed25519) {
    throw new VaultClientError(
      'unsupported',
      'This browser lacks X25519 or Ed25519 in Web Crypto, so it cannot hold a vault key. ' +
        'Try a current Chrome, Safari or Firefox.'
    );
  }

  const existing = await keystore.getDevice();
  if (existing) return existing;

  const family = await api<FamilyState>('/api/vault/family');
  const identity = await createDeviceIdentity();

  const registration = await postJson<{ deviceId: string; currentEpoch: number }>(
    '/api/vault/devices',
    {
      kemPublicKey: toBase64Url(identity.kemPublicRaw),
      sigPublicKey: toBase64Url(identity.sigPublicRaw),
      label,
    }
  );

  const device: Omit<keystore.StoredDevice, 'id'> = {
    deviceId: registration.deviceId,
    accountId: '',
    familyId: family.familyId,
    kemPrivate: identity.kemPrivate,
    kemPublicRaw: identity.kemPublicRaw,
    sigPrivate: identity.sigPrivate,
    sigPublicRaw: identity.sigPublicRaw,
    enrolledAt: Date.now(),
    label,
  };

  try {
    await keystore.putDevice(device);
  } catch (error) {
    /*
     * The server has the device, but this browser failed to store its keys
     * (storage full, private mode, blocked). Those keys are non-extractable
     * and now unrecoverable, so the server-side device must not stay active:
     * every future rotation would wrap keys to a device nobody holds.
     * Revocation is best effort; the original failure is what to report.
     */
    await api(`/api/vault/devices/${registration.deviceId}`, { method: 'DELETE' }).catch(() => undefined);
    throw new VaultClientError(
      'storage',
      `This browser could not store the device keys (${error instanceof Error ? error.message : 'storage error'}). ` +
        'Free some space or leave private browsing, then try again.'
    );
  }
  return { ...device, id: 'self' };
}

export const getFamily = (): Promise<FamilyState> => api<FamilyState>('/api/vault/family');

export const listDevices = (): Promise<{ devices: DeviceMetadata[] }> =>
  api<{ devices: DeviceMetadata[] }>('/api/vault/devices');

/**
 * Fetch and open the epoch key addressed to this device.
 *
 * The signature on the envelope is verified against the *sending* device's
 * registered public key before the key inside is used. Skipping that check
 * would let a compromised server mint an epoch of its own choosing and read
 * everything uploaded afterwards — the one attack the whole envelope
 * construction exists to prevent.
 */
export async function fetchEpochKey(epoch: number): Promise<Uint8Array> {
  const device = await keystore.getDevice();
  if (!device) throw new VaultClientError('no_device', 'This device is not enrolled.');

  const cached = await keystore.getEpochKey(epoch);
  if (cached) {
    return new Uint8Array(await crypto.subtle.exportKey('raw', cached.key));
  }

  const response = await request(`/api/vault/epoch/${epoch}/envelope/${device.deviceId}`);
  if (response.status === 401) {
    throw new VaultClientError('unauthorized', 'Your session expired. Sign in again.');
  }
  // Only a 404 means "no envelope exists". Anything else is the server or the
  // network failing, and must not be mistaken for a missing key: the sync
  // loop treats those two very differently.
  if (response.status === 404) {
    throw new VaultClientError(
      'no_envelope',
      `No epoch key for this device at epoch ${epoch}. Another device must share it with you.`
    );
  }
  if (!response.ok) {
    throw new VaultClientError('network', `Could not fetch the epoch key (HTTP ${response.status}). Will retry.`);
  }

  const envelope = new Uint8Array(await response.arrayBuffer());
  const { devices } = await listDevices();

  // The envelope does not say who sent it, so every active device is a
  // candidate signer. Trying each is cheap and avoids trusting an unsigned
  // claim about authorship.
  for (const candidate of devices) {
    try {
      const { keyMaterial } = await unwrapEpochKey(
        envelope,
        { deviceId: device.deviceId, kemPrivate: device.kemPrivate },
        device.familyId,
        fromBase64Url(candidate.sigPublicKey),
        candidate.deviceId
      );

      await keystore.putEpochKey({
        epoch,
        key: await crypto.subtle.importKey('raw', keyMaterial.slice().buffer as ArrayBuffer, 'HKDF', true, [
          'deriveKey',
          'deriveBits',
        ]),
        receivedAt: Date.now(),
        expiresAt: null,
      });

      return keyMaterial;
    } catch {
      // Wrong candidate; keep looking.
    }
  }

  throw new VaultClientError(
    'envelope_unverified',
    'The epoch key envelope did not verify against any registered device. Refusing to use it.'
  );
}

// -------------------------------------------------------------------- upload

export interface UploadResult {
  readonly key: string;
  readonly size: number;
}

export async function uploadBatch(fixes: readonly LocationFix[], epoch: number): Promise<UploadResult> {
  const device = await keystore.getDevice();
  if (!device) throw new VaultClientError('no_device', 'This device is not enrolled.');
  if (fixes.length === 0) throw new VaultClientError('empty', 'Nothing to upload.');

  const epochKeyMaterial = await fetchEpochKey(epoch);

  const batch: LocationBatch = { v: 1, dev: device.deviceId, fixes };
  const sealed = await sealBatch(batch, {
    familyId: device.familyId,
    deviceId: device.deviceId,
    epoch,
    epochKeyMaterial,
    signingKey: device.sigPrivate,
  });

  return api<UploadResult>(`/api/vault/objects/${device.deviceId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: sealed.slice().buffer as ArrayBuffer,
  });
}

// ---------------------------------------------------------------------- sync

export interface DecryptedPoint extends LocationFix {
  readonly deviceId: string;
}

/**
 * Pull new objects and decrypt them locally.
 *
 * Note the shape: the client asks "what is new since T?" and gets object keys
 * back. There is no endpoint that answers "where is Alice?", because the
 * server has no way to know. Reconstructing a timeline is this function's job,
 * after the bytes are in the browser.
 */
export interface SyncResult {
  readonly points: DecryptedPoint[];
  readonly cursor: number;
  /**
   * Objects that failed a signature or decryption check. Not expected in
   * normal operation: a non-zero count means this device was served data that
   * did not come from a family member's device, and the UI says so.
   */
  readonly rejected: number;
}

/**
 * How one object's failure is handled. The distinction is the point:
 *
 *   skip    expected, e.g. an epoch this device joined after. Move past it.
 *   reject  failed an integrity check. Move past it, but count it and tell
 *           the user. Silently hiding forged data is the worst option.
 *   retry   transient (network, 5xx). Stop, and leave the cursor before this
 *           object so the next sync picks it up again.
 */
function classify(error: unknown): 'skip' | 'reject' | 'retry' {
  if (error instanceof VaultCryptoError) return 'reject';
  if (error instanceof VaultClientError) {
    if (error.code === 'no_envelope' || error.code === 'not_found') return 'skip';
    if (error.code === 'envelope_unverified') return 'reject';
  }
  return 'retry';
}

export async function sync(since: number): Promise<SyncResult> {
  const device = await keystore.getDevice();
  if (!device) throw new VaultClientError('no_device', 'This device is not enrolled.');

  const manifest = await api<VaultManifest>(`/api/vault/manifest?since=${since}`);
  const { devices } = await listDevices();
  const byId = new Map(devices.map((d) => [d.deviceId as string, d]));

  const points: DecryptedPoint[] = [];
  let cursor = since;
  let rejected = 0;

  for (const object of manifest.objects) {
    const sender = byId.get(object.deviceId as string);
    if (!sender) {
      // A revoked device; its old blobs are not rendered.
      cursor = Math.max(cursor, object.uploadedAt);
      continue;
    }

    try {
      const epochKeyMaterial = await fetchEpochKey(object.epoch);
      const response = await request(`/api/vault/object/${object.key}`);
      if (response.status === 401) throw new VaultClientError('unauthorized', 'Your session expired. Sign in again.');
      // Deleted by retention since the manifest was read.
      if (response.status === 404) throw new VaultClientError('not_found', 'Object no longer exists.');
      if (!response.ok) throw new VaultClientError('network', `HTTP ${response.status}`);

      const blob = new Uint8Array(await response.arrayBuffer());
      const batch = await openBatch(blob, {
        familyId: device.familyId,
        deviceId: object.deviceId as string,
        epochKeyMaterial,
        senderSigPublicKey: fromBase64Url(sender.sigPublicKey),
      });

      for (const fix of batch.fixes) points.push({ ...fix, deviceId: batch.dev });
    } catch (error) {
      if (error instanceof VaultClientError && error.code === 'unauthorized') throw error;

      const outcome = classify(error);
      if (outcome === 'retry') break;
      if (outcome === 'reject') {
        rejected++;
        console.warn('[vault] rejected object', object.key, error instanceof Error ? error.message : error);
      }
    }
    cursor = Math.max(cursor, object.uploadedAt);
  }

  points.sort((a, b) => a.t - b.t);
  return { points, cursor, rejected };
}

// ------------------------------------------------------------ epoch rotation

/**
 * Mint a new epoch and wrap it to every current device.
 *
 * Called after removing a member or revoking a device. The sequence is
 * begin -> wrap to each target -> commit, and the Durable Object refuses to
 * commit unless every device captured at `begin` has an envelope. Committing
 * with one missing would advance the family past a key that device can never
 * obtain, and its owner would simply stop seeing anyone.
 */
export async function rotateEpoch(): Promise<{ epoch: number; wrapped: number }> {
  const device = await keystore.getDevice();
  if (!device) throw new VaultClientError('no_device', 'This device is not enrolled.');

  const begin = await postJson<{
    epoch: number;
    targets: Array<{ deviceId: string; kemPublicKey: string; label: string }>;
  }>('/api/vault/epoch/begin', {});

  const epochKeyMaterial = createEpochKeyMaterial();

  for (const target of begin.targets) {
    const envelope = await wrapEpochKeyFor(
      { deviceId: target.deviceId, kemPublicKey: fromBase64Url(target.kemPublicKey) },
      begin.epoch,
      epochKeyMaterial,
      device.familyId,
      device.sigPrivate,
      device.deviceId
    );

    await api(`/api/vault/epoch/${begin.epoch}/envelope/${target.deviceId}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'x-vault-device': device.deviceId,
      },
      body: envelope.slice().buffer as ArrayBuffer,
    });
  }

  // Stored before committing. If the commit fails, an unused key for an
  // epoch that never happened is harmless. The other order risks committing
  // an epoch and then failing to keep its key on the device that minted it.
  await keystore.putEpochKey({
    epoch: begin.epoch,
    key: await crypto.subtle.importKey('raw', epochKeyMaterial.slice().buffer as ArrayBuffer, 'HKDF', true, [
      'deriveKey',
      'deriveBits',
    ]),
    receivedAt: Date.now(),
    expiresAt: null,
  });

  await postJson('/api/vault/epoch/commit', { epoch: begin.epoch });

  return { epoch: begin.epoch, wrapped: begin.targets.length };
}

// ------------------------------------------------------------- geolocation

export interface CaptureOptions {
  readonly policy: TrackingPolicy;
  readonly previous?: LocationFix | null;
}

/**
 * Take one fix and shape it according to policy.
 *
 * Precision reduction happens here, before encryption. Reducing it afterwards
 * would be theatre — the exact value is already sealed into a blob that lives
 * for the retention period.
 */
export async function capture(options: CaptureOptions): Promise<LocationFix | null> {
  const policy = await applyBatterySaving(options.policy);

  if (!('geolocation' in navigator) || !navigator.geolocation) {
    throw new VaultClientError('unsupported', 'This browser does not provide location, so sharing is not possible here.');
  }

  const position = await new Promise<GeolocationPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: policy.mode === 'precise',
      // Never longer than the reporting interval: a cached fix older than that
      // would make a stationary reading out of a moving one.
      maximumAge: Math.max(0, policy.intervalSeconds * 1000) / 2,
      timeout: 20_000,
    });
  });

  const [lat, lon] = reducePrecision(
    position.coords.latitude,
    position.coords.longitude,
    policy.precisionDecimals
  );

  // Suppress fixes that say nothing new. Fewer blobs is less metadata, and
  // upload timing is the main thing the server can still infer.
  if (options.previous && policy.minDistanceM > 0) {
    const moved = haversineMetres(options.previous.lat, options.previous.lon, lat, lon);
    if (moved < policy.minDistanceM) return null;
  }

  const fix: Record<string, unknown> = {
    t: Date.now(),
    lat,
    lon,
    acc: Math.round(position.coords.accuracy),
    src: position.coords.altitude !== null ? 'gps' : 'net',
  };

  if (position.coords.altitude !== null) fix.alt = Math.round(position.coords.altitude);
  if (policy.includeSpeedHeading) {
    if (position.coords.speed !== null) fix.spd = Math.round(position.coords.speed * 10) / 10;
    if (position.coords.heading !== null) fix.hdg = Math.round(position.coords.heading);
  }
  if (policy.includeBattery) {
    const battery = await readBattery();
    if (battery) {
      fix.bat = Math.round(battery.level * 100) / 100;
      fix.chg = battery.charging;
    }
  }

  return fix as unknown as LocationFix;
}

async function applyBatterySaving(policy: TrackingPolicy): Promise<TrackingPolicy> {
  const battery = await readBattery();
  if (!battery || battery.charging || battery.level > policy.lowBatteryThreshold) return policy;
  return { ...policy, ...LOW_BATTERY_POLICY };
}

interface BatteryReading {
  level: number;
  charging: boolean;
}

async function readBattery(): Promise<BatteryReading | null> {
  const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryReading> };
  if (typeof nav.getBattery !== 'function') return null;
  try {
    const battery = await nav.getBattery();
    return { level: battery.level, charging: battery.charging };
  } catch {
    return null;
  }
}

/** Great-circle distance in metres. */
function haversineMetres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export { hourBucket };
