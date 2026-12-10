import { Component, computed, effect, inject, Output, EventEmitter } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Button } from 'primeng/button';
import { Select } from 'primeng/select';
import { InputText } from 'primeng/inputtext';
import { Tooltip } from 'primeng/tooltip';
import { Dialog } from 'primeng/dialog';
import { TestPlanStore, ExecutionStore, LAST_PLAN_KEY } from '../../../../core/services/state';
import { PlanSummary } from '../../../../shared/models';
import { ThemeService } from '../../../../core/services/theme/theme.service';
import { ThemePickerComponent } from '../../../../shared/components/theme-picker';

@Component({
  selector: 'app-top-toolbar',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    Button,
    Select,
    InputText,
    Tooltip,
    Dialog,
    ThemePickerComponent
  ],
  template: `
    <div class="toolbar">
      <div class="toolbar__left">
        <div class="toolbar__logo">
          <i class="pi pi-bolt" style="color: var(--tc-primary); font-size: 20px;"></i>
          <span class="toolbar__title tc-display">TestCraft AI</span>
        </div>

        <div class="toolbar__divider"></div>

        <p-select
          [options]="planStore.plans()"
          [ngModel]="selectedPlan()"
          (ngModelChange)="onPlanSelect($event)"
          optionLabel="name"
          placeholder="Select Test Plan"
          emptyMessage="No plans yet: create one or import a HOCON/JMeter file"
          styleClass="toolbar__plan-selector"
          [showClear]="false"
        >
          <ng-template pTemplate="selectedItem" let-plan>
            @if (plan) {
              <div class="plan-option">
                <i class="pi pi-folder"></i>
                <span>{{ plan.name }}</span>
                @if (planStore.isDirty()) {
                  <span class="plan-option__dirty">*</span>
                }
              </div>
            }
          </ng-template>
          <ng-template pTemplate="item" let-plan>
            <div class="plan-option">
              <i class="pi pi-folder"></i>
              <span>{{ plan.name }}</span>
              @if (plan.draft) {
                <span class="plan-option__status plan-option__status--draft">local draft</span>
              } @else {
                <span class="plan-option__status plan-option__status--ready">v{{ plan.version }}</span>
              }
            </div>
          </ng-template>
        </p-select>

        <p-button
          icon="pi pi-plus"
          [text]="true"
          pTooltip="New Test Plan"
          tooltipPosition="bottom"
          (onClick)="showNewPlanDialog = true"
        />

        <p-button
          icon="pi pi-save"
          [text]="true"
          [disabled]="!planStore.isDirty() || planStore.isSaving()"
          pTooltip="Save (Ctrl+S)"
          tooltipPosition="bottom"
          (onClick)="onSave()"
        />
      </div>

      <div class="toolbar__center">
        <p-button
          icon="pi pi-play"
          label="Run"
          size="small"
          [disabled]="!executionStore.canRun()"
          pTooltip="Execute Test Plan"
          tooltipPosition="bottom"
          (onClick)="onRun()"
        />

        @if (executionStore.isExecuting()) {
          <p-button
            icon="pi pi-stop"
            [text]="true"
            severity="danger"
            [disabled]="!executionStore.canStop()"
            [pTooltip]="executionStore.teardown() ? 'Stop the teardown' : 'Stop Execution'"
            tooltipPosition="bottom"
            (onClick)="onStop()"
          />
        }
      </div>

      <div class="toolbar__right">
        <p-button
          icon="pi pi-chart-bar"
          label="Reports"
          [text]="true"
          size="small"
          pTooltip="Execution reports"
          tooltipPosition="bottom"
          routerLink="/reports"
        />

        <p-button
          icon="pi pi-file-import"
          label="Import"
          [text]="true"
          size="small"
          pTooltip="Import HOCON or JMeter (.jmx)"
          tooltipPosition="bottom"
          (onClick)="onImport()"
        />

        <p-button
          icon="pi pi-file-export"
          label="Export"
          [text]="true"
          size="small"
          [disabled]="!planStore.plan()"
          pTooltip="Export as HOCON (.conf)"
          tooltipPosition="bottom"
          (onClick)="onExport()"
        />

        <div class="toolbar__divider"></div>

        <app-theme-picker />

        <p-button
          icon="pi pi-cog"
          [text]="true"
          pTooltip="Settings"
          tooltipPosition="bottom"
          (onClick)="onSettings()"
        />
      </div>
    </div>

    <!-- New Plan Dialog -->
    <p-dialog
      header="Create New Test Plan"
      [(visible)]="showNewPlanDialog"
      [modal]="true"
      [style]="{ width: '400px' }"
      [draggable]="false"
      [resizable]="false"
    >
      <div class="new-plan-form">
        <div class="form-field">
          <label for="planName">Name</label>
          <input
            id="planName"
            type="text"
            pInputText
            [(ngModel)]="newPlanName"
            placeholder="Enter plan name"
            class="w-full"
          />
        </div>
        <div class="form-field">
          <label for="planDescription">Description</label>
          <input
            id="planDescription"
            type="text"
            pInputText
            [(ngModel)]="newPlanDescription"
            placeholder="Optional description"
            class="w-full"
          />
        </div>
        <div class="form-actions">
          <p-button
            label="Cancel"
            [text]="true"
            (onClick)="showNewPlanDialog = false"
          />
          <p-button
            label="Create"
            icon="pi pi-plus"
            [disabled]="!newPlanName"
            (onClick)="createPlan()"
          />
        </div>
      </div>
    </p-dialog>
  `,
  styles: [`
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 100%;
      padding: 0 var(--tc-spacing-md);
      gap: var(--tc-spacing-md);
    }

    .toolbar__left,
    .toolbar__center,
    .toolbar__right {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-xs);
    }

    .toolbar__logo {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
    }

    .toolbar__title {
      font-weight: 600;
      font-size: 16px;
      color: var(--tc-text-primary);
    }

    .toolbar__divider {
      width: 1px;
      height: 24px;
      background: var(--tc-border);
      margin: 0 var(--tc-spacing-sm);
    }

    :host ::ng-deep .toolbar__plan-selector {
      min-width: 200px;
    }

    .plan-option {
      display: flex;
      align-items: center;
      gap: var(--tc-spacing-sm);
    }

    .plan-option__dirty {
      color: var(--tc-warning);
      font-weight: bold;
    }

    .plan-option__status {
      font-size: 10px;
      padding: 2px 6px;
      border-radius: 4px;
      text-transform: uppercase;
      margin-left: auto;
    }

    .plan-option__status--draft {
      background: var(--tc-bg-tertiary);
      color: var(--tc-text-secondary);
    }

    .plan-option__status--ready {
      background: color-mix(in srgb, var(--tc-success) 10%, transparent);
      color: var(--tc-success);
    }

    .plan-option__status--running {
      background: color-mix(in srgb, var(--tc-primary) 10%, transparent);
      color: var(--tc-primary);
    }

    .new-plan-form {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-md);
    }

    .form-field {
      display: flex;
      flex-direction: column;
      gap: var(--tc-spacing-xs);
    }

    .form-field label {
      font-size: 13px;
      color: var(--tc-text-secondary);
    }

    .form-actions {
      display: flex;
      justify-content: flex-end;
      gap: var(--tc-spacing-sm);
      margin-top: var(--tc-spacing-md);
      padding-top: var(--tc-spacing-md);
      border-top: 1px solid var(--tc-border);
    }

    .w-full {
      width: 100%;
    }
  `]
})
export class TopToolbarComponent {
  protected readonly planStore = inject(TestPlanStore);
  protected readonly executionStore = inject(ExecutionStore);
  readonly themeService = inject(ThemeService);

  @Output() importRequested = new EventEmitter<void>();
  @Output() exportRequested = new EventEmitter<void>();
  @Output() settingsRequested = new EventEmitter<void>();

  showNewPlanDialog = false;
  newPlanName = '';
  newPlanDescription = '';

  /** The list entry of the open plan; follows imports and the id change on first save. */
  readonly selectedPlan = computed(() => {
    const id = this.planStore.plan()?.id;
    return this.planStore.plans().find((p) => p.id === id) ?? null;
  });

  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  constructor() {
    this.planStore.loadPlans().then(() => {
      // /editor/<id> names the plan: the editor page opens it.
      if (this.planStore.plan() || this.route.snapshot.paramMap.get('planId')) return;
      const fallback = this.planStore.fallbackPlanId();
      if (fallback) void this.openPlan(fallback);
    });

    effect(() => {
      const plan = this.planStore.plan();
      if (plan?.persisted) localStorage.setItem(LAST_PLAN_KEY, plan.id);
    });
  }

  /**
   * Switches plans. With unsaved edits it asks first (Save / Discard / Cancel);
   * nothing is saved implicitly.
   */
  async onPlanSelect(plan: PlanSummary | null): Promise<void> {
    if (!plan || plan.id === this.planStore.plan()?.id) return;
    await this.planStore.guardUnsaved(() => this.openPlan(plan.id));
  }

  /** Opens a plan and puts its id in the URL (/editor/<id>). */
  private async openPlan(planId: string): Promise<void> {
    await this.planStore.loadPlan(planId);
    const openId = this.planStore.plan()?.id;
    if (openId && this.planStore.plan()?.persisted) {
      await this.router.navigate(['/editor', openId], { replaceUrl: true }).catch(() => false);
    }
  }

  async onSave(): Promise<void> {
    await this.planStore.savePlan();
  }

  onRun(): void {
    this.executionStore.execute();
  }

  onStop(): void {
    this.executionStore.stop();
  }

  onImport(): void {
    this.importRequested.emit();
  }

  onExport(): void {
    this.exportRequested.emit();
  }

  onSettings(): void {
    this.settingsRequested.emit();
  }

  onToggleTheme(): void {
    this.themeService.toggle();
  }

  async createPlan(): Promise<void> {
    if (!this.newPlanName) return;
    const name = this.newPlanName;
    const description = this.newPlanDescription;
    this.showNewPlanDialog = false;
    this.newPlanName = '';
    this.newPlanDescription = '';
    await this.planStore.guardUnsaved(async () => {
      const id = await this.planStore.createPlan(name, description);
      if (this.planStore.plan()?.persisted) {
        await this.router.navigate(['/editor', id], { replaceUrl: true }).catch(() => false);
      }
    });
  }
}
