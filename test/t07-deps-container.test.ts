import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

test('T07 deps: runtime libraries stay in dependencies and build-time packages live in devDependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const deps = pkg.dependencies || {};
  const devDeps = pkg.devDependencies || {};

  for (const runtimePkg of ['zod', 'undici', 'electron-updater']) {
    assert.ok(runtimePkg in deps, `Runtime package "${runtimePkg}" must stay in dependencies`);
  }
  for (const buildPkg of ['typescript', '@types/node', 'electron', 'electron-builder']) {
    assert.ok(!(buildPkg in deps), `Build-time package "${buildPkg}" must not be in dependencies`);
    assert.ok(buildPkg in devDeps, `Build-time package "${buildPkg}" must be in devDependencies`);
  }
});

test('T07 lockfile: single lockfile matches CI workflows (npm ci)', () => {
  const lockfiles = ['package-lock.json', 'bun.lock', 'bun.lockb', 'yarn.lock', 'pnpm-lock.yaml']
    .filter((f) => existsSync(path.join(ROOT, f)));

  assert.deepEqual(
    lockfiles,
    ['package-lock.json'],
    `Expected exactly one lockfile (package-lock.json) matching CI npm ci, found: ${lockfiles.join(', ') || 'none'}`,
  );

  const testYml = readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
  const releaseYml = readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(testYml, /\bnpm ci\b/);
  assert.match(releaseYml, /\bnpm ci\b/);
});

test('T07 container: Dockerfile runs as non-root user with reproducible npm ci and writable /data only', () => {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^\s*USER\s+node\b/m, 'Dockerfile must switch to non-root USER node');
  assert.match(dockerfile, /chown\s+-R\s+node:node\s+.*\/data/, 'Dockerfile must grant node user ownership of /data');
  assert.match(dockerfile, /\bnpm ci\s+--omit=dev\b/, 'Dockerfile should install production deps via npm ci --omit=dev');
  assert.match(dockerfile, /CMD\s+\["node",\s*"server\.mjs"\]/, 'Dockerfile should invoke node server.mjs directly (compatible with read-only rootfs)');

  const dockerignore = readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  assert.match(dockerignore, /^\.env$/m, '.dockerignore must exclude .env files');
});

test('T07 container: docker-compose hardens rootfs and mounts only needed writable /data volume', () => {
  const compose = readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /read_only:\s*true/, 'docker-compose must set read_only: true');
  assert.match(compose, /no-new-privileges:true/, 'docker-compose must set no-new-privileges:true');
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/, 'docker-compose must drop all Linux capabilities');
  assert.match(compose, /-\s*wickline-data:\/data/, 'docker-compose must mount only the writable /data volume');
  assert.match(compose, /127\.0\.0\.1:\$\{WICKLINE_PORT:-5173\}:5173/, 'docker-compose must keep loopback port binding');
});
