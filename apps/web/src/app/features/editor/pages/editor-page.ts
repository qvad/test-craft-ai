import { Component, DestroyRef, OnDestroy, OnInit, inject, signal, computed, effect, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { KeyValuePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import { ButtonModule } from 'primeng/button';
import { TextareaModule } from 'primeng/textarea';
import { CheckboxModule } from 'primeng/checkbox';
import { AppShellComponent } from '../components/app-shell/app-shell';
import { TopToolbarComponent } from '../components/top-toolbar/top-toolbar';
import { TreePanelComponent } from '../components/tree-panel/tree-panel';
import { NodeConfigPanelComponent } from '../components/node-config/node-config-panel';
import { ExecutionPanelComponent } from '../components/execution-panel/execution-panel';
import { ExecutionStore, TestPlanStore } from '../../../core/services/state';
import { SettingsService } from '../../../core/services/settings';
import { AIApiService } from '../../../core/services/ai';
import { PlansApiService, PlanJson, JmxImportStats } from '../../../core/services/api';

type ImportFormat = 'hocon' | 'jmx';

/** What the import dialog shows after the server converted the file. */
interface ImportPreview {
  format: ImportFormat;
  name: string;
  nodeCount?: number;
  warnings: string[];
  stats?: JmxImportStats;
  /** Set for HOCON: the original text, saved with POST /plans on confirm (keeps comments). */
  hoconContent?: string;
  /** Set for JMX: the converted plan, saved only when the user confirms. */
  plan?: PlanJson;
}

function errorText(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}

function formatOf(fileName: string): ImportFormat | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jmx')) return 'jmx';
  if (lower.endsWith('.conf') || lower.endsWith('.hocon')) return 'hocon';
  return null;
}

@Component({
  selector: 'app-editor-page',
  standalone: true,
  imports: [
    KeyValuePipe,
    FormsModule,
    DialogModule,
    ButtonModule,
    TextareaModule,
    CheckboxModule,
    AppShellComponent,
    TopToolbarComponent,
    TreePanelComponent,
    NodeConfigPanelComponent,
    ExecutionPanelComponent
  ],
  template: `
    <app-shell
      [leftPanelSize]="leftPanelSize()"
      [bottomPanelSize]="bottomPanelSize()"
      (leftPanelSizeChange)="leftPanelSize.set($event)"
      (bottomPanelSizeChange)="bottomPanelSize.set($event)"
    >
      <app-top-toolbar
        toolbar
        (importRequested)="openImport()"
        (exportRequested)="onExport()"
        (settingsRequested)="openSettings()"
      ></app-top-toolbar>

      <app-tree-panel leftPanel></app-tree-panel>

      <app-node-config-panel centerPanel></app-node-config-panel>

      <app-execution-panel bottomPanel></app-execution-panel>
    </app-shell>

    @if (planStore.conflict(); as conflict) {
      <div class="editor-banner editor-banner--action" role="alert" data-testid="conflict-banner">
        <i class="pi pi-exclamation-triangle"></i>
        <span>Someone saved version {{ conflict.currentVersion }}.</span>
        <p-button label="Reload (your edits stay as a draft)" size="small" [text]="true" (onClick)="planStore.reloadAfterConflict()"></p-button>
        <p-button label="Overwrite" size="small" severity="danger" [text]="true" (onClick)="planStore.savePlan({ overwrite: true })"></p-button>
      </div>
    } @else if (planStore.staleDraft(); as stale) {
      <div class="editor-banner editor-banner--action" role="alert" data-testid="stale-draft-banner">
        <i class="pi pi-exclamation-triangle"></i>
        <span>You have unsaved edits from version {{ stale.draftVersion }}; the plan is now at version {{ stale.currentVersion }}.</span>
        <p-button label="Restore draft" size="small" [text]="true" (onClick)="planStore.restoreStaleDraft()"></p-button>
        <p-button label="Discard" size="small" severity="secondary" [text]="true" (onClick)="planStore.discardStaleDraft()"></p-button>
      </div>
    } @else if (banner(); as b) {
      <div class="editor-banner" [class.editor-banner--ok]="b.ok" role="alert" data-testid="editor-banner">
        <i class="pi" [class.pi-exclamation-triangle]="!b.ok" [class.pi-check-circle]="b.ok"></i>
        <span>{{ b.text }}</span>
        <button type="button" class="editor-banner__close" aria-label="Dismiss" (click)="dismissBanner()">
          <i class="pi pi-times"></i>
        </button>
      </div>
    }

    <!-- Unsaved changes (A-6) -->
    <p-dialog
      header="Unsaved changes"
      [visible]="!!planStore.leavePrompt()"
      (visibleChange)="$event || planStore.resolveLeave('cancel')"
      [modal]="true"
      [style]="{ width: '440px' }"
      [draggable]="false"
      [resizable]="false"
    >
      <p data-testid="leave-prompt">Unsaved changes in {{ planStore.leavePrompt()?.planName }}.</p>
      <ng-template pTemplate="footer">
        <p-button label="Cancel" [text]="true" (onClick)="planStore.resolveLeave('cancel')"></p-button>
        <p-button label="Discard" severity="danger" [text]="true" (onClick)="planStore.resolveLeave('discard')"></p-button>
        <p-button label="Save" icon="pi pi-save" (onClick)="planStore.resolveLeave('save')"></p-button>
      </ng-template>
    </p-dialog>

    <!-- Run of this plan still running (A-14) -->
    <p-dialog
      header="Run in progress"
      [visible]="!!executionStore.attachOffer()"
      (visibleChange)="$event || executionStore.dismissAttach()"
      [modal]="true"
      [style]="{ width: '440px' }"
      [draggable]="false"
      [resizable]="false"
    >
      <p>A run of this plan is still running.</p>
      <ng-template pTemplate="footer">
        <p-button label="Cancel" [text]="true" (onClick)="executionStore.dismissAttach()"></p-button>
        <p-button label="Start another" severity="secondary" [text]="true" (onClick)="executionStore.execute({ startAnother: true })"></p-button>
        <p-button label="Attach" icon="pi pi-link" (onClick)="executionStore.acceptAttach()"></p-button>
      </ng-template>
    </p-dialog>

    <!-- Import Dialog -->
    <p-dialog
      header="Import test plan"
      [(visible)]="showImportDialog"
      [modal]="true"
      [style]="{ width: '640px' }"
      [draggable]="false"
      [resizable]="false"
    >
      <div class="import-dialog">
        @if (!importPreview()) {
          <div
            class="drop-zone"
            [class.drop-zone--over]="dragOver()"
            (dragover)="onDragOver($event)"
            (dragleave)="dragOver.set(false)"
            (drop)="onDrop($event)"
            (click)="fileInput.click()"
          >
            <i class="pi pi-cloud-upload"></i>
            <span>Drop a .jmx, .hocon or .conf file and any .csv files, or click to choose</span>
            <small>For JMeter plans you can add the CSV files their CSV Data Set elements read.</small>
          </div>
          <input
            #fileInput
            type="file"
            multiple
            accept=".conf,.hocon,.jmx,.csv"
            style="display: none"
            (change)="onFilesPicked($event)"
          />

          @if (importFileName()) {
            <div class="import-file">
              <i class="pi pi-file"></i>
              <span>{{ importFileName() }}</span>
              <span class="import-file__format">{{ importFormat() === 'jmx' ? 'JMeter' : 'HOCON' }}</span>
            </div>
          }
          @if (csvNames().length > 0) {
            <div class="import-file">
              <i class="pi pi-table"></i>
              <span>CSV attachments: {{ csvNames().join(', ') }}</span>
              <button type="button" class="link-button" (click)="clearCsv()">remove</button>
            </div>
          }

          <details class="import-paste">
            <summary>Or paste HOCON / JMX text</summary>
            <textarea
              pTextarea
              [ngModel]="importContent()"
              (ngModelChange)="onPaste($event)"
              [rows]="10"
              placeholder="testcraft { plan { ... } }  or  <jmeterTestPlan ...>"
              class="import-dialog__textarea"
            ></textarea>
          </details>
        } @else {
          @let preview = importPreview()!;
          <div class="import-preview">
            <h4>{{ preview.name }}</h4>
            @if (preview.nodeCount !== undefined) {
              <p>{{ preview.nodeCount }} nodes imported.</p>
            }
            @if (preview.stats; as stats) {
              <p>
                {{ stats.elements }} JMeter elements: {{ stats.imported }} imported, {{ stats.skipped }} skipped.
              </p>
              <div class="import-preview__types">
                @for (entry of stats.byType | keyvalue; track entry.key) {
                  <span class="type-chip">{{ entry.key }}: {{ entry.value }}</span>
                }
              </div>
            }
            @if (preview.warnings.length > 0) {
              <h5>Warnings ({{ preview.warnings.length }})</h5>
              <ul class="import-preview__warnings">
                @for (w of preview.warnings; track $index) {
                  <li>{{ w }}</li>
                }
              </ul>
            } @else {
              <p class="muted">No warnings.</p>
            }
          </div>
        }

        @if (importError(); as err) {
          <div class="dialog-error"><i class="pi pi-times-circle"></i> {{ err }}</div>
        }
      </div>
      <ng-template pTemplate="footer">
        <p-button label="Cancel" [text]="true" (onClick)="closeImport()"></p-button>
        @if (!importPreview()) {
          <p-button
            label="Convert"
            icon="pi pi-arrow-right"
            [loading]="importBusy()"
            [disabled]="!importContent() || !importFormat()"
            (onClick)="convertImport()"
          ></p-button>
        } @else {
          <p-button
            label="Save and open"
            icon="pi pi-check"
            [loading]="importBusy()"
            (onClick)="confirmImport()"
          ></p-button>
        }
      </ng-template>
    </p-dialog>

    <!-- Settings Dialog -->
    <p-dialog
      header="Settings"
      [(visible)]="showSettingsDialog"
      [modal]="true"
      [style]="{ width: '520px' }"
      [draggable]="false"
      [resizable]="false"
    >
      <div class="settings-dialog">
        <div class="settings-section">
          <h4>Execution</h4>
          <div class="settings-item settings-item--checkbox">
            <p-checkbox
              [ngModel]="settingsService.executionSettings().stopOnFailure"
              (ngModelChange)="settingsService.updateExecutionSettings({ stopOnFailure: $event })"
              [binary]="true"
              inputId="stopOnFailure"
            />
            <label for="stopOnFailure">Stop on first failure</label>
          </div>
          <small class="settings-hint">Sent with each run as plan.settings.stopOnError.</small>
        </div>

        <div class="settings-section">
          <h4>AI</h4>
          @if (aiApi.status(); as status) {
            @if (status.configured) {
              <div class="settings-item">
                <label>Provider</label>
                <span>{{ status.provider ?? 'unknown' }}</span>
              </div>
              <div class="settings-item">
                <label>Model</label>
                <span>{{ status.model ?? 'unknown' }}</span>
              </div>
            } @else {
              <p class="settings-hint">AI is not configured on the API server.</p>
            }
          } @else if (aiApi.statusError(); as err) {
            <p class="settings-hint">Could not read the AI status: {{ err }}</p>
          } @else {
            <p class="settings-hint">Checking AI status...</p>
          }
          <small class="settings-hint">
            To change it, configure AI_PROVIDER, AI_BASE_URL, AI_MODEL, AI_API_KEY on the API server.
          </small>
        </div>
      </div>
      <ng-template pTemplate="footer">
        <p-button label="Close" icon="pi pi-check" (onClick)="showSettingsDialog = false"></p-button>
      </ng-template>
    </p-dialog>
  `,
  styles: [`
    :host {
      display: block;
      height: 100%;
    }

    .editor-banner {
      position: fixed;
      left: 50%;
      bottom: var(--tc-spacing-lg);
      transform: translateX(-50%);
      z-index: 1100;
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
      max-width: min(720px, calc(100vw - 32px));
      padding: var(--tc-spacing-sm) var(--tc-spacing-md);
      border-radius: var(--tc-radius-md, 6px);
      border: 1px solid var(--tc-warning);
      background: var(--tc-bg-secondary);
      color: var(--tc-text-primary);
      font-size: 13px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2);
    }

    .editor-banner .pi-exclamation-triangle { color: var(--tc-warning); }
    .editor-banner--ok { border-color: var(--tc-success); }
    .editor-banner--ok .pi-check-circle { color: var(--tc-success); }

    .editor-banner__close {
      background: none;
      border: none;
      cursor: pointer;
      color: var(--tc-text-muted);
    }

    .import-dialog {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-md);
    }

    .drop-zone {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--tc-spacing-xs);
      padding: var(--tc-spacing-xl);
      border: 2px dashed var(--tc-border);
      border-radius: var(--tc-radius-md, 6px);
      color: var(--tc-text-secondary);
      cursor: pointer;
      text-align: center;
    }

    .drop-zone i { font-size: 32px; opacity: 0.6; }
    .drop-zone small { color: var(--tc-text-muted); }

    .drop-zone--over {
      border-color: var(--tc-primary);
      background: var(--tc-primary-soft);
    }

    .import-file {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
      font-size: 13px;
    }

    .import-file__format {
      font-size: 11px;
      padding: 0 6px;
      border-radius: var(--tc-radius-sm);
      background: var(--tc-bg-tertiary);
      color: var(--tc-text-secondary);
    }

    .link-button {
      background: none;
      border: none;
      color: var(--tc-primary);
      cursor: pointer;
      font-size: 12px;
    }

    .import-paste summary {
      cursor: pointer;
      font-size: 13px;
      color: var(--tc-text-secondary);
      margin-bottom: var(--tc-spacing-sm);
    }

    .import-dialog__textarea {
      width: 100%;
      font-family: var(--tc-font-mono);
      font-size: 12px;
    }

    .import-preview h4 { margin: 0 0 var(--tc-spacing-sm); }
    .import-preview h5 { margin: var(--tc-spacing-md) 0 var(--tc-spacing-xs); }
    .import-preview p { margin: 0 0 var(--tc-spacing-xs); font-size: 13px; }

    .import-preview__types {
      display: flex;
      flex-wrap: wrap;
      gap: var(--tc-spacing-xs);
    }

    .type-chip {
      font-size: 11px;
      font-family: var(--tc-font-mono);
      padding: 1px 6px;
      border-radius: var(--tc-radius-sm);
      background: var(--tc-bg-tertiary);
    }

    .import-preview__warnings {
      max-height: 200px;
      overflow: auto;
      margin: 0;
      padding-left: var(--tc-spacing-lg);
      font-size: 12px;
      color: var(--tc-warning);
    }

    .dialog-error {
      color: var(--tc-danger);
      font-size: 13px;
    }

    .muted { color: var(--tc-text-muted); }

    .settings-dialog {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-lg);
    }

    .settings-section h4 {
      margin: 0 0 var(--tc-spacing-md) 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--tc-text-primary);
      padding-bottom: var(--tc-spacing-xs);
      border-bottom: 1px solid var(--tc-border);
    }

    .settings-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: var(--tc-spacing-xs) 0;
      font-size: 13px;
    }

    .settings-item label { color: var(--tc-text-secondary); }

    .settings-item--checkbox {
      justify-content: flex-start;
      gap: var(--tc-spacing-sm);
    }

    .settings-hint {
      display: block;
      margin: var(--tc-spacing-xs) 0 0;
      font-size: 12px;
      color: var(--tc-text-muted);
    }
  `]
})
export class EditorPageComponent implements OnInit, OnDestroy {
  protected readonly planStore = inject(TestPlanStore);
  private readonly plansApi = inject(PlansApiService);
  protected readonly settingsService = inject(SettingsService);
  protected readonly aiApi = inject(AIApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  leftPanelSize = signal(20);
  bottomPanelSize = signal(25);
  protected readonly executionStore = inject(ExecutionStore);

  /** Opens the results panel to at least 45% when a run starts, so the steps are visible. */
  private readonly expandOnRun = effect(() => {
    if (!this.executionStore.isExecuting()) return;
    untracked(() => {
      if (this.bottomPanelSize() < 45) this.bottomPanelSize.set(45);
    });
  });

  showImportDialog = false;
  showSettingsDialog = false;

  readonly importContent = signal('');
  readonly importFileName = signal('');
  readonly importFormat = signal<ImportFormat | null>(null);
  readonly csvFiles = signal<Record<string, string>>({});
  readonly csvNames = computed(() => Object.keys(this.csvFiles()));
  readonly importPreview = signal<ImportPreview | null>(null);
  readonly importError = signal<string | null>(null);
  readonly importBusy = signal(false);
  readonly dragOver = signal(false);

  /** Page-level message (export, plan not found); store errors and the save notice show too. */
  readonly notice = signal<string | null>(null);
  readonly banner = computed<{ text: string; ok: boolean } | null>(() => {
    const text = this.notice() ?? this.planStore.error();
    if (text) return { text, ok: false };
    const saved = this.planStore.notice();
    return saved ? { text: saved, ok: true } : null;
  });

  /** Kept for callers that read the banner text only. */
  readonly bannerText = computed(() => this.banner()?.text ?? null);

  /** Hides "Saved version N" after 3 s. */
  private readonly hideSavedNotice = effect((onCleanup) => {
    if (!this.planStore.notice()) return;
    const timer = setTimeout(() => this.planStore.clearNotice(), 3000);
    onCleanup(() => clearTimeout(timer));
  });

  /**
   * Ctrl/Cmd+S, registered on document in the capture phase: PrimeNG tabs stop
   * the propagation of keydown, so a window listener misses it (A-23).
   */
  private readonly keydownListener = (event: KeyboardEvent) => this.onKeyDown(event);

  ngOnInit(): void {
    document.addEventListener('keydown', this.keydownListener, true);
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const planId = params.get('planId');
      if (planId) void this.openRoutePlan(planId);
    });
  }

  ngOnDestroy(): void {
    document.removeEventListener('keydown', this.keydownListener, true);
  }

  onKeyDown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      // Commit a text field that is still being edited (fields commit on change/blur).
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) active.blur();
      void this.planStore.savePlan();
    }
  }

  /**
   * Opens the plan named in /editor/<planId> (A-5). An unknown id shows
   * "Plan <id> not found" and opens the last or first plan instead.
   */
  async openRoutePlan(planId: string): Promise<void> {
    if (this.planStore.plan()?.id === planId) return;
    if (await this.planStore.loadPlan(planId)) return;
    const error = this.planStore.error() ?? '';
    if (!/not found/i.test(error)) return;
    this.planStore.clearError();
    this.notice.set(`Plan ${planId} not found`);
    if (this.planStore.plans().length === 0) await this.planStore.loadPlans();
    const fallback = this.planStore.fallbackPlanId();
    if (!fallback || fallback === planId || this.planStore.plan()) return;
    if (await this.planStore.loadPlan(fallback)) {
      await this.router.navigate(['/editor', fallback], { replaceUrl: true }).catch(() => false);
    }
  }

  dismissBanner(): void {
    this.notice.set(null);
    this.planStore.clearError();
    this.planStore.clearNotice();
  }

  openSettings(): void {
    this.aiApi.refreshStatus();
    this.showSettingsDialog = true;
  }

  // ---------------------------------------------------------------- import

  openImport(): void {
    this.resetImport();
    this.showImportDialog = true;
  }

  closeImport(): void {
    this.showImportDialog = false;
    this.resetImport();
  }

  private resetImport(): void {
    this.importContent.set('');
    this.importFileName.set('');
    this.importFormat.set(null);
    this.csvFiles.set({});
    this.importPreview.set(null);
    this.importError.set(null);
    this.importBusy.set(false);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(true);
  }

  async onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    this.dragOver.set(false);
    await this.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  async onFilesPicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    await this.addFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  /** Takes one plan file (.conf/.hocon/.jmx) plus any number of CSV attachments. */
  async addFiles(files: File[]): Promise<void> {
    this.importError.set(null);
    const csv = { ...this.csvFiles() };
    for (const file of files) {
      if (file.name.toLowerCase().endsWith('.csv')) {
        csv[file.name.split(/[\\/]/).pop()!] = await file.text();
        continue;
      }
      const format = formatOf(file.name);
      if (!format) {
        this.importError.set(`${file.name}: use a .conf, .hocon, .jmx or .csv file`);
        continue;
      }
      this.importContent.set(await file.text());
      this.importFileName.set(file.name);
      this.importFormat.set(format);
    }
    this.csvFiles.set(csv);
  }

  clearCsv(): void {
    this.csvFiles.set({});
  }

  onPaste(text: string): void {
    this.importContent.set(text);
    this.importFileName.set('');
    const trimmed = text.trimStart();
    this.importFormat.set(trimmed ? (trimmed.startsWith('<') ? 'jmx' : 'hocon') : null);
  }

  /** Sends the file to the server and shows the result before the plan opens. */
  async convertImport(): Promise<void> {
    const content = this.importContent();
    const format = this.importFormat();
    if (!content || !format) return;

    this.importBusy.set(true);
    this.importError.set(null);
    try {
      if (format === 'jmx') {
        const files = this.csvFiles();
        const result = await this.plansApi.importJmx(content, {
          save: false,
          files: Object.keys(files).length > 0 ? files : undefined
        });
        this.importPreview.set({
          format,
          name: result.name,
          warnings: result.warnings ?? [],
          stats: result.stats,
          plan: result.plan
        });
      } else {
        // save: false: the preview stores nothing; Cancel leaves no plan behind (A-9).
        const result = await this.plansApi.previewHocon(content);
        this.importPreview.set({
          format,
          name: result.name,
          nodeCount: result.nodeCount,
          warnings: result.warnings ?? [],
          hoconContent: content
        });
      }
    } catch (e) {
      this.importError.set(`Import failed: ${errorText(e)}`);
    } finally {
      this.importBusy.set(false);
    }
  }

  /**
   * Saves the imported plan and opens it. With unsaved edits in the open plan
   * it asks first (Save / Discard / Cancel); the import is stored only after that.
   */
  async confirmImport(): Promise<void> {
    const preview = this.importPreview();
    if (!preview) return;
    this.importError.set(null);
    await this.planStore.guardUnsaved(() => this.saveImport(preview));
  }

  private async saveImport(preview: ImportPreview): Promise<void> {
    this.importBusy.set(true);
    try {
      let id: string | undefined;
      if (preview.hoconContent !== undefined) {
        id = (await this.plansApi.createFromHocon(preview.hoconContent)).id;
      } else if (preview.plan) {
        id = (await this.plansApi.create(preview.plan)).id;
      }
      if (!id) throw new Error('The server returned no plan id');
      await this.planStore.loadPlans();
      await this.planStore.loadPlan(id);
      await this.router.navigate(['/editor', id], { replaceUrl: true }).catch(() => false);
      this.closeImport();
    } catch (e) {
      this.importError.set(`Could not save the plan: ${errorText(e)}`);
      this.importBusy.set(false);
    }
  }

  // ---------------------------------------------------------------- export

  /**
   * Downloads the saved version of the plan as <name>.conf. Nothing is saved
   * implicitly: unsaved edits are not in the file (A-6).
   */
  async onExport(): Promise<void> {
    const plan = this.planStore.plan();
    if (!plan) return;
    this.notice.set(null);

    if (!plan.persisted) {
      this.notice.set('Save the plan before exporting.');
      return;
    }
    const dirty = this.planStore.isDirty();
    try {
      const result = await this.plansApi.exportHocon(plan.id);
      this.download(`${this.fileBaseName(result.name || plan.name)}.conf`, result.hoconContent);
      if (dirty) this.notice.set('Exported the saved version; your unsaved edits are not in the file.');
    } catch (e) {
      this.notice.set(`Export failed: ${errorText(e)}`);
    }
  }

  private fileBaseName(name: string): string {
    const base = name.trim().replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-');
    return base || 'test-plan';
  }

  private download(fileName: string, content: string): void {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }
}
