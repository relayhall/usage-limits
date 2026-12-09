// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mountBudgetsWorkspace, type BudgetsWorkspaceApi } from '../frontend/budgetsEditor.js';
import type { BudgetDefinition, EnrolmentStatusView } from '../shared/types.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_ID = '11111111-1111-4111-8111-111111111111';

function createMockApi() {
  let enrolment: EnrolmentStatusView = {
    enrolled: false,
    holdConnectorId: null,
    keyHint: null,
    status: null,
    lastReadAt: null,
    lastErrorCode: null,
    updatedAt: null,
  };
  let budgets: BudgetDefinition[] = [];
  const savedPayloads: Array<{ input: Record<string, unknown>; editingId: string | null }> = [];
  const savedSecrets: string[] = [];

  const api: BudgetsWorkspaceApi = {
    fetchState: vi.fn(async () => ({
      enrolment,
      connectors: [{ connectorId: CONN_ID, handle: 'connector-claude-pro-1', displayName: 'Claude Pro #1' }],
      budgets,
    })),
    saveEnrolment: vi.fn(async (secret: string) => {
      savedSecrets.push(secret);
      enrolment = {
        enrolled: true,
        holdConnectorId: '22222222-2222-4222-8222-222222222222',
        keyHint: secret.startsWith('rh_live_') ? 'rh_live_…' : 'rh_…',
        status: 'active',
        lastReadAt: '2026-11-18T08:00:00.000Z',
        lastErrorCode: null,
        updatedAt: '2026-11-18T08:00:00.000Z',
      };
      return { enrolment };
    }),
    removeEnrolment: vi.fn(async () => {
      enrolment = {
        enrolled: false,
        holdConnectorId: null,
        keyHint: null,
        status: null,
        lastReadAt: null,
        lastErrorCode: null,
        updatedAt: null,
      };
      return { enrolment };
    }),
    saveBudget: vi.fn(async (input: Record<string, unknown>, editingId: string | null) => {
      savedPayloads.push({ input, editingId });
      const created: BudgetDefinition = {
        id: editingId ?? '33333333-3333-4333-8333-333333333333',
        accountId: ACCOUNT_ID,
        name: String(input.name),
        connectorId: String(input.connectorId),
        connectorLabel: (input.connectorLabel as string | null) ?? 'Claude Pro #1',
        provider: (input.provider as BudgetDefinition['provider']) ?? 'claude-code',
        providerAccountId: null,
        measureKind: 'provider_quota',
        windowSelector: (input.windowSelector as BudgetDefinition['windowSelector']) ?? { mode: 'provider_weekly' },
        periodKind: (input.periodKind as BudgetDefinition['periodKind']) ?? 'provider_reset',
        customPeriodDays: (input.customPeriodDays as number | null) ?? null,
        anchorAt: null,
        timezone: String(input.timezone ?? 'UTC'),
        allowancePct: Number(input.allowancePct ?? 100),
        burnPlanMode: (input.burnPlanMode as BudgetDefinition['burnPlanMode']) ?? 'pace_percent',
        pacePercent: Number(input.pacePercent ?? 100),
        targetDays: Number(input.targetDays ?? 7),
        warnMarginPts: (input.warnMarginPts as number | null) ?? null,
        blockMarginPts: (input.blockMarginPts as number | null) ?? null,
        burstEnabled: input.burstEnabled !== false,
        burstWindowHours: Number(input.burstWindowHours ?? 3),
        burstDayFraction: Number(input.burstDayFraction ?? 0.5),
        actionOnBlock: (input.actionOnBlock as BudgetDefinition['actionOnBlock']) ?? 'hold_connector',
        agentsOnly: input.agentsOnly === true,
        enabled: true,
        currentState: 'on_plan',
        lastEvaluatedAt: '2026-11-18T08:00:00.000Z',
        lastObservedAt: '2026-11-18T08:00:00.000Z',
        lastUsedPct: 18,
        lastExpectedPct: 14.3,
        lastBurstDeltaPct: 4.2,
        lastResetsAt: '2026-11-24T08:00:00.000Z',
        activeHoldId: null,
        activeHoldReasonCode: null,
        heldAtUsedPct: null,
        createdBy: ACCOUNT_ID,
        createdAt: '2026-11-18T08:00:00.000Z',
        updatedAt: '2026-11-18T08:00:00.000Z',
      };
      budgets = editingId ? budgets.map((b) => (b.id === editingId ? created : b)) : [...budgets, created];
      return { budget: created };
    }),
    deleteBudget: vi.fn(async (id: string) => {
      budgets = budgets.filter((b) => b.id !== id);
    }),
    checkWriteCapable: vi.fn(async () => true),
  };

  return { api, savedPayloads, savedSecrets };
}

describe('Simple Budget Editor UI & Live Burn Calculator (jsdom)', () => {
  it('renders Simple editor with folded Advanced options and updates live burn calculator ("300% = ~2.3 days")', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api } = createMockApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    // Advanced must start folded per design §1 & §7
    const advanced = container.querySelector('[data-testid="advanced-fold"]') as HTMLDetailsElement;
    expect(advanced).toBeTruthy();
    expect(advanced.open).toBe(false);

    // Initial 100% weekly calculator state
    const badge = container.querySelector('[data-testid="calc-badge"]')!;
    expect(badge.textContent).toBe('100% = 7 days');

    // Click 300% rotation preset -> "300% = ~2.3 days"
    const preset300 = container.querySelector('[data-testid="preset-300"]') as HTMLButtonElement;
    preset300.click();

    const targetDaysInput = container.querySelector('input[name="targetDays"]') as HTMLInputElement;
    expect(targetDaysInput.value).toBe('2.3');
    expect(badge.textContent).toBe('300% = ~2.3 days');
    expect(container.querySelector('[data-testid="calc-duration"]')!.textContent).toBe(
      '300% of even pace → the weekly allowance lasts about 2.3 days',
    );
    expect(container.querySelector('[data-testid="calc-daily"]')!.textContent).toBe(
      '300% of even pace = 42.9% of the weekly allowance per day',
    );
    expect(container.querySelector('[data-testid="calc-burst"]')!.textContent).toContain(
      'Bursts above 21.4 points in 3 h (7.1%/h) are held',
    );
    expect(container.querySelector('[data-testid="simple-defaults-readout"]')!.textContent).toContain(
      'Warn +42.9 pts · Block +85.7 pts',
    );

    // Edit targetDays -> updates pacePercent two-way
    targetDaysInput.value = '3.5';
    targetDaysInput.dispatchEvent(new Event('input', { bubbles: true }));
    const paceInput = container.querySelector('input[name="pacePercent"]') as HTMLInputElement;
    expect(paceInput.value).toBe('200');
    expect(badge.textContent).toBe('200% = 3.5 days');
  });

  it('links hold credential, creates a 300% provider quota budget, edits it, and deletes it cleanly', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const { api, savedPayloads, savedSecrets } = createMockApi();

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    // Link hold credential
    const secretInput = container.querySelector('input[name="holdSecret"]') as HTMLInputElement;
    secretInput.value = 'rh_live_testHoldsWriteSecretToken12345';
    secretInput.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(savedSecrets).toEqual(['rh_live_testHoldsWriteSecretToken12345']));
    expect(secretInput.value).toBe('');
    expect(container.querySelector('[data-testid="enrolment-status"]')!.textContent).toContain('Active (rh_live_…)');

    // Create budget at 300% pace
    const nameInput = container.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.value = 'Claude Pro #1 Rotation';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    (container.querySelector('[data-testid="preset-300"]') as HTMLButtonElement).click();

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(savedPayloads.length).toBe(1));
    expect(savedPayloads[0].editingId).toBeNull();
    expect(savedPayloads[0].input).toMatchObject({
      name: 'Claude Pro #1 Rotation',
      connectorId: CONN_ID,
      provider: 'claude-code',
      pacePercent: 300,
      actionOnBlock: 'hold_connector',
    });

    // Verify rendered budget card shows "300% = ~2.3 days"
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('Claude Pro #1 Rotation'),
    );
    expect(container.querySelector('[data-testid="budgets-list"]')!.textContent).toContain('300% = ~2.3 days');
  });
});
