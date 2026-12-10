import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { BaseApiService } from './base-api.service';
import {
  HoconImportPreview,
  HoconImportResult,
  JmxImportResult,
  PlanCreated,
  PlanDetail,
  PlanExport,
  PlanJson,
  PlanListResponse,
  PlanUpdated,
} from './api-types';

/**
 * Plan persistence, import and export (/api/v1/plans).
 * Methods reject with an ApiError ({status, message}).
 */
@Injectable({
  providedIn: 'root'
})
export class PlansApiService extends BaseApiService {
  list(limit = 100): Promise<PlanListResponse> {
    return firstValueFrom(this.get<PlanListResponse>('/plans', { limit }));
  }

  getPlan(id: string): Promise<PlanDetail> {
    return firstValueFrom(this.get<PlanDetail>(`/plans/${encodeURIComponent(id)}`));
  }

  create(plan: PlanJson): Promise<PlanCreated> {
    return firstValueFrom(this.post<PlanCreated>('/plans', { plan }));
  }

  /** Stores the HOCON text as written, so comments and formatting are kept. */
  createFromHocon(hoconContent: string): Promise<PlanCreated> {
    return firstValueFrom(this.post<PlanCreated>('/plans', { hoconContent }));
  }

  /**
   * Saves a new version. With `expectedVersion` the server refuses the save
   * with 409 `{ currentVersion }` when the stored plan is at another version.
   */
  update(id: string, plan: PlanJson, expectedVersion?: number): Promise<PlanUpdated> {
    const body: { plan: PlanJson; expectedVersion?: number } = { plan };
    if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
    return firstValueFrom(this.put<PlanUpdated>(`/plans/${encodeURIComponent(id)}`, body));
  }

  /** HOCON text of a saved plan. */
  exportHocon(id: string): Promise<PlanExport> {
    return firstValueFrom(this.get<PlanExport>(`/plans/${encodeURIComponent(id)}/export`));
  }

  importHocon(hoconContent: string, nameOverride?: string): Promise<HoconImportResult> {
    return firstValueFrom(this.post<HoconImportResult>('/plans/import', { hoconContent, nameOverride }));
  }

  /** Converts HOCON text without storing it (POST /plans/import with save: false). */
  previewHocon(hoconContent: string): Promise<HoconImportPreview> {
    return firstValueFrom(this.post<HoconImportPreview>('/plans/import', { hoconContent, save: false }));
  }

  /**
   * Converts a JMeter .jmx file. With save=false the server only converts,
   * so the caller can show warnings before anything is stored.
   * `files` holds CSV files referenced by CSV Data Set elements, keyed by
   * base file name; the server embeds each into the matching config.data.
   */
  importJmx(jmxContent: string, options: { name?: string; save?: boolean; tags?: string[]; files?: Record<string, string> } = {}): Promise<JmxImportResult> {
    return firstValueFrom(this.post<JmxImportResult>('/plans/import-jmx', { jmxContent, ...options }));
  }
}
