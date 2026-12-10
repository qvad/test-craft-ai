/**
 * Node testing routes: run one node on its own (POST /test/node) and list the
 * supported node types. The executor lives in executor.ts.
 */

import type { FastifyInstance } from 'fastify';
import { logger } from '../../common/logger.js';
import { hostAccessError, isAdmin } from '../auth/host-access.js';
import { EXECUTABLE_NODE_TYPES, PLAN_ONLY_NODE_TYPES, executeNodeTest } from './executor.js';

export { executeNodeTest } from './executor.js';

interface TestNodeRequest {
  nodeType: string;
  config: Record<string, unknown>;
  inputs?: Record<string, unknown>;
}

interface LogEntry {
  level: string;
  message: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

const CATEGORY_OF: Record<string, string> = {
  samplers: 'sampler',
  containers: 'container',
  timers: 'timer',
  assertions: 'assertion',
  extractors: 'extractor',
  processors: 'processor',
  threadGroups: 'thread-group',
  controllers: 'controller',
  config: 'config',
};

export async function testingRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: TestNodeRequest }>('/test/node', async (request, reply) => {
    const startTime = Date.now();
    const logs: LogEntry[] = [];
    const addLog = (level: string, message: string, metadata?: Record<string, unknown>) => {
      logs.push({ level, message, timestamp: new Date().toISOString(), metadata });
    };

    const { nodeType, config, inputs } = request.body ?? ({} as TestNodeRequest);
    if (!nodeType) {
      return reply.status(400).send({ error: 'nodeType is required' });
    }
    const hostError = hostAccessError(request, [{ type: nodeType, name: config?.name }]);
    if (hostError) {
      return reply.status(403).send({ error: 'Forbidden', message: hostError });
    }

    try {
      const result = await executeNodeTest(nodeType, config ?? {}, inputs ?? {}, addLog, {
        // Only an admin (dev mode included) may point a DB sampler at the TestCraft database.
        allowAppDatabase: isAdmin(request),
      });
      return reply.send({
        nodeType,
        status: result.status,
        output: result.output,
        error: result.error,
        duration: Date.now() - startTime,
        extractedValues: result.extractedValues,
        logs,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      logger.error({ err, nodeType }, 'Node test failed');
      return reply.status(500).send({
        nodeType,
        status: 'error',
        output: null,
        error: message,
        duration: Date.now() - startTime,
        logs,
      });
    }
  });

  app.get('/test/node-types', async (_request, reply) => {
    const categories: Record<string, readonly string[]> = { ...EXECUTABLE_NODE_TYPES };
    for (const [key, types] of Object.entries(PLAN_ONLY_NODE_TYPES)) {
      categories[key] = [...(categories[key] ?? []), ...types];
    }
    const nodeTypes = Object.entries(categories).flatMap(([key, types]) =>
      types.map((type) => ({
        type,
        category: CATEGORY_OF[key] ?? key,
        planOnly: (Object.values(PLAN_ONLY_NODE_TYPES) as ReadonlyArray<readonly string[]>).some((list) => list.includes(type)),
      }))
    );
    return reply.send({ categories, nodeTypes });
  });
}
