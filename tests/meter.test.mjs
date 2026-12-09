/**
 * Usage Limits v2 (1.4.0, owner ruling E445): the sidebar meter.
 *
 *  (1) DEFECT. A stale row still draws its bar from the last known value,
 *      marked stale. This is a different case from E405: a window whose reset
 *      time has passed draws no current bar until a new observation, stale or
 *      not.
 *  (2) Each bar shows what is LEFT and drains towards zero ("N% left"). The
 *      tone follows the level (calm above 30 % left, warn at 30 % left and
 *      below, critical at 10 % left and below) and the pace (the share of the
 *      window used against the share of it elapsed, with a 10-point band:
 *      under pace greener, over pace warmer); the level always wins near
 *      empty. Under the bar: a reset countdown and a pace pointer at the
 *      elapsed share, omitted when the window length or reset is unknown.
 *  (3) GROUPING, a plugin setting (default off): one sidebar row per provider
 *      showing its TIGHTEST account (least left, with its own pace and reset),
 *      never a sum.
 *
 * The rendered DOM (bar width, tone, pointer position, no inner scroll bar,
 * grow, fold, axe, contrast) is gated in a real browser by
 * tests/browser-gates.mjs. The view module is imported per test, so a run
 * against code without these behaviours reports each one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const view = () => import('../public/view.mjs');
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-10-23T12:00:00.000Z');
const M = 60_000, H = 60 * M, D = 24 * H;
const iso = (t) => new Date(t).toISOString();
const fiveHour = (used, resetIn = 2.5 * H) => ({ id: 'five_hour', label: '5 hours', unit: 'percent', used, limit: 100, resetsAt: iso(NOW + resetIn) });
const weekly = (used, resetIn = 3.5 * D) => ({ id: 'seven_day', label: 'Weekly', unit: 'percent', used, limit: 100, resetsAt: iso(NOW + resetIn) });
const noReset = (w) => { const { resetsAt, ...rest } = w; return rest; };
/* Invented labels only. */
const account = (provider, id, windows, extra = {}) => ({
  schemaVersion: 'rh.usage-quota/1', connectorId: 'c-' + id, sourceProduct: provider === 'openai' ? 'openai-codex' : 'claude-code',
  provider, providerAccountId: id, label: 'Account ' + id, observedAt: iso(NOW - M), status: 'reported', windows, ...extra,
});
const STALE = { observedAt: iso(NOW - H) };
const bridge = (accounts, values) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(NOW),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts },
  ...(values ? { settings: { values, sources: {} } } : {}),
});
const GROUPED = { 'sidebar-accounts': 3, 'expected-providers': ['openai', 'github-copilot', 'claude-code'], 'sidebar-grouping': true };
const quick = async (accounts, values, at = NOW, unfolded = true) => (await view()).quickView(bridge(accounts, values), false, at, unfolded);

/* ------------------------------------------------------------ (1) defect -- */

test('E445(1): a stale row inside its window still draws its bar from the last known value, marked stale', async () => {
  const { compactView, windowRow } = await view();
  const { presentAccounts } = await import('../public/model.mjs');
  // The owner's screenshot: a stale Codex row, "Last known: ... 7 / 100 percent used", and no bar.
  const codex = account('openai', 'codex', [{ id: 'b-secondary', label: 'codex · Weekly', unit: 'percent', used: 7, limit: 100, resetsAt: iso(NOW + 3 * D) }], STALE);
  const row = compactView(bridge([codex]), false, NOW).rows[0];
  assert.equal(row.state, 'stale');
  assert.equal(row.factLabel, 'Last known: codex · Weekly', 'the line still says the value is not current');
  assert.deepEqual(row.bar, { percent: 7, stale: true }, 'a stale row draws its last known bar, marked stale');
  const presented = presentAccounts(bridge([codex]), NOW)[0];
  assert.deepEqual(windowRow(presented, presented.windows[0]).bar, { percent: 7, stale: true }, 'the full page too');
  const q = (await quick([codex])).rows[0];
  assert.equal(q.meter.stale, true);
  assert.equal(q.meter.leftText, '93% left');
  assert.equal(q.meter.fill, 93);
  assert.match(q.subText, /^Last known: codex · Weekly · resets in 3d 0h$/);
  assert.match(q.description, /last known/i, 'the accessible description says the bar is a last known value');
  // A current reading carries no stale mark.
  const current = compactView(bridge([{ ...codex, observedAt: iso(NOW - M) }]), false, NOW).rows[0];
  assert.deepEqual(current.bar, { percent: 7 });
});

test('E405 is a different case: a window past its reset draws no current bar until a new observation, stale or not', async () => {
  const { compactView, windowRow } = await view();
  const { presentAccounts } = await import('../public/model.mjs');
  const due = weekly(39, -M);
  // Reported, reset passed: awaiting a fresh observation, no bar, no meter.
  const awaiting = account('claude-code', 'a', [due]);
  const a = compactView(bridge([awaiting]), false, NOW).rows[0];
  assert.deepEqual([a.state, a.bar], ['awaiting', null]);
  const qa = (await quick([awaiting])).rows[0];
  assert.equal(qa.meter, null);
  assert.match(qa.subText, /reset time reached/);
  assert.equal(qa.subValue, '39 / 100 percent used', 'the last known value stays readable as text');
  // Stale AND past its reset: still no bar (stale keeps precedence for the state word).
  const staleDue = account('claude-code', 's', [due], STALE);
  const s = compactView(bridge([staleDue]), false, NOW).rows[0];
  assert.deepEqual([s.state, s.bar], ['stale', null]);
  assert.equal((await quick([staleDue])).rows[0].meter, null);
  // Stale with one window past its reset and one inside: the window inside draws, marked stale.
  const mixed = account('claude-code', 'm', [due, fiveHour(40)], STALE);
  const m = compactView(bridge([mixed]), false, NOW).rows[0];
  assert.deepEqual(m.bar, { percent: 40, stale: true });
  const p = presentAccounts(bridge([mixed]), NOW)[0];
  assert.deepEqual(p.windows.map((w) => windowRow(p, w).bar), [null, { percent: 40, stale: true }]);
});

/* -------------------------------------------------- (2) left, tone, pace -- */

test('each bar shows what is LEFT and drains towards zero', async () => {
  const { percentLeft, leftText } = await view();
  const cases = [
    [fiveHour(7), 93, '93% left'],
    [fiveHour(0), 100, '100% left'],
    [fiveHour(70), 30, '30% left'],
    [fiveHour(99.5), 0.5, '< 1% left'],
    [fiveHour(100), 0, '0% left'],
    [{ id: 'd', label: 'Daily', unit: 'requests', used: 40, limit: 50 }, 20, '20% left'],
    [{ id: 'd', label: 'Daily', unit: 'credits', used: 500, limit: 100 }, 0, '0% left'],
  ];
  for (const [w, left, text] of cases) {
    assert.equal(percentLeft(w), left, JSON.stringify(w));
    assert.equal(leftText(percentLeft(w)), text);
  }
  assert.equal(percentLeft({ id: 'x', label: 'Mystery', unit: 'credits', used: 5 }), null, 'no limit, no share left');
  // In the quick view the fill is the share left, so the bar EMPTIES as usage grows.
  const rows = (await quick([account('claude-code', 'a', [fiveHour(7)]), account('claude-code', 'b', [fiveHour(93)])])).rows;
  assert.deepEqual(rows.map((r) => [r.meter.fill, r.meter.leftText, r.bar.percent]), [[93, '93% left', 7], [7, '7% left', 93]]);
});

test('"N% left" rounds DOWN, so it never claims more than is left (E458 review: used 7.4 is 92% left)', async () => {
  const { percentLeft, leftText } = await view();
  // 92.6 % is left: the text says 92, never 93, while the bar still draws the exact 92.6.
  const w = fiveHour(7.4);
  assert.equal(percentLeft(w), 92.6);
  assert.equal(leftText(percentLeft(w)), '92% left');
  for (const [used, text] of [[7.01, '92% left'], [7.99, '92% left'], [0.4, '99% left'], [29.9, '70% left'], [69.9, '30% left'], [99.4, '< 1% left']]) {
    assert.equal(leftText(percentLeft(fiveHour(used))), text, `used ${used}`);
  }
  const row = (await quick([account('claude-code', 'a', [w])])).rows[0];
  assert.deepEqual([row.meter.leftText, row.headText, row.meter.fill], ['92% left', '92% left', 92.6]);
});

test('tone thresholds: calm above 30% left, warn at 30% and below, critical at 10% and below; the level beats the pace', async () => {
  const { toneOf, LEFT } = await view();
  assert.deepEqual(LEFT, { warn: 30, critical: 10 });
  for (const [left, pace, tone] of [
    [100, null, 'calm'], [31, null, 'calm'], [30, null, 'warn'], [11, null, 'warn'], [10, null, 'critical'], [0, null, 'critical'],
    [31, 'under', 'good'], [31, 'on', 'calm'], [31, 'over', 'warn'], [100, 'under', 'good'], [50, 'over', 'warn'],
    [30, 'under', 'warn'], [25, 'over', 'warn'], [10, 'under', 'critical'], [5, 'over', 'critical'],
  ]) assert.equal(toneOf(left, pace), tone, `${left}% left, pace ${pace}`);
  // The same through real windows with no reset time (so no pace).
  const rows = (await quick(['69', '70', '89', '90'].map((u) => account('claude-code', 'u' + u, [noReset(fiveHour(Number(u)))])))).rows;
  assert.deepEqual(rows.map((r) => [r.meter.leftText, r.meter.tone, r.meter.level]),
    [['31% left', 'calm', 'plenty'], ['30% left', 'warn', 'low'], ['11% left', 'warn', 'low'], ['10% left', 'critical', 'critical']]);
});

test('the pace pointer sits at the elapsed share of the window, and is omitted when the length or the reset is unknown', async () => {
  const { windowElapsed } = await view();
  assert.equal(windowElapsed(fiveHour(0, 2.5 * H), NOW), 0.5);
  assert.equal(windowElapsed(weekly(0, 3.5 * D), NOW), 0.5);
  assert.equal(windowElapsed(fiveHour(0, 1 * H), NOW), 0.8);
  assert.equal(windowElapsed(fiveHour(0, 5 * H), NOW), 0);
  assert.equal(windowElapsed({ id: 'x-primary', label: 'codex · 300 minutes', unit: 'percent', used: 1, limit: 100, resetsAt: iso(NOW + 4 * H) }, NOW), 0.2);
  // A reset a little further than the window is long (rounded reset times) is the window's start.
  assert.equal(windowElapsed(fiveHour(0, 5 * H + 10 * M), NOW), 0);
  // Much further: the window is not the length its id or label says, so no pointer.
  assert.equal(windowElapsed(fiveHour(0, 6 * H), NOW), null);
  assert.equal(windowElapsed({ id: 'spend_limit', label: 'Gateway spend limit', unit: 'credits', used: 1, limit: 5, resetsAt: iso(NOW + H) }, NOW), null, 'unknown window length');
  assert.equal(windowElapsed(noReset(fiveHour(0)), NOW), null, 'reset time not reported');
  assert.equal(windowElapsed(fiveHour(0, 0), NOW), null, 'reset time reached');
  // The pointer moves with time.
  const at = async (t) => (await quick([account('claude-code', 'a', [fiveHour(10)])], undefined, t)).rows[0].meter.pace.at;
  assert.deepEqual([await at(NOW), await at(NOW + H)], [50, 70]);
  // Omitted honestly: no pointer, no pace word, the description says why.
  const unknown = (await quick([account('claude-code', 'g', [{ id: 'spend_limit', label: 'Gateway spend limit', unit: 'credits', used: 1, limit: 5, resetsAt: iso(NOW + H) }])])).rows[0];
  assert.deepEqual([unknown.meter.pace, unknown.subValue], [null, '']);
  assert.match(unknown.description, /window length unknown/);
  const missing = (await quick([account('claude-code', 'n', [noReset(fiveHour(10))])])).rows[0];
  assert.equal(missing.meter.pace, null);
  assert.match(missing.subText, /reset time not reported$/);
});

test('the pace rule: used share against elapsed share with a 10-point band; under pace greener, over pace warmer; stale is not judged', async () => {
  const { paceOf, PACE_BAND } = await view();
  assert.equal(PACE_BAND, 10);
  for (const [used, elapsed, pace] of [[39, 50, 'under'], [40, 50, 'on'], [50, 50, 'on'], [60, 50, 'on'], [61, 50, 'over'], [0, 5, 'on'], [11, 0, 'over'], [0, 11, 'under']]) {
    assert.equal(paceOf(used, elapsed), pace, `${used}% used, ${elapsed}% elapsed`);
  }
  const rows = (await quick([
    account('claude-code', 'a', [fiveHour(20)]), // 50 % elapsed, 20 % used: under pace
    account('claude-code', 'b', [fiveHour(45)]), // on pace
    account('claude-code', 'c', [fiveHour(65)]), // 35 % left, over pace: warmer
    account('claude-code', 'd', [fiveHour(95)]), // near empty: critical whatever the pace
    account('claude-code', 'e', [fiveHour(20)], STALE), // stale: the pointer is drawn, the pace is not judged
  ])).rows;
  assert.deepEqual(rows.map((r) => [r.meter.pace?.at, r.meter.pace?.state, r.meter.tone, r.subValue]), [
    [50, 'under', 'good', 'under pace'],
    [50, 'on', 'calm', 'on pace'],
    [50, 'over', 'warn', 'over pace'],
    [50, 'over', 'critical', 'over pace'],
    [50, null, 'calm', ''],
  ]);
});

test('the reset countdown under each bar', async () => {
  const { countdown, resetText } = await view();
  for (const [ms, text] of [
    [2 * D + 4 * H + 59 * M, '2d 4h'], [D, '1d 0h'], [4 * H + 12 * M + 30_000, '4h 12m'], [H, '1h 0m'],
    [59 * M + 59_000, '59m'], [M, '1m'], [59_000, '< 1m'], [1, '< 1m'],
  ]) assert.equal(countdown(ms), text, String(ms));
  assert.equal(resetText(fiveHour(0, 2 * D + 4 * H), NOW), 'resets in 2d 4h');
  assert.equal(resetText(noReset(fiveHour(0)), NOW), 'reset time not reported');
  assert.equal(resetText(fiveHour(0, 0), NOW), 'reset time reached');
  const row = (await quick([account('claude-code', 'a', [fiveHour(0, 2 * D + 4 * H)])])).rows[0];
  assert.equal(row.subText, '5 hours · resets in 2d 4h');
});

test('the tone is never the only signal: the text and the accessible description carry the share left, the pace and the reset', async () => {
  const rows = (await quick([
    account('claude-code', 'a', [fiveHour(20)]),
    account('claude-code', 'c', [fiveHour(65)]),
    account('claude-code', 'd', [fiveHour(95)]),
  ])).rows;
  const [under, over, empty] = rows;
  assert.equal(under.headText, '80% left');
  assert.match(under.description, /80% left/);
  assert.match(under.description, /plenty left/);
  assert.match(under.description, /under pace: 20% used with 50% of the window gone/);
  assert.match(under.description, /resets in 2h 30m/);
  assert.match(under.description, /20 \/ 100 percent used/, 'the exact reported value stays available');
  assert.match(over.description, /over pace/);
  assert.match(empty.description, /nearly empty/);
  // Every tone has its own words.
  const { TONE_WORDS } = await view();
  assert.equal(new Set(Object.values(TONE_WORDS)).size, 4);
  assert.deepEqual(Object.keys(TONE_WORDS).sort(), ['calm', 'critical', 'good', 'warn']);
});

test('every state stays honest: unknown window, missing reset, no limit, refresh error, reset-awaiting, stale, not reporting, unsupported', async () => {
  const rows = (await quick([
    account('claude-code', 'a', [{ id: 'spend_limit', label: 'Gateway spend limit', unit: 'credits', used: 1, limit: 4, resetsAt: iso(NOW + H) }]),
    account('claude-code', 'b', [noReset(fiveHour(10))]),
    account('claude-code', 'c', [fiveHour(10)], { checkedAt: iso(NOW), errorCode: 'unavailable' }),
    account('claude-code', 'd', [weekly(50, -M)]),
    account('claude-code', 'e', [fiveHour(10)], STALE),
    account('claude-code', 'f', [], { status: 'not-reported' }),
    account('github-copilot', 'g', [], { status: 'unsupported', sourceProduct: 'copilot' }),
  ])).rows;
  const by = Object.fromEntries(rows.map((r) => [r.label, r]));
  assert.deepEqual([by['Account a'].meter.leftText, by['Account a'].meter.pace], ['75% left', null], 'unknown window length: a bar, no pointer');
  assert.match(by['Account b'].subText, /reset time not reported/);
  assert.equal(by['Account c'].badgeText, 'Refresh failed', 'a failed refresh is said, and the values keep their observation');
  assert.equal(by['Account c'].meter.leftText, '90% left');
  assert.deepEqual([by['Account d'].meter, by['Account d'].badgeText], [null, 'Awaiting']);
  assert.deepEqual([by['Account e'].badgeText, by['Account e'].meter.stale], ['Stale', true]);
  for (const name of ['Account f', 'Account g']) {
    assert.equal(by[name].meter, null);
    assert.equal(by[name].headText, null);
    assert.doesNotMatch(by[name].subText, /[0-9]/, 'no number is invented for ' + name);
  }
  // A current, reported row shows no badge: the bar and "N% left" say it.
  assert.equal(by['Account b'].badgeText, null);
});

/* ----------------------------------------------------------- (3) grouping -- */

test('grouping is a validated plugin setting, default off', async () => {
  const { UL_SETTINGS, readSettings } = await view();
  const declared = manifest.ui.settings_schema.find((s) => s.key === 'sidebar-grouping');
  assert.ok(declared, 'plugin.json declares sidebar-grouping');
  assert.deepEqual([declared.type, declared.default, declared.scope], ['boolean', false, 'account_overridable']);
  assert.ok(declared.label.length <= 80 && declared.help.length <= 400);
  assert.match(declared.help, /tightest/i);
  assert.deepEqual([UL_SETTINGS.sidebarGrouping.key, UL_SETTINGS.sidebarGrouping.default], ['sidebar-grouping', false]);
  assert.equal(readSettings(bridge([])).sidebarGrouping, false, 'no settings: off');
  assert.equal(readSettings(bridge([], GROUPED)).sidebarGrouping, true);
  assert.deepEqual([readSettings(bridge([], GROUPED)).status], ['host']);
  for (const bad of ['yes', 1, null, 'true']) {
    const s = readSettings(bridge([], { ...GROUPED, 'sidebar-grouping': bad }));
    assert.deepEqual([s.sidebarGrouping, s.status], [false, 'invalid'], JSON.stringify(bad));
  }
});

test('grouping on: one row per provider with its account count, showing the TIGHTEST account, never a sum', async () => {
  const accounts = [
    account('claude-code', 'alpha', [weekly(60)]), // 40 % left
    account('claude-code', 'bravo', [fiveHour(85, 1 * H)]), // 15 % left, 80 % of its window gone
    account('claude-code', 'charlie', [], { status: 'not-reported' }),
    account('openai', 'delta', [weekly(10)]),
  ];
  const off = await quick(accounts);
  assert.equal(off.grouped, false);
  assert.equal(off.rows.length, 4, 'off: one row per account');
  const on = await quick(accounts, GROUPED);
  assert.equal(on.grouped, true);
  assert.deepEqual(on.rows.map((r) => [r.key, r.label, r.group.count]), [
    ['group:claude-code', 'Claude Code · 3 accounts', 3],
    ['group:openai', 'OpenAI · 1 account', 1],
  ]);
  const claude = on.rows[0];
  assert.equal(claude.group.tightest, 'Account bravo');
  assert.equal(claude.meter.leftText, '15% left', 'the tightest account, not a sum or an average');
  // Exactly the tightest account's own meter: no field summed, averaged or recomputed.
  assert.deepEqual(claude.meter, off.rows.find((r) => r.label === 'Account bravo').meter);
  assert.deepEqual(on.rows[1].meter, off.rows.find((r) => r.label === 'Account delta').meter);
  assert.equal(claude.meter.pace.at, 80, 'with its own pace pointer');
  assert.match(claude.subText, /5 hours · resets in 1h 0m$/, 'and its own reset');
  assert.match(claude.name, /tightest: Account bravo/);
  assert.match(claude.description, /3 accounts/);
});

test('tightest across differing windows: least left wins whatever the window; a tie prefers a current reading, then the shorter window', async () => {
  const { tightest } = await view();
  const pick = async (accounts) => (await quick(accounts, GROUPED)).rows[0].group.tightest;
  assert.equal(await pick([account('claude-code', 'a', [weekly(80)]), account('claude-code', 'b', [fiveHour(75)])]), 'Account a', 'weekly 20 % left beats five-hour 25 % left');
  assert.equal(await pick([account('claude-code', 'a', [weekly(70)]), account('claude-code', 'b', [fiveHour(75)])]), 'Account b');
  assert.equal(await pick([account('claude-code', 'a', [fiveHour(80)], STALE), account('claude-code', 'b', [weekly(80)])]), 'Account b', 'a tie: the current reading');
  assert.equal(await pick([account('claude-code', 'a', [weekly(80)]), account('claude-code', 'b', [fiveHour(80)])]), 'Account b', 'a tie: the shorter window');
  // A window past its reset holds only a last known value: it never wins.
  assert.equal(await pick([account('claude-code', 'a', [weekly(99, -M)]), account('claude-code', 'b', [fiveHour(50)])]), 'Account b');
  // Nothing to rank: the group shows the first account's own row and invents nothing.
  const none = (await quick([account('claude-code', 'a', [], { status: 'not-reported' }), account('claude-code', 'b', [], { status: 'not-reported' })], GROUPED)).rows[0];
  assert.deepEqual([none.group.count, none.group.tightest, none.meter], [2, null, null]);
  assert.equal(typeof tightest, 'function');
});

test('grouped and folded: the fold counts provider rows, and the setting still governs it', async () => {
  const accounts = [
    account('claude-code', 'a', [weekly(10)]),
    account('github-copilot', 'b', [], { status: 'unsupported', sourceProduct: 'copilot' }),
    account('openai', 'c', [weekly(10)]),
  ];
  const values = { ...GROUPED, 'sidebar-accounts': 1 };
  const folded = await quick(accounts, values, NOW, false);
  assert.deepEqual([folded.rows.length, folded.more, folded.toggle], [1, 2, { expanded: false, text: '+2 more' }]);
  const open = await quick(accounts, values, NOW, true);
  assert.deepEqual([open.rows.length, open.toggle], [3, { expanded: true, text: 'Show fewer' }]);
});
