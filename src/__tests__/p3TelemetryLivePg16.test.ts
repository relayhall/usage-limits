import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { createApiRouter } from '../server/apiRouter.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const SECRET_KEY = 'p3-live-pg16-secret-encryption-key-32bytes!!';
const ASSERTION_KEY = 'p3-live-pg16-assertion-signing-key-32bytes!!';

const ACCOUNT_A = '55555555-5555-4555-8555-555555555555';
const CONN_AUTO = 'eeeeeeee-1111-4111-8111-111111111111';
const SECRET_A = 'rh_live_p3AccountAHoldsWriteCredential123';

function signJwt(sub: string, actor = sub, capability = 'manage'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(
    JSON.stringify({ iss: 'relayhall', aud: 'usage-limits', sub, actor, capability, exp: nowSec + 60 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('Live PostgreSQL 16 P3 Telemetry Measures, Rollups Cache (N7), ExtraAmount, Zero-Spend & C9', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let mockCore: http.Server;
  let pluginServer: http.Server;
  let coreBaseUrl = '';
  let pluginBaseUrl = '';

  let coreMode: 'ok' | 'fail503' = 'ok';
  let coreHours: Array<Record<string, unknown>> = [];
  let coreCost: Array<Record<string, unknown>> = [];
  let coreOpenHolds: Array<Record<string, unknown>> = [];
  let coreReleaseWindows: Array<Record<string, unknown>> = [];
  let coreAsOf = '2026-11-19T12:00:00.000Z';

  async function cleanupAccountRows(): Promise<void> {
    await pool.query('DELETE FROM budget_telemetry_hours_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_telemetry_cost_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_warnings WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_overrides WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_member_holds WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_hold_actions WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_evaluations WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_group_members WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budget_groups WHERE account_id = $1::uuid', [ACCOUNT_A]);
    await pool.query('DELETE FROM budgets_account_enrolments WHERE account_id = $1::uuid', [ACCOUNT_A]);
  }

  beforeAll(async () => {
    const parsed = new URL(TEST_DB_URL);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
      throw new Error(`Refusing non-local test DB host: ${parsed.hostname}`);
    }
    pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 5 });

    mockCore = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const auth = String(req.headers.authorization ?? '');
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : null;
        if (auth !== `Bearer ${SECRET_A}`) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'HOLD_CONNECTOR_REQUIRED' }));
          return;
        }
        if (coreMode === 'fail503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'CONNECTOR_HOLD_UNAVAILABLE', message: 'Core unavailable' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accountId: ACCOUNT_A,
              connectors: [{ connectorId: CONN_AUTO, handle: 'langgraph-1', displayName: 'LangGraph 1', status: 'active' }],
            }),
          );
          return;
        }
        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold-readings/1',
              accountId: ACCOUNT_A,
              asOf: coreAsOf,
              from: u.searchParams.get('from') ?? '2026-11-11T00:00:00.000Z',
              to: u.searchParams.get('to') ?? coreAsOf,
              connectors: [{ connectorId: CONN_AUTO, handle: 'langgraph-1', displayName: 'LangGraph 1', status: 'active' }],
              holds: coreOpenHolds,
              releaseWindows: coreReleaseWindows,
              observations: [],
              observationsTruncated: false,
              rollups: {
                from: u.searchParams.get('from'),
                to: u.searchParams.get('to'),
                clock: 'observed_at',
                truncated: false,
                hours: coreHours,
                cost: coreCost,
              },
            }),
          );
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-set') {
          const cids = (body?.connectorIds as string[]) ?? [];
          const opened: string[] = [];
          for (const cid of cids) {
            const id = crypto.randomUUID();
            coreOpenHolds.push({
              id,
              connectorId: cid,
              reasonCode: String(body?.reasonCode ?? 'budget-burst'),
              agentsOnly: body?.agentsOnly === true,
              openedAt: coreAsOf,
              expiresAt: null,
              inForce: true,
            });
            opened.push(id);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ opened, kept: [] }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-clear') {
          const cids = new Set((body?.connectorIds as string[]) ?? []);
          const cleared = coreOpenHolds.filter((h) => cids.has(String(h.connectorId))).map((h) => String(h.id));
          coreOpenHolds = coreOpenHolds.filter((h) => !cids.has(String(h.connectorId)));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ cleared }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockCore.listen(0, '127.0.0.1', r));
    coreBaseUrl = `http://127.0.0.1:${(mockCore.address() as AddressInfo).port}`;

    await runMigrations(pool);
    await cleanupAccountRows();
    store = new BudgetsStore(pool, SECRET_KEY);
    const coreClient = new CoreHoldsClient({ coreUrl: coreBaseUrl });
    const evaluator = new BudgetEvaluatorService(store, coreClient, {
      now: () => Date.parse(coreAsOf),
    });

    const router = createApiRouter({
      store,
      coreClient,
      evaluator,
      getAssertionKey: () => ASSERTION_KEY,
    });
    pluginServer = http.createServer((req, res) => {
      void router(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => pluginServer.listen(0, '127.0.0.1', r));
    pluginBaseUrl = `http://127.0.0.1:${(pluginServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await cleanupAccountRows().catch(() => undefined);
    await new Promise<void>((r) => pluginServer.close(() => r()));
    await new Promise<void>((r) => mockCore.close(() => r()));
    await pool.end();
  });

  it('003_* migration is replay-safe/idempotent and PG rejects invalid telemetry rows', async () => {
    const sql003 = await fs.readFile(
      new URL('../../migrations/003_budgets_p3_telemetry_and_templates.sql', import.meta.url),
      'utf8',
    );
    await expect(pool.query(sql003)).resolves.toBeDefined();
    await expect(pool.query(sql003)).resolves.toBeDefined();

    // Direct DB CHECK rejects telemetry_tokens without allowance_amount
    await expect(
      pool.query(
        `INSERT INTO budgets (
           account_id, name, connector_id, provider, measure_kind, telemetry_selector,
           allowance_amount, window_selector, period_kind, burn_plan_mode, pace_percent, target_days, created_by
         ) VALUES ($1::uuid, 'Bad', $2::uuid, 'custom', 'telemetry_tokens', '{"tokenKind":"total"}'::jsonb, NULL, '{"mode":"telemetry"}'::jsonb, 'daily', 'pace_percent', 100, 1, $1::uuid)`,
        [ACCOUNT_A, CONN_AUTO],
      ),
    ).rejects.toThrow();
  });

  it('enforces API validation, zero-spend non-stale, telemetry_tokens burst, extraAmount release, single-currency cost, N7 cache & C9', async () => {
    const jwt = signJwt(ACCOUNT_A);
    const hdr = { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt };

    // Link enrolment
    const enrolRes = await fetch(`${pluginBaseUrl}/api/enrolment`, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({ secret: SECRET_A }),
    });
    expect(enrolRes.status).toBe(200);

    // Reject missing allowanceAmount via HTTP API (400)
    const badRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'Missing cap',
        connectorId: CONN_AUTO,
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        telemetrySelector: { tokenKind: 'total' },
        periodKind: 'daily',
      }),
    });
    expect(badRes.status).toBe(400);

    // Templates endpoint
    const tplRes = await fetch(`${pluginBaseUrl}/api/templates`, { headers: { 'X-RelayHall-Assertion': jwt } });
    expect(tplRes.status).toBe(200);
    const tplJson = (await tplRes.json()) as { templates: Array<{ id: string }> };
    expect(tplJson.templates.map((t) => t.id)).toEqual([
      'rotated-weekly-free-accounts',
      'monthly-plan-mon-fri',
      'automation-daily-token-cap',
    ]);

    // 1. Zero-spend: create daily token cap with 0 rollup rows -> must evaluate immediately as on_plan (0 used)
    coreHours = [];
    coreCost = [];
    coreOpenHolds = [];
    coreReleaseWindows = [];
    coreAsOf = '2026-11-19T12:00:00.000Z';

    const createTokRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'Automation daily token cap',
        connectorId: CONN_AUTO,
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        telemetrySelector: { tokenKind: 'total' },
        allowanceAmount: 1_000_000,
        periodKind: 'daily',
        anchorAt: '2026-11-19T00:00:00.000Z',
        pacePercent: 100,
        burstEnabled: true,
        burstWindowHours: 3,
        burstDayFraction: 0.5,
      }),
    });
    expect(createTokRes.status).toBe(201);
    const tokCreated = ((await createTokRes.json()) as { budget: Record<string, unknown> }).budget;
    expect(tokCreated.currentState).toBe('on_plan');
    expect(tokCreated.lastUsedAmount).toBe(0);
    expect(tokCreated.lastUsedPct).toBe(0);

    // 2. Single-currency cost budget: USD 50 cap; Core returns USD "12.50" + EUR "999.00"
    coreCost = [
      { connectorId: CONN_AUTO, hour: '2026-11-19T09:00:00.000Z', currency: 'USD', basis: 'estimated', amount: '12.50', events: 3 },
      { connectorId: CONN_AUTO, hour: '2026-11-19T09:00:00.000Z', currency: 'EUR', basis: 'estimated', amount: '999.00', events: 9 },
      { connectorId: CONN_AUTO, hour: '2026-11-19T09:00:00.000Z', currency: 'USD', basis: 'estimated', amount: '-5.00', events: 1 },
    ];
    const createCostRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'USD Daily Cost',
        connectorId: CONN_AUTO,
        provider: 'custom',
        measureKind: 'telemetry_cost',
        telemetrySelector: { currency: 'usd' },
        allowanceAmount: 50,
        periodKind: 'daily',
        anchorAt: '2026-11-19T00:00:00.000Z',
        pacePercent: 100,
        burstEnabled: false,
      }),
    });
    expect(createCostRes.status).toBe(201);
    const costCreated = ((await createCostRes.json()) as { budget: Record<string, unknown> }).budget;
    expect(costCreated.currentState).toBe('on_plan');
    expect(costCreated.lastUsedAmount).toBe(12.5);
    expect(costCreated.lastUsedPct).toBe(25);

    const costDetail = (await (
      await fetch(`${pluginBaseUrl}/api/budgets/${costCreated.id}`, { headers: { 'X-RelayHall-Assertion': jwt } })
    ).json()) as { evaluations: Array<{ details: Record<string, unknown>; usedAmount: number; allowanceAmount: number }> };
    expect(costDetail.evaluations[0].usedAmount).toBe(12.5);
    expect(costDetail.evaluations[0].allowanceAmount).toBe(50);
    expect(costDetail.evaluations[0].details.ignoredOtherCurrencies).toEqual(['EUR']);

    // 3. Burst hold on token cap + release window extraAmount + C9 degraded guard + reset clear
    coreHours = [
      {
        connectorId: CONN_AUTO,
        hour: '2026-11-19T10:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 300_000,
        outputTokens: 50_000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 350_000,
      },
      {
        connectorId: CONN_AUTO,
        hour: '2026-11-19T11:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 200_000,
        outputTokens: 50_000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 250_000,
      },
    ];
    const evaluator = new BudgetEvaluatorService(store, new CoreHoldsClient({ coreUrl: coreBaseUrl }), {
      now: () => Date.parse(coreAsOf),
    });
    const pass1 = await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    expect(pass1.holdsSet).toBe(1);
    expect(coreOpenHolds).toHaveLength(1);
    const holdId = String(coreOpenHolds[0].id);

    // Check cached telemetry buckets in PG16
    const cachedHrs = await store.listCachedTelemetryHours(
      ACCOUNT_A,
      '2026-11-19T00:00:00.000Z',
      '2026-11-19T23:59:59.000Z',
    );
    expect(cachedHrs).toHaveLength(2);

    // Release with extraAmount = 500,000 (effective allowance = 1,500,000)
    coreOpenHolds = [];
    coreReleaseWindows = [
      {
        holdId,
        connectorId: CONN_AUTO,
        releasedAt: '2026-11-19T12:05:00.000Z',
        extraShare: null,
        extraAmount: 500_000,
        until: '2026-11-20T12:05:00.000Z',
        active: true,
      },
    ];
    coreAsOf = '2026-11-19T12:10:00.000Z';
    await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    const afterRelease = await store.getBudget(ACCOUNT_A, String(tokCreated.id));
    expect(afterRelease?.currentState).toBe('on_plan');
    expect(afterRelease?.lastUsedPct).toBeCloseTo(40, 2); // 600k / 1.5M = 40%

    // 4. N7: Long custom period (45 days) reads 25-day-old bucket from PG cache even when Core live window returns nothing for that month
    coreReleaseWindows = [];
    const longRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: '45-day Token Budget',
        connectorId: CONN_AUTO,
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        telemetrySelector: { tokenKind: 'reasoning' },
        allowanceAmount: 100_000,
        periodKind: 'custom_days',
        customPeriodDays: 45,
        anchorAt: '2026-10-20T00:00:00.000Z',
        pacePercent: 100,
        burstEnabled: false,
      }),
    });
    expect(longRes.status).toBe(201);
    const longBudget = ((await longRes.json()) as { budget: Record<string, unknown> }).budget;

    await pool.query(
      `INSERT INTO budget_telemetry_hours_cache (
         account_id, connector_id, hour_utc, events, requests, input_tokens, output_tokens,
         cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens, total_tokens
       ) VALUES ($1::uuid, $2::uuid, '2026-10-25T10:00:00.000Z', 5, 5, 1000, 1000, 0, 0, 25000, 0, 2000)`,
      [ACCOUNT_A, CONN_AUTO],
    );
    await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    const longUpdated = await store.getBudget(ACCOUNT_A, String(longBudget.id));
    expect(longUpdated?.lastUsedAmount).toBe(25_000);
    expect(longUpdated?.lastUsedPct).toBe(25);

    // 5. C9 degraded Core read preserves open hold across day boundary, then healthy recovery clears it
    coreReleaseWindows = [];
    coreHours = [
      {
        connectorId: CONN_AUTO,
        hour: '2026-11-19T13:00:00.000Z',
        events: 10,
        requests: 10,
        inputTokens: 900_000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 900_000,
      },
    ];
    coreAsOf = '2026-11-19T14:00:00.000Z';
    await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    expect(coreOpenHolds).toHaveLength(1);

    // Next day, Core 503 degraded -> hold stays open!
    coreMode = 'fail503';
    coreAsOf = '2026-11-20T01:00:00.000Z';
    const degradedPass = await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    expect(degradedPass.coreReadDegraded).toBe(true);
    expect(degradedPass.holdsCleared).toBe(0);
    expect(coreOpenHolds).toHaveLength(1);

    // Core recovers with 0 spend in new day -> reset clears hold!
    coreMode = 'ok';
    coreHours = [];
    const recoveryPass = await evaluator.evaluateSingleAccount(ACCOUNT_A, Date.parse(coreAsOf));
    expect(recoveryPass.coreReadDegraded).toBe(false);
    expect(recoveryPass.holdsCleared).toBe(1);
    expect(coreOpenHolds).toHaveLength(0);
  });
});
