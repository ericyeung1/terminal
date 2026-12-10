import { $, esc, store } from './util.js';
import { summarizeChartContext, pickBestProvider, renderSafeMarkdown } from './ai-chat-format.js';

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
  let keys = {};
  let keyRow = null;
  let loaded = false;
  let activeProvider = null;
  let activeModel = '';
  let messages = []; // [{ role: 'user'|'assistant', content, providerLabel?, modelLabel?, error? }]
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
        : 'Configure an API key in .env to chat…';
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
      opt.textContent = loaded ? 'Server unavailable' : 'Loading providers…';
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
      opt.textContent = p.available ? p.label : `${p.label} (no key in .env)`;
      if (p.id === activeProvider) opt.selected = true;
      providerSel.appendChild(opt);
    }

    if (!activeProvider) {
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'No provider';
      noneOpt.selected = true;
      providerSel.prepend(noneOpt);
    }

    providerSel.disabled = !hasAnyProvider();
    renderModelControls();
    renderKeyRow();
    syncComposerState();
  }

  function setKeyStatus(text) {
    const el = keyRow?.querySelector('.ai-key-status');
    if (el) el.textContent = text;
  }

  async function sendKey(method, key) {
    const r = await fetch(method === 'DELETE' ? '/api/ai/key?provider=omniroute' : '/api/ai/key', {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'PUT' ? { body: JSON.stringify({ provider: 'omniroute', key }) } : {}),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(d?.error || `Request failed (HTTP ${r.status})`);
  }

  function ensureKeyRow() {
    if (keyRow || !providerSel?.parentElement) return keyRow;
    keyRow = document.createElement('form');
    keyRow.className = 'ai-key-row';
    keyRow.autocomplete = 'off';
    keyRow.style.cssText = 'display:flex;gap:6px;align-items:center;padding:6px 10px;font-size:11px;';
    keyRow.innerHTML = '<input type="password" class="ai-key-input" placeholder="OmniRoute API key" autocomplete="off" spellcheck="false" maxlength="200" style="flex:1;min-width:0">'
      + '<button type="submit" class="tb-btn">Save</button>'
      + '<button type="button" class="tb-btn ai-key-remove">Remove</button>'
      + '<span class="ai-key-status" aria-live="polite"></span>';
    providerSel.parentElement.insertAdjacentElement('afterend', keyRow);
    keyRow.addEventListener('keydown', (e) => e.stopPropagation());
    keyRow.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inputEl = keyRow.querySelector('.ai-key-input');
      const key = inputEl.value.trim();
      inputEl.value = '';
      if (!key) return;
      setKeyStatus('Saving…');
      try {
        await sendKey('PUT', key);
        await loadProviders(true);
      } catch (err) {
        setKeyStatus(err.message || 'Could not save the key.');
      }
    });
    keyRow.querySelector('.ai-key-remove').addEventListener('click', async () => {
      setKeyStatus('Removing…');
      try {
        await sendKey('DELETE');
        await loadProviders(true);
      } catch (err) {
        setKeyStatus(err.message || 'Could not remove the key.');
      }
    });
    return keyRow;
  }

  function renderKeyRow() {
    const row = ensureKeyRow();
    if (!row) return;
    row.hidden = !providers.some((p) => p.id === 'omniroute');
    setKeyStatus(keys.omniroute ? 'Key saved' : 'No key saved');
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
        msgWrap.innerHTML = '<div class="ai-empty"><p class="ai-empty-sub">Checking configured AI providers…</p></div>';
        syncComposerState();
        return;
      }

      if (!hasAnyProvider()) {
        msgWrap.innerHTML = `
          <div class="ai-empty ai-setup">
            <div class="ai-empty-title">No AI provider configured</div>
            <p class="ai-empty-sub">Add one or more API keys to your <code>.env</code> file before running Docker, then restart the container:</p>
            <div class="ai-env-list">
              <div><code>GEMINI_API_KEY</code><span>Google Gemini (Free tier)</span></div>
              <div><code>GROQ_API_KEY</code><span>Groq (Llama / Qwen)</span></div>
              <div><code>OPENROUTER_API_KEY</code><span>OpenRouter (:free models)</span></div>
            </div>
            <button type="button" class="tb-btn ai-recheck" id="ai-recheck">Recheck providers</button>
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
            <div class="ai-err-head">Request failed</div>
            <div class="ai-err-body">${esc(m.content)}</div>
          </div>
        `;
      }
      const meta = [m.providerLabel, m.modelLabel].filter(Boolean).join(' · ');
      return `
        <div class="ai-msg ai-msg-assistant">
          <div class="ai-msg-meta">
            <span>${esc(meta || 'Assistant')}</span>
            <button type="button" class="ai-copy" data-copy-idx="${idx}" title="Copy response" aria-label="Copy response">Copy</button>
          </div>
          <div class="ai-bubble ai-md">${renderSafeMarkdown(m.content)}</div>
        </div>
      `;
    });

    if (busy) {
      const spec = currentProviderObj();
      parts.push(`
        <div class="ai-msg ai-msg-assistant ai-thinking" aria-live="polite">
          <div class="ai-msg-meta"><span>${esc(spec?.label || 'Assistant')} is analyzing…</span></div>
          <div class="ai-bubble"><span class="ai-dots"><i></i><i></i><i></i></span></div>
        </div>
      `);
    }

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
      keys = data?.keys && typeof data.keys === 'object' ? data.keys : {};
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
    renderMessages();

    const historyForApi = messages
      .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content }));

    const chartContext = ctxCheck?.checked ? safeChartSummary() : null;

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: activeAbort.signal,
        body: JSON.stringify({
          provider: activeProvider,
          model: activeModel || spec?.defaultModel,
          messages: historyForApi,
          chartContext,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
      }
      messages.push({
        role: 'assistant',
        content: String(data?.reply || '').trim() || '(Empty response)',
        providerLabel: spec?.label || data?.provider || 'AI',
        modelLabel: modelObj?.label || data?.model || '',
      });
    } catch (e) {
      if (e?.name === 'AbortError') {
        messages.push({ role: 'assistant', error: true, content: 'Response stopped.' });
      } else {
        messages.push({ role: 'assistant', error: true, content: e?.message || 'Unable to reach AI service.' });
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

  // Initial background check so provider status is ready when the user clicks AI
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
