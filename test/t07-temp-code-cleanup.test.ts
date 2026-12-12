import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createSmartMoneyRoutes } from '../services/smart-money-adapter.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('T07 cleanup: unused AI provider key store file is removed', () => {
  assert.equal(
    existsSync(path.join(ROOT, 'services/ai-key-store.mjs')),
    false,
    'Unused legacy services/ai-key-store.mjs must be removed',
  );
});

test('T07 cleanup: unused direct AI provider SDK (@google/genai) is removed from package.json', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal('@google/genai' in (pkg.dependencies || {}), false, '@google/genai must not be in dependencies');
  assert.equal('@google/genai' in (pkg.devDependencies || {}), false, '@google/genai must not be in devDependencies');
});

test('T07 cleanup: historical _archive and backups directories remain intact until tagged release', () => {
  assert.equal(existsSync(path.join(ROOT, '_archive')), true, '_archive must be retained');
  assert.equal(existsSync(path.join(ROOT, 'backups')), true, 'backups must be retained');
});

test('T07 cleanup: SMART_MONEY_PROXY_ENABLED=0 retires temporary Smart Money proxy with 410 Gone migration response', async () => {
  let capturedStatus = 0;
  let capturedBody: any = null;
  const handler = createSmartMoneyRoutes({
    env: { SMART_MONEY_PROXY_ENABLED: '0' },
    principalFor: () => 'user-a',
    sendJson: (_res, status, body) => {
      capturedStatus = status;
      capturedBody = body;
    },
  });

  const handled = await handler(
    new URL('http://127.0.0.1/api/smart-money/signals'),
    { method: 'GET', headers: {} },
    {},
  );
  assert.equal(handled, true);
  assert.equal(capturedStatus, 410);
  assert.equal(capturedBody.code, 'smart_money_proxy_retired');
  assert.match(String(capturedBody.replacement || ''), /\/api\/v1\/modules\/smart-money\//);
});
