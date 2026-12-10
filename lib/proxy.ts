// Network proxy, for places where Yahoo, Binance, GitHub and the rest are blocked.
// The desktop app's setting (Data sources → Network proxy) is one of:
//   off     direct connection
//   system  the computer's own proxy settings
//   manual  an HTTP(S) or SOCKS5 proxy, typed as `host:port`, `http://host:port` or `socks5://host:port`

export type ProxyMode = 'off' | 'system' | 'manual';

export interface ProxySettings {
  mode: ProxyMode;
  server: string;
  error?: string;
}

export type ParsedProxyResult =
  | { url: string; scheme: 'http' | 'https' | 'socks5'; host: string; port: number; auth: boolean; error?: undefined }
  | { error: string; url?: undefined };

export const PROXY_MODES: readonly ProxyMode[] = ['off', 'system', 'manual'];
export const DEFAULT_PROXY: Readonly<{ mode: ProxyMode; server: string }> = Object.freeze({ mode: 'system', server: '' });

const SCHEMES: Record<string, 'http' | 'https' | 'socks5'> = {
  http: 'http',
  https: 'https',
  socks: 'socks5',
  socks5: 'socks5',
  socks5h: 'socks5',
};

export function parseProxyServer(text: unknown): ParsedProxyResult {
  const raw = String(text ?? '').trim();
  if (!raw) return { error: 'Enter the proxy as host:port, e.g. 127.0.0.1:7890.' };
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  const given = m ? m[1].toLowerCase() : 'http';
  const scheme = SCHEMES[given];
  if (!scheme) return { error: `Unsupported proxy type "${given}". Use http://, https:// or socks5://.` };
  let u: URL;
  try {
    u = new URL(`${scheme}://${m ? raw.slice(m[0].length) : raw}`);
  } catch {
    return { error: 'That isn\'t a proxy address. Use host:port, e.g. 127.0.0.1:7890.' };
  }
  if (!u.hostname) return { error: 'The proxy address needs a host.' };
  // A host name, IPv4 or [IPv6] only: `;`, `,` or `=` would add rules of their own to Chromium's proxy setting.
  if (!/^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/i.test(u.hostname)) return { error: 'That isn\'t a proxy address. Use host:port, e.g. 127.0.0.1:7890.' };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { error: 'Enter only the proxy\'s host and port, no path.' };
  // `new URL` drops a port that's the scheme's default (80 for http), so read it from the text.
  const portText = /:(\d+)\/?$/.exec(raw)?.[1];
  const port = Number(portText);
  if (!portText || !Number.isInteger(port) || port < 1 || port > 65535) return { error: 'Add the proxy\'s port, e.g. 127.0.0.1:7890.' };
  const auth = Boolean(u.username || u.password);
  const cred = auth ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
  return { url: `${scheme}://${cred}${u.hostname}:${port}`, scheme, host: u.hostname, port, auth };
}

export function normalizeProxySettings(input?: { mode?: unknown; server?: unknown } | null): ProxySettings {
  const mode = (PROXY_MODES as readonly unknown[]).includes(input?.mode) ? (input!.mode as ProxyMode) : DEFAULT_PROXY.mode;
  const server = typeof input?.server === 'string' ? input.server.trim().slice(0, 300) : '';
  if (mode !== 'manual') return { mode, server };
  const p = parseProxyServer(server);
  if (p.error !== undefined) return { mode, server, error: p.error };
  // The app's window (Chromium) has no way to send a proxy password without asking for it.
  if (p.auth) return { mode, server, error: 'Proxies that need a password aren\'t supported. Use a local proxy app, or "Use system proxy".' };
  return { mode, server };
}

export function manualProxyUrl(settings?: { mode?: unknown; server?: unknown } | null): string | null {
  if (settings?.mode !== 'manual') return null;
  const s = normalizeProxySettings(settings);
  if (s.error !== undefined) return null;
  const parsed = parseProxyServer(s.server);
  return parsed.error !== undefined ? null : parsed.url;
}

export type ChromiumProxyConfig =
  | { mode: 'system' }
  | { mode: 'direct' }
  | { mode: 'fixed_servers'; proxyRules: string; proxyBypassRules: string };

export function chromiumProxyConfig(settings?: { mode?: unknown; server?: unknown } | null): ChromiumProxyConfig {
  const s = normalizeProxySettings(settings);
  if (s.mode === 'system') return { mode: 'system' };
  const url = manualProxyUrl(s);
  if (!url) return { mode: 'direct' };
  return { mode: 'fixed_servers', proxyRules: url, proxyBypassRules: '<local>;localhost;127.0.0.1;[::1]' };
}

const PAC_SCHEMES: Record<string, 'http' | 'https' | 'socks5'> = {
  PROXY: 'http',
  HTTP: 'http',
  HTTPS: 'https',
  SOCKS5: 'socks5',
};

export function proxyFromPac(answer: unknown): string | null {
  for (const part of String(answer ?? '').split(';')) {
    const [kind, hostPort] = part.trim().split(/\s+/);
    const type = (kind || '').toUpperCase();
    if (type === 'DIRECT') return null;
    const scheme = PAC_SCHEMES[type];
    if (!scheme || !hostPort) continue; // SOCKS (version 4) and QUIC aren't supported here
    const p = parseProxyServer(`${scheme}://${hostPort}`);
    if (p.error === undefined) return p.url;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The built-in server's connections
// ---------------------------------------------------------------------------

interface CloseableDispatcher {
  close(): Promise<void>;
}

let serverProxyUrl: string | null = null;
let serverAgent: CloseableDispatcher | null = null;
const listeners = new Set<(url: string | null) => void>();

/** The proxy the built-in server uses now (a URL), or null for direct. */
export const serverProxy = (): string | null => serverProxyUrl;

/** Calls `fn(url)` whenever the server's proxy changes (the Yahoo stream reconnects through it). */
export function onServerProxyChange(fn: (url: string | null) => void): () => boolean {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function setServerProxy(url: string | null | undefined): Promise<void> {
  const normalized = url || null;
  if (normalized === serverProxyUrl) return;
  const undici = (await import('undici')) as unknown as {
    Agent: new () => CloseableDispatcher;
    ProxyAgent: new (u: string) => CloseableDispatcher;
    Socks5ProxyAgent?: new (u: string) => CloseableDispatcher;
    setGlobalDispatcher: (d: CloseableDispatcher) => void;
  };
  const previous = serverAgent;
  if (!normalized) serverAgent = new undici.Agent();
  else if (normalized.startsWith('socks5:') && undici.Socks5ProxyAgent) serverAgent = new undici.Socks5ProxyAgent(normalized);
  else serverAgent = new undici.ProxyAgent(normalized);
  undici.setGlobalDispatcher(serverAgent);
  serverProxyUrl = normalized;
  previous?.close().catch(() => {});
  for (const fn of listeners) {
    try { fn(normalized); } catch { /* a listener's problem isn't the proxy's */ }
  }
}

export function envProxy(env: Record<string, string | undefined> = process.env): { url: string | null; error?: string; text?: string } {
  const text = env.WICKLINE_PROXY || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '';
  if (!text.trim()) return { url: null };
  const p = parseProxyServer(text);
  return p.error !== undefined ? { url: null, error: p.error, text } : { url: p.url };
}
