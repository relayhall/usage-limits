/**
 * Usage Limits 1.8.0: the Antigravity provider under owner ruling E978 item 1
 * (TQ1 = unsupported: the E456 ceiling stays, no unsigned-binary exception).
 *
 * The claim proved here: an Antigravity account is LISTED, and its empty quota
 * reads "Unsupported" / "Quota not available", never an error, never a zero
 * and never a bar, on the collector, the view model and the rendered page.
 * The Overview tab's rollups and budgets strip say "not available" in words
 * when they have nothing, and show what RelayHall sent when they do.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { collect, registrations, snapshot } from '../collectors/adapters.mjs';
import { PROVIDERS, presentAccounts, validSnapshot } from '../public/model.mjs';
import { ABSENT, BADGE, PROVIDER_NOTES, UNAVAILABLE, accountRow, sidebarRow } from '../public/view.mjs';
import { BUDGETS_ABSENT, ROLLUP_ABSENT, budgetsSummary, rollupView } from '../public/overview.mjs';

const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const discoveredAt = '2026-11-24T08:00:00Z';
const reg = { registrationId: 'agy-one', provider: 'antigravity', providerAccountId: 'agy-acct-1', sourceProduct: 'antigravity', label: 'Antigravity · main', discoveredAt };
const NOW = Date.parse('2026-11-24T09:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const digit = /\d/;

test('Antigravity is a known provider, expected by default, with exactly the two capabilities (C7)', () => {
  assert.equal(PROVIDERS.antigravity, 'Antigravity');
  const providers = manifest.ui.settings_schema.find((s) => s.key === 'expected-providers');
  assert.ok(providers.options.some((o) => o.value === 'antigravity' && o.label === 'Antigravity'));
  assert.ok(providers.default.includes('antigravity'));
  assert.deepEqual(manifest.relayhall.capabilities, ['usage.quotas', 'telemetry.sessions']);
});

test('collector: an Antigravity registration is accepted and is ALWAYS unsupported, no window, no errorCode', () => {
  assert.equal(registrations({ schemaVersion: 'rh.quota-registrations/1', accounts: [reg] })[0].provider, 'antigravity');
  const config = { schemaVersion: 'rh.quota-registrations/1', accounts: [reg] };
  const shapes = [
    collect(config, [])[0].snapshot,
    // Whatever an observation carries, nothing of it is read: no windows, no secret, no number.
    snapshot(reg, { registrationId: 'agy-one', ok: true, observedAt: '2026-11-24T08:30:00Z', checkedAt: '2026-11-24T08:30:00Z',
      data: { quota_info: { remaining_fraction: 0.25, reset_time: '2026-11-25T00:00:00Z' }, rate_limits: { five_hour: { used_percentage: 75 } }, csrf: 'must-not-leak' } }),
    // A failed attempt is not an error state either: the provider is simply unsupported.
    snapshot(reg, { registrationId: 'agy-one', ok: false, checkedAt: '2026-11-24T08:45:00Z' }),
    // A prior "reported" receipt is never carried forward for Antigravity.
    snapshot(reg, { registrationId: 'agy-one', ok: false, checkedAt: '2026-11-24T08:45:00Z' },
      { provider: 'antigravity', providerAccountId: 'agy-acct-1', sourceProduct: 'antigravity', observedAt: '2026-11-24T08:10:00Z', status: 'reported',
        windows: [{ id: 'w', label: 'Weekly', unit: 'percent', used: 10, limit: 100 }] }),
  ];
  for (const s of shapes) {
    assert.equal(s.status, 'unsupported');
    assert.deepEqual(s.windows, []);
    assert.equal(s.errorCode, undefined, 'unsupported is not a failure');
    assert.ok(!JSON.stringify(s).includes('must-not-leak'));
    assert.ok(!JSON.stringify(s).includes('remaining_fraction'));
    // Core stamps the reporting Connector; with it, the snapshot is one the bridge accepts.
    assert.ok(validSnapshot({ ...s, connectorId: 'c-agy' }), 'a valid rh.usage-quota/1 snapshot: ' + JSON.stringify(s));
  }
});

const bridge = (accounts, extra = {}) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(NOW),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts },
  ...extra,
});
const agyAccount = { schemaVersion: 'rh.usage-quota/1', connectorId: 'c-agy', sourceProduct: 'antigravity', provider: 'antigravity',
  providerAccountId: 'agy-acct-1', label: 'Antigravity · main', observedAt: iso(NOW - 60_000), status: 'unsupported', windows: [] };

test('view: the Antigravity row says Unsupported in words, with no bar, no meter, no digit and no failure badge', () => {
  const [account] = presentAccounts(bridge([agyAccount]), NOW);
  const row = accountRow(account);
  assert.equal(row.state, 'unsupported');
  assert.equal(row.badge, BADGE.unsupported);
  assert.equal(row.providerLabel, 'Antigravity');
  assert.equal(row.bar, null);
  assert.equal(row.quota, null);
  assert.equal(row.fact, ABSENT.unsupported);
  assert.doesNotMatch(row.fact, digit);
  const side = sidebarRow(account, NOW);
  assert.equal(side.meter, null);
  assert.equal(side.headText, null, 'no "N% left" for a quota nobody read');
  assert.equal(side.badgeText, 'Unsupported');
  assert.notEqual(side.badgeText, 'Refresh failed');
  for (const words of [UNAVAILABLE, PROVIDER_NOTES.antigravity]) {
    assert.doesNotMatch(words, digit);
  }
  assert.match(UNAVAILABLE, /not available/);
  assert.match(UNAVAILABLE, /not an error/);
  assert.match(UNAVAILABLE, /not zero/);
});

const stats = {
  schemaVersion: 'rh.plugin.telemetry-stats/1', observedAt: iso(NOW), windowDays: 7,
  totals: { events: 40, sessions: 3, sources: 2, errors: 0, requests: 38, inputTokens: 1200, outputTokens: 300, cachedReadTokens: 9000,
    reasoningTokens: 0, toolTokens: 0, totalTokens: 1500, allTokens: 10500, allTokensUnknownConvention: 0, shortSessions: 0, shortSessionEvents: 0 },
  modelMix: [{ provider: 'google', model: 'gemini-4-argon-high', events: 30, inputTokens: 1000, outputTokens: 250, totalTokens: 1250, allTokens: 10250, allTokensUnknownConvention: 0 }],
  effortMix: [{ effort: null, sessions: 3 }],
  cost: [],
  byConnectorProductModel: [{ connectorId: 'c-agy', sourceProduct: 'antigravity', provider: 'google', model: 'gemini-4-argon-high', efforts: [],
    sessions: 2, events: 30, requests: 30, inputTokens: 1000, outputTokens: 250, cachedReadTokens: 9000, cachedWriteTokens: 0, reasoningTokens: 0,
    toolTokens: 0, allTokens: 10250, allTokensUnknownConvention: 0, totalTokens: 1250, durationMs: 3_720_000 }],
  byAgent: [], breakdownTruncated: false,
  adapterHealth: [{ connectorId: 'c-agy-0000-1111', status: 'healthy', reasonCodes: [] }],
};

test('overview: absent or unreadable rollups are a sentence without a digit, never zeros', () => {
  const absent = rollupView(bridge([]));
  assert.deepEqual(absent, { state: 'absent', text: ROLLUP_ABSENT.absent });
  const invalid = rollupView(bridge([], { telemetryStats: { ...stats, totals: { ...stats.totals, allTokens: -5 } } }));
  assert.equal(invalid.state, 'invalid');
  for (const t of [...Object.values(ROLLUP_ABSENT), ...Object.values(BUDGETS_ABSENT)]) assert.doesNotMatch(t, digit);
  assert.equal(budgetsSummary(null), BUDGETS_ABSENT.unavailable);
  assert.equal(budgetsSummary({ budgets: 'x' }), BUDGETS_ABSENT.unavailable);
});

test('overview: the rollups show what RelayHall sent, Antigravity included, All tokens and duration', () => {
  const view = rollupView(bridge([], { telemetryStats: stats }));
  assert.equal(view.state, 'ok');
  const totals = Object.fromEntries(view.totals);
  assert.equal(totals['All tokens'], new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(10500));
  assert.equal(totals['Duration (summed)'], '1h 2m');
  assert.deepEqual(view.products.map((p) => [p.label, p.models, p.allTokens]), [['Antigravity', ['gemini-4-argon-high'], 10250]]);
  assert.deepEqual(view.efforts, ['not stated: 3 sessions']);
  assert.deepEqual(view.health, [], 'a healthy reporter adds no line');
  assert.equal(budgetsSummary({ budgets: [
    { enabled: true, currentState: 'warning' }, { enabled: true, currentState: 'on_plan' }, { enabled: false, currentState: 'blocked' },
  ] }), 'Budgets: 2 active · 1 on plan · 1 warning.');
  assert.equal(budgetsSummary({ budgets: [] }), 'Budgets: none active.');
});

/* --------------------------------------------------------------- DOM ---
 * The full page itself, rendered by ui.mjs in jsdom from a bridge message, the
 * way the host delivers it. The Antigravity card must read Unsupported and
 * "Quota not available", with no <progress>, no window row and no
 * "Last refresh failed" notice.
 */
async function renderPage(payload, budgetsAnswer) {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/api/plugins/usage-limits/', pretendToBeVisual: true });
  const w = dom.window;
  const timers = [];
  const saved = {};
  const globals = {
    window: w, document: w.document, location: w.location, localStorage: w.localStorage, navigator: w.navigator,
    MutationObserver: w.MutationObserver, HTMLElement: w.HTMLElement,
    setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {},
    fetch: async (url) => ({ ok: String(url).endsWith('/api/budgets') && budgetsAnswer !== null, json: async () => budgetsAnswer }),
  };
  for (const [k, v] of Object.entries(globals)) { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); }
  try {
    await import('../public/ui.mjs?dom=' + Math.random());
    w.dispatchEvent(new w.MessageEvent('message', {
      origin: w.location.origin, source: w,
      data: { type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits', payload },
    }));
    await new Promise((r) => setTimeout(r, 20));
    return w.document;
  } finally {
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
}

test('DOM: the Antigravity card renders Unsupported / Quota not available, not an error and not a zero', async () => {
  const live = new Date().toISOString();
  const doc = await renderPage(bridge([{ ...agyAccount, observedAt: live }], { observedAt: live }), { budgets: [] });
  const card = doc.querySelector('article[data-state="unsupported"]');
  assert.ok(card, 'the Antigravity account is listed');
  assert.equal(card.closest('section').querySelector('h2').textContent, 'Antigravity');
  assert.equal(card.querySelector('.state').textContent, 'Unsupported');
  const notices = [...card.querySelectorAll('.notice')].map((n) => n.textContent);
  assert.deepEqual(notices, [ABSENT.unsupported, UNAVAILABLE, PROVIDER_NOTES.antigravity]);
  assert.equal(card.querySelector('progress'), null, 'no bar');
  assert.equal(card.querySelector('.window'), null, 'no window row');
  assert.ok(!card.textContent.includes('Last refresh failed'));
  assert.ok(!/\b0\s*%|0 \/ 100/.test(card.textContent), 'no zero quota anywhere on the card');
  assert.equal(doc.getElementById('tab-quotas').textContent, 'Overview & Quotas');
  assert.equal(doc.getElementById('rollups').dataset.state, 'absent');
  assert.equal(doc.getElementById('rollups').textContent, ROLLUP_ABSENT.absent);
  assert.equal(doc.getElementById('budgets-summary').textContent, 'Budgets: none active.');
});

test('DOM: with telemetryStats the Overview draws the rollups, Antigravity row included', async () => {
  const live = new Date().toISOString();
  const doc = await renderPage(bridge([{ ...agyAccount, observedAt: live }], { telemetryStats: stats, observedAt: live }), null);
  const rollups = doc.getElementById('rollups');
  assert.equal(rollups.dataset.state, 'ok');
  const cells = [...rollups.querySelectorAll('table.rollup-table tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
  assert.equal(cells[0][0], 'Antigravity');
  assert.equal(cells[0][1], 'gemini-4-argon-high');
  assert.equal(cells[0][5], '1h 2m');
  assert.equal(doc.getElementById('budgets-summary').textContent, BUDGETS_ABSENT.unavailable);
});
