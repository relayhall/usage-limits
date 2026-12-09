import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { redactKeyHint } from '../db/crypto.js';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { evaluateBudgetDecision } from '../evaluator/evaluateBudget.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { createApiRouter } from '../server/apiRouter.js';
import type { BudgetDefinition, QuotaObservationPoint } from '../shared/types.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const SECRET_KEY = 'r2-repro-secret-encryption-key-at-least-32-bytes!!';
const ASSERTION_KEY = 'r2-repro-assertion-signing-key-at-least-32-bytes!!';

const ACCOUNT_A = '44444444-4444-4444-8444-444444444444';
const CONN_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const SECRET_A = 'rh_live_SecretEntropyPartMustNotShow999';

function signJwt(sub: string, actor = sub, capability = 'manage'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(
    JSON.stringify({ iss: 'relayhall', aud: 'usage-limits', sub, actor, capability, exp: nowSec + 60 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

function baseBudget(overrides: Partial<BudgetDefinition> = {}): BudgetDefinition {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    accountId: ACCOUNT_A,
    name: 'Test Budget',
    connectorId: CONN_1,
    connectorLabel: 'conn-1',
    provider: 'claude-code',
    providerAccountId: null,
    measureKind: 'provider_quota',
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'daily',
    customPeriodDays: null,
    anchorAt: '2026-11-18T00:00:00.000Z',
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
    lastExpectedPct: null,
    lastBurstDeltaPct: null,
    lastResetsAt: null,
    activeHoldId: null,
    activeHoldReasonCode: null,
    heldAtUsedPct: null,
    createdBy: ACCOUNT_A,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('Round-2 Blocker B1a & keyHint Redaction', () => {
  it('B1a: daily/monthly/custom periods anchor independently of provider resetsAt and measure in-period consumption', () => {
    const nowMs = Date.parse('2026-11-18T12:00:00.000Z'); // 12h into daily anchor -> expected 50%
    const resetIn4Days = new Date(nowMs + 4 * 86_400_000).toISOString();
    const dailyBudget = baseBudget({
      periodKind: 'daily',
      anchorAt: '2026-11-18T00:00:00.000Z',
      allowancePct: 100,
      pacePercent: 100,
      targetDays: 1,
    });

    // Weekly window sits at 30% from earlier in the week; 0% burned today -> must NOT false-hold!
    const obsIdleToday: QuotaObservationPoint[] = [
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 30,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIn4Days,
        observedAt: '2026-11-17T23:55:00.000Z',
      },
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 30,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIn4Days,
        observedAt: '2026-11-18T11:58:00.000Z',
      },
    ];

    const idleDecision = evaluateBudgetDecision({
      budget: dailyBudget,
      observations: obsIdleToday,
      openHolds: [],
      releaseWindows: [],
      nowMs,
    });
    expect(idleDecision.expectedPct).toBeCloseTo(50, 2);
    expect(idleDecision.usedPct).toBe(0);
    expect(idleDecision.shouldSetHold).toBe(false);
    expect(idleDecision.nextState).toBe('on_plan');

    // Monthly budget on Day 1 (anchor = 2026-11-18T00:00:00Z, 12h elapsed -> expected ~1.67%, blockLine ~26.67%, NOT 100%!)
    const monthlyBudget = baseBudget({
      periodKind: 'monthly',
      anchorAt: '2026-11-18T00:00:00.000Z',
      allowancePct: 100,
      pacePercent: 100,
      targetDays: 30,
      burstEnabled: false,
    });
    const obsBurnedToday: QuotaObservationPoint[] = [
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 10,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIn4Days,
        observedAt: '2026-11-17T23:55:00.000Z',
      },
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 45, // +35% burned on Day 1 of monthly budget (> ~26.67% block line!)
        limit: 100,
        unit: 'percent',
        resetsAt: resetIn4Days,
        observedAt: '2026-11-18T11:58:00.000Z',
      },
    ];
    const monthlyDecision = evaluateBudgetDecision({
      budget: monthlyBudget,
      observations: obsBurnedToday,
      openHolds: [],
      releaseWindows: [],
      nowMs,
    });
    expect(monthlyDecision.blockLinePct!).toBeLessThan(35);
    expect(monthlyDecision.usedPct).toBe(35);
    expect(monthlyDecision.shouldSetHold).toBe(true);
    expect(monthlyDecision.holdReasonCode).toBe('budget-block-margin');

    // Custom 14-day period rollover reset clears hold on cycle rollover
    const customHeld = baseBudget({
      periodKind: 'custom_days',
      customPeriodDays: 14,
      anchorAt: '2026-11-04T00:00:00.000Z', // Cycle 1 ended 2026-11-18T00:00:00Z!
      allowancePct: 100,
      pacePercent: 100,
      targetDays: 14,
      currentState: 'blocked',
      activeHoldId: '77777777-7777-4777-8777-777777777777',
      activeHoldReasonCode: 'budget-block-margin',
      lastResetsAt: '2026-11-18T00:00:00.000Z',
      lastUsedPct: 80,
      heldAtUsedPct: 80,
    });
    const rolloverDecision = evaluateBudgetDecision({
      budget: customHeld,
      observations: obsIdleToday,
      openHolds: [
        {
          id: '77777777-7777-4777-8777-777777777777',
          connectorId: CONN_1,
          reasonCode: 'budget-block-margin',
          agentsOnly: false,
          openedAt: '2026-11-17T10:00:00.000Z',
          expiresAt: null,
          inForce: true,
        },
      ],
      releaseWindows: [],
      nowMs,
    });
    expect(rolloverDecision.resetDetected).toBe(true);
    expect(rolloverDecision.shouldClearHold).toBe(true);
    expect(rolloverDecision.clearReason).toBe('reset');
  });

  it('redactKeyHint exposes zero characters of secret token entropy', () => {
    expect(redactKeyHint(SECRET_A)).toBe('rh_live_…');
    expect(redactKeyHint('rh_test_abcdef1234567890')).toBe('rh_test_…');
    expect(redactKeyHint('rh_customtoken99999999')).toBe('rh_…');
    expect(redactKeyHint('opaqueSecretValue1234567890')).toBe('credential…');
  });
});

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('Round-2 Live PG16 Blockers B2, B3, B4 & warn_only', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let mockCore: http.Server;
  let pluginHttp: http.Server;
  let coreUrl = '';
  let pluginUrl = '';

  let failNextClear = false;
  let coreObservations: Array<Record<string, unknown>> = [];
  let coreHolds: Array<{
    id: string;
    connectorId: string;
    reasonCode: string;
    reasonText: string;
    agentsOnly: boolean;
    openedAt: string;
    expiresAt: null;
    inForce: boolean;
  }> = [];
  const clearCalls: Array<{ connectorIds: string[]; reason: string }> = [];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 5 });
    await runMigrations(pool);
    store = new BudgetsStore(pool, SECRET_KEY);

    mockCore = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ schemaVersion: 'rh.connector-hold/1', accountId: ACCOUNT_A, connectors: [] }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold-readings/1',
              accountId: ACCOUNT_A,
              asOf: new Date().toISOString(),
              from: u.searchParams.get('from'),
              to: u.searchParams.get('to'),
              connectors: [{ connectorId: CONN_1, handle: 'c1', displayName: 'C1', status: 'active' }],
              holds: coreHolds.filter((h) => h.inForce),
              releaseWindows: [],
              observations: coreObservations,
              observationsTruncated: false,
              rollups: {},
            }),
          );
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-set') {
          const ids = (body.connectorIds as string[]) ?? [];
          const opened: string[] = [];
          const kept: string[] = [];
          for (const cid of ids) {
            const ex = coreHolds.find((h) => h.connectorId === cid && h.inForce);
            if (ex) kept.push(ex.id);
            else {
              const id = crypto.randomUUID();
              coreHolds.push({
                id,
                connectorId: cid,
                reasonCode: String(body.reasonCode ?? 'budget-burst'),
                reasonText: String(body.reasonText ?? ''),
                agentsOnly: body.agentsOnly === true,
                openedAt: new Date().toISOString(),
                expiresAt: null,
                inForce: true,
              });
              opened.push(id);
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, opened, kept }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-clear') {
          if (failNextClear) {
            failNextClear = false;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', message: 'Transient 503 on clear' }));
            return;
          }
          const ids = (body.connectorIds as string[]) ?? [];
          const reason = String(body.reason ?? '');
          clearCalls.push({ connectorIds: ids, reason });
          const cleared: string[] = [];
          for (const cid of ids) {
            for (const h of coreHolds) {
              if (h.connectorId === cid && h.inForce) {
                h.inForce = false;
                cleared.push(h.id);
              }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, cleared }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockCore.listen(0, '127.0.0.1', () => r()));
    coreUrl = `http://127.0.0.1:${(mockCore.address() as AddressInfo).port}`;

    const coreClient = new CoreHoldsClient({ coreUrl });
    const evaluator = new BudgetEvaluatorService(store, coreClient);
    const router = createApiRouter({ store, coreClient, evaluator, getAssertionKey: () => ASSERTION_KEY });
    pluginHttp = http.createServer((req, res) => {
      void router(req, res).then((ok) => {
        if (!ok) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => pluginHttp.listen(0, '127.0.0.1', () => r()));
    pluginUrl = `http://127.0.0.1:${(pluginHttp.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => pluginHttp?.close(() => r()));
    await new Promise<void>((r) => mockCore?.close(() => r()));
    await pool?.end();
  });

  it('B2: transient Core 503 during reset clear does NOT lose the reset — next healthy pass retries clear and lifts hold', async () => {
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await store.saveEnrolmentCredential({ accountId: ACCOUNT_A, actorId: ACCOUNT_A, secret: SECRET_A });
    coreHolds = [];
    clearCalls.length = 0;

    const T0 = Date.parse('2026-11-18T12:00:00.000Z');
    let clock = T0;
    const evaluator = new BudgetEvaluatorService(store, new CoreHoldsClient({ coreUrl }), { now: () => clock });

    const b = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'B2 Reset Retry',
      connectorId: CONN_1,
      provider: 'claude-code',
      pacePercent: 300,
    });

    const reset1 = new Date(T0 + 5 * 86_400_000).toISOString();
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 2, limit: 100, unit: 'percent', resetsAt: reset1, observedAt: new Date(T0 - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 30, limit: 100, unit: 'percent', resetsAt: reset1, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
    ];
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    // Period resets, BUT Core returns 503 on batch-clear during this pass!
    clock = T0 + 60 * 60_000;
    const reset2 = new Date(clock + 7 * 86_400_000).toISOString();
    coreObservations.push({
      connectorId: CONN_1,
      provider: 'claude-code',
      providerAccountId: 'a1',
      windowId: 'seven_day',
      used: 1,
      limit: 100,
      unit: 'percent',
      resetsAt: reset2,
      observedAt: new Date(clock - 1 * 60_000).toISOString(),
    });
    failNextClear = true;
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);
    expect((await store.getBudget(ACCOUNT_A, b.id))?.currentState).toBe('blocked');

    // Next healthy pass 1 minute later -> MUST retry clear and close the hold!
    clock += 60_000;
    const recoveryPass = await evaluator.runPass();
    expect(recoveryPass.accounts[0].holdsCleared).toBe(1);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);
    expect((await store.getBudget(ACCOUNT_A, b.id))?.currentState).toBe('on_plan');

    // Also prove drop-only reset (`resetsAt: null`, `used: 32 -> 2`) survives a 503 on batch-clear via preservePeriodWatermarks!
    clock += 60 * 60_000;
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 2, limit: 100, unit: 'percent', resetsAt: null, observedAt: new Date(clock - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 32, limit: 100, unit: 'percent', resetsAt: null, observedAt: new Date(clock - 2 * 60_000).toISOString() },
    ];
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    clock += 30 * 60_000;
    coreObservations.push({
      connectorId: CONN_1,
      provider: 'claude-code',
      providerAccountId: 'a1',
      windowId: 'seven_day',
      used: 1,
      limit: 100,
      unit: 'percent',
      resetsAt: null,
      observedAt: new Date(clock - 1 * 60_000).toISOString(),
    });
    failNextClear = true;
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    clock += 60_000;
    const dropRecovery = await evaluator.runPass();
    expect(dropRecovery.accounts[0].holdsCleared).toBe(1);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);
    expect((await store.getBudget(ACCOUNT_A, b.id))?.currentState).toBe('on_plan');
  });

  it('B4 & B3 & warn_only: two budgets on one connector (seven_day + seven_day_opus) track ownership independently, clear on reset/warn_only/delete, and unlink closes all holds', async () => {
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await store.saveEnrolmentCredential({ accountId: ACCOUNT_A, actorId: ACCOUNT_A, secret: SECRET_A });
    coreHolds = [];
    clearCalls.length = 0;

    const T0 = Date.parse('2026-11-18T15:00:00.000Z');
    let clock = T0;
    const evaluator = new BudgetEvaluatorService(store, new CoreHoldsClient({ coreUrl }), { now: () => clock });

    const bSevenDay = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Claude Weekly All',
      connectorId: CONN_1,
      provider: 'claude-code',
      windowSelector: { mode: 'window_id', windowId: 'seven_day' },
      pacePercent: 300,
    });
    const bOpus = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Claude Weekly Opus',
      connectorId: CONN_1,
      provider: 'claude-code',
      windowSelector: { mode: 'window_id', windowId: 'seven_day_opus' },
      pacePercent: 300,
    });

    const resetSeven1 = new Date(T0 + 2 * 86_400_000).toISOString();
    const resetOpus1 = new Date(T0 + 5 * 86_400_000).toISOString();

    // seven_day bursts (2 -> 30%), while seven_day_opus stays healthy at 5%
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 2, limit: 100, unit: 'percent', resetsAt: resetSeven1, observedAt: new Date(T0 - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 30, limit: 100, unit: 'percent', resetsAt: resetSeven1, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day_opus', used: 5, limit: 100, unit: 'percent', resetsAt: resetOpus1, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
    ];
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);
    expect((await store.getBudget(ACCOUNT_A, bSevenDay.id))?.currentState).toBe('blocked');
    expect((await store.getBudget(ACCOUNT_A, bOpus.id))?.currentState).toBe('on_plan');

    // Second pass before reset: healthy sibling stays on_plan!
    clock = T0 + 5 * 60_000;
    await evaluator.runPass();
    expect((await store.getBudget(ACCOUNT_A, bOpus.id))?.currentState).toBe('on_plan');

    // B4: seven_day resets while seven_day_opus has NOT reset -> clear MUST fire!
    clock = T0 + 30 * 60_000;
    const resetSeven2 = new Date(clock + 7 * 86_400_000).toISOString();
    coreObservations.push(
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 1, limit: 100, unit: 'percent', resetsAt: resetSeven2, observedAt: new Date(clock - 1 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day_opus', used: 5, limit: 100, unit: 'percent', resetsAt: resetOpus1, observedAt: new Date(clock - 1 * 60_000).toISOString() },
    );
    const resetPass = await evaluator.runPass();
    expect(resetPass.accounts[0].holdsCleared).toBe(1);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);

    // Trigger hold again on bSevenDay, then switch bSevenDay to warn_only -> must clear hold!
    clock = T0 + 90 * 60_000;
    coreObservations.push({
      connectorId: CONN_1,
      provider: 'claude-code',
      providerAccountId: 'a1',
      windowId: 'seven_day',
      used: 32,
      limit: 100,
      unit: 'percent',
      resetsAt: resetSeven2,
      observedAt: new Date(clock - 1 * 60_000).toISOString(),
    });
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    const warnOnlyRes = await fetch(`${pluginUrl}/api/budgets/${bSevenDay.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': signJwt(ACCOUNT_A) },
      body: JSON.stringify({
        name: 'Claude Weekly All',
        connectorId: CONN_1,
        provider: 'claude-code',
        windowSelector: { mode: 'window_id', windowId: 'seven_day' },
        pacePercent: 300,
        actionOnBlock: 'warn_only',
      }),
    });
    expect(warnOnlyRes.status).toBe(200);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);

    // B3: Trigger hold on bOpus, then DELETE /api/enrolment -> MUST close open holds BEFORE deleting credential!
    clock = T0 + 150 * 60_000;
    coreObservations.push({
      connectorId: CONN_1,
      provider: 'claude-code',
      providerAccountId: 'a1',
      windowId: 'seven_day_opus',
      used: 40,
      limit: 100,
      unit: 'percent',
      resetsAt: resetOpus1,
      observedAt: new Date(clock - 1 * 60_000).toISOString(),
    });
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    clearCalls.length = 0;
    const unlinkRes = await fetch(`${pluginUrl}/api/enrolment`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': signJwt(ACCOUNT_A) },
    });
    expect(unlinkRes.status).toBe(200);
    expect(clearCalls).toEqual([{ connectorIds: [CONN_1], reason: 'budget-removed' }]);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);
    expect((await store.getEnrolmentStatus(ACCOUNT_A)).enrolled).toBe(false);
  });

  it('B3 & B4: DELETE /api/budgets/:id clears connector hold when sibling is healthy, and preserves hold when sibling also co-holds', async () => {
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_hold_actions WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await store.saveEnrolmentCredential({ accountId: ACCOUNT_A, actorId: ACCOUNT_A, secret: SECRET_A });
    coreHolds = [];
    clearCalls.length = 0;

    const T0 = Date.parse('2026-11-18T18:00:00.000Z');
    const evaluator = new BudgetEvaluatorService(store, new CoreHoldsClient({ coreUrl }), { now: () => T0 });

    const b1 = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Sibling 1 (All)',
      connectorId: CONN_1,
      provider: 'claude-code',
      windowSelector: { mode: 'window_id', windowId: 'seven_day' },
      pacePercent: 300,
    });
    const b2 = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Sibling 2 (Opus)',
      connectorId: CONN_1,
      provider: 'claude-code',
      windowSelector: { mode: 'window_id', windowId: 'seven_day_opus' },
      pacePercent: 300,
    });

    const reset = new Date(T0 + 5 * 86_400_000).toISOString();
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 2, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 30, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day_opus', used: 4, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
    ];
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);

    // Delete b1 while b2 is healthy -> MUST clear hold on CONN_1 and record audit cleanly!
    const del1 = await fetch(`${pluginUrl}/api/budgets/${b1.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': signJwt(ACCOUNT_A) },
    });
    expect(del1.status).toBe(200);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);
    expect(clearCalls).toEqual([{ connectorIds: [CONN_1], reason: 'budget-removed' }]);
    const actionsAfterDel1 = await store.listHoldActions(ACCOUNT_A);
    expect(actionsAfterDel1[0]).toMatchObject({ action: 'clear', reasonCode: 'budget-removed', outcome: 'applied' });

    // Co-held case: recreate b1b, BOTH b1b and b2 breach -> deleting b1b keeps hold for b2; deleting b2 then clears hold!
    const b1b = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Sibling 1b (All)',
      connectorId: CONN_1,
      provider: 'claude-code',
      windowSelector: { mode: 'window_id', windowId: 'seven_day' },
      pacePercent: 300,
    });
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 2, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 30, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day_opus', used: 2, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 60 * 60_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day_opus', used: 35, limit: 100, unit: 'percent', resetsAt: reset, observedAt: new Date(T0 - 2 * 60_000).toISOString() },
    ];
    await evaluator.runPass();
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);
    clearCalls.length = 0;

    const delCo1 = await fetch(`${pluginUrl}/api/budgets/${b1b.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': signJwt(ACCOUNT_A) },
    });
    expect(delCo1.status).toBe(200);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(1);
    expect(clearCalls).toEqual([]);

    const delCo2 = await fetch(`${pluginUrl}/api/budgets/${b2.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': signJwt(ACCOUNT_A) },
    });
    expect(delCo2.status).toBe(200);
    expect(coreHolds.filter((h) => h.inForce).length).toBe(0);
    expect(clearCalls).toEqual([{ connectorIds: [CONN_1], reason: 'budget-removed' }]);
  });
});
