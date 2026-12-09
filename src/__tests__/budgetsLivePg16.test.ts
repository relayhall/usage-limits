import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { CoreDatabaseForbiddenError, runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { createApiRouter } from '../server/apiRouter.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const SECRET_KEY = 'live-pg16-test-secret-encryption-key-32bytes!!';
const ASSERTION_KEY = 'live-pg16-test-assertion-signing-key-32bytes!!';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const CONN_CLAUDE = 'aaaaaaaa-1111-4111-8111-111111111111';
const CONN_OPENAI = 'bbbbbbbb-2222-4222-8222-222222222222';
const DELEGATE_ACTOR = 'cccccccc-3333-4333-8333-333333333333';
const SECRET_A = 'rh_live_accountAHoldsWriteCredential999999';
const SECRET_B = 'rh_live_accountBHoldsWriteCredential888888';

function signPluginJwt(claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('Live PostgreSQL 16 store, Core H1/H2 HTTP integration, fail-open (C3), and stale preservation (C9)', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let mockCoreServer: http.Server;
  let pluginServer: http.Server;
  let coreBaseUrl = '';
  let pluginBaseUrl = '';

  // Mutable state for our local mock Core H1/H2 server
  let coreMode: 'ok' | 'fail503' | 'fail423' = 'ok';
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
  const coreHttpCalls: Array<{ method: string; path: string; auth: string; body: Record<string, unknown> | null }> = [];

  beforeAll(async () => {
    const parsed = new URL(TEST_DB_URL);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
      throw new Error(`Refusing non-local test DB host: ${parsed.hostname}`);
    }

    pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 5 });

    // Start mock Core H1/H2 HTTP server
    mockCoreServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const auth = String(req.headers.authorization ?? '');
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : null;
        coreHttpCalls.push({ method: req.method ?? 'GET', path: u.pathname, auth, body });

        if (coreMode === 'fail503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', message: 'Core DB maintenance' }));
          return;
        }
        if (coreMode === 'fail423') {
          res.writeHead(423, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'USAGE_HOLD', message: 'Locked' }));
          return;
        }

        const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        const tokenAccount = token === SECRET_A ? ACCOUNT_A : token === SECRET_B ? ACCOUNT_B : null;
        if (!tokenAccount) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'HOLD_CONNECTOR_REQUIRED', message: 'Invalid holds:write token' }));
          return;
        }

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold/1',
              accountId: tokenAccount,
              connectors:
                tokenAccount === ACCOUNT_A
                  ? [
                      { connectorId: CONN_CLAUDE, handle: 'claude-seat-1', displayName: 'Claude Seat 1', status: 'active' },
                      { connectorId: CONN_OPENAI, handle: 'codex-seat-1', displayName: 'Codex Seat 1', status: 'active' },
                    ]
                  : [],
            }),
          );
          return;
        }

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold-readings/1',
              accountId: tokenAccount,
              asOf: new Date().toISOString(),
              from: u.searchParams.get('from'),
              to: u.searchParams.get('to'),
              connectors: [
                { connectorId: CONN_CLAUDE, handle: 'claude-seat-1', displayName: 'Claude Seat 1', status: 'active' },
                { connectorId: CONN_OPENAI, handle: 'codex-seat-1', displayName: 'Codex Seat 1', status: 'active' },
              ],
              holds: coreOpenHolds.filter((h) => h.inForce),
              releaseWindows: [],
              observations: tokenAccount === ACCOUNT_A ? coreObservations : [],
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
              const hid = crypto.randomUUID();
              coreOpenHolds.push({
                id: hid,
                connectorId: cid,
                reasonCode: String(body?.reasonCode ?? 'budget-burst'),
                reasonText: String(body?.reasonText ?? ''),
                agentsOnly: body?.agentsOnly === true,
                openedAt: new Date().toISOString(),
                expiresAt: null,
                inForce: true,
              });
              opened.push(hid);
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, opened, kept }));
          return;
        }

        if (req.method === 'POST' && u.pathname === '/connector-holds/batch-clear') {
          const ids = (body?.connectorIds as string[]) ?? [];
          const cleared: string[] = [];
          for (const cid of ids) {
            for (const h of coreOpenHolds) {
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

    await new Promise<void>((r) => mockCoreServer.listen(0, '127.0.0.1', () => r()));
    coreBaseUrl = `http://127.0.0.1:${(mockCoreServer.address() as AddressInfo).port}`;

    await runMigrations(pool);
    store = new BudgetsStore(pool, SECRET_KEY);
    const coreClient = new CoreHoldsClient({ coreUrl: coreBaseUrl });
    const evaluator = new BudgetEvaluatorService(store, coreClient);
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
    await new Promise<void>((r) => pluginServer.listen(0, '127.0.0.1', () => r()));
    pluginBaseUrl = `http://127.0.0.1:${(pluginServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => pluginServer?.close(() => r()));
    await new Promise<void>((r) => mockCoreServer?.close(() => r()));
    await pool?.end();
  });

  it('C5: replay-safe migrations and hard refusal if pointed at a database containing Core tables', async () => {
    // Replay idempotency
    const secondRun = await runMigrations(pool);
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toContain('001_budgets_p1_foundation.sql');

    // Simulate Core table presence inside a rolled-back transaction -> must throw CORE_DATABASE_FORBIDDEN!
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TABLE public.connector_holds (id UUID PRIMARY KEY)');
      const { assertIsolatedPluginDatabase } = await import('../db/migrate.js');
      await expect(assertIsolatedPluginDatabase(client)).rejects.toThrowError(CoreDatabaseForbiddenError);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('C4 & §3.2: enforces per-Account isolation, encrypts secret at rest, refuses cross-account credential & delegated actors', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const assertionA = signPluginJwt({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_A,
      actor: ACCOUNT_A,
      capability: 'manage',
      exp: nowSec + 60,
    });
    const assertionDelegated = signPluginJwt({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_A,
      actor: DELEGATE_ACTOR,
      capability: 'manage',
      exp: nowSec + 60,
    });
    const assertionB = signPluginJwt({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_B,
      actor: ACCOUNT_B,
      capability: 'manage',
      exp: nowSec + 60,
    });

    // Delegated Connector/Agent cannot enrol or create budgets
    const delegatedRes = await fetch(`${pluginBaseUrl}/api/enrolment`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': assertionDelegated },
      body: JSON.stringify({ secret: SECRET_A }),
    });
    expect(delegatedRes.status).toBe(403);
    expect(((await delegatedRes.json()) as { code: string }).code).toBe('ACTOR_MUST_BE_ACCOUNT');

    // Cross-account credential paste (Account A pasting Account B's holds:write secret) -> 403 ENROLMENT_ACCOUNT_MISMATCH
    const mismatchRes = await fetch(`${pluginBaseUrl}/api/enrolment`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': assertionA },
      body: JSON.stringify({ secret: SECRET_B }),
    });
    expect(mismatchRes.status).toBe(403);
    expect(((await mismatchRes.json()) as { code: string }).code).toBe('ENROLMENT_ACCOUNT_MISMATCH');

    // Valid Account A enrolment
    const okEnrol = await fetch(`${pluginBaseUrl}/api/enrolment`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': assertionA },
      body: JSON.stringify({ secret: SECRET_A }),
    });
    expect(okEnrol.status).toBe(200);

    // Verify encrypted at rest in PG16 with zero secret characters exposed in key_hint
    const rawEnrol = await pool.query('SELECT key_hint, encode(credential_ciphertext, \'hex\') AS hex FROM budgets_account_enrolments WHERE account_id = $1::uuid', [ACCOUNT_A]);
    expect(rawEnrol.rows[0].key_hint).toBe('rh_live_…');
    expect(Buffer.from(rawEnrol.rows[0].hex, 'hex').toString('utf8')).not.toContain('Credential999999');

    // Create budget for Account A -> invisible & untouchable by Account B
    const createRes = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': assertionA },
      body: JSON.stringify({
        name: 'Account A Private Budget',
        connectorId: CONN_CLAUDE,
        provider: 'claude-code',
        pacePercent: 300,
      }),
    });
    expect(createRes.status).toBe(201);
    const budgetA = ((await createRes.json()) as { budget: { id: string } }).budget;

    const readByB = await fetch(`${pluginBaseUrl}/api/budgets/${budgetA.id}`, {
      headers: { 'X-RelayHall-Assertion': assertionB },
    });
    expect(readByB.status).toBe(404);

    const deleteByB = await fetch(`${pluginBaseUrl}/api/budgets/${budgetA.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': assertionB },
    });
    expect(deleteByB.status).toBe(404);

    // Clean up test budget before lifecycle scenario
    await store.deleteBudget(ACCOUNT_A, budgetA.id);
  });

  it('proves burst hold set (holds:write), stale preservation (C9), Core 503/423 fail-open (C3), and reset clear', async () => {
    coreHttpCalls.length = 0;
    coreOpenHolds = [];

    const T_NOW = Date.parse('2026-11-18T12:00:00.000Z');
    let clockMs = T_NOW;
    const coreClient = new CoreHoldsClient({ coreUrl: coreBaseUrl });
    const evaluator = new BudgetEvaluatorService(store, coreClient, { now: () => clockMs });

    // Create an OpenAI Codex weekly budget (E482 `/weekly/i` label) at 300% pace (burst limit 21.4% in 3h)
    const codexBudget = await store.createBudget(ACCOUNT_A, ACCOUNT_A, {
      name: 'Codex Weekly Rotation',
      connectorId: CONN_OPENAI,
      provider: 'openai',
      pacePercent: 300,
    });

    const reset1 = new Date(T_NOW + 6 * 86_400_000).toISOString();
    // 1. Fast runaway burst: 3% -> 16% -> 30% (+27% in 90 min > 21.4%)
    coreObservations = [
      {
        connectorId: CONN_OPENAI,
        provider: 'openai',
        providerAccountId: 'codex-acct',
        windowId: 'quota-57de4cf40144bdf7d000-primary',
        label: 'codex weekly',
        used: 3,
        limit: 100,
        unit: 'percent',
        durationMinutes: 10080,
        resetsAt: reset1,
        observedAt: new Date(T_NOW - 90 * 60_000).toISOString(),
      },
      {
        connectorId: CONN_OPENAI,
        provider: 'openai',
        providerAccountId: 'codex-acct',
        windowId: 'quota-57de4cf40144bdf7d000-primary',
        label: 'codex weekly',
        used: 30,
        limit: 100,
        unit: 'percent',
        durationMinutes: 10080,
        resetsAt: reset1,
        observedAt: new Date(T_NOW - 2 * 60_000).toISOString(),
      },
    ];

    const pass1 = await evaluator.runPass();
    expect(pass1.accounts[0].holdsSet).toBe(1);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(1);

    const setCall = coreHttpCalls.find((c) => c.path === '/connector-holds/batch-set');
    expect(setCall).toBeTruthy();
    expect(setCall!.auth).toBe(`Bearer ${SECRET_A}`);
    expect(setCall!.body).toMatchObject({
      connectorIds: [CONN_OPENAI],
      reasonCode: 'budget-burst',
      agentsOnly: false,
      newCrossing: false,
    });

    // 2. Advance clock 45 minutes with NO new observations -> data is STALE (C9): open hold MUST remain untouched!
    clockMs = T_NOW + 45 * 60_000;
    coreHttpCalls.length = 0;
    const pass2Stale = await evaluator.runPass();
    expect(pass2Stale.accounts[0].holdsCleared).toBe(0);
    expect(coreHttpCalls.some((c) => c.path === '/connector-holds/batch-clear')).toBe(false);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(1);
    const afterStale = await store.getBudget(ACCOUNT_A, codexBudget.id);
    expect(afterStale?.currentState).toBe('stale');
    expect(afterStale?.activeHoldId).toBe(coreOpenHolds[0].id);

    // 3. Core returns 503 then 423 -> Fail-open (C3): evaluator catches cleanly, changes zero holds
    coreMode = 'fail503';
    const pass3Fail503 = await evaluator.runPass();
    expect(pass3Fail503.accounts[0].coreReadDegraded).toBe(true);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(1);

    coreMode = 'fail423';
    const pass4Fail423 = await evaluator.runPass();
    expect(pass4Fail423.accounts[0].coreReadDegraded).toBe(true);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(1);

    // 4. Core recovers AND a fresh post-reset observation arrives (used dropped to 2%, resetsAt jumped +7 days) -> clears hold with reason "reset"!
    coreMode = 'ok';
    clockMs = T_NOW + 60 * 60_000;
    const reset2 = new Date(clockMs + 7 * 86_400_000).toISOString();
    coreObservations.push({
      connectorId: CONN_OPENAI,
      provider: 'openai',
      providerAccountId: 'codex-acct',
      windowId: 'quota-57de4cf40144bdf7d000-primary',
      label: 'codex weekly',
      used: 2,
      limit: 100,
      unit: 'percent',
      durationMinutes: 10080,
      resetsAt: reset2,
      observedAt: new Date(clockMs - 1 * 60_000).toISOString(),
    });

    const pass5Reset = await evaluator.runPass();
    expect(pass5Reset.accounts[0].holdsCleared).toBe(1);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(0);
    const clearCall = coreHttpCalls.find((c) => c.path === '/connector-holds/batch-clear');
    expect(clearCall?.body).toEqual({
      connectorIds: [CONN_OPENAI],
      reason: 'reset',
    });

    const actions = await store.listHoldActions(ACCOUNT_A, codexBudget.id);
    expect(actions.map((a) => a.action)).toEqual(['clear', 'set']);

    // 5. Deleting a budget that currently holds a connector clears that hold with reason "budget-removed" (§3.2)
    clockMs = T_NOW + 120 * 60_000;
    coreObservations.push({
      connectorId: CONN_OPENAI,
      provider: 'openai',
      providerAccountId: 'codex-acct',
      windowId: 'quota-57de4cf40144bdf7d000-primary',
      label: 'codex weekly',
      used: 35,
      limit: 100,
      unit: 'percent',
      durationMinutes: 10080,
      resetsAt: reset2,
      observedAt: new Date(clockMs - 1 * 60_000).toISOString(),
    });
    const pass6HoldAgain = await evaluator.runPass();
    expect(pass6HoldAgain.accounts[0].holdsSet).toBe(1);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(1);

    coreHttpCalls.length = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const assertionA = signPluginJwt({
      iss: 'relayhall',
      aud: 'usage-limits',
      sub: ACCOUNT_A,
      actor: ACCOUNT_A,
      capability: 'manage',
      exp: nowSec + 60,
    });
    const delRes = await fetch(`${pluginBaseUrl}/api/budgets/${codexBudget.id}`, {
      method: 'DELETE',
      headers: { 'X-RelayHall-Assertion': assertionA },
    });
    expect(delRes.status).toBe(200);
    expect(coreOpenHolds.filter((h) => h.inForce).length).toBe(0);
    const removedClear = coreHttpCalls.find((c) => c.path === '/connector-holds/batch-clear');
    expect(removedClear?.body).toEqual({
      connectorIds: [CONN_OPENAI],
      reason: 'budget-removed',
    });
  });
});
