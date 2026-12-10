// Runs every unit test file under test/ (*.test.mjs and *.test.ts).
// Excludes *.e2e.* and non-test helper modules.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const testDir = join(root, 'test');

const files = readdirSync(testDir)
  .filter((name) => /\.test\.(?:mjs|ts)$/.test(name) && !name.includes('.e2e.'))
  .sort();

if (!files.length) {
  console.error('No unit test files found in test/');
  process.exit(1);
}

let passed = 0;
const failed = [];

for (const file of files) {
  const fullPath = join(testDir, file);
  const started = Date.now();
  const res = spawnSync(process.execPath, [fullPath], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    encoding: 'utf8',
  });
  const ms = Date.now() - started;
  if (res.status === 0) {
    passed++;
    console.log(`PASS  test/${file} (${ms}ms)`);
  } else {
    failed.push(file);
    console.error(`FAIL  test/${file} (exit ${res.status}, ${ms}ms)`);
    if (res.stdout) process.stderr.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
}

console.log(`\nUnit tests: ${passed}/${files.length} passed, ${failed.length} failed.`);
if (failed.length) {
  console.error('Failed files:', failed.join(', '));
  process.exit(1);
}
