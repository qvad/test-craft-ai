/**
 * HOCON Test Plan API Routes
 *
 * - CRUD for stored plans (HOCON text or a JSON plan object)
 * - JMeter (.jmx) import
 * - Validation, execution, cancel, run list, live event stream and reports
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { parseHocon, serializeToHocon, validateTestPlan } from './parser.js';
import { HoconSyntaxError, checkNestingDepth } from './hocon-syntax.js';
import { TestPlanStorage, InvalidPlanError, PlanVersionConflictError } from './storage.js';
import { logger } from '../../common/logger.js';
import {
  startPlanRun,
  subscribeToPlanRun,
  getPlanRunReport,
  cancelPlanRun,
  listPlanRuns,
  getPlanRunStatus,
  runningPlanCount,
  MAX_CONCURRENT_RUNS,
} from './plan-runner.js';
import { importJmx, JmxImportError, type ImportedNode } from '../jmeter/jmx-importer.js';
import { isReportFormat, unknownFormatMessage } from '../reporting/report-generator.js';
import { hostAccessError, isAdmin } from '../auth/host-access.js';
import { watchCredential } from '../auth/auth.plugin.js';
import { sendJson, keepAlive } from '../../common/ws-send.js';

const storage = new TestPlanStorage();

/** A plan given as HOCON text, as a JSON object, or as the id of a stored plan. */
interface PlanSource {
  hoconContent?: string;
  plan?: Record<string, unknown>;
  planId?: string;
}

interface ImportBody {
  hoconContent: string;
  nameOverride?: string;
  tags?: string[];
  /** false: parse and validate only; nothing is stored. Default true. */
  save?: boolean;
}

interface ImportJmxBody {
  jmxContent: string;
  name?: string;
  save?: boolean;
  tags?: string[];
  /** CSV files referenced by CSV Data Set Config elements: file name → file content. */
  files?: Record<string, string>;
}

interface ValidateBody extends PlanSource {
  environment?: string;
  variables?: Record<string, string>;
}

interface ListQuery {
  page?: number;
  limit?: number;
  search?: string;
  tags?: string | string[];
}

interface ExecuteBody extends PlanSource {
  environment?: string;
  variables?: Record<string, string>;
}

class HttpError extends Error {
  constructor(
    public statusCode: number,
    public body: Record<string, unknown>
  ) {
    super(String(body.error ?? 'error'));
  }
}

/**
 * Resolve a plan from the request body. Returns the plan object, its HOCON text, the
 * validator's warnings and, for a stored plan, its id and version.
 * Throws HttpError (400/404) for missing, unparsable or invalid plans.
 */
async function resolvePlan(
  source: PlanSource
): Promise<{ plan: any; hoconContent: string; planId?: string; planVersion?: number; warnings: string[] }> {
  let plan: any;
  let hoconContent: string;
  let planId: string | undefined;
  let planVersion: number | undefined;

  if (source.plan && typeof source.plan === 'object') {
    plan = source.plan;
    // A deeply nested JSON plan would overflow the validator, the serializer or the runner.
    try {
      checkNestingDepth(plan);
    } catch (err) {
      throw new HttpError(400, { error: 'Plan is nested too deeply', details: (err as Error).message });
    }
    // Validate first: serializing a plan without a nodes array throws a TypeError.
    const validation = validateTestPlan(plan);
    if (!validation.valid) {
      throw new HttpError(400, { error: 'Validation failed', errors: validation.errors, warnings: validation.warnings });
    }
    try {
      hoconContent = serializeToHocon(plan);
    } catch (err) {
      throw new HttpError(400, { error: 'Plan cannot be converted to HOCON', details: (err as Error).message });
    }
  } else if (typeof source.hoconContent === 'string' && source.hoconContent.trim()) {
    hoconContent = source.hoconContent;
    try {
      plan = parseHocon(hoconContent).testcraft?.plan;
    } catch (err) {
      throw new HttpError(400, { error: 'Failed to parse HOCON', details: (err as Error).message });
    }
    if (!plan) {
      throw new HttpError(400, { error: 'Invalid HOCON: missing testcraft.plan section' });
    }
  } else if (source.planId) {
    const stored = await storage.get(source.planId);
    if (!stored) {
      throw new HttpError(404, { error: 'Test plan not found', id: source.planId });
    }
    planId = stored.id;
    planVersion = stored.version;
    hoconContent = stored.hoconContent;
    try {
      plan = parseHocon(hoconContent).testcraft?.plan;
    } catch (err) {
      throw new HttpError(400, { error: 'Stored plan does not parse', details: (err as Error).message });
    }
  } else {
    throw new HttpError(400, { error: 'Give one of: plan (JSON object), hoconContent (text) or planId' });
  }

  const validation = validateTestPlan(plan);
  if (!validation.valid) {
    throw new HttpError(400, { error: 'Validation failed', errors: validation.errors, warnings: validation.warnings });
  }
  return { plan, hoconContent, planId, planVersion, warnings: validation.warnings };
}

/** Validator warning that is noise for a run: the runner defaults the version itself. */
const MISSING_VERSION_WARNING = 'Missing version, will default to 1.0';

/** Errors caused by the request content (bad HOCON or plan), as opposed to server failures. */
function isClientError(err: unknown): boolean {
  return err instanceof InvalidPlanError || err instanceof HoconSyntaxError;
}

function sendError(reply: FastifyReply, err: unknown, fallback: string) {
  if (err instanceof HttpError) {
    return reply.status(err.statusCode).send(err.body);
  }
  if (isClientError(err)) {
    return reply.status(400).send({ error: fallback, details: (err as Error).message });
  }
  logger.error({ err }, fallback);
  return reply.status(500).send({ error: fallback, details: (err as Error).message });
}

/**
 * Write name, description and tags overrides into the HOCON text, so runs, exports and
 * clones carry them. Returns the text unchanged when no override differs from it.
 */
function applyOverrides(
  hoconContent: string,
  overrides: { name?: string; description?: string; tags?: string[] }
): string {
  const plan = parseHocon(hoconContent).testcraft?.plan;
  if (!plan) return hoconContent;
  const next = { ...plan };
  let changed = false;
  if (typeof overrides.name === 'string' && overrides.name.trim() && overrides.name !== plan.name) {
    next.name = overrides.name;
    changed = true;
  }
  // "" clears the description (the serializer omits an empty one).
  if (typeof overrides.description === 'string' && overrides.description !== (plan.description ?? '')) {
    next.description = overrides.description || undefined;
    changed = true;
  }
  if (Array.isArray(overrides.tags) && JSON.stringify(overrides.tags) !== JSON.stringify(plan.tags ?? [])) {
    next.tags = overrides.tags.map(String);
    changed = true;
  }
  return changed ? serializeToHocon(next) : hoconContent;
}

/**
 * Put the content of uploaded CSV files into csv-data-set nodes (config.data). Clients key each
 * file by the path the user gave. A data set's filename is matched, in this order, by:
 * 1. the exact key,
 * 2. the one key where one path ends with the other at a "/" boundary
 *    (/home/u/p/data/a/users.csv and data/a/users.csv),
 * 3. the one key with the same file name.
 * When several keys share the file name and neither rule 1 nor rule 2 decides, the data set
 * stays empty with a warning. Returns warnings for data sets whose file was not given.
 */
export function embedCsvFiles(nodes: ImportedNode[], files: Record<string, string>): string[] {
  const warnings: string[] = [];
  const keys = Object.keys(files);
  const find = (filename: string): { content?: string; ambiguous?: string[] } => {
    const wanted = toSlashes(filename);
    const exact = keys.find((key) => toSlashes(key) === wanted);
    if (exact !== undefined) return { content: files[exact] };
    const suffix = keys.filter((key) => {
      const k = toSlashes(key);
      return k.endsWith(`/${wanted}`) || wanted.endsWith(`/${k}`);
    });
    if (suffix.length === 1) return { content: files[suffix[0]] };
    const sameName = keys.filter((key) => baseName(key) === baseName(wanted));
    if (sameName.length === 1) return { content: files[sameName[0]] };
    return sameName.length > 1 ? { ambiguous: sameName } : {};
  };
  const visit = (list: ImportedNode[]) => {
    for (const node of list) {
      if (node.type === 'csv-data-set' && node.config) {
        const filename = String(node.config.filename ?? '');
        const match = find(filename);
        if (match.content !== undefined) {
          node.config.data = match.content;
        } else if (match.ambiguous) {
          warnings.push(
            `CSV file "${baseName(filename)}" for "${node.name}" matches several uploaded files (${match.ambiguous.join(', ')}); pass paths that match the filename in the plan`
          );
        } else if (node.config.data === undefined) {
          warnings.push(`CSV file "${filename}" for "${node.name}" was not uploaded: the data set is empty until you add its data`);
        }
      }
      if (node.children) visit(node.children);
    }
  };
  visit(nodes);
  return warnings;
}

function toSlashes(file: string): string {
  return file.replace(/\\/g, '/');
}

function baseName(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}

export async function hoconRoutes(fastify: FastifyInstance): Promise<void> {
  /**
   * Create a plan from a JSON plan object or HOCON text
   */
  fastify.post('/plans', async (
    request: FastifyRequest<{ Body: PlanSource & { tags?: string[] } }>,
    reply: FastifyReply
  ) => {
    try {
      const { plan, hoconContent } = await resolvePlan({ plan: request.body?.plan, hoconContent: request.body?.hoconContent });
      const updated = await storage.save(applyOverrides(hoconContent, { tags: request.body?.tags }), {
        author: request.user?.email ?? 'api-user',
      });
      return reply.status(201).send({
        id: updated.id,
        name: updated.name,
        version: updated.version,
        tags: updated.tags,
        nodeCount: plan.nodes?.length || 0,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      });
    } catch (err) {
      return sendError(reply, err, 'Failed to create plan');
    }
  });

  /**
   * Import a HOCON test plan
   */
  fastify.post('/plans/import', async (
    request: FastifyRequest<{ Body: ImportBody }>,
    reply: FastifyReply
  ) => {
    const { hoconContent, nameOverride, tags, save = true } = request.body ?? ({} as ImportBody);
    try {
      const { plan, warnings } = await resolvePlan({ hoconContent });
      if (save === false) {
        // Preview: parse and validate only; the client stores the plan later (POST /plans).
        const name = typeof nameOverride === 'string' && nameOverride.trim() ? nameOverride : plan.name;
        return reply.status(200).send({
          name,
          nodeCount: plan.nodes?.length || 0,
          warnings,
          plan: { ...plan, name, ...(Array.isArray(tags) ? { tags: tags.map(String) } : {}) },
        });
      }
      const updated = await storage.save(applyOverrides(hoconContent, { name: nameOverride, tags }), {
        author: request.user?.email ?? 'api-user',
      });

      logger.info({ planId: updated.id, name: updated.name }, 'Test plan imported');

      return reply.status(201).send({
        id: updated.id,
        name: updated.name,
        version: updated.version,
        tags: updated.tags,
        nodeCount: plan.nodes?.length || 0,
        createdAt: updated.createdAt,
      });
    } catch (err) {
      return sendError(reply, err, 'Failed to parse HOCON');
    }
  });

  /**
   * Import a JMeter .jmx test plan. With save=false the converted plan is returned without storing it.
   */
  fastify.post('/plans/import-jmx', async (
    request: FastifyRequest<{ Body: ImportJmxBody }>,
    reply: FastifyReply
  ) => {
    const { jmxContent, name, save = true, tags, files } = request.body ?? ({} as ImportJmxBody);
    if (typeof jmxContent !== 'string' || !jmxContent.trim()) {
      return reply.status(400).send({ error: 'jmxContent is required' });
    }
    try {
      const result = importJmx(jmxContent, { name });
      const warnings = [...result.warnings, ...embedCsvFiles(result.plan.nodes, files ?? {})];
      if (Array.isArray(tags)) result.plan.tags = tags;
      const hoconContent = serializeToHocon(result.plan);

      let id: string | undefined;
      if (save) {
        const stored = await storage.save(hoconContent, { author: 'jmx-import' });
        id = stored.id;
      }
      logger.info({ planId: id, name: result.plan.name, stats: result.stats }, 'JMeter plan imported');

      return reply.status(save ? 201 : 200).send({
        id,
        name: result.plan.name,
        plan: result.plan,
        hoconContent,
        warnings,
        stats: result.stats,
      });
    } catch (err) {
      if (err instanceof JmxImportError) {
        return reply.status(400).send({ error: err.message });
      }
      // Safety net below the importer's own depth check: a plan too deep to convert is the
      // request's fault, not a server error.
      if (err instanceof RangeError && /call stack/i.test(err.message)) {
        return reply.status(400).send({ error: 'JMX plan is nested too deeply', details: err.message });
      }
      return sendError(reply, err, 'Failed to import JMeter plan');
    }
  });

  /**
   * Export a test plan. Returns JSON { id, name, version, hoconContent }; ?format=hocon returns the text.
   */
  fastify.get('/plans/:id/export', async (
    request: FastifyRequest<{ Params: { id: string }; Querystring: { format?: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const plan = await storage.get(id);
    if (!plan) {
      return reply.status(404).send({ error: 'Test plan not found', id });
    }
    if (request.query.format === 'hocon') {
      return reply
        .type('text/plain; charset=utf-8')
        .header('content-disposition', `attachment; filename="${plan.name.replace(/[^\w.-]+/g, '_')}.conf"`)
        .send(plan.hoconContent);
    }
    return reply.send({
      id: plan.id,
      name: plan.name,
      version: plan.version,
      hoconContent: plan.hoconContent,
    });
  });

  /**
   * List test plans
   */
  fastify.get('/plans', async (
    request: FastifyRequest<{ Querystring: ListQuery }>,
    reply: FastifyReply
  ) => {
    const page = Math.max(1, Number(request.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 20));
    const { search, tags } = request.query;
    const tagArray = tags ? (Array.isArray(tags) ? tags : tags.split(',')) : undefined;

    const result = await storage.list({
      limit,
      offset: (page - 1) * limit,
      search,
      tags: tagArray,
    });

    return reply.send({
      items: result.items.map((plan: any) => ({
        id: plan.id,
        name: plan.name,
        description: plan.description,
        version: plan.version,
        tags: plan.tags,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
      })),
      total: result.total,
      page,
      limit,
      totalPages: Math.ceil(result.total / limit),
    });
  });

  /**
   * Runs started with POST /plans/execute since the server started (newest first)
   */
  fastify.get('/plans/executions', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ items: listPlanRuns() });
  });

  /**
   * Get a test plan by ID
   */
  fastify.get('/plans/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const plan = await storage.get(id);
    if (!plan) {
      return reply.status(404).send({ error: 'Test plan not found', id });
    }
    let parsed: any;
    try {
      parsed = parseHocon(plan.hoconContent).testcraft?.plan ?? {};
    } catch (err) {
      return reply.status(500).send({ error: 'Stored plan does not parse', details: (err as Error).message });
    }
    return reply.send({
      // Every top-level key of the plan (author, environments, connections, ...), so an editor
      // can save the plan back without losing them; the fields below win on name clashes.
      ...parsed,
      id: plan.id,
      name: plan.name,
      description: plan.description,
      version: plan.version,
      tags: plan.tags,
      variables: parsed.variables,
      settings: parsed.settings,
      nodes: parsed.nodes ?? [],
      nodeCount: parsed.nodes?.length || 0,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    });
  });

  /**
   * Update a test plan: a new JSON plan or HOCON text, and/or name, description and tags
   */
  fastify.put('/plans/:id', async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: PlanSource & { name?: string; description?: string; tags?: string[]; expectedVersion?: number };
    }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body ?? {};
    const { expectedVersion } = body;
    if (expectedVersion !== undefined && (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1)) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'expectedVersion must be a positive integer' });
    }

    const existing = await storage.get(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Test plan not found', id });
    }

    try {
      const overrides = { name: body.name, description: body.description, tags: body.tags };
      let newContent: string | undefined;
      if (body.plan || body.hoconContent) {
        ({ hoconContent: newContent } = await resolvePlan({ plan: body.plan, hoconContent: body.hoconContent }));
      }
      // storage.update locks the plan row and passes its current state here, so concurrent
      // PUTs are applied one after the other and none is lost.
      const updated = await storage.update(id, (current) => {
        // Optimistic lock: the row is locked here, so this compares with the latest version.
        if (expectedVersion !== undefined && current.version !== expectedVersion) {
          throw new PlanVersionConflictError(current.version);
        }
        if (newContent !== undefined) return { hoconContent: applyOverrides(newContent, overrides) };
        // Name, description or tags only: same version, content rewritten with the new values.
        // Stored metadata fills what the request leaves out (older plans kept overrides only there).
        const hoconContent = applyOverrides(current.hoconContent, {
          name: overrides.name ?? current.name,
          description: overrides.description ?? current.description,
          tags: overrides.tags ?? current.tags,
        });
        return hoconContent !== current.hoconContent ? { hoconContent } : null;
      }, { createVersion: newContent !== undefined, author: request.user?.email ?? 'api-user' });
      if (!updated) {
        return reply.status(404).send({ error: 'Test plan not found', id });
      }
      return reply.send({
        id: updated.id,
        name: updated.name,
        version: updated.version,
        tags: updated.tags,
        updatedAt: updated.updatedAt,
      });
    } catch (err) {
      if (err instanceof PlanVersionConflictError) {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          message: err.message,
          currentVersion: err.currentVersion,
        });
      }
      return sendError(reply, err, 'Failed to update plan');
    }
  });

  /**
   * Delete a test plan
   */
  fastify.delete('/plans/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const plan = await storage.get(id);
    if (!plan) {
      return reply.status(404).send({ error: 'Test plan not found', id });
    }
    await storage.delete(id);
    logger.info({ planId: id, name: plan.name }, 'Test plan deleted');
    return reply.status(204).send();
  });

  /**
   * Validate a test plan without running it
   */
  fastify.post('/plans/validate', async (
    request: FastifyRequest<{ Body: ValidateBody }>,
    reply: FastifyReply
  ) => {
    const { environment, variables } = request.body ?? {};
    let plan: any;
    try {
      ({ plan } = await resolvePlan(request.body ?? {}));
    } catch (err) {
      if (err instanceof HttpError) {
        const errors = (err.body.errors as string[] | undefined) ??
          [err.body.details ? `${err.body.error}: ${err.body.details}` : String(err.body.error)];
        return reply.status(err.statusCode).send({ valid: false, errors, warnings: err.body.warnings ?? [] });
      }
      if (!isClientError(err)) logger.error({ err }, 'Failed to validate plan');
      return reply.status(isClientError(err) ? 400 : 500).send({ valid: false, errors: [(err as Error).message] });
    }

    const validation = validateTestPlan(plan);
    // The plan is valid, but execute refuses it for this caller: say so before the run.
    const hostDenied = hostAccessError(request, Array.isArray(plan.nodes) ? plan.nodes : []);
    if (hostDenied) {
      validation.warnings.push(`${hostDenied}; running this plan with the current credential will be refused (403)`);
    }
    return reply.send({
      valid: validation.valid,
      errors: validation.errors,
      warnings: validation.warnings,
      executionPlan: {
        name: plan.name,
        description: plan.description,
        environment: environment || 'default',
        nodeCount: plan.nodes?.length || 0,
        nodes: plan.nodes?.map((node: any) => ({ id: node.id, type: node.type, name: node.name })) || [],
        variables: {
          defined: Object.keys(plan.variables || {}),
          provided: Object.keys(variables || {}),
          missing: findMissingVariables(plan, variables),
        },
        warnings: validation.warnings,
      },
    });
  });

  /**
   * Execute a plan (JSON object, HOCON text or stored plan id). The run continues in the background.
   */
  fastify.post('/plans/execute', async (
    request: FastifyRequest<{ Body: ExecuteBody }>,
    reply: FastifyReply
  ) => {
    const { environment, variables } = request.body ?? {};
    try {
      const { plan, planId, planVersion, warnings } = await resolvePlan(request.body ?? {});
      const hostDenied = hostAccessError(request, Array.isArray(plan.nodes) ? plan.nodes : []);
      if (hostDenied) return reply.status(403).send({ error: 'Forbidden', message: hostDenied });
      if (runningPlanCount() >= MAX_CONCURRENT_RUNS) {
        return reply
          .status(429)
          .header('retry-after', '5')
          .send({
            error: 'Too Many Requests',
            message: `${MAX_CONCURRENT_RUNS} plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end`,
          });
      }
      const executionId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // The validator's warnings become "Plan check:" run warnings, so callers that never
      // validate still see them in the run status.
      startPlanRun(executionId, plan, {
        environment,
        variables,
        planId: planId ?? request.body?.planId,
        planVersion,
        planWarnings: warnings.filter((warning) => warning !== MISSING_VERSION_WARNING),
        // Only an admin (dev mode included) may point a DB sampler at the TestCraft database.
        allowAppDatabase: isAdmin(request),
      });

      logger.info({ executionId, planName: plan.name, environment }, 'Execution started');

      return reply.status(202).send({
        executionId,
        status: 'running',
        planName: plan.name,
        nodeCount: plan.nodes?.length || 0,
        environment: environment || 'default',
        streamUrl: `/api/v1/executions/${executionId}/stream`,
      });
    } catch (err) {
      return sendError(reply, err, 'Failed to execute plan');
    }
  });

  /**
   * Cancel a running plan
   */
  fastify.post('/executions/:executionId/cancel', {
    // The body is optional: `Content-Type: application/json` with no body is a plain cancel,
    // not Fastify's 400 "Body cannot be empty".
    onRequest: async (request) => {
      const headers = request.raw.headers;
      if (headers['transfer-encoding'] === undefined && (headers['content-length'] === undefined || headers['content-length'] === '0')) {
        delete headers['content-type'];
      }
    },
  }, async (
    request: FastifyRequest<{ Params: { executionId: string }; Body: { force?: unknown } | undefined }>,
    reply: FastifyReply
  ) => {
    const { executionId } = request.params;
    const body = request.body;
    const force = body && typeof body === 'object' ? body.force : undefined;
    if (force !== undefined && typeof force !== 'boolean') {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'force must be true or false' });
    }
    const status = getPlanRunStatus(executionId);
    if (!status) {
      return reply.status(404).send({ error: 'Execution not found', executionId });
    }
    if (status.status !== 'running') {
      return reply.status(409).send({ error: `Execution already finished (${status.status})`, executionId });
    }
    // The first cancel stops the main phase (teardown still runs); a repeated cancel does not
    // stop the teardown; { force: true } does.
    const result = cancelPlanRun(executionId, { force: force === true });
    if (result === false) {
      return reply.status(409).send({ error: 'Execution already finished', executionId });
    }
    if (result === 'teardown') {
      return reply.status(202).send({
        executionId,
        status: 'teardown',
        message: 'Teardown is running; send {"force": true} to stop it',
      });
    }
    return reply.status(202).send({ executionId, status: 'cancelling' });
  });

  /**
   * Stream the events of a plan run. Events recorded before the client
   * connected are sent first.
   */
  fastify.get('/executions/:executionId/stream', { websocket: true }, (socket, request) => {
    const { executionId } = request.params as { executionId: string };
    let completed = false;
    const unsubscribe = subscribeToPlanRun(executionId, (event) => {
      if (completed) return;
      // A consumer more than 8 MiB behind is closed (1013), so it cannot grow the API heap.
      sendJson(socket, event);
      if ((event as { type?: unknown }).type === 'execution:completed') {
        // The run is over: close the stream normally once the last event is sent.
        completed = true;
        if (socket.readyState === 1) socket.close(1000, 'Execution completed');
      }
    });
    if (!unsubscribe) {
      socket.send(JSON.stringify({ type: 'execution:error', executionId, error: 'Execution not found' }));
      socket.close();
      return;
    }
    // Close the stream when its key is revoked or its user deactivated (re-checked every 30 s)
    const stopWatch = watchCredential(request, socket);
    // Ping every 30 s; a peer that does not answer is terminated.
    const stopKeepAlive = keepAlive(socket);
    const stop = () => {
      stopWatch();
      stopKeepAlive();
      unsubscribe();
    };
    socket.on('close', stop);
    socket.on('error', stop);
  });

  /**
   * Report of a finished plan run
   */
  fastify.get('/executions/:executionId/report', async (
    request: FastifyRequest<{ Params: { executionId: string }; Querystring: { format?: string } }>,
    reply: FastifyReply
  ) => {
    const format = request.query.format || 'json';
    const contentTypes: Record<string, string> = {
      json: 'application/json',
      junit: 'application/xml',
      html: 'text/html',
      markdown: 'text/markdown',
      csv: 'text/csv',
    };
    // isReportFormat checks own values only: "toString" or "constructor" are not formats.
    if (!isReportFormat(format) || !Object.hasOwn(contentTypes, format)) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: unknownFormatMessage(String(format)) });
    }
    const report = getPlanRunReport(request.params.executionId, format);
    if (report === undefined) {
      return reply.status(404).send({ error: 'Execution not found' });
    }
    if (report === null) {
      return reply.status(409).send({ error: 'Execution is still running' });
    }
    return reply.type(`${contentTypes[format]}; charset=utf-8`).send(report);
  });

  /**
   * Clone a test plan
   */
  fastify.post('/plans/:id/clone', async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: { name?: string };
    }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const requested = request.body?.name;

    const original = await storage.get(id);
    if (!original) {
      return reply.status(404).send({
        error: 'Test plan not found',
        id,
      });
    }

    // The name goes into the plan content too, so runs and exports of the clone carry it.
    const name = typeof requested === 'string' && requested.trim() ? requested : `${original.name} (copy)`;
    let plan: any;
    try {
      plan = parseHocon(original.hoconContent).testcraft?.plan;
    } catch (err) {
      return reply.status(400).send({ error: 'Stored plan does not parse', details: (err as Error).message });
    }
    if (!plan) {
      return reply.status(400).send({ error: 'Invalid HOCON: missing testcraft.plan section' });
    }

    // Tags and description come from the stored metadata: plans saved before overrides were
    // written into the content can have metadata that differs from their HOCON text.
    const cloned = await storage.save(
      serializeToHocon({
        ...plan,
        name,
        tags: original.tags,
        ...(original.description ? { description: original.description } : {}),
      }),
      { author: request.user?.email ?? 'api-user' }
    );

    return reply.status(201).send({
      id: cloned.id,
      name: cloned.name,
      clonedFrom: original.id,
    });
  });

  /**
   * Get test plan versions/history
   */
  fastify.get('/plans/:id/history', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    if (!(await storage.get(id))) {
      return reply.status(404).send({ error: 'Test plan not found', id });
    }

    const history = await storage.getVersionHistory(id);

    return reply.send({
      planId: id,
      versions: history,
    });
  });

  /**
   * Get available tags
   */
  fastify.get('/plans/tags', async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    const tags = await storage.getTags();

    return reply.send({
      tags,
    });
  });
}


/** Extractor node types whose `variableName` (or `refName`) defines a variable. */
const DEFINING_NODE_TYPES = new Set([
  'counter',
  'random-variable',
  'json-extractor',
  'regex-extractor',
  'xpath-extractor',
  'boundary-extractor',
  'css-extractor',
]);

/**
 * Names of the variables that enabled nodes define: CSV data set columns, counters, random
 * variables, extractors (with json-extractor extra entries) and user-defined variables.
 */
export function definedVariableNames(nodes: unknown): Set<string> {
  const names = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) names.add(value.trim());
  };
  const visit = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const node = raw as { type?: unknown; enabled?: unknown; config?: any; children?: unknown };
      if (node.enabled === false) continue;
      const config = node.config && typeof node.config === 'object' ? node.config : {};
      if (node.type === 'csv-data-set') {
        const delimiter = typeof config.delimiter === 'string' && config.delimiter ? config.delimiter : ',';
        const list = Array.isArray(config.variableNames) ? config.variableNames.join(',') : String(config.variableNames ?? '');
        for (const name of list.split(',').flatMap((part: string) => part.split(delimiter))) add(name);
      }
      if (node.type === 'user-defined-variables') {
        const variables = config.variables;
        if (Array.isArray(variables)) {
          for (const entry of variables) add(entry && typeof entry === 'object' ? (entry as any).name : undefined);
        } else if (variables && typeof variables === 'object') {
          for (const name of Object.keys(variables)) add(name);
        }
      }
      if (typeof node.type === 'string' && DEFINING_NODE_TYPES.has(node.type)) {
        add(config.variableName);
      }
      add(config.refName);
      if (node.type === 'json-extractor' && Array.isArray(config.extra)) {
        for (const entry of config.extra) add(entry && typeof entry === 'object' ? (entry as any).variableName : undefined);
      }
      visit(node.children);
    }
  };
  visit(nodes);
  return names;
}

/** Suffixes that extractors and match numbers add to a defined name: x_1, x_matchNr, x_ALL, x_g1. */
const GENERATED_SUFFIX = /^(.+)_(\d+|matchNr|ALL|g\d*)$/;

/**
 * Variables the plan uses but neither defines (plan variables or nodes) nor gets from the request.
 */
function findMissingVariables(plan: any, provided?: Record<string, string>): string[] {
  const missing: string[] = [];
  const providedKeys = new Set(Object.keys(provided || {}));
  const nodeDefined = definedVariableNames(plan.nodes);
  const definedByNode = (name: string) => {
    if (nodeDefined.has(name)) return true;
    const generated = GENERATED_SUFFIX.exec(name);
    return generated !== null && nodeDefined.has(generated[1]);
  };

  // Check for environment variable references
  const hoconStr = JSON.stringify(plan);
  const envRefs = hoconStr.match(/\$\{env\.([^}]+)\}/g) || [];
  const varRefs = hoconStr.match(/\$\{([^}]+)\}/g) || [];

  for (const ref of varRefs) {
    const varName = ref.slice(2, -1);
    // Skip if it's an env reference or a built-in function
    if (varName.startsWith('env.') || varName.startsWith('__')) continue;
    // Skip if it's defined in plan variables
    if (plan.variables && varName in plan.variables) continue;
    // Skip if a node defines it (CSV columns, extractors, counters, user-defined variables)
    if (definedByNode(varName)) continue;
    // Skip if provided
    if (providedKeys.has(varName)) continue;

    missing.push(varName);
  }

  return [...new Set(missing)];
}
