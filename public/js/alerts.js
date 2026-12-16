// Price, Strategy Signal, and Indicator alerts + optional HTTPS webhook delivery.

import { QuoteStream, displayTicker } from './datafeed.js';
import { rsi, ema } from './indicators.js';
import { store, uid } from './util.js';
import { t } from './i18n.js';
import { alertLineStyle } from './alert-line-style.js';
import { apiUrl } from './env.js';

/** Condition id -> its label (the ids are what alerts store). */
export const CONDITIONS = {
  cross: t('alert.cond.cross'),
  up: t('alert.cond.up'),
  down: t('alert.cond.down'),
  strat_any: 'Strategy signal (Long / Short)',
  strat_long: 'Strategy Long entry',
  strat_short: 'Strategy Short entry',
  rsi_overbought: 'RSI(14) crossing above',
  rsi_oversold: 'RSI(14) crossing below',
  ema_cross_up: 'EMA 9/21 bullish cross',
  ema_cross_down: 'EMA 9/21 bearish cross',
};

export const PRICE_CONDITIONS = new Set(['cross', 'up', 'down']);
export const STRATEGY_CONDITIONS = new Set(['strat_any', 'strat_long', 'strat_short']);
export const INDICATOR_CONDITIONS = new Set(['rsi_overbought', 'rsi_oversold', 'ema_cross_up', 'ema_cross_down']);

export const isPriceCondition = (c) => PRICE_CONDITIONS.has(c);
export const needsThreshold = (c) => PRICE_CONDITIONS.has(c) || c === 'rsi_overbought' || c === 'rsi_oversold';

const TEXT = {
  cross: (v) => t('alert.text.cross', v),
  up: (v) => t('alert.text.up', v),
  down: (v) => t('alert.text.down', v),
  strat_any: (v) => `${v.symbol} strategy signal`,
  strat_long: (v) => `${v.symbol} strategy Long signal`,
  strat_short: (v) => `${v.symbol} strategy Short signal`,
  rsi_overbought: (v) => `${v.symbol} RSI(14) > ${v.price}`,
  rsi_oversold: (v) => `${v.symbol} RSI(14) < ${v.price}`,
  ema_cross_up: (v) => `${v.symbol} EMA 9/21 bullish cross`,
  ema_cross_down: (v) => `${v.symbol} EMA 9/21 bearish cross`,
};

/** What an alert waits for, as a sentence: "AAPL crossing up 190.50". */
export const alertText = (condition, symbol, price) => (TEXT[condition] || TEXT.cross)({ symbol, price });

/** Sends an alert payload through the server's HTTPS webhook relay. */
export async function sendAlertWebhook(url, alert) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) return { ok: false, error: 'No webhook URL configured.' };
  try {
    const r = await fetch(apiUrl('api/alerts/webhook'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
      body: JSON.stringify({ url: cleanUrl, alert }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, status: j.status };
  } catch (e) {
    return { ok: false, error: e?.message || 'Webhook delivery failed' };
  }
}

export class AlertManager {
  /** evaluate: false in pop-out windows, so only the main window fires alerts. */
  constructor({ onTrigger, onChange, evaluate = true }) {
    this.items = store.get('alerts', []);
    this.onTrigger = onTrigger;
    this.onChange = onChange;
    this.evaluate = evaluate;
    this.last = new Map();
    this.stream = evaluate ? new QuoteStream((full, q) => this.check(full, q.price)) : null;
    window.addEventListener('storage', (e) => {
      if (e.key !== 'wickline.alerts') return;
      this.items = store.get('alerts', []);
      this.sync();
    });
    this.sync();
  }

  get activeCount() { return this.items.filter((a) => a.active).length; }
  get webhookUrl() { return String(store.get('alertWebhook', '') || '').trim(); }
  setWebhookUrl(url) { store.set('alertWebhook', String(url || '').trim()); }

  add({ symbol, condition, price, message, line, webhook = false, recurring = false }) {
    const isPrice = isPriceCondition(condition);
    const a = {
      id: uid(),
      symbol,
      condition,
      price: needsThreshold(condition) ? Number(price) : null,
      message: message || '',
      line: isPrice ? alertLineStyle(line) : { ...alertLineStyle(line), visible: false },
      webhook: Boolean(webhook),
      recurring: Boolean(recurring),
      active: true,
      created: Date.now(),
      lastBarTime: null,
    };
    this.items.unshift(a);
    this.save();
    return a;
  }

  /** Appearance only: never re-arm, reset the observed price, or change the alert condition. */
  updateLine(id, patch) {
    const a = this.items.find((x) => x.id === id);
    if (!a) return false;
    a.line = alertLineStyle({ ...alertLineStyle(a.line), ...patch });
    this.save();
    return true;
  }

  remove(id) { this.items = this.items.filter((a) => a.id !== id); this.save(); }

  rearm(id) {
    const a = this.items.find((x) => x.id === id);
    if (!a) return;
    Object.assign(a, { active: true, triggeredAt: null, triggerPrice: null, lastBarTime: null });
    this.last.delete(a.symbol);
    this.save();
  }

  clearTriggered() { this.items = this.items.filter((a) => a.active); this.save(); }

  save() {
    store.set('alerts', this.items);
    this.sync();
  }

  sync() {
    const priceSyms = [...new Set(this.items.filter((a) => a.active && isPriceCondition(a.condition)).map((a) => a.symbol))];
    this.stream?.setSymbols(priceSyms);
    this.onChange?.(this.items);
  }

  _fire(a, price, detail = '') {
    Object.assign(a, {
      active: Boolean(a.recurring),
      triggeredAt: Date.now(),
      triggerPrice: Number.isFinite(price) ? price : a.price,
      lastDetail: detail || '',
    });
    this.onTrigger?.(a);
    if (a.webhook && this.webhookUrl) {
      sendAlertWebhook(this.webhookUrl, {
        title: `Wickline Alert · ${displayTicker(a.symbol)}`,
        text: [alertText(a.condition, displayTicker(a.symbol), a.price ?? ''), detail, a.message].filter(Boolean).join(' · '),
        symbol: a.symbol,
        condition: a.condition,
        price: a.triggerPrice,
      });
    }
  }

  check(full, price) {
    if (!Number.isFinite(price)) return;
    const prev = this.last.get(full);
    this.last.set(full, price);
    if (prev == null || prev === price) return;
    let fired = false;
    for (const a of this.items) {
      if (!a.active || a.symbol !== full || !isPriceCondition(a.condition)) continue;
      const up = prev < a.price && price >= a.price;
      const down = prev > a.price && price <= a.price;
      if ((a.condition === 'cross' && (up || down)) || (a.condition === 'up' && up) || (a.condition === 'down' && down)) {
        this._fire(a, price);
        fired = true;
      }
    }
    if (fired) this.save();
  }

  /** Evaluates indicator-based alerts (RSI / EMA cross) against a chart's latest bars. */
  checkBars(full, bars) {
    if (!this.evaluate || !bars || bars.length < 25) return;
    const matching = this.items.filter((a) => a.active && a.symbol === full && INDICATOR_CONDITIONS.has(a.condition));
    if (!matching.length) return;
    const lastBar = bars[bars.length - 1];
    const closes = bars.slice(-80).map((b) => b.close);
    let r = null, e9 = null, e21 = null;
    let fired = false;
    for (const a of matching) {
      if (a.lastBarTime === lastBar.time) continue;
      if (a.condition === 'rsi_overbought' || a.condition === 'rsi_oversold') {
        r ||= rsi(closes, 14);
        const cur = r[r.length - 1], prev = r[r.length - 2];
        if (!Number.isFinite(cur) || !Number.isFinite(prev)) continue;
        const hit = a.condition === 'rsi_overbought'
          ? (prev <= a.price && cur > a.price)
          : (prev >= a.price && cur < a.price);
        if (hit) {
          a.lastBarTime = lastBar.time;
          this._fire(a, lastBar.close, `RSI(14)=${cur.toFixed(1)}`);
          fired = true;
        }
      } else if (a.condition === 'ema_cross_up' || a.condition === 'ema_cross_down') {
        e9 ||= ema(closes, 9);
        e21 ||= ema(closes, 21);
        const c9 = e9[e9.length - 1], p9 = e9[e9.length - 2];
        const c21 = e21[e21.length - 1], p21 = e21[e21.length - 2];
        if (![c9, p9, c21, p21].every(Number.isFinite)) continue;
        const hit = a.condition === 'ema_cross_up'
          ? (p9 <= p21 && c9 > c21)
          : (p9 >= p21 && c9 < c21);
        if (hit) {
          a.lastBarTime = lastBar.time;
          this._fire(a, lastBar.close, `EMA9=${c9.toFixed(2)} / EMA21=${c21.toFixed(2)}`);
          fired = true;
        }
      }
    }
    if (fired) this.save();
  }

  /** Evaluates strategy-signal alerts when a strategy on a chart finishes a live run. */
  checkStrategySignal(full, entry, bars) {
    if (!this.evaluate || !entry?.report || !bars?.length) return;
    const matching = this.items.filter((a) => a.active && a.symbol === full && STRATEGY_CONDITIONS.has(a.condition));
    if (!matching.length) return;
    const open = entry.report.openTrades?.[entry.report.openTrades.length - 1];
    if (!open) return;
    const lastIdx = bars.length - 1;
    if (lastIdx - open.entryIndex > 1) return; // only trigger on fresh signal (current or just-closed bar)
    const sigTime = bars[open.entryIndex]?.time;
    if (sigTime == null) return;
    let fired = false;
    for (const a of matching) {
      if (a.lastBarTime === sigTime) continue;
      const ok = a.condition === 'strat_any'
        || (a.condition === 'strat_long' && open.side === 'long')
        || (a.condition === 'strat_short' && open.side === 'short');
      if (ok) {
        a.lastBarTime = sigTime;
        this._fire(a, open.entryPrice, `${entry.def?.name || 'Strategy'} ${open.side.toUpperCase()}`);
        fired = true;
      }
    }
    if (fired) this.save();
  }
}

let audioCtx = null;
/** A short two-tone chime (no audio files needed). */
export function chime() {
  try {
    audioCtx ||= new AudioContext();
    const t = audioCtx.currentTime;
    [[880, 0], [1320, 0.16]].forEach(([f, d]) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = f;
      o.type = 'sine';
      g.gain.setValueAtTime(0.0001, t + d);
      g.gain.exponentialRampToValueAtTime(0.25, t + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.3);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + d);
      o.stop(t + d + 0.32);
    });
  } catch { /* sound is optional */ }
}
