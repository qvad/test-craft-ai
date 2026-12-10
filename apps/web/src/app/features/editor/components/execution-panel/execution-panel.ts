import { Component, computed, inject, signal, ViewChild, ElementRef, AfterViewChecked } from '@angular/core';
import { JsonPipe, NgClass, UpperCasePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { Button } from 'primeng/button';
import { Tabs, TabList, Tab, TabPanels, TabPanel } from 'primeng/tabs';
import { Tooltip } from 'primeng/tooltip';
import { ExecutionStore, ExecutionStep, MAX_STEPS } from '../../../../core/services/state';

/**
 * Live view of the current server run: status, Run/Stop, one row per executed
 * step (expandable to request, response, assertions and output), the log stream
 * and the final summary from execution:completed.
 */
@Component({
  selector: 'app-execution-panel',
  standalone: true,
  imports: [JsonPipe, NgClass, UpperCasePipe, RouterLink, Button, Tabs, TabList, Tab, TabPanels, TabPanel, Tooltip],
  template: `
    <div class="execution-panel">
      <div class="execution-panel__header">
        <div class="execution-panel__status">
          <div class="status-indicator" [ngClass]="'status-indicator--' + executionStore.status()"></div>
          <span>{{ statusText() }}</span>
          @if (executionStore.reason(); as reason) {
            <small class="execution-panel__reason">{{ reason }}</small>
          }
        </div>

        @if (executionStore.summary(); as summary) {
          <div class="execution-panel__summary">
            <span>{{ summary.totalTests }} tests</span>
            <span class="stat stat--passed"><i class="pi pi-check-circle"></i>{{ summary.passed }} passed</span>
            <span class="stat stat--failed"><i class="pi pi-times-circle"></i>{{ summary.failed }} failed</span>
            <span class="stat stat--skipped"><i class="pi pi-minus-circle"></i>{{ summary.skipped }} skipped</span>
            <span class="stat"><i class="pi pi-clock"></i>{{ formatDuration(summary.duration) }}</span>
          </div>
        } @else if (executionStore.status() !== 'idle') {
          <div class="execution-panel__stats">
            <span class="stat stat--passed" pTooltip="Passed steps">
              <i class="pi pi-check-circle"></i>{{ executionStore.stepCounts().passed }}
            </span>
            <span class="stat stat--failed" pTooltip="Failed steps">
              <i class="pi pi-times-circle"></i>{{ executionStore.stepCounts().failed }}
            </span>
            <span class="stat stat--skipped" pTooltip="Skipped steps">
              <i class="pi pi-minus-circle"></i>{{ executionStore.stepCounts().skipped }}
            </span>
          </div>
        }

        <div class="execution-panel__actions">
          @if (!executionStore.isExecuting()) {
            <p-button
              icon="pi pi-play"
              [text]="true"
              size="small"
              severity="success"
              pTooltip="Run"
              [disabled]="!executionStore.canRun()"
              (onClick)="onRun()"
            />
          } @else {
            <p-button
              icon="pi pi-stop"
              [text]="true"
              size="small"
              severity="danger"
              pTooltip="Stop"
              [disabled]="!executionStore.canStop()"
              (onClick)="onStop()"
            />
          }
          @if (executionStore.executionId() && !executionStore.isExecuting()) {
            <p-button
              icon="pi pi-external-link"
              [text]="true"
              size="small"
              pTooltip="View Full Report"
              [routerLink]="['/reports', executionStore.executionId()]"
            />
          }
          <p-button
            icon="pi pi-trash"
            [text]="true"
            size="small"
            pTooltip="Clear"
            [disabled]="executionStore.isExecuting()"
            (onClick)="onClear()"
          />
        </div>
      </div>

      @if (executionStore.error(); as error) {
        <div class="execution-panel__error"><i class="pi pi-exclamation-triangle"></i> {{ error }}</div>
      }

      <p-tabs value="steps" styleClass="execution-panel__tabs">
        <p-tablist>
          <p-tab value="steps">Steps ({{ executionStore.steps().length }})</p-tab>
          <p-tab value="logs">Logs ({{ executionStore.logs().length }})</p-tab>
        </p-tablist>
        <p-tabpanels>
          <p-tabpanel value="steps">
            <div class="steps">
              @if (executionStore.steps().length === 0) {
                <div class="panel-empty">
                  <i class="pi pi-list"></i>
                  <span>{{ executionStore.isExecuting() ? 'Waiting for the first step...' : 'Run the plan to see each step here' }}</span>
                </div>
              } @else {
                @if (executionStore.stepsCapped()) {
                  <div class="panel-notice">{{ cappedNotice }}</div>
                }
                <div class="steps-filter">
                  <p-button label="All" size="small" [text]="failedOnly()" (onClick)="failedOnly.set(false)" />
                  <p-button
                    [label]="'Failed only (' + failedCount() + ')'"
                    size="small"
                    severity="danger"
                    [text]="!failedOnly()"
                    [disabled]="failedCount() === 0 && !failedOnly()"
                    (onClick)="failedOnly.set(true)"
                  />
                </div>
                <table class="steps-table">
                  <thead>
                    <tr>
                      <th class="col-status"></th>
                      <th>Thread</th>
                      <th>Name</th>
                      <th class="col-num">Duration</th>
                      <th class="col-num">Assertions</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (step of visibleSteps(); track step.seq) {
                      <tr
                        class="step-row"
                        [ngClass]="'step-row--' + step.status"
                        (click)="toggleStep(step.seq)"
                      >
                        <td class="col-status">
                          <i class="pi" [ngClass]="statusIcon(step.status)"></i>
                        </td>
                        <td class="mono">{{ step.thread }}</td>
                        <td>
                          <i class="pi step-row__caret" [ngClass]="expanded().has(step.seq) ? 'pi-chevron-down' : 'pi-chevron-right'"></i>
                          {{ step.nodeName }}
                        </td>
                        <td class="col-num">{{ formatDuration(step.duration) }}</td>
                        <td class="col-num">{{ assertionText(step) }}</td>
                        <td class="error-cell" [pTooltip]="step.error ?? ''">{{ step.error ?? '' }}</td>
                      </tr>
                      @if (expanded().has(step.seq)) {
                        <tr class="step-detail">
                          <td colspan="6">
                            <div class="step-detail__grid">
                              @if (step.request; as req) {
                                <section>
                                  <h4>Request</h4>
                                  <pre>{{ req.method }} {{ req.url }}
{{ headerText(req.headers) }}@if (req.body) {

{{ req.body }}}</pre>
                                </section>
                              }
                              @if (step.response; as res) {
                                <section>
                                  <h4>Response</h4>
                                  <pre>{{ res.statusCode }} {{ res.statusText }}
{{ headerText(res.headers) }}

{{ res.body }}</pre>
                                </section>
                              }
                              @if (step.assertions.length > 0) {
                                <section>
                                  <h4>Assertions</h4>
                                  <ul class="assertions">
                                    @for (a of step.assertions; track $index) {
                                      <li [class.failed]="!a.passed">
                                        <i class="pi" [ngClass]="a.passed ? 'pi-check' : 'pi-times'"></i>
                                        {{ a.name }}@if (a.message) {: {{ a.message }}}
                                      </li>
                                    }
                                  </ul>
                                </section>
                              }
                              @if (step.output) {
                                <section>
                                  <h4>Output</h4>
                                  <pre>{{ step.output }}</pre>
                                </section>
                              }
                              @if (step.extractedVariables && hasKeys(step.extractedVariables)) {
                                <section>
                                  <h4>Extracted variables</h4>
                                  <pre>{{ step.extractedVariables | json }}</pre>
                                </section>
                              }
                              @if (!step.request && !step.response && step.assertions.length === 0 && !step.output) {
                                <span class="muted">{{ step.nodeType }}: no request, response or output recorded</span>
                              }
                            </div>
                          </td>
                        </tr>
                      }
                    }
                  </tbody>
                </table>
              }
            </div>
          </p-tabpanel>

          <p-tabpanel value="logs">
            <div class="console-output" #consoleOutput>
              @for (log of executionStore.logs(); track log.seq) {
                <div class="log-entry" [ngClass]="'log-entry--' + log.level">
                  <span class="log-entry__level">{{ log.level | uppercase }}</span>
                  @if (log.thread) {
                    <span class="log-entry__thread">{{ log.thread }}</span>
                  }
                  <span class="log-entry__message">{{ log.message }}</span>
                </div>
              }
              @if (executionStore.logs().length === 0) {
                <div class="panel-empty">
                  <i class="pi pi-terminal"></i>
                  <span>Execution logs will appear here</span>
                </div>
              }
            </div>
          </p-tabpanel>
        </p-tabpanels>
      </p-tabs>
    </div>
  `,
  styles: [`
    .execution-panel {
      display: flex;
      flex-direction: column;
      height: 100%;
      background: var(--tc-bg-secondary);
    }

    .execution-panel__header {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-md);
      padding: var(--tc-spacing-sm) var(--tc-spacing-md);
      border-bottom: 1px solid var(--tc-border);
    }

    .execution-panel__reason {
      color: var(--text-color-secondary);
    }

    .panel-notice {
      padding: 4px 8px;
      font-size: 12px;
      color: var(--text-color-secondary);
    }

    .execution-panel__status {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
      font-size: 13px;
      font-weight: 500;
    }

    .status-indicator {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--tc-text-muted);
    }

    .status-indicator--starting,
    .status-indicator--running,
    .status-indicator--cancelling {
      background: var(--tc-primary);
      animation: pulse 1s infinite;
    }

    .status-indicator--success { background: var(--tc-success); }
    .status-indicator--failed,
    .status-indicator--error { background: var(--tc-danger); }
    .status-indicator--cancelled { background: var(--tc-warning); }

    .execution-panel__stats {
      display: flex;
      gap: var(--tc-spacing-md);
    }

    .stat {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-xs);
      font-size: 12px;
      font-weight: 500;
    }

    .stat--passed { color: var(--tc-success); }
    .stat--failed { color: var(--tc-danger); }
    .stat--skipped { color: var(--tc-text-muted); }

    .execution-panel__actions {
      display: flex;
      gap: 2px;
      margin-left: auto;
    }

    .execution-panel__error {
      padding: var(--tc-spacing-xs) var(--tc-spacing-md);
      font-size: 12px;
      color: var(--tc-danger);
      background: color-mix(in srgb, var(--tc-danger) 8%, transparent);
    }

    .execution-panel__summary {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--tc-spacing-md);
      font-size: 12px;
    }

    .steps-filter {
      display: flex;
      gap: 2px;
      padding: var(--tc-spacing-xs) var(--tc-spacing-sm);
    }

    :host ::ng-deep .execution-panel__tabs {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      min-height: 0;
    }

    :host ::ng-deep .execution-panel__tabs .p-tablist { flex-shrink: 0; }

    :host ::ng-deep .execution-panel__tabs .p-tabpanels {
      flex: 1;
      position: relative;
      min-height: 0;
    }

    :host ::ng-deep .execution-panel__tabs .p-tabpanel {
      position: absolute;
      inset: 0;
      overflow: hidden;
    }

    .steps,
    .console-output {
      height: 100%;
      overflow: auto;
    }

    .steps-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }

    .steps-table th {
      position: sticky;
      top: 0;
      background: var(--tc-bg-tertiary);
      color: var(--tc-text-secondary);
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      text-align: left;
      padding: var(--tc-spacing-xs) var(--tc-spacing-sm);
    }

    .steps-table td {
      padding: var(--tc-spacing-xs) var(--tc-spacing-sm);
      border-bottom: 1px solid var(--tc-border);
      vertical-align: top;
    }

    .col-status { width: 28px; }
    .col-num { width: 90px; text-align: right; }

    .step-row { cursor: pointer; }
    .step-row:hover td { background: var(--tc-bg-tertiary); }
    .step-row--passed .pi { color: var(--tc-success); }
    .step-row--failed .pi { color: var(--tc-danger); }
    .step-row--skipped .pi { color: var(--tc-text-muted); }
    .step-row__caret { font-size: 10px; color: var(--tc-text-muted) !important; }

    .mono,
    pre {
      font-family: var(--tc-font-mono);
    }

    .error-cell {
      color: var(--tc-danger);
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .step-detail td { background: var(--tc-bg-primary); }

    .step-detail__grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: var(--tc-spacing-md);
    }

    .step-detail h4 {
      margin: 0 0 var(--tc-spacing-xs);
      font-size: 11px;
      text-transform: uppercase;
      color: var(--tc-text-secondary);
    }

    .step-detail pre {
      margin: 0;
      max-height: 240px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 11px;
    }

    .assertions {
      list-style: none;
      margin: 0;
      padding: 0;
    }

    .assertions li .pi { color: var(--tc-success); }
    .assertions li.failed { color: var(--tc-danger); }
    .assertions li.failed .pi { color: var(--tc-danger); }

    .muted { color: var(--tc-text-muted); }

    .console-output {
      font-family: var(--tc-font-mono);
      font-size: 12px;
      padding: var(--tc-spacing-sm);
      background: var(--tc-bg-primary);
    }

    .log-entry {
      display: flex;
      gap: var(--tc-spacing-sm);
      padding: 2px 0;
      line-height: 1.4;
    }

    .log-entry__level {
      width: 50px;
      flex-shrink: 0;
      font-weight: 600;
    }

    .log-entry__thread { color: var(--tc-text-muted); flex-shrink: 0; }
    .log-entry--info .log-entry__level { color: var(--tc-info); }
    .log-entry--warn .log-entry__level { color: var(--tc-warning); }
    .log-entry--error .log-entry__level { color: var(--tc-danger); }
    .log-entry--debug .log-entry__level { color: var(--tc-text-muted); }

    .log-entry__message {
      color: var(--tc-text-primary);
      word-break: break-word;
    }

    .panel-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--tc-text-muted);
      gap: var(--tc-spacing-sm);
      font-family: inherit;
    }

    .panel-empty i {
      font-size: 24px;
      opacity: 0.5;
    }

    @keyframes pulse {
      50% { opacity: 0.5; }
    }
  `]
})
export class ExecutionPanelComponent implements AfterViewChecked {
  protected readonly executionStore = inject(ExecutionStore);

  /** Shown when the step list holds only the newest MAX_STEPS steps (A-12). */
  readonly cappedNotice = `Showing the last ${String(MAX_STEPS).replace(/\B(?=(\d{3})+$)/g, ' ')} steps; the counters include every step.`;

  /** The status line: "Ready", "Reconnecting…", or the status in title case. */
  readonly statusText = computed(() => {
    const status = this.executionStore.status();
    if (status === 'idle') return 'Ready';
    if (status === 'reconnecting') return 'Reconnecting…';
    return status.charAt(0).toUpperCase() + status.slice(1);
  });

  @ViewChild('consoleOutput') consoleOutput?: ElementRef<HTMLDivElement>;

  /** Step rows the user has expanded, by step seq. */
  readonly expanded = signal<Set<number>>(new Set());

  /** When true, the steps table shows failed steps only. */
  readonly failedOnly = signal(false);

  readonly failedCount = computed(
    () => this.executionStore.steps().filter((s) => s.status === 'failed').length,
  );

  readonly visibleSteps = computed(() => {
    const steps = this.executionStore.steps();
    return this.failedOnly() ? steps.filter((s) => s.status === 'failed') : steps;
  });

  private lastLogCount = 0;

  ngAfterViewChecked(): void {
    const count = this.executionStore.logs().length;
    if (count > this.lastLogCount && this.consoleOutput?.nativeElement) {
      const el = this.consoleOutput.nativeElement;
      el.scrollTop = el.scrollHeight;
    }
    this.lastLogCount = count;
  }

  toggleStep(seq: number): void {
    const next = new Set(this.expanded());
    if (next.has(seq)) next.delete(seq);
    else next.add(seq);
    this.expanded.set(next);
  }

  statusIcon(status: string): string {
    if (status === 'passed') return 'pi-check-circle';
    if (status === 'failed') return 'pi-times-circle';
    return 'pi-minus-circle';
  }

  assertionText(step: ExecutionStep): string {
    if (step.assertions.length === 0) return '';
    const passed = step.assertions.filter((a) => a.passed).length;
    return `${passed}/${step.assertions.length}`;
  }

  headerText(headers: Record<string, string> | undefined): string {
    return Object.entries(headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n');
  }

  hasKeys(value: Record<string, unknown>): boolean {
    return Object.keys(value).length > 0;
  }

  formatDuration(ms: number | undefined): string {
    if (ms === undefined || ms === null) return '';
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
  }

  onRun(): void {
    this.expanded.set(new Set());
    this.executionStore.execute();
  }

  onStop(): void {
    this.executionStore.stop();
  }

  onClear(): void {
    this.expanded.set(new Set());
    this.executionStore.clearExecution();
  }
}
