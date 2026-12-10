// Fixture server for the feature check: HTTP on PORT, TCP echo on PORT+1,
// WebSocket echo on PORT+2. Counts hits per tag so controller behaviour can be checked.
//
//   node examples/feature-check/server.mjs [port]      (default 18090)
import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';

export const XML = '<shop><item id="1"><name>brass lamp</name><price>40</price></item><item id="2"><name>oak desk</name><price>250</price></item></shop>';
export const HTML = '<html><head><title>Shop</title></head><body><h1 class="title">Brass lamp</h1><a id="next" href="/items/2">next</a></body></html>';
export const JSON_BODY = { status: 'ok', count: 2, items: [{ id: 1, name: 'brass lamp' }, { id: 2, name: 'oak desk' }], token: 'tok-123' };

export function startFixtures(port = 18090) {
  let hits = {};

  const send = (res, status, body, type = 'application/json') => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (p === '/json') return send(res, 200, JSON_BODY);
      if (p === '/xml') return send(res, 200, XML, 'application/xml');
      if (p === '/bad-xml') return send(res, 200, '<shop><item></shop>', 'application/xml');
      if (p === '/html') return send(res, 200, HTML, 'text/html');
      if (p === '/text') return send(res, 200, 'hello feature check', 'text/plain');
      if (p.startsWith('/status/')) return send(res, Number(p.split('/')[2]) || 500, { status: Number(p.split('/')[2]) });
      if (p === '/slow') return setTimeout(() => send(res, 200, { slept: Number(url.searchParams.get('ms')) }), Number(url.searchParams.get('ms')) || 0);
      if (p === '/echo') return send(res, 200, { value: url.searchParams.get('v'), method: req.method, body, header: req.headers['x-check'] ?? null });
      if (p.startsWith('/hit/')) {
        const tag = decodeURIComponent(p.slice(5));
        hits[tag] = (hits[tag] ?? 0) + 1;
        return send(res, 200, { tag, n: hits[tag] });
      }
      if (p === '/hits') return send(res, 200, hits);
      if (p === '/reset') { hits = {}; return send(res, 200, { ok: true }); }
      if (p === '/graphql' && req.method === 'POST') {
        const { query } = JSON.parse(body || '{}');
        if (/\{\s*shop\s*\{\s*name\s*\}\s*\}/.test(query ?? '')) return send(res, 200, { data: { shop: { name: 'Fixture shop' } } });
        return send(res, 200, { errors: [{ message: `Cannot query: ${query}` }] });
      }
      return send(res, 404, { error: 'not found', path: p });
    });
  });

  const tcp = net.createServer((socket) => socket.on('data', (d) => { socket.write(`echo:${d}`); socket.end(); }));
  const wss = new WebSocketServer({ port: port + 2, host: '127.0.0.1' });
  wss.on('connection', (ws) => ws.on('message', (m) => ws.send(`echo:${m}`)));

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => tcp.listen(port + 1, '127.0.0.1', () => resolve({
      close: () => Promise.all([
        new Promise((r) => server.close(r)), new Promise((r) => tcp.close(r)), new Promise((r) => wss.close(r)),
      ]),
    })));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2]) || 18090;
  await startFixtures(port);
  console.log(`fixtures: http ${port}, tcp ${port + 1}, ws ${port + 2}`);
}
