import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { BaseApiService } from './base-api.service';

/** Runs per status of the whole filtered set (not only one page). */
export interface ExecutionStatusCounts {
  success: number;
  failed: number;
  aborted: number;
  error: number;
  empty: number;
  running: number;
}

/** GET /reports/executions */
export interface ExecutionListResponse {
  executions: Record<string, unknown>[];
  total: number;
  counts?: ExecutionStatusCounts;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Report endpoints. Errors come back as ApiError with the server's message
 * (BaseApiService), so a failed delete shows why it failed (A-19).
 */
@Injectable({ providedIn: 'root' })
export class ReportsApiService extends BaseApiService {
  listExecutions(params: Record<string, string>): Promise<ExecutionListResponse> {
    return firstValueFrom(this.get<ExecutionListResponse>('/reports/executions', params));
  }

  deleteExecution(executionId: string): Promise<unknown> {
    return firstValueFrom(this.delete<unknown>(`/reports/executions/${encodeURIComponent(executionId)}`));
  }
}
