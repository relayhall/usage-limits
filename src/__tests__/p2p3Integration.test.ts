import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppHandler } from '../../server.mjs';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { mountBudgetsWorkspace, type BudgetsWorkspaceApi } from '../frontend/budgetsEditor.js';
import { createApiRouter } from '../server/apiRouter.js';
import { dispatchBudgetWebhook } from '../server/webhookDispatch.js';
import type {
  BudgetDefinition,
  BudgetGroup,
  BudgetOverride,
  BudgetWarning,
  EnrolmentStatusView,
  EvaluatorHeartbeatStatus,
  PreparedCoreRelease,
} from '../shared/types.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const SECRET_KEY = 'p2p3-int-secret-encryption-key-32bytes!!';
const ASSERTION_KEY = 'p2p3-int-assertion-signing-key-32bytes!!';

const ACCOUNT_INT = '66666666-6666-4666-8666-666666666666';
const HOLD_CONN = '66666666-9999-4999-8999-999999999999';
const CONN_AUTO = '66666666-1111-4111-8111-111111111111';
const CONN_G1 = '66666666-2222-4222-8222-222222222222';
const CONN_G2 = '66666666-3333-4333-8333-333333333333';
const SECRET_INT = 'rh_live_p2p3IntegrationAccountSecretToken123';

function signJwt(sub: string, actor = sub, capability = 'manage'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(
    JSON.stringify({ iss: 'relayhall', aud: 'usage-limits', sub, actor, capability, exp: nowSec + 120 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', ASSERTION_KEY).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

function makeLiveDomApi(pluginBaseUrl: string, jwt: string): BudgetsWorkspaceApi {
  const jsonReq = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${pluginBaseUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        'X-RelayHall-Assertion': jwt,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(typeof data.message === 'string' ? data.message : `HTTP ${res.status}`);
    }
    return data;
  };

  return {
    fetchState: async () => {
      const d = await jsonReq('/api/budgets');
      return {
        enrolment: d.enrolment as EnrolmentStatusView,
        connectors: (d.connectors as BudgetsWorkspaceApi['fetchState'] extends () => Promise<infer R> ? R['connectors'] : never) ?? [],
        budgets: (d.budgets as BudgetDefinition[]) ?? [],
        groups: (d.groups as BudgetGroup[]) ?? [],
      };
    },
    saveEnrolment: async (secret: string) => {
      const d = await jsonReq('/api/enrolment', {
        method: 'PUT',
        body: JSON.stringify({ secret, holdConnectorId: HOLD_CONN }),
      });
      return { enrolment: d.enrolment as EnrolmentStatusView, warning: (d.warning as string | null) ?? null };
    },
    removeEnrolment: async () => {
      const d = await jsonReq('/api/enrolment', { method: 'DELETE' });
      return { enrolment: d.enrolment as EnrolmentStatusView };
    },
    saveBudget: async (input: Record<string, unknown>, editingId: string | null) => {
      const d = await jsonReq(editingId ? `/api/budgets/${encodeURIComponent(editingId)}` : '/api/budgets', {
        method: editingId ? 'PUT' : 'POST',
        body: JSON.stringify(input),
      });
      return { budget: d.budget as BudgetDefinition };
    },
    deleteBudget: async (id: string) => {
      await jsonReq(`/api/budgets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    checkWriteCapable: async () => true,
    fetchWarnings: async () => {
      const d = await jsonReq('/api/warnings');
      return {
        unseenCount: Number(d.unseenCount ?? 0),
        warnings: (d.warnings as BudgetWarning[]) ?? [],
        heartbeat: (d.heartbeat as EvaluatorHeartbeatStatus | null) ?? null,
      };
    },
    markWarningSeen: async (warningId: string) => {
      const d = await jsonReq(`/api/warnings/${encodeURIComponent(warningId)}/seen`, { method: 'POST' });
      return { warning: d.warning as BudgetWarning };
    },
    fetchHeartbeat: async () => (await jsonReq('/api/evaluator/heartbeat')) as unknown as EvaluatorHeartbeatStatus,
    saveGroup: async (input: Record<string, unknown>, editingGroupId: string | null) => {
      const d = await jsonReq(editingGroupId ? `/api/groups/${encodeURIComponent(editingGroupId)}` : '/api/groups', {
        method: editingGroupId ? 'PUT' : 'POST',
        body: JSON.stringify(input),
      });
      return { group: d.group as BudgetGroup };
    },
    deleteGroup: async (groupId: string) => {
      await jsonReq(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    },
    removeGroupMember: async (groupId: string, connectorId: string) => {
      const d = await jsonReq(
        `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(connectorId)}`,
        { method: 'DELETE' },
      );
      return { group: d.group as BudgetGroup };
    },
    createOverride: async (budgetId: string, input: Record<string, unknown>) => {
      const d = await jsonReq(`/api/budgets/${encodeURIComponent(budgetId)}/overrides`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return {
        override: d.override as BudgetOverride,
        preparedRelease: (d.preparedRelease as PreparedCoreRelease | null) ?? null,
        preparedReleases: Array.isArray(d.preparedReleases) ? (d.preparedReleases as PreparedCoreRelease[]) : [],
      };
    },
    cancelOverride: async (overrideId: string) => {
      const d = await jsonReq(`/api/overrides/${encodeURIComponent(overrideId)}/cancel`, { method: 'POST' });
      return { override: d.override as BudgetOverride };
    },
  };
}

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive('F15 Budgets P2 + P3 Cross-Slice Live PG16 & DOM Integration', () => {
  let pool: pg.Pool;
  let store: BudgetsStore;
  let evaluator: BudgetEvaluatorService;
  let mockCoreServer: http.Server;
  let pluginServer: http.Server;
  let coreBaseUrl = '';
  let pluginBaseUrl = '';

  let fakeNowMs = Date.parse('2026-11-19T01:00:00.000Z');
  let coreObservations: Array<Record<string, unknown>> = [];
  let coreHours: Array<Record<string, unknown>> = [];
  let coreCost: Array<Record<string, unknown>> = [];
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

  async function cleanupAccountRows(): Promise<void> {
    await pool.query('DELETE FROM budget_telemetry_hours_cache WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_telemetry_cost_cache WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_observations_cache WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_warnings WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_overrides WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_member_holds WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_hold_actions WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_evaluations WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budgets WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_group_members WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budget_groups WHERE account_id = $1::uuid', [ACCOUNT_INT]);
    await pool.query('DELETE FROM budgets_account_enrolments WHERE account_id = $1::uuid', [ACCOUNT_INT]);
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
        const auth = String(req.headers.authorization ?? '');
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : null;
        coreCalls.push({ method: req.method ?? 'GET', path: u.pathname, body });

        if (auth !== `Bearer ${SECRET_INT}`) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'HOLD_CONNECTOR_REQUIRED' }));
          return;
        }

        const connectorsPayload = [
          { connectorId: HOLD_CONN, handle: 'budgets-hold', displayName: 'Hold Connector', status: 'active' },
          { connectorId: CONN_AUTO, handle: 'langgraph-auto', displayName: 'LangGraph Worker', status: 'active' },
          { connectorId: CONN_G1, handle: 'claude-free-1', displayName: 'Claude Free 1', status: 'active' },
          { connectorId: CONN_G2, handle: 'claude-free-2', displayName: 'Claude Free 2', status: 'active' },
        ];

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/connectors') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accountId: ACCOUNT_INT, connectors: connectorsPayload }));
          return;
        }

        if (req.method === 'GET' && u.pathname === '/connector-holds/holder/readings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 'rh.connector-hold-readings/1',
              accountId: ACCOUNT_INT,
              asOf: new Date(fakeNowMs).toISOString(),
              from: u.searchParams.get('from'),
              to: u.searchParams.get('to'),
              connectors: connectorsPayload,
              holds: coreOpenHolds.filter((h) => h.inForce),
              releaseWindows: [],
              observations: coreObservations,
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

    await new Promise<void>((r) => mockCoreServer.listen(0, '127.0.0.1', r));
    coreBaseUrl = `http://127.0.0.1:${(mockCoreServer.address() as AddressInfo).port}`;

    await runMigrations(pool);
    await cleanupAccountRows();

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

    const apiRouter = createApiRouter({
      store,
      coreClient,
      evaluator,
      getAssertionKey: () => ASSERTION_KEY,
      now: () => fakeNowMs,
    });
    const appHandler = createAppHandler({
      apiHandler: async (req, res) => apiRouter(req, res),
    });
    pluginServer = http.createServer((req, res) => {
      void appHandler(req, res);
    });
    await new Promise<void>((r) => pluginServer.listen(0, '127.0.0.1', r));
    pluginBaseUrl = `http://127.0.0.1:${(pluginServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await cleanupAccountRows().catch(() => undefined);
    await new Promise<void>((r) => pluginServer?.close(() => r()));
    await new Promise<void>((r) => mockCoreServer?.close(() => r()));
    await pool?.end();
  });

  async function waitFor<T>(fn: () => T | Promise<T>, predicate: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
    const start = Date.now();
    let lastErr: unknown;
    while (Date.now() - start < timeoutMs) {
      try {
        const val = await fn();
        if (predicate(val)) return val;
      } catch (e) {
        lastErr = e;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw lastErr instanceof Error ? lastErr : new Error('Timed out waiting for condition');
  }

  it('serves 1.8.0 /health & browser modules and handles Automation daily token cap -> warning + SSRF webhook -> SVG chart in DOM', async () => {
    const healthRes = await fetch(`${pluginBaseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: 'ok', service: 'usage-limits', version: '1.8.0' });

    for (const modPath of [
      '/budgets/frontend/budgetsEditor.js',
      '/budgets/shared/burnChart.js',
      '/budgets/shared/templates.js',
      '/budgets/shared/webhookUrl.js',
    ]) {
      const r = await fetch(`${pluginBaseUrl}${modPath}`);
      expect(r.status).toBe(200);
    }

    const jwt = signJwt(ACCOUNT_INT);
    const api = makeLiveDomApi(pluginBaseUrl, jwt);

    // Enrol with explicit holdConnectorId (must be excluded by R2-N6 in API + UI)
    await api.saveEnrolment(SECRET_INT);

    // Verify SSRF DNS-rebinding rejection on dispatchBudgetWebhook
    const ssrfRes = await dispatchBudgetWebhook(
      'https://rebind.example.com/hook',
      {
        event: 'budget.warning',
        budgetId: 'b1',
        budgetName: 'Test',
        ownerKind: 'connector',
        warningKind: 'ahead_of_plan',
        since: new Date(fakeNowMs).toISOString(),
        summary: 'Test',
        usedPct: 70,
        expectedPct: 50,
      },
      { lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }] },
    );
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.ssrfBlocked).toBe(true);
    expect(ssrfRes.errorCode).toBe('WEBHOOK_SSRF_BLOCKED');

    // Mount real DOM workspace backed by live HTTP API + PG16
    const dom = new JSDOM('<!doctype html><html><body><section id="root"></section></body></html>');
    const container = dom.window.document.getElementById('root')!;
    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    // R2-N6: HOLD_CONN excluded from connector dropdown & group member picker
    const connOpts = [...container.querySelectorAll('select[name="connectorId"] option')].map(
      (o) => (o as HTMLOptionElement).value,
    );
    expect(connOpts).toContain(CONN_AUTO);
    expect(connOpts).not.toContain(HOLD_CONN);

    // Apply "Automation daily token cap" template via DOM button
    (container.querySelector('[data-testid="template-apply-automation-daily-token-cap"]') as HTMLButtonElement).click();
    expect((container.querySelector('[data-testid="measure-kind-select"]') as HTMLSelectElement).value).toBe('telemetry_tokens');
    expect((container.querySelector('[data-testid="token-kind-select"]') as HTMLSelectElement).value).toBe('total');
    expect((container.querySelector('[data-testid="allowance-amount-input"]') as HTMLInputElement).value).toBe('1000000');
    expect((container.querySelector('[data-testid="template-preview-note"]') as HTMLElement).textContent).toBe(
      "50% of the day's cap in 3 h",
    );

    // Choose CONN_AUTO, set anchorAt to 00:00Z of 2026-11-19, enter SSRF-blocked webhook first -> client rejects
    const connSelect = container.querySelector('select[name="connectorId"]') as HTMLSelectElement;
    connSelect.value = CONN_AUTO;
    connSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const anchorInput = container.querySelector('input[name="anchorAt"]') as HTMLInputElement;
    anchorInput.value = '2026-11-19T00:00';
    anchorInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const webhookInput = container.querySelector('input[name="webhookUrl"]') as HTMLInputElement;
    webhookInput.value = 'https://127.0.0.1/blocked';
    webhookInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(
      () => container.querySelector('.budgets-error')?.textContent ?? '',
      (t) => t.includes('loopback'),
    );
    expect((await store.listBudgets(ACCOUNT_INT)).length).toBe(0);

    // Now enter valid public HTTPS webhook URL & submit -> creates telemetry budget in PG16
    webhookInput.value = 'https://hooks.example.com/telemetry-warn';
    webhookInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(
      () => container.querySelector('[data-testid="budgets-list"]')?.textContent ?? '',
      (t) => t.includes('Automation daily token cap') && t.includes('0 tokens / 1,000,000 tokens'),
    );

    // Advance clock to 12:00 UTC (expected = 50%, warn line = 60%, block line = 75%)
    // Feed 650,000 tokens spread across 06:00Z + 07:00Z (so 3h burst = 0, total = 65% -> warning!)
    fakeNowMs = Date.parse('2026-11-19T12:00:00.000Z');
    coreHours = [
      {
        connectorId: CONN_AUTO,
        hour: '2026-11-19T06:00:00.000Z',
        events: 5,
        requests: 5,
        inputTokens: 250_000,
        outputTokens: 50_000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 300_000,
      },
      {
        connectorId: CONN_AUTO,
        hour: '2026-11-19T07:00:00.000Z',
        events: 5,
        requests: 5,
        inputTokens: 300_000,
        outputTokens: 50_000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
        totalTokens: 350_000,
      },
    ];
    webhookCalls.length = 0;

    const pass1 = await evaluator.runPass();
    expect(pass1.accounts[0].holdsSet).toBe(0);

    // Telemetry budget moved to 'warning', opened ahead_of_plan warning, and fired SSRF-safe webhook ONCE
    const [telBudget] = await store.listBudgets(ACCOUNT_INT);
    expect(telBudget.currentState).toBe('warning');
    expect(telBudget.lastUsedAmount).toBe(650_000);
    expect(telBudget.lastUsedPct).toBe(65);
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0].url).toBe('https://hooks.example.com/telemetry-warn');
    expect(webhookCalls[0].body).toMatchObject({
      event: 'budget.warning',
      budgetId: telBudget.id,
      budgetName: 'Automation daily token cap',
      ownerKind: 'connector',
      warningKind: 'ahead_of_plan',
      usedPct: 65,
      expectedPct: 50,
    });
    expect(JSON.stringify(webhookCalls[0].body)).not.toContain(SECRET_INT);

    // Re-running evaluator does not duplicate webhook for the same episode
    await evaluator.runPass();
    expect(webhookCalls).toHaveLength(1);

    // Reload DOM: verify unseen warning badge, warning text, telemetry readout, and SVG burn chart!
    await ctrl.reload();
    expect(container.querySelector('[data-testid="warnings-unseen-badge"]')?.textContent).toBe('1 unseen');
    expect(container.querySelector('[data-testid="warnings-panel"]')?.textContent).toContain('650,000 tokens / 1,000,000 tokens');
    expect(container.querySelector('[data-testid="budgets-list"]')?.textContent).toContain('650,000 tokens / 1,000,000 tokens (65%)');

    const cardSvg = container.querySelector('[data-testid="budgets-list"] svg[data-testid="budget-card-burn-chart"]') as SVGElement;
    expect(cardSvg).toBeTruthy();
    expect(cardSvg.getAttribute('role')).toBe('img');
    expect(cardSvg.querySelector('[data-series="plan"]')).toBeTruthy();
    expect(cardSvg.querySelector('[data-series="warn"]')).toBeTruthy();
    expect(cardSvg.querySelector('[data-series="block"]')).toBeTruthy();
    expect(cardSvg.querySelector('[data-series="used"]')).toBeTruthy();
    expect(cardSvg.querySelector('[data-series="used-marker"]')).toBeTruthy();
  });

  it('applies Rotated weekly free accounts template on whole_group budget and prepares multi-hold release without calling batch-clear', async () => {
    const jwt = signJwt(ACCOUNT_INT);
    const api = makeLiveDomApi(pluginBaseUrl, jwt);

    // Negative boundary: group budget cannot select telemetry_tokens
    const badGroupTel = await fetch(`${pluginBaseUrl}/api/budgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RelayHall-Assertion': jwt },
      body: JSON.stringify({
        name: 'Invalid group telemetry',
        ownerKind: 'group',
        groupId: '11111111-1111-4111-8111-111111111111',
        provider: 'custom',
        measureKind: 'telemetry_tokens',
        allowanceAmount: 1000,
        periodKind: 'daily',
      }),
    });
    expect(badGroupTel.status).toBe(400);
    expect(((await badGroupTel.json()) as { code: string }).code).toBe('BUDGET_INVALID_MEASURE');

    // Create whole_group connector group with CONN_G1 + CONN_G2
    const grpRes = await api.saveGroup!(
      {
        name: 'Rotated Free Pool',
        blockScope: 'whole_group',
        members: [
          { connectorId: CONN_G1, connectorLabel: 'Claude Free 1' },
          { connectorId: CONN_G2, connectorLabel: 'Claude Free 2' },
        ],
      },
      null,
    );
    const groupId = grpRes.group.id;

    // Mount DOM workspace, switch ownerKind -> group, apply "Rotated weekly free accounts" template
    const dom = new JSDOM('<!doctype html><html><body><section id="root"></section></body></html>');
    const container = dom.window.document.getElementById('root')!;
    const ctrl = mountBudgetsWorkspace(container, { api, defaultTimezone: 'UTC' });
    await ctrl.reload();

    const ownerSelect = container.querySelector('select[name="ownerKind"]') as HTMLSelectElement;
    ownerSelect.value = 'group';
    ownerSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const groupSelect = container.querySelector('select[name="groupId"]') as HTMLSelectElement;
    groupSelect.value = groupId;
    groupSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    // Apply "Rotated weekly free accounts" -> preserves ownerKind='group', sets 300% pace & provider_reset
    (container.querySelector('[data-testid="template-apply-rotated-weekly-free-accounts"]') as HTMLButtonElement).click();
    expect(ownerSelect.value).toBe('group');
    expect((container.querySelector('[data-testid="measure-kind-select"]') as HTMLSelectElement).value).toBe('provider_quota');
    expect((container.querySelector('select[name="periodKind"]') as HTMLSelectElement).value).toBe('provider_reset');
    expect((container.querySelector('input[name="pacePercent"]') as HTMLInputElement).value).toBe('300');
    expect((container.querySelector('[data-testid="template-preview-note"]') as HTMLElement).textContent).toBe(
      '300% of even pace → the weekly allowance lasts about 2.3 days',
    );
    expect(container.querySelector('svg[data-testid="budget-burn-chart"] [data-series="pool-projection"]')).toBeTruthy();

    // Submit the form to create the whole_group budget in PG16
    const form = container.querySelector('[data-testid="budget-editor-form"]') as HTMLFormElement;
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(
      () => container.querySelector('[data-testid="budgets-list"]')?.textContent ?? '',
      (t) => t.includes('Rotated weekly free accounts') && t.includes('whole_group'),
    );

    const groupBudget = (await store.listBudgets(ACCOUNT_INT)).find((b) => b.ownerKind === 'group')!;
    expect(groupBudget).toBeTruthy();
    expect(groupBudget.groupId).toBe(groupId);
    expect(groupBudget.pacePercent).toBe(300);

    // Feed burst observations on CONN_G1 (40% -> 95% inside 2h, > 14.3% 2-member burst limit)
    const resetFuture = new Date(fakeNowMs + 5 * 86_400_000).toISOString();
    coreObservations = [
      {
        connectorId: CONN_G1,
        provider: 'claude-code',
        providerAccountId: 'free-1',
        windowId: 'seven_day',
        used: 40,
        limit: 100,
        unit: 'percent',
        resetsAt: resetFuture,
        observedAt: new Date(fakeNowMs - 2 * 3_600_000).toISOString(),
      },
      {
        connectorId: CONN_G1,
        provider: 'claude-code',
        providerAccountId: 'free-1',
        windowId: 'seven_day',
        used: 95,
        limit: 100,
        unit: 'percent',
        resetsAt: resetFuture,
        observedAt: new Date(fakeNowMs - 60_000).toISOString(),
      },
      {
        connectorId: CONN_G2,
        provider: 'claude-code',
        providerAccountId: 'free-2',
        windowId: 'seven_day',
        used: 10,
        limit: 100,
        unit: 'percent',
        resetsAt: resetFuture,
        observedAt: new Date(fakeNowMs - 60_000).toISOString(),
      },
    ];

    coreCalls.length = 0;
    const passGroup = await evaluator.runPass();
    expect(passGroup.accounts[0].holdsSet).toBe(2);
    expect(coreOpenHolds.filter((h) => h.inForce)).toHaveLength(2);

    const updatedGroupBudget = (await store.getBudget(ACCOUNT_INT, groupBudget.id))!;
    expect(updatedGroupBudget.currentState).toBe('blocked');
    expect(updatedGroupBudget.memberHolds).toHaveLength(2);

    // Reload DOM and click "Prepare Core release (+10%)" on the held group budget card
    await ctrl.reload();
    const card = container.querySelector(`[data-budget-id="${groupBudget.id}"]`) as HTMLElement;
    expect(card).toBeTruthy();
    const relBtn = card.querySelector('[data-testid="prepare-release-btn"]') as HTMLButtonElement;
    expect(relBtn).toBeTruthy();

    coreCalls.length = 0;
    relBtn.click();

    await waitFor(
      () => container.querySelector('[data-testid="prepared-release-panel"]') as HTMLElement,
      (el) => el && !el.hidden && (el.textContent ?? '').includes('connector.hold.release'),
    );

    // Verify plugin NEVER called /connector-holds/batch-clear, holds remain in force, and BOTH hold descriptors rendered!
    expect(coreCalls.filter((c) => c.path === '/connector-holds/batch-clear')).toHaveLength(0);
    expect(coreOpenHolds.filter((h) => h.inForce)).toHaveLength(2);

    const panelText = container.querySelector('[data-testid="prepared-release-panel"]')!.textContent ?? '';
    for (const h of coreOpenHolds.filter((x) => x.inForce)) {
      expect(panelText).toContain(`POST /api/connector-holds/${h.id}/release`);
    }
    const overrides = await store.listOverrides(ACCOUNT_INT, groupBudget.id);
    expect(overrides).toHaveLength(1);
    expect(overrides[0].overrideKind).toBe('release_request');
    expect(overrides[0].extraPct).toBe(10);
  });
});
