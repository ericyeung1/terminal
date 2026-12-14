import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyEcoSessionToken } from '../lib/eco-sso.mjs';
import { MemoryCache } from '../cache/memory-cache.mjs';

const TEST_PUB_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAeRm4I60kQEodPckYnYyuYEvXFcsdf5yJKgXZoCPuR+Q=
-----END PUBLIC KEY-----`;

const VALID_TOKEN = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsidGVybWluYWwiLCJzdHJhdGxhYiJdLCJzdWIiOiJvd25lciIsIm5hbWUiOiJPd25lciIsInJvbGVzIjpbIm93bmVyIl0sInNpZCI6InRlc3Qtc2Vzc2lvbi0xIiwiaWF0IjoxNzY1MDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.8da-mniwLNELlU3hNU6llkvxn0k8s6i8Fi50ggkOPNy6A36BJUzvVpZuW6CzHcUNQlexZiJXKvWi6wjtMCMFAQ';
const EXPIRED_TOKEN = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsidGVybWluYWwiLCJzdHJhdGxhYiJdLCJzdWIiOiJvd25lciIsIm5hbWUiOiJPd25lciIsInJvbGVzIjpbIm93bmVyIl0sInNpZCI6InRlc3Qtc2Vzc2lvbi0xIiwiaWF0IjoxNzY1MDAwMDAwLCJleHAiOjE3NjUwMDM2MDB9.L90TrpVVYTdmsfy15oKdPtXPXkVqtr7e7mTWQdMQcMlaaIe_etbDMw1TNF624bbb-UMuo9RtKWYWNyVDqNv6DA';
const WRONG_AUD_TOKEN = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsib3RoZXIiXSwic3ViIjoib3duZXIiLCJuYW1lIjoiT3duZXIiLCJyb2xlcyI6WyJvd25lciJdLCJzaWQiOiJ0ZXN0LXNlc3Npb24tMSIsImlhdCI6MTc2NTAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwfQ.dTcd839T1ip1J3rHxbyck45hkAaEO-Z7d0guz6Jka5IDnMDpKJlpYgAD_djTUnup525RAhvQa5ZeV8k42pwHDA';

test('ECOSYSTEM_CONTRACTS §2.4 Ed25519 test vectors', () => {
  const valid = verifyEcoSessionToken(VALID_TOKEN, { publicKeyPem: TEST_PUB_KEY, nowSec: 1765000100 });
  assert.equal(valid.ok, true);
  assert.equal(valid.claims.sub, 'owner');

  const expired = verifyEcoSessionToken(EXPIRED_TOKEN, { publicKeyPem: TEST_PUB_KEY, nowSec: 1765004000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'expired');

  const wrongAud = verifyEcoSessionToken(WRONG_AUD_TOKEN, { publicKeyPem: TEST_PUB_KEY, nowSec: 1765000100 });
  assert.equal(wrongAud.ok, false);
  assert.equal(wrongAud.reason, 'invalid_aud');

  const tampered = VALID_TOKEN.slice(0, -2) + 'AA';
  const badSig = verifyEcoSessionToken(tampered, { publicKeyPem: TEST_PUB_KEY, nowSec: 1765000100 });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.reason, 'invalid_signature');
});

test('MemoryCache LRU eviction and update-in-place', () => {
  const cache = new MemoryCache({ limit: 2, defaultTtlMs: 60000 });
  cache.set('a', 1);
  cache.set('b', 2);
  // Updating existing key 'a' should NOT evict 'b', and should make 'a' most-recently-used
  cache.set('a', 10);
  assert.equal(cache.size(), 2);
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.get('b'), 2);
  // Now 'a' is oldest, so inserting 'c' should evict 'a'
  cache.set('c', 3);
  assert.equal(cache.size(), 2);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);
});
