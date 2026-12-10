/**
 * The API key: --api-key <key>, else the TESTCRAFT_API_KEY environment variable.
 * It is sent as the X-API-Key header on every HTTP request (axios defaults) and on the run stream.
 */

import axios from 'axios';

let apiKey: string | undefined;

export function setApiKey(key: string | undefined): void {
  apiKey = key?.trim() || undefined;
  if (apiKey) axios.defaults.headers.common['X-API-Key'] = apiKey;
  else delete axios.defaults.headers.common['X-API-Key'];
}

export function hasApiKey(): boolean {
  return apiKey !== undefined;
}

/** Headers for connections that do not go through axios (the WebSocket run stream). */
export function authHeaders(): Record<string, string> {
  return apiKey ? { 'X-API-Key': apiKey } : {};
}
