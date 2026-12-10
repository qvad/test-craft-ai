import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { BaseApiService } from './base-api.service';
import { CancelResponse, ExecuteRequest, ExecuteResponse, RunListItem, PlanRunStatus } from './api-types';

/**
 * Server-side plan runs (/api/v1/plans/execute and /api/v1/executions).
 */
@Injectable({
  providedIn: 'root'
})
export class ExecutionApiService extends BaseApiService {
  execute(request: ExecuteRequest): Promise<ExecuteResponse> {
    return firstValueFrom(this.post<ExecuteResponse>('/plans/execute', request));
  }

  cancel(executionId: string, options: { force?: boolean } = {}): Promise<CancelResponse> {
    return firstValueFrom(
      this.post<CancelResponse>(`/executions/${encodeURIComponent(executionId)}/cancel`, options.force ? { force: true } : {})
    );
  }

  /** Status, totals and the recorded steps of a run (GET /executions/:id). */
  getRun(executionId: string): Promise<PlanRunStatus> {
    return firstValueFrom(this.get<PlanRunStatus>(`/executions/${encodeURIComponent(executionId)}`));
  }

  /** Plan runs since the API server started, newest first (GET /plans/executions). */
  async listRuns(): Promise<RunListItem[]> {
    const response = await firstValueFrom(this.get<{ items: RunListItem[] }>('/plans/executions'));
    return response.items ?? [];
  }

  /**
   * Opens the event stream of a run. The server replays the events it still
   * holds on connect. When a run ends, the server keeps only the run-level
   * events (started, logs, completed), so a connection made after the end
   * gets no node events: read the steps with getRun() then.
   */
  openStream(streamUrl: string): WebSocket {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    return new WebSocket(`${scheme}://${location.host}${streamUrl}`);
  }
}
