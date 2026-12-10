#!/usr/bin/env node
/**
 * TestCraft MCP server over stdio.
 *
 * Env:
 *   TESTCRAFT_API_URL  API base URL, default http://localhost:3000
 *   TESTCRAFT_API_KEY  optional, sent as the X-API-Key header
 *
 * The server exits within 1 s after stdin ends or the transport closes. In-flight run_plan
 * calls stop polling; their runs keep going on the API. A message over MAX_MESSAGE_BYTES (10 MB)
 * closes the transport, and the close line on stderr says so. stdout carries the protocol, so
 * every log line goes to stderr.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, MAX_MESSAGE_BYTES } from './server.js';

async function main(): Promise<void> {
  const shutdown = new AbortController();
  const server = createServer({
    apiUrl: process.env.TESTCRAFT_API_URL || 'http://localhost:3000',
    apiKey: process.env.TESTCRAFT_API_KEY || undefined,
    shutdownSignal: shutdown.signal,
  });
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_MESSAGE_BYTES });

  let lastError: string | undefined;
  let closing = false;
  const close = (reason: string) => {
    if (closing) return;
    closing = true;
    console.error(`testcraft-mcp: transport closed (${lastError ?? reason})`);
    shutdown.abort();
    server.close().catch(() => undefined);
    // Exit when the aborted work has settled, or after 1 s at the latest.
    setTimeout(() => process.exit(0), 1000).unref();
  };

  // Parse errors, oversized messages (over 10 MB) and transport errors: log them, never silently.
  server.server.onerror = (err) => {
    // An oversized message closes the transport right after this call: name it as the reason.
    lastError = /ReadBuffer exceeded maximum size/.test(err.message)
      ? `a message is over the ${MAX_MESSAGE_BYTES / 1024 / 1024} MB limit: ${err.message}; pass large plans with filePath`
      : err.message;
    setImmediate(() => (lastError = undefined));
    console.error('testcraft-mcp:', err.message);
  };
  server.server.onclose = () => close('connection closed');
  process.stdin.on('end', () => close('stdin ended'));
  process.stdin.on('close', () => close('stdin closed'));
  // The client is gone: nothing can be reported any more.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    console.error('testcraft-mcp: stdout error:', err.message);
  });

  await server.connect(transport);
}

main().catch((err) => {
  // stdout carries the protocol; log to stderr only.
  console.error('testcraft-mcp failed to start:', err);
  process.exit(1);
});
