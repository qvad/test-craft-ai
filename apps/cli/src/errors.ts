/**
 * One readable line for any error a command can hit.
 *
 * A refused connection to a `localhost` URL is an AggregateError (one error per address,
 * ::1 and 127.0.0.1) whose own message is empty, so the nested errors and the code are
 * used instead.
 */

import axios from 'axios';
import { hasApiKey } from './auth.js';

/**
 * `message` followed by what to set after an HTTP 401 or 403 answer; `message` alone for other codes.
 * `apiMessage` is the API error text that may name the missing scope ("Required scope: write").
 */
export function withAuthHint(message: string, status: number, apiMessage = message): string {
  const hint = authHint(status, apiMessage);
  if (!hint) return message;
  return `${message}${/[.!?]$/.test(message) ? '' : '.'} ${hint}`;
}

function authHint(status: number, message: string): string {
  if (status === 401) {
    return hasApiKey()
      ? 'The API refused the API key: pass a valid key with --api-key <key> or TESTCRAFT_API_KEY.'
      : 'The API needs an API key: pass --api-key <key> or set TESTCRAFT_API_KEY.';
  }
  if (status === 403) {
    const scope = /Required scope: ([\w-]+)/.exec(message)?.[1];
    if (scope) return `The API key lacks the "${scope}" scope: use a key that has it (--api-key or TESTCRAFT_API_KEY).`;
    if (/Required role: admin/.test(message)) return 'This needs an admin user: use an API key of an admin (--api-key or TESTCRAFT_API_KEY).';
    return 'The API key may not do this: use a key with more access (--api-key or TESTCRAFT_API_KEY).';
  }
  return '';
}

export function errorMessage(err: unknown): string {
  const message = responseMessage(err);
  if (axios.isAxiosError(err) && err.response) return withAuthHint(message, err.response.status);
  return message;
}

function responseMessage(err: unknown): string {
  if (axios.isAxiosError(err) && err.response) {
    let data = err.response.data as unknown;
    // A request made with responseType 'text' (reports) gets the JSON error body as text
    if (typeof data === 'string' && data.trimStart().startsWith('{')) {
      try {
        data = JSON.parse(data);
      } catch {
        // not JSON: shown as text below
      }
    }
    if (data && typeof data === 'object') {
      // The API error shape is flat: { statusCode, error, message, code?, details? }.
      // An older nested { error: { code, message, details } } is read too.
      let body = data as { error?: unknown; message?: unknown; code?: unknown; details?: unknown; errors?: unknown };
      if (body.error && typeof body.error === 'object') body = { ...body, ...(body.error as object), error: undefined };
      // { error: "Too Many Requests", message: "20 plan runs are already running ..." }: show both
      const main =
        typeof body.error === 'string' && typeof body.message === 'string' && body.message !== body.error
          ? `${body.error}: ${body.message}`
          : String(body.error ?? body.message ?? err.message);
      const code = typeof body.code === 'string' && body.code && !main.includes(body.code) ? ` (${body.code})` : '';
      const details = detailsText(body.details);
      const list = Array.isArray(body.errors) && body.errors.length > 0 ? `\n  ${body.errors.join('\n  ')}` : '';
      return `${main}${code}${details}${list}`;
    }
    if (typeof data === 'string' && data.trim()) return `HTTP ${err.response.status}: ${data.trim()}`;
    return err.message || `HTTP ${err.response.status}`;
  }

  const message = plainMessage(err);
  if (axios.isAxiosError(err) && err.config?.url) {
    // No response: the server could not be reached.
    return `${message} (${err.config.method?.toUpperCase() ?? 'GET'} ${err.config.url})`;
  }
  return message;
}

/** ": text" for string details; one line per item for a list of validation issues. */
function detailsText(details: unknown): string {
  if (typeof details === 'string') return `: ${details}`;
  if (!Array.isArray(details) || details.length === 0) return '';
  const lines = details.map((item) => {
    if (!item || typeof item !== 'object') return String(item);
    const issue = item as { path?: unknown; instancePath?: unknown; message?: unknown };
    const where = Array.isArray(issue.path) ? issue.path.join('.') : typeof issue.instancePath === 'string' ? issue.instancePath : '';
    const message = typeof issue.message === 'string' ? issue.message : JSON.stringify(item);
    return where ? `${where}: ${message}` : message;
  });
  return `\n  ${lines.join('\n  ')}`;
}

function plainMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  const nested = (err as { errors?: unknown }).errors ?? (err.cause as { errors?: unknown } | undefined)?.errors;
  if (Array.isArray(nested) && nested.length > 0) {
    return nested.map((e) => (e instanceof Error ? e.message : String(e))).join('; ');
  }
  if (err.cause instanceof Error && err.cause.message) return err.cause.message;
  const code = (err as { code?: unknown }).code;
  return code ? String(code) : err.name || 'Unknown error';
}
