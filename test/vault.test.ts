import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeviceIdentity,
  createEpochKeyMaterial,
  openBatch,
  reducePrecision,
  sealBatch,
  unwrapEpochKey,
  wrapEpochKeyFor,
} from '../src/client/vault/vault.ts';
import {
  PAD_BUCKETS,
  isValidObjectKey,
  objectKeys,
  padPlaintext,
  parseBlob,
  unpadPlaintext,
} from '../src/shared/vault-format.ts';
import { deriveRecoveryIdentity, formatRecoveryKey, generateRecoveryKey, parseRecoveryKey } from '../src/client/vault/recovery.ts';
import type { LocationBatch } from '../src/shared/vault-format.ts';

/**
 * The vault's cryptographic contract, exercised end to end with Node's Web
 * Crypto — the same `crypto.subtle` API the browser uses.
 */

const FAMILY = 'fam123';

async function device(id: string) {
  return { id, ...(await createDeviceIdentity()) };
}

test('an epoch key wrapped to a device unwraps on that device', async () => {
  const owner = await device('owner');
  const member = await device('member');
  const epochKey = createEpochKeyMaterial();

  const envelope = await wrapEpochKeyFor(
    { deviceId: member.id, kemPublicKey: member.kemPublicRaw },
    4, epochKey, FAMILY, owner.sigPrivate, owner.id
  );

  const { epoch, keyMaterial } = await unwrapEpochKey(
    envelope, { deviceId: member.id, kemPrivate: member.kemPrivate },
    FAMILY, owner.sigPublicRaw, owner.id
  );

  assert.equal(epoch, 4);
  assert.deepEqual(keyMaterial, epochKey);
});

test('a revoked device cannot open an envelope addressed to someone else', async () => {
  const owner = await device('owner');
  const member = await device('member');
  const revoked = await device('revoked');

  const envelope = await wrapEpochKeyFor(
    { deviceId: member.id, kemPublicKey: member.kemPublicRaw },
    5, createEpochKeyMaterial(), FAMILY, owner.sigPrivate, owner.id
  );

  await assert.rejects(unwrapEpochKey(
    envelope, { deviceId: member.id, kemPrivate: revoked.kemPrivate },
    FAMILY, owner.sigPublicRaw, owner.id
  ));
});

test('an envelope signed by an unexpected key is refused', async () => {
  // This is the check that stops a compromised server minting its own epoch.
  const owner = await device('owner');
  const attacker = await device('attacker');
  const member = await device('member');

  const forged = await wrapEpochKeyFor(
    { deviceId: member.id, kemPublicKey: member.kemPublicRaw },
    6, createEpochKeyMaterial(), FAMILY, attacker.sigPrivate, owner.id
  );

  await assert.rejects(
    unwrapEpochKey(forged, { deviceId: member.id, kemPrivate: member.kemPrivate }, FAMILY, owner.sigPublicRaw, owner.id),
    /signature did not verify/
  );
});

test('a location batch round-trips and the ciphertext is padded', async () => {
  const dev = await device('phone');
  const epochKey = createEpochKeyMaterial();
  const batch: LocationBatch = {
    v: 1, dev: dev.id,
    fixes: [{ t: 1_700_000_000_000, lat: 30.2672, lon: -97.7431, acc: 12, bat: 0.8 }],
  };

  const sealed = await sealBatch(batch, {
    familyId: FAMILY, deviceId: dev.id, epoch: 1, epochKeyMaterial: epochKey, signingKey: dev.sigPrivate,
  });

  // Ciphertext = padded bucket + 16-byte tag; no raw coordinate in the bytes.
  const parsed = parseBlob(sealed);
  assert.ok(PAD_BUCKETS.includes(parsed.ciphertext.length - 16));
  assert.ok(!Buffer.from(sealed).toString('latin1').includes('30.2672'));

  const opened = await openBatch(sealed, {
    familyId: FAMILY, deviceId: dev.id, epochKeyMaterial: epochKey, senderSigPublicKey: dev.sigPublicRaw,
  });
  assert.deepEqual(opened, batch);
});

test('tampering with the header or body is detected', async () => {
  const dev = await device('phone');
  const epochKey = createEpochKeyMaterial();
  const sealed = await sealBatch(
    { v: 1, dev: dev.id, fixes: [{ t: 1, lat: 1, lon: 1, acc: 1 }] },
    { familyId: FAMILY, deviceId: dev.id, epoch: 1, epochKeyMaterial: epochKey, signingKey: dev.sigPrivate }
  );

  for (const offset of [6, 40, sealed.length - 70]) {
    const copy = sealed.slice();
    copy[offset] ^= 0x01;
    await assert.rejects(openBatch(copy, {
      familyId: FAMILY, deviceId: dev.id, epochKeyMaterial: epochKey, senderSigPublicKey: dev.sigPublicRaw,
    }), `flip at byte ${offset} went unnoticed`);
  }
});

test('a blob cannot be re-attributed to another device', async () => {
  const alice = await device('alice');
  const epochKey = createEpochKeyMaterial();
  const sealed = await sealBatch(
    { v: 1, dev: alice.id, fixes: [{ t: 1, lat: 1, lon: 1, acc: 1 }] },
    { familyId: FAMILY, deviceId: alice.id, epoch: 1, epochKeyMaterial: epochKey, signingKey: alice.sigPrivate }
  );

  await assert.rejects(openBatch(sealed, {
    familyId: FAMILY, deviceId: 'bob', epochKeyMaterial: epochKey, senderSigPublicKey: alice.sigPublicRaw,
  }));
});

test('the wrong epoch key fails rather than producing garbage', async () => {
  const dev = await device('phone');
  const sealed = await sealBatch(
    { v: 1, dev: dev.id, fixes: [{ t: 1, lat: 1, lon: 1, acc: 1 }] },
    { familyId: FAMILY, deviceId: dev.id, epoch: 1, epochKeyMaterial: createEpochKeyMaterial(), signingKey: dev.sigPrivate }
  );
  await assert.rejects(openBatch(sealed, {
    familyId: FAMILY, deviceId: dev.id, epochKeyMaterial: createEpochKeyMaterial(), senderSigPublicKey: dev.sigPublicRaw,
  }), /failed to decrypt/);
});

test('padding round-trips and hides length within a bucket', () => {
  const a = padPlaintext(new Uint8Array(10));
  const b = padPlaintext(new Uint8Array(400));
  assert.equal(a.length, b.length);
  assert.equal(unpadPlaintext(b).length, 400);
});

test('object keys reject traversal and cross-family paths', () => {
  assert.ok(isValidObjectKey(objectKeys.blob('fam1', 'dev1', '2026-09-22T14', 'abc')));
  assert.ok(isValidObjectKey(objectKeys.envelope('fam1', 3, 'dev1')));
  for (const bad of ['f/../x', 'f/fam1/d/dev1/../../fam2/d/x/2026-09-22T14/a', '/f/fam1/roster/1', 'f/fam 1/roster/1', 'x/fam1/roster/1']) {
    assert.equal(isValidObjectKey(bad), false, bad);
  }
});

test('precision reduction happens before sealing', () => {
  assert.deepEqual(reducePrecision(30.267153, -97.743061, 3), [30.267, -97.743]);
});

test('recovery keys round-trip, catch typos, and derive stable identities', async () => {
  const ark = generateRecoveryKey();
  const text = await formatRecoveryKey(ark);
  assert.match(text, /^[0-9A-Z]{5}(-[0-9A-Z]{1,5})+$/);

  assert.deepEqual(await parseRecoveryKey(text.toLowerCase()), ark);

  const typo = text.slice(0, 3) + (text[3] === 'A' ? 'B' : 'A') + text.slice(4);
  await assert.rejects(parseRecoveryKey(typo), /checksum/);

  const a = await deriveRecoveryIdentity(ark, 'acct1');
  const b = await deriveRecoveryIdentity(ark, 'acct1');
  assert.equal(a.deviceId, b.deviceId);
  assert.deepEqual(a.kemPublicRaw, b.kemPublicRaw);
});
