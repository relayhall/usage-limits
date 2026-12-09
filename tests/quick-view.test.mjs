/**
 * The sidebar quick view (1.3.0).
 *
 *  - UNFOLDED (the default: the USAGE LIMITS block is open) it lists EVERY
 *    reported account: no "+N more" and no cap; "Show fewer" folds it;
 *  - FOLDED (only a viewer's own stored choice) it draws the
 *    `sidebar-accounts` setting's number of accounts and counts the rest as
 *    "+N more"; that line is the control that unfolds it again;
 *  - a row's full account name is on the row for hover (title) and for focus
 *    (an accessible name on a focusable row);
 *  - a reported or stale row shows the window CLOSEST to its limit, not always
 *    the first one, and counts the others in "(+N)". Not-reporting and
 *    unsupported rows are unchanged.
 *
 * The rendered DOM (focus, ellipsis, scrolling, axe) is gated in a real browser
 * by tests/browser-gates.mjs. The view module is imported per test, so a run
 * against code without these behaviours reports each one rather than one
 * import error.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const view = () => import('../public/view.mjs');
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-10-20T22:00:00.000Z');
const iso = (t) => new Date(t).toISOString();
const fiveHour = (used) => ({ id: 'five_hour', label: '5 hours', unit: 'percent', used, limit: 100 });
const sevenDay = (used) => ({ id: 'seven_day', label: 'Weekly', unit: 'percent', used, limit: 100 });
/* Invented labels only: "Claude · <name>" is the display text the collector config sets (E409). */
const account = (id, extra = {}) => ({
  schemaVersion: 'rh.usage-quota/1', connectorId: 'c-' + id, sourceProduct: 'claude-code', provider: 'claude-code',
  providerAccountId: id, label: 'Claude · ' + id, observedAt: iso(NOW - 60_000), status: 'reported',
  windows: [fiveHour(7)], ...extra,
});
const bridge = (accounts, settings, truncated = false) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(NOW),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated, accounts },
  ...(settings === undefined ? {} : { settings }),
});
const withRows = (n) => ({ values: { 'sidebar-accounts': n, 'expected-providers': ['claude-code'] }, sources: {} });
const five = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((id) => account(id));
const rowOf = async (acct) => (await view()).compactView(bridge([acct]), false, NOW).rows[0];

test('unfolded, the quick view lists every reported account: five accounts, five rows, no "+N more"', async () => {
  const { compactView, quickView } = await view();
  for (const settings of [undefined, withRows(1), withRows(3)]) {
    const v = compactView(bridge(five, settings), false, NOW, true);
    assert.equal(v.rows.length, 5, 'unfolded must draw every account');
    assert.equal(v.more, 0);
    assert.equal(v.moreText, null, 'unfolded must not say "+N more"');
    for (const q of [quickView(bridge(five, settings), false, NOW, true), quickView(bridge(five, settings), false, NOW)]) {
      assert.equal(q.rows.length, 5);
      assert.ok(![q.toggle?.text, q.note].some((t) => /^\+\d+ more/.test(t ?? '')), 'no "+N more" anywhere when unfolded');
    }
  }
  // No cap at all: the bridge's own bound (200) is the only one.
  const many = Array.from({ length: 40 }, (_, i) => account('n' + i));
  assert.equal(compactView(bridge(many), false, NOW, true).rows.length, 40);
  assert.equal(quickView(bridge(many, withRows(1)), false, NOW).rows.length, 40, 'the default draws every account');
});

test('unfolded is the default; only a stored choice of the viewer folds it, and folded honours sidebar-accounts', async () => {
  const { compactView, quickView, startsUnfolded, FOLD_STORAGE } = await view();
  // A viewer with no stored choice (or no storage at all) sees every account.
  const open = quickView(bridge(five), false, NOW);
  assert.deepEqual([open.rows.length, open.more, open.note], [5, 0, null], 'every account by default');
  assert.deepEqual(open.toggle, { expanded: true, text: 'Show fewer' }, 'the optional fold is offered');
  assert.equal(typeof FOLD_STORAGE?.key, 'string');
  assert.equal(startsUnfolded(null), true, 'no stored choice: unfolded');
  assert.equal(startsUnfolded(undefined), true, 'no storage: unfolded');
  assert.equal(startsUnfolded('anything else'), true);
  assert.equal(startsUnfolded(FOLD_STORAGE.folded), false, 'a stored fold keeps it folded');
  // Folded, the setting decides how many rows it draws.
  let v = compactView(bridge(five), false, NOW, false);
  assert.deepEqual([v.rows.length, v.more, v.moreText], [3, 2, '+2 more'], 'folded at the default (3)');
  v = compactView(bridge(five, withRows(1)), false, NOW, false);
  assert.deepEqual([v.rows.length, v.more, v.moreText], [1, 4, '+4 more'], 'folded at the lower bound (1)');
  const q = quickView(bridge(five, withRows(2)), false, NOW, false);
  assert.equal(q.rows.length, 2);
  assert.deepEqual(q.toggle, { expanded: false, text: '+3 more' }, 'the "+N more" line is the control that unfolds');
  assert.equal(q.note, null);
});

test('the fold control exists only when there is something to unfold, and it folds back', async () => {
  const { quickView } = await view();
  const two = five.slice(0, 2);
  for (const unfolded of [false, true]) {
    const q = quickView(bridge(two), false, NOW, unfolded);
    assert.equal(q.rows.length, 2);
    assert.equal(q.toggle, null, 'nothing withheld, nothing to unfold');
  }
  const open = quickView(bridge(five), false, NOW, true);
  assert.deepEqual(open.toggle, { expanded: true, text: 'Show fewer' });
  // A bounded snapshot still says so, folded (inside the control) and unfolded (as a note).
  const foldedTruncated = quickView(bridge(five, undefined, true), false, NOW, false);
  assert.equal(foldedTruncated.toggle.text, '+2 more (more exist)');
  const openTruncated = quickView(bridge(five, undefined, true), false, NOW, true);
  assert.equal(openTruncated.note, 'More accounts than shown');
  // Offline draws nothing and offers nothing to unfold.
  const offline = quickView(bridge(five), true, NOW, true);
  assert.deepEqual([offline.rows.length, offline.toggle], [0, null]);
});

test('the settings help says the widget lists every account and the setting governs the optional fold only', () => {
  const rows = manifest.ui.settings_schema.find((s) => s.key === 'sidebar-accounts');
  assert.match(rows.help, /widget lists every account/i, 'the help must say every account is listed by default');
  assert.match(rows.help, /Show fewer/, 'the help must name the optional fold');
  assert.match(rows.help, /folded/i, 'the help must say the setting applies to the folded view');
  assert.ok(rows.help.length <= 400);
  assert.deepEqual([rows.min, rows.max, rows.default], [1, 3, 3]);
});

test('a long account name: the row carries the full name for hover and for focus', async () => {
  const { accountName, compactView } = await view();
  const long = 'Claude · ' + 'a-very-long-account-name-'.repeat(6);
  const row = (await view()).compactView(bridge([account('long', { label: long })]), false, NOW).rows[0];
  assert.equal(accountName(row), 'Claude Code · ' + long, 'the full name, untruncated, with its provider');
  // Pooled entries keep naming their sources there too.
  const pooled = compactView(bridge([account('p'), account('p', { connectorId: 'c-second' })]), false, NOW).rows[0];
  assert.equal(accountName(pooled), 'Claude Code · Claude · p · sources: claude-code 1, claude-code 2');
});

test('a reported row shows the window closest to its limit: 7 % five_hour and 99 % seven_day shows seven_day (+1)', async () => {
  for (const windows of [[fiveHour(7), sevenDay(99)], [sevenDay(99), fiveHour(7)]]) {
    const r = await rowOf(account('a', { windows }));
    assert.equal(r.quota.label, 'Weekly');
    assert.equal(r.factLabel, 'Weekly (+1)');
    assert.equal(r.factValue, '99 / 100 percent used');
    assert.equal(r.bar.percent, 99);
  }
  // The ratio, not the raw number: 40 of 50 requests (80 %) beats 60 of 100 percent.
  const r = await rowOf(account('b', { windows: [fiveHour(60), { id: 'daily', label: 'Daily', unit: 'requests', used: 40, limit: 50 }] }));
  assert.equal(r.factLabel, 'Daily (+1)');
});

test('ties go to the shorter window, whatever order the reporter sent them in', async () => {
  for (const windows of [[fiveHour(50), sevenDay(50)], [sevenDay(50), fiveHour(50)]]) {
    assert.equal((await rowOf(account('t', { windows }))).factLabel, '5 hours (+1)');
  }
  // OpenAI labels carry their span in minutes or as "Weekly".
  const weekly = { id: 'b-secondary', label: 'codex · Weekly', unit: 'percent', used: 20, limit: 100 };
  const short = { id: 'b-primary', label: 'codex · 300 minutes', unit: 'percent', used: 20, limit: 100 };
  assert.equal((await rowOf(account('o', { provider: 'openai', sourceProduct: 'openai-codex', windows: [weekly, short] }))).factLabel, 'codex · 300 minutes (+1)');
  const { windowSpanMinutes } = await view();
  assert.deepEqual(
    [fiveHour(0), sevenDay(0), { id: 'seven_day_opus', label: 'Weekly · Opus' }, short, weekly, { id: 'd', label: 'Daily' }, { id: 'spend_limit', label: 'Gateway spend limit' }].map(windowSpanMinutes),
    [300, 10080, 10080, 300, 10080, 1440, Infinity]);
});

test('a window without a limit never wins over one with a limit', async () => {
  const { closestWindow } = await view();
  const limited = fiveHour(1);
  for (const limitless of [
    { id: 'x', label: 'Mystery', unit: 'credits', used: 5 },
    { id: 'x', label: 'Mystery', unit: 'credits', used: 5, limit: 0 },
    { id: 'x', label: 'Mystery', unit: 'credits', used: 5, limit: Number.NaN },
  ]) {
    assert.equal(closestWindow([limitless, limited]), limited);
    assert.equal(closestWindow([limited, limitless]), limited);
  }
  // The has-limit rank on its own: a limited window at used 0 whose span is
  // unknown (so ratio and span cannot decide) still wins over a limitless one
  // listed before it, whatever span the limitless one has.
  const idle = { id: 'credits', label: 'Gateway spend limit', unit: 'credits', used: 0, limit: 50 };
  for (const limitless of [
    { id: 'x', label: 'Mystery', unit: 'credits', used: 5 },
    { id: 'five_hour', label: '5 hours', unit: 'percent', used: 5 },
  ]) {
    assert.equal(closestWindow([limitless, idle]), idle);
    assert.equal(closestWindow([idle, limitless]), idle);
  }
  // Only limitless windows: the first one, as before.
  const a = { id: 'a', label: 'A', used: 1 }, b = { id: 'b', label: 'B', used: 9 };
  assert.equal(closestWindow([a, b]), a);
  assert.equal(closestWindow([]), undefined);
});

test('a window past its reset holds a last-known value, so it never wins over a current one', async () => {
  const due = { ...sevenDay(99), resetsAt: iso(NOW - 1_000) };
  const current = { ...fiveHour(7), resetsAt: iso(NOW + 3_600_000) };
  for (const windows of [[due, current], [current, due]]) {
    const r = await rowOf(account('r', { windows }));
    assert.deepEqual([r.state, r.factLabel, r.bar?.percent], ['reported', '5 hours (+1)', 7]);
  }
  // Every window past its reset: the closest of them, awaiting a fresh observation.
  const r = await rowOf(account('r', { windows: [{ ...current, resetsAt: iso(NOW - 1_000) }, due] }));
  assert.deepEqual([r.state, r.factLabel, r.bar], ['awaiting', 'Last known: Weekly (+1)', null]);
});

test('a stale row shows its last-known window closest to its limit; not-reported and unsupported rows are unchanged', async () => {
  for (const windows of [[fiveHour(7), sevenDay(99)], [sevenDay(99), fiveHour(7)]]) {
    const stale = await rowOf(account('s', { observedAt: iso(NOW - 3_600_000), windows }));
    assert.equal(stale.state, 'stale');
    assert.equal(stale.factLabel, 'Last known: Weekly (+1)');
    assert.equal(stale.factValue, '99 / 100 percent used');
    assert.deepEqual(stale.bar, { percent: 99, stale: true }, 'a stale reading draws its last known bar, marked stale (E445(1))');
  }
  const tie = await rowOf(account('s', { observedAt: iso(NOW - 3_600_000), windows: [sevenDay(50), fiveHour(50)] }));
  assert.equal(tie.factLabel, 'Last known: 5 hours (+1)');
  const quiet = await rowOf(account('q', { status: 'not-reported', windows: [] }));
  assert.deepEqual([quiet.state, quiet.quota, quiet.factValue], ['not-reported', null, null]);
  const unsupported = await rowOf(account('u', { provider: 'github-copilot', status: 'unsupported', windows: [] }));
  assert.deepEqual([unsupported.state, unsupported.quota], ['unsupported', null]);
});
