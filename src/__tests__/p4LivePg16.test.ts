import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { createApiRouter } from '../server/apiRouter.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const SECRET_KEY = 'p4-live-pg16-secret-encryption-key-32bytes!!';
const ASSERTION_KEY = 'p4-live-pg16-assertion-signing-key-32bytes!!';

const ACCOUNT_P4 = '77777777-7777-4777-8777-777777777777';
const CONN_1 = '77777777-1111-4111-8111-111111111111';
const CONN_2 = '77777777-2222-4222-8222-222222222222';
const CONN_3 = '77777777-3333-4333-8333-333333333333';
const SECRET_P4 = 'rh_live_p4AccountHoldsWriteCredential999999';

function signJwt(sub: string, actor = sub, capability = 'manage'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(
    JSON.stringify({ iss: 'relayhall', aud: 'usage-limits', sub, actor, capability, exp: nowSec + 120 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('Live PostgreSQL 16 P4: Migration 004, Calendars, Quiet Hours Reserve & AgentsOnly End-to-End', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let mockCore: http.Server;
  let pluginServer: http.Server;
  let coreBaseUrl = '';
  let pluginBaseUrl = '';

  let evalNowMs = Date.parse('2026-11-19T12:00:00.000Z');
  let coreObservations: Array<Record<string, unknown>> = [];
  let coreOpenHolds: Array<{
    id: string;
    connectorId: string;
    reasonCode: string;
    reasonText: string;
    agentsOnly: boolean;
    openedAt: string;
    expiresAt: null;
    inForce: boolean;
  }> = [];
  const batchSetPayloads: Array<Record<string, unknown>> = [];

  async function cleanupAccountRows(): Promise<void> {
    await pool.query('DELETE FROM budget_telemetry_hours_cache WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_telemetry_cost_cache WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_warnings WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_overrides WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_member_holds WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_hold_actions WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_evaluations WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_group_members WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budget_groups WHERE account_id = $1::uuid', [ACCOUNT_P4]);
    await pool.query('DELETE FROM budgets_account_enrolments WHERE account_id = $1::uuid', [ACCOUNT_P4]);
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
        if (auth !== `Bearer ${SECRET_P4}`) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'HOLD_CONNECTOR_REQUIRED' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accountId: ACCOUNT_P4,
              connectors: [
                { connectorId: CONN_1, handle: 'c1', displayName: 'Conn 1', status: 'active' },
                { connectorId: CONN_2, handle: 'c2', displayName: 'Conn 2', status: 'active' },
                { connectorId: CONN_3, handle: 'c3', displayName: 'Conn 3', status: 'active' },
              ],
            }),
          );
          return;
        }
        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold-readings/1',
              accountId: ACCOUNT_P4,
              asOf: new Date(evalNowMs).toISOString(),
              from: u.searchParams.get('from') ?? '2026-11-10T00:00:00.000Z',
              to: u.searchParams.get('to') ?? new Date(evalNowMs).toISOString(),
              connectors: [
                { connectorId: CONN_1, handle: 'c1', displayName: 'Conn 1', status: 'active' },
                { connectorId: CONN_2, handle: 'c2', displayName: 'Conn 2', status: 'active' },
                { connectorId: CONN_3, handle: 'c3', displayName: 'Conn 3', status: 'active' },
              ],
              holds: coreOpenHolds,
              releaseWindows: [],
              observations: coreObservations,
              observationsTruncated: false,
              rollups: { from: null, to: null, clock: 'observed_at', truncated: false, hours: [], cost: [] },
            }),
          );
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-set') {
          batchSetPayloads.push(body ?? {});
          const ids = (Array.isArray(body?.connectorIds) ? body.connectorIds : []).map(String);
          const opened: string[] = [];
          const kept: string[] = [];
          for (const cid of ids) {
            const existing = coreOpenHolds.find((h) => h.connectorId === cid && h.inForce);
            if (existing) {
              kept.push(existing.id);
            } else {
              const hid = crypto.randomUUID();
              coreOpenHolds.push({
                id: hid,
                connectorId: cid,
                reasonCode: String(body?.reasonCode ?? 'budget-block-margin'),
                reasonText: String(body?.reasonText ?? ''),
                agentsOnly: body?.agentsOnly === true,
                openedAt: new Date(evalNowMs).toISOString(),
                expiresAt: null,
                inForce: true,
              });
              opened.push(hid);
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ opened, kept }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-clear') {
          const ids = new Set((Array.isArray(body?.connectorIds) ? body.connectorIds : []).map(String));
          const cleared = coreOpenHolds.filter((h) => h.inForce && ids.has(h.connectorId)).map((h) => h.id);
          coreOpenHolds = coreOpenHolds.filter((h) => !ids.has(h.connectorId));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ cleared }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockCore.listen(0, '127.0.0.1', resolve));
    const coreAddr = mockCore.address() as AddressInfo;
    coreBaseUrl = `http://127.0.0.1:${coreAddr.port}`;

    await runMigrations(pool);
    await cleanupAccountRows();
    store = new BudgetsStore(pool, SECRET_KEY);
    const coreClient = new CoreHoldsClient({ coreUrl: coreBaseUrl });
    const evaluator = new BudgetEvaluatorService(store, coreClient, { now: () => evalNowMs });
    const router = createApiRouter({
      store,
      coreClient,
      evaluator,
      getAssertionKey: () => ASSERTION_KEY,
      now: () => evalNowMs,
    });
    pluginServer = http.createServer((req, res) => {
      void router(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => pluginServer.listen(0, '127.0.0.1', resolve));
    const pluginAddr = pluginServer.address() as AddressInfo;
    pluginBaseUrl = `http://127.0.0.1:${pluginAddr.port}`;

    const jwt = signJwt(ACCOUNT_P4);
    const enrolRes = await fetch(`${pluginBaseUrl}/api/enrolment`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({ secret: SECRET_P4 }),
    });
    expect(enrolRes.status).toBe(200);
  });

  afterAll(async () => {
    await cleanupAccountRows();
    await new Promise<void>((resolve) => pluginServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockCore.close(() => resolve()));
    await pool.end();
  });

  it('replays 001..004 3x idempotently and enforces PG CHECK constraints on P4 columns', async () => {
    const r1 = await runMigrations(pool);
    const r2 = await runMigrations(pool);
    const r3 = await runMigrations(pool);
    expect(r1.applied).toEqual([]);
    expect(r2.applied).toEqual([]);
    expect(r3.applied).toEqual([]);

    // Direct SQL CHECK checks
    await expect(
      pool.query(
        `INSERT INTO budgets (account_id, name, connector_id, provider, window_selector, period_kind, burn_plan_mode, pace_percent, target_days, working_days_weights, created_by)
         VALUES ($1::uuid, 'bad', $2::uuid, 'claude-code', '{"mode":"provider_weekly"}', 'weekly', 'pace_percent', 100, 7, '[0,0,0,0,0,0,0]'::jsonb, $1::uuid)`,
        [ACCOUNT_P4, CONN_1],
      ),
    ).rejects.toThrow();

    await expect(
      pool.query(
        `INSERT INTO budgets (account_id, name, connector_id, provider, window_selector, period_kind, burn_plan_mode, pace_percent, target_days, quiet_hours_enabled, quiet_start_minute, quiet_end_minute, quiet_reserve_pct, created_by)
         VALUES ($1::uuid, 'bad-quiet', $2::uuid, 'claude-code', '{"mode":"provider_weekly"}', 'weekly', 'pace_percent', 100, 7, true, 1320, 1320, 10, $1::uuid)`,
        [ACCOUNT_P4, CONN_1],
      ),
    ).rejects.toThrow();

    // Manifest 1.8.0 parity & Host Contract rules check
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'));
    expect(pkg.version).toBe('1.8.0');
    expect(manifest.version).toBe('1.8.0');
    expect(manifest.docker.image).toBe('relayhall-usage-limits:1.8.0');
    expect(manifest.schema_version).toBe('rh.plugin/1');
  });

  it('validates P4 payloads via HTTP API, evaluates quiet_hours_reserve with agentsOnly=true, and passes agentsOnly across single & group setHoldBatch', async () => {
    const jwt = signJwt(ACCOUNT_P4);

    // Invalid weights via HTTP API -> 400
    const badRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Bad weights',
        connectorId: CONN_1,
        provider: 'claude-code',
        workingDaysWeights: [0, 1, -2, 1, 1, 1, 0],
      }),
    });
    expect(badRes.status).toBe(400);

    const zeroSumRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Zero sum weights',
        connectorId: CONN_1,
        provider: 'claude-code',
        workingDaysWeights: [0, 0, 0, 0, 0, 0, 0],
      }),
    });
    expect(zeroSumRes.status).toBe(400);

    const badQuietRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Equal quiet start/end',
        connectorId: CONN_1,
        provider: 'claude-code',
        quietHoursEnabled: true,
        quietStartMinute: 1320,
        quietEndMinute: 1320,
        quietReservePct: 10,
      }),
    });
    expect(badQuietRes.status).toBe(400);

    // 1. Single-connector budget with Mon-Fri calendar, quiet hours (22:00 -> 07:00 America/New_York), & agentsOnly: true
    // Eval time: 2026-11-19 23:00 EST (2026-11-20T04:00:00Z, 8h until 07:00 EST)
    evalNowMs = Date.parse('2026-11-20T04:00:00.000Z');
    const createRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Single Quiet AgentsOnly',
        connectorId: CONN_1,
        provider: 'claude-code',
        periodKind: 'monthly',
        monthlyMode: 'calendar_month',
        timezone: 'America/New_York',
        workingDaysWeights: [0, 1, 1, 1, 1, 1, 0],
        planStartOffsetPct: 10,
        pacePercent: 100,
        warnMarginPts: 30,
        blockMarginPts: 50,
        burstEnabled: false,
        quietHoursEnabled: true,
        quietStartMinute: 1320,
        quietEndMinute: 420,
        quietReservePct: 10,
        agentsOnly: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { budget: Record<string, unknown> }).budget;
    expect(created.monthlyMode).toBe('calendar_month');
    expect(created.workingDaysWeights).toEqual([0, 1, 1, 1, 1, 1, 0]);
    expect(created.planStartOffsetPct).toBe(10);
    expect(created.quietHoursEnabled).toBe(true);
    expect(created.quietReservePct).toBe(10);
    expect(created.agentsOnly).toBe(true);

    // Feed readings spanning 3h during 20:00..23:00 EST: 68 -> 74 (+2%/h => 74 + 2*8 = 90? Make 67 -> 75 = 2.67%/h => 75 + 21.3 = 96.3% > 90%!)
    const resetIso = '2026-12-01T05:00:00.000Z';
    coreObservations = [
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 67,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIso,
        observedAt: new Date(evalNowMs - 178 * 60_000).toISOString(),
      },
      {
        connectorId: CONN_1,
        provider: 'claude-code',
        providerAccountId: 'a1',
        windowId: 'seven_day',
        used: 75,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIso,
        observedAt: new Date(evalNowMs - 2 * 60_000).toISOString(),
      },
    ];
    batchSetPayloads.length = 0;

    // Trigger evaluation via PUT (or directly via evaluator) -> update slightly to trigger evaluateSingleAccount
    const updRes = await fetch(`${pluginBaseUrl}/api/budgets/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Single Quiet AgentsOnly',
        connectorId: CONN_1,
        provider: 'claude-code',
        periodKind: 'monthly',
        monthlyMode: 'calendar_month',
        timezone: 'America/New_York',
        workingDaysWeights: [0, 1, 1, 1, 1, 1, 0],
        planStartOffsetPct: 10,
        pacePercent: 100,
        warnMarginPts: 30,
        blockMarginPts: 50,
        burstEnabled: false,
        quietHoursEnabled: true,
        quietStartMinute: 1320,
        quietEndMinute: 420,
        quietReservePct: 10,
        agentsOnly: true,
      }),
    });
    expect(updRes.status).toBe(200);
    const updated = ((await updRes.json()) as { budget: Record<string, unknown> }).budget;
    expect(updated.currentState).toBe('blocked');
    expect(updated.activeHoldReasonCode).toBe('quiet_hours_reserve');
    expect(batchSetPayloads).toHaveLength(1);
    expect(batchSetPayloads[0]).toMatchObject({
      connectorIds: [CONN_1],
      reasonCode: 'quiet_hours_reserve',
      agentsOnly: true,
    });

    // Clean single budget before testing group agentsOnly true & false
    await fetch(`${pluginBaseUrl}/api/budgets/${created.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': jwt },
    });
    coreOpenHolds = [];
    batchSetPayloads.length = 0;

    // 2. Group budget with whole_group & agentsOnly: true, followed by update to agentsOnly: false
    const grpRes = await fetch(`${pluginBaseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'P4 Group',
        blockScope: 'whole_group',
        members: [{ connectorId: CONN_2 }, { connectorId: CONN_3 }],
      }),
    });
    expect(grpRes.status).toBe(201);
    const grpId = ((await grpRes.json()) as { group: { id: string } }).group.id;

    // Low pool (<10% left across 2 members) -> immediate hold on both CONN_2, CONN_3 with agentsOnly: true!
    coreObservations = [
      {
        connectorId: CONN_2,
        provider: 'claude-code',
        providerAccountId: 'a2',
        windowId: 'seven_day',
        used: 96,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIso,
        observedAt: new Date(evalNowMs - 2 * 60_000).toISOString(),
      },
      {
        connectorId: CONN_3,
        provider: 'claude-code',
        providerAccountId: 'a3',
        windowId: 'seven_day',
        used: 96,
        limit: 100,
        unit: 'percent',
        resetsAt: resetIso,
        observedAt: new Date(evalNowMs - 2 * 60_000).toISOString(),
      },
    ];

    const gBudgetRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Group AgentsOnly',
        ownerKind: 'group',
        groupId: grpId,
        provider: 'claude-code',
        periodKind: 'weekly',
        agentsOnly: true,
      }),
    });
    expect(gBudgetRes.status).toBe(201);
    expect(batchSetPayloads).toHaveLength(1);
    expect(batchSetPayloads[0]).toMatchObject({
      connectorIds: [CONN_2, CONN_3],
      agentsOnly: true,
    });

    // Now test agentsOnly: false explicitly on a fresh group budget
    const gBudgetId = ((await gBudgetRes.json()) as { budget: { id: string } }).budget.id;
    await fetch(`${pluginBaseUrl}/api/budgets/${gBudgetId}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': jwt },
    });
    coreOpenHolds = [];
    batchSetPayloads.length = 0;

    const gFullRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Group FullHold',
        ownerKind: 'group',
        groupId: grpId,
        provider: 'claude-code',
        periodKind: 'weekly',
        agentsOnly: false,
      }),
    });
    expect(gFullRes.status).toBe(201);
    expect(batchSetPayloads).toHaveLength(1);
    expect(batchSetPayloads[0]).toMatchObject({
      connectorIds: [CONN_2, CONN_3],
      agentsOnly: false,
    });
  });
});
