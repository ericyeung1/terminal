import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/**
 * Recursively collects every local ES module path reachable from `entryRelPaths`
 * (covering static `import ... from '...'`, `export ... from '...'`, and static-string `import('...')`).
 */
function collectReachableLocalFiles(entryRelPaths: string[]): Set<string> {
  const visited = new Set<string>();
  const queue = entryRelPaths.map((p) => path.resolve(ROOT, p));
  const importRe = /(?:(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?|import\s*\(\s*)['"](\.[^'"]+)['"]/g;

  while (queue.length) {
    const abs = queue.pop()!;
    if (!existsSync(abs)) continue;
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    if (visited.has(rel)) continue;
    visited.add(rel);

    const src = readFileSync(abs, 'utf8');
    const dir = path.dirname(abs);
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      const target = path.resolve(dir, spec);
      if (existsSync(target) && !target.includes('node_modules')) {
        queue.push(target);
      }
    }
  }
  return visited;
}

function globMatches(pattern: string, relPath: string): boolean {
  const norm = pattern.replace(/\\/g, '/');
  if (norm === relPath) return true;
  if (norm.endsWith('/**')) {
    const prefix = norm.slice(0, -3);
    return relPath === prefix || relPath.startsWith(`${prefix}/`);
  }
  const re = new RegExp(
    '^' +
      norm
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '::DOUBLE_STAR::')
        .replace(/\*/g, '[^/]*')
        .replace(/::DOUBLE_STAR::/g, '.*') +
      '$',
  );
  return re.test(relPath);
}

test('T07 desktop packaging: every file imported by desktop/main.mjs and server.mjs is covered by package.json build.files', () => {
  const buildFiles: string[] = pkg.build?.files || [];
  assert.ok(buildFiles.length > 0, 'package.json build.files must be non-empty');

  const reachable = collectReachableLocalFiles(['desktop/main.mjs', 'server.mjs']);
  assert.ok(reachable.size >= 25, `Expected at least 25 reachable runtime files, found ${reachable.size}`);

  const missing: string[] = [];
  for (const rel of [...reachable].sort()) {
    const covered = buildFiles.some((pattern) => !pattern.startsWith('!') && globMatches(pattern, rel));
    if (!covered) missing.push(rel);
  }

  assert.deepEqual(
    missing,
    [],
    `Desktop build.files is missing files imported at runtime:\n${missing.join('\n')}`,
  );
});

test('T07 desktop packaging: runtime TypeScript files require Node >= 22.18 (type-stripping enabled by default)', () => {
  const reachable = collectReachableLocalFiles(['desktop/main.mjs', 'server.mjs']);
  const tsFiles = [...reachable].filter((f) => f.endsWith('.ts'));
  assert.ok(tsFiles.length > 0, 'Expected runtime TypeScript files imported by server.mjs');
  assert.match(String(pkg.engines?.node || ''), />=22\.18/);
});
