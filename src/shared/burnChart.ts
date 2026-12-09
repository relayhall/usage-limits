import {
  computePlanLinesAt,
  formatOneDecimal,
  getZonedDateTimeParts,
  resolvePeriodBounds,
  zonedWallClockToUtcMs,
  type BurnCalculatorResult,
} from './calculator.js';
import type { GroupPoolSnapshot, OwnerKind, PeriodKind } from './types.js';

export interface BurnChartPoint {
  xPct: number;
  yPct: number;
}

export interface BurnChartModel {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  yMaxPct: number;
  planPoints: string;
  warnPoints: string;
  blockPoints: string;
  usedPoints: string;
  usedPoint: { cx: number; cy: number; xPct: number; yPct: number } | null;
  poolProjectionPoints: string | null;
  poolResetMarkerX: number | null;
  ariaLabel: string;
  title: string;
  description: string;
}

function collectSampleTimestamps(periodStartMs: number, periodEndMs: number, timezone: string): number[] {
  const durationMs = periodEndMs - periodStartMs;
  if (durationMs <= 0) return [periodStartMs];
  const approxDays = Math.ceil(durationMs / 86_400_000);
  const stamps = new Set<number>([periodStartMs, periodEndMs]);

  if (approxDays <= 64) {
    const startParts = getZonedDateTimeParts(periodStartMs, timezone);
    let y = startParts.year;
    let m = startParts.month;
    let d = startParts.day;
    for (let i = 0; i <= approxDays + 2; i += 1) {
      const midnightMs = zonedWallClockToUtcMs(y, m, d, 0, 0, 0, timezone);
      if (midnightMs > periodStartMs && midnightMs < periodEndMs) {
        stamps.add(midnightMs);
      }
      if (midnightMs >= periodEndMs) break;
      const nextUtc = new Date(Date.UTC(y, m - 1, d + 1));
      y = nextUtc.getUTCFullYear();
      m = nextUtc.getUTCMonth() + 1;
      d = nextUtc.getUTCDate();
    }
  } else {
    const steps = 60;
    for (let i = 1; i < steps; i += 1) {
      stamps.add(periodStartMs + Math.round((durationMs * i) / steps));
    }
  }
  return [...stamps].sort((a, b) => a - b);
}

export function buildBurnChartModel(input: {
  plan: BurnCalculatorResult;
  periodKind: PeriodKind;
  ownerKind?: OwnerKind;
  usedPct?: number | null;
  elapsedPct?: number | null;
  history?: ReadonlyArray<{ xPct: number; yPct: number }>;
  groupPool?: GroupPoolSnapshot | null;
  nowMs?: number;
  resetsAt?: string | null;
  anchorAt?: string | null;
  timezone?: string | null;
}): BurnChartModel {
  const width = 360;
  const height = 160;
  const padLeft = 36;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const ownerKind: OwnerKind = input.ownerKind ?? 'connector';
  const tz = input.timezone && input.timezone.trim() ? input.timezone.trim() : 'UTC';
  const yMaxPct = Math.max(100, Math.ceil(input.plan.effectiveAllowancePct / 10) * 10);

  const toX = (xPct: number): number => {
    const clamped = Math.max(0, Math.min(100, xPct));
    return Math.round((padLeft + (clamped / 100) * plotW) * 10) / 10;
  };
  const toY = (yPct: number): number => {
    const clamped = Math.max(0, Math.min(yMaxPct, yPct));
    return Math.round((padTop + (1 - clamped / yMaxPct) * plotH) * 10) / 10;
  };
  const encode = (pts: BurnChartPoint[]): string => pts.map((p) => `${toX(p.xPct)},${toY(p.yPct)}`).join(' ');

  const planPts: BurnChartPoint[] = [];
  const warnPts: BurnChartPoint[] = [];
  const blockPts: BurnChartPoint[] = [];

  const usesWeightedOrOffset =
    input.plan.workingDaysWeights !== null ||
    input.plan.planStartOffsetPct > 0 ||
    (input.periodKind === 'monthly' && input.plan.monthlyMode === 'calendar_month');

  const refNowMs = input.nowMs ?? Date.now();
  const bounds = resolvePeriodBounds({
    periodKind: input.periodKind,
    monthlyMode: input.plan.monthlyMode,
    customPeriodDays: input.plan.periodDays,
    windowDurationMinutes: input.plan.periodDays * 1440,
    nowMs: refNowMs,
    resetsAt: input.resetsAt,
    anchorAt: input.anchorAt,
    timezone: tz,
  });

  if (usesWeightedOrOffset) {
    const pStart = bounds.periodStartMs ?? refNowMs;
    const pEnd =
      bounds.periodEndMs !== null && bounds.periodEndMs > pStart
        ? bounds.periodEndMs
        : pStart + Math.max(1, input.plan.periodDays) * 86_400_000;
    const span = pEnd - pStart;
    const sampleTs = collectSampleTimestamps(pStart, pEnd, tz);
    for (const t of sampleTs) {
      const xPct = ((t - pStart) / span) * 100;
      const lines = computePlanLinesAt({
        plan: input.plan,
        periodKind: input.periodKind,
        monthlyMode: input.plan.monthlyMode,
        workingDaysWeights: input.plan.workingDaysWeights,
        planStartOffsetPct: input.plan.planStartOffsetPct,
        nowMs: t,
        periodStartMs: pStart,
        periodEndMs: pEnd,
        timezone: tz,
      });
      planPts.push({ xPct, yPct: lines.expectedPct });
      warnPts.push({ xPct, yPct: lines.warnLinePct });
      blockPts.push({ xPct, yPct: lines.blockLinePct });
    }
  } else {
    const targetShare = Math.min(1, Math.max(0.01, input.plan.targetDays / Math.max(0.01, input.plan.periodDays)));
    const samples = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
    if (targetShare > 0 && targetShare < 1 && !samples.some((s) => Math.abs(s - targetShare) < 0.01)) {
      samples.push(targetShare);
      samples.sort((a, b) => a - b);
    }

    for (const s of samples) {
      const xPct = s * 100;
      const planShare = Math.min(1, s / targetShare);
      const expected = input.plan.allowancePct * planShare;
      const warn = Math.min(input.plan.effectiveAllowancePct, expected + input.plan.warnMarginPts + input.plan.extraSharePct);
      const block = Math.min(input.plan.effectiveAllowancePct, expected + input.plan.blockMarginPts + input.plan.extraSharePct);
      planPts.push({ xPct, yPct: expected });
      warnPts.push({ xPct, yPct: warn });
      blockPts.push({ xPct, yPct: block });
    }
  }

  let currentElapsedPct = typeof input.elapsedPct === 'number' && Number.isFinite(input.elapsedPct) ? input.elapsedPct : null;
  if (currentElapsedPct === null && typeof input.nowMs === 'number') {
    const lines = computePlanLinesAt({
      plan: input.plan,
      periodKind: input.periodKind,
      monthlyMode: input.plan.monthlyMode,
      workingDaysWeights: input.plan.workingDaysWeights,
      planStartOffsetPct: input.plan.planStartOffsetPct,
      nowMs: input.nowMs,
      resetsAt: input.resetsAt,
      anchorAt: input.anchorAt,
      timezone: tz,
    });
    if (lines.periodStartMs !== null && lines.periodEndMs !== null && lines.periodEndMs > lines.periodStartMs) {
      currentElapsedPct = Math.min(
        100,
        Math.max(0, ((input.nowMs - lines.periodStartMs) / (lines.periodEndMs - lines.periodStartMs)) * 100),
      );
    } else {
      currentElapsedPct = Math.min(100, Math.max(0, (lines.elapsedDays / Math.max(0.01, input.plan.periodDays)) * 100));
    }
  }

  const usedSeries: BurnChartPoint[] = [];
  if (input.history && input.history.length > 0) {
    for (const h of input.history) {
      usedSeries.push({ xPct: h.xPct, yPct: h.yPct });
    }
  } else if (typeof input.usedPct === 'number' && Number.isFinite(input.usedPct)) {
    const xNow = currentElapsedPct ?? 50;
    usedSeries.push({ xPct: 0, yPct: 0 }, { xPct: xNow, yPct: input.usedPct });
  } else {
    usedSeries.push({ xPct: 0, yPct: 0 });
  }

  const lastUsed = usedSeries[usedSeries.length - 1];
  const usedPoint =
    typeof input.usedPct === 'number' || (input.history && input.history.length > 0)
      ? { cx: toX(lastUsed.xPct), cy: toY(lastUsed.yPct), xPct: lastUsed.xPct, yPct: lastUsed.yPct }
      : null;

  let poolProjectionPoints: string | null = null;
  let poolResetMarkerX: number | null = null;
  if (ownerKind === 'group') {
    const poolPts: BurnChartPoint[] = [];
    if (input.groupPool && input.groupPool.memberCount > 0) {
      const maxPool = input.groupPool.memberCount * 100;
      const currentPoolPct = Math.max(0, Math.min(100, (input.groupPool.poolRemainingPts / maxPool) * 100));
      const nowMs = input.nowMs ?? Date.now();
      const resetMs = input.groupPool.earliestRefillResetAt ? Date.parse(input.groupPool.earliestRefillResetAt) : NaN;
      const runoutMs = input.groupPool.projectedRunoutAt ? Date.parse(input.groupPool.projectedRunoutAt) : NaN;
      const horizonMs = Math.max(
        6 * 3_600_000,
        Number.isFinite(resetMs) ? resetMs - nowMs : 24 * 3_600_000,
        Number.isFinite(runoutMs) ? Math.min(14 * 86_400_000, runoutMs - nowMs) : 24 * 3_600_000,
      );
      const endX =
        Number.isFinite(runoutMs) && runoutMs > nowMs
          ? Math.min(100, ((runoutMs - nowMs) / horizonMs) * 100)
          : 100;
      const endY = Number.isFinite(runoutMs) && runoutMs - nowMs <= horizonMs ? 0 : currentPoolPct;
      poolPts.push({ xPct: 0, yPct: currentPoolPct }, { xPct: endX, yPct: endY });
      if (Number.isFinite(resetMs) && resetMs > nowMs) {
        poolResetMarkerX = toX(Math.min(100, ((resetMs - nowMs) / horizonMs) * 100));
      }
    } else {
      poolPts.push({ xPct: 0, yPct: 100 }, { xPct: 100, yPct: 0 });
    }
    poolProjectionPoints = encode(poolPts);
  }

  const title =
    ownerKind === 'group'
      ? 'Group burn plan and pool runway projection'
      : 'Budget burn plan: Used vs Plan, Warn, and Block lines';
  const usedSummary =
    typeof input.usedPct === 'number' && Number.isFinite(input.usedPct)
      ? `Used ${formatOneDecimal(input.usedPct)}%. `
      : '';
  const poolSummary =
    ownerKind === 'group'
      ? input.groupPool
        ? ` Pool ${formatOneDecimal(input.groupPool.poolRemainingPts)} pts remaining (${formatOneDecimal(input.groupPool.burnRatePerHourPct)}%/h).`
        : ' Pool runway projection enabled.'
      : '';
  const calNote = input.plan.workingDaysWeights !== null ? ' Weighted working-day curve.' : '';
  const description = `${usedSummary}Plan reaches ${formatOneDecimal(input.plan.allowancePct)}% over ${formatOneDecimal(input.plan.targetDays)} days; warn +${formatOneDecimal(input.plan.warnMarginPts)} pts; block +${formatOneDecimal(input.plan.blockMarginPts)} pts.${calNote}${poolSummary}`;

  return {
    width,
    height,
    padLeft,
    padRight,
    padTop,
    padBottom,
    yMaxPct,
    planPoints: encode(planPts),
    warnPoints: encode(warnPts),
    blockPoints: encode(blockPts),
    usedPoints: encode(usedSeries),
    usedPoint,
    poolProjectionPoints,
    poolResetMarkerX,
    ariaLabel: `${title}. ${description}`,
    title,
    description,
  };
}
