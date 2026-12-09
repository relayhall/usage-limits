// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AGENTS_ONLY_DISCLOSURE, mountBudgetsWorkspace, type BudgetsWorkspaceApi } from '../frontend/budgetsEditor.js';
import type { BudgetDefinition, EnrolmentStatusView } from '../shared/types.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_ID = '11111111-1111-4111-8111-111111111111';

function createDomApi() {
  const enrolment: EnrolmentStatusView = {
    enrolled: true,
    holdConnectorId: '22222222-2222-4222-8222-222222222222',
    keyHint: 'rh_live_…',
    status: 'active',
    lastReadAt: '2026-11-19T12:00:00.000Z',
    lastErrorCode: null,
    updatedAt: '2026-11-19T12:00:00.000Z',
  };
  let budgets: BudgetDefinition[] = [];
  const savedPayloads: Array<{ input: Record<string, unknown>; editingId: string | null }> = [];

  const api: BudgetsWorkspaceApi = {
    fetchState: vi.fn(async () => ({
      enrolment,
      connectors: [{ connectorId: CONN_ID, handle: 'claude-pro-1', displayName: 'Claude Pro #1' }],
      budgets,
    })),
    saveEnrolment: vi.fn(async () => ({ enrolment })),
    removeEnrolment: vi.fn(async () => ({ enrolment })),
    saveBudget: vi.fn(async (input: Record<string, unknown>, editingId: string | null) => {
      savedPayloads.push({ input, editingId });
      const created: BudgetDefinition = {
        id: editingId ?? `44444444-4444-4444-8444-00000000000${savedPayloads.length}`,
        accountId: ACCOUNT_ID,
        name: String(input.name),
        ownerKind: 'connector',
        connectorId: String(input.connectorId),
        groupId: null,
        connectorLabel: (input.connectorLabel as string | null) ?? 'Claude Pro #1',
        provider: (input.provider as BudgetDefinition['provider']) ?? 'claude-code',
        providerAccountId: null,
        measureKind: (input.measureKind as BudgetDefinition['measureKind']) ?? 'provider_quota',
        telemetrySelector: null,
        allowanceAmount: null,
        windowSelector: (input.windowSelector as BudgetDefinition['windowSelector']) ?? { mode: 'provider_weekly' },
        periodKind: (input.periodKind as BudgetDefinition['periodKind']) ?? 'monthly',
        monthlyMode: (input.monthlyMode as BudgetDefinition['monthlyMode']) ?? 'rolling_30d',
        customPeriodDays: (input.customPeriodDays as number | null) ?? null,
        anchorAt: (input.anchorAt as string | null) ?? null,
        timezone: String(input.timezone ?? 'UTC'),
        workingDaysWeights: Array.isArray(input.workingDaysWeights) ? (input.workingDaysWeights as number[]) : null,
        planStartOffsetPct: typeof input.planStartOffsetPct === 'number' ? input.planStartOffsetPct : 0,
        allowancePct: Number(input.allowancePct ?? 100),
        burnPlanMode: (input.burnPlanMode as BudgetDefinition['burnPlanMode']) ?? 'pace_percent',
        pacePercent: Number(input.pacePercent ?? 100),
        targetDays: Number(input.targetDays ?? 30),
        warnMarginPts: (input.warnMarginPts as number | null) ?? null,
        blockMarginPts: (input.blockMarginPts as number | null) ?? null,
        burstEnabled: input.burstEnabled !== false,
        burstWindowHours: Number(input.burstWindowHours ?? 3),
        burstDayFraction: Number(input.burstDayFraction ?? 0.5),
        actionOnBlock: (input.actionOnBlock as BudgetDefinition['actionOnBlock']) ?? 'hold_connector',
        agentsOnly: input.agentsOnly === true,
        quietHoursEnabled: input.quietHoursEnabled === true,
        quietStartMinute: typeof input.quietStartMinute === 'number' ? input.quietStartMinute : null,
        quietEndMinute: typeof input.quietEndMinute === 'number' ? input.quietEndMinute : null,
        quietReservePct: typeof input.quietReservePct === 'number' ? input.quietReservePct : null,
        enabled: true,
        currentState: 'on_plan',
        lastEvaluatedAt: '2026-11-19T12:00:00.000Z',
        lastObservedAt: '2026-11-19T12:00:00.000Z',
        lastUsedPct: 14,
        lastExpectedPct: 14.3,
        lastBurstDeltaPct: 3,
        lastResetsAt: null,
        activeHoldId: null,
        activeHoldReasonCode: null,
        heldAtUsedPct: null,
        createdBy: ACCOUNT_ID,
        createdAt: '2026-11-19T12:00:00.000Z',
        updatedAt: '2026-11-19T12:00:00.000Z',
      };
      budgets = editingId ? budgets.map((b) => (b.id === editingId ? created : b)) : [...budgets, created];
      return { budget: created };
    }),
    deleteBudget: vi.fn(async () => undefined),
    checkWriteCapable: vi.fn(async () => true),
  };

  return { api, savedPayloads };
}

describe('P4 Advanced Editor UI: Working-Day Calendars, Quiet Hours, Monthly Mode & Agents-Only (§7, §8, C12)', () => {
  it('pre-fills Monthly plan, Mon-Fri template with [0,1,1,1,1,1,0], renders live calculator & weighted chart, and submits cleanly', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api, savedPayloads } = createDomApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    const disclosure = container.querySelector('[data-testid="agents-only-disclosure"]') as HTMLElement;
    expect(disclosure.textContent).toBe(
      "Holds minted per-run Agents and refuses new Agent mints; requests using the Connector's own token directly keep working.",
    );
    expect(disclosure.textContent).toBe(AGENTS_ONLY_DISCLOSURE);

    const agentsSelect = container.querySelector('[data-testid="agents-only-select"]') as HTMLSelectElement;
    expect(agentsSelect.value).toBe('false');
    expect([...agentsSelect.options].map((o) => o.textContent)).toEqual([
      'Everything under the connector (default)',
      'Agents only',
    ]);

    // Apply "Monthly plan, Mon-Fri" template
    (container.querySelector('[data-testid="template-apply-monthly-plan-mon-fri"]') as HTMLButtonElement).click();

    const workingDaysMode = container.querySelector('[data-testid="working-days-mode"]') as HTMLSelectElement;
    expect(workingDaysMode.value).toBe('mon_fri');
    const weights = Array.from({ length: 7 }, (_, i) =>
      Number((container.querySelector(`[data-testid="working-day-weight-${i}"]`) as HTMLInputElement).value),
    );
    expect(weights).toEqual([0, 1, 1, 1, 1, 1, 0]);

    const calcCalendar = container.querySelector('[data-testid="calc-calendar"]') as HTMLElement;
    expect(calcCalendar.hidden).toBe(false);
    expect(calcCalendar.textContent).toContain('Last 30 days, Mon–Fri only → about 4.8% per working day');

    // Weighted SVG chart has > 9 points (daily midnight step samples across month)
    const planLine = container.querySelector('[data-testid="burn-calculator"] svg [data-series="plan"]') as SVGPolylineElement;
    expect(planLine.getAttribute('points')!.split(' ').length).toBeGreaterThan(10);

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(savedPayloads).toHaveLength(1));

    expect(savedPayloads[0].input).toMatchObject({
      name: 'Monthly plan, Mon–Fri',
      periodKind: 'monthly',
      monthlyMode: 'rolling_30d',
      workingDaysWeights: [0, 1, 1, 1, 1, 1, 0],
      planStartOffsetPct: 0,
      agentsOnly: false,
      quietHoursEnabled: false,
    });
  });

  it('round-trips calendar_month, custom working-day weights, planStartOffsetPct, quiet hours + reserve, and agentsOnly through Edit', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api, savedPayloads } = createDomApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'America/New_York' });
    await ctrl.reload();

    const nameInput = container.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.value = 'NY Night Guard';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));

    const periodSelect = container.querySelector('select[name="periodKind"]') as HTMLSelectElement;
    periodSelect.value = 'monthly';
    periodSelect.dispatchEvent(new Event('change', { bubbles: true }));

    const monthlyMode = container.querySelector('[data-testid="monthly-mode-select"]') as HTMLSelectElement;
    monthlyMode.value = 'calendar_month';
    monthlyMode.dispatchEvent(new Event('change', { bubbles: true }));

    const workingMode = container.querySelector('[data-testid="working-days-mode"]') as HTMLSelectElement;
    workingMode.value = 'custom';
    workingMode.dispatchEvent(new Event('change', { bubbles: true }));
    const friInput = container.querySelector('[data-testid="working-day-weight-5"]') as HTMLInputElement;
    friInput.value = '0.5';
    friInput.dispatchEvent(new Event('input', { bubbles: true }));

    const offsetInput = container.querySelector('[data-testid="plan-start-offset-input"]') as HTMLInputElement;
    offsetInput.value = '15';
    offsetInput.dispatchEvent(new Event('input', { bubbles: true }));

    const quietCheck = container.querySelector('[data-testid="quiet-hours-enabled"]') as HTMLInputElement;
    quietCheck.checked = true;
    quietCheck.dispatchEvent(new Event('change', { bubbles: true }));
    expect((container.querySelector('[data-testid="quiet-hours-fields"]') as HTMLElement).hidden).toBe(false);

    const quietStart = container.querySelector('[data-testid="quiet-start-time"]') as HTMLInputElement;
    quietStart.value = '22:30';
    quietStart.dispatchEvent(new Event('input', { bubbles: true }));
    const quietEnd = container.querySelector('[data-testid="quiet-end-time"]') as HTMLInputElement;
    quietEnd.value = '06:45';
    quietEnd.dispatchEvent(new Event('input', { bubbles: true }));
    const quietReserve = container.querySelector('[data-testid="quiet-reserve-pct"]') as HTMLInputElement;
    quietReserve.value = '12.5';
    quietReserve.dispatchEvent(new Event('input', { bubbles: true }));

    const agentsSelect = container.querySelector('[data-testid="agents-only-select"]') as HTMLSelectElement;
    agentsSelect.value = 'true';
    agentsSelect.dispatchEvent(new Event('change', { bubbles: true }));

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(savedPayloads).toHaveLength(1));

    expect(savedPayloads[0].input).toMatchObject({
      monthlyMode: 'calendar_month',
      workingDaysWeights: [0, 1, 1, 1, 1, 0.5, 0],
      planStartOffsetPct: 15,
      quietHoursEnabled: true,
      quietStartMinute: 22 * 60 + 30,
      quietEndMinute: 6 * 60 + 45,
      quietReservePct: 12.5,
      agentsOnly: true,
    });

    // Wait for list render and click Edit -> verify every P4 control reloads accurately!
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('Hold agents only'),
    );
    expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('Quiet 22:30–06:45 (12.5% reserve)');
    expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('Calendar month');

    const editBtn = [...container.querySelectorAll('[data-testid="budgets-list"] button')].find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement;
    editBtn.click();

    expect(monthlyMode.value).toBe('calendar_month');
    expect(workingMode.value).toBe('custom');
    expect(friInput.value).toBe('0.5');
    expect(offsetInput.value).toBe('15');
    expect(quietCheck.checked).toBe(true);
    expect(quietStart.value).toBe('22:30');
    expect(quietEnd.value).toBe('06:45');
    expect(quietReserve.value).toBe('12.5');
    expect(agentsSelect.value).toBe('true');

    // Re-submit edit without changes -> editingId preserved & all P4 fields round-tripped!
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(savedPayloads).toHaveLength(2));
    expect(savedPayloads[1].editingId).toBeTruthy();
    expect(savedPayloads[1].input).toMatchObject(savedPayloads[0].input);
  });
});
