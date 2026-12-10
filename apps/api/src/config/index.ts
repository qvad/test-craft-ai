import { config as dotenvConfig } from 'dotenv';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

dotenvConfig();

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Get required environment variable or throw in production
 */
function requireEnv(key: string, defaultValue?: string): string {
  const value = process.env[key] ?? defaultValue;
  if (!value && isProduction) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value ?? '';
}

/**
 * Get optional environment variable with fallback
 */
function optionalEnv(key: string, defaultValue: string): string {
  return process.env[key] ?? defaultValue;
}

/**
 * Generate a secure random secret for development
 */
function generateDevSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Parse CORS origins from comma-separated string
 */
function parseCorsOrigins(value: string): string | string[] | boolean {
  // `*` is sent as the literal wildcard (never a reflected origin), and then without credentials
  if (value.trim() === '*') return '*';
  if (value === 'false') return false; // Disable CORS
  if (value.includes(',')) {
    return value.split(',').map(s => s.trim()).filter(Boolean);
  }
  return value;
}

/** Outside production the web UI dev server (localhost:4200) is the default browser origin. */
const corsOriginValue = optionalEnv('CORS_ORIGIN', isProduction ? '' : 'http://localhost:4200,http://127.0.0.1:4200');
/** AUTH_SKIP_IN_DEV at start (the bind address default depends on it). */
const authSkippedAtStart = !isProduction && process.env.AUTH_SKIP_IN_DEV === 'true';

export const config = {
  port: parseInt(optionalEnv('PORT', '3000'), 10),
  /** Bind address. Loopback by default when auth is skipped, so nobody else on the network runs as admin. */
  host: optionalEnv('HOST', authSkippedAtStart ? '127.0.0.1' : '0.0.0.0'),
  corsOrigin: corsOriginValue,
  corsOrigins: parseCorsOrigins(corsOriginValue),
  /** Credentialed CORS only with an explicit origin list, never with `*`. */
  corsCredentials: corsOriginValue.trim() !== '*',
  nodeEnv: optionalEnv('NODE_ENV', 'development'),
  isProduction,

  // Server TLS config
  tls: {
    enabled: process.env.TLS_ENABLED === 'true',
    certPath: process.env.TLS_CERT_PATH || '/etc/ssl/certs/server.crt',
    keyPath: process.env.TLS_KEY_PATH || '/etc/ssl/private/server.key',
    caPath: process.env.TLS_CA_PATH || undefined,
  },

  // Authentication config
  auth: {
    jwtSecret: requireEnv('JWT_SECRET', isProduction ? undefined : generateDevSecret()),
    jwtExpirySeconds: parseInt(optionalEnv('JWT_EXPIRY_SECONDS', '3600'), 10), // 1 hour
    refreshTokenExpiryDays: parseInt(optionalEnv('REFRESH_TOKEN_EXPIRY_DAYS', '30'), 10),
    skipInDevelopment: process.env.AUTH_SKIP_IN_DEV === 'true',
    // Host names (besides localhost, 127.0.0.1 and ::1) that requests may use while auth is skipped
    skipAllowedHosts: optionalEnv('AUTH_SKIP_ALLOWED_HOSTS', '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    // POST /auth/register: open by default outside production, closed in production
    allowRegistration: process.env.AUTH_ALLOW_REGISTRATION
      ? process.env.AUTH_ALLOW_REGISTRATION === 'true'
      : !isProduction,
    // Role `user` gets the `host` scope (shell, docker, k8s and script nodes)
    userHostAccess: process.env.AUTH_USER_HOST_ACCESS === 'true',
    apiKeyPrefix: optionalEnv('API_KEY_PREFIX', 'tc_'),
    passwordMinLength: parseInt(optionalEnv('PASSWORD_MIN_LENGTH', '8'), 10),
    maxLoginAttempts: parseInt(optionalEnv('MAX_LOGIN_ATTEMPTS', '5'), 10),
    lockoutDurationMinutes: parseInt(optionalEnv('LOCKOUT_DURATION_MINUTES', '15'), 10),
  },

  // YugabyteDB config (PostgreSQL compatible with vector support)
  database: {
    host: optionalEnv('DB_HOST', optionalEnv('YUGABYTE_HOST', 'localhost')),
    port: parseInt(optionalEnv('DB_PORT', optionalEnv('YUGABYTE_PORT', '5433')), 10),
    name: optionalEnv('DB_NAME', optionalEnv('YUGABYTE_DB', 'testcraft')),
    user: requireEnv('DB_USER', isProduction ? undefined : 'yugabyte'),
    password: requireEnv('DB_PASSWORD', isProduction ? undefined : 'yugabyte'),
    ssl: process.env.DB_SSL === 'true',
    poolSize: parseInt(optionalEnv('DB_POOL_SIZE', '10'), 10),
    connectionTimeoutMs: parseInt(optionalEnv('DB_CONNECTION_TIMEOUT_MS', '10000'), 10),
    idleTimeoutMs: parseInt(optionalEnv('DB_IDLE_TIMEOUT_MS', '30000'), 10),
  },

  // Kubernetes config
  k8s: {
    namespace: optionalEnv('K8S_NAMESPACE', 'testcraft-runners'),
    inCluster: process.env.K8S_IN_CLUSTER === 'true',
    configPath: process.env.KUBECONFIG || undefined,
  },

  // AI config
  ai: {
    // 'anthropic' (Claude Messages API) or 'openai' (any OpenAI-compatible
    // /chat/completions server such as LM Studio or Ollama).
    provider: (process.env.AI_PROVIDER === 'openai' ? 'openai' : 'anthropic') as 'anthropic' | 'openai',
    apiKey: process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY || '',
    baseUrl: process.env.AI_BASE_URL || '',
    model: optionalEnv('AI_MODEL', 'claude-opus-5-5'),
  },

  // Execution config
  execution: {
    defaultTimeout: parseInt(optionalEnv('DEFAULT_TIMEOUT', '60'), 10),
    maxTimeout: parseInt(optionalEnv('MAX_TIMEOUT', '300'), 10),
    maxConcurrent: parseInt(optionalEnv('MAX_CONCURRENT', '10'), 10),
  },

  // Rate limiting config (uses YugabyteDB for distributed limiting)
  rateLimit: {
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    aiMaxRequests: parseInt(optionalEnv('AI_RATE_LIMIT_MAX', '100'), 10),
    aiWindowMs: parseInt(optionalEnv('AI_RATE_LIMIT_WINDOW_MS', '60000'), 10),
    globalMaxRequests: parseInt(optionalEnv('GLOBAL_RATE_LIMIT_MAX', '1000'), 10),
    globalWindowMs: parseInt(optionalEnv('GLOBAL_RATE_LIMIT_WINDOW_MS', '60000'), 10),
    authMaxRequests: parseInt(optionalEnv('AUTH_RATE_LIMIT_MAX', '10'), 10),
    authWindowMs: parseInt(optionalEnv('AUTH_RATE_LIMIT_WINDOW_MS', '60000'), 10),
  },

  // Security headers config
  security: {
    helmet: {
      contentSecurityPolicy: process.env.CSP_ENABLED !== 'false',
      hsts: {
        maxAge: parseInt(optionalEnv('HSTS_MAX_AGE', '31536000'), 10), // 1 year
        includeSubDomains: process.env.HSTS_INCLUDE_SUBDOMAINS !== 'false',
        preload: process.env.HSTS_PRELOAD === 'true',
      },
    },
    trustedProxies: optionalEnv('TRUSTED_PROXIES', '').split(',').filter(Boolean),
  },

  // Metrics config
  metrics: {
    enabled: process.env.METRICS_ENABLED !== 'false',
    path: optionalEnv('METRICS_PATH', '/metrics'),
    collectDefaultMetrics: process.env.COLLECT_DEFAULT_METRICS !== 'false',
  },

  // Logging config
  logging: {
    level: optionalEnv('LOG_LEVEL', isProduction ? 'info' : 'debug'),
    format: optionalEnv('LOG_FORMAT', isProduction ? 'json' : 'pretty'),
  },

  // Audit log config
  audit: {
    enabled: process.env.AUDIT_ENABLED !== 'false',
    retentionDays: parseInt(optionalEnv('AUDIT_RETENTION_DAYS', '90'), 10),
  },

  // Runner images
  runners: {
    java: optionalEnv('RUNNER_IMAGE_JAVA', 'testcraft/runner-java:latest'),
    python: optionalEnv('RUNNER_IMAGE_PYTHON', 'testcraft/runner-python:latest'),
    csharp: optionalEnv('RUNNER_IMAGE_CSHARP', 'testcraft/runner-csharp:latest'),
    javascript: optionalEnv('RUNNER_IMAGE_JAVASCRIPT', 'testcraft/runner-javascript:latest'),
    typescript: optionalEnv('RUNNER_IMAGE_TYPESCRIPT', 'testcraft/runner-typescript:latest'),
    go: optionalEnv('RUNNER_IMAGE_GO', 'testcraft/runner-go:latest'),
    rust: optionalEnv('RUNNER_IMAGE_RUST', 'testcraft/runner-rust:latest'),
    ruby: optionalEnv('RUNNER_IMAGE_RUBY', 'testcraft/runner-ruby:latest'),
    php: optionalEnv('RUNNER_IMAGE_PHP', 'testcraft/runner-php:latest'),
    kotlin: optionalEnv('RUNNER_IMAGE_KOTLIN', 'testcraft/runner-kotlin:latest'),
  } as Record<string, string>,
};

export type Config = typeof config;
