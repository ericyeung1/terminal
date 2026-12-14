import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOwnerSub } from './eco-sso.mjs';
import { resolveRequestId } from './eco-stratlab-client.mjs';

export class PaperBrokerAdapter {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_orders (
        order_id TEXT PRIMARY KEY,
        owner_sub TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        side TEXT NOT NULL,
        order_type TEXT NOT NULL,
        qty REAL NOT NULL,
        limit_price REAL,
        stop_price REAL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fill_outbox (
        fill_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  placeOrder({ ownerSub, instrumentId, side, orderType = 'MARKET', qty, limitPrice = null, stopPrice = null }) {
    const orderId = `ord-${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare('INSERT INTO paper_orders (order_id, owner_sub, instrument_id, side, order_type, qty, limit_price, stop_price, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(orderId, ownerSub, instrumentId, side, orderType, qty, limitPrice, stopPrice, 'OPEN', createdAt);
    return { orderId, ownerSub, instrumentId, side, orderType, qty, status: 'OPEN', createdAt };
  }

  enqueueClosedFill(fill) {
    if (fill.source !== 'paper') {
      throw new Error('Only paper fills are supported');
    }
    const createdAt = new Date().toISOString();
    this.db
      .prepare('INSERT OR IGNORE INTO fill_outbox (fill_id, payload_json, status, attempts, next_retry_at, created_at) VALUES (?, ?, ?, 0, 0, ?)')
      .run(fill.fillId, JSON.stringify(fill), 'pending', createdAt);
    return { fillId: fill.fillId, status: 'pending' };
  }

  async flushOutbox({ baseUrl, serviceKey, env = process.env, nowMs = Date.now(), fetchImpl = fetch } = {}) {
    const rows = this.db
      .prepare("SELECT * FROM fill_outbox WHERE status = 'pending' AND next_retry_at <= ? ORDER BY created_at ASC LIMIT 500")
      .all(nowMs);
    if (!rows.length) return { flushed: 0, retried: 0, rejected: 0 };

    const fills = rows.map((r) => JSON.parse(r.payload_json));
    const ownerSub = getOwnerSub(env);
    try {
      const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/api/journal/fills`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${serviceKey}`,
          'X-Request-Id': resolveRequestId(),
          'X-App-User-Id': ownerSub,
        },
        body: JSON.stringify({ schemaVersion: 1, fills }),
      });

      if (res.ok) {
        const markSent = this.db.prepare("UPDATE fill_outbox SET status = 'sent' WHERE fill_id = ?");
        for (const r of rows) markSent.run(r.fill_id);
        return { flushed: rows.length, retried: 0, rejected: 0 };
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable) {
        const upd = this.db.prepare('UPDATE fill_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE fill_id = ?');
        for (const r of rows) {
          const attempts = r.attempts + 1;
          const backoffMs = Math.min(1000 * 2 ** (attempts - 1), 5 * 60 * 1000);
          upd.run(attempts, nowMs + backoffMs, `HTTP ${res.status}`, r.fill_id);
        }
        return { flushed: 0, retried: rows.length, rejected: 0 };
      }

      const rejectStmt = this.db.prepare("UPDATE fill_outbox SET status = 'rejected', last_error = ? WHERE fill_id = ?");
      for (const r of rows) rejectStmt.run(`HTTP ${res.status}`, r.fill_id);
      return { flushed: 0, retried: 0, rejected: rows.length };
    } catch (err) {
      const upd = this.db.prepare('UPDATE fill_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE fill_id = ?');
      for (const r of rows) {
        const attempts = r.attempts + 1;
        const backoffMs = Math.min(1000 * 2 ** (attempts - 1), 5 * 60 * 1000);
        upd.run(attempts, nowMs + backoffMs, err?.message || 'network_error', r.fill_id);
      }
      return { flushed: 0, retried: rows.length, rejected: 0 };
    }
  }

  getOutboxStatus(fillId) {
    return this.db.prepare('SELECT * FROM fill_outbox WHERE fill_id = ?').get(fillId);
  }

  close() {
    this.db.close();
  }
}
