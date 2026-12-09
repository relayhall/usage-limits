// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  CODEX_HONEST_NOTE,
  TELEMETRY_N8_NOTE,
  mountBudgetsWorkspace,
  type BudgetsWorkspaceApi,
} from '../frontend/budgetsEditor.js';
import type { BudgetDefinition, EnrolmentStatusView } from '../shared/types.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_CUSTOM = '11111111-1111-4111-8111-111111111111';
const CONN_CODEX = '22222222-2222-4222-8222-222222222222';

function makeDomApi() {
  const enrolment: EnrolmentStatusView = {
    enrolled: true,
    holdConnectorId: '33333333-3333-4333-8333-333333333333',
    keyHint: 'rh_live_…',
    status: 'active',
    lastReadAt: '2026-11-19T10:00:00.000Z',
    lastErrorCode: null,
    updatedAt: '2026-11-19T10:00:00.000Z',
  };
  let budgets: BudgetDefinition[] = [];
  const savedPayloads: Array<Record<string, unknown>> = [];

  const api: BudgetsWorkspaceApi = {
    fetchState: vi.fn(async () => ({
      enrolment,
      connectors: [
        { connectorId: CONN_CUSTOM, handle: 'langgraph-automation', displayName: 'LangGraph Worker', serviceSlug: 'custom' },
        { connectorId: CONN_CODEX, handle: 'codex-seat-1', displayName: 'Codex Seat 1', serviceSlug: 'openai-codex' },
      ],
      budgets,
    })),
    saveEnrolment: vi.fn(async () => ({ enrolment })),
    removeEnrolment: vi.fn(async () => ({ enrolment })),
    saveBudget: vi.fn(async (input) => {
      savedPayloads.push(input);
      const created: BudgetDefinition = {
        id: `99999999-9999-4999-8999-00000000000${savedPayloads.length}`,
        accountId: ACCOUNT_ID,
        name: String(input.name),
        connectorId: String(input.connectorId),
        connectorLabel: (input.connectorLabel as string | null) ?? null,
        provider: input.provider as BudgetDefinition['provider'],
        providerAccountId: null,
        measureKind: (input.measureKind as BudgetDefinition['measureKind']) ?? 'provider_quota',
        telemetrySelector: (input.telemetrySelector as BudgetDefinition['telemetrySelector']) ?? null,
        allowanceAmount: typeof input.allowanceAmount === 'number' ? input.allowanceAmount : null,
        windowSelector: (input.windowSelector as BudgetDefinition['windowSelector']) ?? { mode: 'provider_weekly' },
        periodKind: (input.periodKind as BudgetDefinition['periodKind']) ?? 'daily',
        customPeriodDays: typeof input.customPeriodDays === 'number' ? input.customPeriodDays : null,
        anchorAt: typeof input.anchorAt === 'string' ? input.anchorAt : null,
        timezone: String(input.timezone ?? 'UTC'),
        allowancePct: Number(input.allowancePct ?? 100),
        burnPlanMode: (input.burnPlanMode as BudgetDefinition['burnPlanMode']) ?? 'pace_percent',
        pacePercent: Number(input.pacePercent ?? 100),
        targetDays: Number(input.targetDays ?? 1),
        warnMarginPts: null,
        blockMarginPts: null,
        burstEnabled: input.burstEnabled !== false,
        burstWindowHours: Number(input.burstWindowHours ?? 3),
        burstDayFraction: Number(input.burstDayFraction ?? 0.5),
        actionOnBlock: (input.actionOnBlock as BudgetDefinition['actionOnBlock']) ?? 'hold_connector',
        agentsOnly: input.agentsOnly === true,
        enabled: true,
        currentState: 'on_plan',
        lastEvaluatedAt: '2026-11-19T10:00:00.000Z',
        lastObservedAt: '2026-11-19T10:00:00.000Z',
        lastUsedPct: 12,
        lastUsedAmount: input.measureKind === 'telemetry_tokens' ? 120_000 : null,
        lastExpectedPct: 40,
        lastBurstDeltaPct: 5,
        lastResetsAt: null,
        activeHoldId: null,
        activeHoldReasonCode: null,
        heldAtUsedPct: null,
        heldAtUsedAmount: null,
        createdBy: ACCOUNT_ID,
        createdAt: '2026-11-19T10:00:00.000Z',
        updatedAt: '2026-11-19T10:00:00.000Z',
      };
      budgets = [...budgets, created];
      return { budget: created };
    }),
    deleteBudget: vi.fn(async () => undefined),
    checkWriteCapable: vi.fn(async () => true),
  };

  return { api, savedPayloads };
}

describe('P3 Templates UI, Telemetry Form Controls & Codex/N8 Honest Notes (jsdom)', () => {
  it('applies all 3 ratified templates via selector and quick-apply buttons and shows preview notes', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api, savedPayloads } = makeDomApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    const tplSelect = container.querySelector('[data-testid="budget-template-select"]') as HTMLSelectElement;
    expect(tplSelect).toBeTruthy();
    expect([...tplSelect.options].map((o) => o.value)).toEqual([
      '',
      'rotated-weekly-free-accounts',
      'monthly-plan-mon-fri',
      'automation-daily-token-cap',
    ]);

    const previewNote = container.querySelector('[data-testid="template-preview-note"]') as HTMLElement;
    const measureSelect = container.querySelector('[data-testid="measure-kind-select"]') as HTMLSelectElement;
    const periodSelect = container.querySelector('select[name="periodKind"]') as HTMLSelectElement;
    const paceInput = container.querySelector('input[name="pacePercent"]') as HTMLInputElement;
    const targetDaysInput = container.querySelector('input[name="targetDays"]') as HTMLInputElement;
    const allowanceAmountInput = container.querySelector('[data-testid="allowance-amount-input"]') as HTMLInputElement;

    // 1. Rotated weekly free accounts via quick-apply button
    (container.querySelector('[data-testid="template-apply-rotated-weekly-free-accounts"]') as HTMLButtonElement).click();
    expect(measureSelect.value).toBe('provider_quota');
    expect(periodSelect.value).toBe('provider_reset');
    expect(paceInput.value).toBe('300');
    expect(previewNote.hidden).toBe(false);
    expect(previewNote.textContent).toBe('300% of even pace → the weekly allowance lasts about 2.3 days');

    // 2. Monthly plan, Mon-Fri via select
    tplSelect.value = 'monthly-plan-mon-fri';
    tplSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(measureSelect.value).toBe('provider_quota');
    expect(periodSelect.value).toBe('monthly');
    expect(targetDaysInput.value).toBe('30');
    expect(previewNote.textContent).toContain('Last 30 days, Mon–Fri only → about 4.8% per working day');
    expect(previewNote.textContent).toContain('1, 1, 1, 1, 1, 0, 0');

    // 3. Automation daily token cap via quick-apply button and submit
    (container.querySelector('[data-testid="template-apply-automation-daily-token-cap"]') as HTMLButtonElement).click();
    expect(measureSelect.value).toBe('telemetry_tokens');
    expect(periodSelect.value).toBe('daily');
    expect(allowanceAmountInput.value).toBe('1000000');
    expect((container.querySelector('[data-testid="token-kind-select"]') as HTMLSelectElement).value).toBe('total');
    expect(previewNote.textContent).toBe("50% of the day's cap in 3 h");

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(savedPayloads.length).toBe(1));

    expect(savedPayloads[0]).toMatchObject({
      name: 'Automation daily token cap',
      measureKind: 'telemetry_tokens',
      telemetrySelector: { tokenKind: 'total' },
      allowanceAmount: 1_000_000,
      periodKind: 'daily',
      pacePercent: 100,
      burstEnabled: true,
      burstWindowHours: 3,
      burstDayFraction: 0.5,
    });

    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('120,000 tokens / 1,000,000 tokens'),
    );
  });

  it('shows honest Codex note for openai or telemetry and N8 note for telemetry measures', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api } = makeDomApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    const codexNote = container.querySelector('[data-testid="codex-telemetry-note"]') as HTMLElement;
    const n8Note = container.querySelector('[data-testid="telemetry-n8-note"]') as HTMLElement;
    const providerSelect = container.querySelector('select[name="provider"]') as HTMLSelectElement;
    const measureSelect = container.querySelector('[data-testid="measure-kind-select"]') as HTMLSelectElement;

    // Default (claude-code + provider_quota): both hidden
    expect(codexNote.hidden).toBe(true);
    expect(n8Note.hidden).toBe(true);

    // Selecting openai shows Codex honest note
    providerSelect.value = 'openai';
    providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(codexNote.hidden).toBe(false);
    expect(codexNote.textContent).toBe(CODEX_HONEST_NOTE);
    expect(n8Note.hidden).toBe(true);

    // Selecting custom + telemetry_cost shows BOTH Codex note and N8 note, plus currency input
    providerSelect.value = 'custom';
    providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
    measureSelect.value = 'telemetry_cost';
    measureSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(codexNote.hidden).toBe(false);
    expect(codexNote.textContent).toBe(CODEX_HONEST_NOTE);
    expect(n8Note.hidden).toBe(false);
    expect(n8Note.textContent).toBe(TELEMETRY_N8_NOTE);
    const currencyInput = container.querySelector('[data-testid="currency-input"]') as HTMLInputElement;
    expect(currencyInput.closest('label')!.hidden).toBe(false);
  });
});
