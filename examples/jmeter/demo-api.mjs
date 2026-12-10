#!/usr/bin/env node
/**
 * Small HTTP API used as the target of examples/jmeter/shop-api-suite.jmx.
 *
 *   node examples/jmeter/demo-api.mjs [port]     (default port 18080)
 *
 * Endpoints:
 *   GET  /health            {"status":"ok"}
 *   POST /login             {"username","password"} -> {"token"} and a "session" cookie
 *   GET  /items             Bearer token required -> {"items":[{id,name,price}]}
 *   GET  /items/:id         Bearer token required -> one item, 404 when unknown
 *   GET  /session           "session" cookie required -> {"user"}
 *   GET  /stats             request counters, used by tests to verify what was sent
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const USERS = { alice: 'alice-pass', bob: 'bob-pass', carol: 'carol-pass' };
const ITEMS = [
  { id: 101, name: 'Copper kettle', price: 42 },
  { id: 102, name: 'Pine shelf', price: 120 },
  { id: 103, name: 'Brass lamp', price: 65 },
];

export function createDemoApi() {
  const tokens = new Map();
  const sessions = new Map();
  const stats = { requests: 0, byRoute: {}, userAgents: {}, logins: {} };

  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };

  const userFromToken = (req) => {
    const auth = req.headers.authorization ?? '';
    const match = /^Bearer (.+)$/.exec(auth);
    return match ? tokens.get(match[1]) : undefined;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname.replace(/\/\d+$/, '/:id')}`;
    if (url.pathname !== '/stats') {
      stats.requests++;
      stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
      const agent = String(req.headers['x-client'] ?? 'none');
      stats.userAgents[agent] = (stats.userAgents[agent] ?? 0) + 1;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { status: 'ok', time: Date.now() });
      }
      if (req.method === 'GET' && url.pathname === '/stats') {
        return send(res, 200, stats);
      }
      if (req.method === 'POST' && url.pathname === '/login') {
        let creds;
        try { creds = JSON.parse(body); } catch { return send(res, 400, { error: 'invalid json' }); }
        if (!creds || USERS[creds.username] !== creds.password) {
          return send(res, 401, { error: 'bad credentials' });
        }
        const token = randomUUID();
        const session = randomUUID();
        tokens.set(token, creds.username);
        sessions.set(session, creds.username);
        stats.logins[creds.username] = (stats.logins[creds.username] ?? 0) + 1;
        return send(res, 200, { token, user: creds.username }, { 'Set-Cookie': `session=${session}; Path=/; HttpOnly` });
      }
      if (req.method === 'GET' && url.pathname === '/session') {
        const cookie = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie ?? '');
        const user = cookie ? sessions.get(cookie[1]) : undefined;
        return user ? send(res, 200, { user }) : send(res, 401, { error: 'no session' });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/items')) {
        const user = userFromToken(req);
        if (!user) return send(res, 401, { error: 'missing or invalid token' });
        const id = url.pathname.split('/')[2];
        if (!id) return send(res, 200, { items: ITEMS, user });
        const item = ITEMS.find((candidate) => String(candidate.id) === id);
        return item ? send(res, 200, item) : send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found', path: url.pathname });
    });
  });

  return { server, stats };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 18080);
  const { server } = createDemoApi();
  server.listen(port, '127.0.0.1', () => {
    console.log(`demo api listening on http://127.0.0.1:${port}`);
  });
}
