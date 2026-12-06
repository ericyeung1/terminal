// Custom dark/light TradingView-style Date & Time Picker for #goto-pop
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const PRESETS = [
  { id: '1D', label: '1D', days: 1 },
  { id: '1W', label: '1W', days: 7 },
  { id: '1M', label: '1M', days: 30 },
  { id: '3M', label: '3M', days: 90 },
  { id: '6M', label: '6M', days: 180 },
  { id: 'YTD', label: 'YTD', ytd: true },
  { id: '1Y', label: '1Y', days: 365 },
];

const pad = (n) => String(n).padStart(2, '0');

export function mountDatePicker(pop, { onGo, onClose }) {
  let sel = new Date();
  let viewY = sel.getUTCFullYear();
  let viewM = sel.getUTCMonth();

  pop.removeAttribute('style');
  pop.classList.add('dp-pop');
  pop.innerHTML = `
    <div class="dp-presets">
      ${PRESETS.map((p) => `<button type="button" class="dp-preset" data-dp-preset="${p.id}">${p.label}</button>`).join('')}
    </div>
    <div class="dp-nav">
      <button type="button" class="dp-nav-btn" data-dp-nav="-1" aria-label="Previous month">‹</button>
      <div class="dp-ym">
        <span class="dp-month"></span>
        <select class="dp-year" aria-label="Year"></select>
      </div>
      <button type="button" class="dp-nav-btn" data-dp-nav="1" aria-label="Next month">›</button>
    </div>
    <div class="dp-dow">${DAYS.map((d) => `<span>${d}</span>`).join('')}</div>
    <div class="dp-grid"></div>
    <div class="dp-foot">
      <div class="dp-time">
        <span class="dp-time-lbl">Time</span>
        <input type="number" class="dp-hh" min="0" max="23" aria-label="Hour">
        <span>:</span>
        <input type="number" class="dp-mm" min="0" max="59" aria-label="Minute">
      </div>
      <button type="button" class="btn-primary dp-go">Go</button>
    </div>
  `;

  const monthEl = pop.querySelector('.dp-month');
  const yearEl = pop.querySelector('.dp-year');
  const gridEl = pop.querySelector('.dp-grid');
  const hhEl = pop.querySelector('.dp-hh');
  const mmEl = pop.querySelector('.dp-mm');

  const curYear = new Date().getUTCFullYear();
  for (let y = curYear + 1; y >= 1995; y--) {
    const opt = document.createElement('option');
    opt.value = String(y);
    opt.textContent = String(y);
    yearEl.appendChild(opt);
  }

  function toValue() {
    const h = Math.max(0, Math.min(23, Number(hhEl.value) || 0));
    const m = Math.max(0, Math.min(59, Number(mmEl.value) || 0));
    return `${sel.getUTCFullYear()}-${pad(sel.getUTCMonth() + 1)}-${pad(sel.getUTCDate())}T${pad(h)}:${pad(m)}`;
  }

  function render() {
    monthEl.textContent = MONTHS[viewM];
    yearEl.value = String(viewY);
    hhEl.value = pad(sel.getUTCHours());
    mmEl.value = pad(sel.getUTCMinutes());

    const firstDow = new Date(Date.UTC(viewY, viewM, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(viewY, viewM + 1, 0)).getUTCDate();
    const prevDays = new Date(Date.UTC(viewY, viewM, 0)).getUTCDate();

    const now = new Date();
    const tY = now.getUTCFullYear(), tM = now.getUTCMonth(), tD = now.getUTCDate();
    const sY = sel.getUTCFullYear(), sM = sel.getUTCMonth(), sD = sel.getUTCDate();

    let html = '';
    for (let i = firstDow - 1; i >= 0; i--) {
      html += `<button type="button" class="dp-day out" data-dp-y="${viewM === 0 ? viewY - 1 : viewY}" data-dp-m="${(viewM + 11) % 12}" data-dp-d="${prevDays - i}">${prevDays - i}</button>`;
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const isToday = viewY === tY && viewM === tM && d === tD;
      const isSel = viewY === sY && viewM === sM && d === sD;
      html += `<button type="button" class="dp-day${isToday ? ' today' : ''}${isSel ? ' sel' : ''}" data-dp-y="${viewY}" data-dp-m="${viewM}" data-dp-d="${d}">${d}</button>`;
    }
    const total = firstDow + daysInMonth;
    const rem = (7 - (total % 7)) % 7;
    for (let d = 1; d <= rem; d++) {
      html += `<button type="button" class="dp-day out" data-dp-y="${viewM === 11 ? viewY + 1 : viewY}" data-dp-m="${(viewM + 1) % 12}" data-dp-d="${d}">${d}</button>`;
    }
    gridEl.innerHTML = html;
  }

  function submit() {
    onGo(toValue());
  }

  pop.addEventListener('click', (e) => {
    const presetBtn = e.target.closest('[data-dp-preset]');
    if (presetBtn) {
      const p = PRESETS.find((x) => x.id === presetBtn.dataset.dpPreset);
      if (!p) return;
      const now = new Date();
      const target = p.ytd
        ? new Date(Date.UTC(now.getUTCFullYear(), 0, 1, 9, 30))
        : new Date(now.getTime() - p.days * 86400 * 1000);
      sel = target;
      viewY = sel.getUTCFullYear();
      viewM = sel.getUTCMonth();
      render();
      submit();
      return;
    }

    const navBtn = e.target.closest('[data-dp-nav]');
    if (navBtn) {
      const delta = Number(navBtn.dataset.dpNav);
      const next = new Date(Date.UTC(viewY, viewM + delta, 1));
      viewY = next.getUTCFullYear();
      viewM = next.getUTCMonth();
      render();
      return;
    }

    const dayBtn = e.target.closest('.dp-day');
    if (dayBtn) {
      const y = Number(dayBtn.dataset.dpY);
      const m = Number(dayBtn.dataset.dpM);
      const d = Number(dayBtn.dataset.dpD);
      sel = new Date(Date.UTC(y, m, d, Number(hhEl.value) || 0, Number(mmEl.value) || 0));
      viewY = y;
      viewM = m;
      render();
      return;
    }

    if (e.target.closest('.dp-go')) {
      submit();
    }
  });

  gridEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('.dp-day')) submit();
  });

  yearEl.addEventListener('change', () => {
    viewY = Number(yearEl.value);
    render();
  });

  pop.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') onClose?.();
  });

  render();

  return {
    setDate(d) {
      if (d instanceof Date && Number.isFinite(d.getTime())) {
        sel = new Date(d.getTime());
        viewY = sel.getUTCFullYear();
        viewM = sel.getUTCMonth();
        render();
      }
    },
    focus() {
      hhEl.focus();
    },
  };
}
