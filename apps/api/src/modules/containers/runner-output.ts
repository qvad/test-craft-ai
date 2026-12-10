import type { ExecutionResult } from './types.js';

/**
 * Every runner.sh prints its result JSON last, between these two marker lines.
 * Progress lines ("Executing...") and compiler output come before the markers.
 */
export const RESULT_BEGIN_MARKER = '__TESTCRAFT_RESULT_BEGIN__';
export const RESULT_END_MARKER = '__TESTCRAFT_RESULT_END__';

/**
 * Exit codes of `timeout ${TIMEOUT}` when it stops the program: GNU timeout
 * (python image, Debian) exits 124. BusyBox timeout (the 9 Alpine images)
 * kills the program with SIGTERM, so the shell sees 143.
 */
export const TIMEOUT_EXIT_CODES = [124, 143];

/** The JSON that runner.sh writes to ${OUTPUT_DIR}/result.json. */
export interface RunnerResult {
  /** The exit code as a string, or "error" when compilation failed (java, kotlin). */
  status?: string;
  language?: string;
  duration_ms?: number;
  /** The program's stdout and stderr combined. */
  output?: string;
  exit_code: number;
  /** Only "compilation_failed" (java, kotlin). */
  error?: string;
}

export interface ParsedRunnerOutput {
  result: RunnerResult | null;
  /** The runner stdout without the result block: progress lines and build output. */
  log: string;
}

function toRunnerResult(text: string): RunnerResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const exitCode = Number(record.exit_code);
  if (record.exit_code === undefined || record.exit_code === null || !Number.isInteger(exitCode)) {
    return null;
  }
  return {
    status: record.status === undefined ? undefined : String(record.status),
    language: typeof record.language === 'string' ? record.language : undefined,
    duration_ms: typeof record.duration_ms === 'number' ? record.duration_ms : undefined,
    output: record.output === undefined || record.output === null ? undefined : String(record.output),
    exit_code: exitCode,
    error: typeof record.error === 'string' ? record.error : undefined,
  };
}

/**
 * Find the runner result in the exec stdout.
 * 1. The last block between the result markers.
 * 2. Images built before the markers: the last line that starts with "{"
 *    and parses, together with everything after it, as the result JSON.
 */
export function parseRunnerOutput(stdout: string): ParsedRunnerOutput {
  // A marker counts only on a line of its own. The program output sits inside
  // a JSON string, where newlines are escaped, so it cannot fake one.
  const onOwnLine = (index: number, length: number) =>
    (index === 0 || stdout[index - 1] === '\n') &&
    (index + length === stdout.length || stdout[index + length] === '\n' || stdout[index + length] === '\r');

  let begin = stdout.lastIndexOf(RESULT_BEGIN_MARKER);
  while (begin >= 0) {
    if (onOwnLine(begin, RESULT_BEGIN_MARKER.length)) {
      const bodyStart = begin + RESULT_BEGIN_MARKER.length;
      let end = stdout.indexOf(RESULT_END_MARKER, bodyStart);
      while (end >= 0 && !onOwnLine(end, RESULT_END_MARKER.length)) {
        end = stdout.indexOf(RESULT_END_MARKER, end + 1);
      }
      const body = end >= 0 ? stdout.slice(bodyStart, end) : stdout.slice(bodyStart);
      const result = toRunnerResult(body.trim());
      if (result) {
        const after = end >= 0 ? stdout.slice(end + RESULT_END_MARKER.length) : '';
        return { result, log: (stdout.slice(0, begin) + after).trim() };
      }
    }
    begin = begin > 0 ? stdout.lastIndexOf(RESULT_BEGIN_MARKER, begin - 1) : -1;
  }

  // Fallback: line starts, last first.
  let pos = stdout.length;
  while (pos > 0) {
    const lineStart = stdout.lastIndexOf('\n', pos - 1) + 1;
    if (stdout[lineStart] === '{') {
      const result = toRunnerResult(stdout.slice(lineStart).trim());
      if (result) return { result, log: stdout.slice(0, lineStart).trim() };
    }
    pos = lineStart - 1;
  }

  return { result: null, log: stdout.trim() };
}

export type RunnerResultFields = Pick<
  ExecutionResult,
  'status' | 'output' | 'error' | 'exitCode' | 'log' | 'stderr'
>;

/**
 * Map the captured exec output of /app/runner.sh to the ExecutionResult fields.
 * The exit code comes from the runner JSON. Without a parsable result, the
 * exec exit code decides and the raw stdout becomes the output.
 */
export function mapRunnerResult(exec: {
  stdout: string;
  stderr: string;
  exitCode: number;
}): RunnerResultFields {
  const { result, log } = parseRunnerOutput(exec.stdout);
  const stderr = exec.stderr.trim() || undefined;

  if (!result) {
    return {
      status: 'error',
      output: exec.stdout,
      error:
        stderr ??
        (exec.exitCode === 0
          ? 'Runner printed no result JSON'
          : `Runner exited with code ${exec.exitCode} and printed no result JSON`),
      exitCode: exec.exitCode,
      stderr,
    };
  }

  const exitCode = result.exit_code;
  const status: ExecutionResult['status'] =
    exitCode === 0 ? 'success' : TIMEOUT_EXIT_CODES.includes(exitCode) ? 'timeout' : 'error';

  let error: string | undefined;
  if (status === 'timeout') {
    error = `Timed out: the runner stopped the program (exit code ${exitCode})`;
  } else if (status === 'error') {
    error = result.error ?? stderr ?? `Exited with code ${exitCode}`;
  }

  return {
    status,
    output: result.output ?? '',
    error,
    exitCode,
    log: log || undefined,
    stderr,
  };
}
