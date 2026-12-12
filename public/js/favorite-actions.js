// Favorite chart actions and market tools: ordered button ids persisted in localStorage,
// shared across desktop top bar, overflow "⋯" menu, Tools dropdown, and mobile bottom dock.

import { store } from './util.js';

export const FAVORITE_ACTIONS_KEY = 'favoriteActions';

/** Market tools that normally live inside the desktop Tools ▾ menu (and mobile More sheet). */
export const TOOLS_MENU_ACTION_IDS = Object.freeze([
  'sc-btn',
  'sm-btn',
  'hm-btn',
  'nw-btn',
  'op-btn',
  'st-btn',
  'rp-top-reports',
]);

/** All chart actions and market tools that a user can star/pin onto the bar. */
export const PINNABLE_ACTION_IDS = Object.freeze([
  // Market tools
  ...TOOLS_MENU_ACTION_IDS,
  // Chart actions & top bar controls
  'compare-btn',
  'alert-btn',
  'rp-btn',
  'tr-btn',
  'tools-btn',
  'ed-btn',
  'ind-btn',
  'undo-btn',
  'redo-btn',
  'goto-btn',
  'log-btn',
  'ext-btn',
  'layout-btn',
  'shot-btn',
  'fg-btn',
  'settings-btn',
  'appearance-btn',
  'theme-btn',
  'ai-btn',
  'pop-btn',
  'wl-btn',
]);

const PINNABLE_SET = new Set(PINNABLE_ACTION_IDS);
export const TOOLS_MENU_ACTION_SET = new Set(TOOLS_MENU_ACTION_IDS);

/** Keeps only valid pinnable action ids, preserving saved order without duplicates. */
export function cleanFavoriteActions(value) {
  return [...new Set((Array.isArray(value) ? value : []).filter((id) => (
    typeof id === 'string' && PINNABLE_SET.has(id)
  )))];
}

/**
 * Orders topbar overflow candidates so non-favorite actions move into the "⋯" menu first,
 * keeping starred favorites visible on the bar as long as width allows.
 */
export function orderOverflowIds(overflowIds, favoriteIds) {
  const favSet = new Set(cleanFavoriteActions(favoriteIds));
  const normal = [];
  const pinned = [];
  for (const id of overflowIds) {
    if (favSet.has(id)) pinned.push(id);
    else normal.push(id);
  }
  return [...normal, ...pinned];
}

export class FavoriteActionsState {
  constructor({ storage = store, events = globalThis.window } = {}) {
    this.storage = storage;
    this.events = events;
    this.listeners = new Set();
    this.actions = cleanFavoriteActions(storage.get(FAVORITE_ACTIONS_KEY, []));
    this.onStorage = (e) => {
      if (e.key === null || e.key === `wickline.${FAVORITE_ACTIONS_KEY}`) {
        this.actions = cleanFavoriteActions(storage.get(FAVORITE_ACTIONS_KEY, []));
        this.notify();
      }
    };
    events?.addEventListener('storage', this.onStorage);
  }

  has(id) {
    return this.actions.includes(id);
  }

  list() {
    return [...this.actions];
  }

  toggle(id) {
    if (!PINNABLE_SET.has(id)) return false;
    const current = cleanFavoriteActions(this.storage.get(FAVORITE_ACTIONS_KEY, this.actions));
    const added = !current.includes(id);
    this.actions = added ? [...current, id] : current.filter((x) => x !== id);
    this.storage.set(FAVORITE_ACTIONS_KEY, this.actions);
    this.notify();
    return added;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify() {
    for (const fn of this.listeners) fn(this.actions);
  }

  destroy() {
    this.events?.removeEventListener('storage', this.onStorage);
    this.listeners.clear();
  }
}
