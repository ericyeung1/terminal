// Interface style ('obsidian' institutional research shell vs 'classic' fallback terminal),
// collapsible sidebar state, and URL/storage theme bootstrap helpers.

export const UI_STYLES = Object.freeze(['obsidian', 'classic']);
export const DEFAULT_UI_STYLE = 'obsidian';
export const UI_STYLE_KEY = 'uiStyle';
export const SIDEBAR_COLLAPSED_KEY = 'navCollapsed';

/** Returns 'obsidian' or 'classic', defaulting to 'obsidian'. */
export function cleanUiStyle(value, fallback = DEFAULT_UI_STYLE) {
  if (value === 'classic') return 'classic';
  if (value === 'obsidian') return 'obsidian';
  return fallback === 'classic' ? 'classic' : DEFAULT_UI_STYLE;
}

/** Normalizes sidebar collapsed state (defaults to true so live charts stay wide). */
export function cleanSidebarCollapsed(value, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  return Boolean(fallback);
}

/**
 * Resolves initial UI style, color mode, preset, and embed flag from URL query params
 * (for cross-platform linking/embedding) falling back to persisted preferences.
 */
export function resolveThemeBootstrap({
  search = '',
  savedMode = 'dark',
  savedStyle = DEFAULT_UI_STYLE,
  savedPreset = 'obsidian',
} = {}) {
  const params = new URLSearchParams(search || '');
  const embed = params.get('embed') === '1';

  const qMode = params.get('mode');
  const mode = (qMode === 'light' || qMode === 'dark')
    ? qMode
    : (savedMode === 'light' ? 'light' : 'dark');

  const qStyle = params.get('style') || params.get('theme');
  const style = (qStyle === 'obsidian' || qStyle === 'classic')
    ? qStyle
    : cleanUiStyle(savedStyle);

  let preset = typeof savedPreset === 'string' && savedPreset ? savedPreset : (style === 'classic' ? 'crimson' : 'obsidian');
  if (qStyle === 'obsidian') preset = 'obsidian';
  else if (qStyle === 'classic') preset = 'crimson';

  return { embed, mode, style, preset };
}
