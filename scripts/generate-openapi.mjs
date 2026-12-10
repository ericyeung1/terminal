import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateOpenApiSpec } from '../types/schemas.ts';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const spec = generateOpenApiSpec(pkg.version || '0.1.24');
const outPath = resolve(root, 'docs', 'openapi.json');
writeFileSync(outPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
console.log(`Wrote ${outPath} (${Object.keys(spec.paths).length} paths)`);
