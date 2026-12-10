/**
 * JUnit XML reporter tests: control characters and CDATA terminators in
 * step data must not break strict XML parsers (python, CI JUnit readers).
 */
import { describe, it, expect } from 'vitest';
import { JUnitReporter } from './junit-reporter.js';
import type { ExecutionReport, StepResult } from './types.js';

const step = (over: Partial<StepResult>): StepResult => ({
  id: 's1',
  name: 'step',
  type: 'http-request',
  status: 'failed',
  startTime: new Date(),
  endTime: new Date(),
  duration: 5,
  assertions: [],
  metrics: { startTime: new Date() },
  logs: [],
  ...over,
});

const report: ExecutionReport = {
  id: 'r1',
  planName: 'control chars',
  environment: 'default',
  executionId: 'e1',
  startTime: new Date(),
  endTime: new Date(),
  duration: 5,
  status: 'failed',
  summary: {
    totalTests: 1, passed: 0, failed: 1, skipped: 0, errors: 0,
    totalAssertions: 1, passedAssertions: 0, failedAssertions: 1,
    duration: 5, startTime: new Date(), endTime: new Date(),
  },
  steps: [step({
    name: 'backspace step',
    assertions: [{ name: 'x', type: 'json-assertion', passed: false, message: 'expected ]]> value', expected: 'x' }],
    output: 'response body with ]]> terminator and  control char',
    logs: [{ timestamp: new Date(), level: 'error', message: 'log line  raw' }],
  })],
  logs: [{ timestamp: new Date(), level: 'info', message: 'run log ' }],
  metrics: { startTime: new Date() },
};

describe('JUnitReporter XML safety', () => {
  const xml = new JUnitReporter().generate(report);

  it('never emits raw XML-illegal control characters', () => {
    expect(xml).toMatch(/\uFFFD/);
    // eslint-disable-next-line no-control-regex
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
  });

  it('keeps every CDATA section balanced around embedded ]]> text', () => {
    expect((xml.match(/<!\[CDATA\[/g) ?? []).length).toBe((xml.match(/\]\]>/g) ?? []).length);
    expect(xml).toContain(']]]]><![CDATA[>');
  });

  it('escapes ]]> in attributes', () => {
    expect(xml).toContain(']]&gt; value');
  });
});
