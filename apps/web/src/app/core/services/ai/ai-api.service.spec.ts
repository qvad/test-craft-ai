import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { AIApiService, AIApiError } from './ai-api.service';

describe('AIApiService', () => {
  let service: AIApiService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(AIApiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  /** Lets the firstValueFrom chain settle after a flush. */
  const settle = () => new Promise((r) => setTimeout(r, 0));

  describe('refreshStatus', () => {
    it('reads GET /api/v1/ai/status', async () => {
      const promise = service.refreshStatus();
      http.expectOne({ method: 'GET', url: '/api/v1/ai/status' }).flush({ configured: true, provider: 'anthropic', model: 'm' });
      expect(await promise).toEqual({ configured: true, provider: 'anthropic', model: 'm' });
      expect(service.isConfigured()).toBe(true);
      expect(service.status()?.provider).toBe('anthropic');
    });

    it('reports not configured', async () => {
      const promise = service.refreshStatus();
      http.expectOne('/api/v1/ai/status').flush({ configured: false });
      await promise;
      expect(service.isConfigured()).toBe(false);
    });

    it('shares one request between concurrent callers', async () => {
      const a = service.refreshStatus();
      const b = service.refreshStatus();
      http.expectOne('/api/v1/ai/status').flush({ configured: false });
      expect(await a).toEqual(await b);
    });

    it('records an error and resolves null when the API is down', async () => {
      const promise = service.refreshStatus();
      http.expectOne('/api/v1/ai/status').error(new ProgressEvent('error'), { status: 0 });
      expect(await promise).toBeNull();
      expect(service.isConfigured()).toBe(false);
      expect(service.statusError()).toBe('API server is not reachable');
    });
  });

  describe('chat', () => {
    it('POSTs to /api/v1/ai/chat and returns the reply', async () => {
      const promise = service.chat({ system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
      const req = http.expectOne({ method: 'POST', url: '/api/v1/ai/chat' });
      expect(req.request.body).toEqual({ system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
      expect(service.isLoading()).toBe(true);
      req.flush({ content: 'hello', model: 'm', provider: 'openai' });
      expect((await promise).content).toBe('hello');
      expect(service.isLoading()).toBe(false);
    });

    it('maps 503 to not-configured and updates the status', async () => {
      const status = service.refreshStatus();
      http.expectOne('/api/v1/ai/status').flush({ configured: true });
      await status;

      const promise = service.chat({ messages: [{ role: 'user', content: 'x' }] });
      http.expectOne('/api/v1/ai/chat').flush({ error: 'AI is not configured' }, { status: 503, statusText: 'Unavailable' });
      await expect(promise).rejects.toMatchObject({ type: 'not-configured', status: 503, message: 'AI is not configured' });
      expect(service.isConfigured()).toBe(false);
      expect(service.lastError()?.type).toBe('not-configured');
    });

    it('maps 502 to a server error with the provider message', async () => {
      const promise = service.chat({ messages: [{ role: 'user', content: 'x' }] });
      http.expectOne('/api/v1/ai/chat').flush({ error: 'provider failed' }, { status: 502, statusText: 'Bad Gateway' });
      const error = (await promise.catch((e) => e)) as AIApiError;
      expect(error).toEqual({ type: 'server', status: 502, message: 'provider failed' });
    });

    it('maps status 0 to a network error', async () => {
      const promise = service.chat({ messages: [{ role: 'user', content: 'x' }] });
      http.expectOne('/api/v1/ai/chat').error(new ProgressEvent('error'), { status: 0 });
      await expect(promise).rejects.toMatchObject({ type: 'network' });
    });
  });

  describe('completeJson', () => {
    it('parses fenced JSON replies', async () => {
      const promise = service.completeJson<{ a: number }>({ messages: [{ role: 'user', content: 'x' }] });
      http.expectOne('/api/v1/ai/chat').flush({ content: 'Here:\n```json\n{"a": 1}\n```', model: 'm', provider: 'openai' });
      expect(await promise).toEqual({ a: 1 });
    });

    it('rejects with a parse error on invalid JSON', async () => {
      const promise = service.completeJson({ messages: [{ role: 'user', content: 'x' }] });
      http.expectOne('/api/v1/ai/chat').flush({ content: 'no json here', model: 'm', provider: 'openai' });
      await expect(promise).rejects.toMatchObject({ type: 'parse' });
      await settle();
      expect(service.lastError()?.type).toBe('parse');
    });
  });

  it('parseJsonResponse extracts the object from surrounding text', () => {
    expect(service.parseJsonResponse('text {"k": "v"} more')).toEqual({ k: 'v' });
  });

  it('clearError resets the last error', async () => {
    const promise = service.chat({ messages: [{ role: 'user', content: 'x' }] });
    http.expectOne('/api/v1/ai/chat').flush({}, { status: 500, statusText: 'ERR' });
    await promise.catch(() => undefined);
    service.clearError();
    expect(service.lastError()).toBeNull();
  });
});
