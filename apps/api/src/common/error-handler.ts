/**
 * Centralized Error Handler Plugin for Fastify
 *
 * Answers every error thrown by a route (and Fastify's own errors: invalid JSON, unsupported
 * media type, body too large) and unknown routes with one flat shape, the one the routes
 * themselves and the web and CLI clients use:
 *
 *   { statusCode, error, message, code?, details? }
 *
 * `error` is the HTTP status text. A 5xx hides the real error (it is logged) and names the
 * request id instead. The plugin is wrapped with fastify-plugin, so the handler applies to
 * routes registered next to it, not only inside its own scope.
 */

import { STATUS_CODES } from 'node:http';
import type { FastifyInstance, FastifyError, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { z } from 'zod';
import { logger } from './logger.js';

/**
 * Custom application error with status code
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message: string, details?: unknown): AppError {
    return new AppError(400, message, 'BAD_REQUEST', details);
  }

  static unauthorized(message = 'Unauthorized'): AppError {
    return new AppError(401, message, 'UNAUTHORIZED');
  }

  static forbidden(message = 'Forbidden'): AppError {
    return new AppError(403, message, 'FORBIDDEN');
  }

  static notFound(resource = 'Resource'): AppError {
    return new AppError(404, `${resource} not found`, 'NOT_FOUND');
  }

  static conflict(message: string): AppError {
    return new AppError(409, message, 'CONFLICT');
  }

  static internal(message = 'Internal server error'): AppError {
    return new AppError(500, message, 'INTERNAL_ERROR');
  }
}

/**
 * Error response body (flat).
 */
export interface ErrorResponse {
  statusCode: number;
  /** HTTP status text, e.g. "Bad Request". */
  error: string;
  message: string;
  code?: string;
  details?: unknown;
}

/**
 * Build an error response body.
 */
export function errorBody(statusCode: number, message: string, code?: string, details?: unknown): ErrorResponse {
  return {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message,
    ...(code !== undefined && { code }),
    ...(details !== undefined && { details }),
  };
}

/** The message of a 5xx answer: the real error stays in the log, found by the request id. */
function internalMessage(request: FastifyRequest): string {
  return `An unexpected error occurred (request ${request.id})`;
}

/**
 * Register the centralized error handler
 */
async function errorHandler(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    // Log the error with request context
    const errorContext = {
      err: error,
      url: request.url,
      method: request.method,
      requestId: request.id,
    };

    // Don't attempt to send if response already started
    if (reply.sent) {
      logger.error(errorContext, 'Error after response already sent');
      return;
    }

    // Handle Zod validation errors
    if (error instanceof z.ZodError) {
      logger.warn(errorContext, 'Validation error');
      return reply.status(400).send(errorBody(400, 'Validation failed', 'VALIDATION_ERROR', error.errors));
    }

    // Handle custom application errors
    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        logger.error(errorContext, error.message);
      } else {
        logger.warn(errorContext, error.message);
      }
      return reply
        .status(error.statusCode)
        .send(errorBody(error.statusCode, error.message, error.code || 'APP_ERROR', error.details));
    }

    // Handle Fastify validation errors (from schema validation)
    if (error.validation) {
      logger.warn(errorContext, 'Schema validation error');
      return reply.status(400).send(errorBody(400, error.message || 'Request validation failed', 'VALIDATION_ERROR', error.validation));
    }

    // Handle rate limit errors
    if (error.statusCode === 429) {
      logger.warn(errorContext, 'Rate limit exceeded');
      return reply.status(429).send(errorBody(429, error.message || 'Too many requests', 'RATE_LIMIT_EXCEEDED'));
    }

    // Keep 4xx errors from Fastify (invalid JSON body, unsupported media type, body too large)
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      logger.warn(errorContext, error.message);
      return reply.status(error.statusCode).send(errorBody(error.statusCode, error.message, error.code || 'BAD_REQUEST'));
    }

    // Handle all other errors as internal server errors
    logger.error(errorContext, 'Unhandled error');
    return reply.status(500).send(errorBody(500, internalMessage(request), 'INTERNAL_ERROR'));
  });

  // Handle 404 for undefined routes
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    logger.debug({ url: request.url, method: request.method }, 'Route not found');
    return reply.status(404).send(errorBody(404, `Route ${request.method}:${request.url} not found`, 'NOT_FOUND'));
  });
}

/** The error handler as a fastify-plugin, so it covers every route registered after it. */
export const errorHandlerPlugin = fp(errorHandler, { name: 'error-handler', fastify: '4.x' });
