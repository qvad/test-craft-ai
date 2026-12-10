/**
 * Report status and CSV export tests.
 */
import { describe, it, expect } from 'vitest';
import { buildExecutionReport, ReportGenerator } from './report-generator.js';
import type { StepResult } from './types.js';

const t = new Date('2026-01-01T00:00:00Z');
const step = (over: Partial<StepResult>): StepResult => ({
  id: 's1', name: 'step', type: 'http-request', status: 'passed', startTime: t, endTime: t, duration: 0,
  assertions: [], metrics: { startTime: t }, logs: [], ...over,
});

/** RFC 4180 split of one line (no embedded newlines in these rows). */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { cells.push(cell); cell = ''; }
    else cell += c;
  }
  cells.push(cell);
  return cells;
}

describe('buildExecutionReport status', () => {
  it('the run result can make the report worse, never better', () => {
    const failed = buildExecutionReport('e1', 'p', [step({ status: 'failed' })], { startTime: t, endTime: t, status: 'success' });
    expect(failed.status).toBe('failed');
    const aborted = buildExecutionReport('e2', 'p', [step({})], { startTime: t, endTime: t, status: 'aborted' });
    expect(aborted.status).toBe('aborted');
  });
});

describe('CSV export', () => {
  const csv = (steps: StepResult[]) =>
    new ReportGenerator().generate(buildExecutionReport('e3', 'p', steps, { startTime: t, endTime: t }), 'csv');

  it('neutralizes spreadsheet formulas in text cells and keeps 11 columns', () => {
    const out = csv([
      step({ id: 'a', name: "=CMD|' /C calc'!A0,<img src=x onerror=alert(1)>", status: 'failed', error: { message: '-1 rows' } }),
      step({ id: 'b', name: '@SUM(1)', type: 'http,request' }),
    ]);
    const lines = out.split('\n');
    expect(lines[1]).toContain(`"'=CMD|' /C calc'!A0,<img src=x onerror=alert(1)>"`);
    expect(lines[1]).toContain(",'-1 rows,");
    expect(lines[1]).toMatch(/,failed,0,/);
    expect(lines[2]).toContain("'@SUM(1)");
    expect(lines[2]).toContain('"http,request"');
    for (const line of lines) expect(splitCsvLine(line)).toHaveLength(11);
  });
});

describe('Markdown export', () => {
  it('summary has an Errors row; Total counts samples, so skipped steps are listed apart', () => {
    const report = buildExecutionReport('e4', 'p', [
      step({ id: 'a', status: 'passed' }),
      step({ id: 'b', status: 'passed' }),
      step({ id: 'c', status: 'skipped' }),
      step({ id: 'd', status: 'skipped' }),
      step({ id: 'e', status: 'error', error: { message: 'Run cancelled' } }),
    ], { startTime: t, endTime: t, status: 'aborted' });
    const md = new ReportGenerator().generate(report, 'markdown');
    // Counting rule (D3): totalTests = passed + failed + errors; skipped steps are not samples.
    expect(md).toContain('| Total Tests | 3 |');
    expect(md).toContain('| Failed | 0 ❌ |');
    expect(md).toContain('| Errors | 1 ⚠️ |');
    expect(md).toContain('| Skipped | 2 ⏭️ |');
  });
});

describe('HTML export', () => {
  const report = buildExecutionReport('e5', 'p', [
    step({ id: 'a', status: 'passed', duration: 5 }),
    step({ id: 'b', status: 'error', error: { message: 'boom' } }),
  ], { startTime: t, endTime: t, status: 'error' });

  it('summary has an Errors tile', () => {
    const html = new ReportGenerator().generate(report, 'html');
    expect(html).toMatch(/<div class="summary-card errors">\s*<div class="value">1<\/div>\s*<div class="label">Errors<\/div>/);
  });

  it('loads a pinned Chart.js before the script that draws the chart', () => {
    const html = new ReportGenerator().generate(report, 'html');
    const lib = html.indexOf('<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"></script>');
    const init = html.indexOf("document.getElementById('metricsChart')");
    expect(lib).toBeGreaterThan(-1);
    expect(init).toBeGreaterThan(lib);
  });
});
