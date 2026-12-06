import { apiUrl } from './env.js';
import { store, esc } from './util.js';
import { t } from './i18n.js';

export const FEAR_GREED_VISIBLE_KEY = 'fearGreedVisible';

export function fgRatingLabel(rating) {
  const map = {
    'extreme-fear': 'Extreme Fear',
    'fear': 'Fear',
    'neutral': 'Neutral',
    'greed': 'Greed',
    'extreme-greed': 'Extreme Greed',
  };
  return map[rating] || rating || '—';
}

export class FearGreedIndicator {
  constructor({ hostBtn, popover, onVisibilityChange, toast }) {
    this.btn = hostBtn;
    this.pop = popover;
    this.onVisibilityChange = onVisibilityChange;
    this.toast = toast;
    this.visible = store.get(FEAR_GREED_VISIBLE_KEY, true);
    this.data = null;
    this.activeReplayClock = null;
    this.trendRange = '3M';

    this.bindEvents();
    this.load();
  }

  async load() {
    try {
      const res = await fetch(apiUrl('api/fearandgreed')).catch(() => null);
      if (!res?.ok) return;
      this.data = await res.json();
      this.render();
    } catch {}
  }

  bindEvents() {
    if (!this.btn || !this.pop) return;
    this.btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePopover();
    });
    this.pop.querySelector('.fg-pop-close')?.addEventListener('click', () => {
      this.pop.hidden = true;
    });
    this.pop.querySelector('#fg-hide-btn')?.addEventListener('click', () => {
      this.setVisible(false);
      this.pop.hidden = true;
      this.toast?.('Fear & Greed Index hidden. Re-enable anytime in Settings ⚙.');
    });
  }

  togglePopover() {
    if (!this.pop.hidden) {
      this.pop.hidden = true;
      return;
    }
    this.renderPopover();
    this.pop.hidden = false;
    const r = this.btn.getBoundingClientRect();
    this.pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 336))}px`;
    this.pop.style.top = `${r.bottom + 6}px`;
  }

  setVisible(on) {
    this.visible = !!on;
    store.set(FEAR_GREED_VISIBLE_KEY, this.visible);
    this.render();
    this.onVisibilityChange?.(this.visible);
  }

  scoreForUtc(utcSec) {
    if (!this.data) return null;
    if (!utcSec || !this.data.historical?.length) {
      return { score: this.data.score, rating: this.data.rating, isReplay: false };
    }
    const targetDay = Math.floor(utcSec / 86400) * 86400;
    const hist = this.data.historical;
    let lo = 0, hi = hist.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const pDay = Math.floor(hist[mid].t / 86400) * 86400;
      if (pDay <= targetDay) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const point = ans >= 0 ? hist[ans] : hist[0];
    const d = new Date(point.t * 1000);
    const dateStr = d.toISOString().slice(0, 10);
    return { score: point.score, rating: point.rating, dateStr, isReplay: true };
  }

  sync(replayClock = null) {
    this.activeReplayClock = replayClock;
    this.render();
  }

  render() {
    if (!this.btn) return;
    this.btn.hidden = !this.visible;
    if (!this.visible || !this.data) return;

    const current = this.scoreForUtc(this.activeReplayClock);
    if (!current) return;

    const score = Math.round(current.score);
    const ratingCls = `fg-${current.rating}`;
    this.btn.className = `tb-btn fg-btn ${ratingCls}${current.isReplay ? ' is-replay' : ''}`;
    this.btn.querySelector('.fg-score').textContent = score;
    this.btn.querySelector('.fg-rating').textContent = fgRatingLabel(current.rating);
    this.btn.title = current.isReplay
      ? `CNN Fear & Greed Index: ${score} (${fgRatingLabel(current.rating)}) · Replay Date: ${current.dateStr}`
      : `CNN Fear & Greed Index: ${score} (${fgRatingLabel(current.rating)})`;
  }

  renderPopover() {
    if (!this.data || !this.pop) return;
    const cur = this.scoreForUtc(this.activeReplayClock);
    const score = cur ? Math.round(cur.score) : '—';
    const ratingLabel = cur ? fgRatingLabel(cur.rating) : '—';

    this.pop.querySelector('.fg-pop-score').textContent = score;
    this.pop.querySelector('.fg-pop-rating').textContent = ratingLabel;
    this.pop.querySelector('.fg-pop-score-box').className = `fg-pop-score-box fg-${cur?.rating || 'neutral'}`;

    this.pop.querySelector('.fg-prev-close').textContent = this.data.previousClose ?? '—';
    this.pop.querySelector('.fg-prev-1w').textContent = this.data.previous1Week ?? '—';
    this.pop.querySelector('.fg-prev-1m').textContent = this.data.previous1Month ?? '—';
    this.pop.querySelector('.fg-prev-1y').textContent = this.data.previous1Year ?? '—';

    const note = this.pop.querySelector('.fg-replay-note');
    if (note) {
      note.hidden = !cur?.isReplay;
      if (cur?.isReplay) note.textContent = `Historical sentiment score for replay date (${cur.dateStr}).`;
    }
    this.renderTrendChart();
  }

  renderTrendChart() {
    if (!this.pop || !this.data?.historical?.length) return;
    const body = this.pop.querySelector('.fg-pop-body');
    if (!body) return;

    let wrap = this.pop.querySelector('.fg-trend-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'fg-trend-wrap';
      wrap.style.cssText = 'margin: 10px 0; padding-top: 8px; border-top: 1px solid var(--border, #26262B);';
      wrap.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
          <span class="fg-trend-hover" style="font-size:11px; color:var(--muted, #8D898B);">Past Index Trend</span>
          <div class="fg-trend-ranges" style="display:flex; gap:3px;">
            ${['1M', '3M', '6M', '1Y'].map((r) => `<button type="button" data-fg-range="${r}" style="font-size:10.5px; padding:1px 5px; border-radius:4px; border:1px solid transparent; cursor:pointer;">${r}</button>`).join('')}
          </div>
        </div>
        <div class="fg-trend-svg-host" style="position:relative; width:100%; height:112px;"></div>
      `;
      wrap.querySelector('.fg-trend-ranges').addEventListener('click', (e) => {
        const b = e.target.closest('[data-fg-range]');
        if (!b) return;
        this.trendRange = b.dataset.fgRange;
        this.renderTrendChart();
      });
      const details = body.querySelector('.fg-pop-details');
      body.insertBefore(wrap, details || body.firstChild);
    }

    // Highlight active range button
    wrap.querySelectorAll('[data-fg-range]').forEach((b) => {
      const on = b.dataset.fgRange === this.trendRange;
      b.style.background = on ? 'var(--panel-2, #25242A)' : 'transparent';
      b.style.borderColor = on ? 'var(--border, #383842)' : 'transparent';
      b.style.color = on ? 'var(--text-strong, #EFEDED)' : 'var(--muted, #8D898B)';
      b.style.fontWeight = on ? '600' : '400';
    });

    // Filter historical points (respecting Bar Replay clock if active)
    const hist = this.data.historical;
    const cutoff = this.activeReplayClock || hist[hist.length - 1].t;
    const daysMap = { '1M': 30, '3M': 90, '6M': 180, '1Y': 365 };
    const startT = cutoff - (daysMap[this.trendRange] || 90) * 86400;
    const pts = hist.filter((p) => p.t <= cutoff && p.t >= startT && Number.isFinite(p.score));

    const host = wrap.querySelector('.fg-trend-svg-host');
    const hoverLbl = wrap.querySelector('.fg-trend-hover');
    if (pts.length < 2) {
      host.innerHTML = '<div style="font-size:11px; color:var(--muted); padding:28px 0; text-align:center;">Not enough history for range</div>';
      return;
    }

    const W = 286, H = 110, padL = 22, padR = 6, padT = 8, padB = 18;
    const cw = W - padL - padR, ch = H - padT - padB;
    const t0 = pts[0].t, t1 = pts[pts.length - 1].t, span = Math.max(1, t1 - t0);
    const xOf = (t) => padL + ((t - t0) / span) * cw;
    const yOf = (s) => padT + (1 - Math.max(0, Math.min(100, s)) / 100) * ch;

    const last = pts[pts.length - 1];
    const colorOf = (rating) => ({
      'extreme-fear': '#ef5350',
      'fear': '#f97316',
      'neutral': '#eab308',
      'greed': '#26a69a',
      'extreme-greed': '#22c55e',
    }[rating] || '#4FA3F7');
    const stroke = colorOf(last.rating);

    const coords = pts.map((p) => [xOf(p.t), yOf(p.score)]);
    const linePath = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const areaPath = `${linePath} L${coords[coords.length - 1][0].toFixed(1)},${(padT + ch).toFixed(1)} L${coords[0][0].toFixed(1)},${(padT + ch).toFixed(1)} Z`;

    const fmtDate = (t) => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const midPt = pts[Math.floor(pts.length / 2)];

    host.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="100%" style="display:block; overflow:visible;">
        <defs>
          <linearGradient id="fgAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${stroke}" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="${stroke}" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${[25, 50, 75].map((lvl) => {
          const y = yOf(lvl).toFixed(1);
          return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.09)" stroke-dasharray="2 2"/>
            <text x="${padL - 4}" y="${Number(y) + 3}" fill="#787b86" font-size="9" text-anchor="end">${lvl}</text>`;
        }).join('')}
        <path d="${areaPath}" fill="url(#fgAreaGrad)"/>
        <path d="${linePath}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
        <circle class="fg-dot-cur" cx="${coords[coords.length - 1][0].toFixed(1)}" cy="${coords[coords.length - 1][1].toFixed(1)}" r="2.8" fill="${stroke}"/>
        <line class="fg-xh" x1="0" y1="${padT}" x2="0" y2="${padT + ch}" stroke="rgba(255,255,255,0.35)" stroke-dasharray="2 2" style="display:none;"/>
        <circle class="fg-xh-dot" cx="0" cy="0" r="3.2" fill="${stroke}" stroke="#0F0F11" stroke-width="1.2" style="display:none;"/>
        <text x="${padL}" y="${H - 3}" fill="#787b86" font-size="9" text-anchor="start">${fmtDate(pts[0].t)}</text>
        <text x="${xOf(midPt.t).toFixed(1)}" y="${H - 3}" fill="#787b86" font-size="9" text-anchor="middle">${fmtDate(midPt.t)}</text>
        <text x="${W - padR}" y="${H - 3}" fill="#787b86" font-size="9" text-anchor="end">${fmtDate(last.t)}</text>
        <rect class="fg-hit" x="${padL}" y="${padT}" width="${cw}" height="${ch}" fill="transparent" style="cursor:crosshair;"/>
      </svg>
    `;

    const svg = host.querySelector('svg');
    const hit = svg.querySelector('.fg-hit');
    const xh = svg.querySelector('.fg-xh');
    const xhDot = svg.querySelector('.fg-xh-dot');

    hit.addEventListener('mousemove', (e) => {
      const r = svg.getBoundingClientRect();
      const mx = ((e.clientX - r.left) / r.width) * W;
      const targetT = t0 + Math.max(0, Math.min(1, (mx - padL) / cw)) * span;
      let best = 0, bestD = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const d = Math.abs(pts[i].t - targetT);
        if (d < bestD) { bestD = d; best = i; }
      }
      const p = pts[best];
      const [px, py] = coords[best];
      const c = colorOf(p.rating);
      xh.setAttribute('x1', px.toFixed(1));
      xh.setAttribute('x2', px.toFixed(1));
      xh.style.display = '';
      xhDot.setAttribute('cx', px.toFixed(1));
      xhDot.setAttribute('cy', py.toFixed(1));
      xhDot.setAttribute('fill', c);
      xhDot.style.display = '';
      hoverLbl.innerHTML = `<b style="color:${c}">${Math.round(p.score)}</b> · ${fgRatingLabel(p.rating)} <span style="opacity:0.7">(${fmtDate(p.t)})</span>`;
    });

    hit.addEventListener('mouseleave', () => {
      xh.style.display = 'none';
      xhDot.style.display = 'none';
      hoverLbl.textContent = 'Past Index Trend';
    });
  }
}
