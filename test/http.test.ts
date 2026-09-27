import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientBucket } from '../src/server/http.ts';

test('IPv4 clients are bucketed by address', () => {
  assert.equal(clientBucket('203.0.113.7'), '203.0.113.7');
  assert.equal(clientBucket(' 203.0.113.7 '), '203.0.113.7');
});

test('IPv4-mapped IPv6 is treated as the IPv4 client it is', () => {
  assert.equal(clientBucket('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientBucket('0:0:0:0:0:ffff:203.0.113.7'), '203.0.113.7');
});

test('IPv6 clients are bucketed by /64, so rotating addresses do not escape limits', () => {
  const bucket = '2001:db8:85a3:12::/64';
  // Same customer prefix, different interface identifiers (privacy addresses).
  assert.equal(clientBucket('2001:db8:85a3:12:1:2:3:4'), bucket);
  assert.equal(clientBucket('2001:0db8:85a3:0012:ffff:ffff:ffff:ffff'), bucket);
  assert.equal(clientBucket('2001:DB8:85A3:12::1'), bucket);
  assert.equal(clientBucket('2001:db8:85a3:12::'), bucket);
  // A different /64 is a different client.
  assert.notEqual(clientBucket('2001:db8:85a3:13::1'), bucket);
});

test('compressed forms expand correctly', () => {
  assert.equal(clientBucket('::1'), '0:0:0:0::/64');
  assert.equal(clientBucket('2001:db8::'), '2001:db8:0:0::/64');
  assert.equal(clientBucket('fe80::1%eth0'), 'fe80:0:0:0::/64');
});

test('malformed input is counted as itself rather than throwing', () => {
  for (const junk of ['not-an-ip', '1::2::3', '12345::1', 'g::1']) {
    assert.equal(clientBucket(junk), junk);
  }
});
