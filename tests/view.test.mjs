import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ABSENT, BADGE, COMPACT_ROWS, EMPTY,
  accountRow, accountState, compactView, format, hostTheme, themeBase, themeHref,
} from '../public/view.mjs';

const now = Date.now();
const iso = (t) => new Date(t).toISOString();
const base = {
  schemaVersion: 'rh.usage-quota/1', connectorId: 'c', sourceProduct: 'openai-codex',
  provider: 'openai', providerAccountId: 'a1', label: 'Personal',
  observedAt: iso(now), status: 'reported', windows: [],
};
const weekly = { id: 'weekly', label: 'Weekly', unit: 'percent', used: 35, limit: 100, resetsAt: iso(now + 86400000) };
const frame = (accounts, truncated = false) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(now),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated, accounts },
});
const rowFor = (account) => compactView(frame([account]), false, now).rows[0];
const distinct = (values, what) =>
  assert.equal(new Set(values).size, values.length, what + ' are not all different: ' + JSON.stringify(values));

test('empty, unsupported, not-reported and stale stay four different readings', () => {
  const nothing = compactView(frame([]), false, now);
  assert.deepEqual(nothing.rows, []);
  assert.equal(nothing.empty.kind, 'none');
  assert.equal(nothing.empty.text, EMPTY.none);

  const offline = compactView(null, true, now);
  assert.equal(offline.empty.kind, 'offline');
  assert.notEqual(offline.empty.text, nothing.empty.text);

  const unsupported = rowFor({ ...base, provider: 'github-copilot', status: 'unsupported', windows: [] });
  const notReported = rowFor({ ...base, provider: 'claude-code', status: 'not-reported', windows: [] });
  const stale = rowFor({ ...base, observedAt: iso(now - 3600000), checkedAt: iso(now), errorCode: 'unavailable', windows: [weekly] });
  const reported = rowFor({ ...base, windows: [weekly] });

  assert.equal(unsupported.state, 'unsupported');
  assert.equal(notReported.state, 'not-reported');
  assert.equal(stale.state, 'stale');
  assert.equal(reported.state, 'reported');
  distinct([unsupported.badge, notReported.badge, stale.badge, reported.badge], 'state badges');
  distinct([unsupported.fact, notReported.fact, stale.fact, reported.fact], 'state facts');
  distinct([nothing.empty.text, offline.empty.text], 'empty-surface sentences');
});

test('no quota number is invented when none is known', () => {
  const unknown = [
    rowFor({ ...base, provider: 'github-copilot', status: 'unsupported', windows: [] }),
    rowFor({ ...base, provider: 'claude-code', status: 'not-reported', windows: [] }),
    rowFor({ ...base, status: 'reported', windows: [] }),
    accountRow({ ...base, key: 'k', stale: false, windows: [] }, true),
  ];
  for (const row of unknown) {
    assert.equal(row.quota, null, row.state + ' invented a quota');
    assert.equal(row.bar, null, row.state + ' drew a bar with nothing to draw');
    assert.equal(row.factValue, null, row.state + ' produced a quota value with nothing to report');
    assert.doesNotMatch(row.fact, /[0-9]/, row.state + ' put a number in an absence message: ' + row.fact);
  }
  for (const text of [...Object.values(ABSENT), ...Object.values(EMPTY)]) {
    assert.doesNotMatch(text, /[0-9]/, 'absence text carries a number: ' + text);
  }
});

test('a stale reading keeps its observed numbers and draws its last known bar, marked stale (E445(1))', () => {
  const stale = rowFor({ ...base, observedAt: iso(now - 3600000), checkedAt: iso(now), errorCode: 'unavailable', windows: [weekly] });
  assert.equal(stale.badge, BADGE.stale);
  assert.equal(stale.quota.used, 35);
  assert.equal(stale.quota.limit, 100);
  assert.match(stale.fact, /^Last known: /);
  assert.match(stale.fact, /35/);
  assert.deepEqual(stale.bar, { percent: 35, stale: true }, 'a stale account draws its last known bar, marked stale');
  assert.equal(accountState({ ...base, stale: true, windows: [] }, false), 'stale');
});

test('the bar is derived from the reported window, not from a constant', () => {
  const third = rowFor({ ...base, windows: [weekly] });
  const quarter = rowFor({ ...base, windows: [{ ...weekly, used: 50, limit: 200 }] });
  const over = rowFor({ ...base, windows: [{ ...weekly, used: 500, limit: 100 }] });
  assert.equal(third.bar.percent, 35);
  assert.equal(quarter.bar.percent, 25);
  assert.equal(over.bar.percent, 100, 'an over-limit reading clamps rather than overflowing');
  assert.notEqual(third.bar.percent, quarter.bar.percent);
  assert.match(quarter.fact, /50 \/ 200 percent/);
  // The value side carries the numbers on its own, so ellipsising the label
  // side can never take a digit with it.
  assert.equal(quarter.factValue, '50 / 200 percent used');
  assert.equal(quarter.factLabel, 'Weekly');
});

test('the widget is bounded and says how many accounts it withheld', () => {
  /*
   * Twelve is a LITERAL, and so is the bound. Building the fixture from
   * COMPACT_ROWS and asserting against COMPACT_ROWS made both sides of the
   * equality derive from the constant under test: a tautology of Array.slice
   * that holds for any value of it, which is how a 3 -> 999 edit once passed a
   * green suite while the widget grew to 9060px in a browser. The height that
   * this bound protects is measured in a real browser against the manifest
   * ceiling - a number this code does not own - in the sidebar drill.
   */
  const twelve = Array.from({ length: 12 }, (_, i) => ({ ...base, providerAccountId: 'a' + i, label: 'Account ' + i, windows: [weekly] }));
  const view = compactView(frame(twelve), false, now);
  assert.ok(view.rows.length <= 4,
    'the widget drew ' + view.rows.length + ' rows; more than four cannot fit under the manifest ceiling');
  assert.equal(view.rows.length + view.more, 12, 'every account is either drawn or counted');
  assert.match(view.moreText, new RegExp(String(view.more)));

  const few = compactView(frame([{ ...base, windows: [weekly] }]), false, now);
  assert.equal(few.more, 0);
  assert.equal(few.moreText, null);

  const bounded = compactView(frame([{ ...base, windows: [weekly] }], true), false, now);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.moreText, 'a bounded snapshot must still say more accounts exist');
});

test('the theme link follows the host contract and never echoes an unknown name', () => {
  assert.equal(themeBase('/api/plugins/usage-limits/avatar'), '/api/plugins/');
  assert.equal(themeBase('/plugins/usage-limits/avatar'), '/plugins/');
  assert.equal(themeBase('/avatar'), '/api/plugins/');
  assert.equal(themeHref('/api/plugins/usage-limits/avatar', 'relay-light'), '/api/plugins/theme.css?theme=relay-light');
  assert.equal(themeHref('/api/plugins/usage-limits/', 'high-contrast'), '/api/plugins/theme.css?theme=high-contrast');
  assert.equal(themeHref('/api/plugins/usage-limits/avatar', null), '/api/plugins/theme.css');
  for (const hostile of ['relay-dark"); }', '../../evil.css', 'relay-dusk', '']) {
    assert.equal(themeHref('/api/plugins/usage-limits/avatar', hostile), '/api/plugins/theme.css',
      'an unrecognised Theme name reached the stylesheet URL: ' + hostile);
  }
});

test('an unreachable embedding document leaves the deployment default in force', () => {
  assert.equal(hostTheme(() => { throw new Error('cross-origin'); }), null);
  assert.equal(hostTheme(() => null), null);
  assert.equal(hostTheme(() => 'relay-dusk'), null);
  assert.equal(hostTheme(() => 'relay-light'), 'relay-light');
});

/**
 * A literal, deliberately not a reference. docs/install.md derives the declared
 * 176px from a worst case measured at THREE rows; changing this constant
 * invalidates that measurement, so it cannot be changed quietly in one place.
 */
test('the row cap is the value the height derivation was measured at', () => {
  assert.equal(COMPACT_ROWS, 3,
    'the declared sidebar height was derived at three rows; re-measure before changing this');
});

/**
 * Two decimal places round a real, positive quantity down to `0`, which reads
 * as "none" when the truth is "a very small amount" - the same class of lie as
 * inventing a number, in the other direction.
 */
test('a real, positive quantity is never rendered as zero', () => {
  assert.equal(format(0), '0', 'a genuine zero must still read as zero');
  assert.equal(format(0.004), '< 0.01');
  assert.equal(format(5e-324), '< 0.01');
  assert.equal(format(158), '158');
  const tiny = rowFor({ ...base, windows: [{ id: 'w', label: 'Rolling', unit: 'credits', used: 0, limit: 5e-324 }] });
  assert.match(tiny.factValue, /< 0\.01/, 'a positive limit rendered as 0: ' + tiny.factValue);
});


test('iframe canvas scheme follows resolved host themes, not the OS', async () => {
  const {themeColorScheme} = await import('../public/view.mjs');
  assert.equal(themeColorScheme('relay-light'), 'light');
  assert.equal(themeColorScheme('relay-dark'), 'dark');
  assert.equal(themeColorScheme('high-contrast'), 'dark');
  for (const unavailable of [null, undefined, 'system', 'unknown']) assert.equal(themeColorScheme(unavailable), '');
});
