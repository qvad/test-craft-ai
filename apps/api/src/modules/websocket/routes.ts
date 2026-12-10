import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { logger } from '../../common/logger.js';
import { subscribeToPlanRun } from '../hocon/plan-runner.js';
import { watchCredential } from '../auth/auth.plugin.js';
import { sendJson, keepAlive } from '../../common/ws-send.js';

interface ClientSubscription {
  executions: Set<string>;
  validations: Set<string>;
  /** Plan-run listeners of this client, by execution id. */
  planRuns: Map<string, () => void>;
}

interface WSMessage {
  type: string;
  executionId?: string;
  nodeId?: string;
}

// Track connected clients and their subscriptions
const clients = new Map<WebSocket, ClientSubscription>();

/**
 * Broadcast an event to all clients subscribed to a specific execution
 */
export function broadcastExecutionEvent(executionId: string, event: unknown): void {
  clients.forEach((subscription, ws) => {
    if (subscription.executions.has(executionId) && ws.readyState === 1) {
      sendJson(ws, event);
    }
  });
}

/**
 * Broadcast an event to all clients subscribed to a specific validation
 */
export function broadcastValidationEvent(nodeId: string, event: unknown): void {
  clients.forEach((subscription, ws) => {
    if (subscription.validations.has(nodeId) && ws.readyState === 1) {
      sendJson(ws, event);
    }
  });
}

/**
 * Broadcast an event to all connected clients
 */
export function broadcastToAll(event: unknown): void {
  clients.forEach((_, ws) => {
    if (ws.readyState === 1) {
      sendJson(ws, event);
    }
  });
}

export async function websocketRoutes(app: FastifyInstance): Promise<void> {
  // `?token=` (JWT or API key) on the upgrade request is checked by the auth plugin
  // (modules/auth/auth.plugin.ts): browsers cannot set headers on new WebSocket().
  app.get('/ws', { websocket: true }, (socket: WebSocket, req: FastifyRequest) => {
    logger.info('WebSocket client connected');
    // Close the socket when its key is revoked or its user deactivated (re-checked every 30 s)
    const stopWatch = watchCredential(req, socket);
    // Ping every 30 s; a peer that does not answer is terminated (the close handler cleans up).
    keepAlive(socket);

    // Initialize client subscriptions
    const subscription: ClientSubscription = {
      executions: new Set(),
      validations: new Set(),
      planRuns: new Map(),
    };
    clients.set(socket, subscription);
    const stopPlanRuns = () => {
      for (const unsubscribe of subscription.planRuns.values()) unsubscribe();
      subscription.planRuns.clear();
    };

    // Handle incoming messages
    socket.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString()) as WSMessage;

        switch (message.type) {
          case 'subscribe:execution':
            if (message.executionId) {
              const executionId = message.executionId;
              subscription.executions.add(executionId);
              // Plan runs: send the events recorded so far, then each new one (same events
              // as /api/v1/executions/:id/stream), tagged with the execution id.
              if (!subscription.planRuns.has(executionId)) {
                const unsubscribe = subscribeToPlanRun(executionId, (event) => {
                  sendJson(socket, { executionId, ...event });
                });
                if (unsubscribe) subscription.planRuns.set(executionId, unsubscribe);
              }
              logger.info({ executionId }, 'Client subscribed to execution');
            }
            break;

          case 'unsubscribe:execution':
            if (message.executionId) {
              subscription.planRuns.get(message.executionId)?.();
              subscription.planRuns.delete(message.executionId);
              subscription.executions.delete(message.executionId);
              logger.info({ executionId: message.executionId }, 'Client unsubscribed from execution');
            }
            break;

          case 'subscribe:validation':
            if (message.nodeId) {
              subscription.validations.add(message.nodeId);
              logger.info({ nodeId: message.nodeId }, 'Client subscribed to validation');
            }
            break;

          case 'unsubscribe:validation':
            if (message.nodeId) {
              subscription.validations.delete(message.nodeId);
              logger.info({ nodeId: message.nodeId }, 'Client unsubscribed from validation');
            }
            break;

          case 'ping':
            sendJson(socket, { type: 'pong' });
            break;

          default:
            logger.warn({ type: message.type }, 'Unknown WebSocket message type');
        }
      } catch (err) {
        logger.error({ err }, 'Failed to parse WebSocket message');
      }
    });

    // Handle client disconnect
    socket.on('close', () => {
      stopWatch();
      stopPlanRuns();
      clients.delete(socket);
      logger.info('WebSocket client disconnected');
    });

    // Handle errors
    socket.on('error', (err) => {
      logger.error({ err }, 'WebSocket error');
      stopWatch();
      stopPlanRuns();
      clients.delete(socket);
    });

    // Send connection confirmation
    socket.send(JSON.stringify({ type: 'connected', timestamp: Date.now() }));
  });
}
