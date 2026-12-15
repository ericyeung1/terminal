import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { routeRegistry, moduleRegistry } from '../server.mjs';
import { generateOpenApiSpec } from '../types/schemas.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function toOpenApiPath(pattern: string): string {
  const withoutApi = pattern.replace(/^\/api(?:\/v1)?/, '');
  return withoutApi.replace(/\/\*$/, '/{path}');
}

test('T07 OpenAPI drift gate: docs/openapi.json matches every real route and method in routeRegistry + moduleRegistry', () => {
  const spec = JSON.parse(readFileSync(path.join(ROOT, 'docs/openapi.json'), 'utf8'));
  assert.deepEqual(spec, generateOpenApiSpec(spec.info.version), 'docs/openapi.json is out of sync with generateOpenApiSpec()');

  const expected = new Map<string, Set<string>>();
  for (const r of routeRegistry.listRoutes()) {
    const p = toOpenApiPath(r.pattern);
    if (!expected.has(p)) expected.set(p, new Set());
    for (const m of r.methods) expected.get(p)!.add(m.toLowerCase());
  }
  for (const mod of moduleRegistry.listModules()) {
    for (const routePath of mod.routes) {
      const p = toOpenApiPath(routePath);
      if (!expected.has(p)) expected.set(p, new Set());
      // Resolve allowed methods from routeRegistry for the module route.
      const res = routeRegistry.resolve(routePath, 'OPTIONS');
      if (res.status === 'matched') {
        for (const m of res.allowedMethods) expected.get(p)!.add(m.toLowerCase());
      }
    }
  }

  const missing: string[] = [];
  for (const [p, methods] of expected.entries()) {
    const entry = spec.paths?.[p];
    if (!entry) {
      missing.push(`Missing path in docs/openapi.json: ${p} (${[...methods].join(', ').toUpperCase()})`);
      continue;
    }
    for (const m of methods) {
      if (!entry[m]) {
        missing.push(`Missing method in docs/openapi.json: ${m.toUpperCase()} ${p}`);
      }
    }
  }

  const phantom: string[] = [];
  for (const [p, ops] of Object.entries(spec.paths || {})) {
    // Allow debug route to be documented even when ENABLE_DEBUG_ROUTES is off at test time.
    if (p === '/debug/routes') continue;
    const expMethods = expected.get(p);
    if (!expMethods) {
      phantom.push(`Phantom path in docs/openapi.json not registered in server.mjs: ${p}`);
      continue;
    }
    for (const m of Object.keys(ops as Record<string, unknown>)) {
      if (!expMethods.has(m.toLowerCase())) {
        phantom.push(`Phantom method in docs/openapi.json not registered in server.mjs: ${m.toUpperCase()} ${p}`);
      }
    }
  }

  assert.deepEqual(missing, [], `OpenAPI spec is missing live server routes:\n${missing.join('\n')}`);
  assert.deepEqual(phantom, [], `OpenAPI spec contains unregistered phantom routes:\n${phantom.join('\n')}`);
});

test('T07 docs: .env.example covers current runtime configuration without secrets', () => {
  const envExample = readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  for (const key of [
    'TERMINAL_PROFILE',
    'TERMINAL_SESSION_SECRET',
    'LITEROUTE_BASE_URL',
    'LITEROUTE_API_KEY',
    'SMART_MONEY_OWNERSHIP_MODE',
    'SMART_MONEY_PROXY_ENABLED',
  ]) {
    assert.match(envExample, new RegExp(`^${key}=`, 'm'), `.env.example must document ${key}`);
  }
  // Secret keys must remain empty in .env.example.
  for (const secretKey of [
    'TERMINAL_API_TOKEN',
    'TERMINAL_SESSION_SECRET',
    'LITEROUTE_API_KEY',
    'STRATLAB_SERVICE_KEY',
    'SMART_MONEY_MIGRATION_BACKUP_KEY',
  ]) {
    assert.match(envExample, new RegExp(`^${secretKey}=$`, 'm'), `Secret ${secretKey} must be blank in .env.example`);
  }
});

test('T07 docs: ARCHITECTURE.md reflects route registry, Literoute gateway, Smart Money module, and container hardening', () => {
  const arch = readFileSync(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
  assert.match(arch, /routeRegistry/i);
  assert.match(arch, /Literoute/i);
  assert.match(arch, /\/api\/v1\/modules\/smart-money/);
  assert.match(arch, /non-root/i);
  assert.match(arch, /MARKET_DATA_PARITY\.md/);
});
