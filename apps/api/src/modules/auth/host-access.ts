/**
 * Host access: node types that run code or processes on the API host (or start
 * containers on it), and DB samplers, need the "host" scope. Callers check a plan tree, or a single
 * node, with hostAccessError() and answer 403 with the message it returns.
 */

import type { FastifyRequest } from 'fastify';

/**
 * Node types that execute commands, scripts or containers on the host, and DB samplers:
 * a DB sampler connects with the API server's own network position, so it reaches
 * whatever the server reaches (including the TestCraft database itself).
 */
export const HOST_NODE_TYPES: ReadonlySet<string> = new Set([
  'shell-command',
  'docker-run',
  'docker-stop',
  'k8s-pod',
  'script-sampler',
  'jsr223-preprocessor',
  'jsr223-postprocessor',
  'jsr223-assertion',
  'postgresql-request',
  'yugabyte-request',
  'database-request',
  'jdbc-request',
]);

/** True when the caller's effective scopes allow host access ("host" or "admin"). */
export function hasHostAccess(request: FastifyRequest): boolean {
  const scopes = request.scopes ?? [];
  return scopes.includes('host') || scopes.includes('admin');
}

/** True when the caller has the "admin" scope (dev mode included): DB samplers may reach the app database. */
export function isAdmin(request: FastifyRequest): boolean {
  return (request.scopes ?? []).includes('admin');
}

/** The first enabled node in the tree whose type needs host access, else undefined. */
function findHostNode(nodes: unknown[]): { name: string; type: string } | undefined {
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') continue;
    const node = raw as { type?: unknown; name?: unknown; enabled?: unknown; children?: unknown };
    if (node.enabled === false) continue;
    const type = typeof node.type === 'string' ? node.type : '';
    if (HOST_NODE_TYPES.has(type)) {
      const name = typeof node.name === 'string' && node.name ? node.name : type;
      return { name, type };
    }
    if (Array.isArray(node.children)) {
      const found = findHostNode(node.children);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Returns `Node "<name>" (<type>) needs the "host" scope` for the first enabled node
 * that needs host access when the caller has neither "host" nor "admin", else undefined.
 * Nodes with enabled=false (and their children) are skipped.
 */
export function hostAccessError(request: FastifyRequest, nodes: unknown[]): string | undefined {
  if (hasHostAccess(request)) return undefined;
  const found = findHostNode(nodes);
  if (!found) return undefined;
  return `Node "${found.name}" (${found.type}) needs the "host" scope`;
}
