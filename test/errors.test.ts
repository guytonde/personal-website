import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EncodingError, fromBase64Url, fromHex, toBase64Url, utf8 } from '../src/shared/encoding.ts';
import { HttpError, decodeField, isUniqueViolation, readJson } from '../src/server/http.ts';
import { finishAuthentication, finishRegistration } from '../src/server/auth/webauthn.ts';
import { normaliseSnapshot } from '../src/shared/homelab.ts';
import { safeClose } from '../worker/durable/socket.ts';

/**
 * Failure paths. Each test here pins down one way a bad input used to escape
 * as an unhandled exception — a 500 for what is really a 400, a hang, or a
 * crash inside a handler — so it cannot quietly come back.
 */

const statusOf = async (promise: Promise<unknown>): Promise<number> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${error instanceof Error ? error.name : typeof error}: ${String(error)}`);
    return error.toResponse().status;
  }
  assert.fail('expected a rejection');
};

const post = (body: string): Request =>
  new Request('https://example.com/api/x', { method: 'POST', body, headers: { 'content-type': 'application/json' } });

// ------------------------------------------------------------------ bodies

test('readJson accepts only JSON objects', async () => {
  for (const body of ['null', '42', '"text"', '[1,2]', 'true']) {
    assert.equal(await statusOf(readJson(post(body))), 400, body);
  }
  assert.equal(await statusOf(readJson(post('{not json'))), 400);
  assert.equal(await statusOf(readJson(post(`{"a":"${'x'.repeat(200)}"}`), 64)), 413);
  assert.deepEqual(await readJson(post('{"a":1}')), { a: 1 });
});

test('decodeField turns bad client encodings into 400s', () => {
  const status = (fn: () => unknown): number => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof HttpError);
      return error.toResponse().status;
    }
    return 200;
  };
  assert.equal(status(() => decodeField(undefined, 'f')), 400);
  assert.equal(status(() => decodeField(123, 'f')), 400);
  assert.equal(status(() => decodeField('', 'f')), 400);
  assert.equal(status(() => decodeField('not base64 !!', 'f')), 400);
  assert.equal(status(() => decodeField('AAAA', 'f', { bytes: 32 })), 400);
  assert.equal(status(() => decodeField('x'.repeat(100), 'f', { maxChars: 10 })), 400);
  assert.deepEqual(decodeField(toBase64Url(new Uint8Array([1, 2, 3])), 'f'), new Uint8Array([1, 2, 3]));
});

test('decoders reject garbage with a typed error', () => {
  assert.throws(() => fromBase64Url('%%%'), EncodingError);
  assert.throws(() => fromBase64Url(undefined as unknown as string), EncodingError);
  // parseInt('0g', 16) is 0, so a per-byte NaN check would have accepted this.
  assert.throws(() => fromHex('0g'), EncodingError);
  assert.throws(() => fromHex('abc'), EncodingError);
  assert.deepEqual(fromHex('00ff'), new Uint8Array([0, 255]));
});

test('unique-constraint errors are recognised', () => {
  assert.ok(isUniqueViolation(new Error('D1_ERROR: UNIQUE constraint failed: accounts.handle: SQLITE_CONSTRAINT')));
  assert.ok(!isUniqueViolation(new Error('D1_ERROR: no such table')));
  assert.ok(!isUniqueViolation('UNIQUE constraint failed'));
});

// ---------------------------------------------------------------- webauthn

const ORIGIN = 'https://example.com';

/** Just enough of D1 for the challenge and credential lookups. */
function fakeEnv(rows: { challenge?: unknown; credential?: unknown } = {}): Env {
  const statement = (sql: string) => ({
    bind: () => statement(sql),
    first: async () => (sql.includes('webauthn_challenges') ? rows.challenge ?? null : rows.credential ?? null),
    run: async () => ({ meta: { changes: 1 } }),
    all: async () => ({ results: [] }),
  });
  return { DB: { prepare: statement }, SITE_URL: ORIGIN, RP_ID: 'example.com' } as unknown as Env;
}

const liveChallenge = { account_id: 'acct', expires_at: Date.now() + 60_000 };
const clientData = (type: string): string =>
  toBase64Url(utf8(JSON.stringify({ type, challenge: 'c', origin: ORIGIN })));

test('registration: malformed fields are 400s, not 500s', async () => {
  const env = fakeEnv({ challenge: liveChallenge });
  const good = clientData('webauthn.create');
  const cases: Array<Record<string, unknown>> = [
    {},
    { clientDataJSON: 42, attestationObject: 'AAAA' },
    { clientDataJSON: 'not base64 !!', attestationObject: 'AAAA' },
    { clientDataJSON: toBase64Url(utf8('null')), attestationObject: 'AAAA' },
    // Valid client data, then an attestation object that is not CBOR — this
    // one used to throw CborError straight through to the 500 handler.
    { clientDataJSON: good, attestationObject: toBase64Url(new Uint8Array([0xff, 0x00, 0x13])) },
    { clientDataJSON: good, attestationObject: toBase64Url(new Uint8Array([0xa0])) },
  ];
  for (const input of cases) {
    const status = await statusOf(finishRegistration(env, input as never));
    assert.ok(status >= 400 && status < 500, `${JSON.stringify(input)} -> ${status}`);
  }
});

test('authentication: a garbage signature is 401, not a thrown DataError', async () => {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
  const env = fakeEnv({
    challenge: liveChallenge,
    credential: { id: 'cred', account_id: 'acct', alg: -7, public_key: toBase64Url(spki), sign_count: 0 },
  });

  const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8('example.com')));
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = 0x01 | 0x04; // user present + verified

  const base = {
    credentialId: 'cred',
    clientDataJSON: clientData('webauthn.get'),
    authenticatorData: toBase64Url(authData),
  };

  for (const signature of [toBase64Url(new Uint8Array(3)), toBase64Url(crypto.getRandomValues(new Uint8Array(70)))]) {
    assert.equal(await statusOf(finishAuthentication(env, { ...base, signature } as never)), 401);
  }
  for (const input of [{ ...base, signature: 7 }, { ...base, credentialId: undefined, signature: 'AAAA' }]) {
    assert.equal(await statusOf(finishAuthentication(env, input as never)), 400);
  }
});

// ------------------------------------------------------------------ homelab

test('snapshots: signed garbage is normalised or refused, never passed through', () => {
  assert.equal(normaliseSnapshot(null, 'a'), null);
  assert.equal(normaliseSnapshot({ capturedAt: 1, host: null }, 'a'), null);
  assert.equal(normaliseSnapshot({ capturedAt: 1, host: { cpuPct: 'high', memUsedBytes: 1, memTotalBytes: 2 } }, 'a'), null);

  const snap = normaliseSnapshot(
    {
      capturedAt: 1,
      host: { cpuPct: 5, memUsedBytes: 1, memTotalBytes: 2 },
      filesystems: [null, { mount: '/', usedBytes: 1, totalBytes: 2 }, { mount: 7 }],
      containers: 'lots',
      services: [{ name: 'dns', state: 'on fire' }],
    },
    'agent-1'
  );
  assert.ok(snap);
  assert.equal(snap.agentId, 'agent-1');
  assert.equal(snap.filesystems.length, 1);
  assert.deepEqual(snap.containers, []);
  assert.equal(snap.services[0]!.state, 'unknown');
  assert.equal(snap.network.hostname, '');
});

test('safeClose never throws, and maps codes that cannot be sent', () => {
  const sent: Array<[number, string]> = [];
  const ws = {
    close(code: number, reason: string) {
      if ([1005, 1006, 1015].includes(code)) throw new TypeError(`invalid code ${code}`);
      if (new TextEncoder().encode(reason).length > 123) throw new TypeError('reason too long');
      sent.push([code, reason]);
    },
  } as unknown as WebSocket;

  safeClose(ws, 1005, '');
  safeClose(ws, 1006, 'gone');
  safeClose(ws, 1015, '');
  safeClose(ws, 1000, 'é'.repeat(200));
  assert.deepEqual(sent.map(([c]) => c), [1000, 1011, 1000, 1000]);

  const closed = { close() { throw new Error('already closed'); } } as unknown as WebSocket;
  assert.doesNotThrow(() => safeClose(closed, 1000));
});

// -------------------------------------------------------------------- build

test('the sandbox CSP origin comes from a file the build can actually read', () => {
  // The build once imported demos.ts inside `.catch(() => '')`. The import
  // failed, the catch hid it, and production lost the Python runtime origin.
  const runtimes = JSON.parse(readFileSync(new URL('../src/config/runtimes.json', import.meta.url), 'utf8'));
  assert.match(runtimes.pyodideBaseUrl, /^(https:\/\/|\/)/);
  const build = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  assert.ok(!/import\([^)]*demos[^)]*\)\s*\.catch/.test(build), 'build.mjs must not swallow a config import failure');
});
