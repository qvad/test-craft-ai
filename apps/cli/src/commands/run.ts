/**
 * Run Command - Execute test plans
 */

import * as fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import ora from 'ora';
import axios from 'axios';
import { authHeaders } from '../auth.js';
import { errorMessage } from '../errors.js';
import { printProblems, validateOnServer } from './validate.js';
import WebSocket from 'ws';

interface RunOptions {
  environment?: string;
  var?: string[];
  output: string;
  format: string[];
  apiUrl: string;
  csv?: string[];
  dryRun?: boolean;
  verbose?: boolean;
  ci?: boolean;
}

export interface ExecutionResult {
  executionId: string;
  status: 'success' | 'failed' | 'error' | 'cancelled';
  /** Samples: transaction-controller parents and skipped steps are not counted. */
  totalTests: number;
  passed: number;
  failed: number;
  /** Skipped steps, outside totalTests. */
  skipped: number;
  /** Transaction-controller parents, when the plan has any. */
  transactions?: number;
  duration: number;
  results: NodeResult[];
  error?: string;
  /** Why the result is not success (from the server), for example "No step ran". */
  reason?: string;
}

/** The report formats the API writes. */
export const REPORT_FORMATS = ['json', 'junit', 'html', 'markdown', 'csv'] as const;

/** A wrong option value, found before the run is submitted. The CLI exits 2. */
export class UsageError extends Error {}

/** The server could not be reached for too long while following a run. The CLI exits 1. */
export class LostContactError extends Error {}

/**
 * The -f values as a list of formats: "junit,json" and "junit json" both work.
 * Throws UsageError for a format the API does not write.
 */
export function parseReportFormats(values: string[]): string[] {
  const formats: string[] = [];
  for (const value of values.flatMap((v) => v.split(','))) {
    const format = value.trim().toLowerCase();
    if (!format) continue;
    if (!(REPORT_FORMATS as readonly string[]).includes(format)) {
      throw new UsageError(`Unknown report format "${value.trim()}"; use one of ${REPORT_FORMATS.join(', ')}`);
    }
    if (!formats.includes(format)) formats.push(format);
  }
  return formats;
}

/** Creates the -o directory (mkdir -p) and checks that the CLI can write to it. Throws UsageError. */
export async function prepareOutputDir(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true });
    if (!(await fs.stat(dir)).isDirectory()) throw new Error('not a directory');
    await fs.access(dir, fsConstants.W_OK);
  } catch (err) {
    throw new UsageError(`Cannot write reports to ${dir}: ${errorMessage(err)}`);
  }
}

/** Timing of the run stream and of the status polls that replace it when it is lost. */
export interface WatchTimings {
  /** WebSocket ping interval; a ping without a pong by the next one means the stream is lost. */
  pingIntervalMs: number;
  /** Delay between status polls after the stream is lost. */
  pollIntervalMs: number;
  /** Timeout of one status poll. */
  pollTimeoutMs: number;
  /** Give up when nothing came from the server for this long. */
  lostContactMs: number;
}

export const DEFAULT_WATCH_TIMINGS: WatchTimings = {
  pingIntervalMs: 15_000,
  pollIntervalMs: 2_000,
  pollTimeoutMs: 10_000,
  lostContactMs: 60_000,
};

/** How long the CLI waits for the API to accept a cancel. */
const CANCEL_TIMEOUT_MS = 10_000;

interface NodeResult {
  nodeId: string;
  nodeName: string;
  status: 'passed' | 'failed' | 'skipped' | 'error';
  duration: number;
  error?: string;
  assertions?: AssertionResult[];
}

interface AssertionResult {
  name: string;
  passed: boolean;
  message?: string;
}

export async function runCommand(file: string, options: RunOptions): Promise<void> {
  const spinner = ora();

  try {
    // Option values are checked before anything runs: a wrong -f must not cost a whole run
    const formats = parseReportFormats(options.format);

    // Read the plan: HOCON, or a JMeter .jmx file that the API converts first
    spinner.start('Reading test plan...');
    const content = await fs.readFile(file, 'utf-8');
    let source: { hoconContent: string } | { plan: unknown };
    if (file.toLowerCase().endsWith('.jmx')) {
      const files = await readCsvFiles(options.csv);
      const imported = await axios.post(`${options.apiUrl}/api/v1/plans/import-jmx`, {
        jmxContent: content,
        save: false,
        files,
      });
      source = { plan: imported.data.plan };
      spinner.succeed(`JMeter plan converted (${imported.data.stats.imported} elements)`);
      for (const warning of imported.data.warnings ?? []) {
        console.log(chalk.yellow(`  ⚠ ${warning}`));
      }
    } else {
      source = { hoconContent: content };
      spinner.succeed('Test plan loaded');
    }

    // Parse variables
    const variables: Record<string, string> = {};
    if (options.var) {
      for (const v of options.var) {
        const eqIdx = v.indexOf('=');
        if (eqIdx > 0) {
          const key = v.substring(0, eqIdx);
          const value = v.substring(eqIdx + 1);
          variables[key] = value;
        } else {
          console.warn(chalk.yellow(`  ⚠ Warning: ignoring variable "${v}": use KEY=VALUE`));
        }
      }
    }

    // Dry run mode
    if (options.dryRun) {
      spinner.start('Validating test plan...');
      const validation = await validateOnServer(options.apiUrl, {
        ...source,
        environment: options.environment,
        variables,
      });
      if (!validation.valid) {
        spinner.fail(chalk.red('Validation failed'));
        const errors = validation.errors.length > 0 ? validation.errors : ['The API reported the plan as invalid'];
        printProblems(errors, validation.warnings);
        process.exit(1);
      }
      spinner.succeed('Validation complete');

      console.log(chalk.cyan('\nExecution Plan (Dry Run):'));
      console.log(chalk.gray('─'.repeat(50)));
      if (validation.executionPlan) {
        printExecutionPlan(validation.executionPlan);
      } else {
        printProblems([], validation.warnings);
      }
      return;
    }

    await prepareOutputDir(options.output);

    // Submit test plan for execution
    spinner.start('Submitting test plan...');
    const response = await axios.post(`${options.apiUrl}/api/v1/plans/execute`, {
      ...source,
      environment: options.environment,
      variables,
    });

    const { executionId } = response.data;
    spinner.succeed(`Execution started: ${chalk.cyan(executionId)}`);

    // Ctrl-C and SIGTERM (a CI job cancel) cancel the run on the server: containers stop and
    // the teardown still runs. After Ctrl-C the CLI follows the run to its end and writes the
    // reports (exit 130); after SIGTERM it exits 143 once the API accepted the cancel. A second
    // signal also stops the teardown ({"force": true}) and exits at once.
    let interrupted: NodeJS.Signals | undefined;
    const cancelUrl = `${options.apiUrl}/api/v1/executions/${executionId}/cancel`;
    const onSignal = (signal: NodeJS.Signals) => {
      if (interrupted) {
        const code = signalExitCode(interrupted);
        console.log(chalk.yellow(`\nStopping the teardown of run ${executionId} too.`));
        axios
          .post(cancelUrl, { force: true }, { timeout: CANCEL_TIMEOUT_MS })
          .catch((err) => console.error(chalk.red(`Could not stop the teardown: ${errorMessage(err)}`)))
          .finally(() => process.exit(code));
        return;
      }
      interrupted = signal;
      const code = signalExitCode(signal);
      console.log(
        chalk.yellow(
          `\nCancelling run ${executionId}: the teardown still runs. ` +
            `${signal === 'SIGINT' ? 'Press Ctrl-C again' : 'Send the signal again'} to stop the teardown too.`
        )
      );
      axios
        .post(cancelUrl, {}, { timeout: CANCEL_TIMEOUT_MS })
        .then((res) => {
          if (res.data?.message) console.log(chalk.yellow(String(res.data.message)));
          if (signal !== 'SIGINT') {
            console.log(chalk.yellow(`Run ${executionId} was cancelled on the server; its teardown runs there.`));
            process.exit(code);
          }
        })
        .catch((err) => {
          console.error(chalk.red(`Could not cancel run ${executionId}: ${errorMessage(err)}`));
          process.exit(code);
        });
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    // Follow the run on the stream; when the stream is lost, by polling its status
    let result: ExecutionResult;
    try {
      result = await watchExecution(options.apiUrl, executionId, options.verbose);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }

    // The summary first, so that a report problem never hides the result of the run
    printSummary(result);
    let code = exitCodeFor(result.status, { ci: options.ci, interrupted: interrupted !== undefined });

    // A run that ended in an error still has a report (run-level error testcase); write it
    // when the server has one.
    spinner.start('Writing reports...');
    try {
      await generateReports(options.apiUrl, executionId, options.output, formats);
      spinner.succeed(`Reports saved to ${chalk.cyan(options.output)}`);
    } catch (err) {
      spinner.fail(chalk.red(`Could not write reports: ${errorMessage(err)}`));
      // Missing reports must not look like a green run; a failing run keeps its own code
      if (code === 0) code = 1;
    }

    if (code !== 0) {
      process.exit(code);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      spinner.stop();
      console.error(chalk.red(`error: ${err.message}`));
      process.exit(2);
    }
    if (err instanceof LostContactError) {
      spinner.fail(chalk.red(err.message));
      process.exit(1);
    }
    spinner.fail(chalk.red('Execution failed'));
    console.error(chalk.red(errorMessage(err)));
    // The plan could not be read, sent or run: never report success, with or without --ci.
    process.exit(1);
  }
}

/**
 * CSV files for a JMX import, keyed by the path as given (\ written as /, not made absolute),
 * so the API can match the filename in each CSV Data Set Config. Two files with the same
 * name in different folders stay apart. A path given twice is an error.
 */
export async function readCsvFiles(paths: string[] | undefined): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const csvFile of paths ?? []) {
    const key = csvFile.replace(/\\/g, '/');
    if (key in files) throw new Error(`--csv lists ${key} twice`);
    files[key] = await fs.readFile(csvFile, 'utf-8');
  }
  return files;
}

/**
 * Exit code for a finished run. Test failures exit 1 only with --ci. A run that ended in
 * an error or was cancelled did not test the plan, so it exits non-zero in every mode
 * (130 when the user pressed Ctrl-C).
 */
export function exitCodeFor(
  status: 'success' | 'failed' | 'error' | 'cancelled',
  options: { ci?: boolean; interrupted?: boolean }
): number {
  if (status === 'success') return 0;
  if (status === 'cancelled') return options.interrupted ? 130 : 1;
  if (status === 'failed') return options.ci ? 1 : 0;
  return 1;
}

/** 130 for SIGINT, 143 for SIGTERM (128 + the signal number). */
function signalExitCode(signal: NodeJS.Signals): number {
  return signal === 'SIGTERM' ? 143 : 130;
}

/**
 * Follows a run to its end: on the WebSocket stream, and by polling the run status when the
 * stream closes early, errors or stops answering pings. Throws LostContactError when nothing
 * came from the server for timings.lostContactMs.
 */
export async function watchExecution(
  apiUrl: string,
  executionId: string,
  verbose?: boolean,
  timings: WatchTimings = DEFAULT_WATCH_TIMINGS
): Promise<ExecutionResult> {
  const stream = await followStream(apiUrl, executionId, verbose, timings);
  if ('result' in stream) return stream.result;
  console.log(chalk.yellow('Stream lost; following the run by polling'));
  return pollUntilDone(apiUrl, executionId, stream.lastContact, timings);
}

type StreamOutcome = { result: ExecutionResult } | { lost: true; lastContact: number };

function followStream(
  apiUrl: string,
  executionId: string,
  verbose: boolean | undefined,
  timings: WatchTimings
): Promise<StreamOutcome> {
  return new Promise((resolve) => {
    const wsUrl = apiUrl.replace(/^http(s?):\/\//, 'ws$1://');
    const ws = new WebSocket(`${wsUrl}/api/v1/executions/${executionId}/stream`, {
      headers: authHeaders(),
      handshakeTimeout: timings.pingIntervalMs,
    });

    let runError: string | undefined;
    let lastContact = Date.now();
    let awaitingPong = false;
    let settled = false;
    let pinger: NodeJS.Timeout | undefined;
    const nodeResults: Map<string, NodeResult> = new Map();

    const settle = (outcome: StreamOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(pinger);
      resolve(outcome);
    };
    const lost = () => {
      if (settled) return;
      settle({ lost: true, lastContact });
      ws.terminate();
    };

    ws.on('open', () => {
      lastContact = Date.now();
      // A connection that stalls (no data, no close) is found by a ping without a pong
      pinger = setInterval(() => {
        if (awaitingPong) return lost();
        awaitingPong = true;
        try {
          ws.ping();
        } catch {
          lost();
        }
      }, timings.pingIntervalMs);
    });

    ws.on('pong', () => {
      awaitingPong = false;
      lastContact = Date.now();
    });

    ws.on('message', (data) => {
      lastContact = Date.now();
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return; // Skip malformed messages
      }

      switch (event.type) {
        case 'execution:started':
          console.log(chalk.cyan('\nExecution started'));
          console.log(chalk.gray('─'.repeat(50)));
          break;

        case 'node:started':
          if (verbose) {
            console.log(chalk.yellow(`▶ ${event.nodeName}`));
          }
          break;

        case 'node:completed': {
          // A promoted event repeats a sub-result already printed: record it, do not print again
          if (!event.promoted) {
            const status = event.status === 'passed'
              ? chalk.green('✓')
              : event.status === 'failed'
              ? chalk.red('✗')
              : chalk.yellow('○');
            // A sub-result (a sample inside a transaction) is printed indented under its parent
            const indent = event.subResult ? '  ↳ ' : '';

            console.log(`${indent}${status} ${event.nodeName} ${chalk.gray(`(${event.duration}ms)`)}`);

            if (event.status === 'failed' && event.error) {
              console.log(chalk.red(`${event.subResult ? '    ' : ''}  └─ ${event.error}`));
            }
          }

          // Sub-results are not results of their own; the promoted event records them when needed
          if (event.subResult) break;

          nodeResults.set(event.nodeId, {
            nodeId: event.nodeId,
            nodeName: event.nodeName,
            status: event.status,
            duration: event.duration,
            error: event.error,
            assertions: event.assertions,
          });
          break;
        }

        case 'log':
          if (event.level === 'warn' || event.level === 'error') {
            console.log(chalk.yellow(`! ${event.message}`));
          }
          break;

        case 'execution:completed':
          settle({
            result: {
              executionId,
              status: event.status,
              totalTests: event.totalTests,
              passed: event.passed,
              failed: event.failed,
              skipped: event.skipped,
              transactions: transactionCount(event.transactions),
              duration: event.duration,
              results: Array.from(nodeResults.values()),
              error: event.error ?? runError,
              reason: event.reason,
            },
          });
          ws.close();
          // A close handshake through a stalled connection would hold the process for 30 s
          setTimeout(() => ws.terminate(), 1000).unref();
          break;

        case 'execution:error':
          // The server sends execution:completed after this; wait for it so that the
          // totals and reports are those of the finished run.
          runError = String(event.error ?? 'Unknown error');
          console.log(chalk.red(`✗ Run error: ${runError}`));
          break;
      }
    });

    ws.on('close', () => {
      if (runError !== undefined) {
        // An error without a completed event (for example "Execution not found").
        settle({
          result: {
            executionId,
            status: 'error',
            totalTests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            duration: 0,
            results: Array.from(nodeResults.values()),
            error: runError,
            reason: runError,
          },
        });
      }
      lost();
    });

    // A failed connect, a reset or a handshake timeout: ws emits close after this
    ws.on('error', () => lost());
  });
}

/**
 * Polls GET /executions/<id> until the run is no longer running. Gives up with
 * LostContactError when no answer came for timings.lostContactMs since lastContact.
 */
async function pollUntilDone(
  apiUrl: string,
  executionId: string,
  lastContact: number,
  timings: WatchTimings
): Promise<ExecutionResult> {
  for (;;) {
    try {
      const response = await axios.get(`${apiUrl}/api/v1/executions/${executionId}`, {
        timeout: timings.pollTimeoutMs,
      });
      lastContact = Date.now();
      if (response.data?.status !== 'running') return resultFromStatus(executionId, response.data);
    } catch (err) {
      // An answer from the API (404: the API restarted and lost the run, 401, ...) ends the wait
      if (axios.isAxiosError(err) && err.response && err.response.status < 500) {
        throw new Error(`Reading the status of run ${executionId} failed: ${errorMessage(err)}`);
      }
    }
    const left = lastContact + timings.lostContactMs - Date.now();
    if (left <= 0) {
      throw new LostContactError(`Lost contact with the server; run ${executionId} may still be running there`);
    }
    await new Promise((done) => setTimeout(done, Math.min(timings.pollIntervalMs, left)));
  }
}

/** An ExecutionResult from the body of GET /executions/<id> for a run that ended. */
export function resultFromStatus(executionId: string, data: any): ExecutionResult {
  const lifecycle: Record<string, ExecutionResult['status']> = {
    completed: 'success',
    failed: 'error',
    cancelled: 'cancelled',
  };
  const results: NodeResult[] = Array.isArray(data?.results)
    ? data.results.map((step: any) => ({
        nodeId: step.nodeId,
        nodeName: step.nodeName,
        status: step.status,
        duration: step.duration,
        error: step.error,
        assertions: step.assertions,
      }))
    : [];
  return {
    executionId,
    status: data?.result ?? lifecycle[data?.status] ?? 'error',
    totalTests: data?.totalTests ?? 0,
    passed: data?.passed ?? 0,
    failed: data?.failed ?? 0,
    skipped: data?.skipped ?? 0,
    transactions: transactionCount(data?.transactions),
    duration: data?.duration ?? 0,
    results,
    error: data?.error,
    reason: data?.reason,
  };
}

/** The run status gives a count; a report summary gives { total, ... }. */
function transactionCount(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object' && typeof (value as { total?: unknown }).total === 'number') {
    return (value as { total: number }).total;
  }
  return undefined;
}

async function generateReports(
  apiUrl: string,
  executionId: string,
  outputDir: string,
  formats: string[]
): Promise<void> {
  await fs.mkdir(outputDir, { recursive: true });

  for (const format of formats) {
    const response = await axios.get(`${apiUrl}/api/v1/executions/${executionId}/report`, {
      params: { format },
      responseType: 'text',
      transformResponse: (data) => data,
    });
    const ext = ({ junit: 'xml', markdown: 'md' } as Record<string, string>)[format] ?? format;
    await fs.writeFile(path.join(outputDir, `test-report.${ext}`), response.data, 'utf-8');
  }
}

function printExecutionPlan(plan: any): void {
  console.log(`Name: ${chalk.cyan(plan.name)}`);
  console.log(`Environment: ${chalk.cyan(plan.environment || 'default')}`);
  console.log(`Total Nodes: ${chalk.cyan(plan.nodeCount)}`);

  if (plan.nodes) {
    console.log(chalk.gray('\nNodes to execute:'));
    for (const node of plan.nodes) {
      console.log(`  ${chalk.yellow(node.type)} ${node.name}`);
    }
  }

  if (plan.warnings && plan.warnings.length > 0) {
    console.log(chalk.yellow('\nWarnings:'));
    for (const warning of plan.warnings) {
      console.log(`  ⚠ ${warning}`);
    }
  }
}

export function printSummary(result: ExecutionResult): void {
  console.log(chalk.gray('\n' + '─'.repeat(50)));
  console.log(chalk.cyan('Execution Summary'));
  console.log(chalk.gray('─'.repeat(50)));

  const statusColor = result.status === 'success' ? chalk.green : chalk.red;
  console.log(`Status: ${statusColor(result.status.toUpperCase())}`);
  if (result.status !== 'success' && result.reason) {
    console.log(`Reason: ${chalk.red(result.reason)}`);
  }
  // For a run error the reason is the error itself: print it once
  if (result.error && result.error !== result.reason) {
    console.log(`Error: ${chalk.red(result.error)}`);
  }
  console.log(`Duration: ${chalk.cyan(`${result.duration}ms`)}`);
  console.log(`Total Tests: ${chalk.cyan(result.totalTests)}`);
  console.log(`  ${chalk.green('✓ Passed:')} ${result.passed}`);
  console.log(`  ${chalk.red('✗ Failed:')} ${result.failed}`);
  // Skipped steps and transaction-controller parents are not samples, so not in Total Tests
  console.log(`${chalk.yellow('○ Skipped:')} ${result.skipped ?? 0} ${chalk.gray('(not in Total Tests)')}`);
  if (result.transactions !== undefined) {
    console.log(`Transactions: ${chalk.cyan(result.transactions)} ${chalk.gray('(not in Total Tests)')}`);
  }

  if (result.failed > 0) {
    console.log(chalk.red('\nFailed Tests:'));
    for (const node of result.results.filter((n) => n.status === 'failed')) {
      console.log(`  ${chalk.red('✗')} ${node.nodeName}`);
      if (node.error) {
        console.log(`    ${chalk.gray(node.error)}`);
      }
    }
  }
}
