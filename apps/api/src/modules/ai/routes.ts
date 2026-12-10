/**
 * AI routes: a thin, honest proxy to a real model.
 *
 *   GET  /status  -> { configured, provider?, model? }
 *   POST /chat    -> { content, model, provider }
 *
 * Providers:
 *   - anthropic: Claude Messages API through the official @anthropic-ai/sdk.
 *   - openai:    any OpenAI-compatible /chat/completions server (LM Studio, Ollama, ...).
 *
 * When nothing is configured the routes return 503 so the UI can hide AI features.
 * There is no mock or canned fallback.
 */

import type { FastifyInstance } from 'fastify';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { logger } from '../../common/logger.js';

const chatSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1),
      }),
    )
    .min(1),
  system: z.string().optional(),
  maxTokens: z.number().int().positive().max(64000).optional(),
});

type ChatBody = z.infer<typeof chatSchema>;

interface AiSettings {
  provider: 'anthropic' | 'openai';
  apiKey: string;
  baseUrl: string;
  model: string;
}

function settings(): AiSettings {
  return {
    provider: config.ai.provider,
    apiKey: config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    model: config.ai.model,
  };
}

/** Anthropic needs a key; an OpenAI-compatible server needs a base URL (local servers often need no key). */
export function isConfigured(s: AiSettings = settings()): boolean {
  return s.provider === 'anthropic' ? s.apiKey.length > 0 : s.baseUrl.length > 0;
}

// Models that accept the server-side refusal fallback ("default" routes by refusal category).
const FALLBACK_MODELS = /^claude-(opus-5|fable-5|sonnet-5-5)/;

async function chatAnthropic(s: AiSettings, body: ChatBody): Promise<string> {
  const client = new Anthropic({ apiKey: s.apiKey, ...(s.baseUrl ? { baseURL: s.baseUrl } : {}) });
  const useFallback = FALLBACK_MODELS.test(s.model);
  const response = await client.beta.messages.create({
    model: s.model,
    max_tokens: body.maxTokens ?? 16000,
    ...(body.system ? { system: body.system } : {}),
    messages: body.messages,
    ...(useFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
  });
  if (response.stop_reason === 'refusal') {
    throw new ProviderError('The model declined this request');
  }
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
  if (!text) throw new ProviderError('The model returned no text');
  return text;
}

async function chatOpenAiCompatible(s: AiSettings, body: ChatBody): Promise<string> {
  const url = `${s.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages = [
    ...(body.system ? [{ role: 'system', content: body.system }] : []),
    ...body.messages,
  ];
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: s.model, messages, max_tokens: body.maxTokens ?? 4096 }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new ProviderError(`Provider returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new ProviderError('Provider returned no message content');
  return text;
}

class ProviderError extends Error {}

export async function aiRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/status', async () => {
    const s = settings();
    if (!isConfigured(s)) return { configured: false };
    return { configured: true, provider: s.provider, model: s.model };
  });

  fastify.post('/chat', async (request, reply) => {
    const s = settings();
    if (!isConfigured(s)) {
      return reply.status(503).send({
        error: 'AI is not configured. Set AI_API_KEY (Anthropic) or AI_PROVIDER=openai with AI_BASE_URL.',
      });
    }
    const parsed = chatSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
    }
    try {
      const content =
        s.provider === 'anthropic'
          ? await chatAnthropic(s, parsed.data)
          : await chatOpenAiCompatible(s, parsed.data);
      return { content, model: s.model, provider: s.provider };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err: message, provider: s.provider }, 'AI provider call failed');
      return reply.status(502).send({ error: `AI provider call failed: ${message}` });
    }
  });
}
