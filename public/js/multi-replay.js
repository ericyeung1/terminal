// Synchronized multi-chart bar replay: one shared UTC replay clock across every chart in a
// layout, always driven by the smallest active timeframe.
//
// Every higher-timeframe pane (15m, 1h, 4h, 1D, 1W, 1M, …) moves live at the smaller timeframe's
// price on every step—even when different charts show different stocks—by synthesizing its
// forming candle from already-revealed lower-timeframe bars of its own symbol.
// Daily/weekly/monthly stock charts always use regular-session intraday donors (matching Yahoo's
// regular-session daily/weekly/monthly bars) so extended-hours spikes never cause a candle's
// High/Low to overshoot and later get cut off when the bar closes.
//
// Also provides cross-timeframe crosshair alignment (findCrosshairIndex) and a workspace-level
// draggable ReplayControlBar whose position persists in storage.

import { createFeed as defaultCreateFeed, parseSymbol, extendedHours } from './datafeed.js';
import { tfById } from './timeframes.js';
import { store, esc } from './util.js';
import { t } from './i18n.js';

const DAY = 86400;

export const REPLAY_BAR_POSITION_KEY = 'replayBarPosition';
const REPLAY_SPEEDS = [[0.5, '0.5×'], [1, '1×'], [2, '2×'], [3, '3×'], [5, '5×'], [10, '10×']];

const ICON_PLAY = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7.5 5.5h3v13h-3zM13.5 5.5h3v13h-3z" fill="currentColor"/></svg>';
const ICON_STEP = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 5.5v13l9-6.5z" fill="currentColor"/><path d="M16.5 5.5h2.5v13h-2.5z" fill="currentColor"/></svg>';
const ICON_CUT = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v18" stroke="currentColor" stroke-width="1.8" stroke-dasharray="2.5 2.5"/><path d="M5 9l-2 3 2 3M19 9l2 3-2 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** UTC start timestamp (seconds) of a bar. Intraday bars prefer their exact utcTime. */
export function barStartUtc(bar, tf, tzOffset = 0) {
  if (!bar) return NaN;
  if (!tf?.daily && Number.isFinite(bar.utcTime)) return bar.utcTime;
  return bar.time - (tzOffset || 0);
}

/**
 * Nominal chart-time [startChart, endChart) bounds of bars[idx]:
 * - Intraday: b.time + tf.sec
 * - 1D: b.time + 1 day
 * - Multi-day (2D, 3D…): next bar's start when adjacent, else b.time + n days
 * - Weekly (1W, 2W…): full 7*n days from b.time (safe for Sunday, Monday, or holiday Tuesday)
 * - Monthly (1M, 3M…): advances n calendar months from (b.time + 3 days) so month-end bars
 *   shifted back by negative tzOffset still span the full month.
 * Clamped to bars[idx + 1].time whenever the next bar starts earlier.
 */
export function barChartBounds(bars, idx, tf) {
  const b = bars?.[idx];
  if (!b) return null;
  const startChart = b.time;
  let endChart;

  if (!tf?.daily) {
    endChart = startChart + (tf?.sec || 60);
  } else if (tf.unit === 'W') {
    endChart = startChart + tf.n * 7 * DAY;
  } else if (tf.unit === 'M') {
    const probe = new Date((startChart + 3 * DAY) * 1000);
    endChart = Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth() + tf.n, 1) / 1000;
  } else if (tf.n > 1) {
    const next = idx + 1 < bars.length ? bars[idx + 1].time : null;
    endChart = next != null && next > startChart && next - startChart <= tf.n * 3 * DAY
      ? next
      : startChart + tf.n * DAY;
  } else {
    endChart = startChart + DAY;
  }

  if (idx + 1 < bars.length) {
    const nextChart = bars[idx + 1].time;
    if (nextChart > startChart && nextChart < endChart) endChart = nextChart;
  }
  return { startChart, endChart };
}

/** UTC [startUtc, endUtc) bounds of bars[idx]. */
export function barUtcBounds(bars, idx, tf, tzOffset = 0) {
  const b = bars?.[idx];
  if (!b) return null;
  const tz = tzOffset || 0;
  const startUtc = barStartUtc(b, tf, tz);
  const { startChart, endChart } = barChartBounds(bars, idx, tf);
  let endUtc = tf?.daily ? endChart - tz : startUtc + (tf?.sec || 60);
  if (idx + 1 < bars.length) {
    const nextStartUtc = barStartUtc(bars[idx + 1], tf, tz);
    if (Number.isFinite(nextStartUtc) && nextStartUtc > startUtc && nextStartUtc < endUtc) {
      endUtc = nextStartUtc;
    }
  }
  return { startUtc, endUtc, startChart, endChart };
}

/** UTC close timestamp (seconds) of bars[idx]. */
export function barEndUtc(bars, idx, tf, tzOffset = 0) {
  const bounds = barUtcBounds(bars, idx, tf, tzOffset);
  return bounds ? bounds.endUtc : NaN;
}

/** Binary search for the last bar index whose UTC close is at or before clock (+1s tolerance). */
export function indexLastClosedBefore(bars, tf, tzOffset, clock) {
  if (!bars?.length || !Number.isFinite(clock)) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (barEndUtc(bars, mid, tf, tzOffset) <= clock + 1) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** Binary search for the first donor bar index whose startUtc >= targetStartUtc - 1. */
function firstIndexAtOrAfterUtc(bars, tf, tzOffset, targetStartUtc) {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (barStartUtc(bars[mid], tf, tzOffset) < targetStartUtc - 1) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Binary search for the last bar index whose chart time <= targetTime. */
function lastIndexAtOrBeforeTime(bars, targetTime) {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= targetTime) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

/** Binary search for the last bar index whose startUtc <= targetUtc. */
function lastIndexAtOrBeforeUtc(bars, tf, tzOffset, targetUtc) {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (barStartUtc(bars[mid], tf, tzOffset) <= targetUtc) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

/**
 * Finds the matching bar index on a target chart when mirroring a crosshair (or replay pick
 * curtain) from a source chart.
 *
 * Fixes the 1D/1W -> 4H/intraday off-by-one-day bug: a 1D bar on Oct 19 is stamped at 00:00,
 * whereas intraday bars for Oct 19 start at 03:00/09:30, so a naive `indexAtOrBefore(00:00)`
 * used to land on Oct 16 19:00. When syncing from a larger timeframe to a smaller one, we match
 * the latest bar inside the source bar's full [start, end) interval so both charts point to
 * the exact same date.
 */
export function findCrosshairIndex(bars, tf, tzOffset, target) {
  if (!bars?.length || target == null) return -1;
  const tz = tzOffset || 0;

  // Backward compatibility: plain UTC timestamp number
  if (typeof target === 'number') {
    return lastIndexAtOrBeforeTime(bars, target + tz);
  }

  const sameTz = Number.isFinite(target.srcTzOffset) && target.srcTzOffset === tz;
  const toSmaller = Number.isFinite(target.srcTfSec) && tf && target.srcTfSec > tf.sec;

  if (sameTz && Number.isFinite(target.startChart)) {
    if (toSmaller && Number.isFinite(target.endChart) && target.endChart > target.startChart) {
      const inside = lastIndexAtOrBeforeTime(bars, target.endChart - 1);
      if (inside >= 0 && bars[inside].time >= target.startChart) return inside;
    }
    return lastIndexAtOrBeforeTime(bars, target.startChart);
  }

  const startUtc = Number.isFinite(target.startUtc) ? target.startUtc : target.utc;
  const endUtc = target.endUtc;
  if (!Number.isFinite(startUtc)) return -1;

  if (toSmaller && Number.isFinite(endUtc) && endUtc > startUtc) {
    const inside = lastIndexAtOrBeforeUtc(bars, tf, tz, endUtc - 1);
    if (inside >= 0 && barStartUtc(bars[inside], tf, tz) >= startUtc - 1) return inside;
  }
  return lastIndexAtOrBeforeUtc(bars, tf, tz, startUtc + 1);
}

/**
 * Builds an in-progress higher-timeframe candle from already-revealed lower-timeframe bars
 * of the same symbol using pure UTC interval matching.
 *
 * When `clampToTemplate` is true (i.e. `htfTemplate` is a real official bar from `all`), clamps
 * forming OHLC into `[htfTemplate.low, htfTemplate.high]` (only when on the same price scale)
 * without ever leaking future highs/lows: if the intraday high so far is below the day's final
 * high, it stays strictly at the lower intraday high, while any stray/bad intraday print above
 * the official bar's high is clipped so the candle never gets "cut off" when it closes.
 */
export function synthesizeFormingBar(htfTemplate, targetStartUtc, targetEndUtc, donorSources, { clampToTemplate = false } = {}) {
  if (!htfTemplate || !Number.isFinite(targetStartUtc) || !Number.isFinite(targetEndUtc) || !donorSources?.length) {
    return null;
  }

  let parts = [];
  let coveredFromUtc = targetEndUtc;

  for (const donor of donorSources) {
    const src = donor?.bars;
    const dtf = donor?.tf;
    const dtz = donor?.tzOffset || 0;
    if (!src?.length || !dtf || coveredFromUtc <= targetStartUtc) continue;

    const i0 = firstIndexAtOrAfterUtc(src, dtf, dtz, targetStartUtc);
    const slice = [];
    for (let i = i0; i < src.length; i++) {
      const b = src[i];
      const bStartUtc = barStartUtc(b, dtf, dtz);
      if (bStartUtc >= coveredFromUtc - 1) break;
      if (parts.length) {
        if (b._forming) break;
        const bEndUtc = barEndUtc(src, i, dtf, dtz);
        if (bEndUtc > coveredFromUtc + 1) break;
      }
      slice.push({ bar: b, startUtc: bStartUtc });
    }
    if (slice.length) {
      parts = slice.concat(parts);
      coveredFromUtc = slice[0].startUtc;
    }
  }

  if (!parts.length) return null;

  let open = parts[0].bar.open;
  let high = parts[0].bar.high;
  let low = parts[0].bar.low;
  let close = parts[parts.length - 1].bar.close;
  let volume = 0;
  for (const { bar: p } of parts) {
    if (p.high > high) high = p.high;
    if (p.low < low) low = p.low;
    volume += p.volume || 0;
  }

  if (
    clampToTemplate
    && Number.isFinite(htfTemplate.high) && Number.isFinite(htfTemplate.low)
    && htfTemplate.high >= htfTemplate.low && htfTemplate.high > 0
  ) {
    const mid = (htfTemplate.high + htfTemplate.low) / 2;
    const sameScale = Math.abs(close - mid) / mid < 0.35;
    if (sameScale) {
      const clamp = (v) => Math.max(htfTemplate.low, Math.min(htfTemplate.high, v));
      open = clamp(open);
      close = clamp(close);
      high = Math.max(open, close, Math.min(high, htfTemplate.high));
      low = Math.min(open, close, Math.max(low, htfTemplate.low));
      if (Number.isFinite(htfTemplate.volume) && htfTemplate.volume > 0) {
        volume = Math.min(volume, htfTemplate.volume);
      }
    }
  }

  return {
    ...htfTemplate,
    open,
    high,
    low,
    close,
    volume,
    _forming: true,
  };
}

/**
 * Slices a chart's full bar history to UTC `clock`. Closed bars come from `all`; when `clock`
 * falls inside the next higher-timeframe candle and lower-timeframe donors of the same symbol
 * are available, appends a zero-lookahead forming candle that updates live on every step.
 */
export function sliceForClock(all, tf, tzOffset, clock, donorSources = []) {
  if (!all?.length) return { closedIdx: -1, bars: [], forming: false };
  const closedIdx = indexLastClosedBefore(all, tf, tzOffset, clock);
  const bars = closedIdx >= 0 ? all.slice(0, closedIdx + 1) : [];
  let forming = false;

  if (donorSources.length) {
    const nextIdx = closedIdx + 1;
    if (nextIdx < all.length) {
      const bounds = barUtcBounds(all, nextIdx, tf, tzOffset);
      if (bounds && Number.isFinite(bounds.startUtc) && bounds.startUtc < clock) {
        const synth = synthesizeFormingBar(all[nextIdx], bounds.startUtc, bounds.endUtc, donorSources, { clampToTemplate: true });
        if (synth) {
          bars.push(synth);
          forming = true;
        }
      }
    } else if (closedIdx === all.length - 1) {
      const lastBounds = barUtcBounds(all, closedIdx, tf, tzOffset);
      if (lastBounds && clock > lastBounds.endUtc + 1) {
        const template = {
          time: lastBounds.endChart,
          ...(tf?.daily ? {} : { utcTime: lastBounds.endUtc }),
          open: 0, high: 0, low: 0, close: 0, volume: 0,
        };
        const endUtc = lastBounds.endUtc + (tf?.sec || 60);
        const synth = synthesizeFormingBar(template, lastBounds.endUtc, endUtc, donorSources, { clampToTemplate: false });
        if (synth) {
          bars.push(synth);
          forming = true;
        }
      }
    }
  }

  return { closedIdx, bars, forming };
}

/**
 * Selects the replay step driver(s): always the smallest timeframe (min tf.sec) among panes
 * that have data at/before clock and still have future bars to play.
 */
export function pickDriverViews(views, clock) {
  const candidates = [];
  for (const view of views) {
    const r = view?.replay;
    const all = r?.all;
    if (!r || !view.feed || !all?.length) continue;
    const tz = view.meta?.tzOffset || 0;
    const closedIdx = indexLastClosedBefore(all, view.tf, tz, clock);
    const nextIdx = closedIdx + 1;
    const hasNext = nextIdx < all.length;
    const waitingMore = !hasNext && !!r.more;
    if (!hasNext && !waitingMore) continue;
    const firstStart = barStartUtc(all[0], view.tf, tz);
    const hasStarted = closedIdx >= 0 || firstStart <= clock + 1;
    const nextEndUtc = hasNext ? barEndUtc(all, nextIdx, view.tf, tz) : Infinity;
    candidates.push({ view, closedIdx, nextIdx, hasNext, waitingMore, hasStarted, nextEndUtc });
  }
  if (!candidates.length) return [];

  const started = candidates.filter((c) => c.hasStarted);
  if (started.length) {
    const minSec = Math.min(...started.map((c) => c.view.tf.sec));
    return started.filter((c) => c.view.tf.sec === minSec);
  }

  const earliest = Math.min(...candidates.map((c) => c.nextEndUtc));
  const atEarliest = candidates.filter((c) => c.nextEndUtc <= earliest + 1);
  const minSec = Math.min(...atEarliest.map((c) => c.view.tf.sec));
  return atEarliest.filter((c) => c.view.tf.sec === minSec);
}

/** Clamps a floating replay bar position inside the chart area with an 8px safety margin. */
export function clampReplayPosition(pos, area, bar) {
  const axis = (p, space) => {
    const max = Math.max(0, space);
    const margin = Math.min(8, max / 2);
    return Math.min(max - margin, Math.max(margin, p));
  };
  return {
    x: axis(pos.x, area.width - bar.width),
    y: axis(pos.y, area.height - bar.height),
  };
}

function cleanSavedPosition(val) {
  return val && Number.isFinite(val.x) && Number.isFinite(val.y)
    ? { x: Math.max(0, val.x), y: Math.max(0, val.y) }
    : null;
}

/**
 * Workspace-level floating replay control bar appended to `#charts`.
 * Drag from the grip handle, timestamp, or any non-button area of the bar to position it
 * anywhere over the layout; double-click the grip or timestamp to reset to bottom-center.
 * Position persists across reloads.
 */
export class ReplayControlBar {
  constructor(host, { onAction, storage = store } = {}) {
    this.host = host;
    this.onAction = onAction;
    this.storage = storage;
    this.position = cleanSavedPosition(storage.get(REPLAY_BAR_POSITION_KEY, null));
    this.shownPosition = null;
    this.drag = null;

    this.el = document.createElement('div');
    this.el.id = 'replay-bar';
    this.el.className = 'replay-bar replay-bar-floating';
    this.el.setAttribute('role', 'toolbar');
    this.el.setAttribute('aria-label', t('app.hdr.rp'));
    this.el.hidden = true;
    this.el.innerHTML = `
      <button type="button" class="rp-grip" title="Drag to move · Double-click to reset position" aria-label="Move replay controls">
        <svg viewBox="0 0 12 24" width="12" height="24" aria-hidden="true" fill="currentColor">${[7, 12, 17].map((y) => `<circle cx="4" cy="${y}" r="1.15"/><circle cx="8" cy="${y}" r="1.15"/>`).join('')}</svg>
      </button>
      <button type="button" data-rp="pick" title="${esc(t('chart.replay.pickAgain'))}" aria-label="${esc(t('chart.replay.pickAgain'))}">${ICON_CUT}</button>
      <button type="button" data-rp="play" title="${esc(t('chart.replay.playTitle'))}" aria-label="${esc(t('chart.replay.playAria'))}">${ICON_PLAY}</button>
      <button type="button" data-rp="step" title="${esc(t('chart.replay.stepTitle'))}" aria-label="${esc(t('chart.replay.stepAria'))}">${ICON_STEP}</button>
      <select data-rp="speed" title="${esc(t('chart.replay.speedTitle'))}" aria-label="${esc(t('chart.replay.speedAria'))}">${REPLAY_SPEEDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <span class="rp-time" title="Drag to move · Double-click to reset position"></span>
      <span class="rp-sync" hidden>Syncing…</span>
      <button type="button" data-rp="exit" class="rp-exit" title="${esc(t('chart.replay.exitTitle'))}">${esc(t('chart.replay.exit'))}</button>`;
    host.append(this.el);

    this.grip = this.el.querySelector('.rp-grip');
    this.timeEl = this.el.querySelector('.rp-time');
    this.syncEl = this.el.querySelector('.rp-sync');
    this.playBtn = this.el.querySelector('[data-rp="play"]');
    this.stepBtn = this.el.querySelector('[data-rp="step"]');
    this.speedSel = this.el.querySelector('[data-rp="speed"]');

    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'touchstart', 'wheel']) {
      this.el.addEventListener(type, (e) => e.stopPropagation());
    }
    this.el.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });

    this.el.addEventListener('click', (e) => {
      const act = e.target.closest('[data-rp]')?.dataset.rp;
      if (!act) return;
      if (act === 'play') this.onAction?.('togglePlay');
      else if (act === 'step') this.onAction?.('step');
      else if (act === 'pick') this.onAction?.('pick');
      else if (act === 'exit') this.onAction?.('stop');
    });
    this.speedSel.addEventListener('change', (e) => {
      this.onAction?.('speed', Number(e.target.value));
    });

    this.el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.drag) return;
      if (e.target.closest('button:not(.rp-grip), select, option, input')) return;
      e.preventDefault();
      if (!this.shownPosition) this.place();
      this.drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        start: { ...this.shownPosition },
        position: { ...this.shownPosition },
        moved: false,
      };
      this.el.setPointerCapture(e.pointerId);
      this.el.classList.add('dragging');
    });
    this.el.addEventListener('pointermove', (e) => {
      if (!this.drag || this.drag.id !== e.pointerId) return;
      e.preventDefault();
      const dx = e.clientX - this.drag.x;
      const dy = e.clientY - this.drag.y;
      if (Math.hypot(dx, dy) > 2) this.drag.moved = true;
      this.drag.position = { x: this.drag.start.x + dx, y: this.drag.start.y + dy };
      this.place();
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      this.el.addEventListener(type, (e) => { if (this.drag?.id === e.pointerId) this.endDrag(); });
    }

    const resetPos = (e) => {
      e.preventDefault();
      this.position = null;
      this.storage.set(REPLAY_BAR_POSITION_KEY, null);
      this.place();
    };
    this.grip.addEventListener('dblclick', resetPos);
    this.timeEl.addEventListener('dblclick', resetPos);

    this.onBlur = () => this.endDrag();
    window.addEventListener('blur', this.onBlur);
    this.onScroll = () => this.place();
    host.addEventListener('scroll', this.onScroll, { passive: true });
    this.onStorage = (e) => {
      if (e.key === null || e.key === `wickline.${REPLAY_BAR_POSITION_KEY}`) {
        this.position = cleanSavedPosition(this.storage.get(REPLAY_BAR_POSITION_KEY, null));
        this.place();
      }
    };
    window.addEventListener('storage', this.onStorage);

    this.observer = new ResizeObserver(() => this.place());
    this.observer.observe(host);
    this.observer.observe(this.el);
  }

  defaultPosition(area, bar) {
    return {
      x: Math.round((area.width - bar.width) / 2),
      y: Math.round(area.height - bar.height - 40),
    };
  }

  place() {
    if (this.el.hidden) return;
    const area = { width: this.host.clientWidth, height: this.host.clientHeight };
    const bar = this.el.getBoundingClientRect();
    if (!(bar.width > 0 && bar.height > 0)) return;
    const desired = this.drag?.position || this.position || this.defaultPosition(area, bar);
    this.shownPosition = clampReplayPosition(desired, area, bar);
    this.el.style.left = `${this.shownPosition.x + this.host.scrollLeft}px`;
    this.el.style.top = `${this.shownPosition.y + this.host.scrollTop}px`;
  }

  endDrag() {
    if (!this.drag) return;
    const { id, moved } = this.drag;
    this.drag = null;
    this.el.classList.remove('dragging');
    if (this.el.hasPointerCapture?.(id)) this.el.releasePointerCapture(id);
    if (moved && this.shownPosition) {
      this.position = { ...this.shownPosition };
      this.storage.set(REPLAY_BAR_POSITION_KEY, this.position);
    }
  }

  update(opts) {
    if (!opts?.visible) {
      this.endDrag();
      this.el.hidden = true;
      return;
    }
    const wasHidden = this.el.hidden;
    this.el.hidden = false;
    this.playBtn.innerHTML = opts.playing ? ICON_PAUSE : ICON_PLAY;
    this.playBtn.classList.toggle('on', !!opts.playing);
    this.speedSel.value = String(opts.speed);
    const d = opts.timeSec != null ? new Date(opts.timeSec * 1000) : null;
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = d
      ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}${opts.daily ? '' : ` ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`}`
      : '';
    this.timeEl.textContent = opts.driverLabel ? `${stamp}${stamp ? ' · ' : ''}${opts.driverLabel}` : stamp;
    this.syncEl.hidden = !opts.syncing;
    this.stepBtn.disabled = !opts.canStep;
    this.place();
    if (wasHidden) requestAnimationFrame(() => this.place());
  }

  destroy() {
    this.endDrag();
    this.observer.disconnect();
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('storage', this.onStorage);
    this.host.removeEventListener('scroll', this.onScroll);
    this.el.remove();
  }
}

export class MultiReplayController {
  constructor({ host = null, getViews, getActiveView, getSyncSettings, trading, toast, onStateChange, createFeed = defaultCreateFeed }) {
    this.getViews = getViews;
    this.getActiveView = getActiveView;
    this.getSyncSettings = getSyncSettings;
    this.trading = trading;
    this.toast = toast;
    this.onStateChange = onStateChange;
    this.createFeed = createFeed;

    this.active = false;
    this.picking = false;
    this.playing = false;
    this.speed = 1;
    this.timer = null;
    this.clock = 0;
    this.syncGen = 0;

    // Background lower-timeframe donor feeds keyed by `${symbol}|${tf.id}|${ext ? 'ext' : 'reg'}`.
    this.donorCache = new Map();

    this.bar = host ? new ReplayControlBar(host, {
      onAction: (action, payload) => this.handleAction(this.getActiveView(), action, payload),
    }) : null;
  }

  get isActive() { return this.active || this.picking; }

  replayViews() {
    return this.getViews().filter((v) => !v.destroyed && v.replay && v.feed && v.replay.all?.length);
  }

  /** True while any background lower-timeframe donor feed is still loading. */
  isSyncingDonors() {
    for (const entry of this.donorCache.values()) {
      if (entry.status === 'loading') return true;
    }
    return false;
  }

  /** Closes and discards all background donor feeds. */
  clearDonors() {
    for (const entry of this.donorCache.values()) {
      try { entry.feed?.close?.(); } catch { /* ignore */ }
    }
    this.donorCache.clear();
  }

  /** Smallest timeframe across all replay panes (what drives stepping). */
  smallestTimeframe(views = this.replayViews()) {
    let best = null;
    for (const v of views) {
      if (!v?.tf) continue;
      if (!best || v.tf.sec < best.sec) best = v.tf;
    }
    return best;
  }

  /**
   * Ensures every higher-timeframe pane has a lower-timeframe donor on the EXACT same timeframe
   * and session grid (extendedHours.on) as the layout's smallest driving timeframe, so every
   * higher-timeframe chart matches the driving pane's exact timestamp and price (e.g. 12:00 EST
   * on 4H EXT instead of lagging 30 minutes behind at 11:30 EST on a :30-grid regular 1H feed).
   * Extended-hours wick overshoots are prevented by `clampToTemplate: true` in synthesizeFormingBar.
   */
  ensureDonorsForViews(views = this.replayViews()) {
    if (!this.active || views.length < 2) return;
    const minTf = this.smallestTimeframe(views);
    if (!minTf) return;

    const openPanesBySymbol = new Map();
    for (const v of views) {
      const sym = v.state.symbol;
      let list = openPanesBySymbol.get(sym);
      if (!list) { list = []; openPanesBySymbol.set(sym, list); }
      list.push(v);
    }

    // Match the driving pane's extended-hours mode if a stock intraday driver is open, else global setting.
    const isStockSrc = (s) => { const src = parseSymbol(s).source; return src === 'YAHOO' || src === 'MOOMOO'; };
    const driverView = views.find((v) => v.tf.sec === minTf.sec && isStockSrc(v.state.symbol));
    const driverExt = !minTf.daily && (driverView?.feed?.ext != null ? !!driverView.feed.ext : !!extendedHours.on);
    const d1 = tfById('1D');

    for (const v of views) {
      if (v.tf.sec <= minTf.sec) continue;
      const sym = v.state.symbol;
      const openList = openPanesBySymbol.get(sym) || [];
      const isStock = isStockSrc(sym);
      const wantExt = isStock && driverExt;

      const hasMatchingOpen = openList.some((o) => o.tf.id === minTf.id);
      if (!hasMatchingOpen) {
        this.requestDonor(sym, minTf, this.clock, wantExt);
      }

      // Weekly/monthly+ charts stepping intraday also get a 1D fallback for earlier days of the week.
      if (v.tf.sec > DAY && minTf.sec < DAY) {
        const hasOpenD1 = openList.some((o) => o.tf.id === d1.id);
        if (!hasOpenD1) this.requestDonor(sym, d1, this.clock, false);
      }
    }
  }

  /** Loads (or extends) a background donor feed for (symbol, tf, ext) covering `targetClock`. */
  requestDonor(symbol, tf, targetClock, ext = false) {
    if (!symbol || !tf || !this.active) return;
    const useExt = !tf.daily && !!ext;
    const key = `${symbol}|${tf.id}|${useExt ? 'ext' : 'reg'}`;
    const existing = this.donorCache.get(key);
    if (existing) {
      if (existing.status === 'ready' && existing.bars.length && Number.isFinite(targetClock)) {
        const firstStart = barStartUtc(existing.bars[0], tf, existing.tzOffset);
        if (firstStart > targetClock && !existing.extending) {
          this.extendDonorBack(existing, targetClock);
        }
      }
      return;
    }

    const gen = this.syncGen;
    const entry = {
      key,
      symbol,
      tf,
      ext: useExt,
      status: 'loading',
      bars: [],
      tzOffset: 0,
      feed: null,
      more: false,
      toppingUp: false,
      extending: false,
      gen,
    };
    this.donorCache.set(key, entry);
    this.syncReplayBars();

    (async () => {
      const feed = this.createFeed(symbol, tf, { ext: useExt });
      entry.feed = feed;
      try {
        const res = await feed.loadInitial();
        if (gen !== this.syncGen || !this.active || this.donorCache.get(key) !== entry) {
          feed.close?.();
          return;
        }
        let bars = Array.isArray(res?.bars) ? res.bars.slice() : [];
        const tz = res?.meta?.tzOffset || 0;
        let more = false;

        if (bars.length && Number.isFinite(targetClock) && barStartUtc(bars[0], tf, tz) > targetClock) {
          if (feed.loadWindow) {
            const w = await feed.loadWindow(targetClock + tz - 300 * tf.sec).catch(() => null);
            if (gen !== this.syncGen || !this.active || this.donorCache.get(key) !== entry) {
              feed.close?.();
              return;
            }
            if (w?.bars?.length) {
              bars = w.bars.slice();
              more = !!w.more;
            }
          }
          if (!more) {
            for (let k = 0; k < 25 && feed.canLoadMore && barStartUtc(bars[0], tf, tz) > targetClock; k++) {
              const older = await feed.loadOlder(bars[0].time, { from: targetClock + tz - 300 * tf.sec }).catch(() => []);
              if (gen !== this.syncGen || !this.active || this.donorCache.get(key) !== entry) {
                feed.close?.();
                return;
              }
              const fresh = (older || []).filter((b) => b.time < bars[0].time);
              if (!fresh.length) break;
              bars = fresh.concat(bars);
            }
          }
        }

        entry.bars = bars;
        entry.tzOffset = tz;
        entry.more = more;
        entry.status = 'ready';

        // If a sub-hourly donor (e.g. 5m, 60-day Yahoo cap) doesn't reach back to `targetClock`,
        // automatically request 1h (730-day Yahoo depth) with the same session mode.
        if (bars.length && Number.isFinite(targetClock) && barStartUtc(bars[0], tf, tz) > targetClock && tf.sec < 3600) {
          this.requestDonor(symbol, tfById('1h'), targetClock, useExt);
        }

        this.applyClockToAll(false);
        this.trading?.onMultiReplay('sync', { clock: this.clock, views: this.getViews() });
        this.syncReplayBars();
        this.onStateChange?.();
      } catch {
        feed.close?.();
        if (this.donorCache.get(key) === entry) {
          entry.status = 'error';
          this.syncReplayBars();
        }
      }
    })();
  }

  /** Fetches older bars for an already-loaded donor when the user picks an earlier replay start. */
  async extendDonorBack(entry, targetClock) {
    if (!entry?.feed || entry.extending || !entry.bars.length) return;
    entry.extending = true;
    const gen = this.syncGen;
    const { feed, tf, tzOffset: tz } = entry;
    try {
      let changed = false;
      if (feed.loadWindow && barStartUtc(entry.bars[0], tf, tz) > targetClock) {
        const w = await feed.loadWindow(targetClock + tz - 300 * tf.sec).catch(() => null);
        if (gen !== this.syncGen || !this.active || this.donorCache.get(entry.key) !== entry) return;
        if (w?.bars?.length) {
          entry.bars = w.bars.slice();
          entry.more = !!w.more;
          changed = true;
        }
      }
      if (!changed) {
        let bars = entry.bars;
        for (let k = 0; k < 25 && feed.canLoadMore && barStartUtc(bars[0], tf, tz) > targetClock; k++) {
          const older = await feed.loadOlder(bars[0].time, { from: targetClock + tz - 300 * tf.sec }).catch(() => []);
          if (gen !== this.syncGen || !this.active || this.donorCache.get(entry.key) !== entry) return;
          const fresh = (older || []).filter((b) => b.time < bars[0].time);
          if (!fresh.length) break;
          bars = fresh.concat(bars);
          changed = true;
        }
        if (changed) entry.bars = bars;
      }
      if (changed) {
        this.applyClockToAll(false);
        this.trading?.onMultiReplay('sync', { clock: this.clock, views: this.getViews() });
        this.syncReplayBars();
        this.onStateChange?.();
      }
    } finally {
      entry.extending = false;
    }
  }

  /** Tops up a windowed background donor feed as replay advances near its right edge. */
  topUpDonor(entry) {
    if (!entry?.more || entry.toppingUp || !entry.feed?.loadWindow || !entry.bars.length) return;
    entry.toppingUp = true;
    const gen = this.syncGen;
    const last = entry.bars[entry.bars.length - 1].time;
    entry.feed.loadWindow(last + entry.tf.sec)
      .then((w) => {
        if (gen !== this.syncGen || !this.active || this.donorCache.get(entry.key) !== entry || !w) return;
        entry.bars = entry.bars.concat((w.bars || []).filter((b) => b.time > last));
        entry.more = !!w.more && (w.bars?.length || 0) > 0;
      })
      .catch(() => { entry.more = false; })
      .finally(() => { entry.toppingUp = false; });
  }

  /** Collects background donor bars sliced strictly to `clock` for `symbol` with tf.sec < maxTfSec. */
  backgroundDonorsFor(symbol, maxTfSec, clock, { excludeTfIds = new Set(), regularOnly = false } = {}) {
    const out = [];
    for (const entry of this.donorCache.values()) {
      if (entry.symbol !== symbol || entry.status !== 'ready' || !entry.bars.length) continue;
      if (entry.tf.sec >= maxTfSec || excludeTfIds.has(entry.tf.id)) continue;
      if (regularOnly && entry.ext) continue;
      const closedIdx = indexLastClosedBefore(entry.bars, entry.tf, entry.tzOffset, clock);
      if (entry.more && entry.bars.length - Math.max(0, closedIdx) < 300) this.topUpDonor(entry);
      if (closedIdx >= 0) {
        out.push({
          tf: entry.tf,
          bars: entry.bars.slice(0, closedIdx + 1),
          tzOffset: entry.tzOffset,
          ext: entry.ext,
          entry,
        });
      }
    }
    return out;
  }

  /** Called when Extended Hours mode toggles so background intraday donors reload cleanly. */
  onExtendedHoursChanged() {
    if (!this.active) return;
    this.clearDonors();
    this.ensureDonorsForViews();
    this.applyClockToAll(false);
    this.syncReplayBars();
  }

  /** Enters start-candle pick mode across every chart in the layout. */
  startPick() {
    const views = this.getViews();
    const ready = views.filter((v) => v.bars.length && v.feed);
    if (!ready.length) return false;
    this.pause();
    this.picking = true;
    this.bar?.update({ visible: false });
    const active = this.getActiveView();
    const bannerOwner = ready.includes(active) ? active : ready[0];
    for (const v of views) {
      if (v.bars.length && v.feed) v.enterMultiReplayPick(v === bannerOwner);
    }
    this.onStateChange?.();
    return true;
  }

  /** Cancels pick mode across every chart; restores the ongoing replay if one was active. */
  cancelPick() {
    if (!this.picking) return false;
    this.picking = false;
    for (const v of this.getViews()) v.leaveMultiReplayPick();
    if (this.active) {
      this.applyClockToAll(false);
      this.syncReplayBars();
    }
    this.onStateChange?.();
    return true;
  }

  /** Mirrors the pick-mode dimmed future curtain across all panes when hovering one pane. */
  mirrorPickHover(srcView, param) {
    if (!this.picking) return;
    const syncCrosshair = this.getSyncSettings?.()?.crosshair !== false;
    if (!syncCrosshair) return;
    if (param?.point && param?.time != null) {
      const idx = srcView.indexOfTime(param.time);
      const tz = srcView.meta?.tzOffset || 0;
      const bounds = idx >= 0 ? barUtcBounds(srcView.bars, idx, srcView.tf, tz) : null;
      const target = bounds
        ? { ...bounds, utc: bounds.startUtc, srcTfSec: srcView.tf.sec, srcTzOffset: tz }
        : { utc: srcView.utcAt(param.time), startUtc: srcView.utcAt(param.time), startChart: param.time, srcTfSec: srcView.tf.sec, srcTzOffset: tz };
      for (const v of this.getViews()) {
        if (v !== srcView && v.replayPick) v.movePickAtTarget(target);
      }
    } else {
      for (const v of this.getViews()) {
        if (v !== srcView && v.replayPick) v.movePick(null);
      }
    }
  }

  /** Handles a replay button or interaction from any ChartView pane or the floating control bar. */
  handleAction(view, action, payload) {
    if (action === 'pick') { this.startPick(); return; }
    if (action === 'cancelPick') { this.cancelPick(); return; }
    if (action === 'stop') { this.stop(); return; }
    if (action === 'togglePlay') { this.togglePlay(); return; }
    if (action === 'pause') { this.pause(); return; }
    if (action === 'step') { this.pause(); this.step(); return; }
    if (action === 'speed') { this.setSpeed(payload); return; }
    if (action === 'random') { this.pickRandom(view); return; }
    if (action === 'pickBar') { this.pickAtView(view, payload.index, payload); return; }
    if (action === 'pickMove') { this.mirrorPickHover(view, payload); return; }
  }

  /** Starts replay across all charts at the close of bar `index` on `srcView`. */
  pickAtView(srcView, index, opts = {}) {
    const bars = opts.bars || srcView?.replay?.all || srcView?.bars;
    if (!bars?.length) return;
    const i = Math.max(0, Math.min(bars.length - 1, index));
    if (opts.bars) {
      srcView.attachMultiReplay(0, this.speed, opts.bars, !!opts.more);
    }
    const clock = barEndUtc(bars, i, srcView.tf, srcView.meta?.tzOffset || 0);
    if (!Number.isFinite(clock)) return;
    this.startAtClock(clock, srcView);
  }

  /** Picks a random start point, preferring the overlapping history range across all loaded panes. */
  pickRandom(srcView) {
    const bars = srcView?.bars;
    if (!bars || bars.length < 3) {
      this.toast?.(t('chart.replay.notEnough'));
      return;
    }
    const loaded = this.getViews().filter((v) => v.bars.length >= 3 && v.feed);
    const tz = srcView.meta?.tzOffset || 0;
    let lo = Math.max(1, Math.min(100, Math.floor(bars.length * 0.2)));
    let hi = Math.max(lo + 1, bars.length - Math.min(20, Math.floor(bars.length * 0.2)) - 1);

    if (loaded.length > 1) {
      const commonStart = Math.max(...loaded.map((v) => barStartUtc(v.bars[0], v.tf, v.meta?.tzOffset || 0)));
      const commonEnd = Math.min(...loaded.map((v) => barEndUtc(v.bars, v.bars.length - 1, v.tf, v.meta?.tzOffset || 0)));
      let cLo = -1;
      let cHi = -1;
      for (let i = 0; i < bars.length; i++) {
        const end = barEndUtc(bars, i, srcView.tf, tz);
        if (cLo < 0 && end >= commonStart) cLo = i;
        if (end <= commonEnd) cHi = i;
      }
      if (cLo >= 0 && cHi - cLo >= 6) {
        const span = cHi - cLo;
        lo = Math.max(1, cLo + Math.min(30, Math.floor(span * 0.15)));
        hi = Math.max(lo + 1, cHi - Math.min(15, Math.floor(span * 0.15)));
      }
    }

    const chosen = Math.min(bars.length - 2, lo + Math.floor(Math.random() * Math.max(1, hi - lo)));
    this.pickAtView(srcView, chosen);
  }

  /** Initializes and synchronizes all charts in the layout to UTC `clock`. */
  startAtClock(clock, originView = null) {
    const gen = ++this.syncGen;
    this.pause();
    this.picking = false;
    this.active = true;
    this.clock = clock;

    const views = this.getViews();
    for (const v of views) {
      v.leaveMultiReplayPick();
      if (v.feed && (v.replay?.all?.length || v.bars.length)) {
        v.attachMultiReplay(clock, this.speed);
      } else {
        v.seedMultiReplay(clock, this.speed);
      }
    }

    this.ensureDonorsForViews(this.replayViews());
    this.applyClockToAll(true);
    this.trading?.onMultiReplay('start', { clock, views });
    this.syncReplayBars();
    this.onStateChange?.();

    for (const v of views) {
      if (v === originView || !v.feed || !v.replay?.all?.length) continue;
      const firstStart = barStartUtc(v.replay.all[0], v.tf, v.meta?.tzOffset || 0);
      if (firstStart > clock) {
        v.ensureReplayHistoryForClock(clock).then((changed) => {
          if (!changed || gen !== this.syncGen || !this.active || v.destroyed) return;
          this.applyClockToAll(true);
          this.trading?.onMultiReplay('sync', { clock: this.clock, views: this.getViews() });
          this.syncReplayBars();
          this.onStateChange?.();
        });
      }
    }
  }

  /**
   * Updates every replay pane to `this.clock` in ascending timeframe order.
   * Open lower-timeframe panes of the same symbol always feed higher-timeframe panes directly
   * so displayed prices match identically across 4H, 1D, and 1W (with clampToTemplate preventing
   * extended-hours wick overshoots from shrinking at close).
   */
  applyClockToAll(recenter = false) {
    const ordered = this.replayViews().slice().sort((a, b) => a.tf.sec - b.tf.sec);
    this.ensureDonorsForViews(ordered);

    const updatedBySymbol = new Map();
    const stepResults = [];

    for (const v of ordered) {
      const sym = v.state.symbol;
      const sameSym = updatedBySymbol.get(sym) || [];
      const openDonors = sameSym.filter((d) => d.tf.sec < v.tf.sec && d.bars.length > 0);
      const openTfIds = new Set(openDonors.map((d) => d.tf.id));
      const bgDonors = this.backgroundDonorsFor(sym, v.tf.sec, this.clock, { excludeTfIds: openTfIds });
      const donors = openDonors.concat(bgDonors).sort((a, b) => a.tf.sec - b.tf.sec);

      const res = v.applyReplayClock(this.clock, donors, recenter);
      stepResults.push({ view: v, symbol: sym, tfSec: v.tf.sec, ...res });
      sameSym.push({ view: v, bars: v.bars, tf: v.tf, tzOffset: v.meta?.tzOffset || 0, ext: !!v.feed?.ext });
      updatedBySymbol.set(sym, sameSym);
    }

    return stepResults;
  }

  /** Advances the global replay clock by one candle of the smallest active timeframe. */
  step() {
    if (!this.active || this.picking) return false;
    const drivers = pickDriverViews(this.replayViews(), this.clock);
    if (!drivers.length) {
      this.pause();
      this.trading?.onMultiReplay('end');
      this.syncReplayBars();
      this.onStateChange?.();
      return false;
    }

    const nextReady = drivers.filter((d) => d.hasNext);
    if (!nextReady.length) {
      for (const d of drivers) d.view.topUpReplay();
      return true;
    }

    const prevClock = this.clock;
    const nextClock = Math.min(...nextReady.map((d) => d.nextEndUtc));
    if (!Number.isFinite(nextClock)) return false;

    for (const v of this.getViews()) {
      if (v.lastCrosshair) v.showCrosshairAt(null);
    }

    this.clock = nextClock;
    const stepResults = this.applyClockToAll(false);

    const finestBySymbol = new Map();
    for (const r of stepResults) {
      if (!r.lastBar) continue;
      const prev = finestBySymbol.get(r.symbol);
      if (!prev || r.tfSec < prev.tfSec) finestBySymbol.set(r.symbol, r);
    }
    for (const [sym, item] of finestBySymbol) {
      const bg = this.backgroundDonorsFor(sym, item.tfSec, this.clock)
        .sort((a, b) => a.tf.sec - b.tf.sec)[0];
      if (!bg) continue;
      const prevIdx = indexLastClosedBefore(bg.entry.bars, bg.tf, bg.tzOffset, prevClock);
      const currIdx = indexLastClosedBefore(bg.entry.bars, bg.tf, bg.tzOffset, this.clock);
      if (currIdx > prevIdx && currIdx >= 0) {
        finestBySymbol.set(sym, {
          ...item,
          view: { tf: bg.tf, meta: { tzOffset: bg.tzOffset } },
          newClosedBars: bg.entry.bars.slice(Math.max(0, prevIdx + 1), currIdx + 1),
          forming: false,
        });
      }
    }

    this.trading?.onMultiReplay('step', {
      clock: this.clock,
      bySymbol: [...finestBySymbol.values()],
    });
    this.syncReplayBars();
    this.onStateChange?.();
    return true;
  }

  togglePlay() {
    if (this.playing) this.pause();
    else this.play();
  }

  play() {
    if (!this.active || this.playing || this.picking) return;
    const drivers = pickDriverViews(this.replayViews(), this.clock);
    if (!drivers.length) {
      this.trading?.onMultiReplay('end');
      this.syncReplayBars();
      return;
    }
    this.playing = true;
    this.timer = setInterval(() => {
      if (!this.step()) this.pause();
    }, 1000 / this.speed);
    this.syncReplayBars();
  }

  pause() {
    if (!this.playing && !this.timer) return;
    this.playing = false;
    clearInterval(this.timer);
    this.timer = null;
    this.syncReplayBars();
  }

  setSpeed(speed) {
    if (!(speed > 0)) return;
    this.speed = speed;
    for (const v of this.getViews()) {
      if (v.replay) v.replay.speed = speed;
    }
    if (this.playing) {
      this.pause();
      this.play();
    } else {
      this.syncReplayBars();
    }
  }

  /** Exits bar replay on every chart, closes background donors, and reloads live market data. */
  stop(reloadLive = true) {
    this.syncGen++;
    this.pause();
    this.clearDonors();
    const wasActive = this.active;
    this.active = false;
    this.picking = false;
    this.bar?.update({ visible: false });
    for (const v of this.getViews()) v.endMultiReplay(reloadLive && wasActive);
    if (wasActive) this.trading?.onMultiReplay('stop');
    this.onStateChange?.();
  }

  /** Called when a chart finishes loading (new pane added, or timeframe/symbol changed). */
  onViewLoaded(view) {
    if (this.picking) {
      if (view.bars.length && view.feed) view.enterMultiReplayPick(view === this.getActiveView());
      return;
    }
    if (!this.active) return;
    if (!view.replay) view.attachMultiReplay(this.clock, this.speed);
    else {
      view.replay.managed = true;
      view.replay.speed = this.speed;
      view.replay.clock = this.clock;
    }
    this.ensureDonorsForViews(this.replayViews());
    this.applyClockToAll(false);
    this.trading?.onMultiReplay('sync', { clock: this.clock, views: this.getViews() });
    this.syncReplayBars();
    this.onStateChange?.();
  }

  /** Called when panes are added or removed in the layout. */
  onLayoutChanged() {
    const views = this.getViews();
    if (!views.length) {
      this.stop(false);
      return;
    }
    if (this.picking) {
      const active = this.getActiveView();
      for (const v of views) {
        if (v.bars.length && v.feed && !v.replayPick) v.enterMultiReplayPick(v === active);
        else if (v.replayPick) v.q('.rp-banner').hidden = v !== active;
      }
      return;
    }
    if (!this.active) return;
    for (const v of views) {
      if (!v.replay) {
        if (v.feed && v.bars.length) v.attachMultiReplay(this.clock, this.speed);
        else v.seedMultiReplay(this.clock, this.speed);
      }
    }
    this.ensureDonorsForViews(this.replayViews());
    this.applyClockToAll(false);
    this.syncReplayBars();
    this.onStateChange?.();
  }

  /** Keeps pick banner on active pane; floating replay bar stays wherever the user placed it. */
  onActiveViewChanged(active) {
    if (this.picking) {
      for (const v of this.getViews()) {
        if (v.replayPick) v.q('.rp-banner').hidden = v !== active;
      }
      return;
    }
    if (this.active) this.syncReplayBars();
  }

  /** Updates the workspace-level floating replay bar (and hides per-cell duplicates). */
  syncReplayBars() {
    if (!this.active || this.picking) {
      this.bar?.update({ visible: false });
      return;
    }
    const views = this.getViews();
    const active = this.getActiveView() || views[0];
    const rViews = this.replayViews();
    const drivers = pickDriverViews(rViews, this.clock);
    const canStep = drivers.length > 0;

    const refView = drivers[0]?.view
      || rViews.slice().sort((a, b) => a.tf.sec - b.tf.sec)[0]
      || active;

    const multi = views.length > 1;
    const timeSec = refView?.lastBar?.time ?? (Number.isFinite(this.clock) ? this.clock + (refView?.meta?.tzOffset || 0) : null);
    const daily = !!refView?.tf?.daily;
    const driverLabel = multi && refView ? refView.tf.label : null;

    const state = {
      visible: true,
      playing: this.playing,
      speed: this.speed,
      canStep,
      timeSec,
      daily,
      driverLabel,
      syncing: this.isSyncingDonors(),
    };

    if (this.bar) {
      this.bar.update(state);
      for (const v of views) v.syncReplayBar({ visible: false });
    } else {
      for (const v of views) v.syncReplayBar({ ...state, visible: v === active });
    }
  }
}
