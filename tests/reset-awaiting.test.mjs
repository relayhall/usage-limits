import test from 'node:test';
import assert from 'node:assert/strict';
import { presentAccounts, STALE_MS } from '../public/model.mjs';
import { compactView, windowRow } from '../public/view.mjs';

const reset = Date.parse('2026-10-04T12:00:00.000Z');
const iso = (at) => new Date(at).toISOString();
const weekly = { id: 'weekly', label: 'Weekly', used: 39, limit: 100, unit: 'percent', resetsAt: iso(reset) };
const session = { id: 'session', label: 'Session', used: 8, limit: 20, unit: 'requests', resetsAt: iso(reset + 3600000) };
const account = {
  schemaVersion: 'rh.usage-quota/1', connectorId: 'connector-a', sourceProduct: 'openai-codex',
  provider: 'openai', providerAccountId: 'account-a', label: 'Personal', status: 'reported',
  observedAt: iso(reset - 1000), checkedAt: iso(reset - 1000), windows: [weekly, session],
};
/*
 * 1.3.0 (E409): the sidebar row shows the window closest to its limit, and a
 * window past its reset never wins over a current one. The tests below that
 * expire the DISPLAYED window therefore use an account whose second window is
 * further from its limit (35 %) and resets at the same boundary, so the weekly
 * window is the one displayed on both sides of it.
 */
const expiring = { ...account, windows: [weekly, { ...session, used: 7, resetsAt: iso(reset) }] };
const frame = (a = account) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(reset),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts: [a] },
});
const views = (at, a = account) => {
  const bridge = frame(a);
  const presented = presentAccounts(bridge, at)[0];
  return { compact: compactView(bridge, false, at).rows[0], detail: presented?.windows.map((w) => windowRow(presented, w)), presented };
};

test('both surfaces expire the displayed window at the exact reset boundary', () => {
  const before = views(reset - 1, expiring);
  assert.equal(before.compact.badge, 'Reported');
  assert.equal(before.compact.bar.percent, 39);
  assert.equal(before.detail[0].bar.percent, 39);
  for (const at of [reset, reset + 1]) {
    const { compact, detail } = views(at, expiring);
    assert.equal(compact.badge, 'Awaiting');
    assert.equal(compact.badgeDescription, 'Awaiting fresh observation');
    assert.equal(compact.bar, null);
    assert.equal(compact.fact, 'Last known: Weekly (+1) 39 / 100 percent used');
    assert.equal(detail[0].state, 'awaiting');
    assert.equal(detail[0].bar, null);
    assert.equal(detail[0].fact, 'Last known: 39 / 100 percent used · 61 remaining');
    assert.equal(detail[0].resetLabel, 'Reset time reached; awaiting fresh observation');
  }
});

test('one expired window never suppresses a separate unexpired quota', () => {
  const { detail } = views(reset);
  assert.equal(detail[0].bar, null);
  assert.equal(detail[1].state, 'reported');
  assert.equal(detail[1].bar.percent, 40);
  assert.equal(detail[1].fact, '8 / 20 requests used · 12 remaining');
  const reordered = views(reset, { ...account, windows: [session, weekly] });
  assert.equal(reordered.compact.badge, 'Reported');
  assert.equal(reordered.compact.bar.percent, 40);
  assert.equal(reordered.detail[1].state, 'awaiting');
});

test('stale and offline states keep precedence over a reset deadline', () => {
  /*
   * 1.4.0 (E445(1)): a stale window still inside its window draws its last
   * known bar, marked stale; a window past its reset draws none (E405), stale
   * or not. Here the weekly window is past its reset and the session window is
   * not, so the row shows the session window's last known bar.
   */
  const stale = views(reset, { ...account, observedAt: iso(reset - STALE_MS - 1) });
  assert.equal(stale.compact.badge, 'Stale');
  assert.deepEqual(stale.compact.bar, { percent: 40, stale: true });
  for (const w of stale.detail) {
    assert.equal(w.state, 'stale');
    assert.match(w.fact, /^Last known:/);
  }
  assert.deepEqual(stale.detail.map((w) => w.bar), [null, { percent: 40, stale: true }]);
  assert.match(stale.detail[0].resetLabel, /awaiting fresh observation/);
  const offline = compactView(frame(), true, reset);
  assert.deepEqual(offline.rows, []);
  assert.equal(offline.empty.kind, 'offline');
  const a = views(reset).presented;
  assert.equal(windowRow(a, a.windows[0], true).state, 'offline');
  assert.equal(windowRow(a, a.windows[0], true).bar, null);
});

test('failed refresh and a newer checkedAt cannot make an expired sample current', () => {
  const attempted = { ...expiring, checkedAt: iso(reset + 1), errorCode: 'unavailable' };
  const original = structuredClone(attempted);
  const { compact, detail, presented } = views(reset + 1, attempted);
  assert.equal(compact.bar, null);
  assert.equal(detail[0].state, 'awaiting');
  assert.equal(presented.observedAt, iso(reset - 1000));
  assert.equal(presented.checkedAt, iso(reset + 1));
  assert.deepEqual(attempted, original, 'presentation must not mutate source telemetry');
});

test('a fresh reported window restores a bar only when its reset is still ahead', () => {
  const stillExpired = views(reset + 1, { ...expiring, observedAt: iso(reset + 1) });
  assert.equal(stillExpired.compact.bar, null);
  const fresh = views(reset + 1, {
    ...account, observedAt: iso(reset + 1), checkedAt: iso(reset + 1),
    windows: [{ ...weekly, used: 2, resetsAt: iso(reset + 604800000) }],
  });
  assert.equal(fresh.compact.bar.percent, 2);
  assert.equal(fresh.detail[0].bar.percent, 2);
  assert.equal(fresh.compact.fact, 'Weekly 2 / 100 percent used');
  assert.equal(fresh.detail[0].fact, '2 / 100 percent used · 98 remaining');
});

test('unknown reset does not invent expiry, and unavailable or removed accounts invent no quota', () => {
  const { resetsAt, ...unknown } = weekly;
  const noReset = views(reset, { ...account, windows: [unknown] });
  assert.equal(noReset.compact.bar.percent, 39);
  assert.equal(noReset.detail[0].historical, false);
  for (const status of ['unsupported', 'not-reported']) {
    const row = views(reset, { ...account, status, windows: [] }).compact;
    assert.equal(row.state, status);
    assert.equal(row.quota, null);
    assert.equal(row.bar, null);
  }
  assert.deepEqual(compactView(frame({ ...account, status: 'removed', windows: [] }), false, reset).rows, []);
});

test('expiry never alters account identity, units, or genuine exhausted values', () => {
  const bridge = frame({ ...account, windows: [{ ...weekly, used: 100 }] });
  const before = compactView(bridge, false, reset - 1).rows[0];
  const after = compactView(bridge, false, reset).rows[0];
  assert.equal(after.key, before.key);
  assert.deepEqual(after.quota, before.quota);
  assert.equal(after.factValue, '100 / 100 percent used');
  assert.equal(after.bar, null);
  const a = presentAccounts(bridge, reset)[0];
  assert.equal(windowRow(a, a.windows[0]).fact, 'Last known: 100 / 100 percent used · 0 remaining');
});
