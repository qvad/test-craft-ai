import { pino, type LoggerOptions, type LogFn } from 'pino';
import { config } from '../config/index.js';

/**
 * Sensitive data patterns to mask in logs
 */
const MASK_PATTERNS: [RegExp, string][] = [
  [/password["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi, 'password=***MASKED***'],
  [/api[_-]?key["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi, 'api_key=***MASKED***'],
  [/token["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi, 'token=***MASKED***'],
  [/secret["']?\s*[=:]\s*["']?([^"'\s,}]+)/gi, 'secret=***MASKED***'],
  [/bearer\s+([^\s"']+)/gi, 'Bearer ***MASKED***'],
  [/:\/\/([^:]+):([^@]+)@/gi, '://$1:***MASKED***@'],
  [/AKIA[A-Z0-9]{16}/g, '***AWS_KEY_MASKED***'],
];

/**
 * Mask sensitive data in log messages
 */
export function maskSensitiveData(obj: unknown): unknown {
  if (typeof obj === 'string') {
    let masked = obj;
    for (const [pattern, replacement] of MASK_PATTERNS) {
      masked = masked.replace(pattern, replacement);
    }
    return masked;
  }

  if (Array.isArray(obj)) {
    return obj.map(maskSensitiveData);
  }

  // Error fields are not enumerable: copy them, or the logged error would be {}.
  if (obj instanceof Error) {
    return maskSensitiveData({ ...obj, type: obj.name, message: obj.message, stack: obj.stack });
  }

  if (obj && typeof obj === 'object') {
    const masked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      // Mask known sensitive field names
      if (/password|secret|token|apikey|api_key|authorization/i.test(key)) {
        masked[key] = '***MASKED***';
      } else {
        masked[key] = maskSensitiveData(value);
      }
    }
    return masked;
  }

  return obj;
}

/**
 * Logger options with sensitive data masking: formatters.log masks the merged
 * object, hooks.logMethod masks the message string and its format arguments.
 */
export const loggerOptions: LoggerOptions = {
  // Same level as the Fastify logger (config.logging.level).
  level: config.logging.level,
  formatters: {
    log(obj: Record<string, unknown>) {
      return maskSensitiveData(obj) as Record<string, unknown>;
    },
  },
  hooks: {
    logMethod(args, method) {
      const masked = args.map((arg) => (typeof arg === 'string' ? maskSensitiveData(arg) : arg));
      return method.apply(this, masked as Parameters<LogFn>);
    },
  },
};

export const logger = pino({
  ...loggerOptions,
  transport: process.env.NODE_ENV !== 'production'
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
        },
      }
    : undefined,
});

export type Logger = typeof logger;

/**
 * Create a child logger with context
 */
export function createChildLogger(context: Record<string, unknown>): pino.Logger {
  return logger.child(context);
}
