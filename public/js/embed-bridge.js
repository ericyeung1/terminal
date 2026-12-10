// Cross-platform embed query parsing and validated postMessage bridge so an external
// research dashboard can mount Wickline live charts and synchronize symbol/timeframe/theme.

const SAFE_SYMBOL_RE = /^[A-Z0-9._:/^-]{1,40}$/;
const SAFE_TF_RE = /^[0-9]{1,3}[mhdwM]$/;

/** Parses embed and deep-link parameters from location.search. */
export function parseEmbedParams(search = '') {
  const p = new URLSearchParams(search || '');
  const embed = p.get('embed') === '1';
  const rawSym = (p.get('s') || p.get('symbol') || '').trim().toUpperCase();
  const symbol = SAFE_SYMBOL_RE.test(rawSym) ? rawSym : null;
  const rawTf = (p.get('tf') || '').trim();
  const tf = SAFE_TF_RE.test(rawTf) ? rawTf : null;
  const rawStyle = (p.get('style') || p.get('theme') || '').trim().toLowerCase();
  const style = (rawStyle === 'obsidian' || rawStyle === 'classic') ? rawStyle : null;
  const rawMode = (p.get('mode') || '').trim().toLowerCase();
  const mode = (rawMode === 'dark' || rawMode === 'light') ? rawMode : null;
  return { embed, symbol, tf, style, mode };
}

/** Validates an incoming postMessage command from a parent host platform. */
export function parseBridgeMessage(data) {
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'wickline:setSymbol': {
      const sym = String(data.symbol || '').trim().toUpperCase();
      return SAFE_SYMBOL_RE.test(sym) ? { type: 'setSymbol', symbol: sym } : null;
    }
    case 'wickline:setTimeframe': {
      const tf = String(data.tf || '').trim();
      return SAFE_TF_RE.test(tf) ? { type: 'setTimeframe', tf } : null;
    }
    case 'wickline:setStyle':
    case 'wickline:setTheme': {
      const style = String(data.style || data.theme || '').trim().toLowerCase();
      if (style === 'obsidian' || style === 'classic') return { type: 'setStyle', style };
      if (style === 'dark' || style === 'light') return { type: 'setMode', mode: style };
      return null;
    }
    case 'wickline:setMode': {
      const mode = String(data.mode || '').trim().toLowerCase();
      return (mode === 'dark' || mode === 'light') ? { type: 'setMode', mode } : null;
    }
    default:
      return null;
  }
}

/** Installs postMessage listeners and emits ready/symbolChanged notifications when embedded. */
export function installEmbedBridge({
  embed = false,
  onSymbol,
  onTimeframe,
  onStyle,
  onMode,
} = {}) {
  const onMessage = (ev) => {
    const cmd = parseBridgeMessage(ev?.data);
    if (!cmd) return;
    if (cmd.type === 'setSymbol') onSymbol?.(cmd.symbol);
    else if (cmd.type === 'setTimeframe') onTimeframe?.(cmd.tf);
    else if (cmd.type === 'setStyle') onStyle?.(cmd.style);
    else if (cmd.type === 'setMode') onMode?.(cmd.mode);
  };
  window.addEventListener('message', onMessage);

  const post = (payload) => {
    if (!embed || !window.parent || window.parent === window) return;
    try {
      window.parent.postMessage(payload, '*');
    } catch {
      // Ignore cross-origin postMessage restrictions.
    }
  };

  if (embed) post({ type: 'wickline:ready' });

  return {
    notifySymbol: (symbol, tf) => post({ type: 'wickline:symbolChanged', symbol, tf }),
    destroy: () => window.removeEventListener('message', onMessage),
  };
}
