/**
 * Fastify Authentication Plugin
 * Handles JWT and API key authentication middleware
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import type { WebSocket } from 'ws';
import { authService, User, AuthResult } from './auth.service.js';
import { logger } from '../../common/logger.js';
import { config } from '../../config/index.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
    scopes?: string[];
    authMethod?: 'jwt' | 'api-key' | 'none';
    /** The credential that authenticated this request (unset in auth-skip mode and on public routes). */
    credential?: { method: 'api-key' | 'jwt'; token: string };
  }
}

/**
 * The user id of the injected development user (AUTH_SKIP_IN_DEV). A valid UUID, so routes
 * that bind the user id to uuid columns (API keys, audit) work; no row has this id.
 */
export const DEV_USER_ID = '00000000-0000-0000-0000-000000000000';

/** Loopback host names: the only names auth-skip mode answers by default. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True for a loopback bind address or host name. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** The host name of a Host header value (`localhost:3000` -> `localhost`), lower case, or undefined. */
function hostName(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Origins listed in CORS_ORIGIN (none for `*` or false). */
function allowedOrigins(): string[] {
  const origins = config.corsOrigins;
  if (Array.isArray(origins)) return origins;
  if (typeof origins === 'string' && origins !== '*' && origins !== '') return [origins];
  return [];
}

/**
 * Auth-skip mode runs every request as admin, so it answers only local callers: the Host
 * header must name a loopback address (or AUTH_SKIP_ALLOWED_HOSTS), which blocks DNS
 * rebinding, and a browser Origin must be in CORS_ORIGIN or loopback, which blocks other
 * web pages. Requests without Origin (CLI, MCP, curl) pass.
 */
export function authSkipError(request: FastifyRequest): string | undefined {
  const rawHost = request.headers.host;
  const host = hostName(rawHost);
  if (!host || (!LOOPBACK_HOSTS.has(host) && !config.auth.skipAllowedHosts.includes(host))) {
    return `AUTH_SKIP_IN_DEV accepts only requests to localhost (Host: ${rawHost ?? ''}); set AUTH_SKIP_ALLOWED_HOSTS to allow another name`;
  }
  const origin = request.headers.origin;
  if (origin !== undefined) {
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).hostname.toLowerCase();
    } catch {
      originHost = undefined;
    }
    const allowed = allowedOrigins().includes(origin) || (originHost !== undefined && LOOPBACK_HOSTS.has(originHost));
    if (!allowed) return `Origin ${origin} is not allowed while AUTH_SKIP_IN_DEV is on`;
  }
  return undefined;
}

/**
 * Re-checks the credential of an open WebSocket every `intervalMs`: an API key must still
 * verify; a JWT must not be revoked and its user must be active (expiry is ignored, so long
 * runs keep streaming). On failure the socket closes with 4401. Returns the stop function;
 * a no-op without a credential (auth-skip mode).
 */
export function watchCredential(request: FastifyRequest, socket: WebSocket, intervalMs = 30_000): () => void {
  const credential = request.credential;
  if (!credential) return () => {};
  let checking = false;
  const timer = setInterval(async () => {
    if (checking || socket.readyState !== 1) return;
    checking = true;
    try {
      let active: boolean | undefined;
      if (credential.method === 'api-key') {
        const result = await authService.verifyApiKey(credential.token);
        // The service reports a database failure as this error: keep the stream, try again later
        active = result.valid ? true : result.error === 'API key verification failed' ? undefined : false;
      } else {
        active = await authService.isJwtSessionActive(credential.token);
      }
      if (active === false) {
        logger.info({ userId: request.user?.id, method: credential.method }, 'Closing stream: credential revoked');
        stop();
        socket.close(4401, 'Credential revoked');
      }
    } finally {
      checking = false;
    }
  }, intervalMs);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  socket.once('close', stop);
  return stop;
}

export interface AuthOptions {
  /** Routes that don't require authentication */
  publicRoutes?: string[];
  /** Whether to allow unauthenticated requests (returns null user) */
  allowAnonymous?: boolean;
}

async function authPlugin(fastify: FastifyInstance, options: AuthOptions = {}): Promise<void> {
  const publicRoutes = new Set([
    '/api/v1/health',
    '/api/v1/health/live',
    '/api/v1/health/ready',
    '/api/v1/health/detailed',
    '/api/v1/auth/login',
    '/api/v1/auth/register',
    '/api/v1/auth/refresh',
    '/metrics',
    '/api/v1/docs',
    '/api/v1/docs/openapi.json',
    ...(options.publicRoutes || []),
  ]);

  // Initialize auth service
  await authService.initialize();

  // Add authentication hook
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // Skip auth for public routes
    const path = request.url.split('?')[0];
    if (publicRoutes.has(path) || path.startsWith('/api/v1/health')) {
      request.authMethod = 'none';
      return;
    }

    // Skip auth in development if configured: the injected user has every scope
    if (!config.isProduction && config.auth.skipInDevelopment) {
      const refused = authSkipError(request);
      if (refused) {
        return reply.status(403).send({ error: 'Forbidden', message: refused });
      }
      request.authMethod = 'none';
      request.user = {
        id: DEV_USER_ID,
        email: 'dev@testcraft.local',
        name: 'Development User',
        role: 'admin',
        createdAt: new Date(),
      };
      request.scopes = [...ALL_SCOPES];
      return;
    }

    // Try to authenticate
    const authResult = await authenticate(request);

    if (!authResult.valid) {
      request.credential = undefined;
      if (options.allowAnonymous) {
        request.authMethod = 'none';
        return;
      }

      return reply.status(401).send({
        error: 'Unauthorized',
        message: authResult.error || 'Authentication required',
      });
    }

    request.user = authResult.user;
    request.scopes = authResult.scopes;

    // Central scope check (see accessRule for the table)
    const denied = accessError(request);
    if (denied) {
      return reply.status(403).send({ error: 'Forbidden', message: denied });
    }
  });
}

/** Every scope name. `admin` satisfies every scope; `host` allows host-access nodes. */
export const ALL_SCOPES = ['read', 'write', 'delete', 'admin', 'host'] as const;

type AccessRule = { scope: string; adminRole?: boolean } | 'authenticated';

/**
 * The access a matched route needs, from the route pattern and method:
 * - /auth/users and /audit/* (except /audit/my-activity): role admin and the admin scope
 * - other /auth/* routes (me, logout, api-keys): authenticated only
 * - GET, HEAD, OPTIONS: read
 * - POST /plans/validate and POST /reports/executions/:id/reports: read
 * - other POST, PUT, PATCH: write
 * - DELETE: delete
 */
function accessRule(method: string, url: string): AccessRule {
  if (url === '/api/v1/auth/users' || url.startsWith('/api/v1/auth/users/')) {
    return { scope: 'admin', adminRole: true };
  }
  if (url.startsWith('/api/v1/auth/')) return 'authenticated';
  if (url === '/api/v1/audit/my-activity') return { scope: 'read' };
  if (url === '/api/v1/audit' || url.startsWith('/api/v1/audit/')) {
    return { scope: 'admin', adminRole: true };
  }
  switch (method) {
    case 'GET':
    case 'HEAD':
    case 'OPTIONS':
      return { scope: 'read' };
    case 'DELETE':
      return { scope: 'delete' };
    default:
      if (method === 'POST' && (url === '/api/v1/plans/validate' || url === '/api/v1/reports/executions/:executionId/reports')) {
        return { scope: 'read' };
      }
      return { scope: 'write' };
  }
}

/** The 403 message when the authenticated caller lacks the access the matched route needs, else undefined. */
function accessError(request: FastifyRequest): string | undefined {
  const url = request.routeOptions?.url;
  if (!url) return undefined; // no matched route: the 404 handler answers
  const rule = accessRule(request.method, url);
  if (rule === 'authenticated') return undefined;
  if (rule.adminRole && request.user?.role !== 'admin') return 'Required role: admin';
  const scopes = request.scopes ?? [];
  if (!scopes.includes(rule.scope) && !scopes.includes('admin')) return `Required scope: ${rule.scope}`;
  return undefined;
}

/** WebSocket endpoints. Browsers cannot set headers on `new WebSocket()`, so these accept `?token=`. */
const WEBSOCKET_PATHS = [/^\/ws\/?$/, /^\/api\/v1\/executions\/[^/]+\/stream\/?$/];

/** The `?token=` value of a WebSocket upgrade request to a WebSocket endpoint, else undefined. */
function websocketToken(request: FastifyRequest): string | undefined {
  if (String(request.headers.upgrade ?? '').toLowerCase() !== 'websocket') return undefined;
  const url = new URL(request.url, 'http://localhost');
  if (!WEBSOCKET_PATHS.some((pattern) => pattern.test(url.pathname))) return undefined;
  return url.searchParams.get('token') || undefined;
}

async function authenticate(request: FastifyRequest): Promise<AuthResult> {
  const authHeader = request.headers.authorization;
  const apiKey = request.headers['x-api-key'] as string | undefined;

  // Try API key first
  if (apiKey) {
    request.authMethod = 'api-key';
    request.credential = { method: 'api-key', token: apiKey };
    return authService.verifyApiKey(apiKey);
  }

  // Try Bearer token
  if (authHeader?.startsWith('Bearer ')) {
    request.authMethod = 'jwt';
    const token = authHeader.substring(7);
    request.credential = { method: 'jwt', token };
    return authService.verifyJwt(token);
  }

  // WebSocket upgrade only: ?token= holds a JWT or an API key
  const queryToken = websocketToken(request);
  if (queryToken) {
    if (queryToken.startsWith(config.auth.apiKeyPrefix)) {
      request.authMethod = 'api-key';
      request.credential = { method: 'api-key', token: queryToken };
      return authService.verifyApiKey(queryToken);
    }
    request.authMethod = 'jwt';
    request.credential = { method: 'jwt', token: queryToken };
    return authService.verifyJwt(queryToken);
  }

  return { valid: false, error: 'No authentication provided' };
}

// Decorator for checking scopes
export function requireScope(scope: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.scopes?.includes(scope) && !request.scopes?.includes('admin')) {
      return reply.status(403).send({
        error: 'Forbidden',
        message: `Required scope: ${scope}`,
      });
    }
  };
}

// Decorator for requiring specific roles
export function requireRole(...roles: string[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user || !roles.includes(request.user.role)) {
      return reply.status(403).send({
        error: 'Forbidden',
        message: `Required role: ${roles.join(' or ')}`,
      });
    }
  };
}

export default fp(authPlugin, {
  name: 'auth',
  fastify: '4.x',
});
