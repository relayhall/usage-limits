import {
  calculateBurnPlan,
  computePlanLinesAt,
  formatMeasureAmount,
  formatOneDecimal,
  getZonedDateTimeParts,
  resolvePeriodBounds,
  zonedWallClockToUtcMs,
} from '../shared/calculator.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  BudgetMemberHold,
  BudgetOverride,
  BudgetState,
  GroupPoolSnapshot,
  OpenCoreHoldInfo,
  QuotaObservationPoint,
  ReleaseWindowInfo,
  TelemetryCostRollupPoint,
  TelemetryHourRollupPoint,
  TokenKind,
  WarningKind,
} from '../shared/types.js';
import { matchesProviderQuotaWindow } from '../shared/windowMatch.js';

/** Quota staleness threshold (15 minutes, matching Core `UsageQuotaService` and `public/model.mjs`). */
export const DEFAULT_STALE_AFTER_MS = 15 * 60 * 1000;
/** Minimum observation span inside the burst window before the burst rule may fire (design §4.3). */
export const DEFAULT_MIN_BURST_SPAN_MS = 30 * 60 * 1000;
/** A drop of > 2 percentage points indicates a provider quota reset (design §6.3, Slice A). */
export const RESET_DROP_THRESHOLD_PTS = 2;
/** Pool runway lookback window (6 hours, design §5). */
export const POOL_BURN_WINDOW_MS = 6 * 3_600_000;
/** Quiet-hours positive consumption lookback window (3 hours, design §6.5). */
export const QUIET_RATE_WINDOW_MS = 3 * 3_600_000;
const ONE_HOUR_MS = 3_600_000;

export interface QuietHoursEvaluationContext {
  enabled: boolean;
  inWindow: boolean;
  quietStartMinute: number | null;
  quietEndMinute: number | null;
  quietReservePct: number | null;
  hoursRemainingUntilQuietEnd: number | null;
  quietEndAt: string | null;
}

/**
 * Evaluate whether `nowMs` sits inside `[quietStartMinute, quietEndMinute)` in `budget.timezone`
 * (including overnight wrap such as 22:00 -> 07:00) and compute DST-safe hours remaining until quiet end.
 */
export function evaluateQuietHoursWindow(
  budget: Pick<BudgetDefinition, 'quietHoursEnabled' | 'quietStartMinute' | 'quietEndMinute' | 'quietReservePct' | 'timezone'>,
  nowMs: number,
): QuietHoursEvaluationContext {
  if (
    budget.quietHoursEnabled !== true ||
    typeof budget.quietStartMinute !== 'number' ||
    typeof budget.quietEndMinute !== 'number' ||
    typeof budget.quietReservePct !== 'number' ||
    !Number.isInteger(budget.quietStartMinute) ||
    !Number.isInteger(budget.quietEndMinute) ||
    budget.quietStartMinute === budget.quietEndMinute ||
    !Number.isFinite(budget.quietReservePct) ||
    budget.quietReservePct <= 0 ||
    budget.quietReservePct >= 100
  ) {
    return {
      enabled: false,
      inWindow: false,
      quietStartMinute: null,
      quietEndMinute: null,
      quietReservePct: null,
      hoursRemainingUntilQuietEnd: null,
      quietEndAt: null,
    };
  }

  const startMin = budget.quietStartMinute;
  const endMin = budget.quietEndMinute;
  const reservePct = budget.quietReservePct;
  const tz = budget.timezone && budget.timezone.trim() ? budget.timezone.trim() : 'UTC';
  const local = getZonedDateTimeParts(nowMs, tz);
  const minuteOfDay = local.hour * 60 + local.minute + local.second / 60;
  const overnight = startMin > endMin;
  const inWindow = overnight
    ? minuteOfDay >= startMin || minuteOfDay < endMin
    : minuteOfDay >= startMin && minuteOfDay < endMin;

  if (!inWindow) {
    return {
      enabled: true,
      inWindow: false,
      quietStartMinute: startMin,
      quietEndMinute: endMin,
      quietReservePct: reservePct,
      hoursRemainingUntilQuietEnd: null,
      quietEndAt: null,
    };
  }

  let endYear = local.year;
  let endMonth = local.month;
  let endDay = local.day;
  if (overnight && minuteOfDay >= startMin) {
    const nextUtc = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    endYear = nextUtc.getUTCFullYear();
    endMonth = nextUtc.getUTCMonth() + 1;
    endDay = nextUtc.getUTCDate();
  }
  const quietEndMs = zonedWallClockToUtcMs(endYear, endMonth, endDay, Math.floor(endMin / 60), endMin % 60, 0, tz);
  const hoursRemaining = Math.max(0, (quietEndMs - nowMs) / ONE_HOUR_MS);

  return {
    enabled: true,
    inWindow: true,
    quietStartMinute: startMin,
    quietEndMinute: endMin,
    quietReservePct: reservePct,
    hoursRemainingUntilQuietEnd: round(hoursRemaining, 6),
    quietEndAt: new Date(quietEndMs).toISOString(),
  };
}

const round = (val: number, digits = 4): number => {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
};

export interface BurstSeriesComputation {
  deltaPct: number;
  spanMs: number;
  sufficientSpan: boolean;
  pointCount: number;
}

export interface TelemetryBurstComputation {
  amount: number;
  deltaPct: number;
  spanMs: number;
  sufficientSpan: boolean;
  bucketCount: number;
}

export function extractTokenCount(row: TelemetryHourRollupPoint, tokenKind: TokenKind): number {
  switch (tokenKind) {
    case 'total':
      return row.totalTokens;
    case 'all':
      // Every real All-tokens figure is at least input + output (Core adds
      // cache only on top). A smaller one is an hour without the figure (cached
      // before migration 005, or from an older Core), so input + output is
      // counted as a floor: never less than what is known, never invented.
      return Math.max(row.allTokens ?? 0, row.totalTokens);
    case 'input':
      return row.inputTokens;
    case 'output':
      return row.outputTokens;
    case 'cached_read':
      return row.cachedReadTokens;
    case 'cached_write':
      return row.cachedWriteTokens;
    case 'reasoning':
      return row.reasoningTokens;
    case 'tool':
      return row.toolTokens;
  }
}

/**
 * Overlap fraction in `[0, 1]` of a UTC hourly bucket `[hourStartMs, hourStartMs + 1h)`
 * against an evaluation interval `[rangeStartMs, nowMs]`.
 */
export function bucketWeightInRange(hourStartMs: number, rangeStartMs: number, nowMs: number): number {
  if (!Number.isFinite(hourStartMs) || !Number.isFinite(rangeStartMs) || !Number.isFinite(nowMs)) return 0;
  if (rangeStartMs >= nowMs) return 0;
  const hourEndMs = hourStartMs + ONE_HOUR_MS;
  if (hourEndMs <= rangeStartMs || hourStartMs > nowMs) return 0;
  if (hourStartMs >= rangeStartMs) return 1;
  if (nowMs < hourEndMs) {
    const activeElapsed = nowMs - hourStartMs;
    if (activeElapsed <= 0) return 0;
    return Math.max(0, Math.min(1, (nowMs - rangeStartMs) / activeElapsed));
  }
  return Math.max(0, Math.min(1, (hourEndMs - rangeStartMs) / ONE_HOUR_MS));
}

export function computeTelemetryAmountInRange<T extends { hour: string }>(
  rows: readonly T[],
  valueOf: (row: T) => number,
  rangeStartMs: number,
  nowMs: number,
): number {
  let total = 0;
  for (const row of rows) {
    const hourStartMs = Date.parse(row.hour);
    const w = bucketWeightInRange(hourStartMs, rangeStartMs, nowMs);
    if (w <= 0) continue;
    const val = valueOf(row);
    if (!Number.isFinite(val) || val < 0) continue;
    total += val * w;
  }
  return round(total, 6);
}

export function computeTelemetryBurst<T extends { hour: string }>(
  rows: readonly T[],
  valueOf: (row: T) => number,
  effectiveAllowanceAmount: number,
  windowStartMs: number,
  nowMs: number,
  minSpanMs: number = DEFAULT_MIN_BURST_SPAN_MS,
): TelemetryBurstComputation {
  let amount = 0;
  let bucketCount = 0;
  let earliestEffStart = Infinity;
  let latestEffEnd = -Infinity;

  for (const row of rows) {
    const hourStartMs = Date.parse(row.hour);
    const w = bucketWeightInRange(hourStartMs, windowStartMs, nowMs);
    if (w <= 0) continue;
    const val = valueOf(row);
    if (!Number.isFinite(val) || val <= 0) continue;
    amount += val * w;
    bucketCount += 1;
    const effStart = Math.max(hourStartMs, windowStartMs);
    const effEnd = Math.min(hourStartMs + ONE_HOUR_MS, nowMs);
    if (effStart < earliestEffStart) earliestEffStart = effStart;
    if (effEnd > latestEffEnd) latestEffEnd = effEnd;
  }

  const spanMs = bucketCount > 0 && latestEffEnd > earliestEffStart ? latestEffEnd - earliestEffStart : 0;
  const roundedAmount = round(amount, 6);
  const deltaPct = effectiveAllowanceAmount > 0 ? round((roundedAmount / effectiveAllowanceAmount) * 100, 4) : 0;
  return {
    amount: roundedAmount,
    deltaPct,
    spanMs,
    sufficientSpan: spanMs >= minSpanMs,
    bucketCount,
  };
}

function isSeriesResetTransition(prev: QuotaObservationPoint, curr: QuotaObservationPoint): boolean {
  const currObsMs = Date.parse(curr.observedAt);
  const prevResetMs = prev.resetsAt ? Date.parse(prev.resetsAt) : NaN;
  const currResetMs = curr.resetsAt ? Date.parse(curr.resetsAt) : NaN;

  const resetAtPassed =
    Number.isFinite(prevResetMs) &&
    currObsMs >= prevResetMs &&
    (!Number.isFinite(currResetMs) || currResetMs > prevResetMs + 60_000);
  const resetAtJumpedForward =
    Number.isFinite(prevResetMs) && Number.isFinite(currResetMs) && currResetMs - prevResetMs > 3_600_000;
  const usedDropped = prev.used - curr.used > RESET_DROP_THRESHOLD_PTS;

  return resetAtPassed || resetAtJumpedForward || usedDropped;
}

function sumPositiveDeltasResetAware(orderedPoints: readonly QuotaObservationPoint[]): number {
  let deltaPct = 0;
  for (let i = 1; i < orderedPoints.length; i += 1) {
    const prev = orderedPoints[i - 1];
    const curr = orderedPoints[i];
    if (isSeriesResetTransition(prev, curr)) {
      deltaPct += Math.max(0, curr.used);
    } else {
      deltaPct += Math.max(0, curr.used - prev.used);
    }
  }
  return round(deltaPct, 4);
}

/**
 * Reset-aware burst computation (design §4.3, R2-N4):
 * Sums positive consumption deltas across consecutive readings inside `[windowStartMs, nowMs]`.
 */
export function computeResetAwareBurst(
  series: readonly QuotaObservationPoint[],
  windowStartMs: number,
  nowMs: number,
  minSpanMs: number = DEFAULT_MIN_BURST_SPAN_MS,
): BurstSeriesComputation {
  const inWindow = series
    .filter((o) => {
      const t = Date.parse(o.observedAt);
      return Number.isFinite(t) && t >= windowStartMs && t <= nowMs + 60_000;
    })
    .slice()
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));

  if (inWindow.length < 2) {
    return { deltaPct: 0, spanMs: 0, sufficientSpan: false, pointCount: inWindow.length };
  }

  const firstMs = Date.parse(inWindow[0].observedAt);
  const lastMs = Date.parse(inWindow[inWindow.length - 1].observedAt);
  const spanMs = Math.max(0, lastMs - firstMs);
  const sufficientSpan = spanMs >= minSpanMs;

  return {
    deltaPct: sumPositiveDeltasResetAware(inWindow),
    spanMs,
    sufficientSpan,
    pointCount: inWindow.length,
  };
}

/**
 * Compute consumption strictly inside an anchored period `[periodStartMs, nowMs]`
 * (`daily`, `weekly`, `monthly`, `custom_days`) from cumulative provider window
 * readings, so prior days' usage in a weekly window is never falsely charged to
 * today's daily budget, and mid-month weekly resets accumulate cleanly.
 */
export function computeAnchoredPeriodUsage(
  orderedSeries: readonly QuotaObservationPoint[],
  periodStartMs: number,
  nowMs: number,
  defaultWindowMinutes = 10080,
): number {
  let baselineBefore: QuotaObservationPoint | null = null;
  const inPeriod: QuotaObservationPoint[] = [];

  for (const o of orderedSeries) {
    const t = Date.parse(o.observedAt);
    if (!Number.isFinite(t) || t > nowMs + 60_000) continue;
    if (t <= periodStartMs) {
      baselineBefore = o;
    } else {
      inPeriod.push(o);
    }
  }

  if (inPeriod.length === 0) {
    return 0;
  }

  if (baselineBefore) {
    return sumPositiveDeltasResetAware([baselineBefore, ...inPeriod]);
  }

  const first = inPeriod[0];
  const firstResetMs = first.resetsAt ? Date.parse(first.resetsAt) : NaN;
  const winMins =
    typeof first.durationMinutes === 'number' && first.durationMinutes > 0
      ? first.durationMinutes
      : defaultWindowMinutes;
  const inferredWindowStartMs = Number.isFinite(firstResetMs) ? firstResetMs - winMins * 60_000 : -Infinity;
  const initialInPeriod = inferredWindowStartMs >= periodStartMs - 60_000 ? Math.max(0, first.used) : 0;

  if (inPeriod.length === 1) {
    return round(initialInPeriod, 4);
  }
  return round(initialInPeriod + sumPositiveDeltasResetAware(inPeriod), 4);
}

/**
 * Detect whether a new quota period started since the budget's previous
 * recorded observation (`lastResetsAt`, `lastUsedPct`), per design §6.3.
 */
export function detectPeriodReset(input: {
  periodKind: BudgetDefinition['periodKind'];
  previousResetsAt: string | null;
  previousUsedPct: number | null;
  currentResetsAt: string | null;
  currentPeriodEndMs: number | null;
  currentUsedPct: number;
  latestObservedAtMs: number;
  nowMs: number;
}): boolean {
  const prevResetMs = input.previousResetsAt ? Date.parse(input.previousResetsAt) : NaN;

  if (input.periodKind !== 'provider_reset') {
    if (
      Number.isFinite(prevResetMs) &&
      input.currentPeriodEndMs !== null &&
      input.currentPeriodEndMs - prevResetMs > 1000 &&
      input.nowMs >= prevResetMs &&
      input.latestObservedAtMs >= prevResetMs - 15 * 60_000
    ) {
      return true;
    }
    return false;
  }

  const currResetMs = input.currentResetsAt ? Date.parse(input.currentResetsAt) : NaN;

  if (Number.isFinite(prevResetMs) && input.nowMs >= prevResetMs && input.latestObservedAtMs >= prevResetMs) {
    if (!Number.isFinite(currResetMs) || currResetMs > prevResetMs + 60_000 || input.currentUsedPct < (input.previousUsedPct ?? 0)) {
      return true;
    }
  }
  if (Number.isFinite(prevResetMs) && Number.isFinite(currResetMs) && currResetMs - prevResetMs > 3_600_000) {
    return true;
  }
  if (typeof input.previousUsedPct === 'number' && Number.isFinite(input.previousUsedPct)) {
    if (input.previousUsedPct - input.currentUsedPct > RESET_DROP_THRESHOLD_PTS) {
      return true;
    }
  }
  return false;
}

function resolveOverrideState(overrides: readonly BudgetOverride[], nowMs: number): {
  warningsSnoozed: boolean;
  overrideExtraPct: number;
  overrideExtraAmount: number;
} {
  let warningsSnoozed = false;
  let overrideExtraPct = 0;
  let overrideExtraAmount = 0;
  for (const ov of overrides) {
    if (ov.cancelledAt) continue;
    const exp = Date.parse(ov.expiresAt);
    if (!Number.isFinite(exp) || exp <= nowMs) continue;
    if (ov.overrideKind === 'snooze_warnings') {
      warningsSnoozed = true;
    } else if (ov.overrideKind === 'allowance_override') {
      if (typeof ov.extraPct === 'number' && ov.extraPct > 0) {
        overrideExtraPct = Math.max(overrideExtraPct, ov.extraPct);
      }
      if (typeof ov.extraAmount === 'number' && ov.extraAmount > 0) {
        overrideExtraAmount = Math.max(overrideExtraAmount, ov.extraAmount);
      }
    }
  }
  return { warningsSnoozed, overrideExtraPct, overrideExtraAmount };
}

function releaseWindowExtraPct(windows: readonly ReleaseWindowInfo[], limitVal = 100): number {
  let best = 0;
  for (const w of windows) {
    if (typeof w.extraShare === 'number' && w.extraShare > best) {
      best = w.extraShare;
    } else if (typeof w.extraAmount === 'number' && w.extraAmount > 0 && limitVal > 0) {
      const pct = round((w.extraAmount / limitVal) * 100, 4);
      if (pct > best) best = pct;
    }
  }
  return best;
}

function resolveReleaseBaseline(
  explicitBaseline: number | null | undefined,
  freshSeries: readonly (readonly QuotaObservationPoint[])[],
  latestReleaseAtMs: number,
  fallbackLastUsed: number | null,
): number {
  if (typeof explicitBaseline === 'number' && Number.isFinite(explicitBaseline)) {
    return explicitBaseline;
  }
  if (Number.isFinite(latestReleaseAtMs)) {
    let preReleaseUsed: number | null = null;
    for (const arr of freshSeries) {
      for (const pt of arr) {
        const t = Date.parse(pt.observedAt);
        if (Number.isFinite(t) && t <= latestReleaseAtMs) {
          preReleaseUsed = Math.max(preReleaseUsed ?? 0, pt.used);
        }
      }
    }
    if (preReleaseUsed !== null) return preReleaseUsed;
  }
  return typeof fallbackLastUsed === 'number' && Number.isFinite(fallbackLastUsed) ? fallbackLastUsed : 0;
}

export interface BudgetEvaluationDecision {
  previousState: BudgetState;
  nextState: BudgetState;
  stale: boolean;
  coreReadDegraded?: boolean;
  resetDetected: boolean;
  usedPct: number | null;
  usedAmount?: number | null;
  allowanceAmount?: number | null;
  expectedPct: number | null;
  aheadPct: number | null;
  warnLinePct: number | null;
  blockLinePct: number | null;
  burstDeltaPct: number | null;
  burstDeltaAmount?: number | null;
  burstLimitPct: number | null;
  burstLimitAmount?: number | null;
  extraSharePct: number;
  extraAmount?: number;
  latestObservedAt: string | null;
  currentResetsAt: string | null;
  shouldSetHold: boolean;
  shouldClearHold: boolean;
  newCrossing: boolean;
  holdReasonCode: string | null;
  holdReasonText: string | null;
  clearReason: 'reset' | null;
  activeHoldId: string | null;
  heldAtUsedPct: number | null;
  heldAtUsedAmount?: number | null;
  details?: Record<string, unknown>;
  warnTriggered: boolean;
  warningsSnoozed: boolean;
  warningKind: WarningKind | null;
  warningSummary: string | null;
}

export interface EvaluateBudgetDecisionInput {
  budget: BudgetDefinition;
  observations: readonly QuotaObservationPoint[];
  telemetryHours?: readonly TelemetryHourRollupPoint[];
  telemetryCost?: readonly TelemetryCostRollupPoint[];
  openHolds: readonly OpenCoreHoldInfo[];
  releaseWindows: readonly ReleaseWindowInfo[];
  activeOverrides?: readonly BudgetOverride[];
  nowMs: number;
  staleAfterMs?: number;
  minBurstSpanMs?: number;
  coreReadDegraded?: boolean;
  readingsAsOfMs?: number;
}

function evaluateTelemetryBudgetDecision(input: EvaluateBudgetDecisionInput): BudgetEvaluationDecision {
  const { budget, openHolds, releaseWindows, nowMs } = input;
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const minBurstSpanMs = input.minBurstSpanMs ?? DEFAULT_MIN_BURST_SPAN_MS;
  const telemetryHours = input.telemetryHours ?? [];
  const telemetryCost = input.telemetryCost ?? [];
  const { warningsSnoozed, overrideExtraPct, overrideExtraAmount } = resolveOverrideState(
    input.activeOverrides ?? budget.activeOverrides ?? [],
    nowMs,
  );

  const connectorId = budget.connectorId ?? '';
  const connectorOpenHold = openHolds.find((h) => h.connectorId === connectorId && h.inForce) ?? null;
  const ownedHold =
    connectorOpenHold && budget.activeHoldId && budget.activeHoldId === connectorOpenHold.id
      ? connectorOpenHold
      : null;

  const activeReleaseWindows = releaseWindows.filter(
    (w) => w.connectorId === connectorId && w.active && (!w.until || Date.parse(w.until) > nowMs),
  );
  const releaseExtraPct = activeReleaseWindows.reduce(
    (max, w) => (typeof w.extraShare === 'number' && Number.isFinite(w.extraShare) && w.extraShare > max ? w.extraShare : max),
    0,
  );
  const releaseExtraAmountDirect = activeReleaseWindows.reduce(
    (max, w) => (typeof w.extraAmount === 'number' && Number.isFinite(w.extraAmount) && w.extraAmount > max ? w.extraAmount : max),
    0,
  );
  const extraSharePct = round(releaseExtraPct + overrideExtraPct, 4);

  const baseAllowanceAmount = budget.allowanceAmount;
  if (typeof baseAllowanceAmount !== 'number' || !Number.isFinite(baseAllowanceAmount) || baseAllowanceAmount <= 0) {
    return {
      previousState: budget.currentState,
      nextState: ownedHold ? 'blocked' : 'not_measured',
      stale: false,
      coreReadDegraded: false,
      resetDetected: false,
      usedPct: null,
      usedAmount: null,
      allowanceAmount: null,
      expectedPct: null,
      aheadPct: null,
      warnLinePct: null,
      blockLinePct: null,
      burstDeltaPct: null,
      burstDeltaAmount: null,
      burstLimitPct: null,
      burstLimitAmount: null,
      extraSharePct,
      extraAmount: round(releaseExtraAmountDirect + overrideExtraAmount, 6),
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold ? ownedHold.reasonCode : null,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold ? ownedHold.id : null,
      heldAtUsedPct: ownedHold ? budget.heldAtUsedPct : null,
      heldAtUsedAmount: ownedHold ? (budget.heldAtUsedAmount ?? null) : null,
      details: { invalidAllowanceAmount: true },
      warnTriggered: false,
      warningsSnoozed,
      warningKind: null,
      warningSummary: null,
    };
  }

  const releaseExtraAmountTotal = round(releaseExtraAmountDirect + (baseAllowanceAmount * releaseExtraPct) / 100, 6);
  const extraAmountTotal = round(
    releaseExtraAmountDirect + overrideExtraAmount + (baseAllowanceAmount * extraSharePct) / 100,
    6,
  );
  const effectiveAllowanceAmount = round(baseAllowanceAmount + extraAmountTotal, 6);

  // Choice C9 (design §6.2): degraded Core read or stale readings snapshot NEVER opens or clears a hold.
  const asOfMs = input.readingsAsOfMs ?? nowMs;
  const staleSnapshot =
    input.coreReadDegraded === true ||
    !Number.isFinite(asOfMs) ||
    nowMs - asOfMs > staleAfterMs ||
    asOfMs > nowMs + 60_000;

  if (staleSnapshot) {
    const isDegraded = input.coreReadDegraded === true;
    return {
      previousState: budget.currentState,
      nextState: ownedHold ? 'blocked' : isDegraded ? budget.currentState : 'stale',
      stale: !isDegraded,
      coreReadDegraded: isDegraded,
      resetDetected: false,
      usedPct: budget.lastUsedPct,
      usedAmount: budget.lastUsedAmount ?? null,
      allowanceAmount: effectiveAllowanceAmount,
      expectedPct: budget.lastExpectedPct,
      aheadPct: null,
      warnLinePct: null,
      blockLinePct: null,
      burstDeltaPct: null,
      burstDeltaAmount: null,
      burstLimitPct: null,
      burstLimitAmount: null,
      extraSharePct,
      extraAmount: extraAmountTotal,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold ? ownedHold.reasonCode : budget.activeHoldReasonCode,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold ? ownedHold.id : budget.activeHoldId,
      heldAtUsedPct: budget.heldAtUsedPct,
      heldAtUsedAmount: budget.heldAtUsedAmount ?? null,
      details: { failOpen: isDegraded, stale: !isDegraded },
      warnTriggered: false,
      warningsSnoozed,
      warningKind: null,
      warningSummary: null,
    };
  }

  const telBounds = resolvePeriodBounds({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    nowMs,
    anchorAt: budget.anchorAt,
    createdAt: budget.createdAt,
    timezone: budget.timezone,
  });

  const plan = calculateBurnPlan({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    measureKind: budget.measureKind,
    telemetrySelector: budget.telemetrySelector,
    allowanceAmount: effectiveAllowanceAmount,
    allowancePct: 100,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    timezone: budget.timezone,
    periodStartMs: telBounds.periodStartMs,
    periodEndMs: telBounds.periodEndMs,
    nowMs,
    anchorAt: budget.anchorAt,
    burnPlanMode: budget.burnPlanMode,
    pacePercent: budget.pacePercent,
    targetDays: budget.targetDays,
    warnMarginPts: budget.warnMarginPts,
    blockMarginPts: budget.blockMarginPts,
    burstEnabled: budget.burstEnabled,
    burstWindowHours: budget.burstWindowHours,
    burstDayFraction: budget.burstDayFraction,
  });

  const lines = computePlanLinesAt({
    plan,
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    nowMs,
    anchorAt: budget.anchorAt,
    createdAt: budget.createdAt,
    timezone: budget.timezone,
    periodStartMs: telBounds.periodStartMs,
    periodEndMs: telBounds.periodEndMs,
  });

  const periodStartMs = lines.periodStartMs ?? nowMs - plan.periodDays * 86_400_000;
  const effectiveResetsAt = lines.periodEndMs !== null ? new Date(lines.periodEndMs).toISOString() : null;
  const burstWindowStartMs = nowMs - plan.burstWindowHours * ONE_HOUR_MS;
  const telemetryLookbackStartMs = Math.min(periodStartMs, burstWindowStartMs);
  const latestObservedAtIso = new Date(asOfMs).toISOString();

  let usedAmount = 0;
  let burst: TelemetryBurstComputation = { amount: 0, deltaPct: 0, spanMs: 0, sufficientSpan: false, bucketCount: 0 };
  const details: Record<string, unknown> = {
    measureKind: budget.measureKind,
    baseAllowanceAmount,
    effectiveAllowanceAmount,
    extraAmount: extraAmountTotal,
    extraSharePct,
    periodStartAt: new Date(periodStartMs).toISOString(),
  };

  let matchingCostForBurst: TelemetryCostRollupPoint[] = [];
  let matchingHoursForBurst: TelemetryHourRollupPoint[] = [];
  let tokenKind: TokenKind = 'total';

  if (budget.measureKind === 'telemetry_tokens') {
    const sel = budget.telemetrySelector;
    tokenKind = sel && 'tokenKind' in sel && typeof sel.tokenKind === 'string' ? sel.tokenKind : 'total';
    matchingHoursForBurst = telemetryHours.filter((h) => h.connectorId === connectorId);
    usedAmount = computeTelemetryAmountInRange(
      matchingHoursForBurst,
      (h) => extractTokenCount(h, tokenKind),
      periodStartMs,
      nowMs,
    );
    burst = computeTelemetryBurst(
      matchingHoursForBurst,
      (h) => extractTokenCount(h, tokenKind),
      effectiveAllowanceAmount,
      burstWindowStartMs,
      nowMs,
      minBurstSpanMs,
    );
    details.tokenKind = tokenKind;
  } else if (budget.measureKind === 'telemetry_requests') {
    matchingHoursForBurst = telemetryHours.filter((h) => h.connectorId === connectorId);
    usedAmount = computeTelemetryAmountInRange(matchingHoursForBurst, (h) => h.requests, periodStartMs, nowMs);
    burst = computeTelemetryBurst(
      matchingHoursForBurst,
      (h) => h.requests,
      effectiveAllowanceAmount,
      burstWindowStartMs,
      nowMs,
      minBurstSpanMs,
    );
  } else if (budget.measureKind === 'telemetry_cost') {
    const sel = budget.telemetrySelector;
    const targetCurrency =
      sel && 'currency' in sel && typeof sel.currency === 'string' ? sel.currency.trim().toUpperCase() : '';
    if (!/^[A-Z]{3}$/.test(targetCurrency)) {
      return {
        previousState: budget.currentState,
        nextState: ownedHold ? 'blocked' : 'not_measured',
        stale: false,
        coreReadDegraded: false,
        resetDetected: false,
        usedPct: null,
        usedAmount: null,
        allowanceAmount: effectiveAllowanceAmount,
        expectedPct: null,
        aheadPct: null,
        warnLinePct: null,
        blockLinePct: null,
        burstDeltaPct: null,
        burstDeltaAmount: null,
        burstLimitPct: null,
        burstLimitAmount: null,
        extraSharePct,
        extraAmount: extraAmountTotal,
        latestObservedAt: budget.lastObservedAt,
        currentResetsAt: budget.lastResetsAt,
        shouldSetHold: false,
        shouldClearHold: false,
        newCrossing: false,
        holdReasonCode: ownedHold ? ownedHold.reasonCode : null,
        holdReasonText: null,
        clearReason: null,
        activeHoldId: ownedHold ? ownedHold.id : null,
        heldAtUsedPct: ownedHold ? budget.heldAtUsedPct : null,
        heldAtUsedAmount: ownedHold ? (budget.heldAtUsedAmount ?? null) : null,
        details: { invalidCurrency: true },
        warnTriggered: false,
        warningsSnoozed,
        warningKind: null,
        warningSummary: null,
      };
    }

    const connectorCost = telemetryCost.filter((c) => c.connectorId === connectorId);
    // Single-currency isolation (§4.2): strictly filter to targetCurrency; NEVER add mismatched currencies.
    matchingCostForBurst = connectorCost.filter((c) => c.currency === targetCurrency);
    const otherCostRows = connectorCost.filter((c) => c.currency !== targetCurrency);

    const ignoredTotals: Record<string, number> = {};
    for (const row of otherCostRows) {
      const hourStartMs = Date.parse(row.hour);
      const w = bucketWeightInRange(hourStartMs, telemetryLookbackStartMs, nowMs);
      if (w <= 0) continue;
      const code = row.currency ?? 'UNKNOWN';
      ignoredTotals[code] = round((ignoredTotals[code] ?? 0) + row.amount * w, 6);
    }
    const ignoredOtherCurrencies = Object.keys(ignoredTotals).sort();

    usedAmount = computeTelemetryAmountInRange(matchingCostForBurst, (c) => c.amount, periodStartMs, nowMs);
    burst = computeTelemetryBurst(
      matchingCostForBurst,
      (c) => c.amount,
      effectiveAllowanceAmount,
      burstWindowStartMs,
      nowMs,
      minBurstSpanMs,
    );
    details.currency = targetCurrency;
    details.ignoredOtherCurrencies = ignoredOtherCurrencies;
    if (ignoredOtherCurrencies.length > 0) {
      details.ignoredOtherCurrencyTotals = ignoredTotals;
    }
  }

  const currentUsedPct = round((usedAmount / effectiveAllowanceAmount) * 100, 4);
  const aheadPct = round(currentUsedPct - lines.expectedPct, 4);

  let resetDetected = detectPeriodReset({
    periodKind: budget.periodKind,
    previousResetsAt: budget.lastResetsAt,
    previousUsedPct: budget.lastUsedPct,
    currentResetsAt: effectiveResetsAt,
    currentPeriodEndMs: lines.periodEndMs,
    currentUsedPct,
    latestObservedAtMs: asOfMs,
    nowMs,
  });

  if (!resetDetected && ownedHold && ownedHold.openedAt && lines.periodStartMs !== null) {
    const holdOpenedMs = Date.parse(ownedHold.openedAt);
    if (Number.isFinite(holdOpenedMs) && holdOpenedMs < lines.periodStartMs - 1000 && asOfMs >= lines.periodStartMs) {
      resetDetected = true;
    }
  }

  const quietCtx = evaluateQuietHoursWindow(budget, nowMs);
  const quietWindowStartMs = nowMs - QUIET_RATE_WINDOW_MS;
  const computeTelQuiet = (startMs: number) =>
    budget.measureKind === 'telemetry_cost'
      ? computeTelemetryBurst(matchingCostForBurst, (c) => c.amount, effectiveAllowanceAmount, startMs, nowMs, minBurstSpanMs)
      : computeTelemetryBurst(
          matchingHoursForBurst,
          (h) => (budget.measureKind === 'telemetry_requests' ? h.requests : extractTokenCount(h, tokenKind)),
          effectiveAllowanceAmount,
          startMs,
          nowMs,
          minBurstSpanMs,
        );

  let quietHoursBlocked = false;
  let quietProjectedPct: number | null = null;
  let quietRatePerHourPct = 0;
  let quietThresholdPct: number | null = null;
  if (quietCtx.inWindow && quietCtx.hoursRemainingUntilQuietEnd !== null && quietCtx.quietReservePct !== null) {
    const quietRate = computeTelQuiet(quietWindowStartMs);
    if (quietRate.sufficientSpan && quietRate.spanMs > 0) {
      const obsHours = Math.min(3, quietRate.spanMs / ONE_HOUR_MS);
      quietRatePerHourPct = round(quietRate.deltaPct / obsHours, 6);
      quietProjectedPct = round(currentUsedPct + quietRatePerHourPct * quietCtx.hoursRemainingUntilQuietEnd, 4);
      quietThresholdPct = round(100 - quietCtx.quietReservePct, 4);
      quietHoursBlocked = quietProjectedPct > quietThresholdPct;
    }
  }
  details.quietHours = {
    enabled: quietCtx.enabled,
    inWindow: quietCtx.inWindow,
    hoursRemaining: quietCtx.hoursRemainingUntilQuietEnd,
    ratePerHourPct: quietRatePerHourPct,
    projectedAtQuietEndPct: quietProjectedPct,
    reserveThresholdPct: quietThresholdPct,
    triggered: quietHoursBlocked,
  };

  const marginBlocked = currentUsedPct > lines.blockLinePct;
  const burstBlocked = plan.burstEnabled && burst.sufficientSpan && burst.deltaPct > plan.burstLimitPct;
  const rawBlockTriggered = marginBlocked || burstBlocked || quietHoursBlocked;
  const warnTriggered = currentUsedPct > lines.warnLinePct;

  const safeName = budget.name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const usedFormatted = formatMeasureAmount(usedAmount, budget.measureKind, budget.telemetrySelector);
  const allowanceFormatted = formatMeasureAmount(effectiveAllowanceAmount, budget.measureKind, budget.telemetrySelector);
  const burstFormatted = formatMeasureAmount(burst.amount, budget.measureKind, budget.telemetrySelector);
  const warnSummary = warnTriggered
    ? `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% (${usedFormatted} / ${allowanceFormatted}) exceeds warn line ${formatOneDecimal(lines.warnLinePct)}%`
    : null;

  const buildReason = (): { code: string; text: string } => {
    if (marginBlocked) {
      return {
        code: 'budget-block-margin',
        text: `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% (${usedFormatted} / ${allowanceFormatted}) exceeds block line ${formatOneDecimal(lines.blockLinePct)}%`,
      };
    }
    if (burstBlocked) {
      return {
        code: 'budget-burst',
        text: `Budget "${safeName}": burst ${formatOneDecimal(burst.deltaPct)}% (${burstFormatted} in ${formatOneDecimal(plan.burstWindowHours)}h) exceeds ${formatOneDecimal(plan.burstLimitPct)}% limit (${usedFormatted} / ${allowanceFormatted})`,
      };
    }
    if (quietHoursBlocked) {
      return {
        code: 'quiet_hours_reserve',
        text: `Budget "${safeName}": projected ${formatOneDecimal(quietProjectedPct ?? currentUsedPct)}% at quiet end exceeds ${formatOneDecimal(quietThresholdPct ?? 90)}% (${formatOneDecimal(quietCtx.quietReservePct ?? 10)}% reserve)`,
      };
    }
    return {
      code: 'budget-block-margin',
      text: `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% (${usedFormatted} / ${allowanceFormatted}) exceeds block line ${formatOneDecimal(lines.blockLinePct)}%`,
    };
  };

  let postResetBlockTriggered = marginBlocked;
  if (resetDetected && ownedHold && plan.burstEnabled) {
    const newEpochStartMs = Math.max(burstWindowStartMs, periodStartMs);
    const postBurst = computeTelQuiet(newEpochStartMs);
    if (postBurst.sufficientSpan && postBurst.deltaPct > plan.burstLimitPct) {
      postResetBlockTriggered = true;
    }
  }
  if (
    resetDetected &&
    ownedHold &&
    quietCtx.inWindow &&
    quietCtx.hoursRemainingUntilQuietEnd !== null &&
    quietCtx.quietReservePct !== null
  ) {
    const postQuiet = computeTelQuiet(Math.max(quietWindowStartMs, periodStartMs));
    if (postQuiet.sufficientSpan && postQuiet.spanMs > 0) {
      const rate = postQuiet.deltaPct / Math.min(3, postQuiet.spanMs / ONE_HOUR_MS);
      const proj = currentUsedPct + rate * quietCtx.hoursRemainingUntilQuietEnd;
      if (proj > 100 - quietCtx.quietReservePct) {
        postResetBlockTriggered = true;
      }
    }
  }

  if (resetDetected && ownedHold && !postResetBlockTriggered) {
    return {
      previousState: budget.currentState,
      nextState: warnTriggered ? 'warning' : 'on_plan',
      stale: false,
      coreReadDegraded: false,
      resetDetected: true,
      usedPct: currentUsedPct,
      usedAmount,
      allowanceAmount: effectiveAllowanceAmount,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: burst.deltaPct,
      burstDeltaAmount: burst.amount,
      burstLimitPct: plan.burstLimitPct,
      burstLimitAmount: plan.burstLimitAmount,
      extraSharePct,
      extraAmount: extraAmountTotal,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: false,
      shouldClearHold: true,
      newCrossing: false,
      holdReasonCode: null,
      holdReasonText: null,
      clearReason: 'reset',
      activeHoldId: null,
      heldAtUsedPct: null,
      heldAtUsedAmount: null,
      details,
      warnTriggered,
      warningsSnoozed,
      warningKind: warnTriggered ? 'ahead_of_plan' : null,
      warningSummary: warnSummary,
    };
  }

  if (ownedHold) {
    return {
      previousState: budget.currentState,
      nextState: 'blocked',
      stale: false,
      coreReadDegraded: false,
      resetDetected,
      usedPct: currentUsedPct,
      usedAmount,
      allowanceAmount: effectiveAllowanceAmount,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: burst.deltaPct,
      burstDeltaAmount: burst.amount,
      burstLimitPct: plan.burstLimitPct,
      burstLimitAmount: plan.burstLimitAmount,
      extraSharePct,
      extraAmount: extraAmountTotal,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold.reasonCode,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold.id,
      heldAtUsedPct: budget.heldAtUsedPct ?? currentUsedPct,
      heldAtUsedAmount: budget.heldAtUsedAmount ?? usedAmount,
      details,
      warnTriggered,
      warningsSnoozed,
      warningKind: warnTriggered ? 'ahead_of_plan' : null,
      warningSummary: warnSummary,
    };
  }

  if (rawBlockTriggered) {
    const reason = buildReason();
    if (budget.actionOnBlock === 'warn_only') {
      return {
        previousState: budget.currentState,
        nextState: 'warning',
        stale: false,
        coreReadDegraded: false,
        resetDetected,
        usedPct: currentUsedPct,
        usedAmount,
        allowanceAmount: effectiveAllowanceAmount,
        expectedPct: lines.expectedPct,
        aheadPct,
        warnLinePct: lines.warnLinePct,
        blockLinePct: lines.blockLinePct,
        burstDeltaPct: burst.deltaPct,
        burstDeltaAmount: burst.amount,
        burstLimitPct: plan.burstLimitPct,
        burstLimitAmount: plan.burstLimitAmount,
        extraSharePct,
        extraAmount: extraAmountTotal,
        latestObservedAt: latestObservedAtIso,
        currentResetsAt: effectiveResetsAt,
        shouldSetHold: false,
        shouldClearHold: false,
        newCrossing: false,
        holdReasonCode: reason.code,
        holdReasonText: reason.text,
        clearReason: null,
        activeHoldId: null,
        heldAtUsedPct: null,
        heldAtUsedAmount: null,
        details,
        warnTriggered: true,
        warningsSnoozed,
        warningKind: 'ahead_of_plan',
        warningSummary: reason.text,
      };
    }

    if (activeReleaseWindows.length > 0) {
      const baselineAmount = typeof budget.heldAtUsedAmount === 'number' ? budget.heldAtUsedAmount : 0;
      const crossedExtra = releaseExtraAmountTotal > 0 && usedAmount > baselineAmount + releaseExtraAmountTotal;
      if (!crossedExtra) {
        return {
          previousState: budget.currentState,
          nextState: warnTriggered ? 'warning' : 'on_plan',
          stale: false,
          coreReadDegraded: false,
          resetDetected,
          usedPct: currentUsedPct,
          usedAmount,
          allowanceAmount: effectiveAllowanceAmount,
          expectedPct: lines.expectedPct,
          aheadPct,
          warnLinePct: lines.warnLinePct,
          blockLinePct: lines.blockLinePct,
          burstDeltaPct: burst.deltaPct,
          burstDeltaAmount: burst.amount,
          burstLimitPct: plan.burstLimitPct,
          burstLimitAmount: plan.burstLimitAmount,
          extraSharePct,
          extraAmount: extraAmountTotal,
          latestObservedAt: latestObservedAtIso,
          currentResetsAt: effectiveResetsAt,
          shouldSetHold: false,
          shouldClearHold: false,
          newCrossing: false,
          holdReasonCode: null,
          holdReasonText: null,
          clearReason: null,
          activeHoldId: null,
          heldAtUsedPct: budget.heldAtUsedPct,
          heldAtUsedAmount: budget.heldAtUsedAmount ?? null,
          details,
          warnTriggered,
          warningsSnoozed,
          warningKind: warnTriggered ? 'ahead_of_plan' : null,
          warningSummary: warnSummary,
        };
      }
      return {
        previousState: budget.currentState,
        nextState: 'blocked',
        stale: false,
        coreReadDegraded: false,
        resetDetected,
        usedPct: currentUsedPct,
        usedAmount,
        allowanceAmount: effectiveAllowanceAmount,
        expectedPct: lines.expectedPct,
        aheadPct,
        warnLinePct: lines.warnLinePct,
        blockLinePct: lines.blockLinePct,
        burstDeltaPct: burst.deltaPct,
        burstDeltaAmount: burst.amount,
        burstLimitPct: plan.burstLimitPct,
        burstLimitAmount: plan.burstLimitAmount,
        extraSharePct,
        extraAmount: extraAmountTotal,
        latestObservedAt: latestObservedAtIso,
        currentResetsAt: effectiveResetsAt,
        shouldSetHold: true,
        shouldClearHold: false,
        newCrossing: true,
        holdReasonCode: reason.code,
        holdReasonText: `${reason.text} (exceeded +${formatMeasureAmount(releaseExtraAmountTotal, budget.measureKind, budget.telemetrySelector)} release allowance)`.slice(0, 300),
        clearReason: null,
        activeHoldId: null,
        heldAtUsedPct: currentUsedPct,
        heldAtUsedAmount: usedAmount,
        details,
        warnTriggered: true,
        warningsSnoozed,
        warningKind: 'ahead_of_plan',
        warningSummary: warnSummary ?? reason.text,
      };
    }

    return {
      previousState: budget.currentState,
      nextState: 'blocked',
      stale: false,
      coreReadDegraded: false,
      resetDetected,
      usedPct: currentUsedPct,
      usedAmount,
      allowanceAmount: effectiveAllowanceAmount,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: burst.deltaPct,
      burstDeltaAmount: burst.amount,
      burstLimitPct: plan.burstLimitPct,
      burstLimitAmount: plan.burstLimitAmount,
      extraSharePct,
      extraAmount: extraAmountTotal,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: true,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: reason.code,
      holdReasonText: reason.text,
      clearReason: null,
      activeHoldId: null,
      heldAtUsedPct: currentUsedPct,
      heldAtUsedAmount: usedAmount,
      details,
      warnTriggered: true,
      warningsSnoozed,
      warningKind: 'ahead_of_plan',
      warningSummary: warnSummary ?? reason.text,
    };
  }

  return {
    previousState: budget.currentState,
    nextState: warnTriggered ? 'warning' : 'on_plan',
    stale: false,
    coreReadDegraded: false,
    resetDetected,
    usedPct: currentUsedPct,
    usedAmount,
    allowanceAmount: effectiveAllowanceAmount,
    expectedPct: lines.expectedPct,
    aheadPct,
    warnLinePct: lines.warnLinePct,
    blockLinePct: lines.blockLinePct,
    burstDeltaPct: burst.deltaPct,
    burstDeltaAmount: burst.amount,
    burstLimitPct: plan.burstLimitPct,
    burstLimitAmount: plan.burstLimitAmount,
    extraSharePct,
    extraAmount: extraAmountTotal,
    latestObservedAt: latestObservedAtIso,
    currentResetsAt: effectiveResetsAt,
    shouldSetHold: false,
    shouldClearHold: false,
    newCrossing: false,
    holdReasonCode: null,
    holdReasonText: null,
    clearReason: null,
    activeHoldId: null,
    heldAtUsedPct: resetDetected ? null : budget.heldAtUsedPct,
    heldAtUsedAmount: resetDetected ? null : (budget.heldAtUsedAmount ?? null),
    details,
    warnTriggered,
    warningsSnoozed,
    warningKind: warnTriggered ? 'ahead_of_plan' : null,
    warningSummary: warnSummary,
  };
}

/**
 * Pure single-connector budget evaluation decision (design §4.2, §4.3, §6.1–6.3, §6.6, C6, C9, R2-N5).
 */
export function evaluateBudgetDecision(input: EvaluateBudgetDecisionInput): BudgetEvaluationDecision {
  if (input.budget.measureKind !== 'provider_quota') {
    return evaluateTelemetryBudgetDecision(input);
  }
  const { budget, observations, openHolds, releaseWindows, nowMs } = input;
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const minBurstSpanMs = input.minBurstSpanMs ?? DEFAULT_MIN_BURST_SPAN_MS;
  const { warningsSnoozed, overrideExtraPct } = resolveOverrideState(
    input.activeOverrides ?? budget.activeOverrides ?? [],
    nowMs,
  );

  const connectorId = budget.connectorId ?? '';
  const connectorOpenHold = openHolds.find((h) => h.connectorId === connectorId && h.inForce) ?? null;
  const ownedHold =
    connectorOpenHold && budget.activeHoldId && budget.activeHoldId === connectorOpenHold.id
      ? connectorOpenHold
      : null;

  const activeReleaseWindows = releaseWindows.filter(
    (w) => w.connectorId === connectorId && w.active && (!w.until || Date.parse(w.until) > nowMs),
  );
  const matching = observations.filter((o) => matchesProviderQuotaWindow(o, { ...budget, connectorId }));
  const preliminaryExtra = Math.max(releaseWindowExtraPct(activeReleaseWindows), overrideExtraPct);

  if (input.coreReadDegraded === true) {
    return {
      previousState: budget.currentState,
      nextState: ownedHold ? 'blocked' : budget.currentState,
      stale: false,
      coreReadDegraded: true,
      resetDetected: false,
      usedPct: budget.lastUsedPct,
      expectedPct: budget.lastExpectedPct,
      aheadPct: null,
      warnLinePct: null,
      blockLinePct: null,
      burstDeltaPct: null,
      burstLimitPct: null,
      extraSharePct: preliminaryExtra,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold ? ownedHold.reasonCode : budget.activeHoldReasonCode,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold ? ownedHold.id : budget.activeHoldId,
      heldAtUsedPct: budget.heldAtUsedPct,
      details: { failOpen: true },
      warnTriggered: false,
      warningsSnoozed,
      warningKind: null,
      warningSummary: null,
    };
  }

  if (matching.length === 0) {
    return {
      previousState: budget.currentState,
      nextState: ownedHold ? 'blocked' : 'not_measured',
      stale: false,
      resetDetected: false,
      usedPct: null,
      expectedPct: null,
      aheadPct: null,
      warnLinePct: null,
      blockLinePct: null,
      burstDeltaPct: null,
      burstLimitPct: null,
      extraSharePct: preliminaryExtra,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold ? ownedHold.reasonCode : null,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold ? ownedHold.id : null,
      heldAtUsedPct: ownedHold ? budget.heldAtUsedPct : null,
      warnTriggered: false,
      warningsSnoozed,
      warningKind: null,
      warningSummary: null,
    };
  }

  const bySeries = new Map<string, QuotaObservationPoint[]>();
  for (const obs of matching) {
    const key = `${obs.providerAccountId}\u0000${obs.windowId}`;
    const arr = bySeries.get(key) ?? [];
    arr.push(obs);
    bySeries.set(key, arr);
  }
  for (const arr of bySeries.values()) {
    arr.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  }

  let latestObservedAtMs = -Infinity;
  let latestObservedAtIso: string | null = null;
  for (const arr of bySeries.values()) {
    const last = arr[arr.length - 1];
    const t = Date.parse(last.observedAt);
    if (Number.isFinite(t) && t > latestObservedAtMs) {
      latestObservedAtMs = t;
      latestObservedAtIso = last.observedAt;
    }
  }

  // Choice C9 (design §6.2): Stale observations NEVER open a block AND NEVER clear a block!
  const isStale =
    !Number.isFinite(latestObservedAtMs) ||
    nowMs - latestObservedAtMs > staleAfterMs ||
    latestObservedAtMs > nowMs + 60_000;

  if (isStale) {
    let lastKnownUsed = budget.lastUsedPct ?? 0;
    let lastKnownReset: string | null = budget.lastResetsAt;
    if (budget.periodKind === 'provider_reset') {
      lastKnownUsed = 0;
      for (const arr of bySeries.values()) {
        const last = arr[arr.length - 1];
        if (last.used >= lastKnownUsed) {
          lastKnownUsed = last.used;
          lastKnownReset = last.resetsAt ?? lastKnownReset;
        }
      }
    }
    return {
      previousState: budget.currentState,
      nextState: 'stale',
      stale: true,
      resetDetected: false,
      usedPct: round(lastKnownUsed, 2),
      expectedPct: budget.lastExpectedPct,
      aheadPct: null,
      warnLinePct: null,
      blockLinePct: null,
      burstDeltaPct: null,
      burstLimitPct: null,
      extraSharePct: preliminaryExtra,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: lastKnownReset,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold ? ownedHold.reasonCode : budget.activeHoldReasonCode,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold ? ownedHold.id : budget.activeHoldId,
      heldAtUsedPct: budget.heldAtUsedPct,
      warnTriggered: false,
      warningsSnoozed,
      warningKind: null,
      warningSummary: null,
    };
  }

  const freshSeries = [...bySeries.values()].filter((arr) => {
    const lastMs = Date.parse(arr[arr.length - 1].observedAt);
    return nowMs - lastMs <= staleAfterMs && lastMs <= nowMs + 60_000;
  });

  let primaryLatest = freshSeries[0][freshSeries[0].length - 1];
  for (const arr of freshSeries) {
    const candidate = arr[arr.length - 1];
    if (candidate.used > primaryLatest.used) {
      primaryLatest = candidate;
    }
  }

  const releaseExtraPct = releaseWindowExtraPct(activeReleaseWindows, primaryLatest.limit);
  const extraSharePct = round(releaseExtraPct + overrideExtraPct, 4);

  const providerResetsAt = primaryLatest.resetsAt ?? null;
  const windowDurationMinutes =
    primaryLatest.durationMinutes ??
    (budget.windowSelector.mode === 'window_id' ? budget.windowSelector.durationMinutes : undefined);

  const pqBounds = resolvePeriodBounds({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    windowDurationMinutes,
    nowMs,
    resetsAt: providerResetsAt,
    anchorAt: budget.anchorAt,
    createdAt: budget.createdAt,
    timezone: budget.timezone,
  });

  const plan = calculateBurnPlan({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    windowDurationMinutes,
    allowancePct: budget.allowancePct,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    timezone: budget.timezone,
    periodStartMs: pqBounds.periodStartMs,
    periodEndMs: pqBounds.periodEndMs,
    nowMs,
    resetsAt: providerResetsAt,
    anchorAt: budget.anchorAt,
    burnPlanMode: budget.burnPlanMode,
    pacePercent: budget.pacePercent,
    targetDays: budget.targetDays,
    warnMarginPts: budget.warnMarginPts,
    blockMarginPts: budget.blockMarginPts,
    burstEnabled: budget.burstEnabled,
    burstWindowHours: budget.burstWindowHours,
    burstDayFraction: budget.burstDayFraction,
    extraSharePct,
  });

  const lines = computePlanLinesAt({
    plan,
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    windowDurationMinutes,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    nowMs,
    resetsAt: providerResetsAt,
    anchorAt: budget.anchorAt,
    createdAt: budget.createdAt,
    timezone: budget.timezone,
    periodStartMs: pqBounds.periodStartMs,
    periodEndMs: pqBounds.periodEndMs,
  });

  let currentUsedPct: number;
  let effectiveResetsAt: string | null;
  if (budget.periodKind === 'provider_reset') {
    currentUsedPct = round(primaryLatest.used, 4);
    effectiveResetsAt = providerResetsAt;
  } else {
    const pStart = lines.periodStartMs ?? nowMs - plan.periodDays * 86_400_000;
    let maxInPeriod = 0;
    for (const arr of freshSeries) {
      const u = computeAnchoredPeriodUsage(arr, pStart, nowMs, windowDurationMinutes ?? 10080);
      if (u > maxInPeriod) maxInPeriod = u;
    }
    currentUsedPct = round(maxInPeriod, 4);
    effectiveResetsAt = lines.periodEndMs !== null ? new Date(lines.periodEndMs).toISOString() : null;
  }

  const burstWindowStartMs = nowMs - plan.burstWindowHours * 3_600_000;
  let maxBurst: BurstSeriesComputation = { deltaPct: 0, spanMs: 0, sufficientSpan: false, pointCount: 0 };
  for (const arr of freshSeries) {
    const b = computeResetAwareBurst(arr, burstWindowStartMs, nowMs, minBurstSpanMs);
    if (b.sufficientSpan && (!maxBurst.sufficientSpan || b.deltaPct > maxBurst.deltaPct)) {
      maxBurst = b;
    } else if (!maxBurst.sufficientSpan && b.deltaPct >= maxBurst.deltaPct) {
      maxBurst = b;
    }
  }

  let resetDetected = detectPeriodReset({
    periodKind: budget.periodKind,
    previousResetsAt: budget.lastResetsAt,
    previousUsedPct: budget.lastUsedPct,
    currentResetsAt: effectiveResetsAt,
    currentPeriodEndMs: lines.periodEndMs,
    currentUsedPct,
    latestObservedAtMs,
    nowMs,
  });

  if (!resetDetected && ownedHold && ownedHold.openedAt && lines.periodStartMs !== null) {
    const holdOpenedMs = Date.parse(ownedHold.openedAt);
    if (Number.isFinite(holdOpenedMs) && holdOpenedMs < lines.periodStartMs - 1000 && latestObservedAtMs >= lines.periodStartMs) {
      resetDetected = true;
    }
  }

  const quietCtx = evaluateQuietHoursWindow(budget, nowMs);
  const quietWindowStartMs = nowMs - QUIET_RATE_WINDOW_MS;
  let quietHoursBlocked = false;
  let quietProjectedPct: number | null = null;
  let quietRatePerHourPct = 0;
  let quietThresholdPct: number | null = null;
  if (quietCtx.inWindow && quietCtx.hoursRemainingUntilQuietEnd !== null && quietCtx.quietReservePct !== null) {
    let anyQuietSpan = false;
    let bestRate = 0;
    for (const arr of freshSeries) {
      const q = computeResetAwareBurst(arr, quietWindowStartMs, nowMs, minBurstSpanMs);
      if (q.sufficientSpan && q.spanMs > 0) {
        anyQuietSpan = true;
        const r = q.deltaPct / Math.min(3, q.spanMs / ONE_HOUR_MS);
        if (r > bestRate) bestRate = r;
      }
    }
    if (anyQuietSpan) {
      quietRatePerHourPct = round(bestRate, 6);
      quietProjectedPct = round(currentUsedPct + quietRatePerHourPct * quietCtx.hoursRemainingUntilQuietEnd, 4);
      quietThresholdPct = round(plan.effectiveAllowancePct - quietCtx.quietReservePct, 4);
      quietHoursBlocked = quietProjectedPct > quietThresholdPct;
    }
  }

  const aheadPct = round(currentUsedPct - lines.expectedPct, 4);
  const marginBlocked = currentUsedPct > lines.blockLinePct;
  const burstBlocked = plan.burstEnabled && maxBurst.sufficientSpan && maxBurst.deltaPct > plan.burstLimitPct;
  const rawBlockTriggered = marginBlocked || burstBlocked || quietHoursBlocked;
  const warnTriggered = currentUsedPct > lines.warnLinePct;

  const safeName = budget.name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const warnSummary = warnTriggered
    ? `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% used exceeds warn line ${formatOneDecimal(lines.warnLinePct)}% (plan ${formatOneDecimal(lines.expectedPct)}%)`
    : null;

  const buildReason = (): { code: string; text: string } => {
    if (marginBlocked) {
      return {
        code: 'budget-block-margin',
        text: `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% used exceeds block line ${formatOneDecimal(lines.blockLinePct)}% (plan ${formatOneDecimal(lines.expectedPct)}% + ${formatOneDecimal(plan.blockMarginPts)} pts)`,
      };
    }
    if (burstBlocked) {
      return {
        code: 'budget-burst',
        text: `Budget "${safeName}": burst ${formatOneDecimal(maxBurst.deltaPct)}% in ${formatOneDecimal(plan.burstWindowHours)}h exceeds ${formatOneDecimal(plan.burstLimitPct)}% limit (${formatOneDecimal(currentUsedPct)}% used)`,
      };
    }
    if (quietHoursBlocked) {
      return {
        code: 'quiet_hours_reserve',
        text: `Budget "${safeName}": projected ${formatOneDecimal(quietProjectedPct ?? currentUsedPct)}% at quiet end exceeds ${formatOneDecimal(quietThresholdPct ?? 90)}% (${formatOneDecimal(quietCtx.quietReservePct ?? 10)}% reserve)`,
      };
    }
    return {
      code: 'budget-block-margin',
      text: `Budget "${safeName}": ${formatOneDecimal(currentUsedPct)}% used exceeds block line ${formatOneDecimal(lines.blockLinePct)}% (plan ${formatOneDecimal(lines.expectedPct)}% + ${formatOneDecimal(plan.blockMarginPts)} pts)`,
    };
  };

  let postResetBlockTriggered = marginBlocked;
  if (resetDetected && ownedHold) {
    const prevResetMs = budget.lastResetsAt ? Date.parse(budget.lastResetsAt) : NaN;
    const holdOpenedMs = ownedHold.openedAt ? Date.parse(ownedHold.openedAt) : NaN;
    const newEpochStartMs =
      lines.periodStartMs !== null && Number.isFinite(holdOpenedMs) && holdOpenedMs < lines.periodStartMs
        ? lines.periodStartMs
        : Number.isFinite(prevResetMs)
          ? prevResetMs
          : Number.isFinite(holdOpenedMs)
            ? holdOpenedMs
            : burstWindowStartMs;
    if (plan.burstEnabled) {
      let postResetBurstMax = 0;
      let postResetSpanOk = false;
      for (const arr of freshSeries) {
        const b = computeResetAwareBurst(arr, Math.max(burstWindowStartMs, newEpochStartMs), nowMs, minBurstSpanMs);
        if (b.sufficientSpan && b.deltaPct > postResetBurstMax) {
          postResetBurstMax = b.deltaPct;
          postResetSpanOk = true;
        }
      }
      if (postResetSpanOk && postResetBurstMax > plan.burstLimitPct) {
        postResetBlockTriggered = true;
      }
    }
    if (quietCtx.inWindow && quietCtx.hoursRemainingUntilQuietEnd !== null && quietCtx.quietReservePct !== null) {
      let postQuietSpanOk = false;
      let postQuietMaxRate = 0;
      for (const arr of freshSeries) {
        const q = computeResetAwareBurst(arr, Math.max(quietWindowStartMs, newEpochStartMs), nowMs, minBurstSpanMs);
        if (q.sufficientSpan && q.spanMs > 0) {
          postQuietSpanOk = true;
          const r = q.deltaPct / Math.min(3, q.spanMs / ONE_HOUR_MS);
          if (r > postQuietMaxRate) postQuietMaxRate = r;
        }
      }
      if (postQuietSpanOk && currentUsedPct + postQuietMaxRate * quietCtx.hoursRemainingUntilQuietEnd > plan.effectiveAllowancePct - quietCtx.quietReservePct) {
        postResetBlockTriggered = true;
      }
    }
  }

  if (resetDetected && ownedHold && !postResetBlockTriggered) {
    return {
      previousState: budget.currentState,
      nextState: warnTriggered ? 'warning' : 'on_plan',
      stale: false,
      resetDetected: true,
      usedPct: currentUsedPct,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: maxBurst.deltaPct,
      burstLimitPct: plan.burstLimitPct,
      extraSharePct,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: false,
      shouldClearHold: true,
      newCrossing: false,
      holdReasonCode: null,
      holdReasonText: null,
      clearReason: 'reset',
      activeHoldId: null,
      heldAtUsedPct: null,
      warnTriggered,
      warningsSnoozed,
      warningKind: warnTriggered ? 'ahead_of_plan' : null,
      warningSummary: warnSummary,
    };
  }

  if (ownedHold) {
    return {
      previousState: budget.currentState,
      nextState: 'blocked',
      stale: false,
      resetDetected,
      usedPct: currentUsedPct,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: maxBurst.deltaPct,
      burstLimitPct: plan.burstLimitPct,
      extraSharePct,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: false,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: ownedHold.reasonCode,
      holdReasonText: null,
      clearReason: null,
      activeHoldId: ownedHold.id,
      heldAtUsedPct: budget.heldAtUsedPct ?? currentUsedPct,
      warnTriggered,
      warningsSnoozed,
      warningKind: warnTriggered ? 'ahead_of_plan' : null,
      warningSummary: warnSummary,
    };
  }

  if (rawBlockTriggered) {
    const reason = buildReason();
    if (budget.actionOnBlock === 'warn_only') {
      return {
        previousState: budget.currentState,
        nextState: 'warning',
        stale: false,
        resetDetected,
        usedPct: currentUsedPct,
        expectedPct: lines.expectedPct,
        aheadPct,
        warnLinePct: lines.warnLinePct,
        blockLinePct: lines.blockLinePct,
        burstDeltaPct: maxBurst.deltaPct,
        burstLimitPct: plan.burstLimitPct,
        extraSharePct,
        latestObservedAt: latestObservedAtIso,
        currentResetsAt: effectiveResetsAt,
        shouldSetHold: false,
        shouldClearHold: false,
        newCrossing: false,
        holdReasonCode: reason.code,
        holdReasonText: reason.text,
        clearReason: null,
        activeHoldId: null,
        heldAtUsedPct: null,
        warnTriggered: true,
        warningsSnoozed,
        warningKind: 'ahead_of_plan',
        warningSummary: reason.text,
      };
    }

    if (activeReleaseWindows.length > 0) {
      const latestReleaseAtMs = activeReleaseWindows.reduce((latest, w) => {
        const t = w.releasedAt ? Date.parse(w.releasedAt) : NaN;
        return Number.isFinite(t) && t > latest ? t : latest;
      }, -Infinity);
      const baselineUsed = resolveReleaseBaseline(
        budget.heldAtUsedPct,
        freshSeries,
        latestReleaseAtMs,
        budget.lastUsedPct,
      );
      let postReleaseDelta = currentUsedPct - baselineUsed;
      if (Number.isFinite(latestReleaseAtMs)) {
        for (const arr of freshSeries) {
          const post = computeResetAwareBurst(arr, latestReleaseAtMs, nowMs, 0);
          if (post.deltaPct > postReleaseDelta) postReleaseDelta = post.deltaPct;
        }
      }
      const crossedExtra =
        releaseExtraPct > 0 && currentUsedPct > baselineUsed + releaseExtraPct && postReleaseDelta > releaseExtraPct;
      if (!crossedExtra) {
        return {
          previousState: budget.currentState,
          nextState: warnTriggered ? 'warning' : 'on_plan',
          stale: false,
          resetDetected,
          usedPct: currentUsedPct,
          expectedPct: lines.expectedPct,
          aheadPct,
          warnLinePct: lines.warnLinePct,
          blockLinePct: lines.blockLinePct,
          burstDeltaPct: maxBurst.deltaPct,
          burstLimitPct: plan.burstLimitPct,
          extraSharePct,
          latestObservedAt: latestObservedAtIso,
          currentResetsAt: effectiveResetsAt,
          shouldSetHold: false,
          shouldClearHold: false,
          newCrossing: false,
          holdReasonCode: null,
          holdReasonText: null,
          clearReason: null,
          activeHoldId: null,
          heldAtUsedPct: budget.heldAtUsedPct,
          warnTriggered,
          warningsSnoozed,
          warningKind: warnTriggered ? 'ahead_of_plan' : null,
          warningSummary: warnSummary,
        };
      }
      return {
        previousState: budget.currentState,
        nextState: 'blocked',
        stale: false,
        resetDetected,
        usedPct: currentUsedPct,
        expectedPct: lines.expectedPct,
        aheadPct,
        warnLinePct: lines.warnLinePct,
        blockLinePct: lines.blockLinePct,
        burstDeltaPct: maxBurst.deltaPct,
        burstLimitPct: plan.burstLimitPct,
        extraSharePct,
        latestObservedAt: latestObservedAtIso,
        currentResetsAt: effectiveResetsAt,
        shouldSetHold: true,
        shouldClearHold: false,
        newCrossing: true,
        holdReasonCode: reason.code,
        holdReasonText: `${reason.text} (exceeded +${formatOneDecimal(releaseExtraPct)}% release allowance)`.slice(0, 300),
        clearReason: null,
        activeHoldId: null,
        heldAtUsedPct: currentUsedPct,
        warnTriggered: true,
        warningsSnoozed,
        warningKind: 'ahead_of_plan',
        warningSummary: warnSummary ?? reason.text,
      };
    }

    return {
      previousState: budget.currentState,
      nextState: 'blocked',
      stale: false,
      resetDetected,
      usedPct: currentUsedPct,
      expectedPct: lines.expectedPct,
      aheadPct,
      warnLinePct: lines.warnLinePct,
      blockLinePct: lines.blockLinePct,
      burstDeltaPct: maxBurst.deltaPct,
      burstLimitPct: plan.burstLimitPct,
      extraSharePct,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: effectiveResetsAt,
      shouldSetHold: true,
      shouldClearHold: false,
      newCrossing: false,
      holdReasonCode: reason.code,
      holdReasonText: reason.text,
      clearReason: null,
      activeHoldId: null,
      heldAtUsedPct: currentUsedPct,
      warnTriggered: true,
      warningsSnoozed,
      warningKind: 'ahead_of_plan',
      warningSummary: warnSummary ?? reason.text,
    };
  }

  return {
    previousState: budget.currentState,
    nextState: warnTriggered ? 'warning' : 'on_plan',
    stale: false,
    resetDetected,
    usedPct: currentUsedPct,
    expectedPct: lines.expectedPct,
    aheadPct,
    warnLinePct: lines.warnLinePct,
    blockLinePct: lines.blockLinePct,
    burstDeltaPct: maxBurst.deltaPct,
    burstLimitPct: plan.burstLimitPct,
    extraSharePct,
    latestObservedAt: latestObservedAtIso,
    currentResetsAt: effectiveResetsAt,
    shouldSetHold: false,
    shouldClearHold: false,
    newCrossing: false,
    holdReasonCode: null,
    holdReasonText: null,
    clearReason: null,
    activeHoldId: null,
    heldAtUsedPct: resetDetected ? null : budget.heldAtUsedPct,
    warnTriggered,
    warningsSnoozed,
    warningKind: warnTriggered ? 'ahead_of_plan' : null,
    warningSummary: warnSummary,
  };
}

// ─────────────────────── Group Budget Evaluation (§5, C7, C8, N2, N4, R2-N4) ───────────────────────

export interface GroupEvaluationDecision {
  previousState: BudgetState;
  nextState: BudgetState;
  stale: boolean;
  resetDetected: boolean;
  poolSnapshot: GroupPoolSnapshot | null;
  usedPct: number | null;
  expectedPct: number | null;
  aheadPct: number | null;
  burstDeltaPct: number | null;
  burstLimitPct: number | null;
  extraSharePct: number;
  latestObservedAt: string | null;
  currentResetsAt: string | null;
  /** Connectors to call `coreClient.setHoldBatch` on (sorted). */
  setHoldConnectorIds: string[];
  setHoldNewCrossing: boolean;
  holdReasonCode: string | null;
  holdReasonText: string | null;
  /** Connectors whose plugin hold should be cleared with `reason: 'reset'` (sorted). */
  clearHoldConnectorIds: string[];
  /** Connectors already holding active Core holds owned by this budget that remain held. */
  keptHoldConnectorIds: string[];
  /** Per-member used% snapshot for persisting `budget_member_holds.held_at_used_pct`. */
  memberUsedByConnector: Record<string, number>;
  warningsSnoozed: boolean;
  warnTriggered: boolean;
  warningKind: WarningKind | null;
  warningSummary: string | null;
}

function latestSeriesResetMs(
  memberSeries: readonly (readonly QuotaObservationPoint[])[],
  windowStartMs: number,
  nowMs: number,
): number | null {
  let latestMs: number | null = null;
  for (const arr of memberSeries) {
    for (let i = 1; i < arr.length; i += 1) {
      const currMs = Date.parse(arr[i].observedAt);
      if (!Number.isFinite(currMs) || currMs < windowStartMs - 1000 || currMs > nowMs + 60_000) continue;
      if (isSeriesResetTransition(arr[i - 1], arr[i])) {
        if (latestMs === null || currMs > latestMs) {
          latestMs = currMs;
        }
      }
    }
  }
  return latestMs;
}

function resolveMemberResetAfterHold(
  memberSeries: readonly (readonly QuotaObservationPoint[])[],
  heldSinceMs: number,
  heldAtUsedPct: number | null,
  currentUsedPct: number,
  nowMs: number,
): { resetDetected: boolean; resetEpochMs: number | null } {
  const transitionMs = latestSeriesResetMs(memberSeries, heldSinceMs, nowMs);
  if (transitionMs !== null) {
    return { resetDetected: true, resetEpochMs: transitionMs };
  }
  if (typeof heldAtUsedPct === 'number' && Number.isFinite(heldAtUsedPct)) {
    if (heldAtUsedPct - currentUsedPct > RESET_DROP_THRESHOLD_PTS) {
      let inferredResetMs: number | null = null;
      for (const arr of memberSeries) {
        for (const pt of arr) {
          const t = Date.parse(pt.observedAt);
          if (Number.isFinite(t) && t >= heldSinceMs - 1000 && pt.used <= currentUsedPct + RESET_DROP_THRESHOLD_PTS) {
            if (inferredResetMs === null || t < inferredResetMs) inferredResetMs = t;
          }
        }
      }
      return { resetDetected: true, resetEpochMs: inferredResetMs ?? heldSinceMs };
    }
  }
  return { resetDetected: false, resetEpochMs: null };
}

/**
 * Pure group budget evaluator (design §5, C7, C8, N2, N4, R2-N4, R2-N5):
 *  - Pool remaining = sum_members(max(0, 100 - memberUsedPct)), reset-aware per member;
 *  - 6h positive-delta burn rate across all members;
 *  - Earliest upcoming `resetsAt > now` strictly among members with `memberUsedPct > 0` (R2-N4);
 *  - Warn if projected run-out > 12h before that reset;
 *  - Block if projected run-out > 2h before that reset OR immediately if poolRemainingPts < 10;
 *  - Per-member 3h burst always on with `memberPlannedDailyBurn = (memberCount * allowancePct) / periodDays`;
 *  - `ahead_member` holds bursting/ahead member(s); `whole_group` holds EVERY member atomically (N2).
 */
export function evaluateGroupBudgetDecision(input: {
  budget: BudgetDefinition;
  group: BudgetGroup;
  observations: readonly QuotaObservationPoint[];
  openHolds: readonly OpenCoreHoldInfo[];
  releaseWindows: readonly ReleaseWindowInfo[];
  memberHolds: readonly BudgetMemberHold[];
  activeOverrides?: readonly BudgetOverride[];
  nowMs: number;
  staleAfterMs?: number;
  minBurstSpanMs?: number;
  coreReadDegraded?: boolean;
}): GroupEvaluationDecision {
  const { budget, group, observations, openHolds, releaseWindows, memberHolds, nowMs } = input;
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const minBurstSpanMs = input.minBurstSpanMs ?? DEFAULT_MIN_BURST_SPAN_MS;
  const { warningsSnoozed, overrideExtraPct } = resolveOverrideState(
    input.activeOverrides ?? budget.activeOverrides ?? [],
    nowMs,
  );

  const memberIds = group.members.map((m) => m.connectorId.toLowerCase()).sort();
  const memberCount = memberIds.length;

  const openHoldByConnector = new Map<string, OpenCoreHoldInfo>();
  for (const h of openHolds) {
    if (h.inForce) openHoldByConnector.set(h.connectorId, h);
  }
  const ownedHoldByConnector = new Map<string, { hold: OpenCoreHoldInfo; record: BudgetMemberHold }>();
  for (const rec of memberHolds) {
    const cid = rec.connectorId.toLowerCase();
    const open = openHoldByConnector.get(cid);
    if (open && (!rec.coreHoldId || rec.coreHoldId === open.id)) {
      ownedHoldByConnector.set(cid, { hold: open, record: rec });
    }
  }

  if (input.coreReadDegraded === true) {
    return {
      previousState: budget.currentState,
      nextState: ownedHoldByConnector.size > 0 ? 'blocked' : budget.currentState,
      stale: false,
      resetDetected: false,
      poolSnapshot: null,
      usedPct: budget.lastUsedPct,
      expectedPct: budget.lastExpectedPct,
      aheadPct: null,
      burstDeltaPct: budget.lastBurstDeltaPct,
      burstLimitPct: null,
      extraSharePct: overrideExtraPct,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      setHoldConnectorIds: [],
      setHoldNewCrossing: false,
      holdReasonCode: budget.activeHoldReasonCode,
      holdReasonText: null,
      clearHoldConnectorIds: [],
      keptHoldConnectorIds: [...ownedHoldByConnector.keys()].sort(),
      memberUsedByConnector: {},
      warningsSnoozed,
      warnTriggered: false,
      warningKind: null,
      warningSummary: null,
    };
  }

  if (memberCount === 0) {
    return {
      previousState: budget.currentState,
      nextState: ownedHoldByConnector.size > 0 ? 'blocked' : 'not_measured',
      stale: false,
      resetDetected: false,
      poolSnapshot: null,
      usedPct: null,
      expectedPct: null,
      aheadPct: null,
      burstDeltaPct: null,
      burstLimitPct: null,
      extraSharePct: overrideExtraPct,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      setHoldConnectorIds: [],
      setHoldNewCrossing: false,
      holdReasonCode: null,
      holdReasonText: null,
      clearHoldConnectorIds: [],
      keptHoldConnectorIds: [...ownedHoldByConnector.keys()].sort(),
      memberUsedByConnector: {},
      warningsSnoozed,
      warnTriggered: false,
      warningKind: null,
      warningSummary: null,
    };
  }

  interface MemberEvalInternal {
    connectorId: string;
    hasObs: boolean;
    stale: boolean;
    latestObservedAtMs: number;
    latestObservedAtIso: string | null;
    usedPct: number | null;
    remainingPct: number;
    burn6hPct: number;
    targetBurn6hPct: number;
    min6hObsMs: number;
    max6hObsMs: number;
    burst3hPct: number;
    burstSufficientSpan: boolean;
    burstLimitPct: number;
    burstTriggered: boolean;
    resetsAt: string | null;
    resetsAtMs: number | null;
    freshSeries: QuotaObservationPoint[][];
    resetDetected: boolean;
    limitVal: number;
    quiet3hDeltaPct: number;
    quiet3hRatePerHourPct: number;
    quiet3hSpanOk: boolean;
    min3hObsMs: number;
    max3hObsMs: number;
    quietTriggered: boolean;
  }

  const quietCtx = evaluateQuietHoursWindow(budget, nowMs);
  const quietWindowStartMs = nowMs - QUIET_RATE_WINDOW_MS;
  const burn6hWindowStartMs = nowMs - POOL_BURN_WINDOW_MS;
  const burstWindowStartMs = nowMs - budget.burstWindowHours * 3_600_000;
  const fallbackGroupPlan = calculateBurnPlan({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    allowancePct: budget.allowancePct,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    timezone: budget.timezone,
    nowMs,
    anchorAt: budget.anchorAt,
    burnPlanMode: budget.burnPlanMode,
    pacePercent: budget.pacePercent,
    targetDays: budget.targetDays,
    burstEnabled: budget.burstEnabled,
    burstWindowHours: budget.burstWindowHours,
    burstDayFraction: budget.burstDayFraction,
    extraSharePct: overrideExtraPct,
    memberCount,
  });
  const memberUsedByConnector: Record<string, number> = {};
  const memberEvals: MemberEvalInternal[] = [];

  for (const cid of memberIds) {
    const memberPseudoBudget = { ...budget, connectorId: cid };
    const matching = observations.filter((o) => matchesProviderQuotaWindow(o, memberPseudoBudget));

    if (matching.length === 0) {
      memberEvals.push({
        connectorId: cid,
        hasObs: false,
        stale: false,
        latestObservedAtMs: -Infinity,
        latestObservedAtIso: null,
        usedPct: null,
        remainingPct: 0,
        burn6hPct: 0,
        targetBurn6hPct: 0,
        min6hObsMs: Infinity,
        max6hObsMs: -Infinity,
        burst3hPct: 0,
        burstSufficientSpan: false,
        burstLimitPct: fallbackGroupPlan.burstLimitPct,
        burstTriggered: false,
        resetsAt: null,
        resetsAtMs: null,
        freshSeries: [],
        resetDetected: false,
        limitVal: 100,
        quiet3hDeltaPct: 0,
        quiet3hRatePerHourPct: 0,
        quiet3hSpanOk: false,
        min3hObsMs: Infinity,
        max3hObsMs: -Infinity,
        quietTriggered: false,
      });
      continue;
    }

    const bySeries = new Map<string, QuotaObservationPoint[]>();
    for (const obs of matching) {
      const key = `${obs.providerAccountId}\u0000${obs.windowId}`;
      const arr = bySeries.get(key) ?? [];
      arr.push(obs);
      bySeries.set(key, arr);
    }
    let latestMs = -Infinity;
    let latestIso: string | null = null;
    for (const arr of bySeries.values()) {
      arr.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
      const last = arr[arr.length - 1];
      const t = Date.parse(last.observedAt);
      if (Number.isFinite(t) && t > latestMs) {
        latestMs = t;
        latestIso = last.observedAt;
      }
    }

    const memberStale =
      !Number.isFinite(latestMs) ||
      nowMs - latestMs > staleAfterMs ||
      latestMs > nowMs + 60_000;

    if (memberStale) {
      let lastKnownUsed = 0;
      let lastKnownReset: string | null = null;
      for (const arr of bySeries.values()) {
        const last = arr[arr.length - 1];
        if (last.used >= lastKnownUsed) {
          lastKnownUsed = last.used;
          lastKnownReset = last.resetsAt ?? lastKnownReset;
        }
      }
      const rem = Math.max(0, 100 - lastKnownUsed);
      memberUsedByConnector[cid] = round(lastKnownUsed, 4);
      memberEvals.push({
        connectorId: cid,
        hasObs: true,
        stale: true,
        latestObservedAtMs: latestMs,
        latestObservedAtIso: latestIso,
        usedPct: round(lastKnownUsed, 4),
        remainingPct: round(rem, 4),
        burn6hPct: 0,
        targetBurn6hPct: 0,
        min6hObsMs: Infinity,
        max6hObsMs: -Infinity,
        burst3hPct: 0,
        burstSufficientSpan: false,
        burstLimitPct: fallbackGroupPlan.burstLimitPct,
        burstTriggered: false,
        resetsAt: lastKnownReset,
        resetsAtMs: lastKnownReset && Number.isFinite(Date.parse(lastKnownReset)) ? Date.parse(lastKnownReset) : null,
        freshSeries: [],
        resetDetected: false,
        limitVal: 100,
        quiet3hDeltaPct: 0,
        quiet3hRatePerHourPct: 0,
        quiet3hSpanOk: false,
        min3hObsMs: Infinity,
        max3hObsMs: -Infinity,
        quietTriggered: false,
      });
      continue;
    }

    const freshSeries = [...bySeries.values()].filter((arr) => {
      const lastMs = Date.parse(arr[arr.length - 1].observedAt);
      return nowMs - lastMs <= staleAfterMs && lastMs <= nowMs + 60_000;
    });

    let primaryLatest = freshSeries[0][freshSeries[0].length - 1];
    for (const arr of freshSeries) {
      const cand = arr[arr.length - 1];
      if (cand.used > primaryLatest.used) primaryLatest = cand;
    }

    const usedPct = round(primaryLatest.used, 4);
    const remainingPct = round(Math.max(0, 100 - usedPct), 4);
    memberUsedByConnector[cid] = usedPct;

    const resetsAt = primaryLatest.resetsAt ?? null;
    const resetsAtMs = resetsAt && Number.isFinite(Date.parse(resetsAt)) ? Date.parse(resetsAt) : null;

    const windowDurationMinutes =
      primaryLatest.durationMinutes ??
      (budget.windowSelector.mode === 'window_id' ? budget.windowSelector.durationMinutes : undefined);
    const memberPlan = calculateBurnPlan({
      periodKind: budget.periodKind,
      monthlyMode: budget.monthlyMode,
      customPeriodDays: budget.customPeriodDays,
      windowDurationMinutes,
      allowancePct: budget.allowancePct,
      workingDaysWeights: budget.workingDaysWeights,
      planStartOffsetPct: budget.planStartOffsetPct,
      timezone: budget.timezone,
      nowMs,
      resetsAt,
      anchorAt: budget.anchorAt,
      burnPlanMode: budget.burnPlanMode,
      pacePercent: budget.pacePercent,
      targetDays: budget.targetDays,
      burstEnabled: budget.burstEnabled,
      burstWindowHours: budget.burstWindowHours,
      burstDayFraction: budget.burstDayFraction,
      extraSharePct: overrideExtraPct,
      memberCount,
    });
    const memberBurstLimitPct = memberPlan.burstLimitPct;

    // Resolve per-member reset epoch FIRST so pre-reset burst/burn deltas never block reset clears (§6.3, N4).
    const owned = ownedHoldByConnector.get(cid);
    let memberReset = false;
    let resetEpochMs: number | null = null;
    if (owned) {
      const holdOpenedMs = Date.parse(owned.hold.openedAt ?? owned.record.openedAt);
      const resetRes = resolveMemberResetAfterHold(
        freshSeries,
        Number.isFinite(holdOpenedMs) ? holdOpenedMs : nowMs,
        owned.record.heldAtUsedPct,
        usedPct,
        nowMs,
      );
      memberReset = resetRes.resetDetected;
      resetEpochMs = resetRes.resetEpochMs;
    }

    const effectiveBurn6hStartMs =
      memberReset && resetEpochMs !== null ? Math.max(burn6hWindowStartMs, resetEpochMs) : burn6hWindowStartMs;
    const effectiveBurstStartMs =
      memberReset && resetEpochMs !== null ? Math.max(burstWindowStartMs, resetEpochMs) : burstWindowStartMs;
    const unheldResetMs = !memberReset ? latestSeriesResetMs(freshSeries, burn6hWindowStartMs, nowMs) : null;
    const effectiveTargetBurn6hStartMs =
      unheldResetMs !== null ? Math.max(effectiveBurn6hStartMs, unheldResetMs) : effectiveBurn6hStartMs;

    let memberBurn6h = 0;
    let targetBurn6h = 0;
    let min6hObsMs = Infinity;
    let max6hObsMs = -Infinity;
    for (const arr of freshSeries) {
      const in6h = arr.filter((o) => {
        const t = Date.parse(o.observedAt);
        return Number.isFinite(t) && t >= effectiveBurn6hStartMs && t <= nowMs + 60_000;
      });
      if (in6h.length > 0) {
        const tFirst = Date.parse(in6h[0].observedAt);
        const tLast = Date.parse(in6h[in6h.length - 1].observedAt);
        if (tFirst < min6hObsMs) min6hObsMs = tFirst;
        if (tLast > max6hObsMs) max6hObsMs = tLast;
      }
      const d6 = sumPositiveDeltasResetAware(in6h);
      if (d6 > memberBurn6h) memberBurn6h = d6;

      const inTarget6h =
        effectiveTargetBurn6hStartMs === effectiveBurn6hStartMs
          ? in6h
          : arr.filter((o) => {
              const t = Date.parse(o.observedAt);
              return Number.isFinite(t) && t >= effectiveTargetBurn6hStartMs && t <= nowMs + 60_000;
            });
      const dt6 = sumPositiveDeltasResetAware(inTarget6h);
      if (dt6 > targetBurn6h) targetBurn6h = dt6;
    }

    let maxBurst: BurstSeriesComputation = { deltaPct: 0, spanMs: 0, sufficientSpan: false, pointCount: 0 };
    for (const arr of freshSeries) {
      const b = computeResetAwareBurst(arr, effectiveBurstStartMs, nowMs, minBurstSpanMs);
      if (b.sufficientSpan && (!maxBurst.sufficientSpan || b.deltaPct > maxBurst.deltaPct)) {
        maxBurst = b;
      } else if (!maxBurst.sufficientSpan && b.deltaPct >= maxBurst.deltaPct) {
        maxBurst = b;
      }
    }
    const burstTriggered = budget.burstEnabled && maxBurst.sufficientSpan && maxBurst.deltaPct > memberBurstLimitPct;

    const effectiveQuietStartMs =
      memberReset && resetEpochMs !== null ? Math.max(quietWindowStartMs, resetEpochMs) : quietWindowStartMs;
    let quiet3hDeltaPct = 0;
    let quiet3hRatePerHourPct = 0;
    let quiet3hSpanOk = false;
    let min3hObsMs = Infinity;
    let max3hObsMs = -Infinity;
    for (const arr of freshSeries) {
      const in3h = arr.filter((o) => {
        const t = Date.parse(o.observedAt);
        return Number.isFinite(t) && t >= effectiveQuietStartMs && t <= nowMs + 60_000;
      });
      if (in3h.length > 0) {
        const tf = Date.parse(in3h[0].observedAt);
        const tl = Date.parse(in3h[in3h.length - 1].observedAt);
        if (tf < min3hObsMs) min3hObsMs = tf;
        if (tl > max3hObsMs) max3hObsMs = tl;
      }
      const q = computeResetAwareBurst(arr, effectiveQuietStartMs, nowMs, minBurstSpanMs);
      if (q.deltaPct > quiet3hDeltaPct) quiet3hDeltaPct = q.deltaPct;
      if (q.sufficientSpan && q.spanMs > 0) {
        quiet3hSpanOk = true;
        const r = q.deltaPct / Math.min(3, q.spanMs / ONE_HOUR_MS);
        if (r > quiet3hRatePerHourPct) quiet3hRatePerHourPct = r;
      }
    }
    const memberQuietThresholdPct = budget.allowancePct + overrideExtraPct - (quietCtx.quietReservePct ?? 10);
    const quietTriggered =
      quietCtx.inWindow &&
      quiet3hSpanOk &&
      quietCtx.hoursRemainingUntilQuietEnd !== null &&
      usedPct + quiet3hRatePerHourPct * quietCtx.hoursRemainingUntilQuietEnd > memberQuietThresholdPct;

    memberEvals.push({
      connectorId: cid,
      hasObs: true,
      stale: false,
      latestObservedAtMs: latestMs,
      latestObservedAtIso: latestIso,
      usedPct,
      remainingPct,
      burn6hPct: round(memberBurn6h, 4),
      targetBurn6hPct: round(targetBurn6h, 4),
      min6hObsMs,
      max6hObsMs,
      burst3hPct: maxBurst.deltaPct,
      burstSufficientSpan: maxBurst.sufficientSpan,
      burstLimitPct: memberBurstLimitPct,
      burstTriggered,
      resetsAt,
      resetsAtMs,
      freshSeries,
      resetDetected: memberReset,
      limitVal: primaryLatest.limit,
      quiet3hDeltaPct: round(quiet3hDeltaPct, 4),
      quiet3hRatePerHourPct: round(quiet3hRatePerHourPct, 6),
      quiet3hSpanOk,
      min3hObsMs,
      max3hObsMs,
      quietTriggered,
    });
  }

  const measuredMembers = memberEvals.filter((m) => m.hasObs);
  const freshMembers = memberEvals.filter((m) => m.hasObs && !m.stale);

  if (measuredMembers.length === 0) {
    return {
      previousState: budget.currentState,
      nextState: ownedHoldByConnector.size > 0 ? 'blocked' : 'not_measured',
      stale: false,
      resetDetected: false,
      poolSnapshot: null,
      usedPct: null,
      expectedPct: null,
      aheadPct: null,
      burstDeltaPct: null,
      burstLimitPct: memberEvals[0]?.burstLimitPct ?? null,
      extraSharePct: overrideExtraPct,
      latestObservedAt: budget.lastObservedAt,
      currentResetsAt: budget.lastResetsAt,
      setHoldConnectorIds: [],
      setHoldNewCrossing: false,
      holdReasonCode: null,
      holdReasonText: null,
      clearHoldConnectorIds: [],
      keptHoldConnectorIds: [...ownedHoldByConnector.keys()].sort(),
      memberUsedByConnector,
      warningsSnoozed,
      warnTriggered: false,
      warningKind: null,
      warningSummary: null,
    };
  }

  let latestObservedAtMs = -Infinity;
  let latestObservedAtIso: string | null = null;
  for (const m of measuredMembers) {
    if (m.latestObservedAtMs > latestObservedAtMs) {
      latestObservedAtMs = m.latestObservedAtMs;
      latestObservedAtIso = m.latestObservedAtIso;
    }
  }

  // C9: if all measured members are stale, never open and never clear holds.
  if (freshMembers.length === 0) {
    const stalePool = round(measuredMembers.reduce((s, m) => s + m.remainingPct, 0), 4);
    const avgUsed = round(measuredMembers.reduce((s, m) => s + (m.usedPct ?? 0), 0) / measuredMembers.length, 2);
    return {
      previousState: budget.currentState,
      nextState: 'stale',
      stale: true,
      resetDetected: false,
      poolSnapshot: {
        poolRemainingPts: stalePool,
        burnRatePerHourPct: 0,
        projectedRunoutAt: null,
        earliestRefillResetAt: null,
        shortfallHours: null,
        blockScope: group.blockScope,
        memberCount,
        members: memberEvals.map((m) => ({
          connectorId: m.connectorId,
          usedPct: m.usedPct,
          remainingPct: m.remainingPct,
          burn6hPct: m.burn6hPct,
          burst3hPct: m.burst3hPct,
          burstLimitPct: m.burstLimitPct,
          burstTriggered: false,
          resetsAt: m.resetsAt,
          stale: m.stale,
        })),
      },
      usedPct: avgUsed,
      expectedPct: budget.lastExpectedPct,
      aheadPct: null,
      burstDeltaPct: null,
      burstLimitPct: memberEvals[0]?.burstLimitPct ?? null,
      extraSharePct: overrideExtraPct,
      latestObservedAt: latestObservedAtIso,
      currentResetsAt: budget.lastResetsAt,
      setHoldConnectorIds: [],
      setHoldNewCrossing: false,
      holdReasonCode: null,
      holdReasonText: null,
      clearHoldConnectorIds: [],
      keptHoldConnectorIds: [...ownedHoldByConnector.keys()].sort(),
      memberUsedByConnector,
      warningsSnoozed,
      warnTriggered: false,
      warningKind: null,
      warningSummary: null,
    };
  }

  // Pool math (§5, N4, R2-N4)
  const poolRemainingPts = round(measuredMembers.reduce((sum, m) => sum + m.remainingPct, 0), 4);
  const effectivePoolRemainingPts = round(poolRemainingPts + overrideExtraPct, 4);
  const totalBurn6hPct = round(freshMembers.reduce((sum, m) => sum + m.burn6hPct, 0), 4);

  let min6hMs = Infinity;
  let max6hMs = -Infinity;
  for (const m of freshMembers) {
    if (m.min6hObsMs < min6hMs) min6hMs = m.min6hObsMs;
    if (m.max6hObsMs > max6hMs) max6hMs = m.max6hObsMs;
  }
  const observed6hSpanMs = Number.isFinite(min6hMs) && Number.isFinite(max6hMs) ? Math.max(0, max6hMs - min6hMs) : 0;
  const effective6hHours = observed6hSpanMs >= minBurstSpanMs ? Math.min(6, observed6hSpanMs / 3_600_000) : 0;
  const burnRatePerHourPct = effective6hHours > 0 && totalBurn6hPct > 0 ? round(totalBurn6hPct / effective6hHours, 6) : 0;

  // R2-N4: earliest upcoming resetsAt > now strictly among members with memberUsedPct > 0
  const refillingResets = freshMembers
    .filter((m) => m.usedPct !== null && m.usedPct > 0 && m.resetsAtMs !== null && m.resetsAtMs > nowMs)
    .map((m) => m.resetsAtMs!);
  const earliestRefillResetMs = refillingResets.length > 0 ? Math.min(...refillingResets) : null;
  const earliestRefillResetAt = earliestRefillResetMs !== null ? new Date(earliestRefillResetMs).toISOString() : null;

  let projectedRunoutMs: number | null = null;
  if (burnRatePerHourPct > 0) {
    const hoursLeft = effectivePoolRemainingPts / burnRatePerHourPct;
    projectedRunoutMs = nowMs + hoursLeft * 3_600_000;
  }
  const projectedRunoutAt = projectedRunoutMs !== null ? new Date(projectedRunoutMs).toISOString() : null;
  const shortfallHours =
    earliestRefillResetMs !== null && projectedRunoutMs !== null
      ? round((earliestRefillResetMs - projectedRunoutMs) / 3_600_000, 4)
      : null;

  const poolWarnTriggered = shortfallHours !== null && shortfallHours > 12;
  const poolLowTriggered = effectivePoolRemainingPts < 10;
  const poolRunwayBlockTriggered = shortfallHours !== null && shortfallHours > 2;
  const poolBlockTriggered = poolLowTriggered || poolRunwayBlockTriggered;

  let min3hAllMs = Infinity;
  let max3hAllMs = -Infinity;
  for (const m of freshMembers) {
    if (m.min3hObsMs < min3hAllMs) min3hAllMs = m.min3hObsMs;
    if (m.max3hObsMs > max3hAllMs) max3hAllMs = m.max3hObsMs;
  }
  const observed3hSpanMs = Number.isFinite(min3hAllMs) && Number.isFinite(max3hAllMs) ? Math.max(0, max3hAllMs - min3hAllMs) : 0;
  const effective3hHours = observed3hSpanMs >= minBurstSpanMs ? Math.min(3, observed3hSpanMs / 3_600_000) : 0;
  const totalQuiet3hBurn = freshMembers.reduce((s, m) => s + m.quiet3hDeltaPct, 0);
  const poolQuietRatePerHourPct = effective3hHours > 0 ? round(totalQuiet3hBurn / effective3hHours, 6) : 0;
  const poolQuietRemainingAtEnd =
    quietCtx.inWindow && quietCtx.hoursRemainingUntilQuietEnd !== null
      ? effectivePoolRemainingPts - poolQuietRatePerHourPct * quietCtx.hoursRemainingUntilQuietEnd
      : effectivePoolRemainingPts;
  const poolQuietReservePts =
    quietCtx.quietReservePct !== null
      ? memberCount * (100 - budget.allowancePct + quietCtx.quietReservePct)
      : 0;
  const poolQuietTriggered =
    quietCtx.inWindow &&
    effective3hHours > 0 &&
    quietCtx.hoursRemainingUntilQuietEnd !== null &&
    poolQuietRemainingAtEnd < poolQuietReservePts;

  const quietMembers = freshMembers.filter((m) => m.quietTriggered);
  const quietBlockTriggered =
    group.blockScope === 'whole_group'
      ? poolQuietTriggered
      : quietMembers.length > 0 || poolQuietTriggered;

  const burstingMembers = freshMembers.filter((m) => m.burstTriggered);
  const anyBurstTriggered = burstingMembers.length > 0;
  const anyBlockTriggered = poolBlockTriggered || anyBurstTriggered || quietBlockTriggered;

  const avgUsedPct = round(
    freshMembers.reduce((s, m) => s + (m.usedPct ?? 0), 0) / freshMembers.length,
    4,
  );
  const maxBurstMember = freshMembers.reduce((best, m) => (m.burst3hPct > best.burst3hPct ? m : best), freshMembers[0]);

  const poolSnapshot: GroupPoolSnapshot = {
    poolRemainingPts,
    burnRatePerHourPct,
    projectedRunoutAt,
    earliestRefillResetAt,
    shortfallHours,
    blockScope: group.blockScope,
    memberCount,
    members: memberEvals.map((m) => ({
      connectorId: m.connectorId,
      usedPct: m.usedPct,
      remainingPct: m.remainingPct,
      burn6hPct: m.burn6hPct,
      burst3hPct: m.burst3hPct,
      burstLimitPct: m.burstLimitPct,
      burstTriggered: m.burstTriggered,
      resetsAt: m.resetsAt,
      stale: m.stale,
    })),
  };

  let poolTargetIds: string[] = [];
  if (poolBlockTriggered || (group.blockScope === 'ahead_member' && poolQuietTriggered)) {
    const maxBurn6h = freshMembers.reduce((m, e) => Math.max(m, e.targetBurn6hPct), 0);
    if (maxBurn6h > 0) {
      poolTargetIds = freshMembers.filter((m) => Math.abs(m.targetBurn6hPct - maxBurn6h) < 1e-6).map((m) => m.connectorId);
    } else {
      const maxUsed = freshMembers.reduce((m, e) => Math.max(m, e.usedPct ?? 0), 0);
      poolTargetIds = freshMembers
        .filter((m) => m.usedPct !== null && Math.abs(m.usedPct - maxUsed) < 1e-6)
        .map((m) => m.connectorId);
    }
  }

  const aheadTargets = new Set<string>([
    ...burstingMembers.map((m) => m.connectorId),
    ...(group.blockScope === 'ahead_member' ? quietMembers.map((m) => m.connectorId) : []),
    ...poolTargetIds,
  ]);

  const anyMemberReset = freshMembers.some((m) => m.resetDetected);
  let clearHoldConnectorIds: string[] = [];
  let desiredHoldConnectorIds: string[] = [];

  if (group.blockScope === 'whole_group') {
    const hasOpenOwnedHolds = ownedHoldByConnector.size > 0;
    if (anyMemberReset && hasOpenOwnedHolds && !anyBlockTriggered) {
      clearHoldConnectorIds = [...ownedHoldByConnector.keys()].sort();
    } else if (budget.actionOnBlock === 'hold_connector' && (anyBlockTriggered || hasOpenOwnedHolds)) {
      desiredHoldConnectorIds = [...memberIds];
    }
  } else {
    const remainingDesired = new Set<string>(aheadTargets);
    for (const cid of ownedHoldByConnector.keys()) {
      const evalM = memberEvals.find((m) => m.connectorId === cid);
      if (evalM?.resetDetected && !remainingDesired.has(cid)) {
        clearHoldConnectorIds.push(cid);
      }
    }
    clearHoldConnectorIds.sort();
    if (budget.actionOnBlock === 'hold_connector') {
      desiredHoldConnectorIds = [...remainingDesired].sort();
    }
  }

  const setHoldConnectorIds: string[] = [];
  let setHoldNewCrossing = false;
  const keptHoldConnectorIds: string[] = [];

  for (const cid of ownedHoldByConnector.keys()) {
    if (!clearHoldConnectorIds.includes(cid)) {
      keptHoldConnectorIds.push(cid);
    }
  }
  keptHoldConnectorIds.sort();

  for (const cid of desiredHoldConnectorIds) {
    if (ownedHoldByConnector.has(cid)) continue;
    const evalM = memberEvals.find((m) => m.connectorId === cid);
    const activeRel = releaseWindows.filter(
      (w) => w.connectorId === cid && w.active && (!w.until || Date.parse(w.until) > nowMs),
    );
    if (activeRel.length > 0 && evalM && evalM.usedPct !== null) {
      const relExtra = releaseWindowExtraPct(activeRel, evalM.limitVal);
      const latestRelMs = activeRel.reduce((latest, w) => {
        const t = w.releasedAt ? Date.parse(w.releasedAt) : NaN;
        return Number.isFinite(t) && t > latest ? t : latest;
      }, -Infinity);
      const base = resolveReleaseBaseline(null, evalM.freshSeries, latestRelMs, evalM.usedPct);
      let postDelta = evalM.usedPct - base;
      if (Number.isFinite(latestRelMs)) {
        for (const arr of evalM.freshSeries) {
          const post = computeResetAwareBurst(arr, latestRelMs, nowMs, 0);
          if (post.deltaPct > postDelta) postDelta = post.deltaPct;
        }
      }
      if (!(relExtra > 0 && evalM.usedPct > base + relExtra && postDelta > relExtra)) {
        continue;
      }
      setHoldNewCrossing = true;
    }
    setHoldConnectorIds.push(cid);
  }
  setHoldConnectorIds.sort();

  const safeName = budget.name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  let holdReasonCode: string | null = null;
  let holdReasonText: string | null = null;
  if (anyBlockTriggered) {
    if (anyBurstTriggered && !poolBlockTriggered) {
      holdReasonCode = 'budget-group-burst';
      holdReasonText = `Group "${safeName}": member burst ${formatOneDecimal(maxBurstMember.burst3hPct)}% in ${formatOneDecimal(budget.burstWindowHours)}h exceeds ${formatOneDecimal(maxBurstMember.burstLimitPct)}%`;
    } else if (poolLowTriggered) {
      holdReasonCode = 'budget-pool-low';
      holdReasonText = `Group "${safeName}": pool remaining ${formatOneDecimal(poolRemainingPts)}% is below 10%`;
    } else if (poolRunwayBlockTriggered) {
      holdReasonCode = 'budget-pool-runway';
      holdReasonText = `Group "${safeName}": pool ${formatOneDecimal(poolRemainingPts)}% runs out ${formatOneDecimal(shortfallHours ?? 0)}h before next reset`;
    } else {
      holdReasonCode = 'quiet_hours_reserve';
      holdReasonText = `Group "${safeName}": projected quiet-hours consumption crosses ${formatOneDecimal(quietCtx.quietReservePct ?? 10)}% reserve before quiet end`;
    }
  } else if (setHoldConnectorIds.length > 0 && keptHoldConnectorIds.length > 0) {
    const existingHold = ownedHoldByConnector.get(keptHoldConnectorIds[0]);
    holdReasonCode = existingHold?.hold.reasonCode ?? 'budget-pool-runway';
    holdReasonText = `Group "${safeName}": holding newly added member under whole_group scope`;
  }

  const willBeBlocked =
    budget.actionOnBlock === 'hold_connector' &&
    (setHoldConnectorIds.length > 0 || keptHoldConnectorIds.length > 0);
  const warnTriggered = poolWarnTriggered || (budget.actionOnBlock === 'warn_only' && anyBlockTriggered);

  let nextState: BudgetState = 'on_plan';
  if (willBeBlocked) nextState = 'blocked';
  else if (warnTriggered) nextState = 'warning';

  const warningSummary = warnTriggered
    ? holdReasonText ??
      `Group "${safeName}": pool ${formatOneDecimal(poolRemainingPts)}% projected to run out ${formatOneDecimal(shortfallHours ?? 0)}h before next reset (> 12h)`
    : null;

  return {
    previousState: budget.currentState,
    nextState,
    stale: false,
    resetDetected: anyMemberReset,
    poolSnapshot,
    usedPct: avgUsedPct,
    expectedPct: null,
    aheadPct: null,
    burstDeltaPct: maxBurstMember.burst3hPct,
    burstLimitPct: maxBurstMember.burstLimitPct,
    extraSharePct: overrideExtraPct,
    latestObservedAt: latestObservedAtIso,
    currentResetsAt: earliestRefillResetAt,
    setHoldConnectorIds,
    setHoldNewCrossing,
    holdReasonCode,
    holdReasonText: holdReasonText ? holdReasonText.slice(0, 300) : null,
    clearHoldConnectorIds,
    keptHoldConnectorIds,
    memberUsedByConnector,
    warningsSnoozed,
    warnTriggered,
    warningKind: warnTriggered ? 'pool_runway' : null,
    warningSummary,
  };
}
