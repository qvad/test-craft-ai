import { Injectable, inject, signal, computed } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';
import { API_CONFIG, defaultApiConfig } from '../api/api.config';
import { errorMessage } from '../api/base-api.service';
import { AiChatRequest, AiChatResponse, AiStatus } from '../api/api-types';

export interface AIApiError {
  type: 'not-configured' | 'network' | 'server' | 'parse';
  message: string;
  status?: number;
}

/** Long enough for a slow local model; the API applies its own limits. */
const CHAT_TIMEOUT_MS = 120000;

/**
 * Client for the API server's AI proxy.
 *
 * The provider, model and key are configured on the API server
 * (AI_PROVIDER, AI_BASE_URL, AI_MODEL, AI_API_KEY). The browser only reads
 * GET /ai/status and sends POST /ai/chat.
 */
@Injectable({
  providedIn: 'root'
})
export class AIApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = (inject(API_CONFIG, { optional: true }) ?? defaultApiConfig).baseUrl;

  private readonly _status = signal<AiStatus | null>(null);
  private readonly _statusError = signal<string | null>(null);
  private readonly _isLoading = signal(false);
  private readonly _lastError = signal<AIApiError | null>(null);
  private statusRequest: Promise<AiStatus | null> | null = null;

  /** Server AI status; null until loaded or when the API is unreachable. */
  readonly status = this._status.asReadonly();
  /** Why the status could not be read, if it could not. */
  readonly statusError = this._statusError.asReadonly();
  readonly isLoading = this._isLoading.asReadonly();
  readonly lastError = this._lastError.asReadonly();
  readonly isConfigured = computed(() => this._status()?.configured === true);

  /** Reads GET /ai/status. Concurrent callers share one request. */
  refreshStatus(): Promise<AiStatus | null> {
    if (this.statusRequest) return this.statusRequest;
    this.statusRequest = firstValueFrom(this.http.get<AiStatus>(`${this.baseUrl}/ai/status`).pipe(timeout(10000)))
      .then((status) => {
        this._status.set(status);
        this._statusError.set(null);
        return status;
      })
      .catch((e: unknown) => {
        this._status.set(null);
        this._statusError.set(e instanceof HttpErrorResponse ? errorMessage(e) : 'API server is not reachable');
        return null;
      })
      .finally(() => {
        this.statusRequest = null;
      });
    return this.statusRequest;
  }

  /**
   * Sends a chat request through POST /ai/chat.
   * @throws AIApiError
   */
  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    this._isLoading.set(true);
    this._lastError.set(null);
    try {
      return await firstValueFrom(
        this.http.post<AiChatResponse>(`${this.baseUrl}/ai/chat`, request).pipe(timeout(CHAT_TIMEOUT_MS))
      );
    } catch (e) {
      const error = this.toError(e);
      if (error.type === 'not-configured') {
        this._status.update((s) => (s ? { ...s, configured: false } : s));
      }
      this._lastError.set(error);
      throw error;
    } finally {
      this._isLoading.set(false);
    }
  }

  /** Sends a chat request and returns only the text. */
  async completeText(request: AiChatRequest): Promise<string> {
    return (await this.chat(request)).content;
  }

  /** Sends a chat request and parses the reply as JSON. */
  async completeJson<T>(request: AiChatRequest): Promise<T> {
    const text = await this.completeText(request);
    try {
      return this.parseJsonResponse<T>(text);
    } catch (e) {
      const error: AIApiError = { type: 'parse', message: e instanceof Error ? e.message : 'Invalid JSON reply' };
      this._lastError.set(error);
      throw error;
    }
  }

  /**
   * Parses JSON from model output, accepting ```json fences and text around
   * the object.
   */
  parseJsonResponse<T>(text: string): T {
    let jsonText = text.trim();

    const fenced = jsonText.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) jsonText = fenced[1].trim();

    const start = jsonText.indexOf('{');
    const end = jsonText.lastIndexOf('}');
    if (start !== -1 && end !== -1) jsonText = jsonText.substring(start, end + 1);

    try {
      return JSON.parse(jsonText) as T;
    } catch (error) {
      throw new Error(`Failed to parse JSON response: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  clearError(): void {
    this._lastError.set(null);
  }

  private toError(e: unknown): AIApiError {
    if (e instanceof HttpErrorResponse) {
      if (e.status === 503) return { type: 'not-configured', status: 503, message: errorMessage(e) };
      if (e.status === 0) return { type: 'network', status: 0, message: 'API server is not reachable' };
      return { type: 'server', status: e.status, message: errorMessage(e) };
    }
    if (e && typeof e === 'object' && (e as Error).name === 'TimeoutError') {
      return { type: 'network', message: 'The AI request timed out' };
    }
    return { type: 'server', message: e instanceof Error ? e.message : 'AI request failed' };
  }
}
