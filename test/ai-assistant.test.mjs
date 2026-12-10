import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAvailableProviders,
  validateChatPayload,
  buildSystemPrompt,
  chatWithProvider,
} from '../lib/ai-assistant.mjs';
import {
  summarizeChartContext,
  pickBestProvider,
  renderSafeMarkdown,
} from '../public/js/ai-chat-format.js';

test('getAvailableProviders detects configured keys without leaking secrets', () => {
  const env = {
    GEMINI_API_KEY: 'secret-gem-123',
    GROQ_API_KEY: '   ',
    OPENROUTER_API_KEY: 'sk-or-secret-999',
    GROQ_MODEL: 'llama-3.1-8b-instant',
  };
  const out = getAvailableProviders(env);
  assert.equal(out.defaultProvider, 'gemini');
  assert.equal(out.providers.length, 4);
  const byId = Object.fromEntries(out.providers.map((p) => [p.id, p]));
  assert.equal(byId.omniroute.available, false);
  assert.equal(byId.gemini.available, true);
  assert.equal(byId.groq.available, false);
  assert.equal(byId.groq.defaultModel, 'llama-3.1-8b-instant');
  assert.equal(byId.openrouter.available, true);

  const withOmni = getAvailableProviders({ OMNIROUTE_BASE_URL: 'http://localhost:20128/v1' });
  assert.equal(withOmni.defaultProvider, 'omniroute');

  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes('secret-gem-123'));
  assert.ok(!serialized.includes('sk-or-secret-999'));
});

test('getAvailableProviders returns null defaultProvider when no keys are configured', () => {
  const out = getAvailableProviders({});
  assert.equal(out.defaultProvider, null);
  assert.ok(out.providers.every((p) => p.available === false));
});

test('validateChatPayload enforces provider allowlist, env key availability, model, and message rules', () => {
  const env = { GEMINI_API_KEY: 'gem-key' };

  const badProv = validateChatPayload({ provider: 'unknown', messages: [{ role: 'user', content: 'hi' }] }, env);
  assert.equal(badProv.ok, undefined);
  assert.equal(badProv.status, 400);

  const missingKey = validateChatPayload({ provider: 'groq', messages: [{ role: 'user', content: 'hi' }] }, env);
  assert.equal(missingKey.status, 503);
  assert.match(missingKey.error, /GROQ_API_KEY/);

  const badModel = validateChatPayload({ provider: 'gemini', model: 'gemini-1.5-pro', messages: [{ role: 'user', content: 'hi' }] }, env);
  assert.equal(badModel.status, 400);

  const emptyMsgs = validateChatPayload({ provider: 'gemini', messages: [] }, env);
  assert.equal(emptyMsgs.status, 400);

  const valid = validateChatPayload({
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    messages: [{ role: 'user', content: 'Analyze NVDA trend' }],
    chartContext: { symbol: 'YAHOO:NVDA', ticker: 'NVDA', timeframe: '1H', lastPrice: 138.5 },
  }, env);
  assert.equal(valid.ok, true);
  assert.equal(valid.provider, 'gemini');
  assert.equal(valid.model, 'gemini-4-hydrogen');
  assert.equal(valid.chartContext.ticker, 'NVDA');
});

test('buildSystemPrompt includes symbol, timeframe, price, indicators, and candles', () => {
  const prompt = buildSystemPrompt({
    symbol: 'BINANCE:BTCUSDT',
    ticker: 'BTCUSDT',
    source: 'Binance',
    timeframe: '1H',
    lastPrice: 44200.5,
    changePct: 1.25,
    periodHigh: 44600,
    periodLow: 43500,
    indicators: ['EMA(21)', 'RSI(14)'],
    candles: [{ t: '12-05 18:00', o: 44000, h: 44300, l: 43950, c: 44200.5, v: 1200 }],
  });
  assert.match(prompt, /BTCUSDT \(Binance\)/);
  assert.match(prompt, /Timeframe: 1H/);
  assert.match(prompt, /44200\.5 \(\+1\.25%\)/);
  assert.match(prompt, /EMA\(21\), RSI\(14\)/);
  assert.match(prompt, /12-05 18:00\|44000\|44300\|43950\|44200\.5\|1200/);
});

test('chatWithProvider routes Gemini via @google/genai factory and Groq/OpenRouter via OpenAI-compatible endpoints', async () => {
  let gemArgs = null;
  const gemRes = await chatWithProvider(
    { provider: 'gemini', messages: [{ role: 'user', content: 'Trend check' }] },
    {
      env: { GEMINI_API_KEY: 'test-gem' },
      geminiFactory: (key) => ({
        models: {
          async generateContent(args) {
            gemArgs = { key, args };
            return { text: '**Bullish** structure above 44,000.' };
          },
        },
      }),
    },
  );
  assert.equal(gemRes.provider, 'gemini');
  assert.equal(gemRes.model, 'gemini-4-hydrogen');
  assert.equal(gemRes.reply, '**Bullish** structure above 44,000.');
  assert.equal(gemArgs.key, 'test-gem');
  assert.equal(gemArgs.args.model, 'gemini-4-hydrogen');

  let calledUrl = '';
  let calledHeaders = null;
  const groqRes = await chatWithProvider(
    { provider: 'groq', model: 'llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'Levels?' }] },
    {
      env: { GROQ_API_KEY: 'test-groq' },
      fetchImpl: async (url, init) => {
        calledUrl = url;
        calledHeaders = init.headers;
        return {
          ok: true,
          status: 200,
          async json() {
            return { choices: [{ message: { content: 'Support at 43,500.' } }] };
          },
        };
      },
    },
  );
  assert.equal(calledUrl, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(calledHeaders.Authorization, 'Bearer test-groq');
  assert.equal(groqRes.reply, 'Support at 43,500.');

  let orUrl = '';
  const orRes = await chatWithProvider(
    { provider: 'openrouter', messages: [{ role: 'user', content: 'Summary?' }] },
    {
      env: { OPENROUTER_API_KEY: 'test-or' },
      fetchImpl: async (url) => {
        orUrl = url;
        return {
          ok: true,
          status: 200,
          async json() {
            return { choices: [{ message: { content: 'Neutral consolidation.' } }] };
          },
        };
      },
    },
  );
  assert.equal(orUrl, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(orRes.model, 'openrouter/free');
  assert.equal(orRes.reply, 'Neutral consolidation.');
});

test('chatWithProvider surfaces upstream errors honestly without fake fallbacks', async () => {
  await assert.rejects(
    () => chatWithProvider(
      { provider: 'groq', messages: [{ role: 'user', content: 'Hi' }] },
      {
        env: { GROQ_API_KEY: 'bad-key' },
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          async json() { return { error: { message: 'Invalid API Key' } }; },
        }),
      },
    ),
    /rejected the API key/i,
  );
});

test('renderSafeMarkdown blocks raw HTML/XSS while rendering safe markdown formatting', () => {
  const malicious = '<script>alert(1)</script><img src=x onerror=alert(2)>\n\n**Support**: `43,500`\n- Watch **EMA 21**\n```js\nconst x = a < b;\n```';
  const html = renderSafeMarkdown(malicious);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<strong>Support</strong>'));
  assert.ok(html.includes('<code>43,500</code>'));
  assert.ok(html.includes('<ul class="ai-ul">'));
  assert.ok(html.includes('<pre class="ai-pre"><code>const x = a &lt; b;</code></pre>'));
});

test('summarizeChartContext and pickBestProvider behave deterministically', () => {
  const summary = summarizeChartContext({
    symbol: 'YAHOO:AAPL',
    ticker: 'AAPL',
    source: 'Yahoo',
    timeframe: '1D',
    indicators: [{ id: 'EMA', params: { period: 21 } }, 'RSI'],
    bars: [
      { time: 1700000000, open: 100, high: 105, low: 98, close: 104, volume: 5000 },
      { time: 1700086400, open: 104, high: 110, low: 103, close: 109.2, volume: 6200 },
    ],
  });
  assert.equal(summary.ticker, 'AAPL');
  assert.equal(summary.lastPrice, 109.2);
  assert.equal(summary.changePct, 5);
  assert.equal(summary.periodHigh, 110);
  assert.equal(summary.periodLow, 98);
  assert.deepEqual(summary.indicators, ['EMA(21)', 'RSI']);
  assert.equal(summary.candles.length, 2);

  const list = [
    { id: 'gemini', available: false },
    { id: 'groq', available: true },
    { id: 'openrouter', available: true },
  ];
  assert.equal(pickBestProvider(list, 'gemini'), 'groq');
  assert.equal(pickBestProvider(list, 'openrouter'), 'openrouter');
  assert.equal(pickBestProvider(list, ''), 'groq');
});
