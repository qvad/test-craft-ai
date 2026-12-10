import { TestBed } from '@angular/core/testing';
import { ReportsStore } from './reports.store';
import { ReportsApiService } from '../api/reports-api.service';

describe('ReportsStore', () => {
  let store: ReportsStore;
  const api = { listExecutions: vi.fn(), deleteExecution: vi.fn() };

  const row = (id: string, status: string) => ({
    id, planId: 'p1', planName: 'Plan', environment: 'default', status,
    startTime: '2026-12-01T10:00:00Z', endTime: '2026-12-01T10:00:01Z', duration: 1000,
    totalTests: 1, passed: 1, failed: 0, skipped: 0
  });

  beforeEach(() => {
    api.listExecutions.mockReset();
    api.deleteExecution.mockReset();
    TestBed.configureTestingModule({ providers: [{ provide: ReportsApiService, useValue: api }] });
    store = TestBed.inject(ReportsStore);
  });

  it('r7-web A-17: the summary cards use the server counts of the whole filtered set, with aborted', async () => {
    api.listExecutions.mockResolvedValue({
      executions: [row('a', 'success'), row('b', 'aborted')],
      total: 45,
      counts: { success: 20, failed: 10, aborted: 12, error: 1, empty: 2, running: 0 },
      page: 1, pageSize: 20, totalPages: 3
    });
    await store.loadExecutions(1);
    expect(store.summaryCounts()).toEqual({ total: 45, success: 20, failed: 10, aborted: 12, error: 1, empty: 2, running: 0 });
  });

  it('r7-web A-16: status and plan filters are sent as query parameters', async () => {
    api.listExecutions.mockResolvedValue({ executions: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });
    store.setFilters({ status: 'aborted', planId: 'p1' });
    await store.loadExecutions(1);
    expect(api.listExecutions).toHaveBeenCalledWith(expect.objectContaining({ status: 'aborted', planId: 'p1', page: '1' }));
  });

  it('r7-web A-19: a delete reloads the page so the total and counts change', async () => {
    api.listExecutions.mockResolvedValueOnce({
      executions: [row('a', 'success'), row('b', 'failed')], total: 2,
      counts: { success: 1, failed: 1, aborted: 0, error: 0, empty: 0, running: 0 }, page: 1, pageSize: 20, totalPages: 1
    });
    await store.loadExecutions(1);
    api.deleteExecution.mockResolvedValue({ success: true });
    api.listExecutions.mockResolvedValueOnce({
      executions: [row('a', 'success')], total: 1,
      counts: { success: 1, failed: 0, aborted: 0, error: 0, empty: 0, running: 0 }, page: 1, pageSize: 20, totalPages: 1
    });
    await store.deleteExecution('b');
    expect(api.deleteExecution).toHaveBeenCalledWith('b');
    expect(api.listExecutions).toHaveBeenCalledTimes(2);
    expect(store.totalCount()).toBe(1);
    expect(store.summaryCounts().failed).toBe(0);
    expect(store.error()).toBeNull();
  });

  it('r7-web A-19: a 404 reloads and says "Already deleted"', async () => {
    api.deleteExecution.mockRejectedValue({ status: 404, message: 'Execution not found' });
    api.listExecutions.mockResolvedValue({ executions: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });
    await store.deleteExecution('gone');
    expect(api.listExecutions).toHaveBeenCalledTimes(1);
    expect(store.notice()).toBe('Already deleted');
    expect(store.error()).toBeNull();
  });

  it('r7-web A-19: other errors show the server message and do not reload', async () => {
    api.deleteExecution.mockRejectedValue({ status: 403, message: 'This action needs the admin scope' });
    await store.deleteExecution('x');
    expect(api.listExecutions).not.toHaveBeenCalled();
    expect(store.error()).toBe('Failed to delete execution: This action needs the admin scope');
  });
});
