import { describe, expect, it } from 'vitest';
import { parseStrictNonNegativeAmount, parseTelemetryRollups } from '../core/coreHoldsClient.js';
import { BudgetValidationError, normalizeBudgetInput } from '../db/store.js';
import {
  bucketWeightInRange,
  computeTelemetryBurst,
  evaluateBudgetDecision,
} from '../evaluator/evaluateBudget.js';
import { BUDGET_TEMPLATES, getBudgetTemplate } from '../shared/templates.js';
import type {
  BudgetDefinition,
  TelemetryCostRollupPoint,
  TelemetryHourRollupPoint,
  TokenKind,
} from '../shared/types.js';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const CONN_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const HOLD_ID = 'dddddddd-4444-4444-8444-444444444444';

function makeTelemetryBudget(overrides: Partial<BudgetDefinition> = {}): BudgetDefinition {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    accountId: ACCOUNT_ID,
    name: 'Automation daily token cap',
    connectorId: CONN_ID,
    connectorLabel: 'langgraph-worker',
    provider: 'custom',
    providerAccountId: null,
    measureKind: 'telemetry_tokens',
    telemetrySelector: { tokenKind: 'total' },
    allowanceAmount: 1_000_000,
    windowSelector: { mode: 'telemetry' },
    periodKind: 'daily',
    customPeriodDays: null,
    anchorAt: '2026-11-19T00:00:00.000Z',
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
    lastUsedAmount: null,
    lastExpectedPct: null,
    lastBurstDeltaPct: null,
    lastResetsAt: null,
    activeHoldId: null,
    activeHoldReasonCode: null,
    heldAtUsedPct: null,
    heldAtUsedAmount: null,
    createdBy: ACCOUNT_ID,
    createdAt: '2026-11-19T00:00:00.000Z',
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...overrides,
  };
}

describe('P3 Core Rollup Parsing & Strict String Money Guard', () => {
  it('parses string cost.amount strictly and rejects NaN, negative, or malformed values', () => {
    expect(parseStrictNonNegativeAmount('0')).toBe(0);
    expect(parseStrictNonNegativeAmount('0.75')).toBe(0.75);
    expect(parseStrictNonNegativeAmount(' 1234.5678 ')).toBe(1234.5678);
    expect(parseStrictNonNegativeAmount('1e-4')).toBe(0.0001);
    expect(parseStrictNonNegativeAmount(42.5)).toBe(42.5);

    for (const bad of [
      'NaN',
      'Infinity',
      '-Infinity',
      '-0.01',
      '-5',
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      '   ',
      '12abc',
      '0x10',
      null,
      undefined,
      {},
      [],
    ]) {
      expect(parseStrictNonNegativeAmount(bad)).toBeNull();
    }

    const rollups = parseTelemetryRollups({
      from: '2026-11-19T00:00:00.000Z',
      to: '2026-11-19T12:00:00.000Z',
      clock: 'observed_at',
      truncated: false,
      hours: [
        {
          connectorId: CONN_ID.toUpperCase(),
          hour: '2026-11-19T10:00:00.000Z',
          events: 10,
          requests: 4,
          inputTokens: 1000,
          outputTokens: 500,
          cachedReadTokens: 200,
          cachedWriteTokens: 50,
          reasoningTokens: 300,
          toolTokens: 120,
          totalTokens: 1500,
        },
        {
          connectorId: CONN_ID,
          hour: '2026-11-19T11:00:00.000Z',
          events: -1, // invalid negative count
          requests: 1,
          inputTokens: 10,
          outputTokens: 10,
        },
      ],
      cost: [
        {
          connectorId: CONN_ID,
          hour: '2026-11-19T10:00:00.000Z',
          currency: 'usd',
          basis: 'estimated',
          amount: '1.25',
          events: 4,
        },
        {
          connectorId: CONN_ID,
          hour: '2026-11-19T10:00:00.000Z',
          currency: 'USD',
          basis: 'estimated',
          amount: '-99.00',
          events: 1,
        },
        {
          connectorId: CONN_ID,
          hour: '2026-11-19T10:00:00.000Z',
          currency: 'USD',
          basis: 'estimated',
          amount: 'NaN',
          events: 1,
        },
      ],
    });

    expect(rollups.hours).toHaveLength(1);
    expect(rollups.hours[0]).toMatchObject({
      connectorId: CONN_ID,
      requests: 4,
      inputTokens: 1000,
      outputTokens: 500,
      cachedReadTokens: 200,
      cachedWriteTokens: 50,
      reasoningTokens: 300,
      toolTokens: 120,
      totalTokens: 1500,
    });
    expect(rollups.cost).toHaveLength(1);
    expect(rollups.cost[0]).toMatchObject({
      connectorId: CONN_ID,
      currency: 'USD',
      amount: 1.25,
    });
    expect(rollups.rejectedCostRows).toBe(2);
  });
});

describe('P3 Validation, Token Kind Selector, Single-Currency Isolation & Evaluation', () => {
  const NOW = Date.parse('2026-11-19T12:00:00.000Z');

  it('rejects missing or non-positive allowanceAmount and invalid currency with BudgetValidationError', () => {
    expect(() =>
      normalizeBudgetInput({
        name: 'Missing allowance',
        connectorId: CONN_ID,
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        periodKind: 'daily',
      }),
    ).toThrowError(BudgetValidationError);

    expect(() =>
      normalizeBudgetInput({
        name: 'Zero allowance',
        connectorId: CONN_ID,
        provider: 'custom',
        measureKind: 'telemetry_requests',
        allowanceAmount: 0,
        periodKind: 'daily',
      }),
    ).toThrowError(BudgetValidationError);

    expect(() =>
      normalizeBudgetInput({
        name: 'Negative allowance',
        connectorId: CONN_ID,
        provider: 'custom',
        measureKind: 'telemetry_cost',
        telemetrySelector: { currency: 'USD' },
        allowanceAmount: -10,
        periodKind: 'daily',
      }),
    ).toThrowError(BudgetValidationError);

    expect(() =>
      normalizeBudgetInput({
        name: 'Bad currency',
        connectorId: CONN_ID,
        provider: 'custom',
        measureKind: 'telemetry_cost',
        telemetrySelector: { currency: 'US' },
        allowanceAmount: 50,
        periodKind: 'daily',
      }),
    ).toThrowError(BudgetValidationError);

    expect(() =>
      normalizeBudgetInput({
        name: 'Bad period',
        connectorId: CONN_ID,
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        allowanceAmount: 1000,
        periodKind: 'provider_reset',
      }),
    ).toThrowError(BudgetValidationError);

    const validCost = normalizeBudgetInput({
      name: 'Euro cap',
      connectorId: CONN_ID,
      provider: 'custom',
      measureKind: 'telemetry_cost',
      telemetrySelector: { currency: 'eur' },
      allowanceAmount: 25,
      periodKind: 'weekly',
    });
    expect(validCost.telemetrySelector).toEqual({ currency: 'EUR' });
    expect(validCost.allowanceAmount).toBe(25);
  });

  it('evaluates all 7 tokenKind branches independently without collapsing to totalTokens', () => {
    const hourRow: TelemetryHourRollupPoint = {
      connectorId: CONN_ID,
      hour: '2026-11-19T10:00:00.000Z',
      events: 50,
      requests: 17,
      inputTokens: 101,
      outputTokens: 202,
      cachedReadTokens: 404,
      cachedWriteTokens: 505,
      reasoningTokens: 606,
      toolTokens: 707,
      totalTokens: 303,
    };
    const expected: Record<TokenKind, number> = {
      total: 303,
      input: 101,
      output: 202,
      cached_read: 404,
      cached_write: 505,
      reasoning: 606,
      tool: 707,
    };

    for (const [kind, want] of Object.entries(expected) as Array<[TokenKind, number]>) {
      const budget = makeTelemetryBudget({
        measureKind: 'telemetry_tokens',
        telemetrySelector: { tokenKind: kind },
        allowanceAmount: 10_000,
      });
      const decision = evaluateBudgetDecision({
        budget,
        observations: [],
        telemetryHours: [hourRow],
        openHolds: [],
        releaseWindows: [],
        nowMs: NOW,
      });
      expect(decision.usedAmount).toBe(want);
      expect(decision.usedPct).toBeCloseTo((want / 10_000) * 100, 4);
      expect(decision.nextState).toBe('on_plan');
    }

    const reqBudget = makeTelemetryBudget({
      measureKind: 'telemetry_requests',
      telemetrySelector: {},
      allowanceAmount: 100,
    });
    const reqDecision = evaluateBudgetDecision({
      budget: reqBudget,
      observations: [],
      telemetryHours: [hourRow],
      openHolds: [],
      releaseWindows: [],
      nowMs: NOW,
    });
    expect(reqDecision.usedAmount).toBe(17);
    expect(reqDecision.usedPct).toBe(17);
  });

  it('enforces single-currency isolation (§4.2) and records ignoredOtherCurrencies without adding them', () => {
    const costRows: TelemetryCostRollupPoint[] = [
      { connectorId: CONN_ID, hour: '2026-11-19T08:00:00.000Z', currency: 'USD', basis: 'estimated', amount: 1.5, events: 2 },
      { connectorId: CONN_ID, hour: '2026-11-19T09:00:00.000Z', currency: 'USD', basis: 'estimated', amount: 2.25, events: 3 },
      { connectorId: CONN_ID, hour: '2026-11-19T09:00:00.000Z', currency: 'EUR', basis: 'estimated', amount: 80.0, events: 5 },
      { connectorId: CONN_ID, hour: '2026-11-19T10:00:00.000Z', currency: 'GBP', basis: 'estimated', amount: 40.0, events: 2 },
      { connectorId: CONN_ID, hour: '2026-11-19T10:00:00.000Z', currency: null, basis: 'estimated', amount: 12.0, events: 1 },
    ];
    const usdBudget = makeTelemetryBudget({
      measureKind: 'telemetry_cost',
      telemetrySelector: { currency: 'USD' },
      allowanceAmount: 10,
      periodKind: 'daily',
    });

    const decision = evaluateBudgetDecision({
      budget: usdBudget,
      observations: [],
      telemetryCost: costRows,
      openHolds: [],
      releaseWindows: [],
      nowMs: NOW,
    });

    expect(decision.usedAmount).toBe(3.75);
    expect(decision.usedPct).toBe(37.5);
    expect(decision.shouldSetHold).toBe(false);
    expect(decision.nextState).toBe('on_plan');
    expect(decision.details?.ignoredOtherCurrencies).toEqual(['EUR', 'GBP', 'UNKNOWN']);
    expect(decision.details?.ignoredOtherCurrencyTotals).toEqual({ EUR: 80, GBP: 40, UNKNOWN: 12 });
  });

  it('handles partial/bucket boundaries in [periodStartMs, nowMs] and 3h burst with >= 30 min span', () => {
    // Straddling bucket: [08:00, 09:00) across periodStart 08:30 -> 50% when completed
    expect(
      bucketWeightInRange(
        Date.parse('2026-11-19T08:00:00.000Z'),
        Date.parse('2026-11-19T08:30:00.000Z'),
        Date.parse('2026-11-19T10:00:00.000Z'),
      ),
    ).toBeCloseTo(0.5, 6);
    // Bucket ending at rangeStart -> 0
    expect(
      bucketWeightInRange(
        Date.parse('2026-11-19T07:00:00.000Z'),
        Date.parse('2026-11-19T08:00:00.000Z'),
        Date.parse('2026-11-19T10:00:00.000Z'),
      ),
    ).toBe(0);
    // Future bucket > nowMs -> 0
    expect(
      bucketWeightInRange(
        Date.parse('2026-11-19T11:00:00.000Z'),
        Date.parse('2026-11-19T08:00:00.000Z'),
        Date.parse('2026-11-19T10:00:00.000Z'),
      ),
    ).toBe(0);

    // 2-day plan (pace 100% on 2-day period -> 50% daily burn -> 25% 3h burst block)
    const twoDayBudget = makeTelemetryBudget({
      periodKind: 'custom_days',
      customPeriodDays: 2,
      targetDays: 2,
      allowanceAmount: 1_000_000,
    });
    const hours: TelemetryHourRollupPoint[] = [
      {
        connectorId: CONN_ID,
        hour: '2026-11-19T07:00:00.000Z', // > 3h before 12:00Z -> must NOT count in burst
        events: 10,
        requests: 10,
        inputTokens: 200_000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 200_000,
      },
      {
        connectorId: CONN_ID,
        hour: '2026-11-19T10:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 150_000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 150_000,
      },
      {
        connectorId: CONN_ID,
        hour: '2026-11-19T11:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 150_000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 150_000,
      },
    ];

    // At 12:00Z: 300k in [09:00, 12:00] = 30% > 25% burst threshold (span 2h >= 30m) -> blocked!
    const burstHit = evaluateBudgetDecision({
      budget: twoDayBudget,
      observations: [],
      telemetryHours: hours,
      openHolds: [],
      releaseWindows: [],
      nowMs: NOW,
    });
    expect(burstHit.burstDeltaAmount).toBe(300_000);
    expect(burstHit.burstLimitPct).toBe(25);
    expect(burstHit.shouldSetHold).toBe(true);
    expect(burstHit.holdReasonCode).toBe('budget-burst');

    // < 30 min span inside single active bucket [14:00, 14:15] does NOT fire burst
    const shortBurst = computeTelemetryBurst(
      [
        {
          connectorId: CONN_ID,
          hour: '2026-11-19T14:00:00.000Z',
          events: 1,
          requests: 1,
          inputTokens: 600_000,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          toolTokens: 0,
          totalTokens: 600_000,
        },
      ],
      (h) => h.totalTokens,
      1_000_000,
      Date.parse('2026-11-19T11:15:00.000Z'),
      Date.parse('2026-11-19T14:15:00.000Z'),
    );
    expect(shortBurst.sufficientSpan).toBe(false);
    expect(shortBurst.spanMs).toBe(15 * 60_000);
  });

  it('supports releaseWindows extraAmount and extraShare (%): allowanceAmount + extraAmount', () => {
    const heldAt600k = makeTelemetryBudget({
      allowanceAmount: 1_000_000,
      heldAtUsedAmount: 600_000,
      heldAtUsedPct: 60,
    });
    const hours: TelemetryHourRollupPoint[] = [
      {
        connectorId: CONN_ID,
        hour: '2026-11-19T10:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 750_000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 750_000,
      },
    ];
    const releaseWithAmount = [
      {
        holdId: HOLD_ID,
        connectorId: CONN_ID,
        releasedAt: '2026-11-19T10:30:00.000Z',
        extraShare: null,
        extraAmount: 500_000,
        until: '2026-11-20T10:30:00.000Z',
        active: true,
      },
    ];

    const withinExtra = evaluateBudgetDecision({
      budget: heldAt600k,
      observations: [],
      telemetryHours: hours,
      openHolds: [],
      releaseWindows: releaseWithAmount,
      nowMs: NOW,
    });
    // Effective allowance = 1,000,000 + 500,000 = 1,500,000; 750k / 1.5M = 50%
    expect(withinExtra.allowanceAmount).toBe(1_500_000);
    expect(withinExtra.usedPct).toBe(50);
    expect(withinExtra.shouldSetHold).toBe(false);

    // Crossing beyond heldAtUsedAmount (600k) + extraAmount (500k) = 1,100,000 -> newCrossing=true!
    const crossedHours: TelemetryHourRollupPoint[] = [
      { ...hours[0], inputTokens: 1_200_000, totalTokens: 1_200_000 },
    ];
    const crossed = evaluateBudgetDecision({
      budget: heldAt600k,
      observations: [],
      telemetryHours: crossedHours,
      openHolds: [],
      releaseWindows: releaseWithAmount,
      nowMs: NOW,
    });
    expect(crossed.allowanceAmount).toBe(1_500_000);
    expect(crossed.usedPct).toBe(80);
    expect(crossed.shouldSetHold).toBe(true);
    expect(crossed.newCrossing).toBe(true);

    // extraShare (%) also scales allowanceAmount cleanly: +25% of 1M = 1.25M
    const shareOnly = evaluateBudgetDecision({
      budget: makeTelemetryBudget({ allowanceAmount: 1_000_000 }),
      observations: [],
      telemetryHours: [{ ...hours[0], inputTokens: 500_000, totalTokens: 500_000 }],
      openHolds: [],
      releaseWindows: [
        {
          holdId: HOLD_ID,
          connectorId: CONN_ID,
          releasedAt: '2026-11-19T10:30:00.000Z',
          extraShare: 25,
          extraAmount: null,
          until: '2026-11-20T10:30:00.000Z',
          active: true,
        },
      ],
      nowMs: NOW,
    });
    expect(shareOnly.allowanceAmount).toBe(1_250_000);
    expect(shareOnly.usedPct).toBe(40);
  });

  it('evaluates zero-spend as on_plan when Core readings succeeds (!coreReadDegraded) and enforces C9 when degraded', () => {
    const freshZero = makeTelemetryBudget({ currentState: 'not_measured' });
    const okZero = evaluateBudgetDecision({
      budget: freshZero,
      observations: [],
      telemetryHours: [],
      telemetryCost: [],
      openHolds: [],
      releaseWindows: [],
      nowMs: NOW,
      coreReadDegraded: false,
      readingsAsOfMs: NOW,
    });
    expect(okZero.nextState).toBe('on_plan');
    expect(okZero.usedAmount).toBe(0);
    expect(okZero.usedPct).toBe(0);
    expect(okZero.stale).toBe(false);

    // Held budget from yesterday: on healthy Core read at new day -> clears hold to on_plan
    const yesterdayHeld = makeTelemetryBudget({
      currentState: 'blocked',
      activeHoldId: HOLD_ID,
      activeHoldReasonCode: 'budget-burst',
      lastResetsAt: '2026-11-19T00:00:00.000Z',
      anchorAt: '2026-11-18T00:00:00.000Z',
    });
    const openHold = [
      {
        id: HOLD_ID,
        connectorId: CONN_ID,
        reasonCode: 'budget-burst',
        agentsOnly: false,
        openedAt: '2026-11-18T18:00:00.000Z',
        expiresAt: null,
        inForce: true,
      },
    ];

    const degradedBlocked = evaluateBudgetDecision({
      budget: yesterdayHeld,
      observations: [],
      telemetryHours: [],
      openHolds: openHold,
      releaseWindows: [],
      nowMs: NOW,
      coreReadDegraded: true,
    });
    expect(degradedBlocked.coreReadDegraded).toBe(true);
    expect(degradedBlocked.shouldClearHold).toBe(false);
    expect(degradedBlocked.shouldSetHold).toBe(false);
    expect(degradedBlocked.nextState).toBe('blocked');

    // Healthy read after reset clears the old hold even with 0 new spend
    const healthyReset = evaluateBudgetDecision({
      budget: yesterdayHeld,
      observations: [],
      telemetryHours: [],
      openHolds: openHold,
      releaseWindows: [],
      nowMs: NOW,
      coreReadDegraded: false,
      readingsAsOfMs: NOW,
    });
    expect(healthyReset.resetDetected).toBe(true);
    expect(healthyReset.shouldClearHold).toBe(true);
    expect(healthyReset.clearReason).toBe('reset');
    expect(healthyReset.nextState).toBe('on_plan');
  });

  it('exports all 3 ratified starter templates with exact parameters and preview notes', () => {
    expect(BUDGET_TEMPLATES).toHaveLength(3);

    const t1 = getBudgetTemplate('rotated-weekly-free-accounts')!;
    expect(t1).toBeTruthy();
    expect(t1.name).toBe('Rotated weekly free accounts');
    expect(t1.measureKind).toBe('provider_quota');
    expect(t1.periodKind).toBe('provider_reset');
    expect(t1.pacePercent).toBe(300);
    expect(t1.allowancePct).toBe(100);
    expect(t1.previewNote).toBe('300% of even pace → the weekly allowance lasts about 2.3 days');

    const t2 = getBudgetTemplate('monthly-plan-mon-fri')!;
    expect(t2).toBeTruthy();
    expect(t2.name).toBe('Monthly plan, Mon–Fri');
    expect(t2.measureKind).toBe('provider_quota');
    expect(t2.periodKind).toBe('monthly');
    expect(t2.allowancePct).toBe(100);
    expect(t2.targetDays).toBe(30);
    expect(t2.workingDayHint?.monFriWeights).toEqual([1, 1, 1, 1, 1, 0, 0]);
    expect(t2.previewNote).toBe('Last 30 days, Mon–Fri only → about 4.8% per working day');

    const t3 = getBudgetTemplate('automation-daily-token-cap')!;
    expect(t3).toBeTruthy();
    expect(t3.name).toBe('Automation daily token cap');
    expect(t3.measureKind).toBe('telemetry_tokens');
    expect(t3.telemetrySelector).toEqual({ tokenKind: 'total' });
    expect(t3.periodKind).toBe('daily');
    expect(t3.allowanceAmount).toBe(1_000_000);
    expect(t3.pacePercent).toBe(100);
    expect(t3.burstEnabled).toBe(true);
    expect(t3.burstWindowHours).toBe(3);
    expect(t3.burstDayFraction).toBe(0.5);
    expect(t3.previewNote).toBe("50% of the day's cap in 3 h");
  });
});
