import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeResetAwareBurst, evaluateBudgetDecision } from '../evaluator/evaluateBudget.js';
import { assertDirectAccountMutation, PluginAuthError, verifyPluginAssertion } from '../server/assertion.js';
import type { BudgetDefinition, QuotaObservationPoint } from '../shared/types.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTOR_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DELEGATE_CONNECTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HOLD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY = 'test-plugin-assertion-key-with-at-least-32-bytes!!';

function signAssertion(payload: Record<string, unknown>, secret = KEY): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function makeBudget(overrides: Partial<BudgetDefinition> = {}): BudgetDefinition {
  return {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    accountId: ACCOUNT_ID,
    name: 'Claude Rotation 1',
    connectorId: CONNECTOR_ID,
    connectorLabel: 'connector-claude-1',
    provider: 'claude-code',
    providerAccountId: null,
    measureKind: 'provider_quota',
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'provider_reset',
    customPeriodDays: null,
    anchorAt: null,
    timezone: 'UTC',
    allowancePct: 100,
    burnPlanMode: 'pace_percent',
    pacePercent: 300,
    targetDays: 7 / 3,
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
    createdBy: ACCOUNT_ID,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('Evaluator stale-data guard (C9), burst rule (C6 / R2-N4), resets, and release windows', () => {
  const T0 = Date.parse('2026-11-18T12:00:00.000Z');
  const iso = (ms: number) => new Date(ms).toISOString();

  it('C9: stale observations NEVER open a block even when used and burst exceed every threshold', () => {
    const budget = makeBudget({ pacePercent: 100, targetDays: 7 });
    const resetAt = iso(T0 + 6 * 86_400_000);
    // Observations stopped 25 minutes ago (> 15 min stale threshold), having spiked 0 -> 95%!
    const observations: QuotaObservationPoint[] = [
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 5,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 90 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 95,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 25 * 60_000),
      },
    ];

    const decision = evaluateBudgetDecision({
      budget,
      observations,
      openHolds: [],
      releaseWindows: [],
      nowMs: T0,
    });

    expect(decision.stale).toBe(true);
    expect(decision.nextState).toBe('stale');
    expect(decision.shouldSetHold).toBe(false);
    expect(decision.shouldClearHold).toBe(false);
  });

  it('C9: stale observations NEVER clear an existing open block even if previous resetsAt passed on wall-clock', () => {
    const pastReset = iso(T0 - 30 * 60_000);
    const budget = makeBudget({
      currentState: 'blocked',
      activeHoldId: HOLD_ID,
      activeHoldReasonCode: 'budget-burst',
      lastUsedPct: 45,
      lastResetsAt: pastReset,
      heldAtUsedPct: 45,
    });
    const staleObs: QuotaObservationPoint[] = [
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 45,
        limit: 100,
        unit: 'percent',
        resetsAt: pastReset,
        observedAt: iso(T0 - 60 * 60_000), // 1 hour old -> stale!
      },
    ];

    const decision = evaluateBudgetDecision({
      budget,
      observations: staleObs,
      openHolds: [
        {
          id: HOLD_ID,
          connectorId: CONNECTOR_ID,
          reasonCode: 'budget-burst',
          agentsOnly: false,
          openedAt: iso(T0 - 120 * 60_000),
          expiresAt: null,
          inForce: true,
        },
      ],
      releaseWindows: [],
      nowMs: T0,
    });

    expect(decision.stale).toBe(true);
    expect(decision.nextState).toBe('stale');
    expect(decision.shouldClearHold).toBe(false);
    expect(decision.shouldSetHold).toBe(false);
    expect(decision.activeHoldId).toBe(HOLD_ID);
  });

  it('C6: triggers burst hold when 3h consumption exceeds half a day of planned burn (>= 30m span), and skips < 30m span', () => {
    // 300% weekly plan -> burst limit = 21.4286% in 3h
    const budget = makeBudget({ pacePercent: 300, targetDays: 7 / 3 });
    const resetAt = iso(T0 + 6.5 * 86_400_000);

    // Span of 15 min (< 30 min minimum) -> does NOT trigger burst
    const shortSpanObs: QuotaObservationPoint[] = [
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 2,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 15 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 28,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 1 * 60_000),
      },
    ];
    const shortDecision = evaluateBudgetDecision({
      budget,
      observations: shortSpanObs,
      openHolds: [],
      releaseWindows: [],
      nowMs: T0,
    });
    expect(shortDecision.shouldSetHold).toBe(false);

    // Span of 2 hours (>= 30 min): 2% -> 14% -> 26% (+24% > 21.43%) -> triggers burst hold!
    const runawayObs: QuotaObservationPoint[] = [
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 2,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 120 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 14,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 60 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 26,
        limit: 100,
        unit: 'percent',
        resetsAt: resetAt,
        observedAt: iso(T0 - 2 * 60_000),
      },
    ];
    const runawayDecision = evaluateBudgetDecision({
      budget,
      observations: runawayObs,
      openHolds: [],
      releaseWindows: [],
      nowMs: T0,
    });
    expect(runawayDecision.shouldSetHold).toBe(true);
    expect(runawayDecision.nextState).toBe('blocked');
    expect(runawayDecision.holdReasonCode).toBe('budget-burst');
    expect(runawayDecision.holdReasonText).toContain('24% in 3h exceeds 21.4% limit');
  });

  it('R2-N4: computes reset-aware positive deltas across a mid-window reset without negative cancellation', () => {
    const oldReset = iso(T0 - 60 * 60_000);
    const newReset = iso(T0 + 7 * 86_400_000 - 60 * 60_000);
    const series: QuotaObservationPoint[] = [
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 85,
        limit: 100,
        unit: 'percent',
        resetsAt: oldReset,
        observedAt: iso(T0 - 120 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 5,
        limit: 100,
        unit: 'percent',
        resetsAt: newReset,
        observedAt: iso(T0 - 50 * 60_000),
      },
      {
        connectorId: CONNECTOR_ID,
        provider: 'claude-code',
        providerAccountId: 'acct-1',
        windowId: 'seven_day',
        used: 27,
        limit: 100,
        unit: 'percent',
        resetsAt: newReset,
        observedAt: iso(T0 - 5 * 60_000),
      },
    ];

    const res = computeResetAwareBurst(series, T0 - 3 * 3_600_000, T0);
    // Post-reset jumped 0 -> 5 (+5) and 5 -> 27 (+22) = 27% (never 27 - 85 = -58!)
    expect(res.sufficientSpan).toBe(true);
    expect(res.deltaPct).toBe(27);
  });

  it('clears open hold with reason "reset" when a fresh post-reset observation arrives, and respects release windows', () => {
    const oldReset = iso(T0 - 30 * 60_000);
    const newReset = iso(T0 + 7 * 86_400_000);
    const heldBudget = makeBudget({
      currentState: 'blocked',
      activeHoldId: HOLD_ID,
      activeHoldReasonCode: 'budget-burst',
      lastUsedPct: 48,
      lastResetsAt: oldReset,
      heldAtUsedPct: 48,
    });

    const resetDecision = evaluateBudgetDecision({
      budget: heldBudget,
      observations: [
        {
          connectorId: CONNECTOR_ID,
          provider: 'claude-code',
          providerAccountId: 'acct-1',
          windowId: 'seven_day',
          used: 3,
          limit: 100,
          unit: 'percent',
          resetsAt: newReset,
          observedAt: iso(T0 - 2 * 60_000),
        },
      ],
      openHolds: [
        {
          id: HOLD_ID,
          connectorId: CONNECTOR_ID,
          reasonCode: 'budget-burst',
          agentsOnly: false,
          openedAt: iso(T0 - 5 * 3_600_000),
          expiresAt: null,
          inForce: true,
        },
      ],
      releaseWindows: [],
      nowMs: T0,
    });

    expect(resetDecision.resetDetected).toBe(true);
    expect(resetDecision.shouldClearHold).toBe(true);
    expect(resetDecision.clearReason).toBe('reset');
    expect(resetDecision.nextState).toBe('on_plan');

    // Release window (+5% extra granted at used=25%): at used=28% does NOT re-hold; at used=33% sets newCrossing=true!
    const releasedBudget = makeBudget({
      pacePercent: 100,
      targetDays: 7,
      heldAtUsedPct: 25,
    });
    const activeWindow = {
      holdId: HOLD_ID,
      connectorId: CONNECTOR_ID,
      releasedAt: iso(T0 - 45 * 60_000),
      extraShare: 5,
      extraAmount: null,
      until: iso(T0 + 23 * 3_600_000),
      active: true,
    };

    const withinExtra = evaluateBudgetDecision({
      budget: releasedBudget,
      observations: [
        {
          connectorId: CONNECTOR_ID,
          provider: 'claude-code',
          providerAccountId: 'acct-1',
          windowId: 'seven_day',
          used: 25,
          limit: 100,
          unit: 'percent',
          resetsAt: newReset,
          observedAt: iso(T0 - 40 * 60_000),
        },
        {
          connectorId: CONNECTOR_ID,
          provider: 'claude-code',
          providerAccountId: 'acct-1',
          windowId: 'seven_day',
          used: 28,
          limit: 100,
          unit: 'percent',
          resetsAt: newReset,
          observedAt: iso(T0 - 2 * 60_000),
        },
      ],
      openHolds: [],
      releaseWindows: [activeWindow],
      nowMs: T0,
    });
    expect(withinExtra.shouldSetHold).toBe(false);

    const beyondExtra = evaluateBudgetDecision({
      budget: releasedBudget,
      observations: [
        {
          connectorId: CONNECTOR_ID,
          provider: 'claude-code',
          providerAccountId: 'acct-1',
          windowId: 'seven_day',
          used: 25,
          limit: 100,
          unit: 'percent',
          resetsAt: newReset,
          observedAt: iso(T0 - 40 * 60_000),
        },
        {
          connectorId: CONNECTOR_ID,
          provider: 'claude-code',
          providerAccountId: 'acct-1',
          windowId: 'seven_day',
          used: 34,
          limit: 100,
          unit: 'percent',
          resetsAt: newReset,
          observedAt: iso(T0 - 2 * 60_000),
        },
      ],
      openHolds: [],
      releaseWindows: [activeWindow],
      nowMs: T0,
    });
    expect(beyondExtra.shouldSetHold).toBe(true);
    expect(beyondExtra.newCrossing).toBe(true);
  });

  it('E482: selects the maximum consumption across multiple OpenAI weekly-labelled windows', () => {
    const openaiBudget = makeBudget({
      provider: 'openai',
      pacePercent: 100,
      targetDays: 7,
    });
    const resetAt = iso(T0 + 6 * 86_400_000); // 1 day elapsed -> expected 14.29%, warn line 28.57%, block line 42.86%
    const decision = evaluateBudgetDecision({
      budget: openaiBudget,
      observations: [
        {
          connectorId: CONNECTOR_ID,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-bucket-a-primary',
          label: 'codex weekly',
          used: 20,
          limit: 100,
          unit: 'percent',
          resetsAt: resetAt,
          observedAt: iso(T0 - 2 * 60_000),
        },
        {
          connectorId: CONNECTOR_ID,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-bucket-b-secondary',
          label: 'gpt-5 Weekly',
          used: 52,
          limit: 100,
          unit: 'percent',
          resetsAt: resetAt,
          observedAt: iso(T0 - 2 * 60_000),
        },
      ],
      openHolds: [],
      releaseWindows: [],
      nowMs: T0,
    });

    expect(decision.usedPct).toBe(52);
    expect(decision.shouldSetHold).toBe(true);
    expect(decision.holdReasonCode).toBe('budget-block-margin');
  });
});

describe('Plugin HS256 assertion verification & direct-Account mutation guard (§3.2)', () => {
  const nowSec = 1_760_000_000;

  it('verifies valid HS256 assertions and rejects tampered, expired, or wrong-audience assertions', () => {
    const valid = signAssertion({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_ID,
      actor: ACCOUNT_ID,
      capability: 'manage',
      exp: nowSec + 60,
    });
    const caller = verifyPluginAssertion(valid, KEY, { nowSeconds: nowSec });
    expect(caller).toEqual({
      accountId: ACCOUNT_ID,
      actorId: ACCOUNT_ID,
      capability: 'manage',
      taskId: null,
    });

    // Wrong signature
    expect(verifyPluginAssertion(valid, 'another-32-byte-secret-key-that-differs!!', { nowSeconds: nowSec })).toBeNull();
    // Expired
    const expired = signAssertion({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_ID,
      actor: ACCOUNT_ID,
      capability: 'manage',
      exp: nowSec - 10,
    });
    expect(verifyPluginAssertion(expired, KEY, { nowSeconds: nowSec })).toBeNull();
    // Wrong audience
    const wrongAud = signAssertion({
      iss: 'relayhall',
      aud: 'other-plugin',
      sub: ACCOUNT_ID,
      actor: ACCOUNT_ID,
      capability: 'manage',
      exp: nowSec + 60,
    });
    expect(verifyPluginAssertion(wrongAud, KEY, { nowSeconds: nowSec })).toBeNull();
  });

  it('refuses budget mutations when capability !== manage or when actor !== sub (Connector/Agent acting for Account)', () => {
    expect(() =>
      assertDirectAccountMutation({
        accountId: ACCOUNT_ID,
        actorId: ACCOUNT_ID,
        capability: 'view',
        taskId: null,
      }),
    ).toThrowError(PluginAuthError);

    expect(() =>
      assertDirectAccountMutation({
        accountId: ACCOUNT_ID,
        actorId: DELEGATE_CONNECTOR_ID,
        capability: 'manage',
        taskId: null,
      }),
    ).toThrow(/Connectors and Agents cannot modify budgets/);
  });
});
