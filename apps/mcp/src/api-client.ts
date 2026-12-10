/**
 * Minimal HTTP client for the TestCraft REST API. Never throws: every call
 * returns an ApiResult so tools can turn failures into isError results.
 */

export interface ApiClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
}

export type ApiResult<T = unknown> =
  | { ok: true; status: number; data: T }
  | { ok: false; status?: number; message: string; data?: unknown };

type QueryValue = string | number | boolean | undefined;

export class ApiClient {
  readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey || undefined;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  get<T = unknown>(path: string, query?: Record<string, QueryValue>): Promise<ApiResult<T>> {
    return this.request<T>('GET', path, { query });
  }

  post<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
    return this.request<T>('POST', path, { body });
  }

  put<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
    return this.request<T>('PUT', path, { body });
  }

  async request<T>(
    method: string,
    path: string,
    options: { query?: Record<string, QueryValue>; body?: unknown } = {},
  ): Promise<ApiResult<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = { Accept: 'application/json, text/*;q=0.9' };
    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
      return {
        ok: false,
        message: `TestCraft API unreachable at ${this.baseUrl} (${method} ${url.pathname}): ${reason}. Start the API or set TESTCRAFT_API_URL.`,
      };
    }

    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    let data: unknown = text;
    if (contentType.includes('application/json') && text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        message: `HTTP ${response.status} ${method} ${url.pathname}: ${text || response.statusText}`,
        data,
      };
    }
    return { ok: true, status: response.status, data: data as T };
  }
}
