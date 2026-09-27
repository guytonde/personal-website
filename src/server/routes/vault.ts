/**
 * Vault API.
 *
 * Everything this module does falls into four categories:
 *
 *   1. Decide whether the caller is a current member of the family.
 *   2. Verify that an uploaded object is signed by a device that member owns.
 *   3. Move opaque bytes between the client and R2.
 *   4. Serialise epoch transitions through the family's Durable Object.
 *
 * There is no fifth category. No handler here reads a plaintext coordinate,
 * because no handler here *can* — the only keys involved are public signature
 * keys, used to check that ciphertext came from who it claims.
 *
 * Read this file alongside docs/ZERO-KNOWLEDGE.md; the guarantees claimed
 * there are the ones enforced below.
 */

import { fromBase64Url, toBase64Url } from '../../shared/encoding';
import { importPublicKey, randomBytes, sha256, verifyEd25519 } from '../../shared/webcrypto';
import { utf8 } from '../../shared/encoding';
import {
  MAX_OBJECT_BYTES,
  deviceIdFromBlobKey,
  familyIdFromKey,
  hourBucket,
  isValidObjectKey,
  objectKeys,
  parseBlob,
  parseEnvelope,
} from '../../shared/vault-format';
import type { DeviceMetadata, FamilyMetadata, Id, VaultManifest } from '../../shared/types';
import { HttpError, json, readBytes, readJson, type Ctx } from '../http';
import { familyRoomFor, gatekeeperFor } from '../durable-clients';
import { requireScope } from '../session';

// ------------------------------------------------------------- membership

interface MembershipRow {
  family_id: string;
  role: string;
  current_epoch: number;
  retention_days: number;
}

/**
 * Resolve the caller's current family membership.
 *
 * `removed_at IS NULL` is the load-bearing clause. A removed member keeps a
 * valid session cookie until it expires; this is what makes their next request
 * a 403. The cryptographic side of removal — a new epoch they cannot open — is
 * the backstop for when this check is bypassed entirely.
 */
async function requireMembership(ctx: Ctx): Promise<MembershipRow> {
  const session = requireScope(ctx.session, 'vault');

  const row = await ctx.env.DB.prepare(
    `SELECT m.family_id, m.role, f.current_epoch, f.retention_days
       FROM family_members m
       JOIN families f ON f.id = m.family_id
      WHERE m.account_id = ? AND m.removed_at IS NULL
      LIMIT 1`
  )
    .bind(session.accountId)
    .first<MembershipRow>();

  if (!row) throw new HttpError('forbidden', 'You are not a member of a family.');
  return row;
}

async function requireOwner(ctx: Ctx): Promise<MembershipRow> {
  const membership = await requireMembership(ctx);
  if (membership.role !== 'owner') {
    throw new HttpError('forbidden', 'Only the family owner can do that.');
  }
  return membership;
}

interface DeviceRow {
  id: string;
  account_id: string;
  family_id: string;
  kem_public_key: string;
  sig_public_key: string;
  label: string;
  kind: string;
  enrolled_at: number;
  revoked_at: number | null;
  last_seen_at: number | null;
}

async function activeDevices(env: Env, familyId: string): Promise<DeviceRow[]> {
  const rows = await env.DB.prepare(
    `SELECT id, account_id, family_id, kem_public_key, sig_public_key, label, kind,
            enrolled_at, revoked_at, last_seen_at
       FROM devices
      WHERE family_id = ? AND revoked_at IS NULL
      ORDER BY enrolled_at`
  )
    .bind(familyId)
    .all<DeviceRow>();
  return rows.results ?? [];
}

const toDeviceMetadata = (row: DeviceRow): DeviceMetadata => ({
  deviceId: row.id as Id,
  accountId: row.account_id as Id,
  kemPublicKey: row.kem_public_key,
  sigPublicKey: row.sig_public_key,
  label: row.label,
  enrolledAt: row.enrolled_at,
  revokedAt: row.revoked_at,
  lastSeenAt: row.last_seen_at,
});

// ------------------------------------------------------------------ family

export async function createFamily(ctx: Ctx): Promise<Response> {
  const session = requireScope(ctx.session, 'vault');

  const existing = await ctx.env.DB.prepare(
    'SELECT family_id FROM family_members WHERE account_id = ? AND removed_at IS NULL'
  )
    .bind(session.accountId)
    .first<{ family_id: string }>();

  if (existing) throw new HttpError('conflict', 'You already belong to a family.');

  const familyId = toBase64Url(randomBytes(12));
  const now = Date.now();

  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      'INSERT INTO families (id, owner_id, current_epoch, created_at, retention_days) VALUES (?, ?, 0, ?, 30)'
    ).bind(familyId, session.accountId, now),
    ctx.env.DB.prepare(
      "INSERT INTO family_members (family_id, account_id, role, joined_at) VALUES (?, ?, 'owner', ?)"
    ).bind(familyId, session.accountId, now),
  ]);

  await familyRoomFor(ctx.env, familyId).initialise(0);

  const body: FamilyMetadata = { familyId: familyId as Id, currentEpoch: 0, createdAt: now, memberCount: 1 };
  return json(body, { status: 201 });
}

export async function getFamily(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);

  const count = await ctx.env.DB.prepare(
    'SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND removed_at IS NULL'
  )
    .bind(membership.family_id)
    .first<{ n: number }>();

  return json({
    familyId: membership.family_id,
    currentEpoch: membership.current_epoch,
    memberCount: count?.n ?? 0,
    role: membership.role,
    retentionDays: membership.retention_days,
  });
}

// ----------------------------------------------------------------- devices

/**
 * Enrol a device.
 *
 * Only public keys cross this boundary. The private halves were generated in
 * the browser with `extractable: false` and cannot leave it — which is also
 * why there is no "restore device" endpoint: a lost device is replaced by
 * enrolling a new one, not by recovering the old one's keys.
 */
export async function enrolDevice(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);
  const session = ctx.session!;

  const input = await readJson<{
    kemPublicKey?: unknown;
    sigPublicKey?: unknown;
    label?: unknown;
    kind?: unknown;
  }>(ctx.request, 4096);

  const kem = expectRawKey(input.kemPublicKey, 'kemPublicKey');
  const sig = expectRawKey(input.sigPublicKey, 'sigPublicKey');
  const label = typeof input.label === 'string' ? input.label.slice(0, 64) : 'device';
  const kind = input.kind === 'recovery' ? 'recovery' : 'device';

  // Reject keys Web Crypto cannot import, so a malformed key fails at
  // enrolment rather than at the first upload from a device three days later.
  try {
    await importPublicKey('X25519', fromBase64Url(kem), []);
    await importPublicKey('Ed25519', fromBase64Url(sig), ['verify']);
  } catch {
    throw new HttpError('bad_request', 'A device key is not a usable X25519 / Ed25519 public key.');
  }

  const deviceId = toBase64Url(randomBytes(12));
  const now = Date.now();

  await ctx.env.DB.prepare(
    `INSERT INTO devices
       (id, account_id, family_id, kem_public_key, sig_public_key, label, kind, enrolled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(deviceId, session.accountId, membership.family_id, kem, sig, label, kind, now)
    .run();

  await audit(ctx, 'device.enrol', deviceId, label);

  /*
   * The new device holds no epoch key yet.
   *
   * It cannot be handed one here: the server has no epoch key to hand over.
   * Another device that already holds it — or the recovery key — must wrap it
   * and upload an envelope. Until that happens the device can upload (it can
   * encrypt under nothing, so in practice it waits) but cannot read.
   */
  return json(
    {
      deviceId,
      needsEpochKey: true,
      currentEpoch: membership.current_epoch,
    },
    { status: 201 }
  );
}

export async function listDevices(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);
  const devices = await activeDevices(ctx.env, membership.family_id);
  return json({ devices: devices.map(toDeviceMetadata) });
}

/**
 * Revoke a device.
 *
 * Revocation alone stops the device *uploading* and stops it being included in
 * future epochs. It does not reach into the device and delete the keys it
 * already has — nothing can. The caller is expected to follow this with a
 * rotation, and the client does so automatically.
 */
export async function revokeDevice(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);
  const session = ctx.session!;
  const deviceId = ctx.params['deviceId']!;

  const device = await ctx.env.DB.prepare(
    'SELECT id, account_id, family_id FROM devices WHERE id = ? AND family_id = ?'
  )
    .bind(deviceId, membership.family_id)
    .first<DeviceRow>();

  if (!device) throw new HttpError('not_found', 'No such device.');

  // You may revoke your own devices; the owner may revoke anyone's.
  if (device.account_id !== session.accountId && membership.role !== 'owner') {
    throw new HttpError('forbidden', 'You cannot revoke another member’s device.');
  }

  await ctx.env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').bind(Date.now(), deviceId).run();
  await audit(ctx, 'device.revoke', deviceId, null);

  return json({
    revoked: deviceId,
    rotationRequired: true,
    note:
      'Rotate the epoch now. Until you do, the revoked device can still decrypt anything ' +
      'encrypted under the current epoch key, which it already holds.',
  });
}

// ------------------------------------------------------------------ epochs

export async function beginRotation(ctx: Ctx): Promise<Response> {
  const membership = await requireOwner(ctx);

  const devices = await activeDevices(ctx.env, membership.family_id);
  if (devices.length === 0) throw new HttpError('conflict', 'Enrol a device before rotating.');

  const room = familyRoomFor(ctx.env, membership.family_id);
  await room.initialise(membership.current_epoch);

  const result = await room.beginRotation(devices.map((d) => d.id));
  if (!result.ok) {
    throw new HttpError(
      'conflict',
      'Another rotation is already in progress.',
      Math.ceil((result.expiresAt - Date.now()) / 1000)
    );
  }

  await ctx.env.DB.prepare('UPDATE families SET pending_epoch = ? WHERE id = ?')
    .bind(result.ticket.epoch, membership.family_id)
    .run();

  return json({
    epoch: result.ticket.epoch,
    expiresAt: result.ticket.expiresAt,
    // Everything the client needs to wrap the new key, and nothing else.
    targets: devices.map((d) => ({
      deviceId: d.id,
      kemPublicKey: d.kem_public_key,
      label: d.label,
      kind: d.kind,
    })),
  });
}

/**
 * Store one wrapped epoch key.
 *
 * The body is a `VKE1` envelope. The Worker parses its header to check the
 * epoch matches and verifies the signature against the *uploading* device's
 * public key, then writes it. It cannot open the envelope, and does not try.
 */
export async function putEnvelope(ctx: Ctx): Promise<Response> {
  const membership = await requireOwner(ctx);
  const epoch = Number(ctx.params['epoch']);
  const targetDeviceId = ctx.params['deviceId']!;

  if (!Number.isInteger(epoch) || epoch <= 0) throw new HttpError('bad_request', 'Invalid epoch.');

  const bytes = await readBytes(ctx.request, 4096);

  let envelope;
  try {
    envelope = parseEnvelope(bytes);
  } catch (e) {
    throw new HttpError('bad_request', e instanceof Error ? e.message : 'Malformed envelope.');
  }
  if (envelope.epoch !== epoch) throw new HttpError('bad_request', 'Envelope epoch does not match the URL.');

  const signerId = ctx.request.headers.get('x-vault-device');
  if (!signerId) throw new HttpError('bad_request', 'Missing X-Vault-Device header.');

  const signer = await requireOwnDevice(ctx, signerId, membership.family_id);
  const signerKey = await importPublicKey('Ed25519', fromBase64Url(signer.sig_public_key), ['verify']);
  if (!(await verifyEd25519(signerKey, envelope.signature, envelope.signedRegion).catch(() => false))) {
    throw new HttpError('forbidden', 'Envelope signature did not verify.');
  }

  const target = await ctx.env.DB.prepare(
    'SELECT id FROM devices WHERE id = ? AND family_id = ? AND revoked_at IS NULL'
  )
    .bind(targetDeviceId, membership.family_id)
    .first<{ id: string }>();
  if (!target) throw new HttpError('not_found', 'Target device is not an active member device.');

  const key = objectKeys.envelope(membership.family_id, epoch, targetDeviceId);
  await ctx.env.VAULT.put(key, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });

  // No compensation here, unlike putObject: the envelope key is deterministic
  // and the insert is an upsert, so a retry after a failure simply overwrites
  // both halves and converges.
  await ctx.env.DB.prepare(
    `INSERT INTO epoch_envelopes (family_id, epoch, device_id, object_key, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (family_id, epoch, device_id) DO UPDATE SET object_key = excluded.object_key`
  )
    .bind(membership.family_id, epoch, targetDeviceId, key, Date.now())
    .run();

  return json({ stored: key });
}

export async function commitRotation(ctx: Ctx): Promise<Response> {
  const membership = await requireOwner(ctx);
  const input = await readJson<{ epoch?: unknown }>(ctx.request, 1024);
  const epoch = Number(input.epoch);
  if (!Number.isInteger(epoch)) throw new HttpError('bad_request', 'epoch is required.');

  const covered = await ctx.env.DB.prepare(
    'SELECT device_id FROM epoch_envelopes WHERE family_id = ? AND epoch = ?'
  )
    .bind(membership.family_id, epoch)
    .all<{ device_id: string }>();

  const room = familyRoomFor(ctx.env, membership.family_id);
  const result = await room.commitRotation(epoch, (covered.results ?? []).map((r) => r.device_id));

  if (!result.ok) {
    if (result.reason === 'incomplete') {
      throw new HttpError(
        'conflict',
        `Rotation is missing envelopes for ${result.missing?.length ?? 0} device(s). ` +
          'Committing now would lock them out permanently.'
      );
    }
    throw new HttpError('conflict', 'No matching rotation is in progress.');
  }

  // If this update fails after the room has committed, the room and D1
  // disagree about the current epoch. A retry of this request repairs it: the
  // room reports an already-committed epoch as success (see FamilyRoom), and
  // execution reaches this line again.
  await ctx.env.DB.prepare('UPDATE families SET current_epoch = ?, pending_epoch = NULL WHERE id = ?')
    .bind(epoch, membership.family_id)
    .run();

  await audit(ctx, 'epoch.rotate', String(epoch), null);
  return json({ currentEpoch: epoch });
}

/** Fetch the envelope addressed to one of the caller's own devices. */
export async function getEnvelope(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);
  const epoch = Number(ctx.params['epoch']);
  const deviceId = ctx.params['deviceId']!;
  if (!Number.isInteger(epoch) || epoch < 0) throw new HttpError('bad_request', 'Invalid epoch.');

  await requireOwnDevice(ctx, deviceId, membership.family_id);

  const object = await ctx.env.VAULT.get(objectKeys.envelope(membership.family_id, epoch, deviceId));
  if (!object) throw new HttpError('not_found', 'No envelope for that device and epoch.');

  return new Response(object.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, no-store',
    },
  });
}

// ------------------------------------------------------------------ objects

/**
 * Upload an encrypted location batch.
 *
 * Three checks, in increasing cost order: the object key must be well formed
 * and inside the caller's family, the body must parse as a `VLB1` blob under
 * the current epoch, and the signature must verify against the named device.
 * Only then does anything touch R2.
 */
export async function putObject(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);

  const limit = await gatekeeperFor(ctx.env, ctx.clientId).consume('vault-upload', 240, 60_000);
  if (!limit.ok) throw new HttpError('rate_limited', 'Upload rate exceeded.', limit.retryAfterSeconds);

  const deviceId = ctx.params['deviceId']!;
  const device = await requireOwnDevice(ctx, deviceId, membership.family_id);

  const bytes = await readBytes(ctx.request, MAX_OBJECT_BYTES);

  let blob;
  try {
    blob = parseBlob(bytes);
  } catch (e) {
    throw new HttpError('bad_request', e instanceof Error ? e.message : 'Malformed object.');
  }

  /*
   * Reject anything not encrypted under the current epoch.
   *
   * This is what closes the window after a rotation: a revoked device still
   * holding epoch 4 cannot keep writing readable-to-itself history into the
   * family's timeline once the family has moved to epoch 5.
   */
  if (blob.epoch !== membership.current_epoch) {
    throw new HttpError('conflict', 'Object is not encrypted under the current epoch. Re-sync and retry.');
  }

  const sigKey = await importPublicKey('Ed25519', fromBase64Url(device.sig_public_key), ['verify']);
  if (!(await verifyEd25519(sigKey, blob.signature, blob.signedRegion).catch(() => false))) {
    throw new HttpError('forbidden', 'Object signature did not verify.');
  }

  const now = Date.now();
  const bucket = hourBucket(now);
  // The server picks the sequence, so a client cannot overwrite an existing
  // object by choosing its key — the only write it can perform is an append.
  const seq = toBase64Url(randomBytes(9));
  const key = objectKeys.blob(membership.family_id, deviceId, bucket, seq);

  await ctx.env.VAULT.put(key, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { epoch: String(blob.epoch) },
  });

  try {
    await ctx.env.DB.prepare(
      `INSERT INTO vault_objects (object_key, family_id, device_id, epoch, size, uploaded_at, bucket)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(key, membership.family_id, deviceId, blob.epoch, bytes.length, now, bucket)
      .run();
  } catch (error) {
    // The key is random, so a retry writes a new object: without this the
    // failed attempt would leave ciphertext in R2 that no manifest lists and
    // no retention sweep can find. Best effort — the original error is what
    // the client needs to hear about.
    await ctx.env.VAULT.delete(key).catch(() => undefined);
    throw error;
  }

  // Housekeeping and fan-out. Neither is worth failing an upload that has
  // already been stored, so both are best effort and log instead of throw.
  ctx.exec.waitUntil(
    Promise.allSettled([
      ctx.env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').bind(now, deviceId).run(),
      familyRoomFor(ctx.env, membership.family_id).announceObject(key, blob.epoch),
    ]).then((results) => {
      for (const r of results) {
        if (r.status === 'rejected') {
          console.warn('vault.putObject follow-up failed', { message: r.reason instanceof Error ? r.reason.message : String(r.reason) });
        }
      }
    })
  );

  return json({ key, size: bytes.length }, { status: 201 });
}

/**
 * Sync manifest.
 *
 * Note the shape of this API: the client asks "what is new since T?" and gets
 * back object keys. It never asks "where is Alice?", because that question has
 * no server-side answer. Reconstructing a timeline is the client's job, after
 * it has decrypted the blobs.
 */
export async function getManifest(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);

  const sinceRaw = Number(ctx.url.searchParams.get('since') ?? 0);
  const limitRaw = Number(ctx.url.searchParams.get('limit') ?? 200);
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.trunc(sinceRaw) : 0;
  // `Math.max(1, NaN)` is NaN, which D1 rejects; validate before clamping.
  const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.trunc(limitRaw))) : 200;

  const rows = await ctx.env.DB.prepare(
    `SELECT object_key, device_id, epoch, size, uploaded_at
       FROM vault_objects
      WHERE family_id = ? AND uploaded_at > ?
      ORDER BY uploaded_at
      LIMIT ?`
  )
    .bind(membership.family_id, since, limit + 1)
    .all<{ object_key: string; device_id: string; epoch: number; size: number; uploaded_at: number }>();

  const results = rows.results ?? [];
  const truncated = results.length > limit;
  const page = truncated ? results.slice(0, limit) : results;

  const body: VaultManifest = {
    familyId: membership.family_id as Id,
    currentEpoch: membership.current_epoch,
    objects: page.map((r) => ({
      key: r.object_key,
      epoch: r.epoch,
      deviceId: r.device_id as Id,
      size: r.size,
      uploadedAt: r.uploaded_at,
    })),
    cursor: page.length > 0 ? String(page[page.length - 1]!.uploaded_at) : null,
    truncated,
  };

  return json(body);
}

export async function getObject(ctx: Ctx): Promise<Response> {
  const membership = await requireMembership(ctx);
  const key = ctx.params['rest'] ?? '';

  // Path traversal and cross-tenant reads are stopped here, before R2 is
  // touched. The key is attacker-controlled input, so it is validated against
  // a strict grammar rather than merely prefixed.
  if (!isValidObjectKey(key)) throw new HttpError('bad_request', 'Invalid object key.');
  if (familyIdFromKey(key) !== membership.family_id) {
    throw new HttpError('forbidden', 'That object belongs to another family.');
  }

  const object = await ctx.env.VAULT.get(key);
  if (!object) throw new HttpError('not_found', 'No such object.');

  return new Response(object.body, {
    headers: {
      'content-type': 'application/octet-stream',
      // Ciphertext is immutable once written, so it may be cached privately;
      // `private` keeps it out of any shared cache.
      'cache-control': 'private, max-age=31536000, immutable',
      'x-vault-device': deviceIdFromBlobKey(key) ?? '',
    },
  });
}

// ------------------------------------------------------------------ members

/**
 * Remove a member.
 *
 * Returns the honest semantics rather than a bare 200, because the caller is
 * about to tell a human "they can no longer see your location" and that
 * sentence is only true about the future.
 */
export async function removeMember(ctx: Ctx): Promise<Response> {
  const membership = await requireOwner(ctx);
  const accountId = ctx.params['accountId']!;
  const session = ctx.session!;

  if (accountId === session.accountId) {
    throw new HttpError('bad_request', 'The owner cannot remove themselves. Transfer ownership first.');
  }

  const now = Date.now();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      'UPDATE family_members SET removed_at = ? WHERE family_id = ? AND account_id = ? AND removed_at IS NULL'
    ).bind(now, membership.family_id, accountId),
    ctx.env.DB.prepare(
      'UPDATE devices SET revoked_at = ? WHERE family_id = ? AND account_id = ? AND revoked_at IS NULL'
    ).bind(now, membership.family_id, accountId),
    ctx.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').bind(
      now,
      accountId
    ),
  ]);

  await audit(ctx, 'member.remove', accountId, null);

  return json({
    removed: accountId,
    rotationRequired: true,
    semantics: {
      futureData: 'inaccessible once you rotate the epoch',
      historicalData:
        'still readable by them if they retained the epoch keys they already held. ' +
        'This cannot be undone by any server action.',
      nextStep: 'Rotate the epoch now.',
    },
  });
}

// ------------------------------------------------------------------ helpers

async function requireOwnDevice(ctx: Ctx, deviceId: string, familyId: string): Promise<DeviceRow> {
  const session = ctx.session!;
  const device = await ctx.env.DB.prepare(
    `SELECT id, account_id, family_id, kem_public_key, sig_public_key, label, kind,
            enrolled_at, revoked_at, last_seen_at
       FROM devices
      WHERE id = ? AND family_id = ? AND account_id = ? AND revoked_at IS NULL`
  )
    .bind(deviceId, familyId, session.accountId)
    .first<DeviceRow>();

  if (!device) throw new HttpError('forbidden', 'That device is not one of yours, or has been revoked.');
  return device;
}

function expectRawKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length < 40 || value.length > 64) {
    throw new HttpError('bad_request', `${field} must be a base64url 32-byte key.`);
  }
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(value);
  } catch {
    throw new HttpError('bad_request', `${field} is not valid base64url.`);
  }
  if (bytes.length !== 32) throw new HttpError('bad_request', `${field} must be 32 bytes.`);
  return value;
}

/**
 * Record an action that has already happened.
 *
 * Best effort by design. The audit row is written after the change it
 * describes; failing the request at that point would report a completed action
 * as failed, and the client's retry would then do it twice (enrol a second
 * device, for instance). A failed audit write is logged loudly instead.
 */
export async function audit(
  ctx: Ctx,
  action: string,
  subject: string | null,
  detail: string | null,
  accountId: string | null = ctx.session?.accountId ?? null
): Promise<void> {
  try {
    await ctx.env.DB.prepare(
      'INSERT INTO audit_log (at, account_id, action, subject, detail) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(Date.now(), accountId, action, subject, detail)
      .run();
  } catch (error) {
    console.error('audit write failed', { action, subject, message: error instanceof Error ? error.message : String(error) });
  }
}

/** Hash used for invite codes. Exported for the invite routes and tests. */
export async function hashInviteCode(code: string): Promise<string> {
  return toBase64Url(await sha256(utf8(`invite:${code}`)));
}
