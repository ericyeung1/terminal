// Pure formatting, chart-context summarization, and provider selection helpers for AI Chart Assistant.

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNum(n) {
  if (!Number.isFinite(n)) return null;
  const abs = Math.abs(n);
  const dp = abs >= 1000 ? 2 : abs >= 1 ? 4 : 6;
  return Number(n.toFixed(dp));
}

function shortTime(sec) {
  if (!Number.isFinite(sec)) return '';
  try {
    const d = new Date(sec * 1000);
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mi = String(d.getUTCMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return '';
  }
}

/**
 * Extracts a compact, token-efficient technical summary from the active ChartView.
 */
export function summarizeChartContext({ symbol, ticker, source, timeframe, indicators, bars, facts, strategy, news, replayClock } = {}) {
  if (!symbol && !ticker) return null;
  const list = Array.isArray(bars) ? bars : [];
  const slice = list.slice(-12);
  const last = slice.length ? slice[slice.length - 1] : null;
  const prev = slice.length >= 2 ? slice[slice.length - 2] : null;

  let periodHigh = null;
  let periodLow = null;
  const candles = [];
  for (const b of slice) {
    if (!b || !Number.isFinite(b.close)) continue;
    const h = Number.isFinite(b.high) ? b.high : b.close;
    const l = Number.isFinite(b.low) ? b.low : b.close;
    if (periodHigh === null || h > periodHigh) periodHigh = h;
    if (periodLow === null || l < periodLow) periodLow = l;
    candles.push({
      t: shortTime(b.utcTime ?? b.time),
      o: formatNum(b.open ?? b.close),
      h: formatNum(h),
      l: formatNum(l),
      c: formatNum(b.close),
      ...(Number.isFinite(b.volume) ? { v: Math.round(b.volume) } : {}),
    });
  }

  const lastPrice = last && Number.isFinite(last.close) ? formatNum(last.close) : null;
  const changePct = last && prev && Number.isFinite(last.close) && Number.isFinite(prev.close) && prev.close !== 0
    ? Number((((last.close - prev.close) / prev.close) * 100).toFixed(2))
    : null;

  const indNames = Array.isArray(indicators)
    ? indicators
      .map((ind) => {
        if (typeof ind === 'string') return ind;
        if (ind && typeof ind === 'object') {
          const id = ind.id || ind.name || '';
          const p = ind.params && typeof ind.params === 'object'
            ? Object.values(ind.params).filter((v) => typeof v === 'number' || typeof v === 'string').slice(0, 3).join(',')
            : '';
          return id ? (p ? `${id}(${p})` : id) : '';
        }
        return '';
      })
      .filter(Boolean)
      .slice(0, 12)
    : [];

  return {
    symbol: String(symbol || ''),
    ticker: String(ticker || symbol || ''),
    source: String(source || ''),
    timeframe: String(timeframe || ''),
    lastPrice,
    changePct,
    periodHigh: formatNum(periodHigh),
    periodLow: formatNum(periodLow),
    indicators: indNames,
    candles,
    facts: facts || null,
    strategy: strategy || null,
    news: Array.isArray(news) ? news : null,
    replayClock: Number.isFinite(replayClock) ? replayClock : null,
  };
}

/**
 * Picks the active provider: keeps savedId if available, otherwise first available provider.
 */
export function pickBestProvider(providers, savedId) {
  if (!Array.isArray(providers) || !providers.length) return null;
  if (savedId) {
    const saved = providers.find((p) => p.id === savedId && p.available);
    if (saved) return saved.id;
  }
  return providers.find((p) => p.available)?.id || null;
}

function formatInline(escapedLine) {
  let out = escapedLine;
  // Inline code first so asterisks inside code aren't italicized/bolded.
  const codeSlots = [];
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\u0000C${codeSlots.length}\u0000`;
    codeSlots.push(`<code>${code}</code>`);
    return token;
  });
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
  return out;
}

/**
 * Renders LLM markdown into safe, escaped HTML (blocks raw HTML/script/XSS injection).
 */
export function renderSafeMarkdown(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // Split around fenced code blocks so code stays verbatim and escaped.
  const parts = text.split(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/g);
  const html = [];

  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      html.push(`<pre class="ai-pre"><code>${escapeHtml(parts[i].replace(/\n$/, ''))}</code></pre>`);
      continue;
    }

    const lines = parts[i].split('\n');
    let inList = false;
    let para = [];

    const flushPara = () => {
      if (!para.length) return;
      html.push(`<p>${para.join('<br>')}</p>`);
      para = [];
    };
    const closeList = () => {
      if (!inList) return;
      html.push('</ul>');
      inList = false;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushPara();
        closeList();
        continue;
      }
      const heading = line.match(/^#{1,4}\s+(.+)$/);
      if (heading) {
        flushPara();
        closeList();
        html.push(`<div class="ai-h">${formatInline(escapeHtml(heading[1]))}</div>`);
        continue;
      }
      const bullet = line.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
      if (bullet) {
        flushPara();
        if (!inList) {
          html.push('<ul class="ai-ul">');
          inList = true;
        }
        html.push(`<li>${formatInline(escapeHtml(bullet[1]))}</li>`);
        continue;
      }
      closeList();
      para.push(formatInline(escapeHtml(line)));
    }
    flushPara();
    closeList();
  }

  return html.join('');
}
