// CI gate: ensures TypeScript-only folders (types/) never contain raw .mjs/.js files,
// and that .mjs compatibility shims in lib/ stay one-line re-exports of their .ts twins.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const errors = [];

// 1. Folders that must be 100% TypeScript.
for (const dir of ['types']) {
  const full = join(root, dir);
  if (!existsSync(full)) continue;
  for (const name of readdirSync(full)) {
    if (/\.(?:mjs|js|cjs)$/.test(name)) {
      errors.push(`${dir}/${name}: raw JavaScript file is not allowed in TypeScript-only folder "${dir}/".`);
    }
  }
}

// 2. Any .mjs file in lib/ or http/ that has a sibling .ts file must only be a thin re-export shim.
for (const dir of ['lib', 'http']) {
  const full = join(root, dir);
  if (!existsSync(full)) continue;
  const entries = new Set(readdirSync(full));
  for (const name of entries) {
    if (!name.endsWith('.mjs')) continue;
    const tsTwin = name.slice(0, -4) + '.ts';
    if (!entries.has(tsTwin)) continue;
    const content = readFileSync(join(full, name), 'utf8').trim();
    const lines = content.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('//'));
    if (lines.length > 2 || !lines.every((l) => /^export\s+\*\s+from\s+['"]\.\/[^'"]+\.ts['"];?$/.test(l.trim()))) {
      errors.push(`${dir}/${name}: must remain a thin re-export shim to ./${tsTwin}.`);
    }
  }
}

if (errors.length) {
  console.error('TypeScript migration gate failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log('TypeScript migration gate passed.');
