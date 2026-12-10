import { TestBed } from '@angular/core/testing';
import { SummaryCardsComponent, SummaryCounts } from './summary-cards';

describe('SummaryCardsComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SummaryCardsComponent],
    }).compileComponents();
  });

  it('should create the component', () => {
    const fixture = TestBed.createComponent(SummaryCardsComponent);
    const component = fixture.componentInstance;
    expect(component).toBeTruthy();
  });

  it('should display the provided counts', () => {
    const fixture = TestBed.createComponent(SummaryCardsComponent);
    const component = fixture.componentInstance;
    const mockCounts: SummaryCounts = {
      total: 10,
      success: 5,
      failed: 3,
      error: 2,
      running: 0
    };
    component.counts = mockCounts;
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    
    expect(compiled.querySelector('.summary-card--total .summary-card__value')?.textContent).toContain('10');
    expect(compiled.querySelector('.summary-card--success .summary-card__value')?.textContent).toContain('5');
    expect(compiled.querySelector('.summary-card--failed .summary-card__value')?.textContent).toContain('3');
    expect(compiled.querySelector('.summary-card--error .summary-card__value')?.textContent).toContain('2');
  });

  it('should show running card only when running > 0', () => {
    const fixture = TestBed.createComponent(SummaryCardsComponent);
    const component = fixture.componentInstance;
    
    // Test with running = 0
    component.counts = { total: 0, success: 0, failed: 0, error: 0, running: 0 };
    fixture.detectChanges();
    let compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.summary-card--running')).toBeNull();

    // Test with running > 0
    fixture.componentRef.setInput('counts', { total: 1, success: 0, failed: 0, error: 0, running: 1 });
    fixture.detectChanges();
    compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.summary-card--running')).not.toBeNull();
    expect(compiled.querySelector('.summary-card--running .summary-card__value')?.textContent).toContain('1');
  });

  it('r7-web A-17: shows an Aborted card with the aborted count', () => {
    const fixture = TestBed.createComponent(SummaryCardsComponent);
    fixture.componentRef.setInput('counts', { total: 7, success: 2, failed: 1, error: 0, running: 0, aborted: 4 });
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.summary-card--aborted .summary-card__label')?.textContent).toBe('Aborted');
    expect(compiled.querySelector('.summary-card--aborted .summary-card__value')?.textContent).toContain('4');
  });
});
