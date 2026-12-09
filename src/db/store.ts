import type { Pool, PoolClient } from 'pg';
import { calculateBurnPlan, DEFAULT_QUIET_RESERVE_PCT } from '../shared/calculator.js';
import type {
  ActionOnBlock,
  BudgetDefinition,
  BudgetGroup,
  BudgetGroupMember,
  BudgetGroupUpsertInput,
  BudgetMemberHold,
  BudgetOverride,
  BudgetOverrideCreateInput,
  BudgetProvider,
  BudgetState,
  BudgetUpsertInput,
  BudgetWarning,
  BurnPlanMode,
  EnrolmentStatusView,
  GroupBlockScope,
  MeasureKind,
  MonthlyMode,
  OverrideKind,
  OwnerKind,
  PeriodKind,
  PreparedCoreRelease,
  QuotaObservationPoint,
  TelemetryCostRollupPoint,
  TelemetryHourRollupPoint,
  TelemetryRollupsData,
  TelemetrySelector,
  TokenKind,
  WarningKind,
  WindowSelector,
} from '../shared/types.js';
import { validateWebhookUrlSyntax, WebhookUrlError } from '../shared/webhookUrl.js';
import { decryptCredentialSecret, encryptCredentialSecret, SecretStoreKeyError } from './crypto.js';
import { assertIsolatedPluginDatabase, type Queryable } from './migrate.js';

export class BudgetValidationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'BudgetValidationError';
    this.code = code;
    this.status = status;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const PROVIDERS: readonly BudgetProvider[] = ['claude-code', 'openai', 'github-copilot', 'custom', 'antigravity'];
const MEASURE_KINDS: readonly MeasureKind[] = ['provider_quota', 'telemetry_tokens', 'telemetry_requests', 'telemetry_cost'];
const TOKEN_KINDS: readonly TokenKind[] = ['total', 'all', 'input', 'output', 'cached_read', 'cached_write', 'reasoning', 'tool'];
const OWNER_KINDS: readonly OwnerKind[] = ['connector', 'group'];
const GROUP_BLOCK_SCOPES: readonly GroupBlockScope[] = ['ahead_member', 'whole_group'];
const PERIOD_KINDS: readonly PeriodKind[] = ['provider_reset', 'daily', 'weekly', 'monthly', 'custom_days'];
const MONTHLY_MODES: readonly MonthlyMode[] = ['calendar_month', 'rolling_30d'];
const BURN_MODES: readonly BurnPlanMode[] = ['pace_percent', 'target_days'];
const BLOCK_ACTIONS: readonly ActionOnBlock[] = ['hold_connector', 'warn_only'];
const OVERRIDE_KINDS: readonly OverrideKind[] = ['snooze_warnings', 'allowance_override', 'release_request'];

const toIso = (val: unknown): string | null =>
  val === null || val === undefined ? null : new Date(val as string | Date).toISOString();

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new BudgetValidationError('BUDGET_INVALID_UUID', `${field} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function validateWindowSelector(raw: unknown, measureKind: MeasureKind): WindowSelector {
  if (measureKind !== 'provider_quota') {
    if (raw === undefined || raw === null) return { mode: 'telemetry' };
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      const m = (raw as Record<string, unknown>).mode;
      if (m === 'telemetry' || m === 'provider_weekly') {
        return { mode: 'telemetry' };
      }
    }
  }
  if (raw === undefined || raw === null) {
    return { mode: 'provider_weekly' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BudgetValidationError('BUDGET_INVALID_WINDOW_SELECTOR', 'windowSelector must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'telemetry' && measureKind !== 'provider_quota') {
    return { mode: 'telemetry' };
  }
  if (obj.mode === 'provider_weekly') {
    return { mode: 'provider_weekly' };
  }
  if (obj.mode === 'window_id') {
    if (typeof obj.windowId !== 'string' || !WINDOW_ID_RE.test(obj.windowId)) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_WINDOW_SELECTOR',
        'windowSelector.windowId must match ^[a-z][a-z0-9_-]{0,63}$',
      );
    }
    const out: WindowSelector = { mode: 'window_id', windowId: obj.windowId };
    if (typeof obj.windowLabel === 'string' && obj.windowLabel.trim().length > 0 && obj.windowLabel.length <= 80) {
      out.windowLabel = obj.windowLabel.trim();
    }
    if (
      typeof obj.durationMinutes === 'number' &&
      Number.isInteger(obj.durationMinutes) &&
      obj.durationMinutes > 0 &&
      obj.durationMinutes <= 527040
    ) {
      out.durationMinutes = obj.durationMinutes;
    }
    return out;
  }
  throw new BudgetValidationError('BUDGET_INVALID_WINDOW_SELECTOR', 'Unsupported windowSelector.mode');
}

function validateTelemetrySelector(raw: unknown, measureKind: MeasureKind): TelemetrySelector | null {
  if (measureKind === 'provider_quota') {
    return null;
  }
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new BudgetValidationError('BUDGET_INVALID_TELEMETRY_SELECTOR', 'telemetrySelector must be an object');
  }
  const obj = (raw ?? {}) as Record<string, unknown>;
  if (measureKind === 'telemetry_tokens') {
    const rawKind = obj.tokenKind === undefined || obj.tokenKind === null ? 'total' : obj.tokenKind;
    if (typeof rawKind !== 'string' || !TOKEN_KINDS.includes(rawKind as TokenKind)) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_TELEMETRY_SELECTOR',
        `telemetrySelector.tokenKind must be one of ${TOKEN_KINDS.join(', ')}`,
      );
    }
    return { tokenKind: rawKind as TokenKind };
  }
  if (measureKind === 'telemetry_cost') {
    const rawCurrency = typeof obj.currency === 'string' ? obj.currency.trim().toUpperCase() : '';
    if (!CURRENCY_RE.test(rawCurrency)) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_CURRENCY',
        'telemetrySelector.currency must be an explicit 3-letter ISO currency code (e.g. USD)',
      );
    }
    return { currency: rawCurrency };
  }
  return {};
}

function validateTimezone(tz: unknown): string {
  if (tz === undefined || tz === null || tz === '') return 'UTC';
  if (typeof tz !== 'string' || tz.trim().length === 0 || tz.trim().length > 80) {
    throw new BudgetValidationError('BUDGET_INVALID_TIMEZONE', 'timezone must be a valid IANA timezone');
  }
  const trimmed = tz.trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
    throw new BudgetValidationError('BUDGET_INVALID_TIMEZONE', `Unknown timezone: ${trimmed}`);
  }
  return trimmed;
}

function validateWorkingDaysWeights(raw: unknown): number[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length !== 7) {
    throw new BudgetValidationError(
      'BUDGET_INVALID_WORKING_DAYS',
      'workingDaysWeights must be an array of 7 non-negative numbers [sun..sat]',
    );
  }
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    const val = raw[i];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_WORKING_DAYS',
        'workingDaysWeights entries must be finite numbers >= 0',
      );
    }
    out.push(val);
    sum += val;
  }
  if (!Number.isFinite(sum) || sum <= 0) {
    throw new BudgetValidationError(
      'BUDGET_INVALID_WORKING_DAYS',
      'workingDaysWeights must have a positive sum > 0',
    );
  }
  return out;
}

export interface NormalizedBudgetFields {
  name: string;
  ownerKind: OwnerKind;
  connectorId: string | null;
  groupId: string | null;
  connectorLabel: string | null;
  provider: BudgetProvider;
  providerAccountId: string | null;
  measureKind: MeasureKind;
  telemetrySelector: TelemetrySelector | null;
  allowanceAmount: number | null;
  windowSelector: WindowSelector;
  periodKind: PeriodKind;
  monthlyMode: MonthlyMode;
  customPeriodDays: number | null;
  anchorAt: string | null;
  timezone: string;
  workingDaysWeights: number[] | null;
  planStartOffsetPct: number;
  allowancePct: number;
  burnPlanMode: BurnPlanMode;
  pacePercent: number;
  targetDays: number;
  warnMarginPts: number | null;
  blockMarginPts: number | null;
  burstEnabled: boolean;
  burstWindowHours: number;
  burstDayFraction: number;
  actionOnBlock: ActionOnBlock;
  agentsOnly: boolean;
  quietHoursEnabled: boolean;
  quietStartMinute: number | null;
  quietEndMinute: number | null;
  quietReservePct: number | null;
  webhookUrl: string | null;
  enabled: boolean;
}

export function normalizeBudgetInput(input: BudgetUpsertInput): NormalizedBudgetFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BudgetValidationError('BUDGET_INVALID_BODY', 'Budget payload must be a JSON object');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 120) {
    throw new BudgetValidationError('BUDGET_INVALID_NAME', 'name must be 1 to 120 characters');
  }

  const ownerKind: OwnerKind = input.ownerKind === undefined ? 'connector' : input.ownerKind;
  if (!OWNER_KINDS.includes(ownerKind)) {
    throw new BudgetValidationError('BUDGET_INVALID_OWNER', 'ownerKind must be connector or group');
  }

  let connectorId: string | null = null;
  let groupId: string | null = null;
  if (ownerKind === 'connector') {
    connectorId = requireUuid(input.connectorId, 'connectorId');
    if (input.groupId !== undefined && input.groupId !== null && input.groupId !== '') {
      throw new BudgetValidationError('BUDGET_INVALID_OWNER', 'connector budgets must not specify groupId');
    }
  } else {
    groupId = requireUuid(input.groupId, 'groupId');
    if (input.connectorId !== undefined && input.connectorId !== null && input.connectorId !== '') {
      throw new BudgetValidationError('BUDGET_INVALID_OWNER', 'group budgets must not specify connectorId');
    }
  }

  const connectorLabel =
    typeof input.connectorLabel === 'string' && input.connectorLabel.trim().length > 0
      ? input.connectorLabel.trim().slice(0, 160)
      : null;

  const measureKind: MeasureKind = input.measureKind ?? 'provider_quota';
  if (!MEASURE_KINDS.includes(measureKind)) {
    throw new BudgetValidationError(
      'BUDGET_INVALID_MEASURE',
      'measureKind must be provider_quota, telemetry_tokens, telemetry_requests, or telemetry_cost',
    );
  }
  if (ownerKind === 'group' && measureKind !== 'provider_quota') {
    throw new BudgetValidationError(
      'BUDGET_INVALID_MEASURE',
      'Group budgets currently support provider_quota pool measure only',
    );
  }

  const provider: BudgetProvider = input.provider ?? (measureKind === 'provider_quota' ? 'claude-code' : 'custom');
  if (!PROVIDERS.includes(provider)) {
    throw new BudgetValidationError('BUDGET_INVALID_PROVIDER', 'Unsupported provider');
  }
  // Owner ruling E978 item 1 (TQ1 = unsupported): no Antigravity quota is read,
  // so a quota-percent budget on it could never be measured. Its sessions,
  // models and tokens are telemetry, so the telemetry measures stay open.
  if (provider === 'antigravity' && measureKind === 'provider_quota') {
    throw new BudgetValidationError(
      'BUDGET_PROVIDER_QUOTA_UNSUPPORTED',
      'Antigravity reports no quota (unsupported); use a telemetry measure for an Antigravity budget',
    );
  }

  let providerAccountId: string | null = null;
  if (input.providerAccountId !== undefined && input.providerAccountId !== null && input.providerAccountId !== '') {
    if (typeof input.providerAccountId !== 'string' || !OPAQUE_ID_RE.test(input.providerAccountId)) {
      throw new BudgetValidationError('BUDGET_INVALID_PROVIDER_ACCOUNT', 'providerAccountId is malformed');
    }
    providerAccountId = input.providerAccountId;
  }

  const telemetrySelector = validateTelemetrySelector(input.telemetrySelector, measureKind);

  let allowanceAmount: number | null = null;
  if (measureKind === 'provider_quota') {
    if (input.allowanceAmount !== undefined && input.allowanceAmount !== null) {
      if (typeof input.allowanceAmount !== 'number' || !Number.isFinite(input.allowanceAmount) || input.allowanceAmount <= 0) {
        throw new BudgetValidationError('BUDGET_INVALID_ALLOWANCE_AMOUNT', 'allowanceAmount must be a finite number > 0');
      }
    }
  } else {
    if (
      typeof input.allowanceAmount !== 'number' ||
      !Number.isFinite(input.allowanceAmount) ||
      input.allowanceAmount <= 0 ||
      input.allowanceAmount > 1e15
    ) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_ALLOWANCE_AMOUNT',
        'allowanceAmount must be a finite number > 0 for telemetry budgets',
      );
    }
    allowanceAmount = input.allowanceAmount;
  }

  const windowSelector = validateWindowSelector(input.windowSelector, measureKind);
  const periodKind: PeriodKind = input.periodKind ?? (measureKind === 'provider_quota' ? 'provider_reset' : 'daily');
  if (!PERIOD_KINDS.includes(periodKind)) {
    throw new BudgetValidationError('BUDGET_INVALID_PERIOD', 'Unsupported periodKind');
  }
  if (measureKind !== 'provider_quota' && periodKind === 'provider_reset') {
    throw new BudgetValidationError(
      'BUDGET_INVALID_PERIOD',
      'Telemetry budgets require daily, weekly, monthly, or custom_days periodKind (not provider_reset)',
    );
  }

  let customPeriodDays: number | null = null;
  if (periodKind === 'custom_days') {
    if (
      typeof input.customPeriodDays !== 'number' ||
      !Number.isFinite(input.customPeriodDays) ||
      input.customPeriodDays <= 0 ||
      input.customPeriodDays > 366
    ) {
      throw new BudgetValidationError('BUDGET_INVALID_PERIOD', 'customPeriodDays must be > 0 and <= 366');
    }
    customPeriodDays = Math.round(input.customPeriodDays * 1000) / 1000;
  }

  let anchorAt: string | null = null;
  if (input.anchorAt !== undefined && input.anchorAt !== null && input.anchorAt !== '') {
    if (typeof input.anchorAt !== 'string' || Number.isNaN(Date.parse(input.anchorAt))) {
      throw new BudgetValidationError('BUDGET_INVALID_ANCHOR', 'anchorAt must be a valid ISO timestamp');
    }
    anchorAt = new Date(input.anchorAt).toISOString();
  }

  const monthlyMode: MonthlyMode =
    input.monthlyMode === undefined || input.monthlyMode === null ? 'rolling_30d' : input.monthlyMode;
  if (!MONTHLY_MODES.includes(monthlyMode)) {
    throw new BudgetValidationError('BUDGET_INVALID_MONTHLY_MODE', 'monthlyMode must be calendar_month or rolling_30d');
  }

  const timezone = validateTimezone(input.timezone);
  const workingDaysWeights = validateWorkingDaysWeights(input.workingDaysWeights);

  const planStartOffsetPct =
    input.planStartOffsetPct === undefined || input.planStartOffsetPct === null ? 0 : input.planStartOffsetPct;
  if (
    typeof planStartOffsetPct !== 'number' ||
    !Number.isFinite(planStartOffsetPct) ||
    planStartOffsetPct < 0 ||
    planStartOffsetPct >= 100
  ) {
    throw new BudgetValidationError(
      'BUDGET_INVALID_PLAN_START_OFFSET',
      'planStartOffsetPct must be a finite number >= 0 and < 100',
    );
  }

  const allowancePct = measureKind === 'provider_quota' ? (input.allowancePct === undefined ? 100 : input.allowancePct) : 100;
  if (typeof allowancePct !== 'number' || !Number.isFinite(allowancePct) || allowancePct <= 0 || allowancePct > 100) {
    throw new BudgetValidationError('BUDGET_INVALID_ALLOWANCE', 'allowancePct must be > 0 and <= 100');
  }

  const burnPlanMode: BurnPlanMode = input.burnPlanMode ?? 'pace_percent';
  if (!BURN_MODES.includes(burnPlanMode)) {
    throw new BudgetValidationError('BUDGET_INVALID_BURN_PLAN', 'burnPlanMode must be pace_percent or target_days');
  }

  if (burnPlanMode === 'pace_percent' && input.pacePercent !== undefined) {
    if (
      typeof input.pacePercent !== 'number' ||
      !Number.isFinite(input.pacePercent) ||
      input.pacePercent <= 0 ||
      input.pacePercent > 10000
    ) {
      throw new BudgetValidationError('BUDGET_INVALID_BURN_PLAN', 'pacePercent must be > 0 and <= 10000');
    }
  }
  if (burnPlanMode === 'target_days' && input.targetDays !== undefined) {
    if (
      typeof input.targetDays !== 'number' ||
      !Number.isFinite(input.targetDays) ||
      input.targetDays <= 0 ||
      input.targetDays > 366
    ) {
      throw new BudgetValidationError('BUDGET_INVALID_BURN_PLAN', 'targetDays must be > 0 and <= 366');
    }
  }

  const plan = calculateBurnPlan({
    periodKind,
    monthlyMode,
    customPeriodDays,
    windowDurationMinutes: windowSelector.mode === 'window_id' ? windowSelector.durationMinutes : undefined,
    measureKind,
    telemetrySelector,
    allowanceAmount,
    allowancePct,
    workingDaysWeights,
    planStartOffsetPct,
    timezone,
    burnPlanMode,
    pacePercent: input.pacePercent,
    targetDays: input.targetDays,
  });
  if (plan.targetDays <= 0 || plan.targetDays > 366 || plan.pacePercent <= 0 || plan.pacePercent > 10000) {
    throw new BudgetValidationError('BUDGET_INVALID_BURN_PLAN', 'Derived burn pace/targetDays is out of bounds');
  }

  const warnMarginPts =
    input.warnMarginPts === undefined || input.warnMarginPts === null ? null : input.warnMarginPts;
  if (warnMarginPts !== null && (typeof warnMarginPts !== 'number' || !Number.isFinite(warnMarginPts) || warnMarginPts <= 0 || warnMarginPts > 100)) {
    throw new BudgetValidationError('BUDGET_INVALID_MARGINS', 'warnMarginPts must be > 0 and <= 100');
  }
  const blockMarginPts =
    input.blockMarginPts === undefined || input.blockMarginPts === null ? null : input.blockMarginPts;
  if (blockMarginPts !== null && (typeof blockMarginPts !== 'number' || !Number.isFinite(blockMarginPts) || blockMarginPts <= 0 || blockMarginPts > 100)) {
    throw new BudgetValidationError('BUDGET_INVALID_MARGINS', 'blockMarginPts must be > 0 and <= 100');
  }
  const effectiveWarn = warnMarginPts ?? plan.defaultWarnMarginPts;
  const effectiveBlock = blockMarginPts ?? plan.defaultBlockMarginPts;
  if (effectiveWarn >= effectiveBlock) {
    throw new BudgetValidationError('BUDGET_INVALID_MARGINS', 'warnMarginPts must be strictly less than blockMarginPts');
  }

  const burstEnabled = input.burstEnabled === undefined ? true : Boolean(input.burstEnabled);
  const burstWindowHours = input.burstWindowHours === undefined ? 3 : input.burstWindowHours;
  if (typeof burstWindowHours !== 'number' || !Number.isFinite(burstWindowHours) || burstWindowHours <= 0 || burstWindowHours > 168) {
    throw new BudgetValidationError('BUDGET_INVALID_BURST', 'burstWindowHours must be > 0 and <= 168');
  }
  const burstDayFraction = input.burstDayFraction === undefined ? 0.5 : input.burstDayFraction;
  if (typeof burstDayFraction !== 'number' || !Number.isFinite(burstDayFraction) || burstDayFraction <= 0 || burstDayFraction > 10) {
    throw new BudgetValidationError('BUDGET_INVALID_BURST', 'burstDayFraction must be > 0 and <= 10');
  }

  const actionOnBlock: ActionOnBlock = input.actionOnBlock ?? 'hold_connector';
  if (!BLOCK_ACTIONS.includes(actionOnBlock)) {
    throw new BudgetValidationError('BUDGET_INVALID_ACTION', 'actionOnBlock must be hold_connector or warn_only');
  }
  if (input.agentsOnly !== undefined && typeof input.agentsOnly !== 'boolean') {
    throw new BudgetValidationError('BUDGET_INVALID_AGENTS_ONLY', 'agentsOnly must be a boolean');
  }
  const agentsOnly = input.agentsOnly === true;

  if (input.quietHoursEnabled !== undefined && typeof input.quietHoursEnabled !== 'boolean') {
    throw new BudgetValidationError('BUDGET_INVALID_QUIET_HOURS', 'quietHoursEnabled must be a boolean');
  }
  const quietHoursEnabled = input.quietHoursEnabled === true;

  let quietStartMinute: number | null = null;
  if (input.quietStartMinute !== undefined && input.quietStartMinute !== null) {
    if (
      typeof input.quietStartMinute !== 'number' ||
      !Number.isInteger(input.quietStartMinute) ||
      input.quietStartMinute < 0 ||
      input.quietStartMinute > 1439
    ) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_QUIET_HOURS',
        'quietStartMinute must be an integer between 0 and 1439',
      );
    }
    quietStartMinute = input.quietStartMinute;
  }

  let quietEndMinute: number | null = null;
  if (input.quietEndMinute !== undefined && input.quietEndMinute !== null) {
    if (
      typeof input.quietEndMinute !== 'number' ||
      !Number.isInteger(input.quietEndMinute) ||
      input.quietEndMinute < 0 ||
      input.quietEndMinute > 1439
    ) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_QUIET_HOURS',
        'quietEndMinute must be an integer between 0 and 1439',
      );
    }
    quietEndMinute = input.quietEndMinute;
  }

  let quietReservePct: number | null = null;
  if (input.quietReservePct !== undefined && input.quietReservePct !== null) {
    if (
      typeof input.quietReservePct !== 'number' ||
      !Number.isFinite(input.quietReservePct) ||
      input.quietReservePct <= 0 ||
      input.quietReservePct >= 100
    ) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_QUIET_HOURS',
        'quietReservePct must be a finite number > 0 and < 100',
      );
    }
    quietReservePct = input.quietReservePct;
  }

  if (quietHoursEnabled) {
    if (quietStartMinute === null || quietEndMinute === null) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_QUIET_HOURS',
        'quietStartMinute and quietEndMinute are required when quietHoursEnabled is true',
      );
    }
    if (quietStartMinute === quietEndMinute) {
      throw new BudgetValidationError(
        'BUDGET_INVALID_QUIET_HOURS',
        'quietStartMinute and quietEndMinute must not be equal',
      );
    }
    if (quietReservePct === null) {
      quietReservePct = DEFAULT_QUIET_RESERVE_PCT;
    }
  } else if (quietStartMinute !== null && quietEndMinute !== null && quietStartMinute === quietEndMinute) {
    throw new BudgetValidationError(
      'BUDGET_INVALID_QUIET_HOURS',
      'quietStartMinute and quietEndMinute must not be equal',
    );
  }

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);

  let webhookUrl: string | null = null;
  try {
    webhookUrl = validateWebhookUrlSyntax(input.webhookUrl);
  } catch (err) {
    if (err instanceof WebhookUrlError) {
      throw new BudgetValidationError(err.code, err.message, err.status);
    }
    throw err;
  }

  return {
    name,
    ownerKind,
    connectorId,
    groupId,
    connectorLabel,
    provider,
    providerAccountId,
    measureKind,
    telemetrySelector,
    allowanceAmount,
    windowSelector,
    periodKind,
    monthlyMode,
    customPeriodDays,
    anchorAt,
    timezone,
    workingDaysWeights,
    planStartOffsetPct,
    allowancePct,
    burnPlanMode,
    pacePercent: plan.pacePercent,
    targetDays: plan.targetDays,
    warnMarginPts,
    blockMarginPts,
    burstEnabled,
    burstWindowHours,
    burstDayFraction,
    actionOnBlock,
    agentsOnly,
    quietHoursEnabled,
    quietStartMinute,
    quietEndMinute,
    quietReservePct,
    webhookUrl,
    enabled,
  };
}

function mapBudgetRow(r: Record<string, unknown>): BudgetDefinition {
  const ownerKind = (r.owner_kind === 'group' ? 'group' : 'connector') as OwnerKind;
  const measureKind = (r.measure_kind as MeasureKind | undefined) ?? 'provider_quota';
  const rawTelSel =
    r.telemetry_selector === null || r.telemetry_selector === undefined
      ? null
      : typeof r.telemetry_selector === 'string'
        ? (JSON.parse(r.telemetry_selector) as TelemetrySelector)
        : (r.telemetry_selector as TelemetrySelector);
  const rawWeights =
    r.working_days_weights === null || r.working_days_weights === undefined
      ? null
      : typeof r.working_days_weights === 'string'
        ? (JSON.parse(r.working_days_weights) as number[])
        : Array.isArray(r.working_days_weights)
          ? (r.working_days_weights as number[]).map(Number)
          : null;
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    name: String(r.name),
    ownerKind,
    connectorId: r.connector_id === null || r.connector_id === undefined ? null : String(r.connector_id),
    groupId: r.group_id === null || r.group_id === undefined ? null : String(r.group_id),
    groupName: r.group_name === null || r.group_name === undefined ? null : String(r.group_name),
    blockScope:
      r.block_scope === 'whole_group' || r.block_scope === 'ahead_member'
        ? (r.block_scope as GroupBlockScope)
        : null,
    connectorLabel: r.connector_label === null || r.connector_label === undefined ? null : String(r.connector_label),
    provider: r.provider as BudgetProvider,
    providerAccountId: r.provider_account_id === null || r.provider_account_id === undefined ? null : String(r.provider_account_id),
    measureKind,
    telemetrySelector: rawTelSel,
    allowanceAmount: r.allowance_amount === null || r.allowance_amount === undefined ? null : Number(r.allowance_amount),
    windowSelector: (typeof r.window_selector === 'string' ? JSON.parse(r.window_selector) : r.window_selector) as WindowSelector,
    periodKind: r.period_kind as PeriodKind,
    monthlyMode: (r.monthly_mode === 'calendar_month' ? 'calendar_month' : 'rolling_30d') as MonthlyMode,
    customPeriodDays: r.custom_period_days === null || r.custom_period_days === undefined ? null : Number(r.custom_period_days),
    anchorAt: toIso(r.anchor_at),
    timezone: String(r.timezone),
    workingDaysWeights: rawWeights,
    planStartOffsetPct:
      r.plan_start_offset_pct === null || r.plan_start_offset_pct === undefined ? 0 : Number(r.plan_start_offset_pct),
    allowancePct: Number(r.allowance_pct),
    burnPlanMode: r.burn_plan_mode as BurnPlanMode,
    pacePercent: Number(r.pace_percent),
    targetDays: Number(r.target_days),
    warnMarginPts: r.warn_margin_pts === null || r.warn_margin_pts === undefined ? null : Number(r.warn_margin_pts),
    blockMarginPts: r.block_margin_pts === null || r.block_margin_pts === undefined ? null : Number(r.block_margin_pts),
    burstEnabled: r.burst_enabled === true,
    burstWindowHours: Number(r.burst_window_hours),
    burstDayFraction: Number(r.burst_day_fraction),
    actionOnBlock: r.action_on_block as ActionOnBlock,
    agentsOnly: r.agents_only === true,
    quietHoursEnabled: r.quiet_hours_enabled === true,
    quietStartMinute: r.quiet_start_minute === null || r.quiet_start_minute === undefined ? null : Number(r.quiet_start_minute),
    quietEndMinute: r.quiet_end_minute === null || r.quiet_end_minute === undefined ? null : Number(r.quiet_end_minute),
    quietReservePct: r.quiet_reserve_pct === null || r.quiet_reserve_pct === undefined ? null : Number(r.quiet_reserve_pct),
    webhookUrl: r.webhook_url === null || r.webhook_url === undefined ? null : String(r.webhook_url),
    enabled: r.enabled === true,
    currentState: r.current_state as BudgetState,
    lastEvaluatedAt: toIso(r.last_evaluated_at),
    lastObservedAt: toIso(r.last_observed_at),
    lastUsedPct: r.last_used_pct === null || r.last_used_pct === undefined ? null : Number(r.last_used_pct),
    lastUsedAmount: r.last_used_amount === null || r.last_used_amount === undefined ? null : Number(r.last_used_amount),
    lastExpectedPct: r.last_expected_pct === null || r.last_expected_pct === undefined ? null : Number(r.last_expected_pct),
    lastBurstDeltaPct: r.last_burst_delta_pct === null || r.last_burst_delta_pct === undefined ? null : Number(r.last_burst_delta_pct),
    lastResetsAt: toIso(r.last_resets_at),
    activeHoldId: r.active_hold_id === null || r.active_hold_id === undefined ? null : String(r.active_hold_id),
    activeHoldReasonCode:
      r.active_hold_reason_code === null || r.active_hold_reason_code === undefined ? null : String(r.active_hold_reason_code),
    heldAtUsedPct: r.held_at_used_pct === null || r.held_at_used_pct === undefined ? null : Number(r.held_at_used_pct),
    heldAtUsedAmount: r.held_at_used_amount === null || r.held_at_used_amount === undefined ? null : Number(r.held_at_used_amount),
    createdBy: String(r.created_by),
    createdAt: toIso(r.created_at)!,
    updatedAt: toIso(r.updated_at)!,
  };
}

function mapGroupMemberRow(r: Record<string, unknown>): BudgetGroupMember {
  return {
    groupId: String(r.group_id),
    accountId: String(r.account_id),
    connectorId: String(r.connector_id),
    connectorLabel: r.connector_label === null || r.connector_label === undefined ? null : String(r.connector_label),
    createdAt: toIso(r.created_at)!,
  };
}

function mapMemberHoldRow(r: Record<string, unknown>): BudgetMemberHold {
  return {
    budgetId: String(r.budget_id),
    connectorId: String(r.connector_id),
    accountId: String(r.account_id),
    coreHoldId: r.core_hold_id === null || r.core_hold_id === undefined ? null : String(r.core_hold_id),
    holdReasonCode: r.hold_reason_code === null || r.hold_reason_code === undefined ? null : String(r.hold_reason_code),
    heldAtUsedPct: r.held_at_used_pct === null || r.held_at_used_pct === undefined ? null : Number(r.held_at_used_pct),
    openedAt: toIso(r.opened_at)!,
    updatedAt: toIso(r.updated_at)!,
  };
}

function mapOverrideRow(r: Record<string, unknown>): BudgetOverride {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    budgetId: String(r.budget_id),
    overrideKind: r.override_kind as OverrideKind,
    actorId: String(r.actor_id),
    actorIsAdmin: r.actor_is_admin === true,
    extraPct: r.extra_pct === null || r.extra_pct === undefined ? null : Number(r.extra_pct),
    extraAmount: r.extra_amount === null || r.extra_amount === undefined ? null : Number(r.extra_amount),
    durationHours: Number(r.duration_hours),
    expiresAt: toIso(r.expires_at)!,
    coreHoldId: r.core_hold_id === null || r.core_hold_id === undefined ? null : String(r.core_hold_id),
    reason: r.reason === null || r.reason === undefined ? null : String(r.reason),
    createdAt: toIso(r.created_at)!,
    cancelledAt: toIso(r.cancelled_at),
  };
}

function mapWarningRow(r: Record<string, unknown>): BudgetWarning {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    budgetId: r.budget_id === null || r.budget_id === undefined ? null : String(r.budget_id),
    warningKind: r.warning_kind as WarningKind,
    since: toIso(r.since)!,
    seenAt: toIso(r.seen_at),
    resolvedAt: toIso(r.resolved_at),
    summary: String(r.summary),
    webhookSentForSince: toIso(r.webhook_sent_for_since),
  };
}

export interface ActiveEnrolmentSecret {
  accountId: string;
  holdConnectorId: string | null;
  secret: string;
}

export interface EvaluationRecordInput {
  budgetId: string;
  accountId: string;
  connectorId: string | null;
  groupId?: string | null;
  evaluatedAt: string;
  previousState: BudgetState;
  nextState: BudgetState;
  reasonCode: string | null;
  reasonText: string | null;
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
  resetDetected: boolean;
  stale: boolean;
  coreReadDegraded: boolean;
  lastObservedAt: string | null;
  lastResetsAt: string | null;
  activeHoldId: string | null;
  activeHoldReasonCode: string | null;
  heldAtUsedPct: number | null;
  heldAtUsedAmount?: number | null;
  preservePeriodWatermarks?: boolean;
  details?: Record<string, unknown>;
}

export interface HoldActionAuditInput {
  accountId: string;
  budgetId: string | null;
  connectorId: string;
  action: 'set' | 'clear';
  reasonCode: string;
  reasonText: string | null;
  newCrossing: boolean;
  outcome: 'applied' | 'kept' | 'refused_released_until' | 'failed_open' | 'refused_other';
  httpStatus: number | null;
  coreHoldId: string | null;
  errorCode: string | null;
  errorDetail: string | null;
}

export class BudgetsStore {
  constructor(
    private readonly pool: Pool,
    private readonly secretKey: string | undefined,
  ) {}

  async verifyIsolation(): Promise<void> {
    await assertIsolatedPluginDatabase(this.pool);
  }

  private async assertNotHoldConnector(
    accountId: string,
    connectorIds: readonly string[],
    q: Queryable = this.pool,
  ): Promise<void> {
    if (connectorIds.length === 0) return;
    const acc = requireUuid(accountId, 'accountId');
    const res = await q.query<{ hold_connector_id: string | null }>(
      `SELECT hold_connector_id::text AS hold_connector_id
         FROM budgets_account_enrolments
        WHERE account_id = $1::uuid AND hold_connector_id IS NOT NULL`,
      [acc],
    );
    const holdConn = res.rows[0]?.hold_connector_id?.toLowerCase();
    if (holdConn && connectorIds.some((c) => c.toLowerCase() === holdConn)) {
      throw new BudgetValidationError(
        'HOLD_CONNECTOR_NOT_ALLOWED',
        'An Account hold Connector cannot be added to a budget or connector group (R2-N6)',
        400,
      );
    }
  }

  async getEnrolmentStatus(accountId: string): Promise<EnrolmentStatusView> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT hold_connector_id::text AS hold_connector_id, key_hint, status, last_read_at, last_error_code, updated_at
         FROM budgets_account_enrolments
        WHERE account_id = $1::uuid`,
      [acc],
    );
    const row = res.rows[0];
    if (!row) {
      return {
        enrolled: false,
        holdConnectorId: null,
        keyHint: null,
        status: null,
        lastReadAt: null,
        lastErrorCode: null,
        updatedAt: null,
      };
    }
    return {
      enrolled: row.status === 'active',
      holdConnectorId: row.hold_connector_id ?? null,
      keyHint: String(row.key_hint),
      status: row.status as 'active' | 'revoked' | 'invalid',
      lastReadAt: toIso(row.last_read_at),
      lastErrorCode: row.last_error_code ?? null,
      updatedAt: toIso(row.updated_at),
    };
  }

  async saveEnrolmentCredential(input: {
    accountId: string;
    actorId: string;
    secret: string;
    holdConnectorId?: string | null;
  }): Promise<EnrolmentStatusView> {
    const acc = requireUuid(input.accountId, 'accountId');
    const actor = requireUuid(input.actorId, 'actorId');
    const holdConn =
      input.holdConnectorId !== undefined && input.holdConnectorId !== null && input.holdConnectorId !== ''
        ? requireUuid(input.holdConnectorId, 'holdConnectorId')
        : null;
    const enc = encryptCredentialSecret(input.secret, this.secretKey);
    await this.pool.query(
      `INSERT INTO budgets_account_enrolments
         (account_id, hold_connector_id, key_hint, credential_ciphertext, credential_iv, credential_tag, key_id, status, last_error_code, linked_by, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, 'active', NULL, $8::uuid, now())
       ON CONFLICT (account_id) DO UPDATE SET
         hold_connector_id = COALESCE(EXCLUDED.hold_connector_id, budgets_account_enrolments.hold_connector_id),
         key_hint = EXCLUDED.key_hint,
         credential_ciphertext = EXCLUDED.credential_ciphertext,
         credential_iv = EXCLUDED.credential_iv,
         credential_tag = EXCLUDED.credential_tag,
         key_id = EXCLUDED.key_id,
         status = 'active',
         last_error_code = NULL,
         linked_by = EXCLUDED.linked_by,
         updated_at = now()`,
      [acc, holdConn, enc.keyHint, enc.ciphertext, enc.iv, enc.tag, enc.keyId, actor],
    );
    return this.getEnrolmentStatus(acc);
  }

  async getDecryptedEnrolmentForAccount(accountId: string): Promise<ActiveEnrolmentSecret | null> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT account_id::text AS account_id, hold_connector_id::text AS hold_connector_id,
              credential_ciphertext, credential_iv, credential_tag, key_id
         FROM budgets_account_enrolments
        WHERE account_id = $1::uuid AND status = 'active'`,
      [acc],
    );
    const row = res.rows[0];
    if (!row) return null;
    const secret = decryptCredentialSecret(
      {
        ciphertext: row.credential_ciphertext as Buffer,
        iv: row.credential_iv as Buffer,
        tag: row.credential_tag as Buffer,
        keyId: String(row.key_id),
      },
      this.secretKey,
    );
    return {
      accountId: String(row.account_id),
      holdConnectorId: row.hold_connector_id ?? null,
      secret,
    };
  }

  async removeEnrolment(accountId: string): Promise<boolean> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query('DELETE FROM budgets_account_enrolments WHERE account_id = $1::uuid', [acc]);
    return (res.rowCount ?? 0) > 0;
  }

  async markEnrolmentSyncResult(
    accountId: string,
    result: { ok: boolean; errorCode?: string | null; markInvalid?: boolean },
  ): Promise<void> {
    const acc = requireUuid(accountId, 'accountId');
    if (result.ok) {
      await this.pool.query(
        `UPDATE budgets_account_enrolments
            SET last_read_at = now(), last_error_code = NULL, updated_at = now()
          WHERE account_id = $1::uuid`,
        [acc],
      );
    } else {
      await this.pool.query(
        `UPDATE budgets_account_enrolments
            SET last_error_code = $2,
                status = CASE WHEN $3::boolean THEN 'invalid' ELSE status END,
                updated_at = now()
          WHERE account_id = $1::uuid`,
        [acc, (result.errorCode ?? 'CORE_READ_FAILED').slice(0, 80), result.markInvalid === true],
      );
    }
  }

  async listActiveEnrolmentsWithSecrets(): Promise<ActiveEnrolmentSecret[]> {
    const res = await this.pool.query(
      `SELECT account_id::text AS account_id, hold_connector_id::text AS hold_connector_id,
              credential_ciphertext, credential_iv, credential_tag, key_id
         FROM budgets_account_enrolments
        WHERE status = 'active'
        ORDER BY account_id`,
    );
    const out: ActiveEnrolmentSecret[] = [];
    for (const row of res.rows) {
      const rowAcc = String(row.account_id);
      try {
        const secret = decryptCredentialSecret(
          {
            ciphertext: row.credential_ciphertext as Buffer,
            iv: row.credential_iv as Buffer,
            tag: row.credential_tag as Buffer,
            keyId: String(row.key_id),
          },
          this.secretKey,
        );
        out.push({
          accountId: rowAcc,
          holdConnectorId: row.hold_connector_id ?? null,
          secret,
        });
      } catch (err) {
        if (err instanceof SecretStoreKeyError) {
          throw err;
        }
        await this.markEnrolmentSyncResult(rowAcc, {
          ok: false,
          errorCode: 'CREDENTIAL_DECRYPT_FAILED',
          markInvalid: true,
        });
      }
    }
    return out;
  }

  // ─────────────────────── Connector Groups (C7, C8, R2-N6) ───────────────────────

  private async attachMembersToGroups(groupRows: Record<string, unknown>[], q: Queryable = this.pool): Promise<BudgetGroup[]> {
    if (groupRows.length === 0) return [];
    const groupIds = groupRows.map((r) => String(r.id));
    const memRes = await q.query(
      `SELECT * FROM budget_group_members WHERE group_id = ANY($1::uuid[]) ORDER BY created_at ASC, connector_id ASC`,
      [groupIds],
    );
    const byGroup = new Map<string, BudgetGroupMember[]>();
    for (const r of memRes.rows) {
      const m = mapGroupMemberRow(r as Record<string, unknown>);
      const arr = byGroup.get(m.groupId) ?? [];
      arr.push(m);
      byGroup.set(m.groupId, arr);
    }
    return groupRows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      name: String(r.name),
      blockScope: r.block_scope as GroupBlockScope,
      members: byGroup.get(String(r.id)) ?? [],
      createdBy: String(r.created_by),
      createdAt: toIso(r.created_at)!,
      updatedAt: toIso(r.updated_at)!,
    }));
  }

  async listGroups(accountId: string): Promise<BudgetGroup[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT * FROM budget_groups WHERE account_id = $1::uuid ORDER BY created_at ASC, id ASC`,
      [acc],
    );
    return this.attachMembersToGroups(res.rows as Record<string, unknown>[]);
  }

  async getGroup(accountId: string, groupId: string, q: Queryable = this.pool): Promise<BudgetGroup | null> {
    const acc = requireUuid(accountId, 'accountId');
    const gid = requireUuid(groupId, 'groupId');
    const res = await q.query(
      `SELECT * FROM budget_groups WHERE id = $1::uuid AND account_id = $2::uuid`,
      [gid, acc],
    );
    const groups = await this.attachMembersToGroups(res.rows as Record<string, unknown>[], q);
    return groups[0] ?? null;
  }

  private normalizeGroupMembers(rawMembers: BudgetGroupUpsertInput['members']): Array<{ connectorId: string; connectorLabel: string | null }> {
    if (rawMembers === undefined) return [];
    if (!Array.isArray(rawMembers)) {
      throw new BudgetValidationError('GROUP_INVALID_MEMBERS', 'members must be an array');
    }
    const dedup = new Map<string, string | null>();
    for (const entry of rawMembers) {
      if (!entry || typeof entry !== 'object') {
        throw new BudgetValidationError('GROUP_INVALID_MEMBERS', 'Each group member must be an object with connectorId');
      }
      const cid = requireUuid(entry.connectorId, 'members[].connectorId');
      const label =
        typeof entry.connectorLabel === 'string' && entry.connectorLabel.trim().length > 0
          ? entry.connectorLabel.trim().slice(0, 160)
          : null;
      dedup.set(cid, label);
    }
    return [...dedup.entries()].map(([connectorId, connectorLabel]) => ({ connectorId, connectorLabel }));
  }

  async createGroup(accountId: string, actorId: string, input: BudgetGroupUpsertInput): Promise<BudgetGroup> {
    const acc = requireUuid(accountId, 'accountId');
    const actor = requireUuid(actorId, 'actorId');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BudgetValidationError('GROUP_INVALID_BODY', 'Group payload must be a JSON object');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 120) {
      throw new BudgetValidationError('GROUP_INVALID_NAME', 'Group name must be 1 to 120 characters');
    }
    const blockScope: GroupBlockScope = input.blockScope ?? 'ahead_member';
    if (!GROUP_BLOCK_SCOPES.includes(blockScope)) {
      throw new BudgetValidationError('GROUP_INVALID_SCOPE', 'blockScope must be ahead_member or whole_group');
    }
    const members = this.normalizeGroupMembers(input.members);
    await this.assertNotHoldConnector(acc, members.map((m) => m.connectorId));

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.assertNotHoldConnector(acc, members.map((m) => m.connectorId), client);
      const res = await client.query(
        `INSERT INTO budget_groups (account_id, name, block_scope, created_by)
         VALUES ($1::uuid, $2, $3, $4::uuid)
         RETURNING *`,
        [acc, name, blockScope, actor],
      );
      const groupId = String(res.rows[0].id);
      for (const m of members) {
        await client.query(
          `INSERT INTO budget_group_members (group_id, account_id, connector_id, connector_label)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
           ON CONFLICT (group_id, connector_id) DO UPDATE SET connector_label = COALESCE(EXCLUDED.connector_label, budget_group_members.connector_label)`,
          [groupId, acc, m.connectorId, m.connectorLabel],
        );
      }
      const created = await this.getGroup(acc, groupId, client);
      await client.query('COMMIT');
      return created!;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateGroup(
    accountId: string,
    groupId: string,
    input: Partial<BudgetGroupUpsertInput>,
  ): Promise<{ group: BudgetGroup; removedConnectorIds: string[] } | null> {
    const acc = requireUuid(accountId, 'accountId');
    const gid = requireUuid(groupId, 'groupId');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BudgetValidationError('GROUP_INVALID_BODY', 'Group payload must be a JSON object');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await this.getGroup(acc, gid, client);
      if (!existing) {
        await client.query('ROLLBACK');
        return null;
      }

      const name = input.name !== undefined ? String(input.name).trim() : existing.name;
      if (name.length < 1 || name.length > 120) {
        throw new BudgetValidationError('GROUP_INVALID_NAME', 'Group name must be 1 to 120 characters');
      }
      const blockScope: GroupBlockScope = input.blockScope ?? existing.blockScope;
      if (!GROUP_BLOCK_SCOPES.includes(blockScope)) {
        throw new BudgetValidationError('GROUP_INVALID_SCOPE', 'blockScope must be ahead_member or whole_group');
      }

      let removedConnectorIds: string[] = [];
      if (input.members !== undefined) {
        const nextMembers = this.normalizeGroupMembers(input.members);
        await this.assertNotHoldConnector(acc, nextMembers.map((m) => m.connectorId), client);
        const nextIds = new Set(nextMembers.map((m) => m.connectorId));
        removedConnectorIds = existing.members
          .map((m) => m.connectorId)
          .filter((cid) => !nextIds.has(cid));

        if (removedConnectorIds.length > 0) {
          await client.query(
            `DELETE FROM budget_group_members WHERE group_id = $1::uuid AND connector_id = ANY($2::uuid[])`,
            [gid, removedConnectorIds],
          );
          await client.query(
            `DELETE FROM budget_member_holds h
              USING budgets b
             WHERE h.budget_id = b.id AND b.group_id = $1::uuid AND h.connector_id = ANY($2::uuid[])`,
            [gid, removedConnectorIds],
          );
        }
        for (const m of nextMembers) {
          await client.query(
            `INSERT INTO budget_group_members (group_id, account_id, connector_id, connector_label)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
             ON CONFLICT (group_id, connector_id) DO UPDATE SET
               connector_label = COALESCE(EXCLUDED.connector_label, budget_group_members.connector_label)`,
            [gid, acc, m.connectorId, m.connectorLabel],
          );
        }
      }

      await client.query(
        `UPDATE budget_groups SET name = $3, block_scope = $4, updated_at = now()
          WHERE id = $1::uuid AND account_id = $2::uuid`,
        [gid, acc, name, blockScope],
      );
      const updated = await this.getGroup(acc, gid, client);
      await client.query('COMMIT');
      return updated ? { group: updated, removedConnectorIds } : null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async addGroupMember(
    accountId: string,
    groupId: string,
    input: { connectorId: string; connectorLabel?: string | null },
  ): Promise<BudgetGroup | null> {
    const acc = requireUuid(accountId, 'accountId');
    const gid = requireUuid(groupId, 'groupId');
    const cid = requireUuid(input?.connectorId, 'connectorId');
    const label =
      typeof input?.connectorLabel === 'string' && input.connectorLabel.trim().length > 0
        ? input.connectorLabel.trim().slice(0, 160)
        : null;

    await this.assertNotHoldConnector(acc, [cid]);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.assertNotHoldConnector(acc, [cid], client);
      const g = await client.query(
        `SELECT id FROM budget_groups WHERE id = $1::uuid AND account_id = $2::uuid FOR UPDATE`,
        [gid, acc],
      );
      if (g.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(
        `INSERT INTO budget_group_members (group_id, account_id, connector_id, connector_label)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
         ON CONFLICT (group_id, connector_id) DO UPDATE SET
           connector_label = COALESCE(EXCLUDED.connector_label, budget_group_members.connector_label)`,
        [gid, acc, cid, label],
      );
      await client.query(`UPDATE budget_groups SET updated_at = now() WHERE id = $1::uuid`, [gid]);
      const updated = await this.getGroup(acc, gid, client);
      await client.query('COMMIT');
      return updated;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async removeGroupMember(
    accountId: string,
    groupId: string,
    connectorId: string,
  ): Promise<{ group: BudgetGroup; removed: boolean } | null> {
    const acc = requireUuid(accountId, 'accountId');
    const gid = requireUuid(groupId, 'groupId');
    const cid = requireUuid(connectorId, 'connectorId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const g = await client.query(
        `SELECT id FROM budget_groups WHERE id = $1::uuid AND account_id = $2::uuid FOR UPDATE`,
        [gid, acc],
      );
      if (g.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const del = await client.query(
        `DELETE FROM budget_group_members WHERE group_id = $1::uuid AND account_id = $2::uuid AND connector_id = $3::uuid`,
        [gid, acc, cid],
      );
      await client.query(
        `DELETE FROM budget_member_holds h
          USING budgets b
         WHERE h.budget_id = b.id AND b.group_id = $1::uuid AND h.connector_id = $2::uuid`,
        [gid, cid],
      );
      await client.query(`UPDATE budget_groups SET updated_at = now() WHERE id = $1::uuid`, [gid]);
      const updated = await this.getGroup(acc, gid, client);
      await client.query('COMMIT');
      return updated ? { group: updated, removed: (del.rowCount ?? 0) > 0 } : null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteGroup(accountId: string, groupId: string): Promise<{ deleted: boolean; affectedConnectorIds: string[] }> {
    const acc = requireUuid(accountId, 'accountId');
    const gid = requireUuid(groupId, 'groupId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const heldRes = await client.query<{ connector_id: string }>(
        `SELECT DISTINCT h.connector_id::text AS connector_id
           FROM budget_member_holds h
           JOIN budgets b ON b.id = h.budget_id
          WHERE b.account_id = $1::uuid AND b.group_id = $2::uuid`,
        [acc, gid],
      );
      const memberRes = await client.query<{ connector_id: string }>(
        `SELECT connector_id::text AS connector_id FROM budget_group_members WHERE group_id = $1::uuid AND account_id = $2::uuid`,
        [gid, acc],
      );
      const affected = [
        ...new Set([
          ...heldRes.rows.map((r) => String(r.connector_id)),
          ...memberRes.rows.map((r) => String(r.connector_id)),
        ]),
      ];
      const res = await client.query(
        `DELETE FROM budget_groups WHERE id = $1::uuid AND account_id = $2::uuid RETURNING id`,
        [gid, acc],
      );
      await client.query('COMMIT');
      return { deleted: (res.rowCount ?? 0) > 0, affectedConnectorIds: affected };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // ─────────────────────── Budgets CRUD & Hydration ───────────────────────

  private async hydrateBudgets(rows: Record<string, unknown>[], q: Queryable = this.pool): Promise<BudgetDefinition[]> {
    const budgets = rows.map(mapBudgetRow);
    if (budgets.length === 0) return budgets;
    const budgetIds = budgets.map((b) => b.id);

    const [holdsRes, overridesRes] = await Promise.all([
      q.query(
        `SELECT * FROM budget_member_holds WHERE budget_id = ANY($1::uuid[]) ORDER BY connector_id ASC`,
        [budgetIds],
      ),
      q.query(
        `SELECT * FROM budget_overrides
          WHERE budget_id = ANY($1::uuid[]) AND cancelled_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC`,
        [budgetIds],
      ),
    ]);

    const holdsByBudget = new Map<string, BudgetMemberHold[]>();
    for (const r of holdsRes.rows) {
      const h = mapMemberHoldRow(r as Record<string, unknown>);
      const list = holdsByBudget.get(h.budgetId) ?? [];
      list.push(h);
      holdsByBudget.set(h.budgetId, list);
    }

    const overridesByBudget = new Map<string, BudgetOverride[]>();
    for (const r of overridesRes.rows) {
      const o = mapOverrideRow(r as Record<string, unknown>);
      const list = overridesByBudget.get(o.budgetId) ?? [];
      list.push(o);
      overridesByBudget.set(o.budgetId, list);
    }

    for (const b of budgets) {
      b.memberHolds = holdsByBudget.get(b.id) ?? [];
      b.activeOverrides = overridesByBudget.get(b.id) ?? [];
    }
    return budgets;
  }

  async listBudgets(accountId: string, connectorId?: string | null): Promise<BudgetDefinition[]> {
    const acc = requireUuid(accountId, 'accountId');
    const params: unknown[] = [acc];
    let filter = 'b.account_id = $1::uuid';
    if (connectorId) {
      params.push(requireUuid(connectorId, 'connectorId'));
      filter += ` AND (b.connector_id = $${params.length}::uuid OR EXISTS (
        SELECT 1 FROM budget_group_members gm WHERE gm.group_id = b.group_id AND gm.connector_id = $${params.length}::uuid
      ))`;
    }
    const res = await this.pool.query(
      `SELECT b.*, g.name AS group_name, g.block_scope AS block_scope
         FROM budgets b
         LEFT JOIN budget_groups g ON g.id = b.group_id
        WHERE ${filter}
        ORDER BY b.created_at ASC, b.id ASC`,
      params,
    );
    return this.hydrateBudgets(res.rows as Record<string, unknown>[]);
  }

  async listEnabledBudgetsForAccount(accountId: string): Promise<BudgetDefinition[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT b.*, g.name AS group_name, g.block_scope AS block_scope
         FROM budgets b
         LEFT JOIN budget_groups g ON g.id = b.group_id
        WHERE b.account_id = $1::uuid AND b.enabled = true
        ORDER BY b.created_at ASC, b.id ASC`,
      [acc],
    );
    return this.hydrateBudgets(res.rows as Record<string, unknown>[]);
  }

  async getBudget(accountId: string, budgetId: string): Promise<BudgetDefinition | null> {
    const acc = requireUuid(accountId, 'accountId');
    const id = requireUuid(budgetId, 'budgetId');
    const res = await this.pool.query(
      `SELECT b.*, g.name AS group_name, g.block_scope AS block_scope
         FROM budgets b
         LEFT JOIN budget_groups g ON g.id = b.group_id
        WHERE b.id = $1::uuid AND b.account_id = $2::uuid`,
      [id, acc],
    );
    const list = await this.hydrateBudgets(res.rows as Record<string, unknown>[]);
    return list[0] ?? null;
  }

  async createBudget(accountId: string, actorId: string, input: BudgetUpsertInput): Promise<BudgetDefinition> {
    const acc = requireUuid(accountId, 'accountId');
    const actor = requireUuid(actorId, 'actorId');
    const f = normalizeBudgetInput(input);

    if (f.ownerKind === 'connector' && f.connectorId) {
      await this.assertNotHoldConnector(acc, [f.connectorId]);
    } else if (f.ownerKind === 'group' && f.groupId) {
      const grp = await this.getGroup(acc, f.groupId);
      if (!grp) {
        throw new BudgetValidationError('GROUP_NOT_FOUND', 'No connector group found with that id', 404);
      }
    }

    const res = await this.pool.query(
      `INSERT INTO budgets (
         account_id, name, owner_kind, connector_id, group_id, connector_label, provider, provider_account_id,
         measure_kind, telemetry_selector, allowance_amount,
         window_selector, period_kind, monthly_mode, custom_period_days, anchor_at, timezone,
         working_days_weights, plan_start_offset_pct,
         allowance_pct, burn_plan_mode, pace_percent, target_days,
         warn_margin_pts, block_margin_pts, burst_enabled, burst_window_hours, burst_day_fraction,
         action_on_block, agents_only,
         quiet_hours_enabled, quiet_start_minute, quiet_end_minute, quiet_reserve_pct,
         webhook_url, enabled, created_by
       ) VALUES (
         $1::uuid, $2, $3, $4::uuid, $5::uuid, $6, $7, $8,
         $9, $10::jsonb, $11,
         $12::jsonb, $13, $14, $15, $16::timestamptz, $17,
         $18::jsonb, $19,
         $20, $21, $22, $23,
         $24, $25, $26, $27, $28,
         $29, $30,
         $31, $32, $33, $34,
         $35, $36, $37::uuid
       ) RETURNING id`,
      [
        acc, f.name, f.ownerKind, f.connectorId, f.groupId, f.connectorLabel, f.provider, f.providerAccountId,
        f.measureKind, f.telemetrySelector === null ? null : JSON.stringify(f.telemetrySelector), f.allowanceAmount,
        JSON.stringify(f.windowSelector), f.periodKind, f.monthlyMode, f.customPeriodDays, f.anchorAt, f.timezone,
        f.workingDaysWeights === null ? null : JSON.stringify(f.workingDaysWeights), f.planStartOffsetPct,
        f.allowancePct, f.burnPlanMode, f.pacePercent, f.targetDays,
        f.warnMarginPts, f.blockMarginPts, f.burstEnabled, f.burstWindowHours, f.burstDayFraction,
        f.actionOnBlock, f.agentsOnly,
        f.quietHoursEnabled, f.quietStartMinute, f.quietEndMinute, f.quietReservePct,
        f.webhookUrl, f.enabled, actor,
      ],
    );
    return (await this.getBudget(acc, String(res.rows[0].id)))!;
  }

  async updateBudget(accountId: string, budgetId: string, input: BudgetUpsertInput): Promise<BudgetDefinition | null> {
    const acc = requireUuid(accountId, 'accountId');
    const id = requireUuid(budgetId, 'budgetId');
    const f = normalizeBudgetInput(input);

    if (f.ownerKind === 'connector' && f.connectorId) {
      await this.assertNotHoldConnector(acc, [f.connectorId]);
    } else if (f.ownerKind === 'group' && f.groupId) {
      const grp = await this.getGroup(acc, f.groupId);
      if (!grp) {
        throw new BudgetValidationError('GROUP_NOT_FOUND', 'No connector group found with that id', 404);
      }
    }

    const res = await this.pool.query(
      `UPDATE budgets SET
         name = $3,
         owner_kind = $4,
         connector_id = $5::uuid,
         group_id = $6::uuid,
         connector_label = $7,
         provider = $8,
         provider_account_id = $9,
         measure_kind = $10,
         telemetry_selector = $11::jsonb,
         allowance_amount = $12,
         window_selector = $13::jsonb,
         period_kind = $14,
         monthly_mode = $15,
         custom_period_days = $16,
         anchor_at = $17::timestamptz,
         timezone = $18,
         working_days_weights = $19::jsonb,
         plan_start_offset_pct = $20,
         allowance_pct = $21,
         burn_plan_mode = $22,
         pace_percent = $23,
         target_days = $24,
         warn_margin_pts = $25,
         block_margin_pts = $26,
         burst_enabled = $27,
         burst_window_hours = $28,
         burst_day_fraction = $29,
         action_on_block = $30,
         agents_only = $31,
         quiet_hours_enabled = $32,
         quiet_start_minute = $33,
         quiet_end_minute = $34,
         quiet_reserve_pct = $35,
         webhook_url = $36,
         enabled = $37,
         updated_at = now()
       WHERE id = $1::uuid AND account_id = $2::uuid
       RETURNING id`,
      [
        id, acc, f.name, f.ownerKind, f.connectorId, f.groupId, f.connectorLabel, f.provider, f.providerAccountId,
        f.measureKind, f.telemetrySelector === null ? null : JSON.stringify(f.telemetrySelector), f.allowanceAmount,
        JSON.stringify(f.windowSelector), f.periodKind, f.monthlyMode, f.customPeriodDays, f.anchorAt, f.timezone,
        f.workingDaysWeights === null ? null : JSON.stringify(f.workingDaysWeights), f.planStartOffsetPct,
        f.allowancePct, f.burnPlanMode, f.pacePercent, f.targetDays,
        f.warnMarginPts, f.blockMarginPts, f.burstEnabled, f.burstWindowHours, f.burstDayFraction,
        f.actionOnBlock, f.agentsOnly,
        f.quietHoursEnabled, f.quietStartMinute, f.quietEndMinute, f.quietReservePct,
        f.webhookUrl, f.enabled,
      ],
    );
    if (res.rows.length === 0) return null;
    return this.getBudget(acc, id);
  }

  async deleteBudget(accountId: string, budgetId: string): Promise<BudgetDefinition | null> {
    const acc = requireUuid(accountId, 'accountId');
    const id = requireUuid(budgetId, 'budgetId');
    const existing = await this.getBudget(acc, id);
    if (!existing) return null;
    const res = await this.pool.query(
      `DELETE FROM budgets WHERE id = $1::uuid AND account_id = $2::uuid RETURNING id`,
      [id, acc],
    );
    return res.rows.length > 0 ? existing : null;
  }

  // ─────────────────────── Member Holds Ownership (budget_member_holds) ───────────────────────

  async listMemberHoldsForAccount(accountId: string): Promise<BudgetMemberHold[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT * FROM budget_member_holds WHERE account_id = $1::uuid ORDER BY budget_id, connector_id`,
      [acc],
    );
    return res.rows.map((r) => mapMemberHoldRow(r as Record<string, unknown>));
  }

  async upsertMemberHold(
    input: {
      budgetId: string;
      accountId: string;
      connectorId: string;
      coreHoldId: string | null;
      holdReasonCode: string | null;
      heldAtUsedPct: number | null;
    },
    q: Queryable = this.pool,
  ): Promise<void> {
    const bid = requireUuid(input.budgetId, 'budgetId');
    const acc = requireUuid(input.accountId, 'accountId');
    const cid = requireUuid(input.connectorId, 'connectorId');
    const holdId = input.coreHoldId && UUID_RE.test(input.coreHoldId) ? input.coreHoldId.toLowerCase() : null;
    await q.query(
      `INSERT INTO budget_member_holds (budget_id, connector_id, account_id, core_hold_id, hold_reason_code, held_at_used_pct)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6)
       ON CONFLICT (budget_id, connector_id) DO UPDATE SET
         core_hold_id = COALESCE(EXCLUDED.core_hold_id, budget_member_holds.core_hold_id),
         hold_reason_code = COALESCE(EXCLUDED.hold_reason_code, budget_member_holds.hold_reason_code),
         held_at_used_pct = COALESCE(EXCLUDED.held_at_used_pct, budget_member_holds.held_at_used_pct),
         updated_at = now()`,
      [bid, cid, acc, holdId, input.holdReasonCode ? input.holdReasonCode.slice(0, 64) : null, input.heldAtUsedPct],
    );
  }

  async deleteMemberHold(budgetId: string, connectorId: string, q: Queryable = this.pool): Promise<void> {
    const bid = requireUuid(budgetId, 'budgetId');
    const cid = requireUuid(connectorId, 'connectorId');
    await q.query(`DELETE FROM budget_member_holds WHERE budget_id = $1::uuid AND connector_id = $2::uuid`, [bid, cid]);
  }

  async clearMemberHoldsForBudget(budgetId: string, q: Queryable = this.pool): Promise<void> {
    const bid = requireUuid(budgetId, 'budgetId');
    await q.query(`DELETE FROM budget_member_holds WHERE budget_id = $1::uuid`, [bid]);
  }

  // ─────────────────────── Observations Cache ───────────────────────

  async cacheObservations(accountId: string, observations: readonly QuotaObservationPoint[]): Promise<void> {
    if (observations.length === 0) return;
    const acc = requireUuid(accountId, 'accountId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const o of observations) {
        if (!UUID_RE.test(o.connectorId)) continue;
        await client.query(
          `INSERT INTO budget_observations_cache
             (account_id, connector_id, provider, provider_account_id, window_id, window_label, used, limit_val, unit, duration_minutes, resets_at, observed_at)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)
           ON CONFLICT (account_id, connector_id, provider, provider_account_id, window_id, observed_at) DO UPDATE SET
             window_label = COALESCE(EXCLUDED.window_label, budget_observations_cache.window_label),
             duration_minutes = COALESCE(EXCLUDED.duration_minutes, budget_observations_cache.duration_minutes)`,
          [
            acc,
            o.connectorId.toLowerCase(),
            o.provider,
            o.providerAccountId,
            o.windowId,
            o.label ?? null,
            o.used,
            o.limit,
            o.unit,
            o.durationMinutes ?? null,
            o.resetsAt ?? null,
            o.observedAt,
          ],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listCachedObservations(
    accountId: string,
    fromIso: string,
    untilIso: string,
  ): Promise<QuotaObservationPoint[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT connector_id::text AS connector_id, provider, provider_account_id, window_id, window_label,
              used, limit_val, unit, duration_minutes, resets_at, observed_at
         FROM budget_observations_cache
        WHERE account_id = $1::uuid AND observed_at >= $2::timestamptz AND observed_at <= $3::timestamptz
        ORDER BY observed_at ASC, connector_id, provider, provider_account_id, window_id
        LIMIT 10000`,
      [acc, fromIso, untilIso],
    );
    return res.rows.map((r) => ({
      connectorId: String(r.connector_id),
      provider: String(r.provider),
      providerAccountId: String(r.provider_account_id),
      windowId: String(r.window_id),
      label: r.window_label === null || r.window_label === undefined ? null : String(r.window_label),
      used: Number(r.used),
      limit: Number(r.limit_val),
      unit: String(r.unit),
      durationMinutes: r.duration_minutes === null || r.duration_minutes === undefined ? null : Number(r.duration_minutes),
      resetsAt: toIso(r.resets_at),
      observedAt: toIso(r.observed_at)!,
    }));
  }


  // ─────────────────────── Telemetry Rollup Cache (N7) ───────────────────────

  async cacheTelemetryRollups(accountId: string, rollups: TelemetryRollupsData): Promise<void> {
    if (rollups.hours.length === 0 && rollups.cost.length === 0) return;
    const acc = requireUuid(accountId, 'accountId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const h of rollups.hours) {
        if (!UUID_RE.test(h.connectorId)) continue;
        await client.query(
          `INSERT INTO budget_telemetry_hours_cache (
             account_id, connector_id, hour_utc, events, requests,
             input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
             reasoning_tokens, tool_tokens, total_tokens, all_tokens, updated_at
           ) VALUES ($1::uuid, $2::uuid, date_trunc('hour', $3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
                     $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
           ON CONFLICT (account_id, connector_id, hour_utc) DO UPDATE SET
             events = EXCLUDED.events,
             requests = EXCLUDED.requests,
             input_tokens = EXCLUDED.input_tokens,
             output_tokens = EXCLUDED.output_tokens,
             cached_read_tokens = EXCLUDED.cached_read_tokens,
             cached_write_tokens = EXCLUDED.cached_write_tokens,
             reasoning_tokens = EXCLUDED.reasoning_tokens,
             tool_tokens = EXCLUDED.tool_tokens,
             total_tokens = EXCLUDED.total_tokens,
             all_tokens = EXCLUDED.all_tokens,
             updated_at = now()`,
          [
            acc,
            h.connectorId.toLowerCase(),
            h.hour,
            h.events,
            h.requests,
            h.inputTokens,
            h.outputTokens,
            h.cachedReadTokens,
            h.cachedWriteTokens,
            h.reasoningTokens,
            h.toolTokens,
            h.totalTokens,
            h.allTokens,
          ],
        );
      }
      for (const c of rollups.cost) {
        if (!UUID_RE.test(c.connectorId)) continue;
        const currencyKey = c.currency && c.currency.trim().length > 0 ? c.currency.trim().toUpperCase().slice(0, 32) : 'UNKNOWN';
        const basisKey = c.basis && c.basis.trim().length > 0 ? c.basis.trim().slice(0, 32) : 'estimated';
        await client.query(
          `INSERT INTO budget_telemetry_cost_cache (
             account_id, connector_id, hour_utc, currency, basis, amount, events, updated_at
           ) VALUES ($1::uuid, $2::uuid, date_trunc('hour', $3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
                     $4, $5, $6, $7, now())
           ON CONFLICT (account_id, connector_id, hour_utc, currency, basis) DO UPDATE SET
             amount = EXCLUDED.amount,
             events = EXCLUDED.events,
             updated_at = now()`,
          [acc, c.connectorId.toLowerCase(), c.hour, currencyKey, basisKey, c.amount, c.events],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listCachedTelemetryHours(
    accountId: string,
    fromIso: string,
    untilIso: string,
  ): Promise<TelemetryHourRollupPoint[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT connector_id::text AS connector_id, hour_utc, events, requests,
              input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
              reasoning_tokens, tool_tokens, total_tokens, all_tokens
         FROM budget_telemetry_hours_cache
        WHERE account_id = $1::uuid
          AND hour_utc >= date_trunc('hour', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND hour_utc <= $3::timestamptz
        ORDER BY hour_utc ASC, connector_id ASC
        LIMIT 50000`,
      [acc, fromIso, untilIso],
    );
    return res.rows.map((r) => ({
      connectorId: String(r.connector_id),
      hour: toIso(r.hour_utc)!,
      events: Number(r.events),
      requests: Number(r.requests),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cachedReadTokens: Number(r.cached_read_tokens),
      cachedWriteTokens: Number(r.cached_write_tokens),
      reasoningTokens: Number(r.reasoning_tokens),
      toolTokens: Number(r.tool_tokens),
      totalTokens: Number(r.total_tokens),
      allTokens: Number(r.all_tokens),
    }));
  }

  async listCachedTelemetryCost(
    accountId: string,
    fromIso: string,
    untilIso: string,
  ): Promise<TelemetryCostRollupPoint[]> {
    const acc = requireUuid(accountId, 'accountId');
    const res = await this.pool.query(
      `SELECT connector_id::text AS connector_id, hour_utc, currency, basis, amount, events
         FROM budget_telemetry_cost_cache
        WHERE account_id = $1::uuid
          AND hour_utc >= date_trunc('hour', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND hour_utc <= $3::timestamptz
        ORDER BY hour_utc ASC, connector_id ASC, currency ASC, basis ASC
        LIMIT 50000`,
      [acc, fromIso, untilIso],
    );
    return res.rows.map((r) => ({
      connectorId: String(r.connector_id),
      hour: toIso(r.hour_utc)!,
      currency: r.currency === 'UNKNOWN' ? null : String(r.currency),
      basis: String(r.basis),
      amount: Number(r.amount),
      events: Number(r.events),
    }));
  }

  // ─────────────────────── Evaluation & Hold Action Audit ───────────────────────

  async recordEvaluation(input: EvaluationRecordInput, existingClient?: PoolClient): Promise<void> {
    const acc = requireUuid(input.accountId, 'accountId');
    const id = requireUuid(input.budgetId, 'budgetId');
    const conn = input.connectorId ? requireUuid(input.connectorId, 'connectorId') : null;
    const gid = input.groupId ? requireUuid(input.groupId, 'groupId') : null;
    const run = async (q: PoolClient) => {
      await q.query(
        `INSERT INTO budget_evaluations (
           budget_id, account_id, connector_id, group_id, evaluated_at, previous_state, next_state,
           reason_code, reason_text, used_pct, used_amount, allowance_amount, expected_pct, ahead_pct,
           warn_line_pct, block_line_pct, burst_delta_pct, burst_delta_amount, burst_limit_pct, burst_limit_amount,
           extra_share_pct, extra_amount, reset_detected, stale, core_read_degraded, details
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::timestamptz, $6, $7,
           $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20,
           $21, $22, $23, $24, $25, $26::jsonb
         )`,
        [
          id, acc, conn, gid, input.evaluatedAt, input.previousState, input.nextState,
          input.reasonCode, input.reasonText ? input.reasonText.slice(0, 300) : null,
          input.usedPct, input.usedAmount ?? null, input.allowanceAmount ?? null,
          input.expectedPct, input.aheadPct,
          input.warnLinePct, input.blockLinePct,
          input.burstDeltaPct, input.burstDeltaAmount ?? null, input.burstLimitPct, input.burstLimitAmount ?? null,
          input.extraSharePct, input.extraAmount ?? 0,
          input.resetDetected, input.stale, input.coreReadDegraded,
          JSON.stringify(input.details ?? {}),
        ],
      );
      await q.query(
        `UPDATE budgets SET
           current_state = $3,
           last_evaluated_at = $4::timestamptz,
           last_observed_at = CASE WHEN $15::boolean THEN last_observed_at ELSE COALESCE($5::timestamptz, last_observed_at) END,
           last_used_pct = CASE WHEN $15::boolean THEN last_used_pct ELSE COALESCE($6, last_used_pct) END,
           last_used_amount = CASE WHEN $15::boolean THEN last_used_amount ELSE COALESCE($7, last_used_amount) END,
           last_expected_pct = COALESCE($8, last_expected_pct),
           last_burst_delta_pct = COALESCE($9, last_burst_delta_pct),
           last_resets_at = CASE WHEN $15::boolean THEN last_resets_at ELSE COALESCE($10::timestamptz, last_resets_at) END,
           active_hold_id = $11::uuid,
           active_hold_reason_code = $12,
           held_at_used_pct = $13,
           held_at_used_amount = $14,
           updated_at = now()
         WHERE id = $1::uuid AND account_id = $2::uuid`,
        [
          id,
          acc,
          input.nextState,
          input.evaluatedAt,
          input.lastObservedAt,
          input.usedPct,
          input.usedAmount ?? null,
          input.expectedPct,
          input.burstDeltaPct,
          input.lastResetsAt,
          input.activeHoldId,
          input.activeHoldReasonCode,
          input.heldAtUsedPct,
          input.heldAtUsedAmount ?? null,
          input.preservePeriodWatermarks === true,
        ],
      );
    };
    if (existingClient) {
      await run(existingClient);
      return;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await run(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async clearBudgetHoldState(accountId: string, budgetId: string, nextState?: BudgetState): Promise<void> {
    const acc = requireUuid(accountId, 'accountId');
    const id = requireUuid(budgetId, 'budgetId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE budgets SET
           active_hold_id = NULL,
           active_hold_reason_code = NULL,
           held_at_used_pct = NULL,
           held_at_used_amount = NULL,
           current_state = COALESCE($3, CASE WHEN current_state = 'blocked' THEN 'on_plan' ELSE current_state END),
           updated_at = now()
         WHERE id = $1::uuid AND account_id = $2::uuid`,
        [id, acc, nextState ?? null],
      );
      await client.query(`DELETE FROM budget_member_holds WHERE budget_id = $1::uuid AND account_id = $2::uuid`, [id, acc]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async clearAllAccountHoldStates(accountId: string): Promise<void> {
    const acc = requireUuid(accountId, 'accountId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE budgets SET
           active_hold_id = NULL,
           active_hold_reason_code = NULL,
           held_at_used_pct = NULL,
           held_at_used_amount = NULL,
           current_state = CASE WHEN current_state = 'blocked' THEN 'not_measured' ELSE current_state END,
           updated_at = now()
         WHERE account_id = $1::uuid`,
        [acc],
      );
      await client.query(`DELETE FROM budget_member_holds WHERE account_id = $1::uuid`, [acc]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async recordHoldAction(input: HoldActionAuditInput): Promise<void> {
    const acc = requireUuid(input.accountId, 'accountId');
    const budgetId = input.budgetId ? requireUuid(input.budgetId, 'budgetId') : null;
    const conn = requireUuid(input.connectorId, 'connectorId');
    await this.pool.query(
      `INSERT INTO budget_hold_actions (
         account_id, budget_id, connector_id, action, reason_code, reason_text,
         new_crossing, outcome, http_status, core_hold_id, error_code, error_detail
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::uuid, $11, $12)`,
      [
        acc,
        budgetId,
        conn,
        input.action,
        input.reasonCode.slice(0, 64),
        input.reasonText ? input.reasonText.slice(0, 300) : null,
        input.newCrossing,
        input.outcome,
        input.httpStatus,
        input.coreHoldId && UUID_RE.test(input.coreHoldId) ? input.coreHoldId.toLowerCase() : null,
        input.errorCode ? input.errorCode.slice(0, 80) : null,
        input.errorDetail ? input.errorDetail.slice(0, 300) : null,
      ],
    );
  }

  async listHoldActions(accountId: string, budgetId?: string | null, limit = 50): Promise<Array<Record<string, unknown>>> {
    const acc = requireUuid(accountId, 'accountId');
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const params: unknown[] = [acc];
    let where = 'account_id = $1::uuid';
    if (budgetId) {
      params.push(requireUuid(budgetId, 'budgetId'));
      where += ` AND budget_id = $${params.length}::uuid`;
    }
    params.push(bounded);
    const res = await this.pool.query(
      `SELECT id::text AS id, budget_id::text AS budget_id, connector_id::text AS connector_id,
              action, reason_code, reason_text, new_crossing, outcome, http_status,
              core_hold_id::text AS core_hold_id, error_code, error_detail, created_at
         FROM budget_hold_actions
        WHERE ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      budgetId: r.budget_id ?? null,
      connectorId: String(r.connector_id),
      action: r.action,
      reasonCode: r.reason_code,
      reasonText: r.reason_text ?? null,
      newCrossing: r.new_crossing === true,
      outcome: r.outcome,
      httpStatus: r.http_status === null ? null : Number(r.http_status),
      coreHoldId: r.core_hold_id ?? null,
      errorCode: r.error_code ?? null,
      errorDetail: r.error_detail ?? null,
      createdAt: toIso(r.created_at),
    }));
  }

  async listEvaluations(accountId: string, budgetId?: string | null, limit = 50): Promise<Array<Record<string, unknown>>> {
    const acc = requireUuid(accountId, 'accountId');
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const params: unknown[] = [acc];
    let where = 'account_id = $1::uuid';
    if (budgetId) {
      params.push(requireUuid(budgetId, 'budgetId'));
      where += ` AND budget_id = $${params.length}::uuid`;
    }
    params.push(bounded);
    const res = await this.pool.query(
      `SELECT id::text AS id, budget_id::text AS budget_id, connector_id::text AS connector_id, group_id::text AS group_id,
              evaluated_at, previous_state, next_state, reason_code, reason_text,
              used_pct, used_amount, allowance_amount, expected_pct, ahead_pct,
              warn_line_pct, block_line_pct, burst_delta_pct, burst_delta_amount,
              burst_limit_pct, burst_limit_amount, extra_share_pct, extra_amount,
              reset_detected, stale, core_read_degraded, details
         FROM budget_evaluations
        WHERE ${where}
        ORDER BY evaluated_at DESC, id DESC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      budgetId: String(r.budget_id),
      connectorId: r.connector_id === null || r.connector_id === undefined ? null : String(r.connector_id),
      groupId: r.group_id === null || r.group_id === undefined ? null : String(r.group_id),
      evaluatedAt: toIso(r.evaluated_at),
      previousState: r.previous_state,
      nextState: r.next_state,
      reasonCode: r.reason_code ?? null,
      reasonText: r.reason_text ?? null,
      usedPct: r.used_pct === null ? null : Number(r.used_pct),
      usedAmount: r.used_amount === null ? null : Number(r.used_amount),
      allowanceAmount: r.allowance_amount === null ? null : Number(r.allowance_amount),
      expectedPct: r.expected_pct === null ? null : Number(r.expected_pct),
      aheadPct: r.ahead_pct === null ? null : Number(r.ahead_pct),
      warnLinePct: r.warn_line_pct === null ? null : Number(r.warn_line_pct),
      blockLinePct: r.block_line_pct === null ? null : Number(r.block_line_pct),
      burstDeltaPct: r.burst_delta_pct === null ? null : Number(r.burst_delta_pct),
      burstDeltaAmount: r.burst_delta_amount === null ? null : Number(r.burst_delta_amount),
      burstLimitPct: r.burst_limit_pct === null ? null : Number(r.burst_limit_pct),
      burstLimitAmount: r.burst_limit_amount === null ? null : Number(r.burst_limit_amount),
      extraSharePct: Number(r.extra_share_pct),
      extraAmount: Number(r.extra_amount ?? 0),
      resetDetected: r.reset_detected === true,
      stale: r.stale === true,
      coreReadDegraded: r.core_read_degraded === true,
      details: r.details && typeof r.details === 'object' ? r.details : {},
    }));
  }

  // ─────────────────────── Overrides with Expiry & Audit (C10, R2-N5) ───────────────────────

  async createOverride(
    accountId: string,
    budgetId: string,
    actorId: string,
    actorIsAdmin: boolean,
    input: BudgetOverrideCreateInput,
    options: {
      openHolds?: Array<{ holdId: string; connectorId: string | null }>;
      nowMs?: number;
    } = {},
  ): Promise<{
    override: BudgetOverride;
    preparedRelease: PreparedCoreRelease | null;
    preparedReleases: PreparedCoreRelease[];
  }> {
    const acc = requireUuid(accountId, 'accountId');
    const bid = requireUuid(budgetId, 'budgetId');
    const actor = requireUuid(actorId, 'actorId');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BudgetValidationError('OVERRIDE_INVALID_BODY', 'Override payload must be a JSON object');
    }

    const rawKind = input.kind ?? input.overrideKind;
    if (!rawKind || !OVERRIDE_KINDS.includes(rawKind)) {
      throw new BudgetValidationError(
        'OVERRIDE_INVALID_KIND',
        'kind must be snooze_warnings, allowance_override, or release_request',
      );
    }

    const durationHours = input.durationHours === undefined || input.durationHours === null ? 24 : input.durationHours;
    if (typeof durationHours !== 'number' || !Number.isFinite(durationHours) || durationHours <= 0 || durationHours > 168) {
      throw new BudgetValidationError('OVERRIDE_INVALID_DURATION', 'durationHours must be > 0 and <= 168');
    }

    const reason =
      typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim().slice(0, 300) : null;

    const rawExtraPct = input.extraPct ?? input.extraShare ?? null;
    const rawExtraAmount = input.extraAmount ?? null;

    if (rawExtraPct !== null && (typeof rawExtraPct !== 'number' || !Number.isFinite(rawExtraPct) || rawExtraPct <= 0 || rawExtraPct > 1000)) {
      throw new BudgetValidationError('OVERRIDE_INVALID_EXTRA', 'extraPct must be > 0 and <= 1000');
    }
    if (rawExtraAmount !== null && (typeof rawExtraAmount !== 'number' || !Number.isFinite(rawExtraAmount) || rawExtraAmount <= 0)) {
      throw new BudgetValidationError('OVERRIDE_INVALID_EXTRA', 'extraAmount must be > 0');
    }

    const nowMs = options.nowMs ?? Date.now();
    const expiresAt = new Date(nowMs + durationHours * 3_600_000).toISOString();

    const budget = await this.getBudget(acc, bid);
    if (!budget) {
      throw new BudgetValidationError('BUDGET_NOT_FOUND', 'No budget found with that id', 404);
    }

    const openHoldsMap = new Map<string, string | null>();
    if (budget.activeHoldId) openHoldsMap.set(budget.activeHoldId.toLowerCase(), budget.connectorId);
    for (const mh of budget.memberHolds ?? []) {
      if (mh.coreHoldId) openHoldsMap.set(mh.coreHoldId.toLowerCase(), mh.connectorId);
    }
    for (const h of options.openHolds ?? []) {
      if (UUID_RE.test(h.holdId)) {
        openHoldsMap.set(h.holdId.toLowerCase(), h.connectorId);
      }
    }

    let effectiveKind: OverrideKind = rawKind;
    let extraPct: number | null = rawExtraPct;
    let extraAmount: number | null = rawExtraAmount;
    let coreHoldId: string | null = null;
    let explicitCoreHoldId: string | null = null;

    if (rawKind === 'snooze_warnings') {
      extraPct = null;
      extraAmount = null;
    } else {
      if (extraPct === null && extraAmount === null) {
        throw new BudgetValidationError(
          'OVERRIDE_EXTRA_REQUIRED',
          'Provide positive extraPct/extraShare or extraAmount for an allowance override or release request',
        );
      }
      if (openHoldsMap.size > 0) {
        // Design §6.6 & R2-B3: raising allowance while a hold is open is ALWAYS a release_request
        // prepared for Core (session + step-up); NEVER clear the Core hold from the plugin!
        effectiveKind = 'release_request';
      } else if (rawKind === 'release_request') {
        throw new BudgetValidationError(
          'NO_OPEN_HOLD',
          'No open hold exists on this budget; use allowance_override when not held',
          409,
        );
      }

      if (effectiveKind === 'release_request') {
        if (extraPct !== null && extraPct > 100) {
          throw new BudgetValidationError('OVERRIDE_INVALID_EXTRA', 'extraShare for a Core hold release must be <= 100');
        }
        if (input.coreHoldId !== undefined && input.coreHoldId !== null && input.coreHoldId !== '') {
          const requestedHoldId = requireUuid(input.coreHoldId, 'coreHoldId');
          if (!openHoldsMap.has(requestedHoldId)) {
            throw new BudgetValidationError('HOLD_NOT_FOUND', 'Requested coreHoldId is not an open hold on this budget', 404);
          }
          explicitCoreHoldId = requestedHoldId;
          coreHoldId = requestedHoldId;
        } else {
          // Audit column stores first open hold ID when unpinned, while preparedReleases expands ALL open holds.
          coreHoldId = [...openHoldsMap.keys()][0] ?? null;
        }
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO budget_overrides (
           account_id, budget_id, override_kind, actor_id, actor_is_admin,
           extra_pct, extra_amount, duration_hours, expires_at, core_hold_id, reason
         ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9::timestamptz, $10::uuid, $11)
         RETURNING *`,
        [
          acc,
          bid,
          effectiveKind,
          actor,
          actorIsAdmin,
          extraPct,
          extraAmount,
          durationHours,
          expiresAt,
          coreHoldId,
          reason,
        ],
      );
      if (effectiveKind === 'snooze_warnings') {
        await client.query(
          `UPDATE budget_warnings
              SET seen_at = COALESCE(seen_at, now()),
                  resolved_at = COALESCE(resolved_at, now())
            WHERE account_id = $1::uuid AND budget_id = $2::uuid AND resolved_at IS NULL`,
          [acc, bid],
        );
      }
      await client.query('COMMIT');
      const override = mapOverrideRow(res.rows[0] as Record<string, unknown>);

      const preparedReleases: PreparedCoreRelease[] = [];
      if (effectiveKind === 'release_request') {
        const targetHoldEntries = explicitCoreHoldId
          ? [[explicitCoreHoldId, openHoldsMap.get(explicitCoreHoldId) ?? null] as const]
          : [...openHoldsMap.entries()];
        for (const [hid, cid] of targetHoldEntries) {
          preparedReleases.push({
            holdId: hid,
            connectorId: cid,
            method: 'POST',
            path: `/api/connector-holds/${hid}/release`,
            corePath: `/connector-holds/${hid}/release`,
            stepUp: {
              action: 'connector.hold.release',
              targetId: hid,
            },
            body: {
              ...(extraPct !== null ? { extraShare: extraPct } : {}),
              ...(extraAmount !== null ? { extraAmount } : {}),
              durationHours,
            },
          });
        }
      }

      return {
        override,
        preparedRelease: preparedReleases[0] ?? null,
        preparedReleases,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listOverrides(accountId: string, budgetId?: string | null, limit = 50): Promise<BudgetOverride[]> {
    const acc = requireUuid(accountId, 'accountId');
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const params: unknown[] = [acc];
    let where = 'account_id = $1::uuid';
    if (budgetId) {
      params.push(requireUuid(budgetId, 'budgetId'));
      where += ` AND budget_id = $${params.length}::uuid`;
    }
    params.push(bounded);
    const res = await this.pool.query(
      `SELECT * FROM budget_overrides WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => mapOverrideRow(r as Record<string, unknown>));
  }

  async listActiveOverridesForAccount(accountId: string, nowIso?: string): Promise<BudgetOverride[]> {
    const acc = requireUuid(accountId, 'accountId');
    const refIso = nowIso ?? new Date().toISOString();
    const res = await this.pool.query(
      `SELECT * FROM budget_overrides
        WHERE account_id = $1::uuid AND cancelled_at IS NULL AND expires_at > $2::timestamptz
        ORDER BY created_at DESC`,
      [acc, refIso],
    );
    return res.rows.map((r) => mapOverrideRow(r as Record<string, unknown>));
  }

  async cancelOverride(accountId: string, overrideId: string): Promise<BudgetOverride | null> {
    const acc = requireUuid(accountId, 'accountId');
    const oid = requireUuid(overrideId, 'overrideId');
    const res = await this.pool.query(
      `UPDATE budget_overrides
          SET cancelled_at = COALESCE(cancelled_at, now())
        WHERE id = $1::uuid AND account_id = $2::uuid
        RETURNING *`,
      [oid, acc],
    );
    return res.rows[0] ? mapOverrideRow(res.rows[0] as Record<string, unknown>) : null;
  }

  // ─────────────────────── Warnings & Webhook Episode Tracking (§6.4, N5, N6) ───────────────────────

  async upsertOpenWarning(input: {
    accountId: string;
    budgetId: string | null;
    warningKind: WarningKind;
    since: string;
    summary: string;
  }): Promise<BudgetWarning> {
    const acc = requireUuid(input.accountId, 'accountId');
    const bid = input.budgetId ? requireUuid(input.budgetId, 'budgetId') : null;
    const summary = input.summary.trim().slice(0, 500) || input.warningKind;
    const res = await this.pool.query(
      `INSERT INTO budget_warnings (account_id, budget_id, warning_kind, since, summary)
       VALUES ($1::uuid, $2::uuid, $3, $4::timestamptz, $5)
       ON CONFLICT (account_id, COALESCE(budget_id, '00000000-0000-0000-0000-000000000000'::uuid), warning_kind)
       WHERE resolved_at IS NULL
       DO UPDATE SET summary = EXCLUDED.summary
       RETURNING *`,
      [acc, bid, input.warningKind, input.since, summary],
    );
    return mapWarningRow(res.rows[0] as Record<string, unknown>);
  }

  async resolveBudgetWarnings(
    accountId: string,
    budgetId: string,
    resolvedAtIso: string,
    kinds?: readonly WarningKind[],
  ): Promise<void> {
    const acc = requireUuid(accountId, 'accountId');
    const bid = requireUuid(budgetId, 'budgetId');
    if (kinds && kinds.length > 0) {
      await this.pool.query(
        `UPDATE budget_warnings
            SET resolved_at = $4::timestamptz
          WHERE account_id = $1::uuid AND budget_id = $2::uuid AND warning_kind = ANY($3::text[]) AND resolved_at IS NULL`,
        [acc, bid, kinds, resolvedAtIso],
      );
      return;
    }
    await this.pool.query(
      `UPDATE budget_warnings
          SET resolved_at = $3::timestamptz
        WHERE account_id = $1::uuid AND budget_id = $2::uuid AND resolved_at IS NULL`,
      [acc, bid, resolvedAtIso],
    );
  }

  async claimWebhookDelivery(warningId: string, sinceIso: string): Promise<boolean> {
    const wid = requireUuid(warningId, 'warningId');
    const res = await this.pool.query(
      `UPDATE budget_warnings
          SET webhook_sent_for_since = $2::timestamptz
        WHERE id = $1::uuid
          AND (webhook_sent_for_since IS NULL OR webhook_sent_for_since <> $2::timestamptz)
        RETURNING id`,
      [wid, sinceIso],
    );
    return res.rows.length > 0;
  }

  async listWarnings(accountId: string, options: { includeResolved?: boolean } = {}): Promise<BudgetWarning[]> {
    const acc = requireUuid(accountId, 'accountId');
    const where = options.includeResolved
      ? 'account_id = $1::uuid'
      : 'account_id = $1::uuid AND resolved_at IS NULL';
    const res = await this.pool.query(
      `SELECT * FROM budget_warnings WHERE ${where} ORDER BY since DESC, id DESC LIMIT 200`,
      [acc],
    );
    return res.rows.map((r) => mapWarningRow(r as Record<string, unknown>));
  }

  async markWarningSeen(accountId: string, warningId: string): Promise<BudgetWarning | null> {
    const acc = requireUuid(accountId, 'accountId');
    const wid = requireUuid(warningId, 'warningId');
    const res = await this.pool.query(
      `UPDATE budget_warnings
          SET seen_at = COALESCE(seen_at, now())
        WHERE id = $1::uuid AND account_id = $2::uuid
        RETURNING *`,
      [wid, acc],
    );
    return res.rows[0] ? mapWarningRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async ensureEvaluatorStaleWarningForAccount(accountId: string, lastPassAtIso: string, summary: string): Promise<BudgetWarning | null> {
    const acc = requireUuid(accountId, 'accountId');
    const enrol = await this.pool.query(
      `SELECT 1 FROM budgets_account_enrolments WHERE account_id = $1::uuid AND status = 'active'`,
      [acc],
    );
    if (enrol.rows.length === 0) return null;
    return this.upsertOpenWarning({
      accountId: acc,
      budgetId: null,
      warningKind: 'evaluator_stale',
      since: lastPassAtIso,
      summary,
    });
  }

  async resolveEvaluatorStaleWarnings(resolvedAtIso: string): Promise<void> {
    await this.pool.query(
      `UPDATE budget_warnings
          SET resolved_at = $1::timestamptz
        WHERE warning_kind = 'evaluator_stale' AND resolved_at IS NULL`,
      [resolvedAtIso],
    );
  }

  // ─────────────────────── Evaluator Heartbeat (N5) ───────────────────────

  async upsertEvaluatorHeartbeat(input: {
    lastPassAt: string;
    accountsProcessed: number;
    lastDurationMs: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO budgets_evaluator_heartbeat (singleton, last_pass_at, accounts_processed, last_duration_ms, updated_at)
       VALUES (1, $1::timestamptz, $2, $3, now())
       ON CONFLICT (singleton) DO UPDATE SET
         last_pass_at = EXCLUDED.last_pass_at,
         accounts_processed = EXCLUDED.accounts_processed,
         last_duration_ms = EXCLUDED.last_duration_ms,
         updated_at = now()`,
      [input.lastPassAt, Math.max(0, Math.trunc(input.accountsProcessed)), Math.max(0, Math.trunc(input.lastDurationMs))],
    );
  }

  async getEvaluatorHeartbeat(): Promise<{
    lastPassAt: string;
    accountsProcessed: number;
    lastDurationMs: number;
  } | null> {
    const res = await this.pool.query(
      `SELECT last_pass_at, accounts_processed, last_duration_ms
         FROM budgets_evaluator_heartbeat
        WHERE singleton = 1`,
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      lastPassAt: toIso(row.last_pass_at)!,
      accountsProcessed: Number(row.accounts_processed),
      lastDurationMs: Number(row.last_duration_ms),
    };
  }

  // ─────────────────────── Admin Cross-Account Overview / Edit (C11) ───────────────────────

  async listAllBudgetsAdmin(): Promise<BudgetDefinition[]> {
    const res = await this.pool.query(
      `SELECT b.*, g.name AS group_name, g.block_scope AS block_scope
         FROM budgets b
         LEFT JOIN budget_groups g ON g.id = b.group_id
        ORDER BY b.account_id ASC, b.created_at ASC, b.id ASC
        LIMIT 500`,
    );
    return this.hydrateBudgets(res.rows as Record<string, unknown>[]);
  }

  async getBudgetByIdAdmin(budgetId: string): Promise<BudgetDefinition | null> {
    const id = requireUuid(budgetId, 'budgetId');
    const res = await this.pool.query(
      `SELECT b.*, g.name AS group_name, g.block_scope AS block_scope
         FROM budgets b
         LEFT JOIN budget_groups g ON g.id = b.group_id
        WHERE b.id = $1::uuid`,
      [id],
    );
    const list = await this.hydrateBudgets(res.rows as Record<string, unknown>[]);
    return list[0] ?? null;
  }

  async listAllGroupsAdmin(): Promise<BudgetGroup[]> {
    const res = await this.pool.query(`SELECT * FROM budget_groups ORDER BY account_id ASC, created_at ASC LIMIT 500`);
    return this.attachMembersToGroups(res.rows as Record<string, unknown>[]);
  }

  async listAllWarningsAdmin(): Promise<BudgetWarning[]> {
    const res = await this.pool.query(
      `SELECT * FROM budget_warnings WHERE resolved_at IS NULL ORDER BY since DESC LIMIT 500`,
    );
    return res.rows.map((r) => mapWarningRow(r as Record<string, unknown>));
  }

  async cancelOverrideAdmin(overrideId: string): Promise<BudgetOverride | null> {
    const oid = requireUuid(overrideId, 'overrideId');
    const res = await this.pool.query(
      `UPDATE budget_overrides
          SET cancelled_at = COALESCE(cancelled_at, now())
        WHERE id = $1::uuid
        RETURNING *`,
      [oid],
    );
    return res.rows[0] ? mapOverrideRow(res.rows[0] as Record<string, unknown>) : null;
  }
}
