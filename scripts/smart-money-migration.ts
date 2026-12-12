#!/usr/bin/env node
// T06 Smart Money cutover preparation CLI (staging & verification only; refuses production cutover).
// Usage:
//   node scripts/smart-money-migration.ts schema-map
//   node scripts/smart-money-migration.ts rehearse-staging [--work-dir <dir>]
//   node scripts/smart-money-migration.ts backup --input <path> --output <path> --kind <sqlite-db|source-bundle>
//   node scripts/smart-money-migration.ts restore-verify --backup <path> --manifest <path> --output <path>
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  SMART_MONEY_SCHEMA_MAPPING,
  computeSchemaDigest,
  createEncryptedBackup,
  rehearseStagingCutover,
  verifyAndRestoreBackup,
  type BackupManifest,
} from '../modules/smart-money/migration/cutover-tooling.ts';

function arg(name: string): string | null {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const command = process.argv[2] || 'help';

if (command === 'schema-map') {
  console.log(JSON.stringify({
    schemaDigest: computeSchemaDigest(),
    mapping: SMART_MONEY_SCHEMA_MAPPING,
  }, null, 2));
  process.exit(0);
}

if (command === 'rehearse-staging') {
  const explicitDir = arg('work-dir');
  const temp = explicitDir ? null : mkdtempSync(path.join(os.tmpdir(), 'wickline-t06-rehearsal-'));
  const workDir = explicitDir || temp!;
  // Use operator-provided env key or generate an ephemeral per-rehearsal key (never printed or persisted).
  const passphrase = String(process.env.SMART_MONEY_MIGRATION_BACKUP_KEY || '').trim() || randomBytes(24).toString('hex');
  try {
    const report = await rehearseStagingCutover({
      workDir,
      passphrase,
      env: process.env,
      allowStagingRehearsal: true,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

if (command === 'backup') {
  const inputPath = arg('input');
  const outputPath = arg('output');
  const kind = (arg('kind') || 'sqlite-db') as 'sqlite-db' | 'source-bundle';
  const passphrase = String(process.env.SMART_MONEY_MIGRATION_BACKUP_KEY || '').trim();
  if (!inputPath || !outputPath || !passphrase) {
    console.error('Required: --input <path> --output <path> and SMART_MONEY_MIGRATION_BACKUP_KEY env var.');
    process.exit(2);
  }
  const manifest = createEncryptedBackup({ inputPath, outputPath, passphrase, kind });
  const manifestPath = `${outputPath}.manifest.json`;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ outputPath, manifestPath, manifest }, null, 2));
  process.exit(0);
}

if (command === 'restore-verify') {
  const backupPath = arg('backup');
  const manifestPath = arg('manifest');
  const outputPath = arg('output');
  const passphrase = String(process.env.SMART_MONEY_MIGRATION_BACKUP_KEY || '').trim();
  if (!backupPath || !manifestPath || !outputPath || !passphrase) {
    console.error('Required: --backup <path> --manifest <path> --output <path> and SMART_MONEY_MIGRATION_BACKUP_KEY env var.');
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  const result = verifyAndRestoreBackup({ backupPath, manifest, outputPath, passphrase });
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

console.log('Usage: node scripts/smart-money-migration.ts <schema-map|rehearse-staging|backup|restore-verify>');
process.exit(command === 'help' ? 0 : 2);
