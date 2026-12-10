/**
 * DB sampler target check (B-1, accident prevention).
 *
 * The `host` scope is the real gate for DB samplers. This check also refuses a non-admin
 * caller whose DB sampler points at the TestCraft database itself (same port and an address
 * of the app DB host, or loopback on both sides, or a local interface when the app DB is on
 * loopback). The sampler then connects to the checked IP, so DNS cannot change between the
 * check and the connect; TLS still checks the original host name (`servername`).
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { config } from '../../config/index.js';

export const APP_DATABASE_MESSAGE = 'This address is the TestCraft database; only an admin can query it';

export class AppDatabaseError extends Error {
  constructor() {
    super(APP_DATABASE_MESSAGE);
    this.name = 'AppDatabaseError';
  }
}

export interface DbTarget {
  /** The address to connect to (an IP after the check, or the host as given for admins). */
  host: string;
  /** The host as written in the plan, for TLS `servername`. */
  servername: string;
}

function isLoopback(address: string): boolean {
  if (net.isIPv4(address)) return address.startsWith('127.');
  const lower = address.toLowerCase();
  return lower === '::1' || lower.startsWith('::ffff:127.');
}

function normalize(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith('::ffff:') && net.isIPv4(lower.slice(7)) ? lower.slice(7) : lower;
}

async function lookupAll(host: string): Promise<string[]> {
  if (net.isIP(host)) return [normalize(host)];
  const found = await dns.lookup(host, { all: true, verbatim: true });
  return found.map((a) => normalize(a.address));
}

function localAddresses(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) out.add(normalize(item.address));
  }
  // The unspecified address reaches local listeners too.
  out.add('0.0.0.0');
  out.add('::');
  return out;
}

/**
 * Resolve a DB sampler's host and refuse the TestCraft database unless `allowAppDatabase`.
 * Throws AppDatabaseError for the app database, and the DNS error for an unknown host.
 */
export async function resolveDbTarget(
  host: string,
  port: number,
  options: { allowAppDatabase?: boolean } = {}
): Promise<DbTarget> {
  if (options.allowAppDatabase) return { host, servername: host };
  const addresses = await lookupAll(host);
  if (addresses.length === 0) throw new Error(`Cannot resolve host "${host}"`);
  if (port === config.database.port) {
    let appAddresses: string[] = [];
    try {
      appAddresses = await lookupAll(config.database.host);
    } catch {
      // The app DB host does not resolve here: compare by name only.
      appAddresses = [];
    }
    const appSet = new Set(appAddresses);
    const appLoopback = appAddresses.some(isLoopback) || config.database.host.toLowerCase() === 'localhost';
    const local = appLoopback ? localAddresses() : new Set<string>();
    const hit = host.toLowerCase() === config.database.host.toLowerCase()
      || addresses.some((a) => appSet.has(a))
      || (appLoopback && addresses.some((a) => isLoopback(a) || local.has(a)));
    if (hit) throw new AppDatabaseError();
  }
  return { host: addresses[0], servername: host };
}
