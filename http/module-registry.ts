// Typed module registry allowing extensions (e.g. Smart Money, external signal modules)
// to mount routes and declare chart marker capabilities without editing server.mjs.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RegisteredModuleSummary } from '../types/market.ts';
import { parseOriginAllowlist, resolvePrivateCorsOrigin } from './security.ts';

export type ModuleRouteHandler = (
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
) => boolean | void | Promise<boolean | void>;

export interface ModuleRouteSpec {
  /** HTTP method (default: 'GET', or '*' for any allowed method). */
  method?: string;
  /** Route path under /api/... (exact match, or trailing /* prefix match). */
  path: string;
  handler: ModuleRouteHandler;
}

export interface ModuleDefinition {
  name: string;
  routes?: ModuleRouteSpec[];
  markers?: boolean;
}

export interface ModuleRegistry {
  registerModule(def: ModuleDefinition): RegisteredModuleSummary;
  listModules(): RegisteredModuleSummary[];
  hasModule(name: string): boolean;
  dispatch(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  clear(): void;
}

const SAFE_MODULE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

function normalizeRoutePath(rawPath: string): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed.startsWith('/api/')) {
    throw new Error(`Module route "${trimmed}" must start with "/api/".`);
  }
  return trimmed.startsWith('/api/v1/') ? '/api/' + trimmed.slice('/api/v1/'.length) : trimmed;
}

function matchesRoute(pattern: string, pathname: string): boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1); // keep trailing '/'
    return pathname.startsWith(prefix);
  }
  return pathname === pattern;
}

/**
 * Module responses never carry `Access-Control-Allow-Origin: *`. Before a module handler runs,
 * wrap `res.writeHead` so any wildcard or handler-supplied CORS origin is replaced with the
 * request's own origin (same-origin) or an origin from ALLOWED_ORIGINS, or removed entirely.
 */
function enforcePrivateCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = resolvePrivateCorsOrigin(req, parseOriginAllowlist(process.env.ALLOWED_ORIGINS));
  res.removeHeader('Access-Control-Allow-Origin');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  const target = res as unknown as { writeHead: (...args: unknown[]) => ServerResponse };
  const original = target.writeHead.bind(res);
  target.writeHead = (...args: unknown[]): ServerResponse => {
    let index = -1;
    for (let i = 1; i < args.length; i++) {
      const candidate = args[i];
      if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
        index = i;
        break;
      }
    }
    const given = index >= 0 ? (args[index] as Record<string, unknown>) : {};
    const cleaned: Record<string, unknown> = {};
    let vary: string | null = null;
    for (const [key, value] of Object.entries(given)) {
      const lower = key.toLowerCase();
      if (lower === 'access-control-allow-origin') continue;
      if (lower === 'vary') {
        vary = String(value);
        continue;
      }
      cleaned[key] = value;
    }
    if (origin) {
      cleaned['Access-Control-Allow-Origin'] = origin;
      cleaned.Vary = vary ? `${vary}, Origin` : 'Origin';
    } else if (vary) {
      cleaned.Vary = vary;
    }
    if (index >= 0) args[index] = cleaned;
    else args.push(cleaned);
    return original(...args);
  };
}

export function createModuleRegistry(): ModuleRegistry {
  const modules = new Map<string, { name: string; routes: Array<{ method: string; path: string; handler: ModuleRouteHandler }>; markers: boolean }>();

  function registerModule(def: ModuleDefinition): RegisteredModuleSummary {
    const name = String(def?.name || '').trim();
    if (!SAFE_MODULE_NAME_RE.test(name)) {
      throw new Error(`Invalid module name "${name}".`);
    }
    const normalizedRoutes = (def.routes || []).map((r) => {
      if (typeof r.handler !== 'function') {
        throw new Error(`Module "${name}" route "${r.path}" requires a handler function.`);
      }
      return {
        method: (r.method || 'GET').toUpperCase(),
        path: normalizeRoutePath(r.path),
        handler: r.handler,
      };
    });
    const record = { name, routes: normalizedRoutes, markers: Boolean(def.markers) };
    modules.set(name, record);
    return { name: record.name, routes: record.routes.map((r) => r.path), markers: record.markers };
  }

  function listModules(): RegisteredModuleSummary[] {
    return [...modules.values()].map((m) => ({
      name: m.name,
      routes: m.routes.map((r) => r.path),
      markers: m.markers,
    }));
  }

  function hasModule(name: string): boolean {
    return modules.has(name);
  }

  async function dispatch(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method || 'GET').toUpperCase();
    for (const mod of modules.values()) {
      for (const route of mod.routes) {
        if (route.method !== '*' && route.method !== method) continue;
        if (!matchesRoute(route.path, url.pathname)) continue;
        enforcePrivateCors(req, res);
        const result = await route.handler(url, req, res);
        if (result !== false) return true;
      }
    }
    return false;
  }

  function clear(): void {
    modules.clear();
  }

  return { registerModule, listModules, hasModule, dispatch, clear };
}
