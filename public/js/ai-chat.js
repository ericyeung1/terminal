import { $, esc, store } from './util.js';
import { summarizeChartContext, pickBestProvider, renderSafeMarkdown } from './ai-chat-format.js';
import { csrfHeaders } from './session.js';

const STARTER_PROMPTS = [
  {
    label: 'Analyze trend & key levels',
    prompt: 'Analyze the current trend, market structure, and key support/resistance levels on this chart.',
  },
  {
    label: 'Summarize indicator signals',
    prompt: 'Summarize what recent candles and my active indicators suggest about momentum right now.',
  },
  {
    label: 'Bullish vs. bearish scenarios',
    prompt: 'Outline the main bullish and bearish scenarios with clear invalidation price levels to watch.',
  },
];

export function createAiChat({ getChartContext }) {
  const panel = document.querySelector('.side-panel[data-panel="ai"]');
  if (!panel) return { syncContext() {}, onShow() {} };

  const providerSel = $('#ai-provider');
  const modelSel = $('#ai-model');
  const clearBtn = $('#ai-clear');
  const ctxCheck = $('#ai-ctx-check');
  const ctxLabel = $('#ai-ctx-label');
  const msgWrap = $('#ai-messages');
  const form = $('#ai-form');
  const input = $('#ai-input');
  const sendBtn = $('#ai-send');

  let providers = [];
  let loaded = false;
  let activeProvider = null;
  let activeModel = '';
  let messages = []; // [{ role: 'user'|'assistant', content, providerLabel?, modelLabel?, error?, streaming? }]
  let busy = false;
  let activeAbort = null;

  const savedProvider = () => store.get('ai.provider', '');
  const savedModelFor = (pid) => store.get(`ai.model.${pid}`, '');

  function currentProviderObj() {
    return providers.find((p) => p.id === activeProvider) || null;
  }

  function hasAnyProvider() {
    return providers.some((p) => p.available);
  }

  function syncComposerState() {
    const canSend = !busy && hasAnyProvider() && Boolean(activeProvider);
    if (input) {
      input.disabled = !hasAnyProvider();
      input.placeholder = hasAnyProvider()
        ? 'Ask about this chart, levels, or indicators…'
        : 'AI assistant is currently unavailable…';
    }
    if (sendBtn) {
      sendBtn.disabled = !busy && (!canSend || !input?.value.trim());
      sendBtn.classList.toggle('stop', busy);
      sendBtn.title = busy ? 'Stop response' : 'Send message (Enter)';
      sendBtn.setAttribute('aria-label', busy ? 'Stop response' : 'Send message');
      sendBtn.innerHTML = busy
        ? '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>'
        : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 5l7 7-7 7"/></svg>';
    }
    if (clearBtn) clearBtn.disabled = busy || messages.length === 0;
  }

  function renderProviderControls() {
    if (!providerSel || !modelSel) return;
    providerSel.innerHTML = '';

    if (!providers.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = loaded ? 'AI gateway unavailable' : 'Checking AI gateway…';
      providerSel.appendChild(opt);
      providerSel.disabled = true;
      modelSel.innerHTML = '';
      modelSel.disabled = true;
      syncComposerState();
      return;
    }

    for (const p of providers) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.disabled = !p.available;
      opt.textContent = p.available ? p.label : `${p.label} (unavailable)`;
      if (p.id === activeProvider) opt.selected = true;
      providerSel.appendChild(opt);
    }

    if (!activeProvider) {
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'AI unavailable';
      noneOpt.selected = true;
      providerSel.prepend(noneOpt);
    }

    providerSel.disabled = !hasAnyProvider() || providers.filter((p) => p.available).length <= 1;
    renderModelControls();
    syncComposerState();
  }

  function renderModelControls() {
    if (!modelSel) return;
    modelSel.innerHTML = '';
    const spec = currentProviderObj();
    if (!spec || !spec.available) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '—';
      modelSel.appendChild(opt);
      modelSel.disabled = true;
      activeModel = '';
      return;
    }

    const preferred = savedModelFor(spec.id);
    const chosen = spec.models.some((m) => m.id === preferred) ? preferred : spec.defaultModel;
    activeModel = chosen;

    for (const m of spec.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      if (m.id === chosen) opt.selected = true;
      modelSel.appendChild(opt);
    }
    modelSel.disabled = false;
  }

  function renderMessages() {
    if (!msgWrap) return;

    if (!messages.length) {
      if (!loaded) {
        msgWrap.innerHTML = '<div class="ai-empty"><p class="ai-empty-sub">Checking AI gateway status…</p></div>';
        syncComposerState();
        return;
      }

      if (!hasAnyProvider()) {
        msgWrap.innerHTML = `
          <div class="ai-empty ai-setup">
            <div class="ai-empty-title">AI Assistant Unavailable</div>
            <p class="ai-empty-sub">The Literoute AI gateway is not configured or is currently unreachable. Charts, watchlists, and market data continue working normally.</p>
            <p class="ai-empty-sub">Model credentials are managed centrally on the server; direct provider key entry in the browser has been retired.</p>
            <button type="button" class="tb-btn ai-recheck" id="ai-recheck">Recheck gateway</button>
          </div>
        `;
        msgWrap.querySelector('#ai-recheck')?.addEventListener('click', () => loadProviders(true));
        syncComposerState();
        return;
      }

      const ctx = safeChartSummary();
      const ctxBadge = ctx ? `${esc(ctx.ticker)}${ctx.timeframe ? ` · ${esc(ctx.timeframe)}` : ''}` : 'active chart';
      msgWrap.innerHTML = `
        <div class="ai-empty">
          <div class="ai-empty-title">Chart Assistant</div>
          <p class="ai-empty-sub">Ask about <strong>${ctxBadge}</strong> price action, support/resistance, or active indicators.</p>
          <div class="ai-starters">
            ${STARTER_PROMPTS.map((s, idx) => `<button type="button" class="ai-starter" data-starter="${idx}">${esc(s.label)}</button>`).join('')}
          </div>
        </div>
      `;
      syncComposerState();
      return;
    }

    const parts = messages.map((m, idx) => {
      if (m.role === 'user') {
        return `<div class="ai-msg ai-msg-user"><div class="ai-bubble">${esc(m.content).replace(/\n/g, '<br>')}</div></div>`;
      }
      if (m.error) {
        return `
          <div class="ai-msg ai-msg-error" role="alert">
            <div class="ai-err-head">AI Unavailable</div>
            <div class="ai-err-body">${esc(m.content)}</div>
          </div>
        `;
      }
      const meta = [m.providerLabel, m.modelLabel].filter(Boolean).join(' · ');
      const bodyHtml = m.content
        ? renderSafeMarkdown(m.content)
        : '<span class="ai-dots"><i></i><i></i><i></i></span>';
      return `
        <div class="ai-msg ai-msg-assistant${m.streaming ? ' ai-streaming' : ''}">
          <div class="ai-msg-meta">
            <span>${esc(meta || 'Assistant')}</span>
            ${m.streaming ? '' : `<button type="button" class="ai-copy" data-copy-idx="${idx}" title="Copy response" aria-label="Copy response">Copy</button>`}
          </div>
          <div class="ai-bubble ai-md">${bodyHtml}</div>
        </div>
      `;
    });

    msgWrap.innerHTML = parts.join('');
    msgWrap.scrollTop = msgWrap.scrollHeight;
    syncComposerState();
  }

  function safeChartSummary() {
    try {
      const raw = getChartContext?.();
      return raw ? summarizeChartContext(raw) : null;
    } catch {
      return null;
    }
  }

  function syncContext() {
    if (!ctxLabel) return;
    const ctx = safeChartSummary();
    if (!ctx) {
      ctxLabel.textContent = 'Chart context';
      return;
    }
    const tf = ctx.timeframe ? ` · ${ctx.timeframe}` : '';
    const px = ctx.lastPrice !== null ? ` · ${ctx.lastPrice}` : '';
    ctxLabel.textContent = `${ctx.ticker}${tf}${px}`;
    if (!messages.length && loaded && hasAnyProvider()) renderMessages();
  }

  async function loadProviders(force = false) {
    if (loaded && !force && providers.length) return;
    try {
      const r = await fetch('/api/ai/providers', { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      providers = Array.isArray(data?.providers) ? data.providers : [];
      loaded = true;
      activeProvider = pickBestProvider(providers, savedProvider());
    } catch {
      providers = [];
      loaded = true;
      activeProvider = null;
    }
    renderProviderControls();
    renderMessages();
  }

  function autoResizeInput() {
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(104, Math.max(34, input.scrollHeight))}px`;
  }

  async function consumeSseResponse(res, assistantMsg) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let currentEvent = 'message';
    let dataLines = [];

    const flushEvent = () => {
      if (!dataLines.length) return;
      const raw = dataLines.join('\n').trim();
      dataLines = [];
      const ev = currentEvent;
      currentEvent = 'message';
      if (!raw) return;
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      if (ev === 'delta' && typeof data?.delta === 'string') {
        assistantMsg.content += data.delta;
        renderMessages();
      } else if (ev === 'done') {
        if (typeof data?.reply === 'string' && data.reply && !assistantMsg.content) {
          assistantMsg.content = data.reply;
        }
        assistantMsg.streaming = false;
        renderMessages();
      } else if (ev === 'error') {
        throw new Error(data?.error || 'AI stream failed.');
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') flushEvent();
          else if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          nl = buf.indexOf('\n');
        }
      }
      const tail = decoder.decode();
      if (tail) buf += tail;
      if (buf.trim()) {
        if (buf.startsWith('data:')) dataLines.push(buf.slice(5).trim());
      }
      flushEvent();
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  async function sendPrompt(rawText) {
    const text = String(rawText || '').trim();
    if (!text || busy || !activeProvider) return;

    const spec = currentProviderObj();
    const modelObj = spec?.models?.find((m) => m.id === activeModel);

    messages.push({ role: 'user', content: text });
    if (input) {
      input.value = '';
      autoResizeInput();
    }

    busy = true;
    activeAbort = new AbortController();

    const historyForApi = messages
      .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content }));

    const chartContext = ctxCheck?.checked ? safeChartSummary() : null;

    const assistantMsg = {
      role: 'assistant',
      content: '',
      providerLabel: spec?.label || 'AI Gateway',
      modelLabel: modelObj?.label || activeModel || '',
      streaming: true,
    };
    messages.push(assistantMsg);
    renderMessages();

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: await csrfHeaders({
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        }),
        signal: activeAbort.signal,
        body: JSON.stringify({
          provider: activeProvider,
          model: activeModel || spec?.defaultModel,
          stream: true,
          messages: historyForApi,
          chartContext,
        }),
      });

      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
      }

      if (contentType.includes('text/event-stream') && res.body) {
        await consumeSseResponse(res, assistantMsg);
        assistantMsg.streaming = false;
        if (!assistantMsg.content) assistantMsg.content = '(Empty response)';
      } else {
        const data = await res.json().catch(() => null);
        assistantMsg.streaming = false;
        assistantMsg.content = String(data?.reply || '').trim() || '(Empty response)';
      }
    } catch (e) {
      assistantMsg.streaming = false;
      if (e?.name === 'AbortError') {
        if (!assistantMsg.content) {
          messages.pop();
          messages.push({ role: 'assistant', error: true, content: 'Response stopped.' });
        }
      } else {
        if (!assistantMsg.content) messages.pop();
        messages.push({ role: 'assistant', error: true, content: e?.message || 'AI assistant is temporarily unavailable.' });
      }
    } finally {
      busy = false;
      activeAbort = null;
      renderMessages();
    }
  }

  providerSel?.addEventListener('change', () => {
    const next = providerSel.value;
    if (!next) return;
    activeProvider = next;
    store.set('ai.provider', next);
    renderModelControls();
    syncComposerState();
  });

  modelSel?.addEventListener('change', () => {
    activeModel = modelSel.value;
    if (activeProvider && activeModel) store.set(`ai.model.${activeProvider}`, activeModel);
  });

  clearBtn?.addEventListener('click', () => {
    if (busy) return;
    messages = [];
    renderMessages();
    input?.focus();
  });

  msgWrap?.addEventListener('click', (e) => {
    const starterBtn = e.target.closest('button[data-starter]');
    if (starterBtn) {
      const item = STARTER_PROMPTS[Number(starterBtn.dataset.starter)];
      if (item) sendPrompt(item.prompt);
      return;
    }
    const copyBtn = e.target.closest('button[data-copy-idx]');
    if (copyBtn) {
      const msg = messages[Number(copyBtn.dataset.copyIdx)];
      if (!msg?.content) return;
      navigator.clipboard?.writeText(msg.content).then(() => {
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
      }).catch(() => {});
    }
  });

  input?.addEventListener('input', () => {
    autoResizeInput();
    syncComposerState();
  });

  input?.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!busy && input.value.trim()) sendPrompt(input.value);
    }
  });

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) {
      activeAbort?.abort();
      return;
    }
    sendPrompt(input?.value || '');
  });

  // Initial background check so gateway status is ready when the user clicks AI
  loadProviders();

  return {
    syncContext,
    onShow() {
      syncContext();
      if (!loaded || !providers.length) loadProviders(true);
      setTimeout(() => { if (!input?.disabled) input?.focus(); }, 60);
    },
  };
}
