import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CoreConnectorInfo, CoreHoldsClient } from '../core/coreHoldsClient.js';
import { SecretStoreKeyError } from '../db/crypto.js';
import { CoreDatabaseForbiddenError } from '../db/migrate.js';
import { BudgetValidationError, type BudgetsStore } from '../db/store.js';
import type { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { calculateBurnPlan, type BurnCalculatorInput } from '../shared/calculator.js';
import { BUDGET_TEMPLATES } from '../shared/templates.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  BudgetGroupUpsertInput,
  BudgetOverrideCreateInput,
  BudgetUpsertInput,
  EvaluatorHeartbeatStatus,
} from '../shared/types.js';
import {
  assertDirectAccountMutation,
  assertDirectAdminCapability,
  PluginAuthError,
  PLUGIN_NAME,
  verifyPluginAssertion,
} from './assertion.js';

const MAX_JSON_BODY_BYTES = 32_768;
export const DEFAULT_HEARTBEAT_STALE_MS = 10 * 60_000;

export interface ApiRouterDependencies {
  store: BudgetsStore | null;
  coreClient: CoreHoldsClient;
  evaluator: BudgetEvaluatorService | null;
  getAssertionKey: () => string | undefined;
  pluginName?: string;
  now?: () => number;
  heartbeatStaleMs?: number;
  startedAtMs?: number;
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        req.destroy();
        reject(new BudgetValidationError('BODY_TOO_LARGE', 'Request body exceeds 32 KiB', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new BudgetValidationError('INVALID_JSON', 'Request body must be a JSON object', 400));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new BudgetValidationError('INVALID_JSON', 'Malformed JSON request body', 400));
      }
    });
    req.on('error', () => {
      reject(new BudgetValidationError('REQUEST_READ_FAILED', 'Failed reading request stream', 400));
    });
  });
}

function enrichBudget(
  budget: BudgetDefinition,
  groupMemberCounts?: ReadonlyMap<string, number>,
  nowMs?: number,
): Record<string, unknown> {
  const windowDurationMinutes =
    budget.windowSelector.mode === 'window_id' ? budget.windowSelector.durationMinutes : undefined;
  const memberCount =
    (budget.ownerKind ?? 'connector') === 'group' && budget.groupId
      ? Math.max(1, groupMemberCounts?.get(budget.groupId) ?? 1)
      : 1;
  const plan = calculateBurnPlan({
    periodKind: budget.periodKind,
    monthlyMode: budget.monthlyMode,
    customPeriodDays: budget.customPeriodDays,
    windowDurationMinutes,
    measureKind: budget.measureKind,
    telemetrySelector: budget.telemetrySelector,
    allowanceAmount: budget.allowanceAmount,
    allowancePct: budget.allowancePct,
    workingDaysWeights: budget.workingDaysWeights,
    planStartOffsetPct: budget.planStartOffsetPct,
    timezone: budget.timezone,
    nowMs: nowMs ?? Date.now(),
    anchorAt: budget.anchorAt,
    resetsAt: budget.lastResetsAt,
    burnPlanMode: budget.burnPlanMode,
    pacePercent: budget.pacePercent,
    targetDays: budget.targetDays,
    warnMarginPts: budget.warnMarginPts,
    blockMarginPts: budget.blockMarginPts,
    burstEnabled: budget.burstEnabled,
    burstWindowHours: budget.burstWindowHours,
    burstDayFraction: budget.burstDayFraction,
    memberCount,
  });
  return { ...budget, calculatedPlan: plan };
}

function groupMemberCountMap(groups: readonly BudgetGroup[]): Map<string, number> {
  return new Map(groups.map((g) => [g.id, g.members.length]));
}

function affectedConnectorIdsOfBudget(budget: BudgetDefinition): string[] {
  const ids = new Set<string>();
  if (budget.connectorId) ids.add(budget.connectorId);
  for (const mh of budget.memberHolds ?? []) {
    ids.add(mh.connectorId);
  }
  return [...ids];
}

async function computeHeartbeatStatus(
  store: BudgetsStore,
  nowMs: number,
  staleThresholdMs: number,
  startedAtMs: number,
): Promise<{ status: EvaluatorHeartbeatStatus; staleSinceIso: string | null }> {
  const hb = await store.getEvaluatorHeartbeat();
  if (hb) {
    const lastMs = Date.parse(hb.lastPassAt);
    const ageMs = Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : staleThresholdMs + 1;
    const stale = ageMs > staleThresholdMs;
    const message = stale ? `Budgets evaluator not running since ${hb.lastPassAt}` : null;
    return {
      status: {
        stale,
        lastPassAt: hb.lastPassAt,
        accountsProcessed: hb.accountsProcessed,
        lastDurationMs: hb.lastDurationMs,
        ageMs,
        staleThresholdMs,
        message,
      },
      staleSinceIso: stale ? hb.lastPassAt : null,
    };
  }
  const ageMs = Math.max(0, nowMs - startedAtMs);
  const stale = ageMs > staleThresholdMs;
  const sinceIso = new Date(startedAtMs).toISOString();
  const message = stale ? `Budgets evaluator not running since ${sinceIso}` : null;
  return {
    status: {
      stale,
      lastPassAt: null,
      accountsProcessed: 0,
      lastDurationMs: 0,
      ageMs,
      staleThresholdMs,
      message,
    },
    staleSinceIso: stale ? sinceIso : null,
  };
}

async function collectOpenHoldsForBudget(
  store: BudgetsStore,
  coreClient: CoreHoldsClient,
  accountId: string,
  budget: BudgetDefinition,
  nowMs: number,
): Promise<Array<{ holdId: string; connectorId: string | null }>> {
  const byHoldId = new Map<string, string | null>();
  if (budget.activeHoldId) {
    byHoldId.set(budget.activeHoldId.toLowerCase(), budget.connectorId);
  }
  for (const mh of budget.memberHolds ?? []) {
    if (mh.coreHoldId) byHoldId.set(mh.coreHoldId.toLowerCase(), mh.connectorId);
  }

  let targetConnectors = new Set<string>();
  if ((budget.ownerKind ?? 'connector') === 'group' && budget.groupId) {
    const grp = await store.getGroup(accountId, budget.groupId);
    for (const m of grp?.members ?? []) targetConnectors.add(m.connectorId.toLowerCase());
  } else if (budget.connectorId) {
    targetConnectors.add(budget.connectorId.toLowerCase());
  }

  if (coreClient.isConfigured()) {
    const enrolment = await store.getDecryptedEnrolmentForAccount(accountId);
    if (enrolment) {
      const readings = await coreClient.readAccountReadings(enrolment.secret, {
        from: new Date(nowMs - 3_600_000).toISOString(),
        to: new Date(nowMs + 1000).toISOString(),
      });
      if (readings.ok) {
        for (const h of readings.data.holds) {
          if (h.inForce && targetConnectors.has(h.connectorId.toLowerCase())) {
            byHoldId.set(h.id.toLowerCase(), h.connectorId.toLowerCase());
          }
        }
      }
    }
  }

  return [...byHoldId.entries()].map(([holdId, connectorId]) => ({ holdId, connectorId }));
}

export function createApiRouter(deps: ApiRouterDependencies) {
  const processStartedAtMs = deps.startedAtMs ?? (deps.now ? deps.now() : Date.now());
  const nowFn = () => (deps.now ? deps.now() : Date.now());
  const staleThresholdMs = deps.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS;

  return async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://plugin.local');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      return false;
    }

    const assertionKey = deps.getAssertionKey();
    if (!assertionKey || Buffer.byteLength(assertionKey, 'utf8') < 32) {
      sendJson(res, 503, { code: 'ASSERTION_KEY_UNCONFIGURED', message: 'Plugin assertion key is not configured' });
      return true;
    }

    const caller = verifyPluginAssertion(req.headers['x-relayhall-assertion'], assertionKey, {
      pluginName: deps.pluginName ?? PLUGIN_NAME,
    });
    if (!caller) {
      sendJson(res, 401, { code: 'ASSERTION_REQUIRED', message: 'Valid X-RelayHall-Assertion header is required' });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // Pure calculator preview works even before PostgreSQL is configured.
      if (method === 'POST' && pathname === '/api/budgets/calculate') {
        const body = await readJsonBody(req);
        const rawWeights = Array.isArray(body.workingDaysWeights)
          ? (body.workingDaysWeights as unknown[]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          : null;
        const plan = calculateBurnPlan({
          periodKind: (body.periodKind as BurnCalculatorInput['periodKind']) ?? 'provider_reset',
          monthlyMode: body.monthlyMode === 'calendar_month' ? 'calendar_month' : 'rolling_30d',
          customPeriodDays: typeof body.customPeriodDays === 'number' ? body.customPeriodDays : null,
          windowDurationMinutes: typeof body.windowDurationMinutes === 'number' ? body.windowDurationMinutes : null,
          measureKind: typeof body.measureKind === 'string' ? (body.measureKind as BurnCalculatorInput['measureKind']) : 'provider_quota',
          telemetrySelector:
            body.telemetrySelector && typeof body.telemetrySelector === 'object'
              ? (body.telemetrySelector as BurnCalculatorInput['telemetrySelector'])
              : null,
          allowanceAmount: typeof body.allowanceAmount === 'number' ? body.allowanceAmount : null,
          extraAmount: typeof body.extraAmount === 'number' ? body.extraAmount : undefined,
          allowancePct: typeof body.allowancePct === 'number' ? body.allowancePct : 100,
          workingDaysWeights: rawWeights && rawWeights.length === 7 ? rawWeights : null,
          planStartOffsetPct: typeof body.planStartOffsetPct === 'number' ? body.planStartOffsetPct : undefined,
          timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
          nowMs: nowFn(),
          anchorAt: typeof body.anchorAt === 'string' ? body.anchorAt : null,
          burnPlanMode: body.burnPlanMode === 'target_days' ? 'target_days' : 'pace_percent',
          pacePercent: typeof body.pacePercent === 'number' ? body.pacePercent : undefined,
          targetDays: typeof body.targetDays === 'number' ? body.targetDays : undefined,
          warnMarginPts: typeof body.warnMarginPts === 'number' ? body.warnMarginPts : null,
          blockMarginPts: typeof body.blockMarginPts === 'number' ? body.blockMarginPts : null,
          burstEnabled: body.burstEnabled !== false,
          burstWindowHours: typeof body.burstWindowHours === 'number' ? body.burstWindowHours : undefined,
          burstDayFraction: typeof body.burstDayFraction === 'number' ? body.burstDayFraction : undefined,
          memberCount: typeof body.memberCount === 'number' ? body.memberCount : undefined,
        });
        sendJson(res, 200, { plan });
        return true;
      }

      if (method === 'GET' && pathname === '/api/templates') {
        sendJson(res, 200, { templates: BUDGET_TEMPLATES });
        return true;
      }

      if (!deps.store) {
        sendJson(res, 503, {
          code: 'BUDGETS_STORE_UNAVAILABLE',
          message: 'Budgets PostgreSQL store is not configured',
        });
        return true;
      }
      const store = deps.store;

      // ─────────────────────── /api/enrolment ───────────────────────
      if (pathname === '/api/enrolment') {
        if (method === 'GET') {
          const enrolment = await store.getEnrolmentStatus(caller.accountId);
          sendJson(res, 200, { accountId: caller.accountId, enrolment });
          return true;
        }
        if (method === 'PUT' || method === 'POST') {
          assertDirectAccountMutation(caller);
          const body = await readJsonBody(req);
          const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
          if (secret.length < 12 || secret.length > 512) {
            throw new BudgetValidationError('ENROLMENT_SECRET_INVALID', 'Paste the holds:write credential secret');
          }
          const holdConnectorId = typeof body.holdConnectorId === 'string' ? body.holdConnectorId.trim() : null;

          let coreVerified = false;
          let warning: string | null = null;
          if (deps.coreClient.isConfigured()) {
            const verifyRes = await deps.coreClient.readConnectors(secret);
            if (verifyRes.ok) {
              if (verifyRes.data.accountId !== caller.accountId) {
                sendJson(res, 403, {
                  code: 'ENROLMENT_ACCOUNT_MISMATCH',
                  message: 'That hold credential belongs to a different RelayHall Account',
                });
                return true;
              }
              coreVerified = true;
            } else if (!verifyRes.transientFailOpen) {
              sendJson(res, 400, {
                code: 'ENROLMENT_CREDENTIAL_REJECTED',
                message: verifyRes.message || 'RelayHall Core rejected the hold credential',
              });
              return true;
            } else {
              warning = 'Core verification deferred (Core temporarily unavailable); credential stored encrypted.';
            }
          }

          const enrolment = await store.saveEnrolmentCredential({
            accountId: caller.accountId,
            actorId: caller.actorId,
            secret,
            holdConnectorId,
          });
          if (coreVerified) {
            await store.markEnrolmentSyncResult(caller.accountId, { ok: true });
          }
          sendJson(res, 200, {
            accountId: caller.accountId,
            enrolment: await store.getEnrolmentStatus(caller.accountId),
            coreVerified,
            warning,
          });
          return true;
        }
        if (method === 'DELETE') {
          assertDirectAccountMutation(caller);
          if (deps.evaluator) {
            await deps.evaluator.clearAllHoldsOnUnlink(caller.accountId).catch(() => undefined);
          } else {
            await store.clearAllAccountHoldStates(caller.accountId);
          }
          const removed = await store.removeEnrolment(caller.accountId);
          sendJson(res, 200, {
            accountId: caller.accountId,
            removed,
            enrolment: await store.getEnrolmentStatus(caller.accountId),
          });
          return true;
        }
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      // ─────────────────────── /api/evaluator/heartbeat (N5) ───────────────────────
      if (pathname === '/api/evaluator/heartbeat') {
        if (method !== 'GET') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        const nowMs = nowFn();
        const { status, staleSinceIso } = await computeHeartbeatStatus(
          store,
          nowMs,
          staleThresholdMs,
          processStartedAtMs,
        );
        if (status.stale && staleSinceIso && status.message) {
          await store.ensureEvaluatorStaleWarningForAccount(caller.accountId, staleSinceIso, status.message);
        }
        sendJson(res, 200, { ...status });
        return true;
      }

      // ─────────────────────── /api/warnings (§6.4) ───────────────────────
      if (pathname === '/api/warnings') {
        if (method !== 'GET') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        const nowMs = nowFn();
        const { status, staleSinceIso } = await computeHeartbeatStatus(
          store,
          nowMs,
          staleThresholdMs,
          processStartedAtMs,
        );
        if (status.stale && staleSinceIso && status.message) {
          await store.ensureEvaluatorStaleWarningForAccount(caller.accountId, staleSinceIso, status.message);
        }
        const includeResolved = url.searchParams.get('includeResolved') === 'true';
        const warnings = await store.listWarnings(caller.accountId, { includeResolved });
        const unseenCount = warnings.filter((w) => !w.resolvedAt && !w.seenAt).length;
        sendJson(res, 200, { accountId: caller.accountId, unseenCount, warnings, heartbeat: status });
        return true;
      }

      const warnSeenMatch = /^\/api\/warnings\/([0-9a-f-]{36})\/seen$/i.exec(pathname);
      if (warnSeenMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAccountMutation(caller);
        const warningId = warnSeenMatch[1].toLowerCase();
        const updated = await store.markWarningSeen(caller.accountId, warningId);
        if (!updated) {
          sendJson(res, 404, { code: 'WARNING_NOT_FOUND', message: 'No warning found with that id' });
          return true;
        }
        sendJson(res, 200, { warning: updated });
        return true;
      }

      // ─────────────────────── /api/groups (C7, C8, R2-N6) ───────────────────────
      if (pathname === '/api/groups') {
        if (method === 'GET') {
          const groups = await store.listGroups(caller.accountId);
          sendJson(res, 200, { accountId: caller.accountId, groups });
          return true;
        }
        if (method === 'POST') {
          assertDirectAccountMutation(caller);
          const body = await readJsonBody(req);
          const group = await store.createGroup(caller.accountId, caller.actorId, body as unknown as BudgetGroupUpsertInput);
          sendJson(res, 201, { group });
          return true;
        }
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      const groupMemberConnMatch = /^\/api\/groups\/([0-9a-f-]{36})\/members\/([0-9a-f-]{36})$/i.exec(pathname);
      if (groupMemberConnMatch) {
        const groupId = groupMemberConnMatch[1].toLowerCase();
        const connectorId = groupMemberConnMatch[2].toLowerCase();
        if (method !== 'DELETE') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAccountMutation(caller);
        const out = await store.removeGroupMember(caller.accountId, groupId, connectorId);
        if (!out) {
          sendJson(res, 404, { code: 'GROUP_NOT_FOUND', message: 'No connector group found with that id' });
          return true;
        }
        if (out.removed && deps.evaluator) {
          await deps.evaluator.clearHoldOnBudgetRemoved(caller.accountId, connectorId).catch(() => undefined);
          await deps.evaluator.evaluateSingleAccount(caller.accountId, deps.now ? deps.now() : undefined).catch(() => undefined);
        }
        sendJson(res, 200, out);
        return true;
      }

      const groupMembersMatch = /^\/api\/groups\/([0-9a-f-]{36})\/members$/i.exec(pathname);
      if (groupMembersMatch) {
        const groupId = groupMembersMatch[1].toLowerCase();
        if (method !== 'POST') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAccountMutation(caller);
        const body = await readJsonBody(req);
        const group = await store.addGroupMember(caller.accountId, groupId, {
          connectorId: String(body.connectorId ?? ''),
          connectorLabel: typeof body.connectorLabel === 'string' ? body.connectorLabel : null,
        });
        if (!group) {
          sendJson(res, 404, { code: 'GROUP_NOT_FOUND', message: 'No connector group found with that id' });
          return true;
        }
        if (deps.evaluator) {
          await deps.evaluator.evaluateSingleAccount(caller.accountId, deps.now ? deps.now() : undefined).catch(() => undefined);
        }
        sendJson(res, 200, { group });
        return true;
      }

      const groupIdMatch = /^\/api\/groups\/([0-9a-f-]{36})$/i.exec(pathname);
      if (groupIdMatch) {
        const groupId = groupIdMatch[1].toLowerCase();
        if (method === 'GET') {
          const group = await store.getGroup(caller.accountId, groupId);
          if (!group) {
            sendJson(res, 404, { code: 'GROUP_NOT_FOUND', message: 'No connector group found with that id' });
            return true;
          }
          sendJson(res, 200, { group });
          return true;
        }
        if (method === 'PUT' || method === 'PATCH') {
          assertDirectAccountMutation(caller);
          const body = await readJsonBody(req);
          const updated = await store.updateGroup(caller.accountId, groupId, body as Partial<BudgetGroupUpsertInput>);
          if (!updated) {
            sendJson(res, 404, { code: 'GROUP_NOT_FOUND', message: 'No connector group found with that id' });
            return true;
          }
          if (updated.removedConnectorIds.length > 0 && deps.evaluator) {
            await deps.evaluator
              .clearHoldOnBudgetRemoved(caller.accountId, updated.removedConnectorIds)
              .catch(() => undefined);
          }
          if (deps.evaluator) {
            await deps.evaluator.evaluateSingleAccount(caller.accountId, deps.now ? deps.now() : undefined).catch(() => undefined);
          }
          sendJson(res, 200, { group: updated.group });
          return true;
        }
        if (method === 'DELETE') {
          assertDirectAccountMutation(caller);
          const deleted = await store.deleteGroup(caller.accountId, groupId);
          if (!deleted.deleted) {
            sendJson(res, 404, { code: 'GROUP_NOT_FOUND', message: 'No connector group found with that id' });
            return true;
          }
          if (deleted.affectedConnectorIds.length > 0 && deps.evaluator) {
            await deps.evaluator
              .clearHoldOnBudgetRemoved(caller.accountId, deleted.affectedConnectorIds)
              .catch(() => undefined);
          }
          sendJson(res, 200, { deleted: true, id: groupId });
          return true;
        }
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      // ─────────────────────── /api/overrides & /api/budgets/:id/overrides (C10, R2-N5) ───────────────────────
      if (pathname === '/api/overrides') {
        if (method !== 'GET') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        const budgetIdFilter = url.searchParams.get('budgetId');
        const overrides = await store.listOverrides(caller.accountId, budgetIdFilter);
        sendJson(res, 200, { accountId: caller.accountId, overrides });
        return true;
      }

      const cancelOverrideMatch = /^\/api\/overrides\/([0-9a-f-]{36})(?:\/cancel)?$/i.exec(pathname);
      if (cancelOverrideMatch) {
        const overrideId = cancelOverrideMatch[1].toLowerCase();
        if (method !== 'POST' && method !== 'DELETE') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAccountMutation(caller);
        const cancelled = await store.cancelOverride(caller.accountId, overrideId);
        if (!cancelled) {
          sendJson(res, 404, { code: 'OVERRIDE_NOT_FOUND', message: 'No override found with that id' });
          return true;
        }
        sendJson(res, 200, { override: cancelled });
        return true;
      }

      const budgetOverridesMatch = /^\/api\/budgets\/([0-9a-f-]{36})\/overrides$/i.exec(pathname);
      if (budgetOverridesMatch) {
        const budgetId = budgetOverridesMatch[1].toLowerCase();
        if (method === 'GET') {
          const budget = await store.getBudget(caller.accountId, budgetId);
          if (!budget) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          const overrides = await store.listOverrides(caller.accountId, budgetId);
          sendJson(res, 200, { budgetId, overrides });
          return true;
        }
        if (method === 'POST') {
          assertDirectAccountMutation(caller);
          const budget = await store.getBudget(caller.accountId, budgetId);
          if (!budget) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          const body = await readJsonBody(req);
          const nowMs = nowFn();
          const openHolds = await collectOpenHoldsForBudget(store, deps.coreClient, caller.accountId, budget, nowMs);
          // NEVER clear/release an open Core hold from plugin routes (R2-B3 / R2-N5 / C10)!
          const result = await store.createOverride(
            caller.accountId,
            budgetId,
            caller.actorId,
            false,
            body as unknown as BudgetOverrideCreateInput,
            { openHolds, nowMs },
          );
          if (deps.evaluator && result.override.overrideKind === 'allowance_override') {
            await deps.evaluator.evaluateSingleAccount(caller.accountId, nowMs).catch(() => undefined);
          }
          sendJson(res, 201, { ...result });
          return true;
        }
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      // ─────────────────────── /api/admin/* (C11) ───────────────────────
      if (pathname === '/api/admin/budgets') {
        if (method !== 'GET') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAdminCapability(caller);
        const [budgets, groups, warnings] = await Promise.all([
          store.listAllBudgetsAdmin(),
          store.listAllGroupsAdmin(),
          store.listAllWarningsAdmin(),
        ]);
        const counts = groupMemberCountMap(groups);
        sendJson(res, 200, {
          admin: true,
          readOnlyByDefault: true,
          canEdit: true,
          budgets: budgets.map((b) => enrichBudget(b, counts)),
          groups,
          warnings,
        });
        return true;
      }

      const adminOverrideMatch = /^\/api\/admin\/budgets\/([0-9a-f-]{36})\/overrides$/i.exec(pathname);
      if (adminOverrideMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
          return true;
        }
        assertDirectAdminCapability(caller);
        const budgetId = adminOverrideMatch[1].toLowerCase();
        const target = await store.getBudgetByIdAdmin(budgetId);
        if (!target) {
          sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
          return true;
        }
        const body = await readJsonBody(req);
        const nowMs = nowFn();
        const openHolds = await collectOpenHoldsForBudget(store, deps.coreClient, target.accountId, target, nowMs);
        const result = await store.createOverride(
          target.accountId,
          budgetId,
          caller.actorId,
          true,
          body as unknown as BudgetOverrideCreateInput,
          { openHolds, nowMs },
        );
        sendJson(res, 201, { ...result });
        return true;
      }

      const adminBudgetIdMatch = /^\/api\/admin\/budgets\/([0-9a-f-]{36})$/i.exec(pathname);
      if (adminBudgetIdMatch) {
        const budgetId = adminBudgetIdMatch[1].toLowerCase();
        assertDirectAdminCapability(caller);
        const target = await store.getBudgetByIdAdmin(budgetId);
        if (!target) {
          sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
          return true;
        }
        if (method === 'GET') {
          const [evaluations, holdActions, overrides] = await Promise.all([
            store.listEvaluations(target.accountId, budgetId, 20),
            store.listHoldActions(target.accountId, budgetId, 20),
            store.listOverrides(target.accountId, budgetId, 20),
          ]);
          sendJson(res, 200, {
            admin: true,
            budget: enrichBudget(target),
            evaluations,
            holdActions,
            overrides,
          });
          return true;
        }
        if (method === 'PUT' || method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = await store.updateBudget(target.accountId, budgetId, body as unknown as BudgetUpsertInput);
          if (!updated) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          if (
            target.connectorId !== updated.connectorId ||
            target.groupId !== updated.groupId ||
            !updated.enabled ||
            updated.actionOnBlock === 'warn_only'
          ) {
            const affected = affectedConnectorIdsOfBudget(target);
            await store.clearBudgetHoldState(
              target.accountId,
              updated.id,
              !updated.enabled ? 'not_measured' : undefined,
            );
            if (deps.evaluator && affected.length > 0) {
              await deps.evaluator
                .clearHoldOnBudgetRemoved(target.accountId, affected, {
                  excludingBudgetId: updated.id,
                  auditBudgetId: updated.id,
                })
                .catch(() => undefined);
            }
          }
          const refreshed = (await store.getBudget(target.accountId, updated.id)) ?? updated;
          sendJson(res, 200, { budget: enrichBudget(refreshed) });
          return true;
        }
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      // ─────────────────────── /api/budgets ───────────────────────
      if (pathname === '/api/budgets') {
        if (method === 'GET') {
          const connectorFilter = url.searchParams.get('connectorId');
          const [budgets, groups, enrolment] = await Promise.all([
            store.listBudgets(caller.accountId, connectorFilter),
            store.listGroups(caller.accountId),
            store.getEnrolmentStatus(caller.accountId),
          ]);
          const counts = groupMemberCountMap(groups);

          let connectors: CoreConnectorInfo[] = [];
          let connectorsDegraded = false;
          if (enrolment.enrolled && deps.coreClient.isConfigured()) {
            const secretRec = await store.getDecryptedEnrolmentForAccount(caller.accountId);
            if (secretRec) {
              const connRes = await deps.coreClient.readConnectors(secretRec.secret);
              if (connRes.ok && connRes.data.accountId === caller.accountId) {
                const holdId = enrolment.holdConnectorId?.toLowerCase() ?? null;
                connectors = connRes.data.connectors.filter((c) => c.connectorId.toLowerCase() !== holdId);
              } else {
                connectorsDegraded = true;
              }
            }
          }

          sendJson(res, 200, {
            accountId: caller.accountId,
            writeCapable: caller.actorId === caller.accountId && caller.taskId === null,
            enrolment,
            connectors,
            connectorsDegraded,
            groups,
            budgets: budgets.map((b) => enrichBudget(b, counts)),
          });
          return true;
        }

        if (method === 'POST') {
          assertDirectAccountMutation(caller);
          const body = await readJsonBody(req);
          const created = await store.createBudget(caller.accountId, caller.actorId, body as unknown as BudgetUpsertInput);
          if (deps.evaluator) {
            await deps.evaluator.evaluateSingleAccount(caller.accountId, deps.now ? deps.now() : undefined).catch(() => undefined);
          }
          const [refreshed, groups] = await Promise.all([
            store.getBudget(caller.accountId, created.id),
            store.listGroups(caller.accountId),
          ]);
          sendJson(res, 201, { budget: enrichBudget(refreshed ?? created, groupMemberCountMap(groups)) });
          return true;
        }

        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      // ─────────────────────── /api/budgets/:id ───────────────────────
      const idMatch = /^\/api\/budgets\/([0-9a-f-]{36})$/i.exec(pathname);
      if (idMatch) {
        const budgetId = idMatch[1].toLowerCase();
        if (method === 'GET') {
          const budget = await store.getBudget(caller.accountId, budgetId);
          if (!budget) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          const [evaluations, holdActions, overrides, groups] = await Promise.all([
            store.listEvaluations(caller.accountId, budgetId, 20),
            store.listHoldActions(caller.accountId, budgetId, 20),
            store.listOverrides(caller.accountId, budgetId, 20),
            store.listGroups(caller.accountId),
          ]);
          sendJson(res, 200, {
            budget: enrichBudget(budget, groupMemberCountMap(groups)),
            evaluations,
            holdActions,
            overrides,
          });
          return true;
        }

        if (method === 'PUT' || method === 'PATCH') {
          assertDirectAccountMutation(caller);
          const before = await store.getBudget(caller.accountId, budgetId);
          if (!before) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          const body = await readJsonBody(req);
          const updated = await store.updateBudget(
            caller.accountId,
            budgetId,
            body as unknown as BudgetUpsertInput,
          );
          if (!updated) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          if (
            before.connectorId !== updated.connectorId ||
            before.groupId !== updated.groupId ||
            !updated.enabled ||
            updated.actionOnBlock === 'warn_only'
          ) {
            const affected = affectedConnectorIdsOfBudget(before);
            await store.clearBudgetHoldState(
              caller.accountId,
              updated.id,
              !updated.enabled ? 'not_measured' : undefined,
            );
            if (deps.evaluator && affected.length > 0) {
              await deps.evaluator
                .clearHoldOnBudgetRemoved(caller.accountId, affected, {
                  excludingBudgetId: updated.id,
                  auditBudgetId: updated.id,
                })
                .catch(() => undefined);
            }
          }
          if (deps.evaluator && updated.enabled) {
            await deps.evaluator.evaluateSingleAccount(caller.accountId, deps.now ? deps.now() : undefined).catch(() => undefined);
          }
          const [refreshed, groups] = await Promise.all([
            store.getBudget(caller.accountId, updated.id),
            store.listGroups(caller.accountId),
          ]);
          sendJson(res, 200, { budget: enrichBudget(refreshed ?? updated, groupMemberCountMap(groups)) });
          return true;
        }

        if (method === 'DELETE') {
          assertDirectAccountMutation(caller);
          const deleted = await store.deleteBudget(caller.accountId, budgetId);
          if (!deleted) {
            sendJson(res, 404, { code: 'BUDGET_NOT_FOUND', message: 'No budget found with that id' });
            return true;
          }
          const affected = affectedConnectorIdsOfBudget(deleted);
          if (deps.evaluator && affected.length > 0) {
            await deps.evaluator
              .clearHoldOnBudgetRemoved(caller.accountId, affected, {
                excludingBudgetId: deleted.id,
                auditBudgetId: null,
              })
              .catch(() => undefined);
          }
          sendJson(res, 200, { deleted: true, id: deleted.id });
          return true;
        }

        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported method' });
        return true;
      }

      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Unknown plugin API route' });
      return true;
    } catch (err) {
      if (err instanceof PluginAuthError) {
        sendJson(res, err.status, { code: err.code, message: err.message });
        return true;
      }
      if (err instanceof BudgetValidationError) {
        sendJson(res, err.status, { code: err.code, message: err.message });
        return true;
      }
      if (err instanceof SecretStoreKeyError) {
        sendJson(res, 503, { code: err.code, message: 'Plugin secret encryption key is not configured' });
        return true;
      }
      if (err instanceof CoreDatabaseForbiddenError) {
        sendJson(res, 503, { code: err.code, message: err.message });
        return true;
      }
      sendJson(res, 500, { code: 'PLUGIN_INTERNAL_ERROR', message: 'An unexpected error occurred' });
      return true;
    }
  };
}
