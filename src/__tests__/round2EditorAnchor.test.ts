// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as budgetsEditorMod from '../frontend/budgetsEditor.js';
import { mountBudgetsWorkspace, type BudgetsWorkspaceApi } from '../frontend/budgetsEditor.js';
import type { BudgetDefinition } from '../shared/types.js';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const CONN_1 = 'aaaaaaaa-1111-4111-8111-111111111111';

function stubBudget(name: string): BudgetDefinition {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    accountId: ACCOUNT_A,
    name,
    connectorId: CONN_1,
    connectorLabel: 'conn-1',
    provider: 'claude-code',
    providerAccountId: null,
    measureKind: 'provider_quota',
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'daily',
    customPeriodDays: null,
    anchorAt: '2026-11-18T00:00:00.000Z',
    timezone: 'UTC',
    allowancePct: 100,
    burnPlanMode: 'pace_percent',
    pacePercent: 100,
    targetDays: 1,
    warnMarginPts: null,
    blockMarginPts: null,
    burstEnabled: true,
    burstWindowHours: 3,
    burstDayFraction: 0.5,
    actionOnBlock: 'hold_connector',
    agentsOnly: false,
    enabled: true,
    currentState: 'on_plan',
    lastEvaluatedAt: null,
    lastObservedAt: null,
    lastUsedPct: null,
    lastExpectedPct: null,
    lastBurstDeltaPct: null,
    lastResetsAt: null,
    activeHoldId: null,
    activeHoldReasonCode: null,
    heldAtUsedPct: null,
    createdBy: ACCOUNT_A,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
  };
}

describe('Round-2 UI Anchor & Base Path Routing (B1b + non-blocking #5)', () => {
  it('B1b: exposes anchor date-time control for daily/weekly/monthly/custom periods and submits ISO anchorAt', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);
    const saved: Array<Record<string, unknown>> = [];
    const api: BudgetsWorkspaceApi = {
      fetchState: async () => ({
        enrolment: { enrolled: true, holdConnectorId: null, keyHint: 'rh_live_…', status: 'active', lastReadAt: null, lastErrorCode: null, updatedAt: null },
        connectors: [{ connectorId: CONN_1, handle: 'c1', displayName: 'Conn 1' }],
        budgets: [],
      }),
      saveEnrolment: async () => ({ enrolment: { enrolled: true, holdConnectorId: null, keyHint: 'rh_live_…', status: 'active', lastReadAt: null, lastErrorCode: null, updatedAt: null } }),
      removeEnrolment: async () => ({ enrolment: { enrolled: false, holdConnectorId: null, keyHint: null, status: null, lastReadAt: null, lastErrorCode: null, updatedAt: null } }),
      saveBudget: async (input) => {
        saved.push(input);
        return { budget: stubBudget(String(input.name)) };
      },
      deleteBudget: async () => undefined,
      checkWriteCapable: async () => true,
    };

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    const anchorInput = container.querySelector('input[name="anchorAt"]') as HTMLInputElement;
    expect(anchorInput).toBeTruthy();
    const anchorWrap = anchorInput.closest('[data-testid="anchor-wrap"]') as HTMLElement;
    expect(anchorWrap.hidden).toBe(true);

    const periodSelect = container.querySelector('select[name="periodKind"]') as HTMLSelectElement;
    periodSelect.value = 'daily';
    periodSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(anchorWrap.hidden).toBe(false);

    anchorInput.value = '2026-11-18T00:00';
    anchorInput.dispatchEvent(new Event('input', { bubbles: true }));

    const nameInput = container.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.value = 'Daily Cap';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));

    expect(saved.length).toBe(1);
    expect(saved[0].periodKind).toBe('daily');
    expect(typeof saved[0].anchorAt).toBe('string');
    expect(String(saved[0].anchorAt)).toMatch(/^2026-11-18T/);
  });

  it('resolves plugin base path cleanly whether opened at /usage-limits with or without trailing slash', () => {
    const resolvePluginBasePath = (budgetsEditorMod as Record<string, unknown>).resolvePluginBasePath as
      | ((p: string) => string)
      | undefined;
    expect(typeof resolvePluginBasePath).toBe('function');
    expect(resolvePluginBasePath!('/api/plugins/usage-limits')).toBe('/api/plugins/usage-limits');
    expect(resolvePluginBasePath!('/api/plugins/usage-limits/')).toBe('/api/plugins/usage-limits');
    expect(resolvePluginBasePath!('/api/plugins/usage-limits/usage-limits')).toBe('/api/plugins/usage-limits');
    expect(resolvePluginBasePath!('/api/plugins/usage-limits/usage-limits/budgets')).toBe('/api/plugins/usage-limits');
    expect(resolvePluginBasePath!('/plugins/usage-limits')).toBe('/plugins/usage-limits');
    expect(resolvePluginBasePath!('/plugins/usage-limits/budgets')).toBe('/plugins/usage-limits');
    expect(resolvePluginBasePath!('/')).toBe('');
    expect(resolvePluginBasePath!('/budgets')).toBe('');
  });
});
