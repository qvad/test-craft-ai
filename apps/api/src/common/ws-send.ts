/**
 * WebSocket helpers for the event streams: backpressure and liveness.
 *
 * - sendJson: send one JSON message, or close a consumer that is too far behind
 *   (close code 1013 "Try again later"), so a paused client cannot grow the API heap.
 * - keepAlive: ping on an interval and terminate a peer that did not answer the last ping.
 */

import type { WebSocket } from 'ws';

/** Default limit of unsent bytes per socket before the consumer is closed: 8 MiB. */
export const DEFAULT_MAX_BUFFERED = 8 * 1024 * 1024;

/** Default ping interval: 30 s. */
export const DEFAULT_KEEPALIVE_MS = 30_000;

/**
 * Send `data` as JSON when the socket is open. When the socket already holds more than
 * `maxBuffered` unsent bytes, close it with 1013 ("Client too slow") instead.
 * Returns true when the message was handed to the socket.
 */
export function sendJson(socket: WebSocket, data: unknown, maxBuffered = DEFAULT_MAX_BUFFERED): boolean {
  if (socket.readyState !== 1) return false;
  if (socket.bufferedAmount > maxBuffered) {
    socket.close(1013, 'Client too slow');
    return false;
  }
  socket.send(JSON.stringify(data));
  return true;
}

/**
 * Ping the peer every `intervalMs`. A peer that sent no pong since the previous ping is
 * terminated. Returns a stop function; the timer also stops when the socket closes.
 */
export function keepAlive(socket: WebSocket, intervalMs = DEFAULT_KEEPALIVE_MS): () => void {
  let alive = true;
  const onPong = () => {
    alive = true;
  };
  socket.on('pong', onPong);
  const timer = setInterval(() => {
    if (socket.readyState !== 1) return;
    if (!alive) {
      stop();
      socket.terminate();
      return;
    }
    alive = false;
    try {
      socket.ping();
    } catch {
      // a socket that cannot be pinged is closing; the close handler cleans up
    }
  }, intervalMs);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    socket.off('pong', onPong);
  };
  socket.once('close', stop);
  return stop;
}
