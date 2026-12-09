// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { mountBudgetsWorkspace, type BudgetsWorkspaceApi } from '../frontend/budgetsEditor.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  BudgetOverride,
  BudgetWarning,
  EnrolmentStatusView,
  EvaluatorHeartbeatStatus,
  PreparedCoreRelease,
} from '../shared/types.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOLD_CONN_ID = '99999999-9999-4999-8999-999999999999';
const CONN_1 = '11111111-1111-4111-8111-111111111111';
const CONN_2 = '22222222-2222-4222-8222-222222222222';
const HOLD_ID = '77777777-7777-4777-8777-777777777777';
const GROUP_ID = '66666666-6666-4666-8666-666666666666';

describe('P2 UI: Warnings Panel, R2-N6 Exclusion, Groups, Open-Hold Release, C11 Admin, & SVG Chart', () => {
  it('renders warnings, stale heartbeat alert, excludes holdConnectorId from pickers, and draws CSS-only SVG chart', async () => {
    const container = document.createElement('section');
    document.body.replaceChildren(container);

    const enrolment: EnrolmentStatusView = {
      enrolled: true,
      holdConnectorId: HOLD_CONN_ID,
      keyHint: 'rh_live_…',
      status: 'active',
      lastReadAt: '2026-11-19T10:00:00.000Z',
      lastErrorCode: null,
      updatedAt: '2026-11-19T10:00:00.000Z',
    };

    const groups: BudgetGroup[] = [
      {
        id: GROUP_ID,
        accountId: ACCOUNT_ID,
        name: 'Rotation Pair',
        blockScope: 'whole_group',
        members: [
          { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_1, connectorLabel: 'Claude #1', createdAt: '2026-11-19T00:00:00.000Z' },
          { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_2, connectorLabel: 'Claude #2', createdAt: '2026-11-19T00:00:00.000Z' },
        ],
        createdBy: ACCOUNT_ID,
        createdAt: '2026-11-19T00:00:00.000Z',
        updatedAt: '2026-11-19T00:00:00.000Z',
      },
    ];

    const heldBudget: BudgetDefinition = {
      id: '33333333-3333-4333-8333-333333333333',
      accountId: ACCOUNT_ID,
      name: 'Held Group Pool',
      ownerKind: 'group',
      connectorId: null,
      groupId: GROUP_ID,
      groupName: 'Rotation Pair',
      blockScope: 'whole_group',
      connectorLabel: null,
      provider: 'claude-code',
      providerAccountId: null,
      measureKind: 'provider_quota',
      windowSelector: { mode: 'provider_weekly' },
      periodKind: 'weekly',
      customPeriodDays: null,
      anchorAt: '2026-11-17T00:00:00.000Z',
      timezone: 'UTC',
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
      targetDays: 7,
      warnMarginPts: null,
      blockMarginPts: null,
      burstEnabled: true,
      burstWindowHours: 3,
      burstDayFraction: 0.5,
      actionOnBlock: 'hold_connector',
      agentsOnly: false,
      webhookUrl: 'https://hooks.example.com/notify',
      enabled: true,
      currentState: 'blocked',
      lastEvaluatedAt: '2026-11-19T10:00:00.000Z',
      lastObservedAt: '2026-11-19T10:00:00.000Z',
      lastUsedPct: 68,
      lastExpectedPct: 40,
      lastBurstDeltaPct: 18,
      lastResetsAt: '2026-11-24T00:00:00.000Z',
      activeHoldId: HOLD_ID,
      activeHoldReasonCode: 'budget-pool-runway',
      heldAtUsedPct: 68,
      memberHolds: [
        {
          budgetId: '33333333-3333-4333-8333-333333333333',
          connectorId: CONN_1,
          accountId: ACCOUNT_ID,
          coreHoldId: HOLD_ID,
          holdReasonCode: 'budget-pool-runway',
          heldAtUsedPct: 68,
          openedAt: '2026-11-19T09:00:00.000Z',
          updatedAt: '2026-11-19T09:00:00.000Z',
        },
      ],
      activeOverrides: [],
      createdBy: ACCOUNT_ID,
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-19T10:00:00.000Z',
    };

    let warnings: BudgetWarning[] = [
      {
        id: '55555555-5555-4555-8555-555555555555',
        accountId: ACCOUNT_ID,
        budgetId: heldBudget.id,
        warningKind: 'pool_runway',
        since: '2026-11-19T08:00:00.000Z',
        seenAt: null,
        resolvedAt: null,
        summary: 'Group "Held Group Pool": pool 64% runs out 15h before reset',
        webhookSentForSince: '2026-11-19T08:00:00.000Z',
      },
    ];

    const heartbeat: EvaluatorHeartbeatStatus = {
      stale: true,
      lastPassAt: '2026-11-19T09:40:00.000Z',
      accountsProcessed: 1,
      lastDurationMs: 12,
      ageMs: 20 * 60_000,
      staleThresholdMs: 10 * 60_000,
      message: 'Budgets evaluator not running since 2026-11-19T09:40:00.000Z',
    };

    const preparedRelease: PreparedCoreRelease = {
      holdId: HOLD_ID,
      connectorId: CONN_1,
      method: 'POST',
      path: `/api/connector-holds/${HOLD_ID}/release`,
      corePath: `/connector-holds/${HOLD_ID}/release`,
      stepUp: { action: 'connector.hold.release', targetId: HOLD_ID },
      body: { extraShare: 10, durationHours: 24 },
    };

    const api: BudgetsWorkspaceApi = {
      fetchState: vi.fn(async () => ({
        enrolment,
        // Deliberately include HOLD_CONN_ID here to prove frontend still excludes it (R2-N6)
        connectors: [
          { connectorId: HOLD_CONN_ID, handle: 'budgets-hold-xyz', displayName: 'Budgets hold connector' },
          { connectorId: CONN_1, handle: 'claude-1', displayName: 'Claude #1' },
          { connectorId: CONN_2, handle: 'claude-2', displayName: 'Claude #2' },
        ],
        budgets: [heldBudget],
        groups,
      })),
      saveEnrolment: vi.fn(async () => ({ enrolment })),
      removeEnrolment: vi.fn(async () => ({ enrolment })),
      saveBudget: vi.fn(async () => ({ budget: heldBudget })),
      deleteBudget: vi.fn(async () => undefined),
      checkWriteCapable: vi.fn(async () => true),
      fetchWarnings: vi.fn(async () => ({
        unseenCount: warnings.filter((w) => !w.seenAt).length,
        warnings,
        heartbeat,
      })),
      markWarningSeen: vi.fn(async (id: string) => {
        warnings = warnings.map((w) => (w.id === id ? { ...w, seenAt: '2026-11-19T10:05:00.000Z' } : w));
        return { warning: warnings[0] };
      }),
      createOverride: vi.fn(async () => ({
        override: {
          id: '88888888-8888-4888-8888-888888888888',
          accountId: ACCOUNT_ID,
          budgetId: heldBudget.id,
          overrideKind: 'release_request',
          actorId: ACCOUNT_ID,
          actorIsAdmin: false,
          extraPct: 10,
          extraAmount: null,
          durationHours: 24,
          expiresAt: '2026-11-20T10:00:00.000Z',
          coreHoldId: HOLD_ID,
          reason: null,
          createdAt: '2026-11-19T10:00:00.000Z',
          cancelledAt: null,
        } satisfies BudgetOverride,
        preparedRelease,
        preparedReleases: [preparedRelease],
      })),
      fetchAdminOverview: vi.fn(async () => ({
        admin: true,
        readOnlyByDefault: true,
        canEdit: true,
        budgets: [heldBudget],
        groups,
        warnings,
      })),
    };

    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="warnings-unseen-badge"]')?.textContent).toBe('1 unseen');
    });

    // Stale evaluator alert (N5)
    expect(container.querySelector('[data-testid="evaluator-stale-alert"]')?.textContent).toContain(
      'Budgets evaluator not running since 2026-11-19T09:40:00.000Z',
    );

    // R2-N6: holdConnectorId must NOT appear in group member picker or single connector dropdown
    const pickerValues = [...container.querySelectorAll('[data-testid="group-member-picker"] input[type="checkbox"]')].map(
      (n) => (n as HTMLInputElement).value,
    );
    expect(pickerValues).toEqual([CONN_1, CONN_2]);
    const selectValues = [...container.querySelectorAll('select[name="connectorId"] option')].map(
      (n) => (n as HTMLOptionElement).value,
    );
    expect(selectValues).not.toContain(HOLD_CONN_ID);

    // Accessible SVG burn chart (<svg role="img" data-testid="budget-burn-chart">)
    const chartSvg = container.querySelector('svg[data-testid="budget-burn-chart"]') as SVGElement;
    expect(chartSvg).toBeTruthy();
    expect(chartSvg.getAttribute('role')).toBe('img');
    expect(chartSvg.querySelector('[data-series="plan"]')).toBeTruthy();
    expect(chartSvg.querySelector('[data-series="warn"]')).toBeTruthy();
    expect(chartSvg.querySelector('[data-series="block"]')).toBeTruthy();
    expect(chartSvg.querySelector('[data-series="used"]')).toBeTruthy();

    // Switch editor ownerKind to group -> chart displays pool projection series
    const ownerSelect = container.querySelector('select[name="ownerKind"]') as HTMLSelectElement;
    ownerSelect.value = 'group';
    ownerSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(container.querySelector('svg[data-testid="budget-burn-chart"] [data-series="pool-projection"]')).toBeTruthy();

    // Mark warning seen -> unseen count becomes 0 unseen
    (container.querySelector('[data-testid="warning-mark-seen"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="warnings-unseen-badge"]')?.textContent).toBe('0 unseen');
    });

    // Click Prepare Core release -> displays prepared Core release panel (C10 / R2-N5)
    (container.querySelector('[data-testid="prepare-release-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const panel = container.querySelector('[data-testid="prepared-release-panel"]') as HTMLElement;
      expect(panel.hidden).toBe(false);
      expect(panel.textContent).toContain(`POST /api/connector-holds/${HOLD_ID}/release`);
      expect(panel.textContent).toContain('connector.hold.release');
    });

    // C11 Admin overview renders read-only by default and toggles edit mode
    const adminSection = container.querySelector('[data-testid="admin-overview-section"]') as HTMLElement;
    expect(adminSection.hidden).toBe(false);
    expect(adminSection.textContent).toContain('Read-only by default (C11)');
    const adminToggle = container.querySelector('[data-testid="admin-edit-toggle"]') as HTMLInputElement;
    adminToggle.checked = true;
    adminToggle.dispatchEvent(new Event('change', { bubbles: true }));
    expect(adminSection.textContent).toContain('Admin edit enabled');

    // Verify 0 hardcoded hex colors in public/style.css
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    await ctrl.reload();
  });
});
