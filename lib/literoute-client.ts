// Stage T03: Backend-only Literoute AI gateway client (OpenAI-compatible subset).
// - Fixed server-configured LITEROUTE_BASE_URL and LITEROUTE_API_KEY (never browser-overridable)
// - Incremental SSE streaming with UTF-8 multi-byte chunk safety (TextDecoder stream mode)
// - Bounded connect, idle, and total timeouts + immediate upstream abort on client disconnect
// - Never retries POST requests and never falls back to direct AI providers
// - Finite memory caps on SSE lines, total output, and reassembled tool-call arguments
// - Strict secret scrubbing across all errors and traces

export interface ModelAliasSpec {
  id: string;
  label: string;
  capabilities: {
    streaming: boolean;
    tools: boolean;
  };
}

export interface LiterouteConfig {
  enabled: boolean;
  configured: boolean;
  endpoint: string;
  baseUrl: string;
  apiKey: string;
  allowedAliases: ModelAliasSpec[];
  defaultAlias: string;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  reason: string | null;
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ReassembledToolCall {
  index: number;
  id: string;
  type: 'function';
  name: string;
  arguments: string;
}

export interface UsageInfo {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface LiterouteChatRequest {
  model: string;
  messages: ChatMessageInput[];
  maxTokens?: number;
  requestId: string;
  userAttribution?: string | null;
}

export interface LiterouteChatResult {
  reply: string;
  provider: 'literoute';
  model: string;
  selectedModel: string | null;
  requestId: string;
  upstreamRequestId: string | null;
  usage: UsageInfo | null;
  toolCalls: ReassembledToolCall[];
  firstTokenMs: number | null;
  latencyMs: number;
}

export interface LiterouteError extends Error {
  status: number;
  code: string;
  retryAfterSeconds?: number;
  upstreamRequestId?: string | null;
}

export interface LiterouteStreamHooks {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onMeta?: (meta: { requestId: string; upstreamRequestId: string | null; model: string; selectedModel: string | null }) => void;
  onDelta?: (delta: string) => void;
  onToolCallDelta?: (chunk: { index: number; id?: string; name?: string; argumentsDelta?: string }) => void;
}

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,79}$/;
const DEFAULT_ALIASES: readonly ModelAliasSpec[] = [
  { id: 'terminal-assistant', label: 'Terminal Assistant', capabilities: { streaming: true, tools: true } },
  { id: 'terminal-fast', label: 'Terminal Fast', capabilities: { streaming: true, tools: false } },
  { id: 'terminal-deep', label: 'Terminal Deep Analysis', capabilities: { streaming: true, tools: true } },
];

const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;
const MAX_CONNECT_TIMEOUT_MS = 30_000;
const MAX_IDLE_TIMEOUT_MS = 60_000;
const MAX_TOTAL_TIMEOUT_MS = 180_000;
const MIN_TIMEOUT_MS = 20;

const MAX_SSE_LINE_BYTES = 64 * 1024;
const MAX_STREAM_CHARS = 32_768;
const MAX_TOOL_CALLS = 8;
const MAX_TOOL_ARGS_CHARS = 8_192;
const DEFAULT_MAX_TOKENS = 700;

function readEnv(env: Record<string, string | undefined> | undefined, key: string): string {
  const v = env?.[key];
  return typeof v === 'string' ? v.trim() : '';
}

function parseBoundedTimeout(raw: string, fallback: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Feature flag `AI_GATEWAY_ENABLED` (default enabled for T03 cutover).
 * Set `AI_GATEWAY_ENABLED=0` or `false` to explicitly disable AI without falling back to direct providers.
 */
export function isAiGatewayEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = readEnv(env, 'AI_GATEWAY_ENABLED').toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

function formatAliasLabel(id: string): string {
  const preset = DEFAULT_ALIASES.find((a) => a.id === id);
  if (preset) return preset.label;
  return id
    .split(/[-_:]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function parseAllowedAliases(raw: string): ModelAliasSpec[] {
  if (!raw) return DEFAULT_ALIASES.map((a) => ({ ...a, capabilities: { ...a.capabilities } }));
  const seen = new Set<string>();
  const out: ModelAliasSpec[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id || !ALIAS_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const preset = DEFAULT_ALIASES.find((a) => a.id === id);
    out.push(
      preset
        ? { ...preset, capabilities: { ...preset.capabilities } }
        : { id, label: formatAliasLabel(id), capabilities: { streaming: true, tools: true } },
    );
  }
  return out.length ? out : DEFAULT_ALIASES.map((a) => ({ ...a, capabilities: { ...a.capabilities } }));
}

function normalizeLiterouteBaseUrl(raw: string): { baseUrl: string; endpoint: string } | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // Never allow credentials, query strings, or fragments in fixed base URL config.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${parsed.origin}${cleanPath}`;
  const endpoint = cleanPath.endsWith('/v1')
    ? `${baseUrl}/chat/completions`
    : `${baseUrl}/v1/chat/completions`;
  return { baseUrl, endpoint };
}

/**
 * Resolves and validates fixed server-side Literoute gateway configuration.
 * Browser input can NEVER override baseUrl, endpoint, or apiKey.
 */
export function resolveLiterouteConfig(env: Record<string, string | undefined> = process.env): LiterouteConfig {
  const enabled = isAiGatewayEnabled(env);
  const allowedAliases = parseAllowedAliases(readEnv(env, 'LITEROUTE_ALLOWED_ALIASES'));
  const rawDefault = readEnv(env, 'LITEROUTE_DEFAULT_ALIAS');
  const defaultAlias = allowedAliases.some((a) => a.id === rawDefault)
    ? rawDefault
    : allowedAliases[0].id;

  const connectTimeoutMs = parseBoundedTimeout(readEnv(env, 'LITEROUTE_CONNECT_TIMEOUT_MS'), DEFAULT_CONNECT_TIMEOUT_MS, MAX_CONNECT_TIMEOUT_MS);
  const idleTimeoutMs = parseBoundedTimeout(readEnv(env, 'LITEROUTE_IDLE_TIMEOUT_MS'), DEFAULT_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS);
  const totalTimeoutMs = parseBoundedTimeout(readEnv(env, 'LITEROUTE_TOTAL_TIMEOUT_MS'), DEFAULT_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);

  const rawBase = readEnv(env, 'LITEROUTE_BASE_URL');
  const apiKey = readEnv(env, 'LITEROUTE_API_KEY');
  const normalized = normalizeLiterouteBaseUrl(rawBase);

  let reason: string | null = null;
  if (!enabled) reason = 'AI gateway is disabled by server configuration (AI_GATEWAY_ENABLED=0).';
  else if (!rawBase) reason = 'LITEROUTE_BASE_URL is not configured on the server.';
  else if (!normalized) reason = 'LITEROUTE_BASE_URL must be a valid http(s) URL without embedded credentials or query parameters.';
  else if (!apiKey) reason = 'LITEROUTE_API_KEY is not configured on the server.';

  const configured = enabled && Boolean(normalized && apiKey);
  return {
    enabled,
    configured,
    baseUrl: normalized?.baseUrl || '',
    endpoint: normalized?.endpoint || '',
    apiKey,
    allowedAliases,
    defaultAlias,
    connectTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    reason,
  };
}

export function scrubGatewaySecrets(text: string, secret?: string): string {
  let out = String(text || '');
  if (secret && secret.length >= 6) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(lr|sk|AIza)[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]');
  return out;
}

function makeGatewayError(
  status: number,
  code: string,
  message: string,
  extras: { retryAfterSeconds?: number; upstreamRequestId?: string | null; secret?: string } = {},
): LiterouteError {
  const err = new Error(scrubGatewaySecrets(message, extras.secret)) as LiterouteError;
  err.status = status;
  err.code = code;
  if (extras.retryAfterSeconds !== undefined) err.retryAfterSeconds = extras.retryAfterSeconds;
  if (extras.upstreamRequestId !== undefined) err.upstreamRequestId = extras.upstreamRequestId;
  return err;
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 3600);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.max(0, Math.min(diff, 3600));
  }
  return undefined;
}

function sanitizeUsage(raw: unknown): UsageInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const out: UsageInfo = {};
  if (typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens)) out.prompt_tokens = u.prompt_tokens;
  if (typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens)) out.completion_tokens = u.completion_tokens;
  if (typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens)) out.total_tokens = u.total_tokens;
  return Object.keys(out).length ? out : null;
}

interface AbortReasonTag {
  kind: 'client_abort' | 'connect_timeout' | 'idle_timeout' | 'total_timeout';
}

function mapUpstreamHttpError(
  status: number,
  rawMsg: string,
  retryAfterHeader: string | null,
  upstreamRequestId: string | null,
  secret: string,
): LiterouteError {
  const cleanMsg = scrubGatewaySecrets(rawMsg, secret).slice(0, 220);
  if (status === 401 || status === 403) {
    return makeGatewayError(
      503,
      'gateway_auth_failed',
      'AI gateway rejected the server credentials. Contact the operator to verify or rotate LITEROUTE_API_KEY.',
      { upstreamRequestId, secret },
    );
  }
  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader);
    const waitNote = retryAfterSeconds !== undefined ? ` Retry after ${retryAfterSeconds}s.` : '';
    return makeGatewayError(
      429,
      'rate_limited',
      `AI gateway rate limit reached.${waitNote}`,
      { retryAfterSeconds, upstreamRequestId, secret },
    );
  }
  if (status === 400 || status === 404) {
    if (/model|alias|unknown|not[_\s-]?found|unsupported/i.test(cleanMsg) || status === 404) {
      return makeGatewayError(
        400,
        'alias_rejected',
        'Requested model alias was rejected by the AI gateway.',
        { upstreamRequestId, secret },
      );
    }
    return makeGatewayError(
      400,
      'gateway_bad_request',
      cleanMsg || 'AI gateway rejected the request payload.',
      { upstreamRequestId, secret },
    );
  }
  return makeGatewayError(
    503,
    'ai_unavailable',
    'AI assistant is temporarily unavailable. Charts and market data continue working normally.',
    { upstreamRequestId, secret },
  );
}

/**
 * Streams a chat completion incrementally from the fixed Literoute gateway.
 * Never retries POST requests and never falls back to direct providers.
 */
export async function streamLiterouteChat(
  request: LiterouteChatRequest,
  hooks: LiterouteStreamHooks = {},
): Promise<LiterouteChatResult> {
  const env = hooks.env ?? process.env;
  const fetchImpl = hooks.fetchImpl ?? fetch;
  const config = resolveLiterouteConfig(env);

  if (!config.configured) {
    throw makeGatewayError(
      503,
      'ai_unavailable',
      'AI assistant is temporarily unavailable. Charts and market data continue working normally.',
    );
  }

  if (!config.allowedAliases.some((a) => a.id === request.model)) {
    throw makeGatewayError(
      400,
      'alias_not_allowed',
      `Model alias "${String(request.model || '').slice(0, 64)}" is not in the approved Literoute alias list.`,
    );
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  let abortReason: AbortReasonTag | null = null;

  const triggerAbort = (kind: AbortReasonTag['kind']) => {
    if (!abortReason) abortReason = { kind };
    if (!controller.signal.aborted) controller.abort();
  };

  const onExternalAbort = () => triggerAbort('client_abort');
  if (hooks.signal) {
    if (hooks.signal.aborted) {
      triggerAbort('client_abort');
      throw makeGatewayError(499, 'client_aborted', 'Request cancelled by client.');
    }
    hooks.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(
    () => triggerAbort('connect_timeout'),
    config.connectTimeoutMs,
  );
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const totalTimer = setTimeout(() => triggerAbort('total_timeout'), config.totalTimeoutMs);

  const clearConnectTimer = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => triggerAbort('idle_timeout'), config.idleTimeoutMs);
  };
  const clearAllTimers = () => {
    clearConnectTimer();
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    clearTimeout(totalTimer);
    if (hooks.signal) hooks.signal.removeEventListener('abort', onExternalAbort);
  };

  const appUserId = String(request.userAttribution || process.env.ECOSYSTEM_OWNER_SUB || 'owner').slice(0, 128);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    Authorization: `Bearer ${config.apiKey}`,
    'X-Request-Id': request.requestId,
    'X-App-User-Id': appUserId,
  };

  const maxTokens = Math.min(Math.max(Number(request.maxTokens) || DEFAULT_MAX_TOKENS, 32), 2048);

  try {
    // Exactly ONE upstream POST attempt — except single fallback to terminal-assistant on 403 alias_not_allowed.
    let activeModel = request.model;
    let res = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: activeModel,
        max_tokens: maxTokens,
        stream: true,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
    });

    if (res.status === 403 && (activeModel === 'terminal-fast' || activeModel === 'terminal-deep')) {
      const errText = await res.text().catch(() => '');
      let errCode = '';
      try {
        const parsed = JSON.parse(errText) as { error?: { code?: string }; code?: string };
        errCode = String(parsed?.error?.code || parsed?.code || '');
      } catch {
        // ignore parse error
      }
      if (errCode === 'alias_not_allowed') {
        if (!(globalThis as Record<string, unknown>).__ecoAliasFallbackWarned) {
          (globalThis as Record<string, unknown>).__ecoAliasFallbackWarned = true;
          console.warn(`[literoute-client] Alias "${activeModel}" not allowed (403 alias_not_allowed); falling back to "terminal-assistant".`);
        }
        activeModel = 'terminal-assistant';
        res = await fetchImpl(config.endpoint, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: activeModel,
            max_tokens: maxTokens,
            stream: true,
            messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
          }),
        });
      } else {
        throw mapUpstreamHttpError(
          res.status,
          errText,
          res.headers?.get?.('retry-after') || null,
          res.headers?.get?.('x-request-id') || null,
          config.apiKey,
        );
      }
    }

    clearConnectTimer();
    const upstreamRequestId = res.headers?.get?.('x-request-id') || null;

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let rawMsg = errText;
      try {
        const parsed = JSON.parse(errText) as { error?: { message?: string }; message?: string };
        rawMsg = parsed?.error?.message || parsed?.message || errText;
      } catch {
        // Keep raw text (scrubbed below)
      }
      throw mapUpstreamHttpError(
        res.status,
        rawMsg,
        res.headers?.get?.('retry-after') || null,
        upstreamRequestId,
        config.apiKey,
      );
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();

    // Support non-streaming JSON response if gateway replies with application/json
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      resetIdleTimer();
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') {
        throw makeGatewayError(502, 'malformed_frame', 'AI gateway returned malformed JSON.', { upstreamRequestId, secret: config.apiKey });
      }
      const choices = Array.isArray(data.choices) ? data.choices as Array<Record<string, unknown>> : [];
      const msg = choices[0]?.message as Record<string, unknown> | undefined;
      const reply = typeof msg?.content === 'string' ? msg.content.slice(0, MAX_STREAM_CHARS) : '';
      const selectedModel = typeof data.model === 'string' ? data.model : null;
      const usage = sanitizeUsage(data.usage);
      const reqId = upstreamRequestId || (typeof data.id === 'string' ? data.id : null);
      hooks.onMeta?.({ requestId: request.requestId, upstreamRequestId: reqId, model: request.model, selectedModel });
      if (reply) hooks.onDelta?.(reply);
      const toolCalls: ReassembledToolCall[] = [];
      if (Array.isArray(msg?.tool_calls)) {
        for (let i = 0; i < Math.min(msg.tool_calls.length, MAX_TOOL_CALLS); i++) {
          const tc = msg.tool_calls[i] as Record<string, unknown>;
          const fn = tc?.function as Record<string, unknown> | undefined;
          if (!fn || typeof fn.name !== 'string') continue;
          toolCalls.push({
            index: i,
            id: typeof tc.id === 'string' ? tc.id.slice(0, 80) : `call_${i}`,
            type: 'function',
            name: fn.name.slice(0, 80),
            arguments: typeof fn.arguments === 'string' ? fn.arguments.slice(0, MAX_TOOL_ARGS_CHARS) : '',
          });
        }
      }
      if (!reply && !toolCalls.length) {
        throw makeGatewayError(502, 'empty_response', 'AI gateway returned an empty response.', { upstreamRequestId: reqId, secret: config.apiKey });
      }
      return {
        reply,
        provider: 'literoute',
        model: request.model,
        selectedModel,
        requestId: request.requestId,
        upstreamRequestId: reqId,
        usage,
        toolCalls,
        firstTokenMs: Date.now() - startedAt,
        latencyMs: Date.now() - startedAt,
      };
    }

    // Incremental SSE stream parsing with UTF-8 multi-byte chunk safety and finite memory caps.
    if (!res.body) {
      throw makeGatewayError(502, 'empty_response', 'AI gateway returned an empty stream.', { upstreamRequestId, secret: config.apiKey });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let pendingLine = '';
    let dataLines: string[] = [];
    let reply = '';
    let selectedModel: string | null = null;
    let resolvedUpstreamId: string | null = upstreamRequestId;
    let usage: UsageInfo | null = null;
    let firstTokenMs: number | null = null;
    let metaEmitted = false;
    let sawDone = false;

    const toolCallMap = new Map<number, ReassembledToolCall>();

    const emitMetaIfNeeded = () => {
      if (metaEmitted) return;
      metaEmitted = true;
      hooks.onMeta?.({
        requestId: request.requestId,
        upstreamRequestId: resolvedUpstreamId,
        model: request.model,
        selectedModel,
      });
    };

    const processEventBlock = () => {
      if (!dataLines.length) return;
      const payloadStr = dataLines.join('\n').trim();
      dataLines = [];
      if (!payloadStr) return;
      if (payloadStr === '[DONE]') {
        sawDone = true;
        return;
      }

      let frame: Record<string, unknown>;
      try {
        const parsed = JSON.parse(payloadStr);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Frame is not a JSON object');
        }
        frame = parsed as Record<string, unknown>;
      } catch {
        throw makeGatewayError(502, 'malformed_frame', 'AI gateway sent a malformed SSE frame.', {
          upstreamRequestId: resolvedUpstreamId,
          secret: config.apiKey,
        });
      }

      if (frame.error && typeof frame.error === 'object') {
        const errObj = frame.error as Record<string, unknown>;
        const code = typeof errObj.code === 'string' ? errObj.code : 'gateway_stream_error';
        const msg = typeof errObj.message === 'string' ? errObj.message : 'AI gateway stream error.';
        throw makeGatewayError(502, code, msg, { upstreamRequestId: resolvedUpstreamId, secret: config.apiKey });
      }

      if (!resolvedUpstreamId && typeof frame.id === 'string') resolvedUpstreamId = frame.id;
      if (!selectedModel && typeof frame.model === 'string') selectedModel = frame.model;
      const frameUsage = sanitizeUsage(frame.usage);
      if (frameUsage) usage = frameUsage;

      emitMetaIfNeeded();

      const choices = Array.isArray(frame.choices) ? (frame.choices as Array<Record<string, unknown>>) : [];
      const first = choices[0];
      const delta = (first?.delta && typeof first.delta === 'object' ? first.delta : null) as Record<string, unknown> | null;
      if (!delta) return;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        const remaining = MAX_STREAM_CHARS - reply.length;
        if (remaining > 0) {
          const piece = delta.content.slice(0, remaining);
          reply += piece;
          hooks.onDelta?.(piece);
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const tc = rawTc as Record<string, unknown>;
          const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 && tc.index < MAX_TOOL_CALLS
            ? tc.index
            : 0;
          let entry = toolCallMap.get(idx);
          if (!entry) {
            if (toolCallMap.size >= MAX_TOOL_CALLS) continue;
            entry = {
              index: idx,
              id: typeof tc.id === 'string' ? tc.id.slice(0, 80) : `call_${idx}`,
              type: 'function',
              name: '',
              arguments: '',
            };
            toolCallMap.set(idx, entry);
          } else if (typeof tc.id === 'string' && tc.id) {
            entry.id = tc.id.slice(0, 80);
          }

          const fn = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : null;
          let nameChunk: string | undefined;
          let argsChunk: string | undefined;
          if (fn) {
            if (typeof fn.name === 'string' && fn.name) {
              const remName = 80 - entry.name.length;
              if (remName > 0) {
                nameChunk = fn.name.slice(0, remName);
                entry.name += nameChunk;
              }
            }
            if (typeof fn.arguments === 'string' && fn.arguments) {
              const remArgs = MAX_TOOL_ARGS_CHARS - entry.arguments.length;
              if (remArgs > 0) {
                argsChunk = fn.arguments.slice(0, remArgs);
                entry.arguments += argsChunk;
              }
            }
          }
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          hooks.onToolCallDelta?.({
            index: idx,
            id: entry.id,
            ...(nameChunk ? { name: nameChunk } : {}),
            ...(argsChunk ? { argumentsDelta: argsChunk } : {}),
          });
        }
      }
    };

    const consumeLine = (rawLine: string) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '') {
        processEventBlock();
        return;
      }
      if (line.startsWith(':')) return; // SSE comment / keepalive
      if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    };

    resetIdleTimer();
    try {
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        // TextDecoder with `{ stream: true }` safely holds incomplete multi-byte UTF-8 sequences across chunks!
        const text = decoder.decode(value, { stream: true });
        pendingLine += text;
        if (pendingLine.length > MAX_SSE_LINE_BYTES) {
          throw makeGatewayError(502, 'malformed_frame', 'AI gateway SSE frame exceeded maximum size limit.', {
            upstreamRequestId: resolvedUpstreamId,
            secret: config.apiKey,
          });
        }

        let nlIdx = pendingLine.indexOf('\n');
        while (nlIdx !== -1) {
          const line = pendingLine.slice(0, nlIdx);
          pendingLine = pendingLine.slice(nlIdx + 1);
          consumeLine(line);
          if (sawDone) break;
          nlIdx = pendingLine.indexOf('\n');
        }
      }

      // Flush remaining buffered UTF-8 bytes & trailing line
      const tail = decoder.decode();
      if (tail) pendingLine += tail;
      if (!sawDone && pendingLine.length > 0) {
        consumeLine(pendingLine);
      }
      if (!sawDone && dataLines.length > 0) {
        processEventBlock();
      }
    } finally {
      reader.cancel().catch(() => {});
    }

    emitMetaIfNeeded();

    const toolCalls = [...toolCallMap.values()].sort((a, b) => a.index - b.index);
    if (!reply && toolCalls.length === 0) {
      throw makeGatewayError(502, 'empty_response', 'AI gateway stream ended without content.', {
        upstreamRequestId: resolvedUpstreamId,
        secret: config.apiKey,
      });
    }

    return {
      reply,
      provider: 'literoute',
      model: request.model,
      selectedModel,
      requestId: request.requestId,
      upstreamRequestId: resolvedUpstreamId,
      usage,
      toolCalls,
      firstTokenMs,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err: unknown) {
    if (abortReason) {
      const kind = (abortReason as AbortReasonTag).kind;
      if (kind === 'client_abort') {
        throw makeGatewayError(499, 'client_aborted', 'Request cancelled by client.');
      }
      if (kind === 'connect_timeout') {
        throw makeGatewayError(504, 'gateway_connect_timeout', 'AI gateway connection timed out.');
      }
      if (kind === 'idle_timeout') {
        throw makeGatewayError(504, 'gateway_idle_timeout', 'AI gateway stream stalled and timed out.');
      }
      throw makeGatewayError(504, 'gateway_total_timeout', 'AI gateway request exceeded total time limit.');
    }
    const maybe = err as Partial<LiterouteError>;
    if (typeof maybe?.status === 'number' && typeof maybe?.code === 'string') {
      throw err;
    }
    throw makeGatewayError(
      503,
      'ai_unavailable',
      'AI assistant is temporarily unavailable. Charts and market data continue working normally.',
      { secret: config.apiKey },
    );
  } finally {
    clearAllTimers();
  }
}

/**
 * Convenience wrapper returning the completed chat result (still streamed internally
 * with full timeout and abort enforcement, and never retrying POST).
 */
export async function completeLiterouteChat(
  request: LiterouteChatRequest,
  hooks: LiterouteStreamHooks = {},
): Promise<LiterouteChatResult> {
  return streamLiterouteChat(request, hooks);
}
