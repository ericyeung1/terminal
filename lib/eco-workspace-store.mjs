import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export class EcoWorkspaceStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_state (
        owner_sub TEXT NOT NULL,
        namespace TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_sub, namespace)
      );
    `);
  }

  get(ownerSub, namespace) {
    const row = this.db
      .prepare('SELECT payload_json, updated_at FROM workspace_state WHERE owner_sub = ? AND namespace = ?')
      .get(ownerSub, namespace);
    if (!row) return null;
    return { data: JSON.parse(row.payload_json), updatedAt: row.updated_at };
  }

  set(ownerSub, namespace, data) {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO workspace_state (owner_sub, namespace, payload_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(owner_sub, namespace) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `)
      .run(ownerSub, namespace, JSON.stringify(data), updatedAt);
    return { updatedAt };
  }

  list(ownerSub) {
    return this.db
      .prepare('SELECT namespace, updated_at FROM workspace_state WHERE owner_sub = ? ORDER BY namespace')
      .all(ownerSub);
  }

  close() {
    this.db.close();
  }
}
