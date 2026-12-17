// Custom canvas pieces drawn through the chart library's plugin interface.

import { t } from './i18n.js';
import { multiEnd } from './timeframes.js';

const DAY = 86400;

/**
 * Shades the area between two value arrays (e.g. Bollinger upper/lower, Ichimoku cloud).
 * getArrays() returns { a, b } aligned with the chart's bars (logical index = bar index).
 * fill: { color } or { colors: [whenAAboveB, whenBAboveA] }.
 */
export class BandFill {
  constructor(getArrays, fill) {
    this.getArrays = getArrays;
    this.fill = fill;
    this.chart = null;
    this.series = null;
    this.hidden = false;
    this._request = null;
    this._views = [{ zOrder: () => 'bottom', renderer: () => ({ draw: (t) => this.draw(t) }) }];
  }

  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this._request = requestUpdate; }
  detached() { this.chart = null; this.series = null; this._request = null; }
  updateAllViews() {}
  paneViews() { return this._views; }

  /** Hidden bands draw nothing (the indicator's eye button); the chart redraws right away. */
  setHidden(on) { this.hidden = on; this._request?.(); }

  draw(target) {
    const arrays = this.hidden ? null : this.getArrays();
    if (!arrays || !this.series || !this.chart) return;
    const { a, b } = arrays;
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range || !a?.length) return;
    const from = Math.max(0, Math.floor(range.from) - 1);
    const to = Math.min(a.length - 1, Math.ceil(range.to) + 1);
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      let run = [], runColor = null;
      const flush = () => {
        if (run.length > 1) {
          ctx.beginPath();
          run.forEach(([x, ya], k) => (k ? ctx.lineTo(x, ya) : ctx.moveTo(x, ya)));
          for (let k = run.length - 1; k >= 0; k--) ctx.lineTo(run[k][0], run[k][2]);
          ctx.closePath();
          ctx.fillStyle = runColor;
          ctx.fill();
        }
        run = [];
      };
      for (let i = from; i <= to; i++) {
        const va = a[i], vb = b[i];
        if (!Number.isFinite(va) || !Number.isFinite(vb)) { flush(); runColor = null; continue; }
        const x = ts.logicalToCoordinate(i);
        const ya = this.series.priceToCoordinate(va), yb = this.series.priceToCoordinate(vb);
        if (x == null || ya == null || yb == null) { flush(); continue; }
        const color = this.fill.colors ? (va >= vb ? this.fill.colors[0] : this.fill.colors[1]) : this.fill.color;
        if (runColor && color !== runColor) {
          const last = run[run.length - 1];
          flush();
          if (last) run.push(last); // keep the band continuous where the colour switches
        }
        runColor = color;
        run.push([x, ya, yb]);
      }
      flush();
    });
  }
}

/**
 * Dashed lines from each backtest trade's entry to its exit (green for wins, red for losses).
 * getData() returns { trades: [{ ei, ep, xi, xp, win }] } with bar indexes and prices.
 */
export class TradeLines {
  constructor(getData) {
    this.getData = getData;
    this.chart = null;
    this.series = null;
    this.hidden = false;
    this._request = null;
    this._views = [{ zOrder: () => 'normal', renderer: () => ({ draw: (t) => this.draw(t) }) }];
  }

  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this._request = requestUpdate; }
  detached() { this.chart = null; this.series = null; this._request = null; }
  updateAllViews() {}
  paneViews() { return this._views; }

  setHidden(on) { this.hidden = on; this._request?.(); }

  draw(target) {
    const data = this.hidden ? null : this.getData();
    if (!data || !this.chart || !this.series) return;
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      for (const t of data.trades) {
        if (t.xi < range.from - 1 || t.ei > range.to + 1) continue;
        const x1 = ts.logicalToCoordinate(t.ei), x2 = ts.logicalToCoordinate(t.xi);
        const y1 = this.series.priceToCoordinate(t.ep), y2 = this.series.priceToCoordinate(t.xp);
        if (x1 == null || x2 == null || y1 == null || y2 == null) continue;
        ctx.strokeStyle = t.win ? 'rgba(52, 184, 134, 0.85)' : 'rgba(236, 82, 70, 0.85)';
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    });
  }
}

function fmtRemaining(s) {
  s = Math.max(0, Math.floor(s));
  const d = Math.floor(s / DAY), h = Math.floor((s % DAY) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (d > 0) return t('chart.countdownDays', { d, h });
  if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
  return `${pad(m)}:${pad(sec)}`;
}

/** Time left until the current bar closes, shown under the last-price label (like most trading terminals). */
export class Countdown {
  constructor(view, colors) {
    this.view = view;
    this.colors = colors; // { up, down }
    this.series = null;
    this.request = null;
    this.text = '';
    this.visible = false;
    this.color = colors.up;
    this.timer = null;
    this._axis = [{
      coordinate: () => this.y(),
      text: () => this.text,
      textColor: () => '#FFFFFF',
      backColor: () => this.color,
      visible: () => this.visible,
      tickVisible: () => false,
    }];
  }

  attached({ series, requestUpdate }) {
    this.series = series;
    this.request = requestUpdate;
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }

  detached() {
    clearInterval(this.timer);
    this.series = null;
    this.request = null;
  }

  updateAllViews() {}
  priceAxisViews() { return this._axis; }

  tick() {
    const v = this.view;
    const last = v.lastBar;
    const tf = v.tf;
    // Stock daily bars end at the session close, not midnight, so only count down where that holds.
    const show = !!(last && v.feed && (!tf.daily || v.isCrypto));
    let remaining = -1;
    if (show) {
      let end = last.time + tf.sec;
      if (tf.daily && tf.n > 1) end = multiEnd(last.time, tf);
      else if (tf.id === '1M') {
        const d = new Date(last.time * 1000);
        end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
      }
      remaining = end - (Date.now() / 1000 + (v.meta.tzOffset || 0));
    }
    const visible = show && remaining > 0 && remaining <= tf.sec + 60;
    const text = visible ? fmtRemaining(remaining) : '';
    const color = last && last.close >= last.open ? this.colors.up : this.colors.down;
    if (visible !== this.visible || text !== this.text || color !== this.color) {
      this.visible = visible;
      this.text = text;
      this.color = color;
      this.request?.();
    }
  }

  y() {
    const last = this.view.lastBar;
    const c = last && this.series ? this.series.priceToCoordinate(this.view.mainValueAt(this.view.bars.length - 1)) : null;
    return c == null ? -100 : c + 17;
  }
}

/**
 * Visible Range Volume Profile (VPVR) calculation over bars[from..to].
 * Splits each bar's volume across the price rows spanned by [low, high] and
 * computes Point of Control (POC) and Value Area (VAH / VAL).
 */
export function computeVolumeProfile(bars, from, to, { rows = 24, vaPct = 70 } = {}) {
  if (!Array.isArray(bars) || !bars.length) return null;
  const loIdx = Math.max(0, Math.floor(from));
  const hiIdx = Math.min(bars.length - 1, Math.ceil(to));
  if (hiIdx < loIdx) return null;

  let minP = Infinity;
  let maxP = -Infinity;
  let anyVol = false;
  for (let i = loIdx; i <= hiIdx; i++) {
    const b = bars[i];
    if (!b || !Number.isFinite(b.low) || !Number.isFinite(b.high)) continue;
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    if (Number(b.volume) > 0) anyVol = true;
  }
  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) return null;

  const nRows = Math.max(8, Math.min(80, Math.round(Number(rows) || 24)));
  const step = (maxP - minP) / nRows;
  const buckets = Array.from({ length: nRows }, (_, k) => ({
    low: minP + k * step,
    high: minP + (k + 1) * step,
    mid: minP + (k + 0.5) * step,
    up: 0,
    down: 0,
    total: 0,
    inVa: false,
  }));

  let totalVol = 0;
  for (let i = loIdx; i <= hiIdx; i++) {
    const b = bars[i];
    if (!b || !Number.isFinite(b.low) || !Number.isFinite(b.high)) continue;
    const vol = anyVol ? Math.max(0, Number(b.volume) || 0) : 1;
    if (!(vol > 0)) continue;
    const isUp = b.close >= b.open;
    const r0 = Math.max(0, Math.min(nRows - 1, Math.floor((b.low - minP) / step)));
    const r1 = Math.max(r0, Math.min(nRows - 1, Math.floor((b.high - minP) / step)));
    const share = vol / (r1 - r0 + 1);
    for (let r = r0; r <= r1; r++) {
      if (isUp) buckets[r].up += share;
      else buckets[r].down += share;
      buckets[r].total += share;
    }
    totalVol += vol;
  }
  if (!(totalVol > 0)) return null;

  let pocIndex = 0;
  let maxVol = 0;
  for (let r = 0; r < nRows; r++) {
    if (buckets[r].total > maxVol) {
      maxVol = buckets[r].total;
      pocIndex = r;
    }
  }

  // Value Area expansion outward from POC until vaPct% of visible volume is captured.
  const targetVol = totalVol * (Math.max(10, Math.min(99, Number(vaPct) || 70)) / 100);
  let vaLow = pocIndex;
  let vaHigh = pocIndex;
  let acc = buckets[pocIndex].total;
  buckets[pocIndex].inVa = true;
  while (acc < targetVol && (vaLow > 0 || vaHigh < nRows - 1)) {
    const downVol = vaLow > 0 ? buckets[vaLow - 1].total : -1;
    const upVol = vaHigh < nRows - 1 ? buckets[vaHigh + 1].total : -1;
    if (upVol >= downVol && vaHigh < nRows - 1) {
      vaHigh++;
      buckets[vaHigh].inVa = true;
      acc += buckets[vaHigh].total;
    } else if (vaLow > 0) {
      vaLow--;
      buckets[vaLow].inVa = true;
      acc += buckets[vaLow].total;
    } else {
      break;
    }
  }

  return {
    minP,
    maxP,
    step,
    rows: nRows,
    buckets,
    pocIndex,
    pocPrice: buckets[pocIndex].mid,
    vahPrice: buckets[vaHigh].high,
    valPrice: buckets[vaLow].low,
    maxVol,
    totalVol,
  };
}

/**
 * Visible Range Volume Profile (VPVR) canvas primitive rendered along the right side of the price pane.
 * getSpec() returns { bars, rows, vaPct, widthPct, showPoc, showVa }.
 */
export class VolumeProfilePrimitive {
  constructor(getSpec) {
    this.getSpec = getSpec;
    this.chart = null;
    this.series = null;
    this.hidden = false;
    this._request = null;
    this._views = [{ zOrder: () => 'bottom', renderer: () => ({ draw: (t) => this.draw(t) }) }];
  }

  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this._request = requestUpdate; }
  detached() { this.chart = null; this.series = null; this._request = null; }
  updateAllViews() {}
  paneViews() { return this._views; }
  setHidden(on) { this.hidden = !!on; this._request?.(); }
  requestRedraw() { this._request?.(); }

  draw(target) {
    if (this.hidden || !this.chart || !this.series) return;
    const spec = this.getSpec?.();
    const bars = spec?.bars;
    if (!bars?.length) return;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const loIdx = Math.max(0, Math.floor(range.from));
    const hiIdx = Math.min(bars.length - 1, Math.ceil(range.to));
    if (hiIdx < loIdx) return;
    const rows = spec.rows ?? 24;
    const vaPct = spec.vaPct ?? 70;
    const bLo = bars[loIdx];
    const bHi = bars[hiIdx];
    const cacheKey = `${bars.length}|${loIdx}|${hiIdx}|${bLo?.time}|${bHi?.time}|${bHi?.close}|${bHi?.high}|${bHi?.low}|${bHi?.volume}|${rows}|${vaPct}`;
    let prof = this._cacheProf;
    if (this._cacheKey !== cacheKey || this._cacheBars !== bars) {
      prof = computeVolumeProfile(bars, loIdx, hiIdx, { rows, vaPct });
      this._cacheProf = prof;
      this._cacheKey = cacheKey;
      this._cacheBars = bars;
    }
    if (!prof || !(prof.maxVol > 0)) return;

    const widthPct = Math.max(8, Math.min(50, Number(spec.widthPct) || 24)) / 100;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const paneW = mediaSize.width;
      const maxBarW = Math.max(36, Math.round(paneW * widthPct));
      const rightX = paneW - 2;

      for (const b of prof.buckets) {
        const yTop = this.series.priceToCoordinate(b.high);
        const yBot = this.series.priceToCoordinate(b.low);
        if (yTop == null || yBot == null) continue;
        const y = Math.min(yTop, yBot);
        const h = Math.max(1, Math.abs(yBot - yTop) - 1);
        const totalW = (b.total / prof.maxVol) * maxBarW;
        if (totalW < 0.5) continue;
        const upW = totalW * (b.up / b.total);
        const dnW = totalW - upW;
        const alpha = b.inVa ? 0.42 : 0.17;

        // Draw down volume furthest right, up volume to its left.
        if (dnW > 0.3) {
          ctx.fillStyle = `rgba(236, 82, 70, ${alpha})`;
          ctx.fillRect(rightX - dnW, y, dnW, h);
        }
        if (upW > 0.3) {
          ctx.fillStyle = `rgba(52, 184, 134, ${alpha})`;
          ctx.fillRect(rightX - totalW, y, upW, h);
        }
      }

      // Value Area High / Low subtle dashed boundary lines
      if (spec.showVa !== false) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(79, 163, 247, 0.55)';
        for (const [label, price] of [['VAH', prof.vahPrice], ['VAL', prof.valPrice]]) {
          const y = this.series.priceToCoordinate(price);
          if (y == null) continue;
          ctx.beginPath();
          ctx.moveTo(rightX - maxBarW, y);
          ctx.lineTo(rightX, y);
          ctx.stroke();
          ctx.font = '600 9px -apple-system, "Segoe UI", Roboto, sans-serif';
          ctx.fillStyle = 'rgba(79, 163, 247, 0.85)';
          ctx.textAlign = 'right';
          ctx.textBaseline = 'bottom';
          ctx.fillText(label, rightX - 3, y - 1);
        }
        ctx.restore();
      }

      // Point of Control (POC) horizontal line across chart
      if (spec.showPoc !== false) {
        const yPoc = this.series.priceToCoordinate(prof.pocPrice);
        if (yPoc != null) {
          ctx.save();
          ctx.strokeStyle = 'rgba(245, 166, 35, 0.88)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(0, yPoc);
          ctx.lineTo(rightX, yPoc);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = '700 10px -apple-system, "Segoe UI", Roboto, sans-serif';
          const tag = 'POC';
          const tw = ctx.measureText(tag).width + 8;
          ctx.fillStyle = 'rgba(245, 166, 35, 0.92)';
          ctx.fillRect(rightX - tw - 2, yPoc - 8, tw, 15);
          ctx.fillStyle = '#111111';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tag, rightX - tw / 2 - 2, yPoc);
          ctx.restore();
        }
      }
    });
  }
}

/**
 * On-chart Earnings ('E') and High-Impact Macro ('M') event badges along the bottom of the price pane.
 * getEvents() returns Array<{ barIndex, kind: 'earnings'|'macro', label, title, detail, tone, items }>.
 */
export class EventMarkersPrimitive {
  constructor(getEvents) {
    this.getEvents = getEvents;
    this.chart = null;
    this.series = null;
    this.hidden = false;
    this._request = null;
    this._hits = [];
    this._views = [{ zOrder: () => 'top', renderer: () => ({ draw: (t) => this.draw(t) }) }];
  }

  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this._request = requestUpdate; }
  detached() { this.chart = null; this.series = null; this._request = null; this._hits = []; }
  updateAllViews() {}
  paneViews() { return this._views; }
  setHidden(on) { this.hidden = !!on; this._request?.(); }
  requestRedraw() { this._request?.(); }

  hitTest(x, y) {
    if (this.hidden || !this._hits.length) return null;
    for (let i = this._hits.length - 1; i >= 0; i--) {
      const h = this._hits[i];
      if (Math.hypot(x - h.x, y - h.y) <= h.r + 3) return h;
    }
    return null;
  }

  draw(target) {
    this._hits = [];
    if (this.hidden || !this.chart || !this.series) return;
    const events = this.getEvents?.();
    if (!Array.isArray(events) || !events.length) return;
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range) return;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const baseY = mediaSize.height - 16;
      const r = 9;
      let lastX = -999;

      for (const ev of events) {
        if (ev.barIndex < range.from - 2 || ev.barIndex > range.to + 2) continue;
        const x = ts.logicalToCoordinate(ev.barIndex);
        if (x == null || x < r + 2 || x > mediaSize.width - r - 2) continue;
        const y = Math.abs(x - lastX) < r * 2.1 ? baseY - 21 : baseY;
        lastX = x;

        const isEarnings = ev.kind === 'earnings';
        const bg = isEarnings
          ? (ev.tone === 'up' ? '#2EBD85' : ev.tone === 'down' ? '#EC5246' : '#4FA3F7')
          : '#F59E0B';

        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
        ctx.stroke();

        ctx.font = '700 10px -apple-system, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isEarnings ? '#FFFFFF' : '#111111';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ev.label || (isEarnings ? 'E' : 'M'), x, y + 0.5);
        ctx.restore();

        this._hits.push({ x, y, r, event: ev });
      }
    });
  }
}

