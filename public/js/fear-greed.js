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
    this.pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 280))}px`;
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
  }
}
