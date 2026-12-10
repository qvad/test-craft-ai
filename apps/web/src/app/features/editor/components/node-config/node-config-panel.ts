import { Component, inject, computed, signal, effect, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Tabs, TabList, Tab, TabPanels, TabPanel } from 'primeng/tabs';
import { InputText } from 'primeng/inputtext';
import { Textarea } from 'primeng/textarea';
import { Select } from 'primeng/select';
import { Checkbox } from 'primeng/checkbox';
import { Button } from 'primeng/button';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { Tooltip } from 'primeng/tooltip';
import { ExecutionStore, TestPlanStore, TreeSelectionStore, isOn } from '../../../../core/services/state';
import { NodeRegistryService, FieldDef, RowColumn } from '../../../../core/services/node-registry.service';
import { AIApiService } from '../../../../core/services/ai';
import { NodeTypeIconComponent } from '../../../../shared/components/node-type-icon';
import { CodeEditorComponent } from '../../../../shared/components/code-editor';
import { AutoFillDialogComponent, ApplyEvent } from '../auto-fill-dialog/auto-fill-dialog';
import { NodeConfig, TreeNode, Variable } from '../../../../shared/models';

type Row = Record<string, unknown>;

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `var-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Edits the selected node. Forms come from the node registry schema, so every
 * field writes the config key the server executor reads. Keys the schema does
 * not know stay editable on the JSON tab; unsupported (imported) types are
 * edited as JSON only.
 */
@Component({
  selector: 'app-node-config-panel',
  standalone: true,
  imports: [
    FormsModule,
    Tabs,
    TabList,
    Tab,
    TabPanels,
    TabPanel,
    InputText,
    Textarea,
    Select,
    Checkbox,
    Button,
    ToggleSwitch,
    Tooltip,
    NodeTypeIconComponent,
    CodeEditorComponent,
    AutoFillDialogComponent
  ],
  template: `
    @if (selectedNode(); as node) {
      <div class="config-panel">
        <div class="config-panel__header">
          <div class="config-panel__title">
            <app-node-type-icon [type]="node.type" [size]="20"></app-node-type-icon>
            <input
              type="text"
              pInputText
              [ngModel]="node.name"
              (ngModelChange)="updateNode({ name: $event })"
              class="config-panel__name-input"
              aria-label="Node name"
            />
          </div>
          <div class="config-panel__actions">
            @if (!isRoot() && supported()) {
              <span [pTooltip]="aiApi.isConfigured() ? 'Use AI to fill configuration fields' : aiHint">
                <p-button
                  icon="pi pi-bolt"
                  label="AI Auto-Fill"
                  severity="secondary"
                  [outlined]="true"
                  size="small"
                  [disabled]="!aiApi.isConfigured()"
                  (onClick)="showAutoFillDialog.set(true)"
                />
              </span>
            }
            @if (!isRoot()) {
              <p-toggleswitch
                [ngModel]="node.enabled"
                (ngModelChange)="updateNode({ enabled: $event })"
                pTooltip="Enable/Disable"
              />
            }
            <span class="config-panel__type-label">{{ nodeMetadata()?.label ?? node.type }}</span>
            @if (!supported()) {
              <span class="badge badge--warn">unsupported</span>
            }
          </div>
        </div>

        @if (!isRoot() && supported() && aiApi.isConfigured()) {
          <app-auto-fill-dialog
            [visible]="showAutoFillDialog()"
            (visibleChange)="showAutoFillDialog.set($event)"
            [nodeType]="node.type"
            [nodeId]="node.id"
            [currentConfig]="node.config"
            (apply)="applyAutoFillSuggestions($event)"
          />
        }

        <p-tabs [value]="activeTab()" (valueChange)="activeTab.set($any($event))" styleClass="config-panel__tabs">
          <p-tablist>
            <p-tab value="config">{{ isRoot() ? 'Plan' : 'Configuration' }}</p-tab>
            @if (!isRoot()) {
              <p-tab value="advanced">Advanced</p-tab>
              <p-tab value="json">JSON</p-tab>
            }
          </p-tablist>
          <p-tabpanels>
            <p-tabpanel value="config">
              <div class="config-form">
                <div class="form-field">
                  <label for="node-description">Description</label>
                  <textarea
                    id="node-description"
                    pTextarea
                    [rows]="2"
                    [ngModel]="node.description ?? ''"
                    (ngModelChange)="updateNode({ description: $event || undefined })"
                    placeholder="Describe what this does..."
                  ></textarea>
                </div>

                @if (isRoot()) {
                  <div class="form-field">
                    <label for="plan-tags">Tags</label>
                    <input
                      id="plan-tags"
                      type="text"
                      pInputText
                      [ngModel]="tagsText()"
                      (ngModelChange)="updateTags($event)"
                      placeholder="smoke, api"
                    />
                    <small>Comma separated.</small>
                  </div>

                  <div class="form-field form-field--checkbox">
                    <p-checkbox
                      [ngModel]="planStopOnError()"
                      (ngModelChange)="setPlanStopOnError($event)"
                      [binary]="true"
                      inputId="plan-stop-on-error"
                    />
                    <label for="plan-stop-on-error">Stop on first failure (saved in the plan as settings.stopOnError)</label>
                  </div>

                  <div class="form-field">
                    <label>Variables</label>
                    <small>Available in every node as {{ variableSyntax }}.</small>
                    <table class="rows-table">
                      <thead>
                        <tr><th>Name</th><th>Value</th><th></th></tr>
                      </thead>
                      <tbody>
                        @for (v of variables(); track v.id; let i = $index) {
                          <tr>
                            <td><input pInputText [ngModel]="v.name" (ngModelChange)="updateVariable(i, 'name', $event)" aria-label="Variable name" /></td>
                            <td><input pInputText [ngModel]="v.value" (ngModelChange)="updateVariable(i, 'value', $event)" aria-label="Variable value" /></td>
                            <td><p-button icon="pi pi-trash" [text]="true" size="small" severity="danger" (onClick)="removeVariable(i)" /></td>
                          </tr>
                        }
                      </tbody>
                    </table>
                    <div><p-button icon="pi pi-plus" label="Add variable" [outlined]="true" size="small" (onClick)="addVariable()" /></div>
                  </div>
                } @else if (!supported()) {
                  <div class="form-info form-info--warn">
                    <i class="pi pi-exclamation-triangle"></i>
                    <span>
                      The runner does not support "{{ node.type }}". The node is kept in the plan as-is;
                      edit its config on the JSON tab.
                    </span>
                  </div>
                } @else {
                  @for (field of fields(); track field.key) {
                    <div class="form-field" [class.form-field--checkbox]="field.kind === 'boolean'">
                      @switch (field.kind) {
                        @case ('boolean') {
                          <p-checkbox
                            [ngModel]="!!value(field.key)"
                            (ngModelChange)="setConfig(field.key, $event)"
                            [binary]="true"
                            [inputId]="'f-' + field.key"
                          />
                          <label [for]="'f-' + field.key">{{ field.label }}</label>
                        }
                        @default {
                          <label [for]="'f-' + field.key">
                            {{ field.label }}@if (field.required) {<span class="required">*</span>}
                          </label>
                          @switch (field.kind) {
                            @case ('number') {
                              <input
                                [id]="'f-' + field.key"
                                type="text"
                                pInputText
                                inputmode="decimal"
                                [class.ng-invalid]="!!fieldError(field.key)"
                                [class.ng-dirty]="!!fieldError(field.key)"
                                [value]="numberText(field.key)"
                                (change)="commitNumber(field, $any($event.target).value)"
                                [placeholder]="field.placeholder ?? ''"
                              />
                              @if (fieldError(field.key); as err) {
                                <small class="error">{{ err }}</small>
                              } @else if (isExpression(field.key)) {
                                <small class="muted">expression, resolved at run time</small>
                              }
                            }
                            @case ('select') {
                              <p-select
                                [inputId]="'f-' + field.key"
                                [options]="field.options ?? []"
                                optionLabel="label"
                                optionValue="value"
                                [ngModel]="value(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                                [showClear]="!field.required"
                                appendTo="body"
                              />
                            }
                            @case ('textarea') {
                              <textarea
                                [id]="'f-' + field.key"
                                pTextarea
                                [rows]="4"
                                [ngModel]="textValue(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                                [placeholder]="field.placeholder ?? ''"
                              ></textarea>
                            }
                            @case ('code') {
                              <app-code-editor
                                [language]="field.language ?? 'text'"
                                [rows]="8"
                                [placeholder]="field.placeholder ?? ''"
                                [ngModel]="textValue(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                              />
                            }
                            @case ('list') {
                              <textarea
                                [id]="'f-' + field.key"
                                pTextarea
                                [rows]="3"
                                [ngModel]="listText(field.key)"
                                (ngModelChange)="setList(field.key, $event)"
                                [placeholder]="field.placeholder ?? 'One per line'"
                              ></textarea>
                            }
                            @case ('rows') {
                              <table class="rows-table">
                                <thead>
                                  <tr>
                                    @for (col of field.columns ?? []; track col.key) {
                                      <th>{{ col.label }}</th>
                                    }
                                    <th></th>
                                  </tr>
                                </thead>
                                <tbody>
                                  @for (row of rows(field.key); track $index; let i = $index) {
                                    <tr>
                                      @for (col of field.columns ?? []; track col.key) {
                                        <td>
                                          @switch (col.kind ?? 'text') {
                                            @case ('boolean') {
                                              <p-checkbox [binary]="true" [ngModel]="!!row[col.key]" (ngModelChange)="setRowCell(field.key, i, col, $event)" />
                                            }
                                            @case ('number') {
                                              <input pInputText type="number" [ngModel]="row[col.key]" (ngModelChange)="setRowCell(field.key, i, col, $event)" [attr.aria-label]="col.label" />
                                            }
                                            @case ('select') {
                                              <p-select [options]="col.options ?? []" optionLabel="label" optionValue="value" [ngModel]="row[col.key]" (ngModelChange)="setRowCell(field.key, i, col, $event)" appendTo="body" />
                                            }
                                            @case ('password') {
                                              <input pInputText type="password" [ngModel]="row[col.key]" (ngModelChange)="setRowCell(field.key, i, col, $event)" [attr.aria-label]="col.label" />
                                            }
                                            @default {
                                              <input pInputText [ngModel]="row[col.key]" (ngModelChange)="setRowCell(field.key, i, col, $event)" [attr.aria-label]="col.label" />
                                            }
                                          }
                                        </td>
                                      }
                                      <td><p-button icon="pi pi-trash" [text]="true" size="small" severity="danger" (onClick)="removeRow(field.key, i)" /></td>
                                    </tr>
                                  }
                                </tbody>
                              </table>
                              <div><p-button icon="pi pi-plus" label="Add row" [outlined]="true" size="small" (onClick)="addRow(field)" /></div>
                            }
                            @case ('map') {
                              <table class="rows-table">
                                <thead><tr><th>Name</th><th>Value</th><th></th></tr></thead>
                                <tbody>
                                  @for (entry of mapEntries(field.key); track $index; let i = $index) {
                                    <tr>
                                      <td><input pInputText [ngModel]="entry[0]" (ngModelChange)="setMapEntry(field.key, i, $event, entry[1])" aria-label="Name" /></td>
                                      <td><input pInputText [ngModel]="entry[1]" (ngModelChange)="setMapEntry(field.key, i, entry[0], $event)" aria-label="Value" /></td>
                                      <td><p-button icon="pi pi-trash" [text]="true" size="small" severity="danger" (onClick)="removeMapEntry(field.key, i)" /></td>
                                    </tr>
                                  }
                                </tbody>
                              </table>
                              <div><p-button icon="pi pi-plus" label="Add" [outlined]="true" size="small" (onClick)="addMapEntry(field.key)" /></div>
                            }
                            @case ('json') {
                              <textarea
                                [id]="'f-' + field.key"
                                pTextarea
                                class="mono"
                                [rows]="4"
                                [ngModel]="jsonText(field.key)"
                                (ngModelChange)="setJson(field.key, $event)"
                              ></textarea>
                              @if (fieldError(field.key); as err) {
                                <small class="error">{{ err }}</small>
                              }
                            }
                            @case ('csv') {
                              <textarea
                                [id]="'f-' + field.key"
                                pTextarea
                                class="mono"
                                [rows]="6"
                                [ngModel]="textValue(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                                placeholder="id,name&#10;1,alice&#10;2,bob"
                              ></textarea>
                              <div class="csv-actions">
                                <input #csvInput type="file" accept=".csv,.txt" style="display: none" (change)="loadCsv(field.key, $event)" />
                                <p-button icon="pi pi-upload" label="Load CSV file" [text]="true" size="small" (onClick)="csvInput.click()" />
                                <span class="muted">{{ csvRowCount(field.key) }} lines</span>
                              </div>
                            }
                            @case ('password') {
                              <input
                                [id]="'f-' + field.key"
                                type="password"
                                pInputText
                                [ngModel]="textValue(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                                [placeholder]="field.placeholder ?? ''"
                              />
                            }
                            @default {
                              <input
                                [id]="'f-' + field.key"
                                type="text"
                                pInputText
                                [ngModel]="textValue(field.key)"
                                (ngModelChange)="setConfig(field.key, $event)"
                                [placeholder]="field.placeholder ?? ''"
                              />
                            }
                          }
                        }
                      }
                      @if (field.hint) {
                        <small>{{ field.hint }}</small>
                      }
                    </div>
                  }
                  @if (extraKeys().length > 0) {
                    <div class="form-info">
                      <i class="pi pi-info-circle"></i>
                      <span>Other config keys ({{ extraKeys().join(', ') }}) are kept; edit them on the JSON tab.</span>
                    </div>
                  }
                }
              </div>
            </p-tabpanel>

            @if (!isRoot()) {
              <p-tabpanel value="advanced">
                <div class="config-form">
                  <div class="form-row">
                    <div class="form-field">
                      <label for="node-timeout">Timeout</label>
                      <input
                        id="node-timeout"
                        type="text"
                        pInputText
                        [value]="node.timeout ?? ''"
                        (change)="setNodeScalar('timeout', $any($event.target).value)"
                        placeholder="server default"
                      />
                      <small class="muted">Milliseconds, or a duration such as 1s or 500ms.</small>
                    </div>
                    <div class="form-field">
                      <label for="node-retries">Retries</label>
                      <input
                        id="node-retries"
                        type="text"
                        pInputText
                        [value]="node.retries ?? ''"
                        (change)="setNodeScalar('retries', $any($event.target).value)"
                        placeholder="0"
                      />
                    </div>
                  </div>
                  <div class="form-field form-field--checkbox">
                    <p-checkbox
                      [ngModel]="isOn(node.continueOnError)"
                      (ngModelChange)="updateNode({ continueOnError: $event || undefined })"
                      [binary]="true"
                      inputId="continueOnError"
                    />
                    <label for="continueOnError">Continue on error</label>
                  </div>
                  <small class="muted">Saved on the node (timeout, retries, continueOnError), not in its config.</small>
                </div>
              </p-tabpanel>

              <p-tabpanel value="json">
                <div class="config-form">
                  <small class="muted">The node config exactly as it is sent to the server. Changes apply when the JSON is valid.</small>
                  <textarea
                    pTextarea
                    class="mono json-editor"
                    [rows]="18"
                    [ngModel]="configJson()"
                    (ngModelChange)="setConfigJson($event)"
                    id="f-$config"
                    aria-label="Config JSON"
                  ></textarea>
                  @if (fieldError(configKey); as err) {
                    <small class="error">{{ err }}</small>
                  }
                </div>
              </p-tabpanel>
            }
          </p-tabpanels>
        </p-tabs>
      </div>
    } @else {
      <div class="config-panel config-panel--empty">
        <div class="empty-state">
          <i class="pi pi-box empty-state__icon"></i>
          @if (planStore.plan(); as plan) {
            <h3>{{ plan.name }}</h3>
            <p>{{ elementCount() }} elements. Select one in the tree to configure it.</p>
            @if (nodeSummary().length) {
              <ul class="plan-overview">
                @for (row of nodeSummary(); track row.label) {
                  <li><span>{{ row.label }}</span><strong>{{ row.count }}</strong></li>
                }
              </ul>
            }
            <p-button
              label="Run plan"
              icon="pi pi-play"
              size="small"
              [disabled]="!executionStore.canRun()"
              (onClick)="executionStore.execute()"
            />
          } @else {
            <h3>No plan open</h3>
            <p>No plans yet: create one or import a HOCON/JMeter file</p>
          }
        </div>
      </div>
    }
  `,
  styles: [`
    :host {
      display: block;
      height: 100%;
    }

    .config-panel {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }

    .config-panel__header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--tc-spacing-md);
      padding: var(--tc-spacing-sm) var(--tc-spacing-md);
      border-bottom: 1px solid var(--tc-border);
    }

    .config-panel__title {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
      flex: 1;
      min-width: 0;
    }

    .config-panel__name-input {
      flex: 1;
      min-width: 0;
      font-size: 15px;
      font-weight: 600;
    }

    .config-panel__actions {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
    }

    .config-panel__type-label {
      font-size: 12px;
      color: var(--tc-text-muted);
    }

    .badge {
      font-size: 10px;
      padding: 0 6px;
      border-radius: var(--tc-radius-sm);
    }

    .badge--warn {
      border: 1px solid var(--tc-warning);
      color: var(--tc-warning);
    }

    :host ::ng-deep .config-panel__tabs {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-height: 0;
    }

    :host ::ng-deep .config-panel__tabs .p-tabpanels {
      flex: 1;
      overflow: auto;
    }

    .config-form {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-md);
      padding: var(--tc-spacing-sm) 0;
      max-width: 900px;
    }

    .form-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: var(--tc-spacing-md);
    }

    .form-field {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-xs);
    }

    .form-field label {
      font-size: 12px;
      font-weight: 500;
      color: var(--tc-text-secondary);
    }

    .form-field small {
      font-size: 11px;
      color: var(--tc-text-muted);
    }

    .form-field--checkbox {
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--tc-spacing-sm);
    }

    .form-field--checkbox small {
      flex-basis: 100%;
    }

    .required {
      color: var(--tc-danger);
      margin-left: 2px;
    }

    .rows-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }

    .rows-table th {
      text-align: left;
      font-weight: 500;
      color: var(--tc-text-muted);
      padding: 2px var(--tc-spacing-xs);
    }

    .rows-table td {
      padding: 2px var(--tc-spacing-xs);
    }

    .rows-table input {
      width: 100%;
    }

    .mono,
    .json-editor {
      font-family: var(--tc-font-mono);
      font-size: 12px;
    }

    .csv-actions {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
    }

    .error {
      color: var(--tc-danger) !important;
    }

    .muted {
      color: var(--tc-text-muted);
      font-size: 11px;
    }

    .form-info {
      display: flex;
      align-items: flex-start;
      gap: var(--tc-spacing-sm);
      padding: var(--tc-spacing-sm);
      font-size: 12px;
      color: var(--tc-text-secondary);
      background: var(--tc-bg-tertiary);
      border-radius: var(--tc-radius-sm);
    }

    .form-info--warn {
      color: var(--tc-warning);
    }

    .config-panel--empty {
      align-items: center;
      justify-content: center;
    }

    .empty-state {
      text-align: center;
      color: var(--tc-text-muted);
    }

    .empty-state__icon {
      font-size: 48px;
      opacity: 0.3;
    }

    .empty-state h3 {
      margin: var(--tc-spacing-md) 0 var(--tc-spacing-xs);
      color: var(--tc-text-secondary);
    }

    .plan-overview {
      list-style: none;
      margin: var(--tc-spacing-md) auto;
      padding: 0;
      min-width: 220px;
      max-width: 320px;
      font-size: 12px;
      text-align: left;
    }

    .plan-overview li {
      display: flex;
      justify-content: space-between;
      padding: 2px 0;
      border-bottom: 1px solid var(--tc-border);
    }

    .plan-overview strong {
      color: var(--tc-text-primary);
    }
  `]
})
export class NodeConfigPanelComponent {
  protected readonly planStore = inject(TestPlanStore);
  protected readonly selectionStore = inject(TreeSelectionStore);
  protected readonly nodeRegistry = inject(NodeRegistryService);
  protected readonly aiApi = inject(AIApiService);
  protected readonly executionStore = inject(ExecutionStore);

  /** Plan elements, not counting the plan root. */
  readonly elementCount = computed(() => this.planStore.nodes().filter((n) => n.type !== 'root').length);

  /** Node counts by type label, most common first, for the plan overview. */
  readonly nodeSummary = computed(() => {
    const counts = new Map<string, number>();
    for (const node of this.planStore.nodes()) {
      if (node.type === 'root') continue;
      const label = this.nodeRegistry.get(node.type)?.label ?? node.type;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  });

  readonly variableSyntax = '${name}';
  readonly aiHint ='AI is not configured: configure AI_PROVIDER, AI_BASE_URL, AI_MODEL, AI_API_KEY on the API server';

  readonly selectedNode = this.selectionStore.selectedNode;
  readonly nodeMetadata = computed(() => {
    const node = this.selectedNode();
    return node ? this.nodeRegistry.get(node.type) : undefined;
  });
  readonly isRoot = computed(() => this.selectedNode()?.type === 'root');
  readonly supported = computed(() => {
    const node = this.selectedNode();
    return !node || node.type === 'root' || this.nodeRegistry.isSupported(node.type);
  });
  readonly fields = computed(() => {
    const node = this.selectedNode();
    return node ? this.nodeRegistry.getFields(node.type) : [];
  });
  /** Config keys present on the node that the schema has no field for. */
  readonly extraKeys = computed(() => {
    const node = this.selectedNode();
    if (!node) return [];
    const known = new Set(this.fields().map((f) => f.key));
    return Object.keys(node.config ?? {}).filter((k) => !known.has(k));
  });

  readonly variables = computed(() => this.planStore.plan()?.variables ?? []);
  readonly tagsText = computed(() => (this.planStore.plan()?.tags ?? []).join(', '));

  readonly activeTab = signal<'config' | 'advanced' | 'json'>('config');
  readonly showAutoFillDialog = signal(false);
  /** Store key of the JSON tab in the plan store's invalid fields. */
  readonly configKey = '$config';
  readonly isOn = isOn;

  /** Text of the JSON tab: invalid text from the store, else the config. */
  readonly configJson = computed(() => {
    const node = this.selectedNode();
    if (!node) return '{}';
    return this.planStore.invalidField(node.id, this.configKey)?.text ?? JSON.stringify(node.config ?? {}, null, 2);
  });

  /** The plan's stopOnError read with the boolean rule (true/yes/on). */
  readonly planStopOnError = computed(() => isOn(this.planStore.plan()?.settings?.stopOnError));

  /** Map editors keep rows with empty or duplicate names until they are fixed. */
  private readonly mapDrafts = signal<Record<string, [string, string][]>>({});

  constructor() {
    this.aiApi.refreshStatus();

    // Reset per-node editor state when the selection changes.
    effect(() => {
      const id = this.selectedNode()?.id;
      untracked(() => {
        this.mapDrafts.set({});
        this.showAutoFillDialog.set(false);
        if (id && this.selectedNode()?.type === 'root') this.activeTab.set('config');
      });
    });

    // Save or Run refused over an invalid field: show its tab and focus it (A-22).
    effect(() => {
      const request = this.planStore.focusRequest();
      const id = this.selectedNode()?.id;
      if (!request || request.nodeId !== id) return;
      untracked(() => {
        this.activeTab.set(request.field === this.configKey ? 'json' : 'config');
        setTimeout(() => document.getElementById(`f-${request.field}`)?.focus());
      });
    });
  }

  // ---------------------------------------------------------------- node

  updateNode(updates: Partial<TreeNode>): void {
    const node = this.selectedNode();
    if (node) this.planStore.updateNode(node.id, updates);
  }

  private config(): NodeConfig {
    return this.selectedNode()?.config ?? {};
  }

  value(key: string): unknown {
    return this.config()[key];
  }

  textValue(key: string): string {
    const v = this.value(key);
    if (v === undefined || v === null) return '';
    return typeof v === 'string' ? v : String(v);
  }

  /** The error of an invalid field on the selected node, else null. */
  fieldError(key: string): string | null {
    const node = this.selectedNode();
    return node ? (this.planStore.invalidField(node.id, key)?.error ?? null) : null;
  }

  private markInvalid(key: string, entry: { text: string; error: string; label: string } | null): void {
    const node = this.selectedNode();
    if (node) this.planStore.setInvalidField(node.id, key, entry);
  }

  /** Text of a number field: the invalid text, else the raw value (A-25). */
  numberText(key: string): string {
    const node = this.selectedNode();
    const invalid = node ? this.planStore.invalidField(node.id, key) : undefined;
    return invalid ? invalid.text : this.textValue(key);
  }

  /** True when a number field holds a `${...}` expression. */
  isExpression(key: string): boolean {
    const v = this.value(key);
    return typeof v === 'string' && v.includes('${');
  }

  /**
   * Commits a number field (A-21, A-25). Empty removes the key. A `${...}`
   * expression is stored as a string. Whole-number fields refuse fractions;
   * `decimal` fields accept them. Invalid text stays in the field and blocks
   * Save and Run.
   */
  commitNumber(field: FieldDef, text: string): void {
    const trimmed = text.trim();
    if (trimmed === '') {
      this.markInvalid(field.key, null);
      this.setConfig(field.key, undefined);
      return;
    }
    if (trimmed.includes('${')) {
      this.markInvalid(field.key, null);
      this.setConfig(field.key, trimmed);
      return;
    }
    const n = Number(trimmed);
    const whole = !field.decimal;
    const valid = Number.isFinite(n) && (!whole || Number.isInteger(n)) && (field.min === undefined || n >= field.min);
    if (!valid) {
      const kind = whole ? 'a whole number' : 'a number';
      const error = field.min === undefined ? `Must be ${kind}` : `Must be ${kind} ≥ ${field.min}`;
      this.markInvalid(field.key, { text, error, label: field.label });
      return;
    }
    this.markInvalid(field.key, null);
    this.setConfig(field.key, n);
  }

  /**
   * Sets node timeout or retries from text (A-2): digits become a number,
   * other text (a duration such as "1s") is kept as a string, empty removes it.
   */
  setNodeScalar(key: 'timeout' | 'retries', text: string): void {
    const trimmed = text.trim();
    const value = trimmed === '' ? undefined : /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
    this.updateNode({ [key]: value } as Partial<TreeNode>);
  }

  /** Writes plan settings.stopOnError as a boolean; other settings keys stay (A-3). */
  setPlanStopOnError(on: boolean): void {
    const plan = this.planStore.plan();
    if (!plan) return;
    this.planStore.updatePlan({ settings: { ...plan.settings, stopOnError: on } });
  }

  /** Sets one config key; empty values remove the key. */
  setConfig(key: string, value: unknown): void {
    const node = this.selectedNode();
    if (!node) return;
    const config: NodeConfig = { ...node.config };
    if (value === undefined || value === null || value === '') delete config[key];
    else config[key] = value;
    this.markInvalid(this.configKey, null);
    this.planStore.updateNode(node.id, { config });
  }

  // ---------------------------------------------------------------- list

  listText(key: string): string {
    const v = this.value(key);
    return Array.isArray(v) ? v.map((x) => String(x)).join('\n') : this.textValue(key);
  }

  setList(key: string, text: string): void {
    const items = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
    this.setConfig(key, items.length > 0 ? items : undefined);
  }

  // ---------------------------------------------------------------- rows

  rows(key: string): Row[] {
    const v = this.value(key);
    return Array.isArray(v) ? (v.filter((r) => r && typeof r === 'object') as Row[]) : [];
  }

  addRow(field: FieldDef): void {
    const row: Row = {};
    for (const col of field.columns ?? []) {
      if (col.kind === 'boolean') row[col.key] = false;
      else if (col.kind === 'select' && col.options?.length) row[col.key] = col.options[0].value;
      else row[col.key] = '';
    }
    this.setConfig(field.key, [...this.rows(field.key), row]);
  }

  removeRow(key: string, index: number): void {
    const next = this.rows(key).filter((_, i) => i !== index);
    this.setConfig(key, next.length > 0 ? next : undefined);
  }

  setRowCell(key: string, index: number, col: RowColumn, value: unknown): void {
    let v = value;
    if (col.kind === 'number') v = value === '' || value === null ? undefined : Number(value);
    const next = this.rows(key).map((r, i) => (i === index ? { ...r, [col.key]: v } : r));
    this.setConfig(key, next);
  }

  // ---------------------------------------------------------------- map

  mapEntries(key: string): [string, string][] {
    const draft = this.mapDrafts()[key];
    if (draft) return draft;
    const v = this.value(key);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    return Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, val === undefined || val === null ? '' : String(val)]);
  }

  private commitMap(key: string, entries: [string, string][]): void {
    this.mapDrafts.update((d) => ({ ...d, [key]: entries }));
    const record: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (k.trim()) record[k.trim()] = v;
    }
    const node = this.selectedNode();
    if (!node) return;
    const config: NodeConfig = { ...node.config };
    if (Object.keys(record).length > 0) config[key] = record;
    else delete config[key];
    this.markInvalid(this.configKey, null);
    this.planStore.updateNode(node.id, { config });
  }

  addMapEntry(key: string): void {
    this.commitMap(key, [...this.mapEntries(key), ['', '']]);
  }

  removeMapEntry(key: string, index: number): void {
    this.commitMap(key, this.mapEntries(key).filter((_, i) => i !== index));
  }

  setMapEntry(key: string, index: number, name: string, value: string): void {
    this.commitMap(key, this.mapEntries(key).map((e, i) => (i === index ? [name, value] : e)));
  }

  // ---------------------------------------------------------------- json

  /** Text of a JSON field: the invalid text from the store, else the value (A-22). */
  jsonText(key: string): string {
    const node = this.selectedNode();
    const invalid = node ? this.planStore.invalidField(node.id, key) : undefined;
    if (invalid) return invalid.text;
    const v = this.value(key);
    if (v === undefined) return '';
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  }

  /** Invalid JSON is kept in the store and blocks Save and Run (A-22). */
  setJson(key: string, text: string): void {
    const label = this.fields().find((f) => f.key === key)?.label ?? key;
    if (!text.trim()) {
      this.markInvalid(key, null);
      this.setConfig(key, undefined);
      return;
    }
    try {
      const parsed = JSON.parse(text);
      this.markInvalid(key, null);
      this.setConfig(key, parsed);
    } catch (e) {
      this.markInvalid(key, { text, error: `Invalid JSON: ${(e as Error).message}`, label });
    }
  }

  setConfigJson(text: string): void {
    const invalid = (error: string) => this.markInvalid(this.configKey, { text, error, label: 'Config JSON' });
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        invalid('The config must be a JSON object');
        return;
      }
      this.markInvalid(this.configKey, null);
      this.mapDrafts.set({});
      const node = this.selectedNode();
      if (node) this.planStore.updateNode(node.id, { config: parsed as NodeConfig });
    } catch (e) {
      invalid(`Invalid JSON: ${(e as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- csv

  async loadCsv(key: string, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) this.setConfig(key, await file.text());
    input.value = '';
  }

  csvRowCount(key: string): number {
    const text = this.textValue(key);
    return text ? text.split(/\r?\n/).filter((l) => l.trim().length > 0).length : 0;
  }

  // ---------------------------------------------------------------- plan (root)

  updateTags(text: string): void {
    const tags = text.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
    this.planStore.updatePlan({ tags });
  }

  addVariable(): void {
    const next: Variable[] = [...this.variables(), { id: newId(), name: '', value: '' }];
    this.planStore.updatePlan({ variables: next });
  }

  removeVariable(index: number): void {
    this.planStore.updatePlan({ variables: this.variables().filter((_, i) => i !== index) });
  }

  updateVariable(index: number, field: 'name' | 'value', value: string): void {
    const next = this.variables().map((v, i) => (i === index ? { ...v, [field]: value } : v));
    this.planStore.updatePlan({ variables: next });
  }

  // ---------------------------------------------------------------- ai

  applyAutoFillSuggestions(event: ApplyEvent): void {
    const node = this.selectedNode();
    if (!node) return;
    this.mapDrafts.set({});
    this.markInvalid(this.configKey, null);
    this.planStore.updateNode(node.id, { config: { ...node.config, ...event.values } });
  }
}
