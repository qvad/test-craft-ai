import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiError } from '../api/base-api.service';
import { ExecutionStatusCounts, ReportsApiService } from '../api/reports-api.service';

/** Run status in the reports list; `empty` is a run that recorded no steps. */
export type ExecutionStatus = 'success' | 'failed' | 'error' | 'aborted' | 'empty' | 'running';

/**
 * Execution summary for list view
 */
export interface ExecutionSummary {
  id: string;
  planId: string;
  planName: string;
  environment: string;
  status: ExecutionStatus;
  startTime: Date;
  endTime?: Date;
  duration?: number;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
}

/**
 * Step result from backend
 */
export interface ReportStepResult {
  id: string;
  name: string;
  type: string;
  status: 'passed' | 'failed' | 'skipped' | 'error' | 'pending' | 'running';
  startTime: Date;
  endTime?: Date;
  duration?: number;
  assertions: AssertionResult[];
  error?: {
    message: string;
    stack?: string;
    type?: string;
  };
  output?: string;
  extractedVariables?: Record<string, unknown>;
  metrics: {
    startTime: Date;
    endTime?: Date;
    duration?: number;
    responseTime?: number;
    bytesReceived?: number;
    bytesSent?: number;
  };
  logs: LogEntry[];
  children?: ReportStepResult[];
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    body?: string;
  };
  response?: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
    body?: string;
  };
}

/**
 * Assertion result
 */
export interface AssertionResult {
  name: string;
  type: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  message?: string;
  duration?: number;
}

/**
 * Log entry
 */
export interface LogEntry {
  timestamp: Date;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  data?: unknown;
}

/**
 * Full execution report
 */
export interface ExecutionReport {
  id: string;
  planId?: string;
  planName: string;
  planVersion?: string;
  environment: string;
  executionId: string;
  triggeredBy?: string;
  buildNumber?: string;
  gitCommit?: string;
  gitBranch?: string;
  startTime: Date;
  endTime: Date;
  duration: number;
  status: 'success' | 'failed' | 'error' | 'aborted';
  summary: {
    totalTests: number;
    passed: number;
    failed: number;
    skipped: number;
    errors: number;
    totalAssertions: number;
    passedAssertions: number;
    failedAssertions: number;
    duration: number;
    avgResponseTime?: number;
    p50ResponseTime?: number;
    p90ResponseTime?: number;
    p95ResponseTime?: number;
    p99ResponseTime?: number;
  };
  steps: ReportStepResult[];
  logs: LogEntry[];
  variables?: Record<string, unknown>;
}

/**
 * Filter options for executions list
 */
export interface ExecutionFilters {
  planId?: string;
  status?: Exclude<ExecutionStatus, 'running'> | 'all';
  dateFrom?: Date;
  /** Inclusive upper bound: the filters set it to the end of the selected local day. */
  dateTo?: Date;
  searchQuery?: string;
}

/**
 * Report format types
 */
export type ReportFormat = 'junit' | 'html' | 'json' | 'markdown' | 'csv';

/**
 * State management for reports and execution history.
 * Handles fetching executions, filtering, and report generation.
 */
@Injectable({
  providedIn: 'root'
})
export class ReportsStore {
  private readonly api = inject(ReportsApiService);

  // ============================================================
  // State Signals (private, mutable)
  // ============================================================

  private readonly _executions = signal<ExecutionSummary[]>([]);
  /** Runs per status of the whole filtered set, from the server (A-17). */
  private readonly _counts = signal<ExecutionStatusCounts | null>(null);
  private readonly _notice = signal<string | null>(null);
  private readonly _currentReport = signal<ExecutionReport | null>(null);
  private readonly _selectedStepId = signal<string | null>(null);
  private readonly _filters = signal<ExecutionFilters>({});
  private readonly _isLoading = signal(false);
  private readonly _error = signal<string | null>(null);
  private readonly _totalCount = signal(0);
  private readonly _page = signal(1);
  private readonly _pageSize = signal(20);

  // ============================================================
  // Public Readonly State
  // ============================================================

  /** List of execution summaries */
  readonly executions = this._executions.asReadonly();

  /** Currently loaded execution report */
  readonly currentReport = this._currentReport.asReadonly();

  /** Currently selected step ID in results viewer */
  readonly selectedStepId = this._selectedStepId.asReadonly();

  /** Current filters applied */
  readonly filters = this._filters.asReadonly();

  /** Loading state */
  readonly isLoading = this._isLoading.asReadonly();

  /** Error message if any */
  readonly error = this._error.asReadonly();

  /** Information message, such as "Already deleted". */
  readonly notice = this._notice.asReadonly();

  /** Total count for pagination */
  readonly totalCount = this._totalCount.asReadonly();

  /** Current page */
  readonly page = this._page.asReadonly();

  /** Page size */
  readonly pageSize = this._pageSize.asReadonly();

  // ============================================================
  // Computed Properties
  // ============================================================

  /** Filtered executions based on current filters */
  readonly filteredExecutions = computed(() => {
    const executions = this._executions();
    const filters = this._filters();

    return executions.filter(exec => {
      if (filters.planId && exec.planId !== filters.planId) return false;
      if (filters.status && filters.status !== 'all' && exec.status !== filters.status) return false;
      if (filters.dateFrom && new Date(exec.startTime) < filters.dateFrom) return false;
      if (filters.dateTo && new Date(exec.startTime) > filters.dateTo) return false;
      if (filters.searchQuery) {
        const query = filters.searchQuery.toLowerCase();
        return exec.planName.toLowerCase().includes(query) ||
               exec.id.toLowerCase().includes(query);
      }
      return true;
    });
  });

  /**
   * Summary counts of every run that matches the filters, from the server's
   * `counts` (A-17). Without `counts` (older server) the current page is counted.
   */
  readonly summaryCounts = computed(() => {
    const counts = this._counts();
    if (counts) {
      return { ...counts, total: this._totalCount() };
    }
    const executions = this._executions();
    const count = (status: ExecutionStatus) => executions.filter(e => e.status === status).length;
    return {
      total: executions.length,
      success: count('success'),
      failed: count('failed'),
      aborted: count('aborted'),
      error: count('error'),
      empty: count('empty'),
      running: count('running'),
    };
  });

  /** Currently selected step in results viewer */
  readonly selectedStep = computed(() => {
    const report = this._currentReport();
    const stepId = this._selectedStepId();
    if (!report || !stepId) return null;
    return this.findStepById(report.steps, stepId);
  });

  /** Whether there are more pages to load */
  readonly hasMorePages = computed(() => {
    const total = this._totalCount();
    const page = this._page();
    const pageSize = this._pageSize();
    return page * pageSize < total;
  });

  // ============================================================
  // Actions
  // ============================================================

  /**
   * Load execution history from backend
   */
  async loadExecutions(page = 1): Promise<void> {
    this._isLoading.set(true);
    this._error.set(null);
    this._page.set(page);

    try {
      const filters = this._filters();
      const params: Record<string, string> = {
        page: page.toString(),
        pageSize: this._pageSize().toString(),
      };

      if (filters.planId) params['planId'] = filters.planId;
      if (filters.status && filters.status !== 'all') params['status'] = filters.status;
      if (filters.dateFrom) params['dateFrom'] = filters.dateFrom.toISOString();
      if (filters.dateTo) params['dateTo'] = filters.dateTo.toISOString();
      if (filters.searchQuery) params['search'] = filters.searchQuery;

      const data = await this.api.listExecutions(params);

      // Parse dates
      const executions: ExecutionSummary[] = (data.executions || []).map((exec: Record<string, unknown>) => ({
        ...exec,
        startTime: new Date(exec['startTime'] as string),
        endTime: exec['endTime'] ? new Date(exec['endTime'] as string) : undefined,
      }) as ExecutionSummary);

      this._executions.set(executions);
      this._totalCount.set(typeof data.total === 'number' ? data.total : executions.length);
      this._counts.set(data.counts ?? null);
    } catch (e) {
      const message = (e as ApiError | Error | undefined)?.message || 'Failed to load executions';
      this._error.set(`Failed to load executions: ${message}`);
      console.error('[ReportsStore] Failed to load executions:', e);
    } finally {
      this._isLoading.set(false);
    }
  }

  /**
   * Load a full execution report
   */
  async loadReport(executionId: string): Promise<void> {
    this._isLoading.set(true);
    this._error.set(null);
    this._currentReport.set(null);
    this._selectedStepId.set(null);

    try {
      const response = await fetch(`/api/v1/reports/executions/${executionId}/report?format=json`);

      if (!response.ok) {
        throw new Error(`Failed to load report: ${response.statusText}`);
      }

      const data = await response.json();

      // Parse dates recursively
      const report = this.parseReportDates(data);
      this._currentReport.set(report);

      // Auto-select first step if available
      if (report.steps.length > 0) {
        this._selectedStepId.set(report.steps[0].id);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to load report';
      this._error.set(message);
      console.error('[ReportsStore] Failed to load report:', e);
    } finally {
      this._isLoading.set(false);
    }
  }

  /**
   * Set filters for execution list
   */
  setFilters(filters: Partial<ExecutionFilters>): void {
    this._filters.update(current => ({ ...current, ...filters }));
  }

  /**
   * Clear all filters
   */
  clearFilters(): void {
    this._filters.set({});
  }

  /**
   * Select a step in the results viewer
   */
  selectStep(stepId: string | null): void {
    this._selectedStepId.set(stepId);
  }

  /**
   * Export report in specified format
   */
  async exportReport(executionId: string, format: ReportFormat): Promise<void> {
    try {
      const response = await fetch(`/api/v1/reports/executions/${executionId}/report?format=${format}`);

      if (!response.ok) {
        throw new Error(`Failed to export report: ${response.statusText}`);
      }

      // Get filename from Content-Disposition header or generate one
      const contentDisposition = response.headers.get('Content-Disposition');
      let filename = `report-${executionId}.${this.getExtension(format)}`;
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="(.+)"/);
        if (match) filename = match[1];
      }

      // Download the file
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to export report';
      this._error.set(message);
      console.error('[ReportsStore] Failed to export report:', e);
    }
  }

  /**
   * Delete an execution from history
   */
  /**
   * Deletes a run, then reloads the current page so the rows, the total and
   * the counts match the server (A-19). A 404 means another client deleted it:
   * the page reloads and says "Already deleted". Other errors show the server's message.
   */
  async deleteExecution(executionId: string): Promise<void> {
    this._error.set(null);
    this._notice.set(null);
    try {
      await this.api.deleteExecution(executionId);
    } catch (e) {
      const error = e as ApiError | undefined;
      if (error?.status === 404) {
        this._notice.set('Already deleted');
      } else {
        this._error.set(`Failed to delete execution: ${error?.message || 'unknown error'}`);
        return;
      }
    }
    const lastPage = Math.max(1, Math.ceil((this._totalCount() - 1) / this._pageSize()));
    const notice = this._notice();
    await this.loadExecutions(Math.min(this._page(), lastPage));
    if (notice) this._notice.set(notice);
  }

  /**
   * Clear current report
   */
  clearReport(): void {
    this._currentReport.set(null);
    this._selectedStepId.set(null);
    this._error.set(null);
  }

  /**
   * Add a new execution to the list (called after execution completes)
   */
  addExecution(execution: ExecutionSummary): void {
    this._executions.update(executions => [execution, ...executions]);
    this._totalCount.update(count => count + 1);
  }

  // ============================================================
  // Private Helpers
  // ============================================================

  private findStepById(steps: ReportStepResult[], id: string): ReportStepResult | null {
    for (const step of steps) {
      if (step.id === id) return step;
      if (step.children) {
        const found = this.findStepById(step.children, id);
        if (found) return found;
      }
    }
    return null;
  }

  private parseReportDates(report: Record<string, unknown>): ExecutionReport {
    return {
      ...report,
      startTime: new Date(report['startTime'] as string),
      endTime: new Date(report['endTime'] as string),
      steps: this.parseStepsDates(report['steps'] as Record<string, unknown>[]),
      logs: (report['logs'] as Record<string, unknown>[] || []).map(log => ({
        ...log,
        timestamp: new Date(log['timestamp'] as string),
      })),
    } as ExecutionReport;
  }

  private parseStepsDates(steps: Record<string, unknown>[]): ReportStepResult[] {
    return (steps || []).map(step => ({
      ...step,
      startTime: new Date(step['startTime'] as string),
      endTime: step['endTime'] ? new Date(step['endTime'] as string) : undefined,
      metrics: {
        ...(step['metrics'] as Record<string, unknown> || {}),
        startTime: new Date((step['metrics'] as Record<string, unknown>)?.['startTime'] as string || Date.now()),
        endTime: (step['metrics'] as Record<string, unknown>)?.['endTime']
          ? new Date((step['metrics'] as Record<string, unknown>)['endTime'] as string)
          : undefined,
      },
      logs: ((step['logs'] as Record<string, unknown>[]) || []).map(log => ({
        ...log,
        timestamp: new Date(log['timestamp'] as string),
      })),
      children: step['children'] ? this.parseStepsDates(step['children'] as Record<string, unknown>[]) : undefined,
    })) as ReportStepResult[];
  }

  private getExtension(format: ReportFormat): string {
    switch (format) {
      case 'junit': return 'xml';
      case 'html': return 'html';
      case 'json': return 'json';
      case 'markdown': return 'md';
      case 'csv': return 'csv';
      default: return 'txt';
    }
  }
}
