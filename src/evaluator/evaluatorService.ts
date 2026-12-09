import type { CoreHoldsClient, FetchLike } from '../core/coreHoldsClient.js';
import type { BudgetsStore } from '../db/store.js';
import { dispatchBudgetWebhook, type DnsLookupAll } from '../server/webhookDispatch.js';
import type {
  BudgetDefinition,
  BudgetMemberHold,
  QuotaObservationPoint,
  TelemetryCostRollupPoint,
  TelemetryHourRollupPoint,
  WarningKind,
} from '../shared/types.js';
import {
  DEFAULT_MIN_BURST_SPAN_MS,
  DEFAULT_STALE_AFTER_MS,
  evaluateBudgetDecision,
  evaluateGroupBudgetDecision,
} from './evaluateBudget.js';

export interface AccountPassSummary {
  accountId: string;
  evaluatedBudgets: number;
  holdsSet: number;
  holdsCleared: number;
  coreReadDegraded: boolean;
  errorCode: string | null;
}

export interface EvaluatorRunSummary {
  evaluatedAt: string;
  accountsProcessed: number;
  accounts: AccountPassSummary[];
}

function mergeObservations(
  cached: readonly QuotaObservationPoint[],
  live: readonly QuotaObservationPoint[],
): QuotaObservationPoint[] {
  const byKey = new Map<string, QuotaObservationPoint>();
  for (const o of cached) {
    const k = `${o.connectorId}|${o.provider}|${o.providerAccountId}|${o.windowId}|${new Date(o.observedAt).toISOString()}`;
    byKey.set(k, o);
  }
  for (const o of live) {
    const k = `${o.connectorId}|${o.provider}|${o.providerAccountId}|${o.windowId}|${new Date(o.observedAt).toISOString()}`;
    const prev = byKey.get(k);
    byKey.set(k, {
      ...o,
      label: o.label ?? prev?.label ?? null,
      durationMinutes: o.durationMinutes ?? prev?.durationMinutes ?? null,
    });
  }
  return [...byKey.values()].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
}

function mergeTelemetryHours(
  cached: readonly TelemetryHourRollupPoint[],
  live: readonly TelemetryHourRollupPoint[],
): TelemetryHourRollupPoint[] {
  const byKey = new Map<string, TelemetryHourRollupPoint>();
  for (const h of cached) {
    byKey.set(`${h.connectorId}|${new Date(h.hour).toISOString()}`, h);
  }
  for (const h of live) {
    byKey.set(`${h.connectorId}|${new Date(h.hour).toISOString()}`, h);
  }
  return [...byKey.values()].sort((a, b) => Date.parse(a.hour) - Date.parse(b.hour));
}

function mergeTelemetryCost(
  cached: readonly TelemetryCostRollupPoint[],
  live: readonly TelemetryCostRollupPoint[],
): TelemetryCostRollupPoint[] {
  const byKey = new Map<string, TelemetryCostRollupPoint>();
  for (const c of cached) {
    byKey.set(`${c.connectorId}|${new Date(c.hour).toISOString()}|${c.currency ?? ''}|${c.basis}`, c);
  }
  for (const c of live) {
    byKey.set(`${c.connectorId}|${new Date(c.hour).toISOString()}|${c.currency ?? ''}|${c.basis}`, c);
  }
  return [...byKey.values()].sort((a, b) => Date.parse(a.hour) - Date.parse(b.hour));
}

/**
 * Orchestrates minute-by-minute budget evaluation across enrolled Accounts
 * (Budgets design §5, §6.1–6.4, choices C3, C4, C5, C6, C7, C8, C9, N2, N4, N5, N6).
 */
export class BudgetEvaluatorService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: BudgetsStore,
    private readonly coreClient: CoreHoldsClient,
    private readonly options: {
      now?: () => number;
      lookbackDays?: number;
      staleAfterMs?: number;
      minBurstSpanMs?: number;
      webhookLookup?: DnsLookupAll;
      webhookFetch?: FetchLike;
      logger?: { warn: (msg: string) => void; error: (msg: string) => void };
    } = {},
  ) {}

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runPass().catch((err) => {
        const code = err instanceof Error ? err.name : 'EVALUATOR_PASS_ERROR';
        this.options.logger?.error(`[budgets-evaluator] pass failed (${code})`);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runPass(): Promise<EvaluatorRunSummary> {
    const startWall = Date.now();
    const now = this.nowMs();
    const evaluatedAt = new Date(now).toISOString();
    if (this.running) {
      return { evaluatedAt, accountsProcessed: 0, accounts: [] };
    }
    this.running = true;
    try {
      const enrolments = await this.store.listActiveEnrolmentsWithSecrets();
      const summaries: AccountPassSummary[] = [];
      for (const enrolment of enrolments) {
        const summary = await this.evaluateAccount(enrolment.accountId, enrolment.secret, now);
        summaries.push(summary);
      }
      const durationMs = Math.max(0, Date.now() - startWall);
      await this.store.upsertEvaluatorHeartbeat({
        lastPassAt: evaluatedAt,
        accountsProcessed: summaries.length,
        lastDurationMs: durationMs,
      });
      await this.store.resolveEvaluatorStaleWarnings(evaluatedAt);
      return {
        evaluatedAt,
        accountsProcessed: summaries.length,
        accounts: summaries,
      };
    } finally {
      this.running = false;
    }
  }

  async evaluateSingleAccount(accountId: string, nowMs = this.nowMs()): Promise<AccountPassSummary> {
    const enrolment = await this.store.getDecryptedEnrolmentForAccount(accountId);
    if (!enrolment) {
      return {
        accountId,
        evaluatedBudgets: 0,
        holdsSet: 0,
        holdsCleared: 0,
        coreReadDegraded: false,
        errorCode: 'NOT_ENROLLED',
      };
    }
    return this.evaluateAccount(accountId, enrolment.secret, nowMs);
  }

  private async syncBudgetWarningAndWebhook(input: {
    budget: BudgetDefinition;
    evaluatedAt: string;
    warnTriggered: boolean;
    warningsSnoozed: boolean;
    warningKind: WarningKind | null;
    warningSummary: string | null;
    usedPct: number | null;
    expectedPct: number | null;
    resetDetected: boolean;
    stale: boolean;
  }): Promise<void> {
    const { budget, evaluatedAt, warnTriggered, warningsSnoozed, warningKind, warningSummary } = input;
    if (warningsSnoozed) {
      await this.store.resolveBudgetWarnings(budget.accountId, budget.id, evaluatedAt);
      return;
    }
    if (warnTriggered && warningKind && warningSummary) {
      const warning = await this.store.upsertOpenWarning({
        accountId: budget.accountId,
        budgetId: budget.id,
        warningKind,
        since: evaluatedAt,
        summary: warningSummary,
      });
      if (budget.webhookUrl) {
        const claimed = await this.store.claimWebhookDelivery(warning.id, warning.since);
        if (claimed) {
          const result = await dispatchBudgetWebhook(
            budget.webhookUrl,
            {
              event: 'budget.warning',
              budgetId: budget.id,
              budgetName: budget.name,
              ownerKind: budget.ownerKind ?? 'connector',
              warningKind,
              since: warning.since,
              summary: warning.summary,
              usedPct: input.usedPct,
              expectedPct: input.expectedPct,
            },
            {
              lookupImpl: this.options.webhookLookup,
              fetchImpl: this.options.webhookFetch,
            },
          );
          if (!result.ok) {
            this.options.logger?.warn(
              `[budgets-webhook] delivery skipped/failed for budget ${budget.id} (${result.errorCode ?? 'UNKNOWN'})`,
            );
          }
        }
      }
      return;
    }
    if (!input.stale && (!warnTriggered || input.resetDetected)) {
      await this.store.resolveBudgetWarnings(budget.accountId, budget.id, evaluatedAt);
    }
  }

  private async evaluateAccount(accountId: string, secret: string, nowMs: number): Promise<AccountPassSummary> {
    const evaluatedAt = new Date(nowMs).toISOString();
    const budgets = await this.store.listEnabledBudgetsForAccount(accountId);
    if (budgets.length === 0) {
      return {
        accountId,
        evaluatedBudgets: 0,
        holdsSet: 0,
        holdsCleared: 0,
        coreReadDegraded: false,
        errorCode: null,
      };
    }

    // Stay within Core's observation retention ceiling (default 14..40d; use 12d for Core call)
    // and align `coreFrom` up to a UTC hour boundary so hourly rollup buckets are never sliced in half.
    const lookbackDays = Math.min(12, Math.max(2, this.options.lookbackDays ?? 8));
    const coreFromMs = Math.ceil((nowMs - lookbackDays * 86_400_000) / 3_600_000) * 3_600_000;
    const coreFrom = new Date(coreFromMs).toISOString();
    const coreTo = new Date(nowMs + 1000).toISOString();

    const readRes = await this.coreClient.readAccountReadings(secret, { from: coreFrom, to: coreTo });
    if (!readRes.ok) {
      const permanentAuthFailure = !readRes.transientFailOpen && (readRes.status === 401 || readRes.status === 403);
      await this.store.markEnrolmentSyncResult(accountId, {
        ok: false,
        errorCode: readRes.code,
        markInvalid: permanentAuthFailure,
      });
      this.options.logger?.warn(
        `[budgets-evaluator] Core readings unavailable for account ${accountId}: status=${readRes.status} code=${readRes.code} failOpen=${readRes.transientFailOpen}`,
      );
      for (const b of budgets) {
        await this.store.recordEvaluation({
          budgetId: b.id,
          accountId,
          connectorId: b.connectorId,
          groupId: b.groupId ?? null,
          evaluatedAt,
          previousState: b.currentState,
          nextState: b.currentState,
          reasonCode: readRes.code,
          reasonText: 'Core readings unavailable; failing open without changing holds',
          usedPct: b.lastUsedPct,
          usedAmount: b.lastUsedAmount ?? null,
          allowanceAmount: b.allowanceAmount ?? null,
          expectedPct: b.lastExpectedPct,
          aheadPct: null,
          warnLinePct: null,
          blockLinePct: null,
          burstDeltaPct: b.lastBurstDeltaPct,
          burstLimitPct: null,
          extraSharePct: 0,
          extraAmount: 0,
          resetDetected: false,
          stale: false,
          coreReadDegraded: true,
          lastObservedAt: b.lastObservedAt,
          lastResetsAt: b.lastResetsAt,
          activeHoldId: b.activeHoldId,
          activeHoldReasonCode: b.activeHoldReasonCode,
          heldAtUsedPct: b.heldAtUsedPct,
          heldAtUsedAmount: b.heldAtUsedAmount ?? null,
          details: { failOpen: true, httpStatus: readRes.status, errorCode: readRes.code },
        });
      }
      return {
        accountId,
        evaluatedBudgets: budgets.length,
        holdsSet: 0,
        holdsCleared: 0,
        coreReadDegraded: true,
        errorCode: readRes.code,
      };
    }

    if (readRes.data.accountId !== accountId.toLowerCase()) {
      await this.store.markEnrolmentSyncResult(accountId, {
        ok: false,
        errorCode: 'ENROLMENT_ACCOUNT_MISMATCH',
        markInvalid: true,
      });
      return {
        accountId,
        evaluatedBudgets: 0,
        holdsSet: 0,
        holdsCleared: 0,
        coreReadDegraded: true,
        errorCode: 'ENROLMENT_ACCOUNT_MISMATCH',
      };
    }

    await this.store.markEnrolmentSyncResult(accountId, { ok: true });
    await this.store.cacheObservations(accountId, readRes.data.observations);
    await this.store.cacheTelemetryRollups(accountId, readRes.data.rollups);

    const maxPeriodDays = budgets.reduce((m, b) => Math.max(m, (b.customPeriodDays ?? 35) + 2), 37);
    const cacheFrom = new Date(nowMs - maxPeriodDays * 86_400_000).toISOString();
    const [cachedObservations, cachedHours, cachedCost, groups, allMemberHolds, activeOverrides] = await Promise.all([
      this.store.listCachedObservations(accountId, cacheFrom, coreTo),
      this.store.listCachedTelemetryHours(accountId, cacheFrom, coreTo),
      this.store.listCachedTelemetryCost(accountId, cacheFrom, coreTo),
      this.store.listGroups(accountId),
      this.store.listMemberHoldsForAccount(accountId),
      this.store.listActiveOverridesForAccount(accountId, evaluatedAt),
    ]);
    const mergedObservations = mergeObservations(cachedObservations, readRes.data.observations);
    const mergedHours = mergeTelemetryHours(cachedHours, readRes.data.rollups.hours);
    const mergedCost = mergeTelemetryCost(cachedCost, readRes.data.rollups.cost);
    const parsedAsOf = Date.parse(readRes.data.asOf);
    const readingsAsOfMs = Number.isFinite(parsedAsOf) ? parsedAsOf : nowMs;
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const holdsByBudget = new Map<string, BudgetMemberHold[]>();
    for (const mh of allMemberHolds) {
      const arr = holdsByBudget.get(mh.budgetId) ?? [];
      arr.push(mh);
      holdsByBudget.set(mh.budgetId, arr);
    }

    const openCoreHoldByConnector = new Map(
      readRes.data.holds.filter((h) => h.inForce).map((h) => [h.connectorId, h]),
    );

    type ComputedItem =
      | { kind: 'connector'; budget: BudgetDefinition; decision: ReturnType<typeof evaluateBudgetDecision> }
      | { kind: 'group'; budget: BudgetDefinition; decision: ReturnType<typeof evaluateGroupBudgetDecision> };

    const computed: ComputedItem[] = [];
    const connectorsNeedingHold = new Set<string>();

    for (const budget of budgets) {
      const budgetOverrides = activeOverrides.filter((o) => o.budgetId === budget.id);
      if ((budget.ownerKind ?? 'connector') === 'group' && budget.groupId) {
        const group = groupById.get(budget.groupId);
        if (!group) continue;
        const memberHolds = holdsByBudget.get(budget.id) ?? [];
        for (const mh of memberHolds) {
          const coreH = openCoreHoldByConnector.get(mh.connectorId);
          if (!coreH || (mh.coreHoldId && mh.coreHoldId !== coreH.id)) {
            await this.store.deleteMemberHold(budget.id, mh.connectorId);
          }
        }
        const liveMemberHolds = memberHolds.filter((mh) => {
          const coreH = openCoreHoldByConnector.get(mh.connectorId);
          return Boolean(coreH && (!mh.coreHoldId || mh.coreHoldId === coreH.id));
        });

        const decision = evaluateGroupBudgetDecision({
          budget,
          group,
          observations: mergedObservations,
          openHolds: readRes.data.holds,
          releaseWindows: readRes.data.releaseWindows,
          memberHolds: liveMemberHolds,
          activeOverrides: budgetOverrides,
          nowMs,
          staleAfterMs: this.options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
          minBurstSpanMs: this.options.minBurstSpanMs ?? DEFAULT_MIN_BURST_SPAN_MS,
        });
        if (budget.actionOnBlock === 'hold_connector') {
          for (const cid of decision.setHoldConnectorIds) connectorsNeedingHold.add(cid);
          for (const cid of decision.keptHoldConnectorIds) connectorsNeedingHold.add(cid);
        }
        computed.push({ kind: 'group', budget, decision });
      } else {
        const decision = evaluateBudgetDecision({
          budget,
          observations: mergedObservations,
          telemetryHours: mergedHours,
          telemetryCost: mergedCost,
          openHolds: readRes.data.holds,
          releaseWindows: readRes.data.releaseWindows,
          activeOverrides: budgetOverrides,
          nowMs,
          staleAfterMs: this.options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
          minBurstSpanMs: this.options.minBurstSpanMs ?? DEFAULT_MIN_BURST_SPAN_MS,
          coreReadDegraded: false,
          readingsAsOfMs,
        });
        if (
          budget.connectorId &&
          budget.actionOnBlock === 'hold_connector' &&
          (decision.shouldSetHold ||
            (decision.nextState === 'blocked' && !decision.shouldClearHold && decision.activeHoldId !== null))
        ) {
          connectorsNeedingHold.add(budget.connectorId);
        }
        computed.push({ kind: 'connector', budget, decision });
      }
    }

    let holdsSet = 0;
    let holdsCleared = 0;

    for (const item of computed) {
      if (item.kind === 'connector') {
        const { budget, decision } = item;
        const connId = budget.connectorId!;
        let activeHoldId = decision.activeHoldId;
        let activeHoldReasonCode = decision.holdReasonCode;
        let nextState = decision.nextState;
        let heldAtUsedPct = decision.heldAtUsedPct;
        let heldAtUsedAmount = decision.heldAtUsedAmount ?? null;
        let preservePeriodWatermarks = false;

        if (decision.shouldSetHold && decision.holdReasonCode && decision.holdReasonText) {
          const setRes = await this.coreClient.setHoldBatch(secret, {
            connectorIds: [connId],
            reasonCode: decision.holdReasonCode,
            reasonText: decision.holdReasonText,
            agentsOnly: budget.agentsOnly,
            newCrossing: decision.newCrossing,
          });
          if (setRes.ok) {
            activeHoldId = setRes.data.opened[0] ?? setRes.data.kept[0] ?? null;
            const outcome = setRes.data.opened.length > 0 ? 'applied' : 'kept';
            if (outcome === 'applied') holdsSet += 1;
            await this.store.upsertMemberHold({
              budgetId: budget.id,
              accountId,
              connectorId: connId,
              coreHoldId: activeHoldId,
              holdReasonCode: decision.holdReasonCode,
              heldAtUsedPct,
            });
            await this.store.recordHoldAction({
              accountId,
              budgetId: budget.id,
              connectorId: connId,
              action: 'set',
              reasonCode: decision.holdReasonCode,
              reasonText: decision.holdReasonText,
              newCrossing: decision.newCrossing,
              outcome,
              httpStatus: setRes.status,
              coreHoldId: activeHoldId,
              errorCode: null,
              errorDetail: null,
            });
          } else if (setRes.code === 'HOLD_RELEASED_UNTIL') {
            nextState =
              decision.aheadPct !== null && decision.warnLinePct !== null && (decision.usedPct ?? 0) > decision.warnLinePct
                ? 'warning'
                : 'on_plan';
            activeHoldId = null;
            activeHoldReasonCode = null;
            heldAtUsedPct = budget.heldAtUsedPct;
            heldAtUsedAmount = budget.heldAtUsedAmount ?? null;
            await this.store.recordHoldAction({
              accountId,
              budgetId: budget.id,
              connectorId: connId,
              action: 'set',
              reasonCode: decision.holdReasonCode,
              reasonText: decision.holdReasonText,
              newCrossing: decision.newCrossing,
              outcome: 'refused_released_until',
              httpStatus: setRes.status,
              coreHoldId: null,
              errorCode: setRes.code,
              errorDetail: setRes.message,
            });
          } else {
            const outcome = setRes.transientFailOpen ? 'failed_open' : 'refused_other';
            nextState =
              decision.usedPct !== null && decision.warnLinePct !== null && decision.usedPct > decision.warnLinePct
                ? 'warning'
                : 'on_plan';
            activeHoldId = null;
            activeHoldReasonCode = null;
            heldAtUsedPct = budget.heldAtUsedPct;
            heldAtUsedAmount = budget.heldAtUsedAmount ?? null;
            await this.store.recordHoldAction({
              accountId,
              budgetId: budget.id,
              connectorId: connId,
              action: 'set',
              reasonCode: decision.holdReasonCode,
              reasonText: decision.holdReasonText,
              newCrossing: decision.newCrossing,
              outcome,
              httpStatus: setRes.status,
              coreHoldId: null,
              errorCode: setRes.code,
              errorDetail: setRes.message,
            });
          }
        } else if (decision.shouldClearHold && decision.clearReason) {
          if (connectorsNeedingHold.has(connId)) {
            activeHoldId = null;
            activeHoldReasonCode = null;
            heldAtUsedPct = null;
            heldAtUsedAmount = null;
            await this.store.deleteMemberHold(budget.id, connId);
          } else {
            const clearRes = await this.coreClient.clearHoldBatch(secret, {
              connectorIds: [connId],
              reason: decision.clearReason,
            });
            if (clearRes.ok || clearRes.status === 404) {
              if (clearRes.ok) {
                holdsCleared += clearRes.data.cleared.length;
                await this.store.recordHoldAction({
                  accountId,
                  budgetId: budget.id,
                  connectorId: connId,
                  action: 'clear',
                  reasonCode: decision.clearReason,
                  reasonText: `Cleared hold on new period (${decision.clearReason})`,
                  newCrossing: false,
                  outcome: 'applied',
                  httpStatus: clearRes.status,
                  coreHoldId: clearRes.data.cleared[0] ?? null,
                  errorCode: null,
                  errorDetail: null,
                });
              }
              activeHoldId = null;
              activeHoldReasonCode = null;
              heldAtUsedPct = null;
              heldAtUsedAmount = null;
              await this.store.deleteMemberHold(budget.id, connId);
            } else {
              const outcome = clearRes.transientFailOpen ? 'failed_open' : 'refused_other';
              const stillOpen = readRes.data.holds.find((h) => h.connectorId === connId && h.inForce);
              nextState = stillOpen ? 'blocked' : decision.nextState;
              activeHoldId = stillOpen ? stillOpen.id : budget.activeHoldId;
              activeHoldReasonCode = stillOpen ? stillOpen.reasonCode : budget.activeHoldReasonCode;
              heldAtUsedPct = budget.heldAtUsedPct;
              heldAtUsedAmount = budget.heldAtUsedAmount ?? null;
              preservePeriodWatermarks = true;
              await this.store.recordHoldAction({
                accountId,
                budgetId: budget.id,
                connectorId: connId,
                action: 'clear',
                reasonCode: decision.clearReason,
                reasonText: `Failed to clear hold on new period (${decision.clearReason})`,
                newCrossing: false,
                outcome,
                httpStatus: clearRes.status,
                coreHoldId: activeHoldId,
                errorCode: clearRes.code,
                errorDetail: clearRes.message,
              });
            }
          }
        } else if (!activeHoldId) {
          await this.store.deleteMemberHold(budget.id, connId);
        }

        await this.store.recordEvaluation({
          budgetId: budget.id,
          accountId,
          connectorId: connId,
          groupId: null,
          evaluatedAt,
          previousState: decision.previousState,
          nextState,
          reasonCode: activeHoldReasonCode ?? decision.holdReasonCode,
          reasonText: decision.holdReasonText,
          usedPct: decision.usedPct,
          usedAmount: decision.usedAmount ?? null,
          allowanceAmount: decision.allowanceAmount ?? null,
          expectedPct: decision.expectedPct,
          aheadPct: decision.aheadPct,
          warnLinePct: decision.warnLinePct,
          blockLinePct: decision.blockLinePct,
          burstDeltaPct: decision.burstDeltaPct,
          burstDeltaAmount: decision.burstDeltaAmount ?? null,
          burstLimitPct: decision.burstLimitPct,
          burstLimitAmount: decision.burstLimitAmount ?? null,
          extraSharePct: decision.extraSharePct,
          extraAmount: decision.extraAmount ?? 0,
          resetDetected: decision.resetDetected,
          stale: decision.stale,
          coreReadDegraded: decision.coreReadDegraded === true,
          lastObservedAt: decision.latestObservedAt,
          lastResetsAt: decision.currentResetsAt,
          activeHoldId,
          activeHoldReasonCode,
          heldAtUsedPct,
          heldAtUsedAmount,
          preservePeriodWatermarks,
          details: decision.details,
        });

        await this.syncBudgetWarningAndWebhook({
          budget,
          evaluatedAt,
          warnTriggered: decision.warnTriggered,
          warningsSnoozed: decision.warningsSnoozed,
          warningKind: decision.warningKind,
          warningSummary: decision.warningSummary,
          usedPct: decision.usedPct,
          expectedPct: decision.expectedPct,
          resetDetected: decision.resetDetected,
          stale: decision.stale,
        });
      } else {
        const { budget, decision } = item;
        let nextState = decision.nextState;
        let preservePeriodWatermarks = false;
        const activeHoldIdsForBudget: string[] = [];

        for (const keptCid of decision.keptHoldConnectorIds) {
          const openH = openCoreHoldByConnector.get(keptCid);
          if (openH) activeHoldIdsForBudget.push(openH.id);
        }

        if (decision.setHoldConnectorIds.length > 0 && decision.holdReasonCode && decision.holdReasonText) {
          const setRes = await this.coreClient.setHoldBatch(secret, {
            connectorIds: decision.setHoldConnectorIds,
            reasonCode: decision.holdReasonCode,
            reasonText: decision.holdReasonText,
            agentsOnly: budget.agentsOnly,
            newCrossing: decision.setHoldNewCrossing,
          });
          if (setRes.ok) {
            if (setRes.data.opened.length > 0) holdsSet += setRes.data.opened.length;
            const ids = decision.setHoldConnectorIds;
            // Core returns `{ opened, kept }` partitioned in `ids` iteration order:
            // match already-open connectors in `kept` first, then consume `opened` in order.
            const keptSet = new Set(setRes.data.kept);
            const assigned = new Map<string, { holdId: string | null; outcome: 'applied' | 'kept' }>();
            const consumedKept = new Set<string>();
            for (const cid of ids) {
              const openH = openCoreHoldByConnector.get(cid);
              if (openH && keptSet.has(openH.id) && !consumedKept.has(openH.id)) {
                assigned.set(cid, { holdId: openH.id, outcome: 'kept' });
                consumedKept.add(openH.id);
              }
            }
            const remainingKept = setRes.data.kept.filter((id) => !consumedKept.has(id));
            let openedIdx = 0;
            let keptIdx = 0;
            for (const cid of ids) {
              if (assigned.has(cid)) continue;
              if (openedIdx < setRes.data.opened.length) {
                assigned.set(cid, { holdId: setRes.data.opened[openedIdx++], outcome: 'applied' });
              } else if (keptIdx < remainingKept.length) {
                assigned.set(cid, { holdId: remainingKept[keptIdx++], outcome: 'kept' });
              } else {
                assigned.set(cid, { holdId: null, outcome: 'applied' });
              }
            }
            for (const cid of ids) {
              const slot = assigned.get(cid) ?? { holdId: null, outcome: 'applied' as const };
              const mappedHoldId = slot.holdId;
              if (mappedHoldId) activeHoldIdsForBudget.push(mappedHoldId);
              await this.store.upsertMemberHold({
                budgetId: budget.id,
                accountId,
                connectorId: cid,
                coreHoldId: mappedHoldId,
                holdReasonCode: decision.holdReasonCode,
                heldAtUsedPct: decision.memberUsedByConnector[cid] ?? null,
              });
              await this.store.recordHoldAction({
                accountId,
                budgetId: budget.id,
                connectorId: cid,
                action: 'set',
                reasonCode: decision.holdReasonCode,
                reasonText: decision.holdReasonText,
                newCrossing: decision.setHoldNewCrossing,
                outcome: slot.outcome,
                httpStatus: setRes.status,
                coreHoldId: mappedHoldId,
                errorCode: null,
                errorDetail: null,
              });
            }
          } else {
            const outcome =
              setRes.code === 'HOLD_RELEASED_UNTIL'
                ? 'refused_released_until'
                : setRes.transientFailOpen
                  ? 'failed_open'
                  : 'refused_other';
            if (decision.keptHoldConnectorIds.length === 0) {
              nextState = decision.warnTriggered ? 'warning' : 'on_plan';
            }
            for (const cid of decision.setHoldConnectorIds) {
              await this.store.recordHoldAction({
                accountId,
                budgetId: budget.id,
                connectorId: cid,
                action: 'set',
                reasonCode: decision.holdReasonCode,
                reasonText: decision.holdReasonText,
                newCrossing: decision.setHoldNewCrossing,
                outcome,
                httpStatus: setRes.status,
                coreHoldId: null,
                errorCode: setRes.code,
                errorDetail: setRes.message,
              });
            }
          }
        }

        if (decision.clearHoldConnectorIds.length > 0) {
          const toClearInCore: string[] = [];
          for (const cid of decision.clearHoldConnectorIds) {
            if (connectorsNeedingHold.has(cid) || !openCoreHoldByConnector.has(cid)) {
              await this.store.deleteMemberHold(budget.id, cid);
            } else {
              toClearInCore.push(cid);
            }
          }

          if (toClearInCore.length > 0) {
            const clearRes = await this.coreClient.clearHoldBatch(secret, {
              connectorIds: toClearInCore,
              reason: 'reset',
            });
            if (clearRes.ok || clearRes.status === 404) {
              if (clearRes.ok) holdsCleared += clearRes.data.cleared.length;
              for (let i = 0; i < toClearInCore.length; i += 1) {
                const cid = toClearInCore[i];
                await this.store.deleteMemberHold(budget.id, cid);
                if (clearRes.ok) {
                  await this.store.recordHoldAction({
                    accountId,
                    budgetId: budget.id,
                    connectorId: cid,
                    action: 'clear',
                    reasonCode: 'reset',
                    reasonText: 'Cleared group member hold on reset',
                    newCrossing: false,
                    outcome: 'applied',
                    httpStatus: clearRes.status,
                    coreHoldId: clearRes.data.cleared[i] ?? clearRes.data.cleared[0] ?? null,
                    errorCode: null,
                    errorDetail: null,
                  });
                }
              }
            } else {
              const outcome = clearRes.transientFailOpen ? 'failed_open' : 'refused_other';
              preservePeriodWatermarks = true;
              nextState = 'blocked';
              for (const cid of toClearInCore) {
                const stillOpen = openCoreHoldByConnector.get(cid);
                if (stillOpen) activeHoldIdsForBudget.push(stillOpen.id);
                await this.store.recordHoldAction({
                  accountId,
                  budgetId: budget.id,
                  connectorId: cid,
                  action: 'clear',
                  reasonCode: 'reset',
                  reasonText: 'Failed to clear group member hold on reset',
                  newCrossing: false,
                  outcome,
                  httpStatus: clearRes.status,
                  coreHoldId: stillOpen?.id ?? null,
                  errorCode: clearRes.code,
                  errorDetail: clearRes.message,
                });
              }
            }
          }
        }

        const primaryHoldId = activeHoldIdsForBudget[0] ?? null;
        const primaryReasonCode = primaryHoldId ? (decision.holdReasonCode ?? budget.activeHoldReasonCode ?? 'budget-pool-runway') : null;

        await this.store.recordEvaluation({
          budgetId: budget.id,
          accountId,
          connectorId: null,
          groupId: budget.groupId ?? null,
          evaluatedAt,
          previousState: decision.previousState,
          nextState,
          reasonCode: primaryReasonCode ?? decision.holdReasonCode,
          reasonText: decision.holdReasonText,
          usedPct: decision.usedPct,
          expectedPct: decision.expectedPct,
          aheadPct: decision.aheadPct,
          warnLinePct: null,
          blockLinePct: null,
          burstDeltaPct: decision.burstDeltaPct,
          burstLimitPct: decision.burstLimitPct,
          extraSharePct: decision.extraSharePct,
          resetDetected: decision.resetDetected,
          stale: decision.stale,
          coreReadDegraded: false,
          lastObservedAt: decision.latestObservedAt,
          lastResetsAt: decision.currentResetsAt,
          activeHoldId: primaryHoldId,
          activeHoldReasonCode: primaryReasonCode,
          heldAtUsedPct: null,
          preservePeriodWatermarks,
          details: decision.poolSnapshot ? { pool: decision.poolSnapshot } : {},
        });

        await this.syncBudgetWarningAndWebhook({
          budget,
          evaluatedAt,
          warnTriggered: decision.warnTriggered,
          warningsSnoozed: decision.warningsSnoozed,
          warningKind: decision.warningKind,
          warningSummary: decision.warningSummary,
          usedPct: decision.usedPct,
          expectedPct: decision.expectedPct,
          resetDetected: decision.resetDetected,
          stale: decision.stale,
        });
      }
    }

    return {
      accountId,
      evaluatedBudgets: budgets.length,
      holdsSet,
      holdsCleared,
      coreReadDegraded: false,
      errorCode: null,
    };
  }

  /**
   * Clear any plugin-opened holds on `connectorIdsInput` with `reason: 'budget-removed'`
   * unless another enabled `hold_connector` budget still actively co-holds that connector.
   */
  async clearHoldOnBudgetRemoved(
    accountId: string,
    connectorIdsInput: string | readonly string[],
    options: { excludingBudgetId?: string | null; auditBudgetId?: string | null } = {},
  ): Promise<void> {
    const enrolment = await this.store.getDecryptedEnrolmentForAccount(accountId);
    if (!enrolment || !this.coreClient.isConfigured()) return;
    const excludingId = options.excludingBudgetId ?? null;
    const auditBudgetId = options.auditBudgetId ?? null;

    const candidates = [
      ...new Set(
        (typeof connectorIdsInput === 'string' ? [connectorIdsInput] : connectorIdsInput).map((c) => c.toLowerCase()),
      ),
    ].filter(Boolean);
    if (candidates.length === 0) return;

    const [remainingBudgets, remainingMemberHolds] = await Promise.all([
      this.store.listEnabledBudgetsForAccount(accountId),
      this.store.listMemberHoldsForAccount(accountId),
    ]);
    const activeBudgetIds = new Set(remainingBudgets.filter((b) => b.id !== excludingId && b.actionOnBlock === 'hold_connector').map((b) => b.id));

    const orphans = candidates.filter((cid) => {
      const siblingDirect = remainingBudgets.some(
        (b) =>
          b.id !== excludingId &&
          b.connectorId === cid &&
          b.enabled &&
          b.actionOnBlock === 'hold_connector' &&
          b.currentState === 'blocked' &&
          b.activeHoldId !== null,
      );
      const siblingMember = remainingMemberHolds.some(
        (mh) => activeBudgetIds.has(mh.budgetId) && mh.connectorId === cid && mh.coreHoldId !== null,
      );
      return !siblingDirect && !siblingMember;
    });

    if (orphans.length === 0) return;

    const now = this.nowMs();
    const readings = await this.coreClient.readAccountReadings(enrolment.secret, {
      from: new Date(now - 3_600_000).toISOString(),
      to: new Date(now + 1000).toISOString(),
    });
    if (!readings.ok) return;
    const openMap = new Map(readings.data.holds.filter((h) => h.inForce).map((h) => [h.connectorId, h]));
    const openOrphans = orphans.filter((cid) => openMap.has(cid));
    if (openOrphans.length === 0) return;

    const clearRes = await this.coreClient.clearHoldBatch(enrolment.secret, {
      connectorIds: openOrphans,
      reason: 'budget-removed',
    });
    for (let i = 0; i < openOrphans.length; i += 1) {
      const cid = openOrphans[i];
      await this.store.recordHoldAction({
        accountId,
        budgetId: auditBudgetId,
        connectorId: cid,
        action: 'clear',
        reasonCode: 'budget-removed',
        reasonText: 'Budget removed, member removed, or hold disabled',
        newCrossing: false,
        outcome: clearRes.ok ? 'applied' : clearRes.transientFailOpen ? 'failed_open' : 'refused_other',
        httpStatus: clearRes.status,
        coreHoldId: clearRes.ok ? (clearRes.data.cleared[i] ?? clearRes.data.cleared[0] ?? null) : (openMap.get(cid)?.id ?? null),
        errorCode: clearRes.ok ? null : clearRes.code,
        errorDetail: clearRes.ok ? null : clearRes.message,
      });
    }
  }

  /**
   * When an Account unlinks its `holds:write` credential (`DELETE /api/enrolment`),
   * close every open hold placed by this holder BEFORE deleting the credential.
   */
  async clearAllHoldsOnUnlink(accountId: string): Promise<void> {
    const enrolment = await this.store.getDecryptedEnrolmentForAccount(accountId);
    if (enrolment && this.coreClient.isConfigured()) {
      const now = this.nowMs();
      const readings = await this.coreClient.readAccountReadings(enrolment.secret, {
        from: new Date(now - 3_600_000).toISOString(),
        to: new Date(now + 1000).toISOString(),
      });
      if (readings.ok) {
        const openHolds = readings.data.holds.filter((h) => h.inForce);
        const connectorIds = [...new Set(openHolds.map((h) => h.connectorId))];
        if (connectorIds.length > 0) {
          const clearRes = await this.coreClient.clearHoldBatch(enrolment.secret, {
            connectorIds,
            reason: 'budget-removed',
          });
          for (const cid of connectorIds) {
            const matchedHold = openHolds.find((h) => h.connectorId === cid);
            await this.store.recordHoldAction({
              accountId,
              budgetId: null,
              connectorId: cid,
              action: 'clear',
              reasonCode: 'budget-removed',
              reasonText: 'Hold credential unlinked',
              newCrossing: false,
              outcome: clearRes.ok ? 'applied' : clearRes.transientFailOpen ? 'failed_open' : 'refused_other',
              httpStatus: clearRes.status,
              coreHoldId: clearRes.ok ? (matchedHold?.id ?? null) : null,
              errorCode: clearRes.ok ? null : clearRes.code,
              errorDetail: clearRes.ok ? null : clearRes.message,
            });
          }
        }
      }
    }
    await this.store.clearAllAccountHoldStates(accountId);
  }
}
