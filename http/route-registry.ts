// Unified HTTP API route registry: single source of truth for dispatch, allowed methods,
// accurate 405 Allow headers, OPTIONS preflight methods, and route security classification.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteSecurityClass } from './security.ts';
import type { ModuleRegistry } from './module-registry.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';

export type RouteHandler = (
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
) => boolean | void | Promise<boolean | void>;

export interface RouteDefinition {
  id: string;
  /** Exact path (e.g. '/api/health') or prefix ending with '/*' (e.g. '/api/logo/*'). */
  pattern: string;
  methods: readonly HttpMethod[];
  securityClass: RouteSecurityClass | ((method: string) => RouteSecurityClass);
  /** Optional dynamic gate (e.g. debug routes disabled unless ENABLE_DEBUG_ROUTES=1). */
  enabled?: () => boolean;
  handler: RouteHandler;
}

export type RouteResolution =
  | {
      status: 'matched';
      id: string;
      allowedMethods: string[];
      securityClass: RouteSecurityClass;
      handler: RouteHandler;
    }
  | {
      status: 'method_not_allowed';
      id: string;
      allowedMethods: string[];
      securityClass: RouteSecurityClass;
    }
  | {
      status: 'not_found';
    };

function matchesPattern(pattern: string, pathname: string): boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1); // keeps trailing '/'
    return pathname.startsWith(prefix);
  }
  return pathname === pattern;
}

function evalSecurityClass(
  sc: RouteDefinition['securityClass'],
  method: string,
): RouteSecurityClass {
  return typeof sc === 'function' ? sc(method) : sc;
}

export interface RouteRegistry {
  resolve(pathname: string, method: string): RouteResolution;
  listRoutes(): Array<{ id: string; pattern: string; methods: string[] }>;
}

export function createRouteRegistry(
  definitions: readonly RouteDefinition[],
  moduleRegistry: ModuleRegistry,
): RouteRegistry {
  function resolve(pathname: string, rawMethod: string): RouteResolution {
    const method = (rawMethod || 'GET').toUpperCase();

    // Match built-in definitions (collect all enabled definitions matching pathname so
    // a path can have separate GET and POST handlers if ever needed).
    const matchedDefs = definitions.filter(
      (d) => (d.enabled ? d.enabled() : true) && matchesPattern(d.pattern, pathname),
    );

    if (matchedDefs.length > 0) {
      const allowedSet = new Set<string>();
      for (const d of matchedDefs) {
        for (const m of d.methods) allowedSet.add(m);
      }
      const allowedMethods = [...allowedSet];

      if (method === 'OPTIONS') {
        const sc = evalSecurityClass(matchedDefs[0].securityClass, allowedMethods[0] || 'GET');
        return {
          status: 'matched',
          id: matchedDefs[0].id,
          allowedMethods,
          securityClass: sc,
          handler: matchedDefs[0].handler,
        };
      }

      const exact = matchedDefs.find((d) => d.methods.includes(method as HttpMethod));
      if (!exact) {
        const sc = evalSecurityClass(matchedDefs[0].securityClass, method);
        return {
          status: 'method_not_allowed',
          id: matchedDefs[0].id,
          allowedMethods,
          securityClass: sc,
        };
      }

      return {
        status: 'matched',
        id: exact.id,
        allowedMethods,
        securityClass: evalSecurityClass(exact.securityClass, method),
        handler: exact.handler,
      };
    }

    // Fall back to dynamically registered modules through the same security/method pipeline.
    const modRes = moduleRegistry.resolve(pathname);
    if (modRes) {
      if (method === 'OPTIONS') {
        const sc = modRes.securityClassFor(modRes.allowedMethods[0] || 'GET');
        return {
          status: 'matched',
          id: `module:${pathname}`,
          allowedMethods: modRes.allowedMethods,
          securityClass: sc,
          handler: () => true,
        };
      }

      const route = modRes.matchedRoute(method);
      if (!route) {
        return {
          status: 'method_not_allowed',
          id: `module:${pathname}`,
          allowedMethods: modRes.allowedMethods,
          securityClass: modRes.securityClassFor(method),
        };
      }

      return {
        status: 'matched',
        id: `module:${route.path}`,
        allowedMethods: modRes.allowedMethods,
        securityClass: modRes.securityClassFor(method),
        handler: route.handler,
      };
    }

    return { status: 'not_found' };
  }

  function listRoutes(): Array<{ id: string; pattern: string; methods: string[] }> {
    return definitions
      .filter((d) => (d.enabled ? d.enabled() : true))
      .map((d) => ({ id: d.id, pattern: d.pattern, methods: [...d.methods] }));
  }

  return { resolve, listRoutes };
}
