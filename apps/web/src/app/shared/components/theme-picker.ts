import { Component, ElementRef, computed, inject, input, viewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Button } from 'primeng/button';
import { Popover } from 'primeng/popover';
import { Tooltip } from 'primeng/tooltip';
import { ThemeService, ThemeSetting } from '../../core/services/theme/theme.service';

interface PickerOption {
  id: ThemeSetting;
  name: string;
  hint: string;
  swatches: readonly string[];
}

/**
 * Theme picker: a toolbar button that opens a popover listing the ten themes
 * plus System. Set `inline` to render only the list (for a settings dialog).
 *
 * Keyboard: Arrow Up/Down, Home and End move between options; Enter or Space
 * selects; Escape closes the popover.
 */
@Component({
  selector: 'app-theme-picker',
  standalone: true,
  imports: [NgTemplateOutlet, Button, Popover, Tooltip],
  template: `
    @if (inline()) {
      <ng-container *ngTemplateOutlet="list" />
    } @else {
      <p-button
        icon="pi pi-palette"
        [text]="true"
        ariaLabel="Theme"
        pTooltip="Theme"
        tooltipPosition="bottom"
        [attr.aria-haspopup]="'menu'"
        (onClick)="popover.toggle($event)"
      />
      <p-popover #popover ariaLabel="Theme" (onShow)="focusChecked()" styleClass="theme-picker__popover">
        <ng-container *ngTemplateOutlet="list" />
      </p-popover>
    }

    <ng-template #list>
      <div class="theme-picker" role="menu" aria-label="Theme" #listEl (keydown)="onKeydown($event)">
        <div class="theme-picker__heading" aria-hidden="true">Theme</div>
        @for (option of options(); track option.id) {
          <button
            type="button"
            role="menuitemradio"
            class="theme-picker__option"
            [class.theme-picker__option--checked]="option.id === current()"
            [attr.aria-checked]="option.id === current()"
            [attr.data-theme-option]="option.id"
            [attr.tabindex]="option.id === current() ? 0 : -1"
            (click)="select(option.id)"
          >
            <span class="theme-picker__swatches" aria-hidden="true">
              @for (color of option.swatches; track $index) {
                <span class="theme-picker__swatch" [style.background]="color"></span>
              }
            </span>
            <span class="theme-picker__name">{{ option.name }}</span>
            <span class="theme-picker__hint">{{ option.hint }}</span>
            <i
              class="pi theme-picker__check"
              [class.pi-check]="option.id === current()"
              aria-hidden="true"
            ></i>
          </button>
        }
      </div>
    </ng-template>
  `,
  styles: [`
    :host {
      display: inline-flex;
    }

    .theme-picker {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 260px;
    }

    .theme-picker__heading {
      font-family: var(--tc-font-mono);
      font-size: 10.5px;
      font-weight: 500;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--tc-text-muted);
      padding: 2px var(--tc-spacing-sm) var(--tc-spacing-xs);
    }

    .theme-picker__option {
      display: grid;
      grid-template-columns: auto 1fr auto 16px;
      align-items: center;
      gap: var(--tc-spacing-sm);
      width: 100%;
      padding: 6px var(--tc-spacing-sm);
      border: 1px solid transparent;
      border-radius: var(--tc-radius-sm);
      background: transparent;
      color: var(--tc-text-primary);
      font: inherit;
      font-size: var(--tc-text-sm);
      text-align: left;
      cursor: pointer;
      transition: background-color var(--tc-transition-fast), border-color var(--tc-transition-fast);
    }

    .theme-picker__option:hover {
      background: var(--tc-bg-hover);
    }

    .theme-picker__option:focus-visible {
      outline: none;
      box-shadow: var(--tc-focus-ring);
    }

    .theme-picker__option--checked {
      background: var(--tc-primary-soft);
      border-color: var(--tc-border-accent);
    }

    .theme-picker__swatches {
      display: inline-flex;
      border: 1px solid var(--tc-border-strong);
      border-radius: 3px;
      overflow: hidden;
    }

    .theme-picker__swatch {
      width: 12px;
      height: 18px;
    }

    .theme-picker__hint {
      font-family: var(--tc-font-mono);
      font-size: 10.5px;
      letter-spacing: 0.04em;
      color: var(--tc-text-muted);
    }

    .theme-picker__check {
      color: var(--tc-primary);
      font-size: 12px;
    }
  `]
})
export class ThemePickerComponent {
  protected readonly themeService = inject(ThemeService);

  /** Render the list without the toolbar button and popover. */
  readonly inline = input(false);

  private readonly popover = viewChild<Popover>('popover');
  private readonly listEl = viewChild<ElementRef<HTMLElement>>('listEl');

  protected readonly current = this.themeService.theme;

  protected readonly options = computed<PickerOption[]>(() => {
    const themes = this.themeService.themes;
    const byId = (id: string) => themes.find((t) => t.id === id)!;
    const dark = byId('editorial-gold');
    const light = byId('paper-ink');
    return [
      ...themes.map((t) => ({ id: t.id, name: t.name, hint: t.mode, swatches: t.swatches })),
      {
        id: 'system' as const,
        name: 'System',
        hint: 'auto',
        swatches: [dark.swatches[0], dark.swatches[2], light.swatches[0], light.swatches[2]]
      }
    ];
  });

  select(id: ThemeSetting): void {
    this.themeService.setTheme(id);
    this.popover()?.hide();
  }

  protected focusChecked(): void {
    queueMicrotask(() => {
      const root = this.listEl()?.nativeElement;
      const target =
        root?.querySelector<HTMLElement>('[aria-checked="true"]') ??
        root?.querySelector<HTMLElement>('[role="menuitemradio"]');
      target?.focus();
    });
  }

  protected onKeydown(event: KeyboardEvent): void {
    const root = this.listEl()?.nativeElement;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    switch (event.key) {
      case 'ArrowDown':
        next = index < 0 ? 0 : (index + 1) % items.length;
        break;
      case 'ArrowUp':
        next = index <= 0 ? items.length - 1 : index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      case 'Escape':
        this.popover()?.hide();
        return;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  }
}
