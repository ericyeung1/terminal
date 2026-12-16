// 1-Click Workspace Backup & Restore: safely exports and imports all wickline.* localStorage
// state (watchlists, drawings, layouts, custom scripts, alerts, paper account, trade journal,
// themes, and settings) as a validated JSON snapshot.

export const BACKUP_SCHEMA_VERSION = 1;
const KEY_PREFIX = 'wickline.';
const MAX_BACKUP_BYTES = 10 * 1024 * 1024; // 10 MB safety ceiling
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeStorage(storage) {
  if (storage) return storage;
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

/** Collects all `wickline.*` entries from localStorage into a portable JSON object. */
export function buildWorkspaceBackup(storage) {
  const ls = safeStorage(storage);
  const data = Object.create(null);
  let keyCount = 0;
  if (ls) {
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k || !k.startsWith(KEY_PREFIX)) continue;
      const shortKey = k.slice(KEY_PREFIX.length);
      if (!shortKey || BLOCKED_KEYS.has(shortKey)) continue;
      const val = ls.getItem(k);
      if (typeof val === 'string') {
        data[k] = val;
        keyCount++;
      }
    }
  }
  return {
    app: 'wickline',
    version: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    keyCount,
    data: { ...data },
  };
}

/** Summarizes key categories in a backup object for confirmation/status display. */
export function summarizeWorkspaceBackup(backup) {
  const keys = Object.keys(backup?.data || {});
  let drawings = 0;
  let scripts = 0;
  let journal = 0;
  let alerts = 0;
  for (const k of keys) {
    if (k.startsWith('wickline.drawings.')) drawings++;
    if (k === 'wickline.scripts') {
      try { const a = JSON.parse(backup.data[k]); if (Array.isArray(a)) scripts = a.length; } catch {}
    }
    if (k === 'wickline.journal') {
      try { const a = JSON.parse(backup.data[k]); if (Array.isArray(a)) journal = a.length; } catch {}
    }
    if (k === 'wickline.alerts') {
      try { const a = JSON.parse(backup.data[k]); if (Array.isArray(a)) alerts = a.length; } catch {}
    }
  }
  return { totalKeys: keys.length, drawings, scripts, journal, alerts };
}

/** Validates and parses a workspace backup JSON string, rejecting non-wickline or prototype keys. */
export function parseWorkspaceBackup(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: 'Backup file is empty.' };
  }
  if (text.length > MAX_BACKUP_BYTES) {
    return { ok: false, error: 'Backup file exceeds the 10 MB limit.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Invalid JSON file.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Backup root must be a JSON object.' };
  }
  if (parsed.app !== 'wickline' || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return { ok: false, error: 'Not a valid Wickline workspace backup file.' };
  }

  const clean = Object.create(null);
  let accepted = 0;
  let skipped = 0;
  for (const [k, v] of Object.entries(parsed.data)) {
    if (typeof k !== 'string' || !k.startsWith(KEY_PREFIX) || k.length > 160) { skipped++; continue; }
    const suffix = k.slice(KEY_PREFIX.length);
    if (!suffix || BLOCKED_KEYS.has(suffix) || BLOCKED_KEYS.has(k)) { skipped++; continue; }
    if (typeof v !== 'string') { skipped++; continue; }
    clean[k] = v;
    accepted++;
  }
  if (!accepted) {
    return { ok: false, error: 'Backup contains no valid Wickline workspace keys.' };
  }
  const backup = {
    app: 'wickline',
    version: Number(parsed.version) || BACKUP_SCHEMA_VERSION,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : '',
    keyCount: accepted,
    data: { ...clean },
  };
  return { ok: true, backup, skipped, summary: summarizeWorkspaceBackup(backup) };
}

/** Applies a validated backup into localStorage (merge or replace mode). */
export function applyWorkspaceBackup(backup, { mode = 'merge', storage } = {}) {
  const ls = safeStorage(storage);
  if (!ls) return { ok: false, error: 'Browser storage is unavailable.' };
  if (!backup?.data || typeof backup.data !== 'object') return { ok: false, error: 'Invalid backup payload.' };

  if (mode === 'replace') {
    const existing = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && k.startsWith(KEY_PREFIX)) existing.push(k);
    }
    for (const k of existing) ls.removeItem(k);
  }

  let written = 0;
  for (const [k, v] of Object.entries(backup.data)) {
    if (!k.startsWith(KEY_PREFIX) || typeof v !== 'string') continue;
    const suffix = k.slice(KEY_PREFIX.length);
    if (!suffix || BLOCKED_KEYS.has(suffix)) continue;
    ls.setItem(k, v);
    written++;
  }
  return { ok: true, written };
}

/** Triggers a browser download of the workspace backup JSON file. */
export function downloadWorkspaceBackup(storage) {
  const backup = buildWorkspaceBackup(storage);
  const stamp = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wickline-workspace-${stamp}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { backup, summary: summarizeWorkspaceBackup(backup) };
}
