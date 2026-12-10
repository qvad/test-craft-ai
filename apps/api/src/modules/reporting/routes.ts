/**
 * Reporting API Routes
 *
 * API endpoints for generating and retrieving test reports
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ReportGenerator, buildExecutionReport, countSteps, isReportFormat, unknownFormatMessage } from './report-generator.js';
import { ExecutionReport, LogEntry, ReportFormat, StepResult } from './types.js';
import { getExecutionContext } from '../context/routes.js';
import { logger } from '../../common/logger.js';
// Circular import (plan-runner imports this module); both are only called at request time.
import { forgetPlanRun, isPlanRunRunning } from '../hocon/plan-runner.js';

/**
 * Runs kept in memory, here and in the plan runner's run lookup (one limit, so a run the
 * reports list shows can still be looked up by id).
 */
export const MAX_KEPT_RUNS = 200;
/** Records created through the external recording API (start/steps); they never evict plan runs. */
export const MAX_EXTERNAL_RECORDS = 200;
/** Steps one external record may hold. */
export const MAX_EXTERNAL_STEPS = 10_000;
/** Longest `output` text one recorded step may carry. */
export const MAX_STEP_OUTPUT_CHARS = 65_536;
/** Ids with this prefix belong to plan runs; the external recording API cannot create them. */
const PLAN_RUN_ID_PREFIX = 'exec-';

type ExecutionRecord = {
  planName: string;
  planId?: string;
  /** A number for plan runs; the text or number the client sent for external records. */
  planVersion?: number | string;
  gitCommit?: string;
  gitBranch?: string;
  buildNumber?: string;
  steps: StepResult[];
  startTime: Date;
  endTime?: Date;
  environment: string;
  variables?: Record<string, any>;
  status?: ExecutionReport['status'];
  /** Run-level log entries (plan run warnings). */
  logs?: LogEntry[];
  /** plan-run: recorded by the plan runner, read-only. external: built through the recording API. */
  source: 'plan-run' | 'external';
};

// Store execution results (in production, use database)
const executionResults = new Map<string, ExecutionRecord>();

/** Body of POST /executions/:id/steps. Defaults fill what the report builders read. */
const stepBodySchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  type: z.string().max(200).default('external'),
  status: z.enum(['passed', 'failed', 'skipped', 'error']),
  startTime: z.coerce.date().optional(),
  endTime: z.coerce.date().optional(),
  duration: z.number().min(0).optional(),
  assertions: z.array(z.object({
    name: z.string(),
    type: z.string(),
    passed: z.boolean(),
    expected: z.any().optional(),
    actual: z.any().optional(),
    message: z.string().optional(),
    duration: z.number().optional(),
  })).default([]),
  metrics: z.object({
    responseTime: z.number().optional(),
    throughput: z.number().optional(),
    bytesReceived: z.number().optional(),
    bytesSent: z.number().optional(),
    custom: z.record(z.number()).optional(),
  }).optional(),
  logs: z.array(z.object({
    timestamp: z.coerce.date().optional(),
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    message: z.string(),
  })).default([]),
  output: z.string().optional(),
  error: z.object({ message: z.string(), type: z.string().optional() }).optional(),
});

/** Body of POST /executions/:id/start. Unknown keys are dropped. */
const startBodySchema = z.object({
  planName: z.string().min(1).max(500).default('Unknown'),
  environment: z.string().min(1).max(200).default('default'),
  variables: z.record(z.any()).optional(),
  planId: z.string().min(1).max(200).optional(),
  planVersion: z.union([z.string().min(1).max(100), z.number().finite()]).optional(),
  gitCommit: z.string().min(1).max(200).optional(),
  gitBranch: z.string().min(1).max(500).optional(),
  buildNumber: z.union([z.string().min(1).max(100), z.number().finite()]).transform(String).optional(),
});

/** Run status values of the execution list (and its `status` filter, plus `all`). */
const LIST_STATUSES = ['success', 'failed', 'aborted', 'error', 'empty', 'running'] as const;
type ListStatus = (typeof LIST_STATUSES)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * An ISO date (`YYYY-MM-DD`) or date-time. A date-only `dateTo` means the end of that UTC
 * day, so a one-day range includes the runs of that day.
 */
function isoDate(endOfDay: boolean) {
  return z
    .string()
    .trim()
    .refine((v) => (DATE_ONLY.test(v) || DATE_TIME.test(v)) && !Number.isNaN(new Date(v).getTime()), {
      message: 'must be an ISO date (YYYY-MM-DD) or date-time (YYYY-MM-DDTHH:mm:ssZ)',
    })
    .transform((v) => {
      const date = new Date(v);
      if (endOfDay && DATE_ONLY.test(v)) date.setUTCHours(23, 59, 59, 999);
      return date;
    });
}

/** An integer query value in [min, max]; an absent or empty value gives the default. */
function intParam(min: number, max: number, fallback: number) {
  return z.preprocess(
    (v) => (v === undefined || v === '' ? fallback : typeof v === 'string' && /^\s*-?\d+\s*$/.test(v) ? Number(v) : v),
    z.number({ invalid_type_error: 'must be an integer' }).int('must be an integer').min(min).max(max)
  );
}

/** Query of GET /reports/executions. Invalid values answer 400 with the field name. */
const listQuerySchema = z
  .object({
    page: intParam(1, 1_000_000, 1),
    pageSize: intParam(1, 200, 20),
    planId: z.string().trim().min(1).max(200).optional(),
    status: z.enum([...LIST_STATUSES, 'all']).optional(),
    dateFrom: isoDate(false).optional(),
    dateTo: isoDate(true).optional(),
    search: z.string().max(500).optional(),
  })
  .refine((q) => !q.dateFrom || !q.dateTo || q.dateFrom.getTime() <= q.dateTo.getTime(), {
    message: 'dateFrom must not be after dateTo',
    path: ['dateFrom'],
  });

/** Plan and build fields of a record for a report (the report type has planVersion as text). */
function recordMetadata(data: ExecutionRecord) {
  return {
    planId: data.planId,
    planVersion: data.planVersion === undefined ? undefined : String(data.planVersion),
    gitCommit: data.gitCommit,
    gitBranch: data.gitBranch,
    buildNumber: data.buildNumber,
  };
}

function externalRecordCount(): number {
  let count = 0;
  for (const record of executionResults.values()) if (record.source === 'external') count++;
  return count;
}

/** Keeps at most `limit` records of one source, removing that source's oldest first. */
function evictOldest(source: ExecutionRecord['source'], limit: number): void {
  let count = 0;
  for (const record of executionResults.values()) if (record.source === source) count++;
  for (const [id, record] of executionResults) {
    if (count <= limit) break;
    if (record.source !== source) continue;
    executionResults.delete(id);
    count--;
  }
}

/** A new external record, or a reply when the id cannot be used for one. */
function createExternalRecord(
  executionId: string,
  reply: FastifyReply,
  fields: Partial<ExecutionRecord> = {}
): ExecutionRecord | undefined {
  if (executionId.startsWith(PLAN_RUN_ID_PREFIX)) {
    reply.status(400).send({
      error: 'Bad Request',
      message: `Execution ids starting with ${PLAN_RUN_ID_PREFIX} are reserved for plan runs`,
    });
    return undefined;
  }
  const record: ExecutionRecord = {
    planName: 'Unknown',
    steps: [],
    startTime: new Date(),
    environment: 'default',
    ...fields,
    source: 'external',
  };
  executionResults.set(executionId, record);
  evictOldest('external', MAX_EXTERNAL_RECORDS);
  return record;
}

/** 409 for a plan-run record: its results are read-only. */
function refusePlanRun(executionId: string, record: ExecutionRecord, reply: FastifyReply): boolean {
  if (record.source !== 'plan-run') return false;
  reply.status(409).send({
    error: 'Conflict',
    message: `Execution ${executionId} is a plan run; its results are read-only`,
  });
  return true;
}

const reportGenerator = new ReportGenerator({
  maskSensitiveData: true,
  includeLogs: true,
  includeMetrics: true,
});

export async function reportingRoutes(fastify: FastifyInstance): Promise<void> {
  /**
   * List all executions with pagination and filtering
   */
  fastify.get('/executions', async (
    request: FastifyRequest<{ Querystring: Record<string, unknown> }>,
    reply: FastifyReply
  ) => {
    const query = listQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: query.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '),
      });
    }
    const { page: pageNum, pageSize: pageSizeNum, planId, status, dateFrom, dateTo, search } = query.data;

    // Get all executions and convert to summaries
    let executions = Array.from(executionResults.entries()).map(([id, data]) => {
      const counts = countSteps(data.steps);
      const endTime = data.endTime || new Date();
      const duration = endTime.getTime() - data.startTime.getTime();

      return {
        id,
        planId: data.planId || 'unknown',
        planVersion: data.planVersion,
        gitCommit: data.gitCommit,
        gitBranch: data.gitBranch,
        buildNumber: data.buildNumber,
        planName: data.planName,
        environment: data.environment,
        status: (data.status ?? getOverallStatus(data.steps)) as ListStatus,
        startTime: data.startTime,
        endTime: data.endTime,
        duration,
        totalTests: counts.totalTests,
        passed: counts.passed,
        failed: counts.failed,
        skipped: counts.skipped,
        errors: counts.errors,
        ...(counts.transactions > 0 ? { transactions: counts.transactions } : {}),
      };
    });

    // Apply filters
    if (planId) {
      executions = executions.filter(e => e.planId === planId);
    }
    if (dateFrom) {
      executions = executions.filter(e => new Date(e.startTime) >= dateFrom);
    }
    if (dateTo) {
      executions = executions.filter(e => new Date(e.startTime) <= dateTo);
    }
    if (search) {
      const text = search.toLowerCase();
      executions = executions.filter(e =>
        e.planName.toLowerCase().includes(text) ||
        e.id.toLowerCase().includes(text)
      );
    }
    if (status && status !== 'all') {
      executions = executions.filter(e => e.status === status);
    }
    // Runs per status of the whole filtered set (not only this page), for summary cards.
    const counts = { success: 0, failed: 0, aborted: 0, error: 0, empty: 0, running: 0 };
    for (const e of executions) {
      if (Object.hasOwn(counts, e.status)) counts[e.status as keyof typeof counts]++;
    }

    // Sort by start time descending (newest first)
    executions.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());

    // Get total before pagination
    const total = executions.length;

    // Apply pagination
    const start = (pageNum - 1) * pageSizeNum;
    const paginatedExecutions = executions.slice(start, start + pageSizeNum);

    return reply.send({
      executions: paginatedExecutions,
      total,
      counts,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages: Math.ceil(total / pageSizeNum),
    });
  });

  /**
   * Generate a report for an execution
   */
  fastify.get<{
    Params: { executionId: string };
    Querystring: {
      format?: ReportFormat;
      includeLogs?: boolean;
      includeMetrics?: boolean;
      maskSensitive?: boolean;
    };
  }>('/executions/:executionId/report', async (request, reply) => {
    const { executionId } = request.params;
    const {
      format = 'json',
      includeLogs = true,
      includeMetrics = true,
      maskSensitive = true,
    } = request.query;
    if (!isReportFormat(format)) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: unknownFormatMessage(String(format)) });
    }

    const executionData = executionResults.get(executionId);
    if (!executionData) {
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }

    // Get context for service metrics
    const context = getExecutionContext(executionId);
    const serviceMetrics = context
      ? Object.fromEntries(
          // Get all service snapshots from context if available
          []
        )
      : undefined;

    const report = buildExecutionReport(executionId, executionData.planName, executionData.steps, {
      ...recordMetadata(executionData),
      environment: executionData.environment,
      startTime: executionData.startTime,
      endTime: executionData.endTime || new Date(),
      variables: executionData.variables,
      status: executionData.status,
      serviceMetrics,
      logs: [...(executionData.logs ?? []), ...(context?.getLogs() || [])],
    });

    const reportContent = reportGenerator.generate(report, format);

    // Set appropriate content type
    const contentTypes: Record<ReportFormat, string> = {
      junit: 'application/xml',
      html: 'text/html',
      json: 'application/json',
      markdown: 'text/markdown',
      csv: 'text/csv',
    };

    return reply
      .header('Content-Type', contentTypes[format])
      .header('Content-Disposition', `attachment; filename="report-${executionId}.${getExtension(format)}"`)
      .send(reportContent);
  });

  /**
   * Generate reports in multiple formats
   */
  fastify.post<{
    Params: { executionId: string };
    Body: { formats: ReportFormat[] };
  }>('/executions/:executionId/reports', async (request, reply) => {
    const { executionId } = request.params;
    const formats = request.body?.formats;
    if (!Array.isArray(formats) || formats.length === 0) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'formats must be a non-empty array' });
    }
    const unknown = formats.find((f) => !isReportFormat(f));
    if (unknown !== undefined) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: unknownFormatMessage(String(unknown)) });
    }

    const executionData = executionResults.get(executionId);
    if (!executionData) {
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }

    const context = getExecutionContext(executionId);

    const report = buildExecutionReport(executionId, executionData.planName, executionData.steps, {
      ...recordMetadata(executionData),
      environment: executionData.environment,
      startTime: executionData.startTime,
      endTime: executionData.endTime || new Date(),
      variables: executionData.variables,
      status: executionData.status,
      logs: [...(executionData.logs ?? []), ...(context?.getLogs() || [])],
    });

    const reports = reportGenerator.generateAll(report, formats);

    const result: Record<string, string> = {};
    for (const [format, content] of reports) {
      result[format] = content;
    }

    return reply.send({
      executionId,
      formats: formats,
      reports: result,
    });
  });

  /**
   * Get execution summary (quick overview without full report)
   */
  fastify.get('/executions/:executionId/summary', async (
    request: FastifyRequest<{ Params: { executionId: string } }>,
    reply: FastifyReply
  ) => {
    const { executionId } = request.params;

    const executionData = executionResults.get(executionId);
    if (!executionData) {
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }

    const steps = executionData.steps;
    const counts = countSteps(steps);

    const summary = {
      executionId,
      planName: executionData.planName,
      planId: executionData.planId,
      planVersion: executionData.planVersion,
      gitCommit: executionData.gitCommit,
      gitBranch: executionData.gitBranch,
      buildNumber: executionData.buildNumber,
      environment: executionData.environment,
      startTime: executionData.startTime,
      endTime: executionData.endTime,
      duration: executionData.endTime
        ? executionData.endTime.getTime() - executionData.startTime.getTime()
        : undefined,
      totalTests: counts.totalTests,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      errors: counts.errors,
      ...(counts.transactions > 0 ? { transactions: counts.transactions } : {}),
      // The recorded run status (as in the list and the reports); steps only for runs without one.
      status: executionData.status ?? getOverallStatus(steps),
    };

    return reply.send(summary);
  });

  /**
   * Record a step result (used during execution)
   */
  fastify.post<{
    Params: { executionId: string };
    Body: unknown;
  }>('/executions/:executionId/steps', async (request, reply) => {
    const { executionId } = request.params;

    const body = request.body as Record<string, unknown> | undefined;
    if (body && typeof body.output === 'string' && body.output.length > MAX_STEP_OUTPUT_CHARS) {
      return reply.status(413).send({
        error: 'Payload Too Large',
        message: `output is ${body.output.length} characters; the limit is ${MAX_STEP_OUTPUT_CHARS}`,
      });
    }
    const parsed = stepBodySchema.safeParse(body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const startTime = parsed.data.startTime ?? new Date();
    const stepResult: StepResult = {
      ...parsed.data,
      startTime,
      metrics: { ...parsed.data.metrics, startTime },
      logs: parsed.data.logs.map((l) => ({ ...l, timestamp: l.timestamp ?? startTime })),
    };

    let executionData = executionResults.get(executionId);
    if (executionData) {
      if (refusePlanRun(executionId, executionData, reply)) return reply;
    } else {
      executionData = createExternalRecord(executionId, reply);
      if (!executionData) return reply;
    }

    if (executionData.steps.length >= MAX_EXTERNAL_STEPS) {
      return reply.status(409).send({
        error: 'Conflict',
        message: `Execution ${executionId} already has ${MAX_EXTERNAL_STEPS} steps (the limit)`,
      });
    }
    executionData.steps.push(stepResult);

    logger.info('Step recorded', {
      executionId,
      stepId: stepResult.id,
      stepName: stepResult.name,
      status: stepResult.status,
    });

    return reply.status(201).send({
      recorded: true,
      stepId: stepResult.id,
      totalSteps: executionData.steps.length,
    });
  });

  /**
   * Start an execution recording
   */
  fastify.post<{
    Params: { executionId: string };
    Body: unknown;
  }>('/executions/:executionId/start', async (request, reply) => {
    const { executionId } = request.params;
    const parsed = startBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const { planName, environment, planId } = parsed.data;

    const existing = executionResults.get(executionId);
    if (existing) {
      if (refusePlanRun(executionId, existing, reply)) return reply;
      return reply.status(409).send({
        error: 'Execution already exists',
        executionId,
      });
    }

    if (!createExternalRecord(executionId, reply, parsed.data)) return reply;

    logger.info('Execution started', { executionId, planName, planId, environment });

    return reply.status(201).send({
      executionId,
      started: true,
      startTime: new Date().toISOString(),
    });
  });

  /**
   * Complete an execution recording
   */
  fastify.post('/executions/:executionId/complete', async (
    request: FastifyRequest<{ Params: { executionId: string } }>,
    reply: FastifyReply
  ) => {
    const { executionId } = request.params;

    const executionData = executionResults.get(executionId);
    if (!executionData) {
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }
    if (refusePlanRun(executionId, executionData, reply)) return reply;

    executionData.endTime = new Date();

    const counts = countSteps(executionData.steps);
    const summary = {
      totalTests: counts.totalTests,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      status: executionData.status ?? getOverallStatus(executionData.steps),
      duration: executionData.endTime.getTime() - executionData.startTime.getTime(),
    };

    logger.info('Execution completed', { executionId, ...summary });

    return reply.send({
      executionId,
      completed: true,
      endTime: executionData.endTime.toISOString(),
      summary,
    });
  });

  /**
   * Get all step results for an execution
   */
  fastify.get('/executions/:executionId/steps', async (
    request: FastifyRequest<{
      Params: { executionId: string };
      Querystring: { status?: string };
    }>,
    reply: FastifyReply
  ) => {
    const { executionId } = request.params;
    const { status } = request.query;

    const executionData = executionResults.get(executionId);
    if (!executionData) {
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }

    let steps = executionData.steps;
    if (status) {
      const flatSteps = flattenSteps(steps);
      steps = flatSteps.filter(s => s.status === status);
    }

    return reply.send({
      executionId,
      count: steps.length,
      steps,
    });
  });

  /**
   * Delete execution data
   */
  fastify.delete('/executions/:executionId', async (
    request: FastifyRequest<{ Params: { executionId: string } }>,
    reply: FastifyReply
  ) => {
    const { executionId } = request.params;

    const record = executionResults.get(executionId);
    if (!record) {
      // A running plan run is recorded here only when it ends.
      if (isPlanRunRunning(executionId)) {
        return reply.status(409).send({
          error: 'Conflict',
          message: `Execution ${executionId} is still running; cancel it first`,
        });
      }
      if (forgetPlanRun(executionId)) return reply.status(204).send();
      return reply.status(404).send({
        error: 'Execution not found',
        executionId,
      });
    }

    if (record.source === 'plan-run') {
      if (isPlanRunRunning(executionId)) {
        return reply.status(409).send({
          error: 'Conflict',
          message: `Execution ${executionId} is still running; cancel it first`,
        });
      }
      // Remove it from the run list as well, so it does not come back in GET /plans/executions.
      forgetPlanRun(executionId);
    }
    executionResults.delete(executionId);

    return reply.status(204).send();
  });
}

// Helper functions
function flattenSteps(steps: StepResult[]): StepResult[] {
  const result: StepResult[] = [];
  for (const step of steps) {
    if (step.children && step.children.length > 0) {
      result.push(...flattenSteps(step.children));
    } else {
      result.push(step);
    }
  }
  return result;
}

/** Status of a record without a recorded run status (external recordings), from its steps. */
function getOverallStatus(allSteps: StepResult[]): string {
  const steps = flattenSteps(allSteps);
  const hasFailures = steps.some(s => s.status === 'failed');
  const hasErrors = steps.some(s => s.status === 'error');

  if (hasErrors) return 'error';
  if (hasFailures) return 'failed';
  if (steps.length === 0) return 'empty';
  return 'success';
}

function getExtension(format: ReportFormat): string {
  switch (format) {
    case 'junit': return 'xml';
    case 'html': return 'html';
    case 'json': return 'json';
    case 'markdown': return 'md';
    case 'csv': return 'csv';
    default: return 'txt';
  }
}

/**
 * Record a step result (for internal use by execution engine)
 */
export function recordStepResult(executionId: string, step: StepResult): void {
  let data = executionResults.get(executionId);
  if (data?.source === 'plan-run') return;
  if (!data) {
    data = {
      planName: 'Unknown',
      steps: [],
      startTime: new Date(),
      environment: 'default',
      source: 'external',
    };
    executionResults.set(executionId, data);
    evictOldest('external', MAX_EXTERNAL_RECORDS);
  }
  if (data.steps.length < MAX_EXTERNAL_STEPS) data.steps.push(step);
}

/**
 * Record a finished plan run so the Reports pages list it.
 */
export function recordPlanRun(
  executionId: string,
  data: {
    planName: string;
    planId?: string;
    planVersion?: number;
    steps: StepResult[];
    startTime: Date;
    endTime: Date;
    environment: string;
    status?: ExecutionReport['status'];
    logs?: LogEntry[];
  }
): void {
  // A new array (of the same step objects), so nothing can change the runner's own run.steps.
  executionResults.set(executionId, { ...data, steps: [...data.steps], source: 'plan-run' });
  evictOldest('plan-run', MAX_KEPT_RUNS);
}

/** Removes a plan run's record (the plan runner calls this when it evicts the run). */
export function forgetRecordedRun(executionId: string): void {
  executionResults.delete(executionId);
}

/**
 * Get execution data (for internal use)
 */
export function getExecutionData(executionId: string) {
  return executionResults.get(executionId);
}
