import crypto from 'node:crypto';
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
const SECRET_KEY = 'p2-live-pg16-secret-encryption-key-at-least-32b!!';
const ASSERTION_KEY = 'p2-live-pg16-assertion-signing-key-at-least-32b!!';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_ACC = '33333333-3333-4333-8333-333333333333';
const HOLD_CONN_A = '99999999-9999-4999-8999-999999999999';
const CONN_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const CONN_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const CONN_3 = 'cccccccc-3333-4333-8333-333333333333';
const CONN_4 = 'dddddddd-4444-4444-8444-444444444444';
const SECRET_A = 'rh_live_p2AccountAHoldsWriteSecretToken999';

function signJwt(sub: string, actor = sub, capability = 'manage', taskId?: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(
    JSON.stringify({ iss: 'relayhall', aud: 'usage-limits', sub, actor, capability, ...(taskId ? { taskId } : {}), exp: nowSec + 120 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('P2 Live PG16: Groups, Atomic Holds, Overrides, C10/C11, Warnings, Webhooks, & Heartbeat', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let mockCoreServer: http.Server;
  let pluginServer: http.Server;
  let coreBaseUrl = '';
  let pluginBaseUrl = '';

  let fakeNowMs = Date.parse('2026-11-19T12:00:00.000Z');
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
  const coreCalls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  const webhookCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let evaluator: BudgetEvaluatorService;

  async function apiReq(
    method: string,
    subPath: string,
    jwt: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await fetch(`${pluginBaseUrl}${subPath}`, {
      method,
      headers: {
        'x-relayhall-assertion': jwt,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data };
  }

  beforeAll(async () => {
    const parsed = new URL(TEST_DB_URL);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
      throw new Error(`Refusing non-local test DB host: ${parsed.hostname}`);
    }
    pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 5 });

    mockCoreServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : null;
        coreCalls.push({ method: req.method ?? 'GET', path: u.pathname, body });

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accountId: ACCOUNT_A,
              connectors: [
                { connectorId: CONN_1, handle: 'c1', displayName: 'Conn 1', status: 'active' },
                { connectorId: CONN_2, handle: 'c2', displayName: 'Conn 2', status: 'active' },
                { connectorId: CONN_3, handle: 'c3', displayName: 'Conn 3', status: 'active' },
                { connectorId: CONN_4, handle: 'c4', displayName: 'Conn 4', status: 'active' },
              ],
            }),
          );
          return;
        }

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accountId: ACCOUNT_A,
              asOf: new Date(fakeNowMs).toISOString(),
              from: u.searchParams.get('from'),
              to: u.searchParams.get('to'),
              connectors: [
                { connectorId: CONN_1, handle: 'c1', displayName: 'Conn 1', status: 'active' },
                { connectorId: CONN_2, handle: 'c2', displayName: 'Conn 2', status: 'active' },
                { connectorId: CONN_3, handle: 'c3', displayName: 'Conn 3', status: 'active' },
                { connectorId: CONN_4, handle: 'c4', displayName: 'Conn 4', status: 'active' },
              ],
              holds: coreOpenHolds.filter((h) => h.inForce),
              releaseWindows: [],
              observations: coreObservations,
              observationsTruncated: false,
              rollups: {},
            }),
          );
          return;
        }

        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-set') {
          const ids = (body?.connectorIds as string[]) ?? [];
          const opened: string[] = [];
          const kept: string[] = [];
          for (const cid of ids) {
            const existing = coreOpenHolds.find((h) => h.connectorId === cid && h.inForce);
            if (existing) {
              kept.push(existing.id);
            } else {
              const id = crypto.randomUUID();
              coreOpenHolds.push({
                id,
                connectorId: cid,
                reasonCode: String(body?.reasonCode ?? 'hold'),
                reasonText: String(body?.reasonText ?? 'Held'),
                agentsOnly: body?.agentsOnly === true,
                openedAt: new Date(fakeNowMs).toISOString(),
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
          const ids = (body?.connectorIds as string[]) ?? [];
          const cleared: string[] = [];
          for (const h of coreOpenHolds) {
            if (h.inForce && ids.includes(h.connectorId)) {
              h.inForce = false;
              cleared.push(h.id);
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
    await new Promise<void>((resolve) => mockCoreServer.listen(0, '127.0.0.1', resolve));
    coreBaseUrl = `http://127.0.0.1:${(mockCoreServer.address() as AddressInfo).port}`;

    await runMigrations(pool);
    // Verify migration replay safety
    const replay = await runMigrations(pool);
    expect(replay.applied).toEqual([]);

    // Clean leftover test rows if DB was reused
    await pool.query('TRUNCATE budget_warnings, budget_overrides, budget_member_holds, budget_hold_actions, budget_evaluations, budgets, budget_group_members, budget_groups, budget_observations_cache, budgets_account_enrolments, budgets_evaluator_heartbeat CASCADE');

    store = new BudgetsStore(pool, SECRET_KEY);
    const coreClient = new CoreHoldsClient({ coreUrl: coreBaseUrl });
    evaluator = new BudgetEvaluatorService(store, coreClient, {
      now: () => fakeNowMs,
      webhookLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      webhookFetch: (async (url: string | URL | Request, init?: RequestInit) => {
        webhookCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    const router = createApiRouter({
      store,
      coreClient,
      evaluator,
      getAssertionKey: () => ASSERTION_KEY,
      now: () => fakeNowMs,
      startedAtMs: fakeNowMs,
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
    pluginBaseUrl = `http://127.0.0.1:${(pluginServer.address() as AddressInfo).port}`;

    // Enrol Account A with explicit holdConnectorId
    const enrol = await apiReq('PUT', '/api/enrolment', signJwt(ACCOUNT_A), {
      secret: SECRET_A,
      holdConnectorId: HOLD_CONN_A,
    });
    expect(enrol.status).toBe(200);
  });

  afterAll(async () => {
    await new Promise<void>((r) => pluginServer?.close(() => r()));
    await new Promise<void>((r) => mockCoreServer?.close(() => r()));
    await pool?.end();
  });

  it('R2-N6, C8/N2: refuses holdConnectorId in groups, holds whole_group atomically + new member, and cleans on delete', async () => {
    const jwtA = signJwt(ACCOUNT_A);

    // R2-N6: adding holdConnectorId to group is refused 400
    const badGroup = await apiReq('POST', '/api/groups', jwtA, {
      name: 'Invalid Group',
      blockScope: 'whole_group',
      members: [{ connectorId: CONN_1 }, { connectorId: HOLD_CONN_A }],
    });
    expect(badGroup.status).toBe(400);
    expect(badGroup.data.code).toBe('HOLD_CONNECTOR_NOT_ALLOWED');

    // Create 3-member whole_group
    const gRes = await apiReq('POST', '/api/groups', jwtA, {
      name: 'Whole Group Pool',
      blockScope: 'whole_group',
      members: [{ connectorId: CONN_1 }, { connectorId: CONN_2 }, { connectorId: CONN_3 }],
    });
    expect(gRes.status).toBe(201);
    const groupId = String((gRes.data.group as Record<string, unknown>).id);

    // Reject adding holdConnectorId via POST /api/groups/:id/members too
    const badMember = await apiReq('POST', `/api/groups/${groupId}/members`, jwtA, {
      connectorId: HOLD_CONN_A,
    });
    expect(badMember.status).toBe(400);

    // Create group budget
    const bRes = await apiReq('POST', '/api/budgets', jwtA, {
      name: 'Whole Group Weekly',
      ownerKind: 'group',
      groupId,
      provider: 'claude-code',
      periodKind: 'weekly',
      anchorAt: new Date(fakeNowMs - 2 * 86_400_000).toISOString(),
      pacePercent: 100,
    });
    expect(bRes.status).toBe(201);
    const budgetId = String((bRes.data.budget as Record<string, unknown>).id);

    // Feed burst runaway on CONN_1 (+25% in 2h > 21.43%)
    const resetFuture = new Date(fakeNowMs + 5 * 86_400_000).toISOString();
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 1, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 2 * 3_600_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 26, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
      { connectorId: CONN_2, provider: 'claude-code', providerAccountId: 'a2', windowId: 'seven_day', used: 5, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
      { connectorId: CONN_3, provider: 'claude-code', providerAccountId: 'a3', windowId: 'seven_day', used: 5, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
    ];
    coreCalls.length = 0;

    await evaluator.runPass();

    // Verify ONE atomic batch-set holding ALL 3 connectors
    const setCalls = coreCalls.filter((c) => c.path === '/connector-holds/batch-set');
    expect(setCalls.length).toBe(1);
    expect((setCalls[0].body?.connectorIds as string[]).sort()).toEqual([CONN_1, CONN_2, CONN_3].sort());
    expect(coreOpenHolds.filter((h) => h.inForce).map((h) => h.connectorId).sort()).toEqual([CONN_1, CONN_2, CONN_3].sort());

    // N2: Add CONN_4 while whole_group is already held -> CONN_4 is held on next pass
    const add4 = await apiReq('POST', `/api/groups/${groupId}/members`, jwtA, { connectorId: CONN_4 });
    expect(add4.status).toBe(200);
    expect(coreOpenHolds.filter((h) => h.inForce).map((h) => h.connectorId).sort()).toEqual([CONN_1, CONN_2, CONN_3, CONN_4].sort());

    // C10 / R2-B3: Open-hold override logs audit row and returns prepared Core release WITHOUT calling batch-clear!
    coreCalls.length = 0;
    const ovRes = await apiReq('POST', `/api/budgets/${budgetId}/overrides`, jwtA, {
      kind: 'release_request',
      extraShare: 15,
      durationHours: 48,
      reason: 'Need emergency capacity',
    });
    expect(ovRes.status).toBe(201);
    expect(coreCalls.filter((c) => c.path === '/connector-holds/batch-clear')).toEqual([]);
    const prep = ovRes.data.preparedRelease as Record<string, unknown>;
    expect(prep.method).toBe('POST');
    expect(String(prep.path)).toMatch(/^\/api\/connector-holds\/.+\/release$/);
    expect((prep.stepUp as Record<string, unknown>).action).toBe('connector.hold.release');
    expect((prep.body as Record<string, unknown>).extraShare).toBe(15);
    expect((prep.body as Record<string, unknown>).durationHours).toBe(48);

    // Regression (rev #674 finding 2): unpinned release_request on 4-hold whole_group MUST prepare ALL 4 holds!
    const preps = ovRes.data.preparedReleases as Array<Record<string, unknown>>;
    expect(preps.length).toBe(4);
    expect(preps.map((p) => String(p.connectorId)).sort()).toEqual([CONN_1, CONN_2, CONN_3, CONN_4].sort());
    expect(preps.map((p) => String(p.holdId)).sort()).toEqual(coreOpenHolds.filter((h) => h.inForce).map((h) => h.id).sort());

    // Pinning an explicit coreHoldId narrows preparedReleases to just that 1 hold
    const targetHold = coreOpenHolds.find((h) => h.inForce && h.connectorId === CONN_2)!;
    const pinnedOv = await apiReq('POST', `/api/budgets/${budgetId}/overrides`, jwtA, {
      kind: 'release_request',
      coreHoldId: targetHold.id,
      extraShare: 10,
      durationHours: 12,
    });
    expect(pinnedOv.status).toBe(201);
    const pinnedPreps = pinnedOv.data.preparedReleases as Array<Record<string, unknown>>;
    expect(pinnedPreps.length).toBe(1);
    expect(pinnedPreps[0].holdId).toBe(targetHold.id);
    expect(pinnedPreps[0].connectorId).toBe(CONN_2);

    // Duration > 168h or <= 0 rejected cleanly
    expect((await apiReq('POST', `/api/budgets/${budgetId}/overrides`, jwtA, { kind: 'snooze_warnings', durationHours: 200 })).status).toBe(400);
    expect((await apiReq('POST', `/api/budgets/${budgetId}/overrides`, jwtA, { kind: 'snooze_warnings', durationHours: 0 })).status).toBe(400);

    // Deleting group budget clears all 4 member holds via budget-removed cleanly
    const delB = await apiReq('DELETE', `/api/budgets/${budgetId}`, jwtA);
    expect(delB.status).toBe(200);
    expect(coreOpenHolds.filter((h) => h.inForce)).toEqual([]);
    await apiReq('DELETE', `/api/groups/${groupId}`, jwtA);
  });

  it('C11 admin capability, §6.4 warnings, N6 SSRF-safe webhook once-per-episode + snooze, and N5 10-min heartbeat stale', async () => {
    const jwtA = signJwt(ACCOUNT_A);
    const jwtViewA = signJwt(ACCOUNT_A, ACCOUNT_A, 'view');
    const jwtB = signJwt(ACCOUNT_B);
    const jwtAdmin = signJwt(ADMIN_ACC, ADMIN_ACC, 'admin');

    // SSRF bad webhook rejected at create time
    const ssrfCreate = await apiReq('POST', '/api/budgets', jwtA, {
      name: 'SSRF Test',
      connectorId: CONN_1,
      provider: 'claude-code',
      webhookUrl: 'https://169.254.169.254/latest/meta-data/',
    });
    expect(ssrfCreate.status).toBe(400);

    // Advance 5h beyond test 1's 3h burst window so CONN_1 starts clean with pre-anchor used: 0
    fakeNowMs += 5 * 3_600_000;
    const anchorMs = fakeNowMs;
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 0, limit: 100, unit: 'percent', resetsAt: new Date(fakeNowMs + 7 * 86_400_000).toISOString(), observedAt: new Date(anchorMs - 10_000).toISOString() },
    ];
    const bRes = await apiReq('POST', '/api/budgets', jwtA, {
      name: 'Overnight Alert Budget',
      connectorId: CONN_1,
      provider: 'claude-code',
      periodKind: 'weekly',
      anchorAt: new Date(anchorMs).toISOString(),
      pacePercent: 100,
      actionOnBlock: 'warn_only',
      webhookUrl: 'https://hooks.example.com/budgets-alert',
    });
    expect(bRes.status).toBe(201);
    const budgetId = String((bRes.data.budget as Record<string, unknown>).id);

    // Advance into anchored period and supply post-anchor jump (used: 20 > 14.3% warn line)
    fakeNowMs += 120_000;
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 20, limit: 100, unit: 'percent', resetsAt: new Date(fakeNowMs + 7 * 86_400_000).toISOString(), observedAt: new Date(fakeNowMs - 30_000).toISOString() },
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 0, limit: 100, unit: 'percent', resetsAt: new Date(fakeNowMs + 7 * 86_400_000).toISOString(), observedAt: new Date(anchorMs - 10_000).toISOString() },
    ];
    webhookCalls.length = 0;

    // Pass 1 -> creates warning episode & sends webhook ONCE
    await evaluator.runPass();
    expect(webhookCalls.length).toBe(1);
    expect(JSON.stringify(webhookCalls[0].body)).not.toContain('rh_');

    // Pass 2 (same warning episode) -> MUST NOT re-send webhook!
    fakeNowMs += 60_000;
    coreObservations[0].observedAt = new Date(fakeNowMs - 30_000).toISOString();
    await evaluator.runPass();
    expect(webhookCalls.length).toBe(1);

    // GET /api/warnings -> 1 unseen; mark seen -> 0 unseen
    const w1 = await apiReq('GET', '/api/warnings', jwtA);
    expect(w1.status).toBe(200);
    expect(w1.data.unseenCount).toBe(1);
    const wid = String(((w1.data.warnings as Array<Record<string, unknown>>)[0]).id);

    const seen = await apiReq('POST', `/api/warnings/${wid}/seen`, jwtA);
    expect(seen.status).toBe(200);
    const w2 = await apiReq('GET', '/api/warnings', jwtA);
    expect(w2.data.unseenCount).toBe(0);

    // Snooze suppresses warnings & webhook on subsequent passes
    const snz = await apiReq('POST', `/api/budgets/${budgetId}/overrides`, jwtA, {
      kind: 'snooze_warnings',
      durationHours: 24,
    });
    expect(snz.status).toBe(201);
    fakeNowMs += 60_000;
    coreObservations[0].used = 25;
    coreObservations[0].observedAt = new Date(fakeNowMs - 30_000).toISOString();
    await evaluator.runPass();
    expect(webhookCalls.length).toBe(1); // still 1 — suppressed by snooze!

    // C11 visibility & admin gate:
    expect((await apiReq('GET', '/api/admin/budgets', jwtA)).status).toBe(403);
    expect((await apiReq('GET', '/api/admin/budgets', jwtViewA)).status).toBe(403);
    expect((await apiReq('GET', `/api/budgets/${budgetId}`, jwtB)).status).toBe(404);
    const admList = await apiReq('GET', '/api/admin/budgets', jwtAdmin);
    expect(admList.status).toBe(200);
    expect(admList.data.admin).toBe(true);
    expect((admList.data.budgets as Array<Record<string, unknown>>).some((b) => b.id === budgetId)).toBe(true);

    // Admin cannot mutate via delegated actor
    expect((await apiReq('POST', `/api/admin/budgets/${budgetId}/overrides`, signJwt(ADMIN_ACC, CONN_1, 'admin'), { kind: 'snooze_warnings' })).status).toBe(403);

    // Admin explicit override succeeds and records actorIsAdmin=true
    const admOv = await apiReq('POST', `/api/admin/budgets/${budgetId}/overrides`, jwtAdmin, {
      kind: 'allowance_override',
      extraPct: 10,
      durationHours: 24,
    });
    expect(admOv.status).toBe(201);
    expect((admOv.data.override as Record<string, unknown>).actorIsAdmin).toBe(true);

    // N5 evaluator heartbeat: healthy now, stale after > 10 minutes
    const hbOk = await apiReq('GET', '/api/evaluator/heartbeat', jwtA);
    expect(hbOk.status).toBe(200);
    expect(hbOk.data.stale).toBe(false);

    fakeNowMs += 11 * 60_000;
    const hbStale = await apiReq('GET', '/api/evaluator/heartbeat', jwtA);
    expect(hbStale.status).toBe(200);
    expect(hbStale.data.stale).toBe(true);
    expect(String(hbStale.data.message)).toMatch(/^Budgets evaluator not running since /);

    // Next pass restores heartbeat & resolves evaluator_stale warning
    await evaluator.runPass();
    const hbRecovered = await apiReq('GET', '/api/evaluator/heartbeat', jwtA);
    expect(hbRecovered.data.stale).toBe(false);
  });

  it('Regression (rev #674 finding 4): maps mixed opened + kept hold IDs in whole_group batch-set strictly by connector', async () => {
    const jwtA = signJwt(ACCOUNT_A);
    // Pre-open a Core hold on CONN_2 (middle element of sorted [CONN_1, CONN_2, CONN_3])
    coreOpenHolds = [
      {
        id: '77777777-2222-4222-8222-222222222222',
        connectorId: CONN_2,
        reasonCode: 'budget-burst',
        reasonText: 'Existing sibling hold on CONN_2',
        agentsOnly: false,
        openedAt: new Date(fakeNowMs - 60_000).toISOString(),
        expiresAt: null,
        inForce: true,
      },
    ];
    const gRes = await apiReq('POST', '/api/groups', jwtA, {
      name: 'Mixed Hold Group',
      blockScope: 'whole_group',
      members: [{ connectorId: CONN_1 }, { connectorId: CONN_2 }, { connectorId: CONN_3 }],
    });
    expect(gRes.status).toBe(201);
    const groupId = String((gRes.data.group as Record<string, unknown>).id);

    // Advance 6h beyond earlier observations and provide clean pool < 10 immediate block
    fakeNowMs += 6 * 3_600_000;
    const resetFuture = new Date(fakeNowMs + 5 * 86_400_000).toISOString();
    coreObservations = [
      { connectorId: CONN_1, provider: 'claude-code', providerAccountId: 'a1', windowId: 'seven_day', used: 97, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
      { connectorId: CONN_2, provider: 'claude-code', providerAccountId: 'a2', windowId: 'seven_day', used: 97, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
      { connectorId: CONN_3, provider: 'claude-code', providerAccountId: 'a3', windowId: 'seven_day', used: 97, limit: 100, unit: 'percent', resetsAt: resetFuture, observedAt: new Date(fakeNowMs - 60_000).toISOString() },
    ];
    coreCalls.length = 0;

    const bRes = await apiReq('POST', '/api/budgets', jwtA, {
      name: 'Mixed Hold Group Weekly',
      ownerKind: 'group',
      groupId,
      provider: 'claude-code',
      periodKind: 'weekly',
      anchorAt: new Date(fakeNowMs - 86_400_000).toISOString(),
      pacePercent: 100,
    });
    expect(bRes.status).toBe(201);
    const groupBudgetId = String((bRes.data.budget as Record<string, unknown>).id);

    // Query budget_member_holds directly in PG and match every connectorId -> exact Core hold ID!
    const mhRes = await pool.query<{ connector_id: string; core_hold_id: string }>(
      `SELECT connector_id::text, core_hold_id::text FROM budget_member_holds WHERE budget_id = $1::uuid`,
      [groupBudgetId],
    );
    expect(mhRes.rows.length).toBe(3);
    const dbMap = new Map(mhRes.rows.map((r) => [r.connector_id, r.core_hold_id]));
    for (const cid of [CONN_1, CONN_2, CONN_3]) {
      const actualHold = coreOpenHolds.find((h) => h.inForce && h.connectorId === cid)!;
      expect(dbMap.get(cid)).toBe(actualHold.id);
    }

    // Check hold_actions outcome distinction: CONN_2 is 'kept', CONN_1 & CONN_3 are 'applied'
    const haRes = await pool.query<{ connector_id: string; core_hold_id: string; outcome: string }>(
      `SELECT connector_id::text, core_hold_id::text, outcome FROM budget_hold_actions WHERE budget_id = $1::uuid AND action = 'set'`,
      [groupBudgetId],
    );
    const haMap = new Map(haRes.rows.map((r) => [r.connector_id, r]));
    expect(haMap.get(CONN_2)?.core_hold_id).toBe('77777777-2222-4222-8222-222222222222');
    expect(haMap.get(CONN_2)?.outcome).toBe('kept');
    expect(haMap.get(CONN_1)?.outcome).toBe('applied');
    expect(haMap.get(CONN_3)?.outcome).toBe('applied');

    await apiReq('DELETE', `/api/budgets/${groupBudgetId}`, jwtA);
    await apiReq('DELETE', `/api/groups/${groupId}`, jwtA);
  });
});
