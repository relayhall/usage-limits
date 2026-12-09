import type { BurnPlanMode, MeasureKind, MonthlyMode, PeriodKind, TelemetrySelector } from './types.js';

export const FIXED_SHORT_WARN_MARGIN_PTS = 10;
export const FIXED_SHORT_BLOCK_MARGIN_PTS = 25;
export const DEFAULT_BURST_WINDOW_HOURS = 3;
export const DEFAULT_BURST_DAY_FRACTION = 0.5;
export const DEFAULT_QUIET_START_MINUTE = 22 * 60;
export const DEFAULT_QUIET_END_MINUTE = 7 * 60;
export const DEFAULT_QUIET_RESERVE_PCT = 10;

const ONE_DAY_MS = 86_400_000;

const round = (val: number, digits = 6): number => {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
};

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(timezone, fmt);
  }
  return fmt;
}

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
  second: number;
}

export function getZonedDateTimeParts(ms: number, timezone?: string | null): ZonedDateTimeParts {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  try {
    const fmt = getDateTimeFormatter(tz);
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    const rawHour = Number(parts.hour ?? 0);
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(parts.minute ?? 0);
    const second = Number(parts.second ?? 0);
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return { year, month, day, weekday, hour, minute, second };
  } catch {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      weekday: d.getUTCDay(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
}

export function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  timezone?: string | null,
): number {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (tz.toUpperCase() === 'UTC') {
    return targetUtc;
  }
  try {
    getDateTimeFormatter(tz);
  } catch {
    return targetUtc;
  }

  let guess = targetUtc;
  for (let i = 0; i < 3; i += 1) {
    const p = getZonedDateTimeParts(guess, tz);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = localAsUtc - targetUtc;
    if (diff === 0) return guess;
    guess -= diff;
  }

  const p = getZonedDateTimeParts(guess, tz);
  const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  if (localAsUtc < targetUtc) {
    const probe = guess + 3_600_000;
    const p2 = getZonedDateTimeParts(probe, tz);
    const local2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second, 0);
    if (local2 >= targetUtc) {
      let lo = guess;
      let hi = probe;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2);
        const pm = getZonedDateTimeParts(mid, tz);
        const lm = Date.UTC(pm.year, pm.month - 1, pm.day, pm.hour, pm.minute, pm.second, 0);
        if (lm >= targetUtc) hi = mid;
        else lo = mid;
      }
      return hi;
    }
  }
  return guess;
}

export function startOfDayInTimezoneMs(referenceMs: number, timezone?: string | null): number {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  const p = getZonedDateTimeParts(referenceMs, tz);
  return zonedWallClockToUtcMs(p.year, p.month, p.day, 0, 0, 0, tz);
}

export function calendarMonthBoundsInZone(
  referenceMs: number,
  timezone?: string | null,
): { periodStartMs: number; periodEndMs: number; calendarDays: number } {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  const p = getZonedDateTimeParts(referenceMs, tz);
  const periodStartMs = zonedWallClockToUtcMs(p.year, p.month, 1, 0, 0, 0, tz);
  const nextYear = p.month === 12 ? p.year + 1 : p.year;
  const nextMonth = p.month === 12 ? 1 : p.month + 1;
  const periodEndMs = zonedWallClockToUtcMs(nextYear, nextMonth, 1, 0, 0, 0, tz);
  const calendarDays = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  return { periodStartMs, periodEndMs, calendarDays };
}

export function normalizeWorkingDaysWeights(
  weights: readonly number[] | null | undefined,
): [number, number, number, number, number, number, number] | null {
  if (!Array.isArray(weights) || weights.length !== 7) return null;
  let maxW = 0;
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    const w = weights[i];
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) return null;
    if (w > maxW) maxW = w;
    sum += w;
  }
  if (!(sum > 0) || !(maxW > 0)) return null;
  return [
    weights[0] / maxW,
    weights[1] / maxW,
    weights[2] / maxW,
    weights[3] / maxW,
    weights[4] / maxW,
    weights[5] / maxW,
    weights[6] / maxW,
  ];
}

export function integrateWorkingWeight(
  startMs: number,
  endMs: number,
  normalizedWeights: readonly number[],
  timezone?: string | null,
): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  const sp = getZonedDateTimeParts(startMs, tz);
  let y = sp.year;
  let m = sp.month;
  let d = sp.day;
  let dayStartMs = zonedWallClockToUtcMs(y, m, d, 0, 0, 0, tz);
  let total = 0;

  for (let guard = 0; guard < 1000 && dayStartMs < endMs; guard += 1) {
    const nextUtc = new Date(Date.UTC(y, m - 1, d + 1));
    const ny = nextUtc.getUTCFullYear();
    const nm = nextUtc.getUTCMonth() + 1;
    const nd = nextUtc.getUTCDate();
    const dayEndMs = zonedWallClockToUtcMs(ny, nm, nd, 0, 0, 0, tz);
    const dayLenMs = dayEndMs - dayStartMs;

    const segStart = Math.max(startMs, dayStartMs);
    const segEnd = Math.min(endMs, dayEndMs);
    if (segEnd > segStart && dayLenMs > 0) {
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      const weight = normalizedWeights[dow] ?? 0;
      if (weight > 0) {
        total += weight * ((segEnd - segStart) / dayLenMs);
      }
    }

    y = ny;
    m = nm;
    d = nd;
    dayStartMs = dayEndMs;
  }

  return round(total, 6);
}

export function formatMeasureAmount(
  amount: number,
  measureKind: MeasureKind,
  telemetrySelector?: TelemetrySelector | null,
): string {
  if (measureKind === 'telemetry_cost') {
    const currency =
      telemetrySelector && 'currency' in telemetrySelector && typeof telemetrySelector.currency === 'string'
        ? telemetrySelector.currency
        : 'USD';
    const fixed = Number.isInteger(amount)
      ? amount.toLocaleString('en-US')
      : Number(amount.toFixed(4)).toLocaleString('en-US', { maximumFractionDigits: 4 });
    return `${fixed} ${currency}`;
  }
  if (measureKind === 'telemetry_requests') {
    const val = Number.isInteger(amount) ? amount.toLocaleString('en-US') : formatOneDecimal(amount);
    return `${val} requests`;
  }
  if (measureKind === 'telemetry_tokens') {
    const val = Number.isInteger(amount) ? amount.toLocaleString('en-US') : formatOneDecimal(amount);
    return `${val} tokens`;
  }
  return `${formatOneDecimal(amount)}%`;
}

export const formatOneDecimal = (val: number): string => {
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
};

export function resolvePeriodDays(
  periodKind: PeriodKind,
  customPeriodDays?: number | null,
  windowDurationMinutes?: number | null,
): number {
  switch (periodKind) {
    case 'daily':
      return 1;
    case 'weekly':
      return 7;
    case 'monthly':
      return 30;
    case 'custom_days':
      if (typeof customPeriodDays === 'number' && Number.isFinite(customPeriodDays) && customPeriodDays > 0) {
        return customPeriodDays;
      }
      return 7;
    case 'provider_reset':
    default:
      if (typeof windowDurationMinutes === 'number' && Number.isFinite(windowDurationMinutes) && windowDurationMinutes > 0) {
        return windowDurationMinutes / 1440;
      }
      return 7;
  }
}

export function resolvePeriodBounds(input: {
  periodKind: PeriodKind;
  monthlyMode?: MonthlyMode | null;
  customPeriodDays?: number | null;
  windowDurationMinutes?: number | null;
  nowMs: number;
  resetsAt?: string | null;
  anchorAt?: string | null;
  createdAt?: string | null;
  timezone?: string | null;
}): { periodStartMs: number | null; periodEndMs: number | null; periodDays: number } {
  const { periodKind, monthlyMode, customPeriodDays, windowDurationMinutes, nowMs, resetsAt, anchorAt, createdAt, timezone } = input;
  if (periodKind === 'monthly' && monthlyMode === 'calendar_month') {
    const bounds = calendarMonthBoundsInZone(nowMs, timezone);
    return {
      periodStartMs: bounds.periodStartMs,
      periodEndMs: bounds.periodEndMs,
      periodDays: bounds.calendarDays,
    };
  }

  const periodDays = resolvePeriodDays(periodKind, customPeriodDays, windowDurationMinutes);
  const periodDurationMs = periodDays * ONE_DAY_MS;
  let periodStartMs: number | null = null;
  let periodEndMs: number | null = null;

  if (periodKind === 'provider_reset') {
    if (typeof resetsAt === 'string' && Number.isFinite(Date.parse(resetsAt))) {
      const resetMs = Date.parse(resetsAt);
      periodEndMs = resetMs;
      periodStartMs = resetMs - periodDurationMs;
    } else if (typeof anchorAt === 'string' && Number.isFinite(Date.parse(anchorAt))) {
      const anchorMs = Date.parse(anchorAt);
      const cycles = Math.floor((nowMs - anchorMs) / periodDurationMs);
      periodStartMs = anchorMs + cycles * periodDurationMs;
      periodEndMs = periodStartMs + periodDurationMs;
    }
  } else {
    let baseAnchorMs: number;
    if (typeof anchorAt === 'string' && Number.isFinite(Date.parse(anchorAt))) {
      baseAnchorMs = Date.parse(anchorAt);
    } else {
      const refMs =
        typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? Date.parse(createdAt) : nowMs;
      baseAnchorMs = startOfDayInTimezoneMs(refMs, timezone);
    }
    const cycles = Math.floor((nowMs - baseAnchorMs) / periodDurationMs);
    periodStartMs = baseAnchorMs + cycles * periodDurationMs;
    periodEndMs = periodStartMs + periodDurationMs;
  }

  return { periodStartMs, periodEndMs, periodDays };
}

export function targetDaysFromPace(periodDays: number, pacePercent: number): number {
  if (!(periodDays > 0) || !(pacePercent > 0)) return periodDays > 0 ? periodDays : 7;
  return round((periodDays * 100) / pacePercent, 6);
}

export function paceFromTargetDays(periodDays: number, targetDays: number): number {
  if (!(periodDays > 0) || !(targetDays > 0)) return 100;
  return round((periodDays / targetDays) * 100, 4);
}

export interface BurnCalculatorInput {
  periodKind: PeriodKind;
  monthlyMode?: MonthlyMode | null;
  customPeriodDays?: number | null;
  windowDurationMinutes?: number | null;
  measureKind?: MeasureKind;
  telemetrySelector?: TelemetrySelector | null;
  allowanceAmount?: number | null;
  extraAmount?: number;
  allowancePct?: number;
  workingDaysWeights?: readonly number[] | null;
  planStartOffsetPct?: number | null;
  timezone?: string | null;
  periodStartMs?: number | null;
  periodEndMs?: number | null;
  nowMs?: number | null;
  anchorAt?: string | null;
  resetsAt?: string | null;
  burnPlanMode: BurnPlanMode;
  pacePercent?: number;
  targetDays?: number;
  warnMarginPts?: number | null;
  blockMarginPts?: number | null;
  burstEnabled?: boolean;
  burstWindowHours?: number;
  burstDayFraction?: number;
  extraSharePct?: number;
  memberCount?: number;
}

export interface BurnCalculatorResult {
  periodDays: number;
  periodLabel: string;
  monthlyMode: MonthlyMode;
  workingDaysWeights: [number, number, number, number, number, number, number] | null;
  planStartOffsetPct: number;
  workingDaysInPeriod: number;
  workingDaysInPlan: number;
  allowancePct: number;
  effectiveAllowancePct: number;
  extraSharePct: number;
  allowanceAmount: number | null;
  effectiveAllowanceAmount: number | null;
  extraAmount: number;
  pacePercent: number;
  targetDays: number;
  plannedDailyBurnPct: number;
  plannedDailyBurnAmount: number | null;
  dailyShareOfAllowancePct: number;
  defaultWarnMarginPts: number;
  defaultBlockMarginPts: number;
  warnMarginPts: number;
  blockMarginPts: number;
  burstEnabled: boolean;
  burstWindowHours: number;
  burstDayFraction: number;
  burstLimitPct: number;
  burstLimitAmount: number | null;
  burstHourlyRatePct: number;
  summaryBadge: string;
  durationSentence: string;
  dailyShareSentence: string;
  calendarSentence: string | null;
  burstSentence: string;
  marginsSentence: string;
}

function periodNoun(periodKind: PeriodKind, periodDays: number): { adjective: string; label: string } {
  if (periodKind === 'daily' || Math.abs(periodDays - 1) < 1e-6) {
    return { adjective: 'daily', label: '1 day' };
  }
  if (Math.abs(periodDays - 7) < 1e-6) {
    return { adjective: 'weekly', label: '7 days' };
  }
  if (periodKind === 'monthly' || Math.abs(periodDays - 30) < 1e-6) {
    return { adjective: 'monthly', label: '30 days' };
  }
  return { adjective: `${formatOneDecimal(periodDays)}-day`, label: `${formatOneDecimal(periodDays)} days` };
}

function isMonFriPattern(norm: readonly number[]): boolean {
  return (
    Math.abs(norm[0]) < 1e-6 &&
    Math.abs(norm[1] - 1) < 1e-6 &&
    Math.abs(norm[2] - 1) < 1e-6 &&
    Math.abs(norm[3] - 1) < 1e-6 &&
    Math.abs(norm[4] - 1) < 1e-6 &&
    Math.abs(norm[5] - 1) < 1e-6 &&
    Math.abs(norm[6]) < 1e-6
  );
}

export function calculateBurnPlan(input: BurnCalculatorInput): BurnCalculatorResult {
  const monthlyMode: MonthlyMode = input.monthlyMode === 'calendar_month' ? 'calendar_month' : 'rolling_30d';
  const tz = input.timezone && input.timezone.trim() ? input.timezone.trim() : 'UTC';
  const normWeights = normalizeWorkingDaysWeights(input.workingDaysWeights);
  const planStartOffsetPct =
    typeof input.planStartOffsetPct === 'number' &&
    Number.isFinite(input.planStartOffsetPct) &&
    input.planStartOffsetPct >= 0 &&
    input.planStartOffsetPct < 100
      ? round(input.planStartOffsetPct, 4)
      : 0;

  let resolvedStartMs =
    typeof input.periodStartMs === 'number' && Number.isFinite(input.periodStartMs) ? input.periodStartMs : null;
  let resolvedEndMs =
    typeof input.periodEndMs === 'number' && Number.isFinite(input.periodEndMs) ? input.periodEndMs : null;

  let periodDays = resolvePeriodDays(input.periodKind, input.customPeriodDays, input.windowDurationMinutes);
  if (input.periodKind === 'monthly' && monthlyMode === 'calendar_month') {
    if (resolvedStartMs !== null && resolvedEndMs !== null && resolvedEndMs > resolvedStartMs) {
      const midBounds = calendarMonthBoundsInZone(resolvedStartMs + 12 * 3_600_000, tz);
      periodDays = midBounds.calendarDays;
    } else if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) {
      const bounds = calendarMonthBoundsInZone(input.nowMs, tz);
      resolvedStartMs = bounds.periodStartMs;
      resolvedEndMs = bounds.periodEndMs;
      periodDays = bounds.calendarDays;
    }
  } else if (
    (resolvedStartMs === null || resolvedEndMs === null) &&
    typeof input.nowMs === 'number' &&
    Number.isFinite(input.nowMs)
  ) {
    const bounds = resolvePeriodBounds({
      periodKind: input.periodKind,
      monthlyMode,
      customPeriodDays: input.customPeriodDays,
      windowDurationMinutes: input.windowDurationMinutes,
      nowMs: input.nowMs,
      resetsAt: input.resetsAt,
      anchorAt: input.anchorAt,
      timezone: tz,
    });
    resolvedStartMs = bounds.periodStartMs;
    resolvedEndMs = bounds.periodEndMs;
    periodDays = bounds.periodDays;
  }

  const measureKind: MeasureKind = input.measureKind ?? 'provider_quota';
  const allowancePct =
    typeof input.allowancePct === 'number' && Number.isFinite(input.allowancePct) && input.allowancePct > 0 && input.allowancePct <= 100
      ? input.allowancePct
      : 100;
  const extraSharePct =
    typeof input.extraSharePct === 'number' && Number.isFinite(input.extraSharePct) && input.extraSharePct > 0
      ? input.extraSharePct
      : 0;
  const effectiveAllowancePct =
    extraSharePct > 0 ? round(allowancePct + extraSharePct, 4) : Math.min(100, round(allowancePct, 4));

  const baseAllowanceAmount =
    measureKind !== 'provider_quota' &&
    typeof input.allowanceAmount === 'number' &&
    Number.isFinite(input.allowanceAmount) &&
    input.allowanceAmount > 0
      ? input.allowanceAmount
      : null;
  const extraAmountDirect =
    typeof input.extraAmount === 'number' && Number.isFinite(input.extraAmount) && input.extraAmount > 0
      ? input.extraAmount
      : 0;
  const extraAmount =
    baseAllowanceAmount !== null
      ? round(extraAmountDirect + (baseAllowanceAmount * extraSharePct) / 100, 6)
      : round(extraAmountDirect, 6);
  const effectiveAllowanceAmount =
    baseAllowanceAmount !== null ? round(baseAllowanceAmount + extraAmount, 6) : null;

  let pacePercent: number;
  let targetDays: number;
  if (input.burnPlanMode === 'target_days' && typeof input.targetDays === 'number' && input.targetDays > 0) {
    targetDays = round(input.targetDays, 6);
    pacePercent = paceFromTargetDays(periodDays, targetDays);
  } else {
    pacePercent =
      typeof input.pacePercent === 'number' && Number.isFinite(input.pacePercent) && input.pacePercent > 0
        ? round(input.pacePercent, 4)
        : 100;
    targetDays = targetDaysFromPace(periodDays, pacePercent);
  }

  const memberCount =
    typeof input.memberCount === 'number' && Number.isFinite(input.memberCount) && input.memberCount >= 1
      ? Math.trunc(input.memberCount)
      : 1;

  let workingDaysInPeriod = periodDays;
  let workingDaysInPlan = targetDays;
  if (normWeights !== null) {
    const avgNorm = normWeights.reduce((s, w) => s + w, 0) / 7;
    if (resolvedStartMs !== null && resolvedEndMs !== null && resolvedEndMs > resolvedStartMs) {
      const integrated = integrateWorkingWeight(resolvedStartMs, resolvedEndMs, normWeights, tz);
      workingDaysInPeriod = integrated > 0 ? integrated : round(Math.max(0.01, periodDays * avgNorm), 6);
    } else {
      workingDaysInPeriod = round(Math.max(0.01, periodDays * avgNorm), 6);
    }
    const planScale = input.burnPlanMode === 'target_days' ? targetDays / periodDays : 100 / pacePercent;
    workingDaysInPlan = round(Math.max(0.01, workingDaysInPeriod * planScale), 6);
  }

  const plannedDailyBurnPct = round(allowancePct / workingDaysInPlan, 6);
  const dailyShareOfAllowancePct = round(100 / workingDaysInPlan, 6);
  const plannedDailyBurnAmount =
    effectiveAllowanceAmount !== null ? round(effectiveAllowanceAmount / workingDaysInPlan, 6) : null;
  const memberBurstDailyBurnPct =
    memberCount > 1
      ? round((memberCount * effectiveAllowancePct) / workingDaysInPlan, 6)
      : round(effectiveAllowancePct / workingDaysInPlan, 6);

  const shortPlan = workingDaysInPlan <= 1 || periodDays <= 1 || targetDays <= 1;
  const defaultWarnMarginPts = shortPlan
    ? FIXED_SHORT_WARN_MARGIN_PTS
    : round(Math.max(FIXED_SHORT_WARN_MARGIN_PTS, plannedDailyBurnPct), 4);
  const defaultBlockMarginPts = shortPlan
    ? FIXED_SHORT_BLOCK_MARGIN_PTS
    : round(Math.max(FIXED_SHORT_BLOCK_MARGIN_PTS, 2 * plannedDailyBurnPct), 4);

  const warnMarginPts =
    typeof input.warnMarginPts === 'number' && Number.isFinite(input.warnMarginPts) && input.warnMarginPts > 0
      ? round(input.warnMarginPts, 4)
      : defaultWarnMarginPts;
  const blockMarginPts =
    typeof input.blockMarginPts === 'number' && Number.isFinite(input.blockMarginPts) && input.blockMarginPts > 0
      ? round(input.blockMarginPts, 4)
      : defaultBlockMarginPts;

  const burstEnabled = input.burstEnabled !== false;
  const burstWindowHours =
    typeof input.burstWindowHours === 'number' && Number.isFinite(input.burstWindowHours) && input.burstWindowHours > 0
      ? round(input.burstWindowHours, 4)
      : DEFAULT_BURST_WINDOW_HOURS;
  const burstDayFraction =
    typeof input.burstDayFraction === 'number' && Number.isFinite(input.burstDayFraction) && input.burstDayFraction > 0
      ? round(input.burstDayFraction, 4)
      : DEFAULT_BURST_DAY_FRACTION;

  const burstLimitPct = round(burstDayFraction * memberBurstDailyBurnPct, 4);
  const burstLimitAmount =
    effectiveAllowanceAmount !== null ? round((effectiveAllowanceAmount * burstLimitPct) / 100, 6) : null;
  const burstHourlyRatePct = round(burstLimitPct / burstWindowHours, 4);

  const { adjective, label: periodLabel } = periodNoun(input.periodKind, periodDays);
  const exactDays = Math.abs(targetDays - Math.round(targetDays * 10) / 10) < 1e-4;
  const daysDisplay = formatOneDecimal(targetDays);
  const paceDisplay = formatOneDecimal(pacePercent);
  const approxPrefix = exactDays ? '' : '~';
  const aboutWords = exactDays ? '' : 'about ';
  const dayUnit = Math.abs(Number(daysDisplay) - 1) < 1e-6 ? 'day' : 'days';

  const summaryBadge = `${paceDisplay}% = ${approxPrefix}${daysDisplay} ${dayUnit}`;
  const durationSentence =
    effectiveAllowanceAmount !== null
      ? `${paceDisplay}% of even pace → ${formatMeasureAmount(effectiveAllowanceAmount, measureKind, input.telemetrySelector)} ${adjective} allowance lasts ${aboutWords}${daysDisplay} ${dayUnit}`
      : `${paceDisplay}% of even pace → the ${adjective} allowance lasts ${aboutWords}${daysDisplay} ${dayUnit}`;
  const dayLabelWord = normWeights !== null ? 'per working day' : 'per day';
  const dailyShareSentence =
    plannedDailyBurnAmount !== null
      ? `${paceDisplay}% of even pace = ${formatOneDecimal(dailyShareOfAllowancePct)}% (${formatMeasureAmount(plannedDailyBurnAmount, measureKind, input.telemetrySelector)}) ${dayLabelWord}`
      : `${paceDisplay}% of even pace = ${formatOneDecimal(dailyShareOfAllowancePct)}% of the ${adjective} allowance ${dayLabelWord}`;

  let calendarSentence: string | null = null;
  if (normWeights !== null) {
    if (
      isMonFriPattern(normWeights) &&
      input.periodKind === 'monthly' &&
      monthlyMode === 'rolling_30d' &&
      Math.abs(pacePercent - 100) < 1e-4
    ) {
      calendarSentence = 'Last 30 days, Mon–Fri only → about 4.8% per working day';
    } else {
      calendarSentence = `Working-day calendar: ${formatOneDecimal(workingDaysInPlan)} working days (${formatOneDecimal(dailyShareOfAllowancePct)}% per working day)`;
    }
  } else if (input.periodKind === 'monthly' && monthlyMode === 'calendar_month') {
    calendarSentence = `Calendar month in ${tz} (${periodDays} days, 1st to 1st)`;
  }

  const burstSentence = burstEnabled
    ? burstLimitAmount !== null
      ? `Bursts above ${formatOneDecimal(burstLimitPct)}% (${formatMeasureAmount(burstLimitAmount, measureKind, input.telemetrySelector)}) in ${formatOneDecimal(burstWindowHours)} h (${formatOneDecimal(burstHourlyRatePct)}%/h) are held; raise the fraction under Advanced for short, heavy sessions`
      : `Bursts above ${formatOneDecimal(burstLimitPct)} points in ${formatOneDecimal(burstWindowHours)} h (${formatOneDecimal(burstHourlyRatePct)}%/h) are held; raise the fraction under Advanced for short, heavy sessions`
    : 'Burst rule is disabled; only plan margins apply';
  const marginsSentence =
    memberCount > 1
      ? `Pool runway warns >12h and blocks >2h before earliest refilling reset (or <10% pool); member burst at ${formatOneDecimal(burstLimitPct)} pts / ${formatOneDecimal(burstWindowHours)}h`
      : effectiveAllowanceAmount !== null
        ? `Warn at +${formatOneDecimal(warnMarginPts)} pts ahead of plan · Block at +${formatOneDecimal(blockMarginPts)} pts (capped at ${formatMeasureAmount(effectiveAllowanceAmount, measureKind, input.telemetrySelector)})`
        : `Warn at +${formatOneDecimal(warnMarginPts)} pts ahead of plan · Block at +${formatOneDecimal(blockMarginPts)} pts (capped at ${formatOneDecimal(effectiveAllowancePct)}% allowance)`;

  return {
    periodDays,
    periodLabel,
    monthlyMode,
    workingDaysWeights: normWeights,
    planStartOffsetPct,
    workingDaysInPeriod,
    workingDaysInPlan,
    allowancePct,
    effectiveAllowancePct,
    extraSharePct,
    allowanceAmount: baseAllowanceAmount,
    effectiveAllowanceAmount,
    extraAmount,
    pacePercent,
    targetDays,
    plannedDailyBurnPct,
    plannedDailyBurnAmount,
    dailyShareOfAllowancePct,
    defaultWarnMarginPts,
    defaultBlockMarginPts,
    warnMarginPts,
    blockMarginPts,
    burstEnabled,
    burstWindowHours,
    burstDayFraction,
    burstLimitPct,
    burstLimitAmount,
    burstHourlyRatePct,
    summaryBadge,
    durationSentence,
    dailyShareSentence,
    calendarSentence,
    burstSentence,
    marginsSentence,
  };
}

export function computePlanLinesAt(input: {
  plan: BurnCalculatorResult;
  periodKind?: PeriodKind;
  monthlyMode?: MonthlyMode | null;
  customPeriodDays?: number | null;
  windowDurationMinutes?: number | null;
  workingDaysWeights?: readonly number[] | null;
  planStartOffsetPct?: number | null;
  nowMs: number;
  resetsAt?: string | null;
  anchorAt?: string | null;
  createdAt?: string | null;
  timezone?: string | null;
  periodStartMs?: number | null;
  periodEndMs?: number | null;
}): {
  elapsedDays: number;
  weightedElapsedFraction: number;
  expectedPct: number;
  warnLinePct: number;
  blockLinePct: number;
  periodStartMs: number | null;
  periodEndMs: number | null;
} {
  const { plan, nowMs, resetsAt, anchorAt, createdAt, timezone } = input;
  const periodKind: PeriodKind = input.periodKind ?? 'provider_reset';
  const monthlyMode: MonthlyMode = input.monthlyMode ?? plan.monthlyMode ?? 'rolling_30d';
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  const normWeights = normalizeWorkingDaysWeights(input.workingDaysWeights ?? plan.workingDaysWeights);
  const offsetPct =
    typeof input.planStartOffsetPct === 'number' &&
    Number.isFinite(input.planStartOffsetPct) &&
    input.planStartOffsetPct >= 0 &&
    input.planStartOffsetPct < 100
      ? input.planStartOffsetPct
      : plan.planStartOffsetPct;

  let periodStartMs =
    typeof input.periodStartMs === 'number' && Number.isFinite(input.periodStartMs) ? input.periodStartMs : null;
  let periodEndMs =
    typeof input.periodEndMs === 'number' && Number.isFinite(input.periodEndMs) ? input.periodEndMs : null;

  if (periodStartMs === null || periodEndMs === null) {
    const resolved = resolvePeriodBounds({
      periodKind,
      monthlyMode,
      customPeriodDays: input.customPeriodDays ?? plan.periodDays,
      windowDurationMinutes: input.windowDurationMinutes ?? plan.periodDays * 1440,
      nowMs,
      resetsAt,
      anchorAt,
      createdAt,
      timezone: tz,
    });
    periodStartMs = resolved.periodStartMs;
    periodEndMs = resolved.periodEndMs;
  }

  const periodDurationMs =
    periodStartMs !== null && periodEndMs !== null && periodEndMs > periodStartMs
      ? periodEndMs - periodStartMs
      : plan.periodDays * ONE_DAY_MS;

  let elapsedDays = 0;
  let weightedElapsedFraction = 0;
  if (periodStartMs !== null) {
    const clampedEnd = Math.min(nowMs, periodStartMs + periodDurationMs);
    const elapsedMs = Math.max(0, clampedEnd - periodStartMs);
    elapsedDays = elapsedMs / ONE_DAY_MS;

    if (normWeights !== null && periodEndMs !== null && periodEndMs > periodStartMs) {
      const totalWeight = integrateWorkingWeight(periodStartMs, periodEndMs, normWeights, tz);
      if (totalWeight > 0) {
        const elapsedWeight = integrateWorkingWeight(periodStartMs, clampedEnd, normWeights, tz);
        const planScale = plan.periodDays > 0 && plan.targetDays > 0 ? plan.periodDays / plan.targetDays : 1;
        weightedElapsedFraction = Math.min(1, Math.max(0, (elapsedWeight / totalWeight) * planScale));
      } else {
        weightedElapsedFraction = 0;
      }
    } else {
      const targetDurationMs =
        periodKind === 'monthly' && monthlyMode === 'calendar_month' && plan.periodDays > 0
          ? periodDurationMs * (plan.targetDays / plan.periodDays)
          : plan.targetDays * ONE_DAY_MS;
      weightedElapsedFraction = targetDurationMs > 0 ? Math.min(1, Math.max(0, elapsedMs / targetDurationMs)) : 0;
    }
  }

  const offsetFrac = Math.max(0, Math.min(1, offsetPct / 100));
  const planShare = Math.min(1, Math.max(0, offsetFrac + (1 - offsetFrac) * weightedElapsedFraction));
  const expectedPct = round(plan.allowancePct * planShare, 4);
  const warnLinePct = round(Math.min(plan.effectiveAllowancePct, expectedPct + plan.warnMarginPts + plan.extraSharePct), 4);
  const blockLinePct = round(Math.min(plan.effectiveAllowancePct, expectedPct + plan.blockMarginPts + plan.extraSharePct), 4);

  return {
    elapsedDays: round(elapsedDays, 6),
    weightedElapsedFraction: round(weightedElapsedFraction, 6),
    expectedPct,
    warnLinePct,
    blockLinePct,
    periodStartMs,
    periodEndMs,
  };
}
