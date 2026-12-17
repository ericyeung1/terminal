// Unified bottom dock coordinator for workspace tool panels (#editor, #tester,
// #screener, #smart-money, #heatmap, #news, #options, #trading, #replay-report).
// Keeps charts readable when 2+ panels are open by providing a single resizable
// bottom dock with automatic side-by-side Split view (desktop, 2 panels) and
// Tabs view (3+ panels, narrower viewports, or user preference), without altering
// any individual panel's hidden/isOpen lifecycle.

import { store } from './util.js';

const PANEL_META = {
  editor: { label: 'Script editor', closeId: 'ed-close' },
  tester: { label: 'Strategy tester', closeId: 'st-close' },
  trading: { label: 'Paper trading', closeId: 'tr-close' },
  screener: { label: 'Screener', closeId: 'sc-close' },
  'smart-money': { label: 'Smart Money', closeId: 'sm-close' },
  heatmap: { label: 'Heatmap', closeId: 'hm-close' },
  news: { label: 'News', closeId: 'nw-close' },
  options: { label: 'Options', closeId: 'op-close' },
  'replay-report': { label: 'Replay reports', closeId: 'rp-rep-close' },
};

const SPLIT_MIN_VIEWPORT = 1024;
const MIN_DOCK_H = 180;
const MIN_CHART_H = 160;
const DEFAULT_DOCK_H = 340;
const DEFAULT_SPLIT_PCT = 50;
const MIN_SPLIT_PCT = 28;
const MAX_SPLIT_PCT = 72;

const SPLIT_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
  '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
  '<line x1="8" y1="2.5" x2="8" y2="13.5" stroke="currentColor" stroke-width="1.4"/>' +
  '</svg>';

const TABS_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
  '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
  '<line x1="1.5" y1="6" x2="14.5" y2="6" stroke="currentColor" stroke-width="1.3"/>' +
  '<line x1="6.5" y1="2.5" x2="6.5" y2="6" stroke="currentColor" stroke-width="1.3"/>' +
  '</svg>';

function isMobileOverlayViewport() {
  if (window.innerWidth <= 640) return true;
  if (window.innerWidth <= 820 && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
    return true;
  }
  return false;
}

export class WorkspaceDock {
  constructor() {
    this.el = document.getElementById('workspace-dock');
    if (!this.el) return;
    this.workspace = this.el.closest('.workspace');
    this.resizeHandle = this.el.querySelector('.ws-dock-resize');
    this.bar = this.el.querySelector('.ws-dock-bar');
    this.tabsEl = this.el.querySelector('.ws-dock-tabs');
    this.panesEl = this.el.querySelector('.ws-dock-panes');
    this.splitterEl = this.el.querySelector('.ws-dock-splitter');
    this.modeBtn = document.getElementById('ws-dock-mode');
    this.swapBtn = document.getElementById('ws-dock-swap');
    this.closeAllBtn = document.getElementById('ws-dock-close-all');

    this.panels = new Map();
    this.panesEl.querySelectorAll(':scope > section.editor[id]').forEach((sec) => {
      this.panels.set(sec.id, sec);
    });

    this.openOrder = [];
    this.activeId = null;
    this.leftId = null;
    this.rightId = null;
    this._effectiveMode = 'single'; // 'single' | 'split' | 'tabs'
    this._rafResize = 0;

    const savedMode = store.get('wsDockMode', 'auto');
    this.mode = (savedMode === 'split' || savedMode === 'tabs' || savedMode === 'auto') ? savedMode : 'auto';
    this.height = Number(store.get('wsDockHeight', DEFAULT_DOCK_H)) || DEFAULT_DOCK_H;
    this.splitPct = Number(store.get('wsDockSplit', DEFAULT_SPLIT_PCT)) || DEFAULT_SPLIT_PCT;
    this.splitPct = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, this.splitPct));

    this._bindEvents();
    this._observePanels();
    this._syncFromDom(false);
  }

  _panelLabel(id) {
    const sec = this.panels.get(id);
    const titleEl = sec?.querySelector('.ed-bar .ed-title');
    const txt = titleEl?.textContent?.trim();
    if (txt) return txt;
    return PANEL_META[id]?.label || id;
  }

  _closePanel(id) {
    const meta = PANEL_META[id];
    const btn = meta?.closeId ? document.getElementById(meta.closeId) : null;
    if (btn) {
      btn.click();
      return;
    }
    const sec = this.panels.get(id);
    if (sec) sec.hidden = true;
  }

  _bindEvents() {
    this.tabsEl?.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('button[data-dock-close]');
      if (closeBtn) {
        e.stopPropagation();
        this._closePanel(closeBtn.dataset.dockClose);
        return;
      }
      const tab = e.target.closest('[data-dock-tab]');
      if (!tab) return;
      this.focus(tab.dataset.dockTab);
    });

    // Clicking anywhere inside a split pane focuses its tab
    this.panesEl?.addEventListener('pointerdown', (e) => {
      const sec = e.target.closest('section.editor[id]');
      if (!sec || !this.panels.has(sec.id)) return;
      if (this.activeId !== sec.id && this.openOrder.includes(sec.id)) {
        this.activeId = sec.id;
        this._applyLayout(false);
      }
    }, true);

    this.modeBtn?.addEventListener('click', () => {
      if (this.openOrder.length < 2) return;
      this.mode = this._effectiveMode === 'split' ? 'tabs' : 'split';
      store.set('wsDockMode', this.mode);
      this._applyLayout(true);
    });

    this.swapBtn?.addEventListener('click', () => {
      if (this._effectiveMode !== 'split' || !this.leftId || !this.rightId) return;
      const tmp = this.leftId;
      this.leftId = this.rightId;
      this.rightId = tmp;
      this._applyLayout(true);
    });

    this.closeAllBtn?.addEventListener('click', () => {
      [...this.openOrder].forEach((id) => this._closePanel(id));
    });

    this._bindVerticalResize();
    this._bindHorizontalSplit();

    window.addEventListener('resize', () => {
      if (!this.openOrder.length) return;
      this._applyHeight();
      const nextMode = this._resolveEffectiveMode();
      if (nextMode !== this._effectiveMode) {
        this._applyLayout(false);
        this._scheduleWindowResize();
      }
    });
  }

  _bindVerticalResize() {
    if (!this.resizeHandle) return;
    this.resizeHandle.addEventListener('pointerdown', (e) => {
      if (isMobileOverlayViewport()) return;
      e.preventDefault();
      this.resizeHandle.setPointerCapture(e.pointerId);
      document.body.style.userSelect = 'none';
      const move = (ev) => {
        const wsRect = this.workspace?.getBoundingClientRect();
        const bottom = wsRect ? wsRect.bottom : window.innerHeight - 28;
        this.setHeight(bottom - ev.clientY, false);
        this._scheduleWindowResize();
      };
      const up = () => {
        document.body.style.userSelect = '';
        store.set('wsDockHeight', Math.round(this.height));
        this.resizeHandle.removeEventListener('pointermove', move);
        this.resizeHandle.removeEventListener('pointerup', up);
        this.resizeHandle.removeEventListener('pointercancel', up);
        window.dispatchEvent(new Event('resize'));
      };
      this.resizeHandle.addEventListener('pointermove', move);
      this.resizeHandle.addEventListener('pointerup', up);
      this.resizeHandle.addEventListener('pointercancel', up);
    });
  }

  _bindHorizontalSplit() {
    if (!this.splitterEl) return;
    this.splitterEl.addEventListener('pointerdown', (e) => {
      if (this._effectiveMode !== 'split') return;
      e.preventDefault();
      this.splitterEl.setPointerCapture(e.pointerId);
      document.body.style.userSelect = 'none';
      this.splitterEl.classList.add('dragging');
      const move = (ev) => {
        const rect = this.panesEl.getBoundingClientRect();
        if (!rect.width) return;
        const pct = ((ev.clientX - rect.left) / rect.width) * 100;
        this.splitPct = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, pct));
        this.panesEl.style.setProperty('--dock-split', `${this.splitPct.toFixed(2)}%`);
        this._scheduleWindowResize();
      };
      const up = () => {
        document.body.style.userSelect = '';
        this.splitterEl.classList.remove('dragging');
        store.set('wsDockSplit', Math.round(this.splitPct));
        this.splitterEl.removeEventListener('pointermove', move);
        this.splitterEl.removeEventListener('pointerup', up);
        this.splitterEl.removeEventListener('pointercancel', up);
        window.dispatchEvent(new Event('resize'));
      };
      this.splitterEl.addEventListener('pointermove', move);
      this.splitterEl.addEventListener('pointerup', up);
      this.splitterEl.addEventListener('pointercancel', up);
    });

    // Double-click splitter to reset to 50/50
    this.splitterEl.addEventListener('dblclick', () => {
      this.splitPct = DEFAULT_SPLIT_PCT;
      store.set('wsDockSplit', DEFAULT_SPLIT_PCT);
      this.panesEl.style.setProperty('--dock-split', `${DEFAULT_SPLIT_PCT}%`);
      window.dispatchEvent(new Event('resize'));
    });
  }

  _observePanels() {
    if (!window.MutationObserver) return;
    const obs = new MutationObserver(() => this._syncFromDom(true));
    this.panels.forEach((sec) => {
      obs.observe(sec, { attributes: true, attributeFilter: ['hidden'] });
    });
  }

  _syncFromDom(notifyResize) {
    const currentlyOpen = [];
    this.panels.forEach((sec, id) => {
      if (!sec.hidden) currentlyOpen.push(id);
    });

    const prevSet = new Set(this.openOrder);
    const currSet = new Set(currentlyOpen);
    const newlyOpened = currentlyOpen.filter((id) => !prevSet.has(id));

    // Preserve opening order; drop closed panels; append newly opened panels.
    this.openOrder = this.openOrder.filter((id) => currSet.has(id));
    newlyOpened.forEach((id) => this.openOrder.push(id));

    if (!this.openOrder.length) {
      this.activeId = null;
      this.leftId = null;
      this.rightId = null;
      this._applyLayout(notifyResize);
      return;
    }

    if (newlyOpened.length) {
      const latest = newlyOpened[newlyOpened.length - 1];
      const prevActive = this.activeId && currSet.has(this.activeId) ? this.activeId : null;
      this.activeId = latest;

      if (this.openOrder.length === 2) {
        // Keep the existing panel on the left, newly opened panel on the right
        // (e.g., open Script editor -> open Strategy tester => Editor | Tester).
        const other = this.openOrder.find((id) => id !== latest);
        this.leftId = other;
        this.rightId = latest;
      } else if (this.openOrder.length > 2) {
        if (prevActive && prevActive !== latest) {
          this.leftId = prevActive;
          this.rightId = latest;
        } else {
          this.leftId = this.openOrder[0];
          this.rightId = latest;
        }
      } else {
        this.leftId = latest;
        this.rightId = null;
      }
    } else {
      // One or more panels closed; repair active/left/right pointers.
      if (!this.activeId || !currSet.has(this.activeId)) {
        this.activeId = this.openOrder[this.openOrder.length - 1];
      }
      if (this.openOrder.length === 1) {
        this.leftId = this.openOrder[0];
        this.rightId = null;
      } else {
        if (!this.leftId || !currSet.has(this.leftId)) {
          this.leftId = this.openOrder.find((id) => id !== this.rightId) || this.openOrder[0];
        }
        if (!this.rightId || !currSet.has(this.rightId) || this.rightId === this.leftId) {
          this.rightId = this.openOrder.find((id) => id !== this.leftId) || null;
        }
      }
    }

    this._applyLayout(notifyResize);
  }

  _canSplit() {
    return window.innerWidth >= SPLIT_MIN_VIEWPORT && !isMobileOverlayViewport() && this.openOrder.length >= 2;
  }

  _resolveEffectiveMode() {
    if (this.openOrder.length <= 1) return 'single';
    if (!this._canSplit()) return 'tabs';
    if (this.mode === 'split') return 'split';
    if (this.mode === 'tabs') return 'tabs';
    // 'auto': side-by-side when 2 panels are open on desktop; tabs when 3+ are open.
    return this.openOrder.length === 2 ? 'split' : 'tabs';
  }

  _maxDockHeight() {
    const wsH = this.workspace?.clientHeight || (window.innerHeight - 80);
    const byChart = wsH - MIN_CHART_H;
    const byRatio = Math.floor(wsH * 0.68);
    return Math.max(MIN_DOCK_H, Math.min(byChart, byRatio));
  }

  setHeight(px, persist = true) {
    const maxH = this._maxDockHeight();
    const clamped = Math.max(MIN_DOCK_H, Math.min(maxH, Math.round(px)));
    this.height = clamped;
    if (persist) store.set('wsDockHeight', clamped);
    this._applyHeight();
  }

  _applyHeight() {
    if (!this.el || !this.openOrder.length) return;
    if (isMobileOverlayViewport()) {
      this.el.style.height = '';
      return;
    }
    const maxH = this._maxDockHeight();
    const h = Math.max(MIN_DOCK_H, Math.min(maxH, Math.round(this.height)));
    this.el.style.height = `${h}px`;
  }

  _scheduleWindowResize() {
    if (this._rafResize) return;
    this._rafResize = requestAnimationFrame(() => {
      this._rafResize = 0;
      window.dispatchEvent(new Event('resize'));
    });
  }

  _applyLayout(notifyResize) {
    if (!this.el) return;
    const count = this.openOrder.length;
    this.el.hidden = count === 0;
    document.body.classList.toggle('dock-open', count > 0);
    document.body.classList.toggle('dock-multi', count > 1);

    if (count === 0) {
      this.el.classList.remove('dock-single', 'dock-tabs', 'dock-split');
      this.el.style.height = '';
      this.panels.forEach((sec) => {
        sec.classList.remove('dock-active', 'dock-visible', 'dock-left', 'dock-right');
      });
      if (notifyResize) this._scheduleWindowResize();
      return;
    }

    const eff = this._resolveEffectiveMode();
    this._effectiveMode = eff;

    this.el.classList.toggle('dock-single', eff === 'single');
    this.el.classList.toggle('dock-tabs', eff === 'tabs');
    this.el.classList.toggle('dock-split', eff === 'split');

    // Ensure valid left/right pair for split mode
    if (eff === 'split') {
      if (!this.leftId || !this.openOrder.includes(this.leftId)) {
        this.leftId = this.openOrder[0];
      }
      if (!this.rightId || !this.openOrder.includes(this.rightId) || this.rightId === this.leftId) {
        this.rightId = this.openOrder.find((id) => id !== this.leftId) || null;
      }
      // Make sure activeId is one of the two visible panes
      if (this.activeId !== this.leftId && this.activeId !== this.rightId) {
        this.rightId = this.activeId;
      }
    }

    this.panesEl.style.setProperty('--dock-split', `${this.splitPct.toFixed(2)}%`);
    if (this.splitterEl) this.splitterEl.hidden = eff !== 'split';

    this.panels.forEach((sec, id) => {
      const isOpen = !sec.hidden;
      const isActive = isOpen && id === this.activeId;
      const isLeft = eff === 'split' && isOpen && id === this.leftId;
      const isRight = eff === 'split' && isOpen && id === this.rightId;
      const isVisible = isOpen && (eff === 'single' || (eff === 'split' ? (isLeft || isRight) : isActive));

      sec.classList.toggle('dock-active', isActive);
      sec.classList.toggle('dock-visible', isVisible);
      sec.classList.toggle('dock-left', isLeft);
      sec.classList.toggle('dock-right', isRight);
    });

    if (this.bar) this.bar.hidden = count < 2;
    this._renderBar();
    this._applyHeight();
    if (notifyResize) this._scheduleWindowResize();
  }

  _renderBar() {
    if (!this.tabsEl || this.openOrder.length < 2) return;
    const eff = this._effectiveMode;

    const frag = document.createDocumentFragment();
    this.openOrder.forEach((id) => {
      const isActive = id === this.activeId;
      const isVisible = eff === 'split' ? (id === this.leftId || id === this.rightId) : isActive;
      const sideBadge = eff === 'split'
        ? (id === this.leftId ? 'L' : id === this.rightId ? 'R' : '')
        : '';

      const tab = document.createElement('div');
      tab.className = 'ws-dock-tab' + (isActive ? ' active' : '') + (isVisible ? ' visible' : '');
      tab.dataset.dockTab = id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(isActive));
      tab.tabIndex = isActive ? 0 : -1;

      if (sideBadge) {
        const badge = document.createElement('span');
        badge.className = 'ws-dock-side';
        badge.textContent = sideBadge;
        badge.title = sideBadge === 'L' ? 'Left split pane' : 'Right split pane';
        tab.appendChild(badge);
      }

      const label = document.createElement('span');
      label.className = 'ws-dock-tab-lbl';
      label.textContent = this._panelLabel(id);
      tab.appendChild(label);

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'ws-dock-tab-x';
      close.dataset.dockClose = id;
      close.title = `Close ${this._panelLabel(id)}`;
      close.setAttribute('aria-label', `Close ${this._panelLabel(id)}`);
      close.textContent = '×';
      tab.appendChild(close);

      frag.appendChild(tab);
    });
    this.tabsEl.replaceChildren(frag);

    const canSplit = this._canSplit();
    if (this.modeBtn) {
      this.modeBtn.hidden = !canSplit;
      if (canSplit) {
        const inSplit = eff === 'split';
        this.modeBtn.innerHTML = (inSplit ? TABS_ICON : SPLIT_ICON) +
          `<span>${inSplit ? 'Tabs' : 'Split'}</span>`;
        this.modeBtn.title = inSplit
          ? 'Switch to single-panel tabbed view'
          : 'Show two panels side-by-side';
        this.modeBtn.classList.toggle('on', inSplit);
      }
    }
    if (this.swapBtn) {
      this.swapBtn.hidden = eff !== 'split';
    }
  }

  isVisible(id) {
    if (!this.openOrder.includes(id)) return false;
    if (this._effectiveMode === 'single') return true;
    if (this._effectiveMode === 'split') return id === this.leftId || id === this.rightId;
    return id === this.activeId;
  }

  focus(id) {
    if (!this.openOrder.includes(id)) return;
    if (this._effectiveMode === 'split') {
      if (id !== this.leftId && id !== this.rightId) {
        // Keep the currently active pane on the left and put the selected tab on the right
        if (this.activeId && this.activeId !== id && this.openOrder.includes(this.activeId)) {
          this.leftId = this.activeId;
        }
        this.rightId = id;
      }
    }
    this.activeId = id;
    this._applyLayout(true);
  }

  // Smart topbar toggle: if a panel is already open in the background (e.g. an
  // inactive tab), bring it to focus instead of unexpectedly closing it.
  togglePanel(id, panel) {
    if (!panel) return;
    if (panel.isOpen && !this.isVisible(id)) {
      this.focus(id);
      return;
    }
    panel.toggle();
  }
}
