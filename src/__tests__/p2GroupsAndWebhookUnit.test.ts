import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MIN_BURST_SPAN_MS,
  evaluateBudgetDecision,
  evaluateGroupBudgetDecision,
} from '../evaluator/evaluateBudget.js';
import { dispatchBudgetWebhook } from '../server/webhookDispatch.js';
import { buildBurnChartModel } from '../shared/burnChart.js';
import { calculateBurnPlan } from '../shared/calculator.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  BudgetMemberHold,
  OpenCoreHoldInfo,
  QuotaObservationPoint,
  ReleaseWindowInfo,
} from '../shared/types.js';
import { isBlockedIpAddress, validateWebhookUrlSyntax } from '../shared/webhookUrl.js';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_ID = 'gggggggg-1111-4111-8111-111111111111';
const CONN_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const CONN_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const CONN_C = 'cccccccc-3333-4333-8333-333333333333';
const CONN_D = 'dddddddd-4444-4444-8444-444444444444';
const HOLD_A = '99999999-1111-4111-8111-111111111111';
const HOLD_B = '99999999-2222-4222-8222-222222222222';

const T0 = Date.parse('2026-11-19T12:00:00.000Z');
const H = 3_600_000;
const M = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

function makeGroupBudget(overrides: Partial<BudgetDefinition> = {}): BudgetDefinition {
  return {
    id: 'b1111111-1111-4111-8111-111111111111',
    accountId: ACCOUNT_ID,
    name: 'Claude 3-Seat Pool',
    ownerKind: 'group',
    connectorId: null,
    groupId: GROUP_ID,
    groupName: 'Claude Rotation',
    blockScope: 'ahead_member',
    connectorLabel: null,
    provider: 'claude-code',
    providerAccountId: null,
    measureKind: 'provider_quota',
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'weekly',
    customPeriodDays: null,
    anchorAt: iso(T0 - 2 * 24 * H),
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
    webhookUrl: null,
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
    createdBy: ACCOUNT_ID,
    createdAt: iso(T0 - 3 * 24 * H),
    updatedAt: iso(T0 - 3 * 24 * H),
    ...overrides,
  };
}

function makeGroup(blockScope: 'ahead_member' | 'whole_group' = 'ahead_member', memberIds = [CONN_A, CONN_B, CONN_C]): BudgetGroup {
  return {
    id: GROUP_ID,
    accountId: ACCOUNT_ID,
    name: 'Claude Rotation',
    blockScope,
    members: memberIds.map((connectorId, idx) => ({
      groupId: GROUP_ID,
      accountId: ACCOUNT_ID,
      connectorId,
      connectorLabel: `Member ${idx + 1}`,
      createdAt: iso(T0 - 3 * 24 * H),
    })),
    createdBy: ACCOUNT_ID,
    createdAt: iso(T0 - 3 * 24 * H),
    updatedAt: iso(T0 - 3 * 24 * H),
  };
}

function obs(connectorId: string, used: number, atMs: number, resetsAtMs: number, account = 'acct'): QuotaObservationPoint {
  return {
    connectorId,
    provider: 'claude-code',
    providerAccountId: `${account}-${connectorId.slice(0, 4)}`,
    windowId: 'seven_day',
    label: 'Weekly',
    used,
    limit: 100,
    unit: 'percent',
    durationMinutes: 10080,
    resetsAt: iso(resetsAtMs),
    observedAt: iso(atMs),
  };
}

describe('Group pool runway (§5, N4, R2-N4), per-member burst, & C8 block scope', () => {
  it('R2-N4: ignores 0%-used members when selecting earliest upcoming reset; warns >12h and blocks >2h before reset', () => {
    const budget = makeGroupBudget();
    const group = makeGroup('ahead_member');

    // Member A is fresh at 0% used and resets in 1h -> MUST be ignored by R2-N4 (not refilling!).
    // Member B is at 80% used (remaining 20) and resets in 30h -> earliest refilling reset = +30h!
    // Member C is at 60% used (remaining 40) and resets in 50h.
    // Pool remaining = 100 + 20 + 40 = 160 pts.
    // Over 6h, Member B burned 60->80 (+20) and Member C burned 40->60 (+20) => 40 pts / 6h = 6.667%/h -> runout in 24h (6h before 30h -> WARN, not block? Wait: 6h > 2h so BLOCK!).
    // Let's test exact thresholds:
    // 1) Pool = 160, burn = 10%/h => runout = 16h, earliest refill reset = 30h => shortfall = 14h (> 12h => WARN! Wait also > 2h => BLOCK!).
    // Wait: To trigger WARN (>12h) vs NOT BLOCK (<=2h) wait: 12h > 2h, so ANY shortfall > 12h is also > 2h?!
    // WAIT: Look at §5: "Warn when pool would run out > 12h before that reset. Block when it would run out > 2h before it"!
    // Notice > 12h is stricter than > 2h, meaning > 12h triggers BOTH warn (if warn_only) and block (if hold_connector), OR > 2h triggers block while <= 2h is on_plan!
    // Let's verify both:
    // Case A: Pool = 100 + 30 + 30 = 160. Burn = 60->70 on B (+10) & 60->70 on C (+10) => 20 / 6h = 3.333%/h -> runout = 48h.
    // Earliest refilling reset = +49h (shortfall = 1h <= 2h -> on_plan!).
    const onPlanObs: QuotaObservationPoint[] = [
      obs(CONN_A, 0, T0 - 6 * H, T0 + 1 * H), // 0% used, resets in 1h (ignored by R2-N4!)
      obs(CONN_A, 0, T0 - M, T0 + 1 * H),
      obs(CONN_B, 60, T0 - 6 * H, T0 + 49 * H),
      obs(CONN_B, 70, T0 - M, T0 + 49 * H),
      obs(CONN_C, 60, T0 - 6 * H, T0 + 70 * H),
      obs(CONN_C, 70, T0 - M, T0 + 70 * H),
    ];
    const onPlan = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: onPlanObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(onPlan.poolSnapshot?.poolRemainingPts).toBe(160);
    expect(onPlan.poolSnapshot?.earliestRefillResetAt).toBe(iso(T0 + 49 * H));
    expect(onPlan.nextState).toBe('on_plan');
    expect(onPlan.setHoldConnectorIds).toEqual([]);

    // Case B: Move Member B's reset to +53h -> shortfall = 5h (> 2h -> BLOCK, <= 12h -> poolWarnTriggered=false)
    const blockObs: QuotaObservationPoint[] = [
      obs(CONN_A, 0, T0 - 6 * H, T0 + 1 * H), // 0% used, resets in 1h (ignored by R2-N4)
      obs(CONN_A, 0, T0 - M, T0 + 1 * H),
      obs(CONN_B, 55, T0 - 6 * H, T0 + 53 * H),
      obs(CONN_B, 70, T0 - M, T0 + 53 * H), // +15 in 6h (largest)
      obs(CONN_C, 65, T0 - 6 * H, T0 + 70 * H),
      obs(CONN_C, 70, T0 - M, T0 + 70 * H), // +5 in 6h => total 20/6h = 3.333/h => pool 160 runs out in 48h, shortfall = 5h
    ];
    const blocked = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: blockObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(blocked.nextState).toBe('blocked');
    expect(blocked.warnTriggered).toBe(false);
    expect(blocked.holdReasonCode).toBe('budget-pool-runway');
    // C8 ahead_member: holds only largest 6h burner CONN_B!
    expect(blocked.setHoldConnectorIds).toEqual([CONN_B]);

    // Case C: warn_only with shortfall = 13h (> 12h, < 24h) -> warning state, no holds, warningKind = 'pool_runway'
    const warnOnlyBudget = makeGroupBudget({ actionOnBlock: 'warn_only' });
    const warnObs: QuotaObservationPoint[] = [
      obs(CONN_A, 0, T0 - 6 * H, T0 + 1 * H),
      obs(CONN_A, 0, T0 - M, T0 + 1 * H),
      obs(CONN_B, 55, T0 - 6 * H, T0 + 61 * H),
      obs(CONN_B, 70, T0 - M, T0 + 61 * H),
      obs(CONN_C, 65, T0 - 6 * H, T0 + 80 * H),
      obs(CONN_C, 70, T0 - M, T0 + 80 * H), // 20/6h = 3.333%/h -> pool 160 runs out in 48h vs reset 61h -> shortfall = 13h (> 12h!)
    ];
    const warned = evaluateGroupBudgetDecision({
      budget: warnOnlyBudget,
      group,
      observations: warnObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(warned.nextState).toBe('warning');
    expect(warned.warnTriggered).toBe(true);
    expect(warned.warningKind).toBe('pool_runway');
    expect(warned.setHoldConnectorIds).toEqual([]);

    // Case D: hold_connector with shortfall = 13h (> 12h) ALSO raises warnTriggered=true (unlike Case B 5h <= 12h)
    const blockedAndWarned = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: warnObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(blockedAndWarned.nextState).toBe('blocked');
    expect(blockedAndWarned.warnTriggered).toBe(true);
    expect(blockedAndWarned.warningKind).toBe('pool_runway');
  });

  it('blocks immediately when poolRemainingPts < 10 even with 0 recent burn, picking highest usedPct member in ahead_member', () => {
    const budget = makeGroupBudget();
    const group = makeGroup('ahead_member');
    const lowPoolObs: QuotaObservationPoint[] = [
      obs(CONN_A, 96, T0 - 6 * H, T0 + 2 * H),
      obs(CONN_A, 96, T0 - M, T0 + 2 * H), // rem 4
      obs(CONN_B, 97, T0 - 6 * H, T0 + 2 * H),
      obs(CONN_B, 97, T0 - M, T0 + 2 * H), // rem 3
      obs(CONN_C, 99, T0 - 6 * H, T0 + 2 * H),
      obs(CONN_C, 99, T0 - M, T0 + 2 * H), // rem 1 -> total pool = 8 < 10, zero 6h delta!
    ];
    const dec = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: lowPoolObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(dec.poolSnapshot?.poolRemainingPts).toBe(8);
    expect(dec.nextState).toBe('blocked');
    expect(dec.holdReasonCode).toBe('budget-pool-low');
    expect(dec.setHoldConnectorIds).toEqual([CONN_C]);
  });

  it('§5 per-member burst uses (N * allowance) / periodDays: passes 300% active member, catches overnight runaway', () => {
    const budget = makeGroupBudget(); // 3 members, weekly (7d), 100% -> 42.857%/day -> burst limit 21.429% in 3h
    const group = makeGroup('ahead_member');
    // Legitimate active member burning at 300% even pace (~5.3%/h -> 16% in 3h < 21.43%)
    const okObs: QuotaObservationPoint[] = [
      obs(CONN_A, 10, T0 - 3 * H, T0 + 24 * H),
      obs(CONN_A, 26, T0 - M, T0 + 24 * H), // +16 in 3h (< 21.43), pool ~51.4h runway > 24h reset
      obs(CONN_B, 0, T0 - 3 * H, T0 + 100 * H),
      obs(CONN_B, 0, T0 - M, T0 + 100 * H),
      obs(CONN_C, 0, T0 - 3 * H, T0 + 100 * H),
      obs(CONN_C, 0, T0 - M, T0 + 100 * H),
    ];
    const okDec = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: okObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(okDec.nextState).toBe('on_plan');
    expect(okDec.setHoldConnectorIds).toEqual([]);

    // Overnight runaway on CONN_A (+24% in 2h -> > 21.43%) while pool still has plenty of headroom (274 pts)!
    const runawayObs: QuotaObservationPoint[] = [
      obs(CONN_A, 2, T0 - 2 * H, T0 + 20 * H),
      obs(CONN_A, 26, T0 - M, T0 + 20 * H), // +24 in 2h (> 21.43)
      obs(CONN_B, 0, T0 - 2 * H, T0 + 100 * H),
      obs(CONN_B, 0, T0 - M, T0 + 100 * H),
      obs(CONN_C, 0, T0 - 2 * H, T0 + 100 * H),
      obs(CONN_C, 0, T0 - M, T0 + 100 * H),
    ];
    const burstDec = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: runawayObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(burstDec.nextState).toBe('blocked');
    expect(burstDec.holdReasonCode).toBe('budget-group-burst');
    expect(burstDec.setHoldConnectorIds).toEqual([CONN_A]);

    // < 30 min observation span MUST NOT fire burst!
    const shortSpanObs: QuotaObservationPoint[] = [
      obs(CONN_A, 2, T0 - 20 * M, T0 + 20 * H),
      obs(CONN_A, 30, T0 - M, T0 + 20 * H), // +28 in 19m < 30m min span
      obs(CONN_B, 0, T0 - 20 * M, T0 + 100 * H),
      obs(CONN_B, 0, T0 - M, T0 + 100 * H),
      obs(CONN_C, 0, T0 - 20 * M, T0 + 100 * H),
      obs(CONN_C, 0, T0 - M, T0 + 100 * H),
    ];
    const shortDec = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: shortSpanObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(shortDec.setHoldConnectorIds).toEqual([]);
  });

  it('C8 whole_group holds ALL members atomically, and holds a newly joined member on the next pass (N2)', () => {
    const budget = makeGroupBudget({ blockScope: 'whole_group' });
    const group3 = makeGroup('whole_group', [CONN_A, CONN_B, CONN_C]);
    const runawayObs: QuotaObservationPoint[] = [
      obs(CONN_A, 2, T0 - 2 * H, T0 + 20 * H),
      obs(CONN_A, 28, T0 - M, T0 + 20 * H),
      obs(CONN_B, 0, T0 - 2 * H, T0 + 100 * H),
      obs(CONN_B, 0, T0 - M, T0 + 100 * H),
      obs(CONN_C, 0, T0 - 2 * H, T0 + 100 * H),
      obs(CONN_C, 0, T0 - M, T0 + 100 * H),
    ];
    const dec1 = evaluateGroupBudgetDecision({
      budget,
      group: group3,
      observations: runawayObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(dec1.nextState).toBe('blocked');
    expect(dec1.setHoldConnectorIds).toEqual([CONN_A, CONN_B, CONN_C]);

    // Now CONN_D joins the already-held whole_group while A/B/C already hold open Core holds
    const group4 = makeGroup('whole_group', [CONN_A, CONN_B, CONN_C, CONN_D]);
    const openHolds: OpenCoreHoldInfo[] = [CONN_A, CONN_B, CONN_C].map((cid, i) => ({
      id: `99999999-000${i + 1}-4111-8111-111111111111`,
      connectorId: cid,
      reasonCode: 'budget-group-burst',
      agentsOnly: false,
      openedAt: iso(T0 - 10 * M),
      expiresAt: null,
      inForce: true,
    }));
    const memberHolds: BudgetMemberHold[] = openHolds.map((h) => ({
      budgetId: budget.id,
      connectorId: h.connectorId,
      accountId: ACCOUNT_ID,
      coreHoldId: h.id,
      holdReasonCode: h.reasonCode,
      heldAtUsedPct: h.connectorId === CONN_A ? 28 : 0,
      openedAt: h.openedAt!,
      updatedAt: h.openedAt!,
    }));
    const laterObs: QuotaObservationPoint[] = [
      obs(CONN_A, 28, T0 + 5 * M, T0 + 20 * H),
      obs(CONN_B, 0, T0 + 5 * M, T0 + 100 * H),
      obs(CONN_C, 0, T0 + 5 * M, T0 + 100 * H),
      obs(CONN_D, 0, T0 + 5 * M, T0 + 100 * H),
    ];
    const dec2 = evaluateGroupBudgetDecision({
      budget,
      group: group4,
      observations: laterObs,
      openHolds,
      releaseWindows: [],
      memberHolds,
      nowMs: T0 + 6 * M,
    });
    expect(dec2.nextState).toBe('blocked');
    expect(dec2.setHoldConnectorIds).toEqual([CONN_D]);
    expect(dec2.keptHoldConnectorIds).toEqual([CONN_A, CONN_B, CONN_C]);
  });

  it('N4: ahead_member clears ONLY the member that reset while sibling member stays held; C9 stale preserves holds', () => {
    const budget = makeGroupBudget();
    const group = makeGroup('ahead_member', [CONN_A, CONN_B]);
    const openHolds: OpenCoreHoldInfo[] = [
      { id: HOLD_A, connectorId: CONN_A, reasonCode: 'budget-group-burst', agentsOnly: false, openedAt: iso(T0 - 4 * H), expiresAt: null, inForce: true },
      { id: HOLD_B, connectorId: CONN_B, reasonCode: 'budget-group-burst', agentsOnly: false, openedAt: iso(T0 - 4 * H), expiresAt: null, inForce: true },
    ];
    const memberHolds: BudgetMemberHold[] = [
      { budgetId: budget.id, connectorId: CONN_A, accountId: ACCOUNT_ID, coreHoldId: HOLD_A, holdReasonCode: 'budget-group-burst', heldAtUsedPct: 45, openedAt: iso(T0 - 4 * H), updatedAt: iso(T0 - 4 * H) },
      { budgetId: budget.id, connectorId: CONN_B, accountId: ACCOUNT_ID, coreHoldId: HOLD_B, holdReasonCode: 'budget-group-burst', heldAtUsedPct: 50, openedAt: iso(T0 - 4 * H), updatedAt: iso(T0 - 4 * H) },
    ];
    // CONN_A resets (45 -> 2), CONN_B stays at 50 (no reset)
    const obsResetA: QuotaObservationPoint[] = [
      obs(CONN_A, 45, T0 - 3 * H, T0 - 30 * M),
      obs(CONN_A, 2, T0 - 2 * M, T0 + 167 * H),
      obs(CONN_B, 50, T0 - 3 * H, T0 + 48 * H),
      obs(CONN_B, 50, T0 - 2 * M, T0 + 48 * H),
    ];
    const decReset = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: obsResetA,
      openHolds,
      releaseWindows: [],
      memberHolds,
      nowMs: T0,
    });
    expect(decReset.clearHoldConnectorIds).toEqual([CONN_A]);
    expect(decReset.keptHoldConnectorIds).toEqual([CONN_B]);
    expect(decReset.nextState).toBe('blocked');

    // Stale observations (2h old) NEVER open or clear holds (C9)
    const staleObs: QuotaObservationPoint[] = [
      obs(CONN_A, 2, T0 - 2 * H, T0 + 167 * H),
      obs(CONN_B, 50, T0 - 2 * H, T0 + 48 * H),
    ];
    const decStale = evaluateGroupBudgetDecision({
      budget,
      group,
      observations: staleObs,
      openHolds,
      releaseWindows: [],
      memberHolds,
      nowMs: T0,
    });
    expect(decStale.nextState).toBe('stale');
    expect(decStale.stale).toBe(true);
    expect(decStale.clearHoldConnectorIds).toEqual([]);
    expect(decStale.setHoldConnectorIds).toEqual([]);

    // Regression (rev #674 finding 1): Burst-then-reset within 3h MUST clear hold in BOTH ahead_member and whole_group
    const shortResetHolds: OpenCoreHoldInfo[] = [
      { id: HOLD_A, connectorId: CONN_A, reasonCode: 'budget-group-burst', agentsOnly: false, openedAt: iso(T0 - 90 * M), expiresAt: null, inForce: true },
      { id: HOLD_B, connectorId: CONN_B, reasonCode: 'budget-group-burst', agentsOnly: false, openedAt: iso(T0 - 90 * M), expiresAt: null, inForce: true },
    ];
    const shortResetMemberHolds: BudgetMemberHold[] = [
      { budgetId: budget.id, connectorId: CONN_A, accountId: ACCOUNT_ID, coreHoldId: HOLD_A, holdReasonCode: 'budget-group-burst', heldAtUsedPct: 35, openedAt: iso(T0 - 90 * M), updatedAt: iso(T0 - 90 * M) },
      { budgetId: budget.id, connectorId: CONN_B, accountId: ACCOUNT_ID, coreHoldId: HOLD_B, holdReasonCode: 'budget-group-burst', heldAtUsedPct: 0, openedAt: iso(T0 - 90 * M), updatedAt: iso(T0 - 90 * M) },
    ];
    // Burst (+30% between -2.5h and -90m) followed by reset to 0% at -5m (inside the same 3h window!)
    const burstThenResetObs: QuotaObservationPoint[] = [
      obs(CONN_A, 5, T0 - 150 * M, T0 - 20 * M),
      obs(CONN_A, 35, T0 - 90 * M, T0 - 20 * M), // triggered burst +30 > 21.43
      obs(CONN_A, 0, T0 - 5 * M, T0 + 167 * H),   // reset!
      obs(CONN_B, 0, T0 - 150 * M, T0 + 167 * H),
      obs(CONN_B, 0, T0 - 5 * M, T0 + 167 * H),
    ];
    const decAheadClear = evaluateGroupBudgetDecision({
      budget: makeGroupBudget({ blockScope: 'ahead_member' }),
      group: makeGroup('ahead_member', [CONN_A, CONN_B]),
      observations: burstThenResetObs,
      openHolds: [shortResetHolds[0]],
      releaseWindows: [],
      memberHolds: [shortResetMemberHolds[0]],
      nowMs: T0,
    });
    expect(decAheadClear.clearHoldConnectorIds).toEqual([CONN_A]);
    expect(decAheadClear.setHoldConnectorIds).toEqual([]);
    expect(decAheadClear.nextState).toBe('on_plan');

    const decWholeClear = evaluateGroupBudgetDecision({
      budget: makeGroupBudget({ blockScope: 'whole_group' }),
      group: makeGroup('whole_group', [CONN_A, CONN_B]),
      observations: burstThenResetObs,
      openHolds: shortResetHolds,
      releaseWindows: [],
      memberHolds: shortResetMemberHolds,
      nowMs: T0,
    });
    expect(decWholeClear.clearHoldConnectorIds).toEqual([CONN_A, CONN_B]);
    expect(decWholeClear.setHoldConnectorIds).toEqual([]);
    expect(decWholeClear.nextState).toBe('on_plan');

    // Regression (rev #674 finding 1): poolTargetIds must NOT pick an unheld freshly-reset 0% member via pre-reset 6h burn
    const unheldResetPoolObs: QuotaObservationPoint[] = [
      obs(CONN_A, 10, T0 - 5 * H, T0 - 15 * M),
      obs(CONN_A, 55, T0 - 2 * H, T0 - 15 * M), // +45 pre-reset, then resets to 0!
      obs(CONN_A, 0, T0 - 5 * M, T0 + 167 * H),
      obs(CONN_B, 75, T0 - 6 * H, T0 + 48 * H),
      obs(CONN_B, 97, T0 - 5 * M, T0 + 48 * H),  // +22 burn, only 3 pts left
      obs(CONN_C, 90, T0 - 6 * H, T0 + 80 * H),
      obs(CONN_C, 95, T0 - 5 * M, T0 + 80 * H),  // +5 burn, 5 pts left => total pool = 108, rate ~ 4.5/h -> runout ~24h < 48h reset -> block!
    ];
    const decTarget = evaluateGroupBudgetDecision({
      budget: makeGroupBudget({ blockScope: 'ahead_member', burstEnabled: false }),
      group: makeGroup('ahead_member', [CONN_A, CONN_B, CONN_C]),
      observations: unheldResetPoolObs,
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: T0,
    });
    expect(decTarget.nextState).toBe('blocked');
    expect(decTarget.setHoldConnectorIds).toEqual([CONN_B]);
  });

  it('R2-N5: single-connector releaseWindows adds extraShare/extraAmount and sets newCrossing=true ONLY beyond base+extra', () => {
    const budget: BudgetDefinition = {
      ...makeGroupBudget({
        ownerKind: 'connector',
        connectorId: CONN_A,
        groupId: null,
        groupName: null,
        blockScope: null,
        heldAtUsedPct: 40,
      }),
    };
    const relWindow: ReleaseWindowInfo = {
      holdId: HOLD_A,
      connectorId: CONN_A,
      releasedAt: iso(T0 - 30 * M),
      extraShare: null,
      extraAmount: 15, // +15% via extraAmount
      until: iso(T0 + 23 * H),
      active: true,
    };
    const obsWithin = [
      obs(CONN_A, 40, T0 - 40 * M, T0 + 6 * 24 * H),
      obs(CONN_A, 52, T0 - 2 * M, T0 + 6 * 24 * H), // <= 40 + 15 = 55
    ];
    const decWithin = evaluateBudgetDecision({
      budget,
      observations: obsWithin,
      openHolds: [],
      releaseWindows: [relWindow],
      nowMs: T0,
    });
    expect(decWithin.extraSharePct).toBe(15);
    expect(decWithin.shouldSetHold).toBe(false);
    expect(decWithin.newCrossing).toBe(false);

    const obsBeyond = [
      obs(CONN_A, 40, T0 - 40 * M, T0 + 6 * 24 * H),
      obs(CONN_A, 57, T0 - 2 * M, T0 + 6 * 24 * H), // > 40 + 15 = 55
    ];
    const decBeyond = evaluateBudgetDecision({
      budget,
      observations: obsBeyond,
      openHolds: [],
      releaseWindows: [relWindow],
      nowMs: T0,
    });
    expect(decBeyond.shouldSetHold).toBe(true);
    expect(decBeyond.newCrossing).toBe(true);
  });
});

describe('SSRF-Safe Webhook Guard (N6), Burn Chart Model (§7), & plugin.json Contract', () => {
  it('N6: rejects http://, >512 chars, localhost, RFC1918, loopback, link-local, CGNAT, metadata & IPv6 literals syntactically', () => {
    const badUrls = [
      'http://hooks.example.com/notify',
      `https://hooks.example.com/${'a'.repeat(500)}`,
      'https://user:pass@hooks.example.com/notify',
      'https://localhost/hook',
      'https://sub.localhost/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://internal/hook',
      'https://127.0.0.1/hook',
      'https://127.0.0.1:8443/hook',
      'https://10.0.0.5/hook',
      'https://172.16.4.1/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[fe80::1]/hook',
      'https://[fc00::1]/hook',
      'https://0x7f000001/hook',
    ];
    for (const u of badUrls) {
      expect(() => validateWebhookUrlSyntax(u), u).toThrow();
    }
    expect(validateWebhookUrlSyntax('')).toBeNull();
    expect(validateWebhookUrlSyntax(null)).toBeNull();
    expect(validateWebhookUrlSyntax('https://hooks.slack.com/services/T0/B0/XYZ')).toBe(
      'https://hooks.slack.com/services/T0/B0/XYZ',
    );
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isBlockedIpAddress('::ffff:10.20.0.1')).toBe(true);
    expect(isBlockedIpAddress('100.127.255.254')).toBe(true);
  });

  it('N6: blocks DNS resolution to private/loopback/metadata IPs prior to fetch and uses redirect:error + 5s timeout', async () => {
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    const blockedDns = await dispatchBudgetWebhook(
      'https://rebind.example.com/hook',
      {
        event: 'budget.warning',
        budgetId: 'b1',
        budgetName: 'Test',
        ownerKind: 'connector',
        warningKind: 'ahead_of_plan',
        since: iso(T0),
        summary: 'Warn',
        usedPct: 45,
        expectedPct: 20,
      },
      {
        lookupImpl: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 }, // metadata IP in multi-record answer!
        ],
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );
    expect(blockedDns.ok).toBe(false);
    expect(blockedDns.ssrfBlocked).toBe(true);
    expect(blockedDns.errorCode).toBe('WEBHOOK_SSRF_BLOCKED');
    expect(fetchSpy).not.toHaveBeenCalled();

    const okRes = await dispatchBudgetWebhook(
      'https://hooks.example.com/notify',
      {
        event: 'budget.warning',
        budgetId: 'b1',
        budgetName: 'Test',
        ownerKind: 'connector',
        warningKind: 'ahead_of_plan',
        since: iso(T0),
        summary: 'Ahead of plan',
        usedPct: 45,
        expectedPct: 20,
      },
      {
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );
    expect(okRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeTruthy();
    expect(String(init.body)).not.toContain('rh_');
  });

  it('N6 TOCTOU: default HTTPS path pins validated IP into socket lookup with TLS SNI and rejects 3xx redirects', async () => {
    const capturedOpts: Array<https.RequestOptions> = [];
    const makeFakeHttps = (statusCode: number) =>
      ((opts: https.RequestOptions, cb: (res: EventEmitter & { statusCode?: number; resume: () => void; destroy: () => void }) => void) => {
        capturedOpts.push(opts);
        const req = new EventEmitter() as EventEmitter & {
          write: (chunk: string) => void;
          end: () => void;
          destroy: () => void;
        };
        req.write = () => undefined;
        req.destroy = () => undefined;
        req.end = () => {
          const res = new EventEmitter() as EventEmitter & {
            statusCode?: number;
            resume: () => void;
            destroy: () => void;
          };
          res.statusCode = statusCode;
          res.resume = () => undefined;
          res.destroy = () => undefined;
          cb(res);
        };
        return req as unknown as ReturnType<typeof https.request>;
      }) as unknown as typeof https.request;

    const lookupSpy = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const ok = await dispatchBudgetWebhook(
      'https://hooks.example.com/pinned',
      {
        event: 'budget.warning',
        budgetId: 'b1',
        budgetName: 'Pinned',
        ownerKind: 'connector',
        warningKind: 'ahead_of_plan',
        since: iso(T0),
        summary: 'Pinned delivery',
        usedPct: 50,
        expectedPct: 20,
      },
      {
        lookupImpl: lookupSpy,
        httpsRequestImpl: makeFakeHttps(200),
      },
    );
    expect(ok.ok).toBe(true);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(capturedOpts.length).toBe(1);
    expect(capturedOpts[0].servername).toBe('hooks.example.com');
    expect(capturedOpts[0].rejectUnauthorized).toBe(true);
    expect(typeof capturedOpts[0].lookup).toBe('function');

    // Verify custom socket lookup returns ONLY pinned public IP in both `all: true` and single modes!
    const allLookups = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      capturedOpts[0].lookup!('hooks.example.com', { all: true }, (err, res) => {
        if (err) reject(err);
        else resolve(res as unknown as Array<{ address: string; family: number }>);
      });
    });
    expect(allLookups).toEqual([{ address: '93.184.216.34', family: 4 }]);

    const singleLookup = await new Promise<{ address: string; family?: number }>((resolve, reject) => {
      capturedOpts[0].lookup!('hooks.example.com', {}, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family });
      });
    });
    expect(singleLookup).toEqual({ address: '93.184.216.34', family: 4 });

    // Redirect (302) MUST be rejected cleanly
    const redir = await dispatchBudgetWebhook(
      'https://hooks.example.com/redirect',
      {
        event: 'budget.warning',
        budgetId: 'b1',
        budgetName: 'Pinned',
        ownerKind: 'connector',
        warningKind: 'ahead_of_plan',
        since: iso(T0),
        summary: 'Redirect rejected',
        usedPct: 50,
        expectedPct: 20,
      },
      {
        lookupImpl: lookupSpy,
        httpsRequestImpl: makeFakeHttps(302),
      },
    );
    expect(redir.ok).toBe(false);
    expect(redir.ssrfBlocked).toBe(true);
    expect(redir.errorCode).toBe('WEBHOOK_REDIRECT_REJECTED');
  });

  it('§7 burn chart model generates Plan, Warn, Block, Used, and Group Pool projection coordinates', () => {
    const plan = calculateBurnPlan({
      periodKind: 'weekly',
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
      memberCount: 3,
    });
    expect(plan.burstLimitPct).toBeCloseTo(21.4286, 3);

    const chart = buildBurnChartModel({
      plan,
      periodKind: 'weekly',
      ownerKind: 'group',
      usedPct: 30,
      elapsedPct: 40,
      nowMs: T0,
      groupPool: {
        poolRemainingPts: 170,
        burnRatePerHourPct: 2,
        projectedRunoutAt: iso(T0 + 85 * H),
        earliestRefillResetAt: iso(T0 + 50 * H),
        shortfallHours: -35,
        blockScope: 'ahead_member',
        memberCount: 3,
        members: [],
      },
    });
    expect(chart.planPoints.length).toBeGreaterThan(5);
    expect(chart.warnPoints.length).toBeGreaterThan(5);
    expect(chart.blockPoints.length).toBeGreaterThan(5);
    expect(chart.usedPoint).not.toBeNull();
    expect(chart.poolProjectionPoints).toBeTruthy();
    expect(chart.poolResetMarkerX).not.toBeNull();
  });

  it('plugin.json api.allow complies strictly with Core PluginHostContract rules', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')) as {
      api: { allow: Array<{ path: string; methods: string[]; capability?: string; match?: string }> };
    };
    const CAP_RE = /^[a-z][a-z0-9-]{1,63}$/;
    const PATH_RE = /^\/(?!\/)[a-zA-Z0-9/_-]*$/;
    const seen = new Set<string>();

    const paths = new Set(manifest.api.allow.map((r) => r.path));
    expect(paths.has('/api/groups')).toBe(true);
    expect(paths.has('/api/overrides')).toBe(true);
    expect(paths.has('/api/warnings')).toBe(true);
    expect(paths.has('/api/admin')).toBe(true);

    for (const rule of manifest.api.allow) {
      expect(PATH_RE.test(rule.path)).toBe(true);
      if (rule.path !== '/') expect(rule.path.endsWith('/')).toBe(false);
      expect(rule.capability && CAP_RE.test(rule.capability)).toBe(true);
      if (rule.methods.some((m) => m !== 'GET' && m !== 'HEAD')) {
        expect(rule.capability).not.toBe('view');
      }
      for (const m of rule.methods) {
        const key = `${m}:${rule.path}:${rule.match ?? 'prefix'}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
  });
});
