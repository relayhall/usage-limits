import { describe, expect, it } from 'vitest';
import { BudgetValidationError, normalizeBudgetInput } from '../db/store.js';
import { evaluateBudgetDecision, evaluateGroupBudgetDecision, evaluateQuietHoursWindow } from '../evaluator/evaluateBudget.js';
import { buildBurnChartModel } from '../shared/burnChart.js';
import {
  calculateBurnPlan,
  calendarMonthBoundsInZone,
  computePlanLinesAt,
  integrateWorkingWeight,
  normalizeWorkingDaysWeights,
} from '../shared/calculator.js';
import { BUDGET_TEMPLATES, getBudgetTemplate } from '../shared/templates.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  QuotaObservationPoint,
  TelemetryHourRollupPoint,
} from '../shared/types.js';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const CONN_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const CONN_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const GROUP_ID = 'gggggggg-1111-4111-8111-111111111111'.replace(/g/g, '7');
const HOLD_A = 'dddddddd-1111-4111-8111-111111111111';

const MON_FRI: [number, number, number, number, number, number, number] = [0, 1, 1, 1, 1, 1, 0];

function makeBudget(overrides: Partial<BudgetDefinition> = {}): BudgetDefinition {
  return {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    accountId: ACCOUNT_ID,
    name: 'P4 Test Budget',
    ownerKind: 'connector',
    connectorId: CONN_A,
    groupId: null,
    connectorLabel: 'conn-a',
    provider: 'claude-code',
    providerAccountId: null,
    measureKind: 'provider_quota',
    telemetrySelector: null,
    allowanceAmount: null,
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'weekly',
    monthlyMode: 'rolling_30d',
    customPeriodDays: null,
    anchorAt: '2026-11-16T00:00:00.000Z', // Monday
    timezone: 'UTC',
    workingDaysWeights: null,
    planStartOffsetPct: 0,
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
    quietHoursEnabled: false,
    quietStartMinute: null,
    quietEndMinute: null,
    quietReservePct: null,
    enabled: true,
    currentState: 'on_plan',
    lastEvaluatedAt: null,
    lastObservedAt: null,
    lastUsedPct: null,
    lastUsedAmount: null,
    lastExpectedPct: null,
    lastBurstDeltaPct: null,
    lastResetsAt: null,
    activeHoldId: null,
    activeHoldReasonCode: null,
    heldAtUsedPct: null,
    heldAtUsedAmount: null,
    createdBy: ACCOUNT_ID,
    createdAt: '2026-11-16T00:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
    ...overrides,
  };
}

function quotaObs(
  connectorId: string,
  used: number,
  observedAtMs: number,
  resetsAtMs: number,
  windowId = 'seven_day',
): QuotaObservationPoint {
  return {
    connectorId,
    provider: 'claude-code',
    providerAccountId: 'acct-1',
    windowId,
    used,
    limit: 100,
    unit: 'percent',
    resetsAt: new Date(resetsAtMs).toISOString(),
    observedAt: new Date(observedAtMs).toISOString(),
  };
}

describe('P4 Working-Day Calendars (§4.2, §4.3, C6, N10), planStartOffsetPct, & DST-safe calendar_month', () => {
  it('flatlines expected share across Saturday/Sunday under Mon-Fri [0,1,1,1,1,1,0] and keeps N10 weekday burn on_plan', () => {
    const monAnchor = '2026-11-16T00:00:00.000Z';
    const plan = calculateBurnPlan({
      periodKind: 'weekly',
      workingDaysWeights: MON_FRI,
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
      timezone: 'UTC',
      nowMs: Date.parse('2026-11-18T12:00:00.000Z'),
      anchorAt: monAnchor,
    });

    expect(plan.workingDaysInPeriod).toBe(5);
    expect(plan.workingDaysInPlan).toBe(5);
    expect(plan.plannedDailyBurnPct).toBe(20);
    expect(plan.defaultWarnMarginPts).toBe(20);
    expect(plan.defaultBlockMarginPts).toBe(40);
    expect(plan.burstLimitPct).toBe(10); // (100 / 5) * 0.5

    // Friday 23:59 -> 100% of working week elapsed
    const friEnd = computePlanLinesAt({
      plan,
      periodKind: 'weekly',
      nowMs: Date.parse('2026-11-21T00:00:00.000Z'),
      anchorAt: monAnchor,
      timezone: 'UTC',
    });
    expect(friEnd.expectedPct).toBe(100);

    // Mid-week Wednesday anchored at Wed 00:00 -> Sat & Sun stay flat at 60%!
    const wedAnchor = '2026-11-18T00:00:00.000Z';
    const wedPlan = calculateBurnPlan({
      periodKind: 'weekly',
      workingDaysWeights: MON_FRI,
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
      timezone: 'UTC',
      nowMs: Date.parse('2026-11-21T12:00:00.000Z'),
      anchorAt: wedAnchor,
    });
    const satStart = computePlanLinesAt({
      plan: wedPlan,
      periodKind: 'weekly',
      nowMs: Date.parse('2026-11-21T00:00:00.000Z'),
      anchorAt: wedAnchor,
      timezone: 'UTC',
    });
    const satNoon = computePlanLinesAt({
      plan: wedPlan,
      periodKind: 'weekly',
      nowMs: Date.parse('2026-11-21T12:00:00.000Z'),
      anchorAt: wedAnchor,
      timezone: 'UTC',
    });
    const sunNight = computePlanLinesAt({
      plan: wedPlan,
      periodKind: 'weekly',
      nowMs: Date.parse('2026-11-22T23:59:00.000Z'),
      anchorAt: wedAnchor,
      timezone: 'UTC',
    });
    expect(satStart.expectedPct).toBe(60);
    expect(satNoon.expectedPct).toBe(60);
    expect(sunNight.expectedPct).toBe(60);

    // N10: On Friday 23:45 after 3 weekdays (Wed, Thu, Fri) with 60% used:
    // Mon-Fri calendar -> expected 60%, ahead = 0 -> on_plan!
    // Uniform calendar -> expected 42.86%, warn margin 14.29 -> warning!
    const evalTime = Date.parse('2026-11-20T23:45:00.000Z');
    const resetAt = Date.parse('2026-11-25T00:00:00.000Z');
    const obsSeries = [
      quotaObs(CONN_A, 20, Date.parse('2026-11-18T23:45:00.000Z'), resetAt),
      quotaObs(CONN_A, 40, Date.parse('2026-11-19T23:45:00.000Z'), resetAt),
      quotaObs(CONN_A, 60, evalTime - 60_000, resetAt),
    ];
    const weightedDec = evaluateBudgetDecision({
      budget: makeBudget({ anchorAt: wedAnchor, workingDaysWeights: MON_FRI }),
      observations: obsSeries,
      openHolds: [],
      releaseWindows: [],
      nowMs: evalTime,
    });
    expect(weightedDec.expectedPct).toBeCloseTo(59.7917, 2);
    expect(weightedDec.nextState).toBe('on_plan');
    expect(weightedDec.shouldSetHold).toBe(false);

    const uniformDec = evaluateBudgetDecision({
      budget: makeBudget({ anchorAt: wedAnchor, workingDaysWeights: null }),
      observations: obsSeries,
      openHolds: [],
      releaseWindows: [],
      nowMs: evalTime,
    });
    expect(uniformDec.expectedPct).toBeCloseTo(42.7083, 2);
    expect(uniformDec.nextState).toBe('warning');
  });

  it('supports planStartOffsetPct and scales C6 margins & burst cleanly across working days and groups', () => {
    // 40% already used at start of period; 80% allowance
    const plan = calculateBurnPlan({
      periodKind: 'weekly',
      workingDaysWeights: [0, 2, 2, 2, 2, 2, 0], // scaling-invariant -> normalizes to 5 working days
      planStartOffsetPct: 40,
      allowancePct: 80,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
    });
    expect(plan.workingDaysInPlan).toBe(5);
    expect(plan.plannedDailyBurnPct).toBe(16); // 80 / 5
    expect(plan.defaultWarnMarginPts).toBe(16);
    expect(plan.defaultBlockMarginPts).toBe(32);
    expect(plan.burstLimitPct).toBe(8); // (80 / 5) * 0.5

    const anchor = '2026-11-16T00:00:00.000Z'; // Monday
    const atStart = computePlanLinesAt({
      plan,
      periodKind: 'weekly',
      nowMs: Date.parse(anchor),
      anchorAt: anchor,
    });
    // 80 * (0.40 + 0.60 * 0) = 32%
    expect(atStart.expectedPct).toBe(32);

    const midWed = computePlanLinesAt({
      plan,
      periodKind: 'weekly',
      nowMs: Date.parse('2026-11-18T12:00:00.000Z'), // 2.5 / 5 = 0.5 weighted elapsed
      anchorAt: anchor,
    });
    // 80 * (0.40 + 0.60 * 0.5) = 56%
    expect(midWed.expectedPct).toBe(56);

    // Group C6 burst with workingDaysWeights: (3 * 100 / 5) * 0.5 = 30%
    const grp: BudgetGroup = {
      id: GROUP_ID,
      accountId: ACCOUNT_ID,
      name: 'Mon-Fri Rotation',
      blockScope: 'ahead_member',
      members: [
        { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_A, connectorLabel: 'A', createdAt: anchor },
        { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_B, connectorLabel: 'B', createdAt: anchor },
        { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: 'cccccccc-3333-4333-8333-333333333333', connectorLabel: 'C', createdAt: anchor },
      ],
      createdBy: ACCOUNT_ID,
      createdAt: anchor,
      updatedAt: anchor,
    };
    const t0 = Date.parse('2026-11-18T14:00:00.000Z');
    const resetAt = t0 + 18 * 3_600_000; // isolates C6 burst check from 106h runway shortfall
    const grpDec = evaluateGroupBudgetDecision({
      budget: makeBudget({
        ownerKind: 'group',
        connectorId: null,
        groupId: GROUP_ID,
        workingDaysWeights: MON_FRI,
      }),
      group: grp,
      observations: [
        quotaObs(CONN_A, 10, t0 - 120 * 60_000, resetAt),
        quotaObs(CONN_A, 35, t0 - 2 * 60_000, resetAt), // +25% burst -> > 21.4% uniform, <= 30% Mon-Fri!
        quotaObs(CONN_B, 5, t0 - 2 * 60_000, resetAt),
        quotaObs('cccccccc-3333-4333-8333-333333333333', 5, t0 - 2 * 60_000, resetAt),
      ],
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: t0,
    });
    expect(grpDec.burstLimitPct).toBe(30);
    expect(grpDec.nextState).toBe('on_plan');
    expect(grpDec.setHoldConnectorIds).toEqual([]);

    const grpUniformDec = evaluateGroupBudgetDecision({
      budget: makeBudget({
        ownerKind: 'group',
        connectorId: null,
        groupId: GROUP_ID,
        workingDaysWeights: null,
      }),
      group: grp,
      observations: [
        quotaObs(CONN_A, 10, t0 - 120 * 60_000, resetAt),
        quotaObs(CONN_A, 35, t0 - 2 * 60_000, resetAt),
        quotaObs(CONN_B, 5, t0 - 2 * 60_000, resetAt),
        quotaObs('cccccccc-3333-4333-8333-333333333333', 5, t0 - 2 * 60_000, resetAt),
      ],
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: t0,
    });
    expect(grpUniformDec.nextState).toBe('blocked');
    expect(grpUniformDec.holdReasonCode).toBe('budget-group-burst');
    expect(grpUniformDec.setHoldConnectorIds).toEqual([CONN_A]);
  });

  it('computes DST-safe calendar_month boundaries in budget.timezone across fall-back, spring-forward, and leap February', () => {
    // November 2026 in America/New_York: Nov 1 starts EDT (UTC-4 = 04:00Z), Dec 1 starts EST (UTC-5 = 05:00Z) => 721h, 30 days
    const novNy = calendarMonthBoundsInZone(Date.parse('2026-11-15T12:00:00.000Z'), 'America/New_York');
    expect(new Date(novNy.periodStartMs).toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(new Date(novNy.periodEndMs).toISOString()).toBe('2026-12-01T05:00:00.000Z');
    expect(novNy.calendarDays).toBe(30);
    expect((novNy.periodEndMs - novNy.periodStartMs) / 3_600_000).toBe(721);

    // Nov 2026 Mon-Fri integration across 25h fall-back Sunday = exact 21 working days!
    const normMonFri = normalizeWorkingDaysWeights(MON_FRI)!;
    expect(integrateWorkingWeight(novNy.periodStartMs, novNy.periodEndMs, normMonFri, 'America/New_York')).toBe(21);

    // March 2026 in America/New_York: Mar 1 (EST UTC-5 = 05:00Z) -> Apr 1 (EDT UTC-4 = 04:00Z) => 743h, 31 days
    const marNy = calendarMonthBoundsInZone(Date.parse('2026-03-15T12:00:00.000Z'), 'America/New_York');
    expect(new Date(marNy.periodStartMs).toISOString()).toBe('2026-03-01T05:00:00.000Z');
    expect(new Date(marNy.periodEndMs).toISOString()).toBe('2026-04-01T04:00:00.000Z');
    expect(marNy.calendarDays).toBe(31);
    expect((marNy.periodEndMs - marNy.periodStartMs) / 3_600_000).toBe(743);

    // Leap Feb 2024 vs non-leap Feb 2026
    expect(calendarMonthBoundsInZone(Date.parse('2024-02-10T12:00:00.000Z'), 'UTC').calendarDays).toBe(29);
    expect(calendarMonthBoundsInZone(Date.parse('2026-02-10T12:00:00.000Z'), 'UTC').calendarDays).toBe(28);

    // End-to-end computePlanLinesAt without explicit bounds must honor calendar_month (not rolling_30d)
    const novPlan = calculateBurnPlan({
      periodKind: 'monthly',
      monthlyMode: 'calendar_month',
      workingDaysWeights: MON_FRI,
      timezone: 'America/New_York',
      nowMs: Date.parse('2026-11-15T12:00:00.000Z'),
      burnPlanMode: 'target_days',
      targetDays: 30,
    });
    const novLines = computePlanLinesAt({
      plan: novPlan,
      periodKind: 'monthly',
      monthlyMode: 'calendar_month',
      workingDaysWeights: MON_FRI,
      timezone: 'America/New_York',
      nowMs: Date.parse('2026-11-15T12:00:00.000Z'),
    });
    expect(new Date(novLines.periodStartMs!).toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(new Date(novLines.periodEndMs!).toISOString()).toBe('2026-12-01T05:00:00.000Z');
    // Nov 1 (Sun) .. Nov 15 (Sun): 10 full Mon-Fri working days (Nov 2..6, Nov 9..13) out of 21 = 10/21 * 100
    expect(novLines.expectedPct).toBeCloseTo((10 / 21) * 100, 3);
  });

  it('wires workingDaysWeights & monthlyMode into Monthly plan template and renders step/plateau SVG burn chart', () => {
    const tpl = getBudgetTemplate('monthly-plan-mon-fri')!;
    expect(tpl).toBeTruthy();
    expect(tpl.workingDaysWeights).toEqual([0, 1, 1, 1, 1, 1, 0]);
    expect(tpl.monthlyMode).toBe('rolling_30d');
    expect(BUDGET_TEMPLATES).toHaveLength(3);

    const plan = calculateBurnPlan({
      periodKind: 'weekly',
      workingDaysWeights: MON_FRI,
      planStartOffsetPct: 10,
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
      timezone: 'UTC',
      nowMs: Date.parse('2026-11-18T12:00:00.000Z'),
      anchorAt: '2026-11-16T00:00:00.000Z',
    });
    const chart = buildBurnChartModel({
      plan,
      periodKind: 'weekly',
      anchorAt: '2026-11-16T00:00:00.000Z',
      nowMs: Date.parse('2026-11-18T12:00:00.000Z'),
      timezone: 'UTC',
    });
    const pts = chart.planPoints.split(' ').map((pair) => pair.split(',').map(Number));
    // Mon..Fri then Sat(00:00)..Sun(00:00)..Mon(00:00) share identical y coordinate at 100% plateau!
    expect(pts.length).toBeGreaterThanOrEqual(8);
    const satY = pts[pts.length - 3][1];
    const sunY = pts[pts.length - 2][1];
    const endY = pts[pts.length - 1][1];
    expect(satY).toBe(sunY);
    expect(sunY).toBe(endY);
    // Start point reflects 10% offset (strictly higher than y=134 bottom axis)
    expect(pts[0][1]).toBeLessThan(134);
  });

  it('validates workingDaysWeights, planStartOffsetPct, monthlyMode, quietHours, and agentsOnly strictly in store.ts', () => {
    const base = { name: 'Valid', connectorId: CONN_A, provider: 'claude-code' as const };
    expect(() => normalizeBudgetInput({ ...base, workingDaysWeights: [1, 1, 1] })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, workingDaysWeights: [0, 1, -1, 1, 1, 1, 0] })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, workingDaysWeights: [0, Number.NaN, 1, 1, 1, 1, 0] })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, workingDaysWeights: [0, Number.POSITIVE_INFINITY, 1, 1, 1, 1, 0] })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, workingDaysWeights: [0, 0, 0, 0, 0, 0, 0] })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, planStartOffsetPct: -0.1 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, planStartOffsetPct: 100 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, monthlyMode: 'yearly' as never })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, quietHoursEnabled: true })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, quietHoursEnabled: true, quietStartMinute: 1320, quietEndMinute: 1320 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, quietHoursEnabled: true, quietStartMinute: 1440, quietEndMinute: 420 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, quietHoursEnabled: true, quietStartMinute: 1320, quietEndMinute: 420, quietReservePct: 0 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, quietHoursEnabled: true, quietStartMinute: 1320, quietEndMinute: 420, quietReservePct: 100 })).toThrowError(BudgetValidationError);
    expect(() => normalizeBudgetInput({ ...base, agentsOnly: 'yes' as never })).toThrowError(BudgetValidationError);

    const defaulted = normalizeBudgetInput({
      ...base,
      quietHoursEnabled: true,
      quietStartMinute: 1320,
      quietEndMinute: 420,
    });
    expect(defaulted.quietReservePct).toBe(10);
  });
});

describe('P4 Quiet Hours + Reserve (§4.2, §6.5) — Overnight Wrap, Boundaries, <30m Span, C9, Telemetry & Groups', () => {
  const quietBudget = (overrides: Partial<BudgetDefinition> = {}) =>
    makeBudget({
      periodKind: 'weekly',
      timezone: 'America/New_York',
      quietHoursEnabled: true,
      quietStartMinute: 22 * 60, // 22:00 -> 1320
      quietEndMinute: 7 * 60, // 07:00 -> 420
      quietReservePct: 10,
      pacePercent: 100,
      targetDays: 7,
      anchorAt: '2026-11-16T05:00:00.000Z', // Mon 00:00 EST
      ...overrides,
    });

  it('detects overnight wrap [22:00, 07:00) in budget.timezone including DST transitions and exact boundary exclusion', () => {
    const b = quietBudget();
    // 2026-11-18 21:59:59 EST = 2026-11-19T02:59:59Z -> outside
    expect(evaluateQuietHoursWindow(b, Date.parse('2026-11-19T02:59:59.000Z')).inWindow).toBe(false);
    // 2026-11-18 22:00:00 EST = 2026-11-19T03:00:00Z -> inside, 9h remaining until 07:00 EST
    const atStart = evaluateQuietHoursWindow(b, Date.parse('2026-11-19T03:00:00.000Z'));
    expect(atStart.inWindow).toBe(true);
    expect(atStart.hoursRemainingUntilQuietEnd).toBeCloseTo(9, 4);
    // 2026-11-19 06:59:00 EST = 2026-11-19T11:59:00Z -> inside
    expect(evaluateQuietHoursWindow(b, Date.parse('2026-11-19T11:59:00.000Z')).inWindow).toBe(true);
    // 2026-11-19 07:00:00 EST = 2026-11-19T12:00:00Z -> outside
    expect(evaluateQuietHoursWindow(b, Date.parse('2026-11-19T12:00:00.000Z')).inWindow).toBe(false);

    // DST fall-back night (2026-10-31 23:00 EDT = 2026-11-01T03:00:00Z -> 2026-11-01 07:00 EST = 12:00Z = 9h!)
    const dstFall = evaluateQuietHoursWindow(b, Date.parse('2026-11-01T03:00:00.000Z'));
    expect(dstFall.inWindow).toBe(true);
    expect(dstFall.hoursRemainingUntilQuietEnd).toBeCloseTo(9, 4);

    // DST spring-forward night (2026-03-07 23:00 EST = 2026-03-08T04:00:00Z -> 2026-03-08 07:00 EDT = 11:00Z = 7h!)
    const dstSpring = evaluateQuietHoursWindow(b, Date.parse('2026-03-08T04:00:00.000Z'));
    expect(dstSpring.inWindow).toBe(true);
    expect(dstSpring.hoursRemainingUntilQuietEnd).toBeCloseTo(7, 4);
  });

  it('triggers quiet_hours_reserve inside window when projected > (effectiveAllowance - reserve), and skips outside / <30m / disabled / C9', () => {
    const resetAt = Date.parse('2026-11-23T05:00:00.000Z');
    // 2026-11-19 02:00 EST = 2026-11-19T07:00:00Z (5h remaining until 07:00 EST)
    // Note: expected ~ 3.08*14.3 = 44%, blockLine ~ 72.6%, burstLimit = 7.14%
    // We use 2.2%/h over 3h (6.6% in 3h < 7.14% burst!) starting from 73.4% -> used = 80%? Wait: 80 > 72.6 blockLine.
    // Instead set allowancePct=100, blockMarginPts=40 -> blockLine=84%, and at used=60%, 2.3%/h => 6.9% in 3h (<7.14% burst):
    // projected = 60 + 2.3 * 14? Let's test at 23:00 EST (8h remaining): 72 + 2.3*8 = 90.4% > 90%!
    const now23Est = Date.parse('2026-11-19T04:00:00.000Z'); // 23:00 EST (8h until 07:00 EST)
    const b = quietBudget({
      warnMarginPts: 35,
      blockMarginPts: 60, // keep margin block high so only quiet hours decides
    });
    const seriesTrigger = [
      quotaObs(CONN_A, 65.1, now23Est - 180 * 60_000, resetAt),
      quotaObs(CONN_A, 72.0, now23Est - 2 * 60_000, resetAt), // +6.9% in 178m (<7.14% burst!) => ~2.326%/h => 72 + 18.61 = 90.61% > 90%
    ];
    const hit = evaluateBudgetDecision({
      budget: b,
      observations: seriesTrigger,
      openHolds: [],
      releaseWindows: [],
      nowMs: now23Est,
    });
    expect(hit.nextState).toBe('blocked');
    expect(hit.shouldSetHold).toBe(true);
    expect(hit.holdReasonCode).toBe('quiet_hours_reserve');

    // Same readings at 21:55 EST (outside window) -> does NOT trigger hold
    const now2155Est = Date.parse('2026-11-19T02:55:00.000Z');
    const outsideSeries = [
      quotaObs(CONN_A, 65.1, now2155Est - 180 * 60_000, resetAt),
      quotaObs(CONN_A, 72.0, now2155Est - 2 * 60_000, resetAt),
    ];
    const outsideDec = evaluateBudgetDecision({
      budget: b,
      observations: outsideSeries,
      openHolds: [],
      releaseWindows: [],
      nowMs: now2155Est,
    });
    expect(outsideDec.shouldSetHold).toBe(false);
    expect(outsideDec.nextState).not.toBe('blocked');

    // Disabled by default -> NEVER triggers hold
    const disabledDec = evaluateBudgetDecision({
      budget: quietBudget({ quietHoursEnabled: false, warnMarginPts: 35, blockMarginPts: 60 }),
      observations: seriesTrigger,
      openHolds: [],
      releaseWindows: [],
      nowMs: now23Est,
    });
    expect(disabledDec.shouldSetHold).toBe(false);

    // < 30 min span inside window -> NEVER triggers hold
    const shortSpanDec = evaluateBudgetDecision({
      budget: b,
      observations: [
        quotaObs(CONN_A, 68, now23Est - 20 * 60_000, resetAt),
        quotaObs(CONN_A, 72, now23Est - 2 * 60_000, resetAt), // 18m span < 30m
      ],
      openHolds: [],
      releaseWindows: [],
      nowMs: now23Est,
    });
    expect(shortSpanDec.shouldSetHold).toBe(false);

    // C9 coreReadDegraded: NEVER opens or clears hold
    const degradedDec = evaluateBudgetDecision({
      budget: b,
      observations: seriesTrigger,
      openHolds: [],
      releaseWindows: [],
      nowMs: now23Est,
      coreReadDegraded: true,
    });
    expect(degradedDec.shouldSetHold).toBe(false);
    expect(degradedDec.coreReadDegraded).toBe(true);

    // Telemetry quiet hours reserve
    const telBudget = makeBudget({
      measureKind: 'telemetry_tokens',
      telemetrySelector: { tokenKind: 'total' },
      allowanceAmount: 1_000_000,
      windowSelector: { mode: 'telemetry' },
      periodKind: 'daily',
      targetDays: 1,
      anchorAt: '2026-11-18T05:00:00.000Z',
      timezone: 'America/New_York',
      burstEnabled: false,
      warnMarginPts: 80,
      blockMarginPts: 95,
      quietHoursEnabled: true,
      quietStartMinute: 1320,
      quietEndMinute: 420,
      quietReservePct: 10,
    });
    const telHours: TelemetryHourRollupPoint[] = [
      { connectorId: CONN_A, hour: '2026-11-19T01:00:00.000Z', events: 5, requests: 5, inputTokens: 20_000, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, toolTokens: 0, totalTokens: 20_000 },
      { connectorId: CONN_A, hour: '2026-11-19T02:00:00.000Z', events: 5, requests: 5, inputTokens: 30_000, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, toolTokens: 0, totalTokens: 30_000 },
      { connectorId: CONN_A, hour: '2026-11-19T03:00:00.000Z', events: 5, requests: 5, inputTokens: 700_000, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, toolTokens: 0, totalTokens: 700_000 },
    ];
    const telHit = evaluateBudgetDecision({
      budget: telBudget,
      observations: [],
      telemetryHours: telHours,
      openHolds: [],
      releaseWindows: [],
      nowMs: now23Est,
      readingsAsOfMs: now23Est,
    });
    expect(telHit.nextState).toBe('blocked');
    expect(telHit.holdReasonCode).toBe('quiet_hours_reserve');

    // Group quiet hours under ahead_member vs whole_group
    const grp: BudgetGroup = {
      id: GROUP_ID,
      accountId: ACCOUNT_ID,
      name: 'Quiet Group',
      blockScope: 'ahead_member',
      members: [
        { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_A, connectorLabel: 'A', createdAt: '2026-11-16T00:00:00.000Z' },
        { groupId: GROUP_ID, accountId: ACCOUNT_ID, connectorId: CONN_B, connectorLabel: 'B', createdAt: '2026-11-16T00:00:00.000Z' },
      ],
      createdBy: ACCOUNT_ID,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    };
    const farReset = now23Est + 10 * 3_600_000; // refill at 09:00 EST so runway stays healthy while quiet reserve triggers before 07:00
    const grpAhead = evaluateGroupBudgetDecision({
      budget: quietBudget({ ownerKind: 'group', connectorId: null, groupId: GROUP_ID, burstEnabled: false }),
      group: grp,
      observations: [
        quotaObs(CONN_A, 65, now23Est - 180 * 60_000, farReset),
        quotaObs(CONN_A, 74, now23Est - 2 * 60_000, farReset), // projected 74 + 3*8 = 98% > 90%
        quotaObs(CONN_B, 5, now23Est - 180 * 60_000, farReset),
        quotaObs(CONN_B, 5, now23Est - 2 * 60_000, farReset),
      ],
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: now23Est,
    });
    expect(grpAhead.nextState).toBe('blocked');
    expect(grpAhead.holdReasonCode).toBe('quiet_hours_reserve');
    expect(grpAhead.setHoldConnectorIds).toEqual([CONN_A]);

    const grpWhole = evaluateGroupBudgetDecision({
      budget: quietBudget({ ownerKind: 'group', connectorId: null, groupId: GROUP_ID, burstEnabled: false }),
      group: { ...grp, blockScope: 'whole_group' },
      observations: [
        quotaObs(CONN_A, 70, now23Est - 180 * 60_000, farReset),
        quotaObs(CONN_A, 76, now23Est - 2 * 60_000, farReset),
        quotaObs(CONN_B, 70, now23Est - 180 * 60_000, farReset),
        quotaObs(CONN_B, 76, now23Est - 2 * 60_000, farReset),
      ],
      openHolds: [],
      releaseWindows: [],
      memberHolds: [],
      nowMs: now23Est,
    });
    expect(grpWhole.nextState).toBe('blocked');
    expect(grpWhole.holdReasonCode).toBe('quiet_hours_reserve');
    expect(grpWhole.setHoldConnectorIds).toEqual([CONN_A, CONN_B]);
  });
});
