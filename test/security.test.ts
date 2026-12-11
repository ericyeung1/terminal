import assert from 'node:assert/strict';
import {
  isPrivateRoute,
  normalizeApiPath,
  parseOriginAllowlist,
  resolvePrivateCorsOrigin,
} from '../http/security.ts';

assert.equal(isPrivateRoute('/api/modules/smart-money/wallets', 'GET'), true);
assert.equal(isPrivateRoute('/api/modules/smart-money/wallets', 'POST'), true);
assert.equal(isPrivateRoute('/api/ai/chat', 'POST'), true);
assert.equal(isPrivateRoute('/api/moomoo-oauth/logout', 'POST'), true);
assert.equal(isPrivateRoute('/api/history/download', 'POST'), true);
assert.equal(isPrivateRoute('/api/history/status', 'GET'), false);
assert.equal(isPrivateRoute('/api/health', 'GET'), false);

assert.deepEqual(normalizeApiPath('/api/v1/modules/x'), { pathname: '/api/modules/x', versioned: true });
assert.deepEqual(normalizeApiPath('/api/health'), { pathname: '/api/health', versioned: false });

assert.deepEqual(
  parseOriginAllowlist('http://a.test, *, not-a-url, https://b.test/path'),
  ['http://a.test', 'https://b.test'],
);

assert.equal(resolvePrivateCorsOrigin({ headers: { host: 'localhost:5173' } }, []), null);
assert.equal(
  resolvePrivateCorsOrigin({ headers: { origin: 'http://localhost:5173', host: 'localhost:5173' } }, []),
  'http://localhost:5173',
);
assert.equal(
  resolvePrivateCorsOrigin({ headers: { origin: 'https://evil.test', host: 'localhost:5173' } }, []),
  null,
);
assert.equal(
  resolvePrivateCorsOrigin(
    { headers: { origin: 'https://app.test', host: 'localhost:5173' } },
    ['https://app.test'],
  ),
  'https://app.test',
);

console.log('security: ok');
