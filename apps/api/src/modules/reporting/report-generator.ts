/**
 * Report Generator
 *
 * Main orchestrator for generating reports in multiple formats
 */

import { ExecutionReport, ReportFormat, ReportOptions, StepResult, ExecutionSummary, LogEntry, AssertionResult } from './types.js';
import { JUnitReporter, JUnitOptions } from './junit-reporter.js';
import { HtmlReporter, HtmlReportOptions } from './html-reporter.js';
import { ServiceSnapshot } from '../context/context-service.js';

/** Every report format the generator writes. Routes answer 400 for any other value. */
export const REPORT_FORMATS = ['json', 'junit', 'html', 'markdown', 'csv'] as const;

/** True when `value` is one of REPORT_FORMATS (an own value, not e.g. "toString"). */
export function isReportFormat(value: unknown): value is ReportFormat {
  return typeof value === 'string' && (REPORT_FORMATS as readonly string[]).includes(value);
}

/** The 400 message for an unknown report format. */
export function unknownFormatMessage(format: string): string {
  return `Unknown format "${format}"; use one of ${REPORT_FORMATS.join(', ')}`;
}

export interface GeneratorOptions {
  junitOptions?: JUnitOptions;
  htmlOptions?: HtmlReportOptions;
  maskSensitiveData?: boolean;
  includeLogs?: boolean;
  includeMetrics?: boolean;
}

export class ReportGenerator {
  private junitReporter: JUnitReporter;
  private htmlReporter: HtmlReporter;
  private options: GeneratorOptions;

  constructor(options: GeneratorOptions = {}) {
    this.options = {
      maskSensitiveData: true,
      includeLogs: true,
      includeMetrics: true,
      ...options,
    };

    this.junitReporter = new JUnitReporter(options.junitOptions);
    this.htmlReporter = new HtmlReporter(options.htmlOptions);
  }

  /**
   * Generate a report in the specified format
   */
  generate(report: ExecutionReport, format: ReportFormat): string {
    // Apply masking if needed
    const processedReport = this.options.maskSensitiveData
      ? this.maskSensitiveDataInReport(report)
      : report;

    switch (format) {
      case 'junit':
        return this.junitReporter.generate(processedReport);

      case 'html':
        return this.htmlReporter.generate(processedReport);

      case 'json':
        return this.generateJson(processedReport);

      case 'markdown':
        return this.generateMarkdown(processedReport);

      case 'csv':
        return this.generateCsv(processedReport);

      default:
        throw new Error(`Unsupported report format: ${format}`);
    }
  }

  /**
   * Generate reports in multiple formats
   */
  generateAll(report: ExecutionReport, formats: ReportFormat[]): Map<ReportFormat, string> {
    const results = new Map<ReportFormat, string>();

    for (const format of formats) {
      results.set(format, this.generate(report, format));
    }

    return results;
  }

  /**
   * Generate JSON report
   */
  private generateJson(report: ExecutionReport): string {
    return JSON.stringify(report, (key, value) => {
      // Convert Date objects to ISO strings
      if (value instanceof Date) {
        return value.toISOString();
      }
      return value;
    }, 2);
  }

  /**
   * Generate Markdown report
   */
  private generateMarkdown(report: ExecutionReport): string {
    const lines: string[] = [];
    const { summary } = report;

    // Header
    lines.push(`# ${report.planName} - Test Report`);
    lines.push('');
    lines.push(`**Status:** ${this.getStatusEmoji(report.status)} ${report.status.toUpperCase()}`);
    lines.push(`**Environment:** ${report.environment}`);
    lines.push(`**Execution ID:** \`${report.executionId}\``);
    lines.push(`**Duration:** ${this.formatDuration(report.duration)}`);
    lines.push(`**Date:** ${new Date(report.startTime).toISOString()}`);

    if (report.gitBranch || report.gitCommit) {
      lines.push('');
      lines.push('### Git Info');
      if (report.gitBranch) lines.push(`- **Branch:** ${report.gitBranch}`);
      if (report.gitCommit) lines.push(`- **Commit:** \`${report.gitCommit}\``);
    }

    // Summary
    lines.push('');
    lines.push('## Summary');
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|--------|-------|');
    lines.push(`| Total Tests | ${summary.totalTests} |`);
    lines.push(`| Passed | ${summary.passed} ✅ |`);
    lines.push(`| Failed | ${summary.failed} ❌ |`);
    lines.push(`| Errors | ${summary.errors} ⚠️ |`);
    lines.push(`| Skipped | ${summary.skipped} ⏭️ |`);
    lines.push(`| Assertions | ${summary.passedAssertions}/${summary.totalAssertions} |`);

    // Run warnings (loop caps, thread counts, ...): a run can look complete without them.
    const warnings = (report.logs ?? []).filter((log: LogEntry) => log.level === 'warn' || log.level === 'error');
    if (warnings.length > 0) {
      lines.push('');
      lines.push('## Warnings');
      lines.push('');
      for (const log of warnings) {
        lines.push(`- ${log.level === 'error' ? '**Error:** ' : ''}${log.message.replace(/\r?\n/g, ' ')}`);
      }
    }

    // Performance metrics
    if (summary.avgResponseTime !== undefined) {
      lines.push('');
      lines.push('## Performance Metrics');
      lines.push('');
      lines.push('| Metric | Value |');
      lines.push('|--------|-------|');
      // `!== undefined`: a measured 0 ms is a value, not a missing one.
      const ms = (label: string, value: number | undefined) => {
        if (value !== undefined) lines.push(`| ${label} | ${value.toFixed(2)}ms |`);
      };
      ms('Avg Response Time', summary.avgResponseTime);
      ms('Min Response Time', summary.minResponseTime);
      ms('Max Response Time', summary.maxResponseTime);
      ms('P50 Response Time', summary.p50ResponseTime);
      ms('P90 Response Time', summary.p90ResponseTime);
      ms('P95 Response Time', summary.p95ResponseTime);
      ms('P99 Response Time', summary.p99ResponseTime);
      if (summary.throughput !== undefined) lines.push(`| Throughput | ${summary.throughput.toFixed(2)} req/s |`);
      if (summary.errorRate !== undefined) lines.push(`| Error Rate | ${(summary.errorRate * 100).toFixed(2)}% |`);
    }

    if (summary.transactions) {
      const tx = summary.transactions;
      lines.push('');
      lines.push('## Transactions');
      lines.push('');
      lines.push('| Metric | Value |');
      lines.push('|--------|-------|');
      lines.push(`| Total | ${tx.total} |`);
      lines.push(`| Failed | ${tx.failed} |`);
      if (tx.meanResponseTime !== undefined) lines.push(`| Mean Response Time | ${tx.meanResponseTime.toFixed(2)}ms |`);
      if (tx.p90ResponseTime !== undefined) lines.push(`| P90 Response Time | ${tx.p90ResponseTime.toFixed(2)}ms |`);
    }

    // Test Results
    lines.push('');
    lines.push('## Test Results');
    lines.push('');

    for (const step of report.steps) {
      lines.push(this.stepToMarkdown(step, 0));
    }

    // Failed Tests Details
    const failedSteps = report.steps.filter((s: StepResult) => s.status === 'failed' || s.status === 'error');
    if (failedSteps.length > 0) {
      lines.push('');
      lines.push('## Failed Tests Details');
      lines.push('');

      for (const step of failedSteps) {
        lines.push(`### ❌ ${step.name}`);
        lines.push('');

        if (step.error) {
          lines.push('**Error:**');
          lines.push('```');
          lines.push(step.error.message);
          if (step.error.stack) {
            lines.push('');
            lines.push(step.error.stack);
          }
          lines.push('```');
        }

        const failedAssertions = step.assertions.filter((a: AssertionResult) => !a.passed);
        if (failedAssertions.length > 0) {
          lines.push('');
          lines.push('**Failed Assertions:**');
          for (const assertion of failedAssertions) {
            lines.push(`- ${assertion.name}: ${assertion.message || 'Failed'}`);
            if (assertion.expected !== undefined) {
              lines.push(`  - Expected: \`${JSON.stringify(assertion.expected)}\``);
            }
            if (assertion.actual !== undefined) {
              lines.push(`  - Actual: \`${JSON.stringify(assertion.actual)}\``);
            }
          }
        }
        lines.push('');
      }
    }

    // Service Metrics
    if (report.serviceMetrics && Object.keys(report.serviceMetrics).length > 0) {
      lines.push('');
      lines.push('## Service Metrics');
      lines.push('');

      for (const [name, snapshot] of Object.entries(report.serviceMetrics as Record<string, ServiceSnapshot>)) {
        lines.push(`### ${(snapshot as any).serviceName}`);
        lines.push('');
        lines.push('| Metric | Value | Type |');
        lines.push('|--------|-------|------|');

        for (const [metricName, metric] of Object.entries((snapshot as any).metrics)) {
          const value = (metric as any).unit ? `${(metric as any).value} ${(metric as any).unit}` : (metric as any).value;
          lines.push(`| ${metricName} | ${value} | ${(metric as any).type} |`);
        }
        lines.push('');
      }
    }

    // Footer
    lines.push('---');
    lines.push(`*Generated by TestCraft at ${new Date().toISOString()}*`);

    return lines.join('\n');
  }

  /**
   * Convert a step to markdown
   */
  private stepToMarkdown(step: StepResult, depth: number): string {
    const indent = '  '.repeat(depth);
    const icon = this.getStatusEmoji(step.status);
    const duration = this.formatDuration(step.duration || 0);

    let line = `${indent}- ${icon} **${step.name}** (${step.type}) - ${duration}`;

    if (step.assertions.length > 0) {
      const passed = step.assertions.filter((a: AssertionResult) => a.passed).length;
      line += ` [${passed}/${step.assertions.length} assertions]`;
    }

    const lines = [line];

    // Add children
    if (step.children && step.children.length > 0) {
      for (const child of step.children) {
        lines.push(this.stepToMarkdown(child, depth + 1));
      }
    }

    return lines.join('\n');
  }

  /**
   * Generate CSV report
   */
  private generateCsv(report: ExecutionReport): string {
    const headers = [
      'Step ID',
      'Step Name',
      'Type',
      'Status',
      'Duration (ms)',
      'Assertions Total',
      'Assertions Passed',
      'Assertions Failed',
      'Error',
      'Start Time',
      'End Time',
    ];

    const rows: string[][] = [headers];

    const flatSteps = this.flattenSteps(report.steps);

    for (const step of flatSteps) {
      const passedAssertions = step.assertions.filter((a: AssertionResult) => a.passed).length;
      const failedAssertions = step.assertions.length - passedAssertions;

      rows.push([
        this.escapeCsv(step.id),
        this.escapeCsv(step.name),
        this.escapeCsv(step.type),
        step.status,
        String(step.duration || 0),
        String(step.assertions.length),
        String(passedAssertions),
        String(failedAssertions),
        this.escapeCsv(step.error?.message || ''),
        new Date(step.startTime).toISOString(),
        step.endTime ? new Date(step.endTime).toISOString() : '',
      ]);
    }

    return rows.map(row => row.join(',')).join('\n');
  }

  /**
   * Flatten nested steps
   */
  private flattenSteps(steps: StepResult[], parent = ''): StepResult[] {
    const result: StepResult[] = [];

    for (const step of steps) {
      result.push(step);

      if (step.children && step.children.length > 0) {
        result.push(...this.flattenSteps(step.children, step.id));
      }
    }

    return result;
  }

  /**
   * Mask sensitive data in report
   */
  private maskSensitiveDataInReport(report: ExecutionReport): ExecutionReport {
    const sensitivePatterns = [
      /password["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi,
      /api[_-]?key["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi,
      /token["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi,
      /secret["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi,
      /bearer\s+([^\s"']+)/gi,
      /:\/\/[^:]+:([^@]+)@/gi,
    ];

    const mask = (str: string): string => {
      let result = str;
      for (const pattern of sensitivePatterns) {
        result = result.replace(pattern, (match, group) => {
          if (group && group.length > 4) {
            return match.replace(group, '****' + group.slice(-4));
          }
          return match.replace(group || match, '********');
        });
      }
      return result;
    };

    const maskStep = (step: StepResult): StepResult => ({
      ...step,
      output: step.output ? mask(step.output) : undefined,
      error: step.error ? { ...step.error, message: mask(step.error.message), stack: step.error.stack ? mask(step.error.stack) : undefined } : undefined,
      logs: step.logs.map(log => ({ ...log, message: mask(log.message) })),
      children: step.children ? step.children.map(maskStep) : undefined,
    });

    return {
      ...report,
      steps: report.steps.map(maskStep),
      logs: report.logs.map(log => ({ ...log, message: mask(log.message) })),
      variables: report.variables ? Object.fromEntries(
        Object.entries(report.variables).map(([k, v]) => [k, typeof v === 'string' ? mask(v) : v])
      ) : undefined,
    };
  }

  // Utility methods
  private getStatusEmoji(status: string): string {
    switch (status) {
      case 'passed':
      case 'success':
        return '✅';
      case 'failed':
        return '❌';
      case 'skipped':
        return '⏭️';
      case 'error':
        return '💥';
      case 'aborted':
        return '⛔';
      case 'running':
        return '🔄';
      default:
        return '❓';
    }
  }

  private formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
  }

  /**
   * Quote per RFC 4180 and neutralize spreadsheet formulas (OWASP CSV injection):
   * a text cell starting with = + - @ TAB or CR gets a leading apostrophe.
   */
  private escapeCsv(str: string): string {
    let s = String(str ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
}

/**
 * Build an execution report from collected data
 */
export function buildExecutionReport(
  executionId: string,
  planName: string,
  steps: StepResult[],
  options: {
    planId?: string;
    planVersion?: string;
    environment?: string;
    triggeredBy?: string;
    buildNumber?: string;
    gitCommit?: string;
    gitBranch?: string;
    logs?: LogEntry[];
    variables?: Record<string, any>;
    serviceMetrics?: Record<string, ServiceSnapshot>;
    startTime: Date;
    endTime: Date;
    /** The run's own result; it can make the report worse than the steps show, never better. */
    status?: ExecutionReport['status'];
  }
): ExecutionReport {
  // Calculate summary
  const summary = calculateSummary(steps, options.startTime, options.endTime);

  // Determine overall status
  // The synthetic run step is not a sample, but a failed one still makes the report red.
  const runFailed = flattenAllSteps(steps).some((s) => isSyntheticRunStep(s) && (s.status === 'failed' || s.status === 'error'));
  const derived: ExecutionReport['status'] = summary.failed > 0 || summary.errors > 0 || runFailed
    ? 'failed'
    : summary.totalTests === 0
    ? 'error'
    : 'success';
  const rank = { success: 0, failed: 1, error: 2, aborted: 3 } as const;
  const status = options.status && rank[options.status] > rank[derived] ? options.status : derived;

  return {
    id: `report-${executionId}`,
    planId: options.planId,
    planName,
    planVersion: options.planVersion,
    environment: options.environment || 'default',
    executionId,
    triggeredBy: options.triggeredBy,
    buildNumber: options.buildNumber,
    gitCommit: options.gitCommit,
    gitBranch: options.gitBranch,
    startTime: options.startTime,
    endTime: options.endTime,
    duration: options.endTime.getTime() - options.startTime.getTime(),
    status,
    summary,
    steps,
    logs: options.logs || [],
    metrics: {
      startTime: options.startTime,
      endTime: options.endTime,
      duration: options.endTime.getTime() - options.startTime.getTime(),
    },
    variables: options.variables,
    serviceMetrics: options.serviceMetrics ? mapServiceMetrics(options.serviceMetrics) : undefined,
  };
}

/**
 * Helper to map service metrics to report format
 */
function mapServiceMetrics(metrics: Record<string, ServiceSnapshot>): any {
  const result: any = {};
  for (const [key, snapshot] of Object.entries(metrics)) {
    result[key] = {
      serviceName: snapshot.serviceName,
      collectedAt: snapshot.collectedAt,
      metrics: snapshot.metrics,
      timeSeries: snapshot.timeSeries?.map(ts => ({
        name: ts.name,
        unit: (ts as any).unit,
        timestamps: ts.values.map(v => v.timestamp),
        values: ts.values.map(v => v.value),
      })),
    };
  }
  return result;
}

/** The synthetic run-level step the plan runner adds to reports of a run that did not succeed. */
export function isSyntheticRunStep(step: StepResult): boolean {
  return step.type === 'run';
}

/**
 * A sample, in the counting rule of every total: a recorded step that is not a
 * transaction-controller parent (generateParentSample = false), not skipped and not the
 * synthetic run step.
 */
export function isSample(step: StepResult): boolean {
  return step.transactionParent !== true && step.status !== 'skipped' && !isSyntheticRunStep(step);
}

/** Leaf steps of a step tree (a step with children counts through its children). */
export function flattenAllSteps(steps: StepResult[]): StepResult[] {
  const result: StepResult[] = [];
  for (const step of steps) {
    if (step.children && step.children.length > 0) {
      result.push(...flattenAllSteps(step.children));
    } else {
      result.push(step);
    }
  }
  return result;
}

/**
 * Totals of a step list by the counting rule: totalTests, passed, failed and errors count
 * samples only; skipped is separate and not in totalTests; transactions counts TC parents.
 */
export function countSteps(steps: StepResult[]): {
  totalTests: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  transactions: number;
} {
  const flat = flattenAllSteps(steps);
  const samples = flat.filter(isSample);
  return {
    totalTests: samples.length,
    passed: samples.filter((s) => s.status === 'passed').length,
    failed: samples.filter((s) => s.status === 'failed').length,
    errors: samples.filter((s) => s.status === 'error').length,
    skipped: flat.filter((s) => s.status === 'skipped' && !isSyntheticRunStep(s)).length,
    transactions: flat.filter((s) => s.transactionParent === true).length,
  };
}

/**
 * Calculate execution summary from steps (counting rule: see isSample)
 */
function calculateSummary(steps: StepResult[], startTime: Date, endTime: Date): ExecutionSummary {
  const allSteps = flattenAllSteps(steps);
  const flatSteps = allSteps.filter(isSample);
  const { totalTests, passed, failed, skipped, errors } = countSteps(steps);

  let totalAssertions = 0;
  let passedAssertions = 0;
  const responseTimes: number[] = [];

  for (const step of flatSteps) {
    totalAssertions += step.assertions.length;
    passedAssertions += step.assertions.filter(a => a.passed).length;

    if (step.metrics?.responseTime !== undefined) {
      responseTimes.push(step.metrics.responseTime);
    }
  }

  // Calculate percentiles if we have response times
  let avgResponseTime: number | undefined;
  let maxResponseTime: number | undefined;
  let minResponseTime: number | undefined;
  let p50ResponseTime: number | undefined;
  let p90ResponseTime: number | undefined;
  let p95ResponseTime: number | undefined;
  let p99ResponseTime: number | undefined;

  if (responseTimes.length > 0) {
    const sorted = [...responseTimes].sort((a, b) => a - b);
    avgResponseTime = responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length;
    minResponseTime = sorted[0];
    maxResponseTime = sorted[sorted.length - 1];
    p50ResponseTime = percentile(sorted, 50);
    p90ResponseTime = percentile(sorted, 90);
    p95ResponseTime = percentile(sorted, 95);
    p99ResponseTime = percentile(sorted, 99);
  }

  const duration = endTime.getTime() - startTime.getTime();
  const throughput = duration > 0 ? (totalTests / duration) * 1000 : undefined;
  const errorRate = totalTests > 0 ? (failed + errors) / totalTests : undefined;

  const parents = allSteps.filter((s) => s.transactionParent === true);
  let transactions: ExecutionSummary['transactions'];
  if (parents.length > 0) {
    const times = parents
      .map((s) => s.metrics?.responseTime ?? s.duration)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    transactions = {
      total: parents.length,
      failed: parents.filter((s) => s.status === 'failed' || s.status === 'error').length,
      meanResponseTime: times.length > 0 ? times.reduce((a, b) => a + b, 0) / times.length : undefined,
      p90ResponseTime: times.length > 0 ? percentile(times, 90) : undefined,
    };
  }

  return {
    totalTests,
    passed,
    failed,
    skipped,
    errors,
    totalAssertions,
    passedAssertions,
    failedAssertions: totalAssertions - passedAssertions,
    duration,
    startTime,
    endTime,
    avgResponseTime,
    maxResponseTime,
    minResponseTime,
    p50ResponseTime,
    p90ResponseTime,
    p95ResponseTime,
    p99ResponseTime,
    throughput,
    errorRate,
    ...(transactions ? { transactions } : {}),
  };
}

function percentile(sorted: number[], p: number): number {
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}
