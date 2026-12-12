// Typed module registry allowing extensions (e.g. Smart Money, external signal modules)
// to mount routes and declare HTTP methods, security classes, and chart marker capabilities
// without editing server.mjs.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RegisteredModuleSummary } from '../types/market.ts';
import type { RouteSecurityClass } from './security.ts';

export type ModuleRouteHandler = (
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
) => boolean | void | Promise<boolean | void>;

export interface ModuleRouteSpec {
  /** Single HTTP method (default: 'GET'). Use `methods` for multiple methods. */
  method?: string;
  /** Multiple allowed HTTP methods for this route (e.g. ['GET', 'PATCH']). */
  methods?: readonly string[];
  /** Route path under /api/... (exact match, or trailing /* prefix match). */
  path: string;
  /** Security class (defaults to 'private-read' for GET/HEAD and 'private-mutation' for writes; never wildcard by default). */
  securityClass?: RouteSecurityClass;
  handler: ModuleRouteHandler;
}

export interface ModuleDefinition {
  name: string;
  routes?: ModuleRouteSpec[];
  markers?: boolean;
}

export interface NormalizedModuleRoute {
  methods: string[];
  path: string;
  securityClass?: RouteSecurityClass;
  handler: ModuleRouteHandler;
}

export interface ModuleRouteResolution {
  allowedMethods: string[];
  securityClassFor(method: string): RouteSecurityClass;
  matchedRoute(method: string): NormalizedModuleRoute | null;
}

export interface ModuleRegistry {
  registerModule(def: ModuleDefinition): RegisteredModuleSummary;
  listModules(): RegisteredModuleSummary[];
  hasModule(name: string): boolean;
  resolve(pathname: string): ModuleRouteResolution | null;
  dispatch(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  clear(): void;
}

const SAFE_MODULE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const VALID_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

function normalizeRoutePath(rawPath: string): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed.startsWith('/api/')) {
    throw new Error(`Module route "${trimmed}" must start with "/api/".`);
  }
  return trimmed.startsWith('/api/v1/') ? '/api/' + trimmed.slice('/api/v1/'.length) : trimmed;
}

function normalizeMethods(r: ModuleRouteSpec): string[] {
  const rawList = Array.isArray(r.methods) && r.methods.length > 0 ? [...r.methods] : [r.method || 'GET'];
  const out = new Set<string>();
  for (const m of rawList) {
    const upper = String(m || '').trim().toUpperCase();
    if (upper === '*') {
      for (const vm of VALID_METHODS) out.add(vm);
    } else if (VALID_METHODS.has(upper)) {
      out.add(upper);
    } else {
      throw new Error(`Unsupported module HTTP method "${m}".`);
    }
  }
  return [...out];
}

function matchesRoute(pattern: string, pathname: string): boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1); // keep trailing '/'
    return pathname.startsWith(prefix);
  }
  return pathname === pattern;
}

function defaultModuleSecurityClass(method: string): RouteSecurityClass {
  const m = method.toUpperCase();
  return m === 'GET' || m === 'HEAD' ? 'private-read' : 'private-mutation';
}

export function createModuleRegistry(): ModuleRegistry {
  const modules = new Map<string, { name: string; routes: NormalizedModuleRoute[]; markers: boolean }>();

  function registerModule(def: ModuleDefinition): RegisteredModuleSummary {
    const name = String(def?.name || '').trim();
    if (!SAFE_MODULE_NAME_RE.test(name)) {
      throw new Error(`Invalid module name "${name}".`);
    }
    const normalizedRoutes: NormalizedModuleRoute[] = (def.routes || []).map((r) => {
      if (typeof r.handler !== 'function') {
        throw new Error(`Module "${name}" route "${r.path}" requires a handler function.`);
      }
      return {
        methods: normalizeMethods(r),
        path: normalizeRoutePath(r.path),
        securityClass: r.securityClass,
        handler: r.handler,
      };
    });
    const record = { name, routes: normalizedRoutes, markers: Boolean(def.markers) };
    modules.set(name, record);
    return { name: record.name, routes: [...new Set(record.routes.map((r) => r.path))], markers: record.markers };
  }

  function listModules(): RegisteredModuleSummary[] {
    return [...modules.values()].map((m) => ({
      name: m.name,
      routes: [...new Set(m.routes.map((r) => r.path))],
      markers: m.markers,
    }));
  }

  function hasModule(name: string): boolean {
    return modules.has(name);
  }

  function resolve(pathname: string): ModuleRouteResolution | null {
    const matched: NormalizedModuleRoute[] = [];
    for (const mod of modules.values()) {
      for (const route of mod.routes) {
        if (matchesRoute(route.path, pathname)) matched.push(route);
      }
    }
    if (matched.length === 0) return null;

    const methodSet = new Set<string>();
    for (const r of matched) {
      for (const m of r.methods) methodSet.add(m);
    }

    return {
      allowedMethods: [...methodSet],
      securityClassFor(method: string): RouteSecurityClass {
        const upper = method.toUpperCase();
        const exact = matched.find((r) => r.methods.includes(upper));
        if (exact?.securityClass) return exact.securityClass;
        return defaultModuleSecurityClass(upper);
      },
      matchedRoute(method: string): NormalizedModuleRoute | null {
        const upper = method.toUpperCase();
        return matched.find((r) => r.methods.includes(upper)) || null;
      },
    };
  }

  async function dispatch(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method || 'GET').toUpperCase();
    for (const mod of modules.values()) {
      for (const route of mod.routes) {
        if (!route.methods.includes(method)) continue;
        if (!matchesRoute(route.path, url.pathname)) continue;
        const result = await route.handler(url, req, res);
        if (result !== false) return true;
      }
    }
    return false;
  }

  function clear(): void {
    modules.clear();
  }

  return { registerModule, listModules, hasModule, resolve, dispatch, clear };
}
