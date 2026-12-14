import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class EcoAlertEngine {
  constructor(dbPath, { deliver = null } = {}) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,
        owner_sub TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        channel TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_ledger (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        owner_sub TEXT NOT NULL,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    this.deliver = deliver || (async () => ({ ok: true }));
  }

  addRule({ ownerSub, instrumentId, kind = 'price', condition, channel = 'webhook' }) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare('INSERT INTO alert_rules (id, owner_sub, instrument_id, kind, condition_json, channel, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
      .run(id, ownerSub, instrumentId, kind, JSON.stringify(condition), channel, createdAt);
    return { id, ownerSub, instrumentId, kind, condition, channel, enabled: true, createdAt };
  }

  async evaluateTick(instrumentId, price) {
    const rules = this.db
      .prepare('SELECT * FROM alert_rules WHERE instrument_id = ? AND enabled = 1')
      .all(instrumentId);
    const triggered = [];
    for (const row of rules) {
      const cond = JSON.parse(row.condition_json);
      const hit =
        (cond.op === 'gte' && price >= cond.value) ||
        (cond.op === 'lte' && price <= cond.value);
      if (!hit) continue;

      const payload = { ruleId: row.id, instrumentId, price, condition: cond, triggeredAt: new Date().toISOString() };
      let status = 'delivered';
      try {
        const res = await this.deliver(row.channel, payload);
        if (!res?.ok) status = 'failed';
      } catch {
        status = 'failed';
      }
      const ledgerId = crypto.randomUUID();
      this.db
        .prepare('INSERT INTO alert_ledger (id, rule_id, owner_sub, channel, status, attempts, payload_json, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
        .run(ledgerId, row.id, row.owner_sub, row.channel, status, JSON.stringify(payload), payload.triggeredAt);
      this.db.prepare('UPDATE alert_rules SET enabled = 0 WHERE id = ?').run(row.id);
      triggered.push({ ledgerId, ruleId: row.id, status });
    }
    return triggered;
  }

  getLedger(ownerSub) {
    return this.db
      .prepare('SELECT * FROM alert_ledger WHERE owner_sub = ? ORDER BY created_at DESC')
      .all(ownerSub);
  }

  close() {
    this.db.close();
  }
}
