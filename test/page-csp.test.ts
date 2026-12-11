import assert from 'node:assert/strict';

process.env.EMBED_ALLOWED_ORIGINS = 'https://app.test, *, not-a-url';
const { PAGE_CSP, FRAME_ANCESTORS } = await import('../config/constants.mjs');

assert.deepEqual(FRAME_ANCESTORS, ["'self'", 'https://app.test']);
assert.ok(PAGE_CSP.includes("frame-ancestors 'self' https://app.test"));
assert.ok(!PAGE_CSP.includes('frame-ancestors *'));
assert.ok(PAGE_CSP.includes("object-src 'none'"));

delete process.env.EMBED_ALLOWED_ORIGINS;
console.log('page-csp: ok');
