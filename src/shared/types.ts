export type BudgetProvider = 'claude-code' | 'openai' | 'github-copilot' | 'custom' | 'antigravity';

export type OwnerKind = 'connector' | 'group';

export type GroupBlockScope = 'ahead_member' | 'whole_group';

export type MeasureKind = 'provider_quota' | 'telemetry_tokens' | 'telemetry_requests' | 'telemetry_cost';

/**
 * `all` (1.8.0, telemetry design v3 section 3.4): Core's All tokens, each token
 * counted once by its provider's convention (additive cache included where the
 * provider reports it additively), next to `total` = input + output.
 */
export type TokenKind = 'total' | 'all' | 'input' | 'output' | 'cached_read' | 'cached_write' | 'reasoning' | 'tool';

export type TelemetrySelector =
  | { tokenKind: TokenKind }
  | { currency: string }
  | Record<string, never>;

export type PeriodKind = 'provider_reset' | 'daily' | 'weekly' | 'monthly' | 'custom_days';

export type MonthlyMode = 'calendar_month' | 'rolling_30d';

export type WorkingDaysWeights = readonly [number, number, number, number, number, number, number];

export type BurnPlanMode = 'pace_percent' | 'target_days';

export type ActionOnBlock = 'hold_connector' | 'warn_only';

export type BudgetState = 'on_plan' | 'warning' | 'blocked' | 'stale' | 'not_measured';

export type OverrideKind = 'snooze_warnings' | 'allowance_override' | 'release_request';

export type WarningKind = 'ahead_of_plan' | 'pool_runway' | 'evaluator_stale';

export type WindowSelector =
  | { mode: 'provider_weekly' }
  | { mode: 'window_id'; windowId: string; windowLabel?: string; durationMinutes?: number }
  | { mode: 'telemetry' };

export interface QuotaObservationPoint {
  connectorId: string;
  provider: string;
  providerAccountId: string;
  windowId: string;
  label?: string | null;
  used: number;
  limit: number;
  unit: string;
  durationMinutes?: number | null;
  resetsAt?: string | null;
  observedAt: string;
}

export interface TelemetryHourRollupPoint {
  connectorId: string;
  hour: string;
  events: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  reasoningTokens: number;
  toolTokens: number;
  totalTokens: number;
  /**
   * Core's `allTokens` for the hour (1.8.0). 0 on an hour cached before
   * migration 005 or read from a Core that does not send it: the evaluator then
   * counts `totalTokens` as a floor, never less (see extractTokenCount).
   */
  allTokens: number;
}

export interface TelemetryCostRollupPoint {
  connectorId: string;
  hour: string;
  currency: string | null;
  basis: string;
  amount: number;
  events: number;
}

export interface TelemetryRollupsData {
  from: string | null;
  to: string | null;
  clock: string | null;
  truncated: boolean;
  hours: TelemetryHourRollupPoint[];
  cost: TelemetryCostRollupPoint[];
  rejectedCostRows: number;
}

export interface ReleaseWindowInfo {
  holdId: string;
  connectorId: string;
  releasedAt: string | null;
  extraShare: number | null;
  extraAmount: number | null;
  until: string | null;
  active: boolean;
}

export interface OpenCoreHoldInfo {
  id: string;
  connectorId: string;
  reasonCode: string;
  agentsOnly: boolean;
  openedAt: string | null;
  expiresAt: string | null;
  inForce: boolean;
}

export interface BudgetGroupMember {
  groupId: string;
  accountId: string;
  connectorId: string;
  connectorLabel: string | null;
  createdAt: string;
}

export interface BudgetGroup {
  id: string;
  accountId: string;
  name: string;
  blockScope: GroupBlockScope;
  members: BudgetGroupMember[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetGroupUpsertInput {
  name: string;
  blockScope?: GroupBlockScope;
  members?: Array<{ connectorId: string; connectorLabel?: string | null }>;
}

export interface BudgetMemberHold {
  budgetId: string;
  connectorId: string;
  accountId: string;
  coreHoldId: string | null;
  holdReasonCode: string | null;
  heldAtUsedPct: number | null;
  openedAt: string;
  updatedAt: string;
}

export interface BudgetOverride {
  id: string;
  accountId: string;
  budgetId: string;
  overrideKind: OverrideKind;
  actorId: string;
  actorIsAdmin: boolean;
  extraPct: number | null;
  extraAmount: number | null;
  durationHours: number;
  expiresAt: string;
  coreHoldId: string | null;
  reason: string | null;
  createdAt: string;
  cancelledAt: string | null;
}

export interface BudgetOverrideCreateInput {
  kind?: OverrideKind;
  overrideKind?: OverrideKind;
  extraPct?: number | null;
  extraShare?: number | null;
  extraAmount?: number | null;
  durationHours?: number | null;
  coreHoldId?: string | null;
  reason?: string | null;
}

export interface PreparedCoreRelease {
  holdId: string;
  connectorId: string | null;
  method: 'POST';
  path: string;
  corePath: string;
  stepUp: {
    action: 'connector.hold.release';
    targetId: string;
  };
  body: {
    extraShare?: number;
    extraAmount?: number;
    durationHours: number;
  };
}

export interface BudgetWarning {
  id: string;
  accountId: string;
  budgetId: string | null;
  warningKind: WarningKind;
  since: string;
  seenAt: string | null;
  resolvedAt: string | null;
  summary: string;
  webhookSentForSince: string | null;
}

export interface EvaluatorHeartbeatStatus {
  stale: boolean;
  lastPassAt: string | null;
  accountsProcessed: number;
  lastDurationMs: number;
  ageMs: number | null;
  staleThresholdMs: number;
  message: string | null;
}

export interface GroupMemberEvaluationSummary {
  connectorId: string;
  usedPct: number | null;
  remainingPct: number;
  burn6hPct: number;
  burst3hPct: number;
  burstLimitPct: number;
  burstTriggered: boolean;
  resetsAt: string | null;
  stale: boolean;
}

export interface GroupPoolSnapshot {
  poolRemainingPts: number;
  burnRatePerHourPct: number;
  projectedRunoutAt: string | null;
  earliestRefillResetAt: string | null;
  shortfallHours: number | null;
  blockScope: GroupBlockScope;
  memberCount: number;
  members: GroupMemberEvaluationSummary[];
}

export interface BudgetDefinition {
  id: string;
  accountId: string;
  name: string;
  ownerKind?: OwnerKind;
  connectorId: string | null;
  groupId?: string | null;
  groupName?: string | null;
  blockScope?: GroupBlockScope | null;
  connectorLabel: string | null;
  provider: BudgetProvider;
  providerAccountId: string | null;
  measureKind: MeasureKind;
  telemetrySelector?: TelemetrySelector | null;
  allowanceAmount?: number | null;
  windowSelector: WindowSelector;
  periodKind: PeriodKind;
  monthlyMode?: MonthlyMode;
  customPeriodDays: number | null;
  anchorAt: string | null;
  timezone: string;
  workingDaysWeights?: number[] | null;
  planStartOffsetPct?: number;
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
  quietHoursEnabled?: boolean;
  quietStartMinute?: number | null;
  quietEndMinute?: number | null;
  quietReservePct?: number | null;
  webhookUrl?: string | null;
  enabled: boolean;
  currentState: BudgetState;
  lastEvaluatedAt: string | null;
  lastObservedAt: string | null;
  lastUsedPct: number | null;
  lastUsedAmount?: number | null;
  lastExpectedPct: number | null;
  lastBurstDeltaPct: number | null;
  lastResetsAt: string | null;
  activeHoldId: string | null;
  activeHoldReasonCode: string | null;
  heldAtUsedPct: number | null;
  heldAtUsedAmount?: number | null;
  memberHolds?: BudgetMemberHold[];
  activeOverrides?: BudgetOverride[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetUpsertInput {
  name: string;
  ownerKind?: OwnerKind;
  connectorId?: string | null;
  groupId?: string | null;
  connectorLabel?: string | null;
  provider: BudgetProvider;
  providerAccountId?: string | null;
  measureKind?: MeasureKind;
  telemetrySelector?: Record<string, unknown> | null;
  allowanceAmount?: number | null;
  windowSelector?: WindowSelector;
  periodKind?: PeriodKind;
  monthlyMode?: MonthlyMode;
  customPeriodDays?: number | null;
  anchorAt?: string | null;
  timezone?: string;
  workingDaysWeights?: readonly number[] | null;
  planStartOffsetPct?: number | null;
  allowancePct?: number;
  burnPlanMode?: BurnPlanMode;
  pacePercent?: number;
  targetDays?: number;
  warnMarginPts?: number | null;
  blockMarginPts?: number | null;
  burstEnabled?: boolean;
  burstWindowHours?: number;
  burstDayFraction?: number;
  actionOnBlock?: ActionOnBlock;
  agentsOnly?: boolean;
  quietHoursEnabled?: boolean;
  quietStartMinute?: number | null;
  quietEndMinute?: number | null;
  quietReservePct?: number | null;
  webhookUrl?: string | null;
  enabled?: boolean;
}

export interface EnrolmentStatusView {
  enrolled: boolean;
  holdConnectorId: string | null;
  keyHint: string | null;
  status: 'active' | 'revoked' | 'invalid' | null;
  lastReadAt: string | null;
  lastErrorCode: string | null;
  updatedAt: string | null;
}
