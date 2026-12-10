/**
 * OpenAPI/Swagger Documentation
 *
 * The paths below are written by hand, with request and response schemas, for the health,
 * auth and AI routes. Every other registered route is added at request time from the route
 * table (collectRoutes), with its method, path, path parameters and tag but no schema
 * (`x-generated: true`). Full schemas for every route are not written yet.
 */

import { FastifyInstance, FastifyRequest, FastifyReply, RouteOptions } from 'fastify';
import { config } from '../../config/index.js';

/** Method and URL of every route registered after collectRoutes(). */
const collectedRoutes: Array<{ method: string; url: string }> = [];

/**
 * Record every route registered from now on (call it on the root instance before the route
 * plugins). /api/v1/docs/openapi.json lists them.
 */
export function collectRoutes(app: FastifyInstance): void {
  app.addHook('onRoute', (route: RouteOptions) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD') continue; // Fastify adds HEAD for every GET
      if (!collectedRoutes.some((r) => r.method === method && r.url === route.url)) {
        collectedRoutes.push({ method, url: route.url });
      }
    }
  });
}

/** API prefix of the spec's server URL; paths are written relative to it. */
const API_PREFIX = '/api/v1';

const TAG_OF_SEGMENT: Record<string, string> = {
  health: 'Health',
  auth: 'Auth',
  plans: 'Test Plans',
  executions: 'Executions',
  test: 'Executions',
  ai: 'AI',
  reports: 'Reports',
  audit: 'Audit',
};

/** The spec with every collected route that has no hand-written entry added to `paths`. */
export function buildOpenApiSpec(): typeof openApiSpec {
  const paths: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(openApiSpec.paths));
  for (const { method, url } of collectedRoutes) {
    const inApi = url === API_PREFIX || url.startsWith(`${API_PREFIX}/`);
    const relative = inApi ? url.slice(API_PREFIX.length) || '/' : url;
    // OpenAPI path templates use {name}; Fastify uses :name.
    const path = relative.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const verb = method.toLowerCase();
    const item = (paths[path] ??= {});
    if (!inApi) item.servers = [{ url: '/' }];
    if (item[verb]) continue; // hand-written entries win
    const segment = relative.split('/').filter(Boolean)[0] ?? '';
    const params = [...relative.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    item[verb] = {
      tags: [TAG_OF_SEGMENT[segment] ?? (segment ? segment[0].toUpperCase() + segment.slice(1) : 'Other')],
      summary: `${method} ${url}`,
      ...(params.length > 0 ? { parameters: params } : {}),
      responses: { default: { description: 'See docs/API-REFERENCE.md for this route' } },
      'x-generated': true,
    };
  }
  return { ...openApiSpec, paths } as typeof openApiSpec;
}

// OpenAPI specification
const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'TestCraft AI API',
    description: `
# TestCraft AI API Documentation

TestCraft AI is a test automation platform: build test plans as HOCON or JSON, import JMeter (.jmx) suites, run them and read the reports. AI assistance is optional and needs a configured provider.

## Authentication

All API endpoints (except health and auth) require authentication. You can authenticate using:

1. **JWT Token**: Include in the \`Authorization\` header as \`Bearer <token>\`
2. **API Key**: Include in the \`X-API-Key\` header

## Rate Limiting

- Global: ${config.rateLimit.globalMaxRequests} requests per ${config.rateLimit.globalWindowMs / 1000}s
- AI Endpoints: ${config.rateLimit.aiMaxRequests} requests per ${config.rateLimit.aiWindowMs / 1000}s

Rate limit headers are included in responses:
- \`X-RateLimit-Limit\`: Maximum requests allowed
- \`X-RateLimit-Remaining\`: Remaining requests
- \`X-RateLimit-Reset\`: Unix timestamp when the limit resets

## Error Responses

Errors are a flat JSON object:

\`\`\`json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "Human-readable error message",
  "code": "VALIDATION_ERROR"
}
\`\`\`

\`code\` and \`details\` are present on some errors only. A 5xx answer names the request id instead of the internal error.

## Coverage

Every route is listed. Request and response schemas are written for the health, auth and AI routes only; the other routes carry \`x-generated: true\` and are described in docs/API-REFERENCE.md.
    `,
    version: '1.0.0',
    contact: {
      name: 'TestCraft AI Team',
      url: 'https://testcraft.ai',
    },
    license: {
      name: 'MIT',
      url: 'https://opensource.org/licenses/MIT',
    },
  },
  servers: [
    {
      url: '/api/v1',
      description: 'API v1',
    },
  ],
  tags: [
    { name: 'Health', description: 'Health check endpoints' },
    { name: 'Auth', description: 'Authentication and authorization' },
    { name: 'Test Plans', description: 'Test plan management' },
    { name: 'Executions', description: 'Test execution management' },
    { name: 'AI', description: 'Optional model access (Anthropic or an OpenAI-compatible server)' },
    { name: 'Reports', description: 'Execution reports and analytics' },
    { name: 'Audit', description: 'Audit log access (admin only)' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Basic health check',
        operationId: 'getHealth',
        responses: {
          '200': {
            description: 'Service is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ok' },
                    timestamp: { type: 'string', format: 'date-time' },
                    version: { type: 'string', example: '1.0.0' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/health/live': {
      get: {
        tags: ['Health'],
        summary: 'Kubernetes liveness probe',
        operationId: 'getLiveness',
        responses: {
          '200': {
            description: 'Service is alive',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'alive' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/health/ready': {
      get: {
        tags: ['Health'],
        summary: 'Kubernetes readiness probe',
        operationId: 'getReadiness',
        responses: {
          '200': {
            description: 'Service is ready to accept traffic',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ready' },
                  },
                },
              },
            },
          },
          '503': {
            description: 'Service is not ready',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'not_ready' },
                    errors: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/health/detailed': {
      get: {
        tags: ['Health'],
        summary: 'Detailed health check with component status',
        operationId: 'getDetailedHealth',
        responses: {
          '200': {
            description: 'Detailed health status',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', enum: ['ok', 'degraded', 'unhealthy'] },
                    timestamp: { type: 'string', format: 'date-time' },
                    version: { type: 'string' },
                    uptime: { type: 'number', description: 'Uptime in seconds' },
                    checks: {
                      type: 'object',
                      additionalProperties: {
                        type: 'object',
                        properties: {
                          status: { type: 'string', enum: ['ok', 'error'] },
                          latency: { type: 'number' },
                          message: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login with email and password',
        operationId: 'login',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Login successful',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/AuthResponse',
                },
              },
            },
          },
          '401': {
            description: 'Invalid credentials',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/Error',
                },
              },
            },
          },
        },
      },
    },
    '/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user',
        operationId: 'register',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'name', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  name: { type: 'string', minLength: 2, maxLength: 100 },
                  password: { type: 'string', minLength: 8, maxLength: 128 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Registration successful',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/AuthResponse',
                },
              },
            },
          },
          '403': {
            description: 'Registration is disabled (AUTH_ALLOW_REGISTRATION=false; the default when NODE_ENV=production)',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/Error',
                },
              },
            },
          },
          '409': {
            description: 'Email already registered',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/Error',
                },
              },
            },
          },
        },
      },
    },
    '/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get current user info',
        operationId: 'getCurrentUser',
        security: [{ bearerAuth: [] }, { apiKey: [] }],
        responses: {
          '200': {
            description: 'Current user info',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/User',
                },
              },
            },
          },
          '401': {
            description: 'Not authenticated',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/Error',
                },
              },
            },
          },
        },
      },
    },
    '/ai/status': {
      get: {
        tags: ['AI'],
        summary: 'Whether an AI provider is configured',
        operationId: 'aiStatus',
        responses: {
          '200': {
            description: 'AI provider status',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['configured'],
                  properties: {
                    configured: { type: 'boolean' },
                    provider: { type: 'string', enum: ['anthropic', 'openai'] },
                    model: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/ai/chat': {
      post: {
        tags: ['AI'],
        summary: 'Send a conversation to the configured model',
        operationId: 'aiChat',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['messages'],
                properties: {
                  messages: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['role', 'content'],
                      properties: {
                        role: { type: 'string', enum: ['user', 'assistant'] },
                        content: { type: 'string' },
                      },
                    },
                  },
                  system: { type: 'string' },
                  maxTokens: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Model reply',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    content: { type: 'string' },
                    model: { type: 'string' },
                    provider: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid request body' },
          '502': { description: 'The provider call failed' },
          '503': { description: 'No AI provider is configured' },
        },
      },
    },
    '/auth/api-keys': {
      get: {
        tags: ['Auth'],
        summary: 'List API keys',
        operationId: 'listApiKeys',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'List of API keys',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    apiKeys: {
                      type: 'array',
                      items: {
                        $ref: '#/components/schemas/ApiKeyInfo',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        tags: ['Auth'],
        summary: 'Create a new API key',
        operationId: 'createApiKey',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 100 },
                  scopes: {
                    type: 'array',
                    items: { type: 'string', enum: ['read', 'write', 'delete', 'admin', 'host'] },
                    description: 'Must be a subset of the caller\'s scopes (admin allows any). Default: read and write, limited to the caller\'s scopes.',
                  },
                  expiresInDays: { type: 'integer', minimum: 1, maximum: 365 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'API key created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    name: { type: 'string' },
                    key: { type: 'string', description: 'The API key (only shown once)' },
                    scopes: { type: 'array', items: { type: 'string' } },
                    expiresAt: { type: 'string', format: 'date-time', nullable: true },
                    warning: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': {
            description: 'Unknown scope name',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '403': {
            description: 'Cannot grant scope X: the caller does not hold it',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT token from login endpoint',
      },
      apiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
        description: 'API key from /auth/api-keys endpoint',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        properties: {
          error: { type: 'string' },
          message: { type: 'string' },
          statusCode: { type: 'integer' },
        },
      },
      User: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['admin', 'user', 'viewer'] },
          scopes: { type: 'array', items: { type: 'string' } },
          authMethod: { type: 'string', enum: ['jwt', 'api-key', 'none'] },
        },
      },
      AuthResponse: {
        type: 'object',
        properties: {
          user: { $ref: '#/components/schemas/User' },
          accessToken: { type: 'string' },
          refreshToken: { type: 'string' },
          expiresIn: { type: 'integer', description: 'Token expiry in seconds' },
        },
      },
      ApiKeyInfo: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          keyPrefix: { type: 'string' },
          scopes: { type: 'array', items: { type: 'string' } },
          expiresAt: { type: 'string', format: 'date-time', nullable: true },
          lastUsedAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
};

export async function docsRoutes(fastify: FastifyInstance): Promise<void> {
  // Serve OpenAPI JSON
  fastify.get('/openapi.json', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Content-Type', 'application/json');
    return buildOpenApiSpec();
  });

  // Serve Swagger UI HTML
  fastify.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Content-Type', 'text/html');
    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>TestCraft AI API Documentation</title>
  <link rel="stylesheet" type="text/css" href="https://unpkg.com/swagger-ui-dist@5.9.0/swagger-ui.css" />
  <style>
    body { margin: 0; padding: 0; }
    .swagger-ui .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5.9.0/swagger-ui-bundle.js"></script>
  <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: '/api/v1/docs/openapi.json',
        dom_id: '#swagger-ui',
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIBundle.SwaggerUIStandalonePreset
        ],
        layout: 'BaseLayout',
        deepLinking: true,
        showExtensions: true,
        showCommonExtensions: true
      });
    };
  </script>
</body>
</html>
    `;
  });
}
