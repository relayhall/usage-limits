/**
 * U-1: one entry per provider account pool.
 *
 * Runtimes that share one provider account (and therefore one quota pool) are
 * registered as separate Connectors, so the bridge carries one snapshot per
 * Connector. The owner's quota acceptance binds what the page may do with them:
 * the same (provider, providerAccountId) is ONE entry, never summed; a different
 * pool or provider stays separate; an unknown identity stays separate; no
 * aggregated percentage and no account action. These tests hold that line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { presentAccounts } from '../public/model.mjs';
import * as view from '../public/view.mjs';

const { compactView, windowRow } = view;
const at = (clock) => `2026-10-19T${clock}Z`;
const NOW = Date.parse(at('10:06:00'));
const weekly = (used, over = {}) => ({
  id: 'weekly', label: 'Weekly', unit: 'percent', used, limit: 100, resetsAt: at('20:00:00'), ...over,
});
const source = (over = {}) => ({
  schemaVersion: 'rh.usage-quota/1', connectorId: 'connector-a', sourceProduct: 'openai-codex',
  provider: 'openai', providerAccountId: 'pool-1', label: 'Personal',
  observedAt: at('10:00:00'), status: 'reported', windows: [weekly(30)], ...over,
});
const frame = (accounts) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: at('10:06:00'),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts },
});
const present = (accounts, now = NOW) => presentAccounts(frame(accounts), now);

const older = source({ connectorId: 'connector-a', observedAt: at('10:00:00'), windows: [weekly(30)] });
const newer = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), windows: [weekly(34)] });

test('two Connectors on one provider account are one entry with the newest values and both sources', () => {
  for (const input of [[older, newer], [newer, older]]) {
    const rows = present(input);
    assert.equal(rows.length, 1, 'one provider account must be one entry');
    const [pool] = rows;
    assert.equal(pool.observedAt, at('10:05:00'), 'the newest observation is primary');
    assert.equal(pool.windows[0].used, 34);
    assert.equal(pool.sources?.length, 2, 'both contributing sources are listed');
    assert.deepEqual(pool.sources.map((s) => s.connectorId).sort(), ['connector-a', 'connector-b']);
    for (const s of pool.sources) {
      assert.equal(s.sourceProduct, 'openai-codex');
      assert.ok(Number.isInteger(s.ordinal) && s.ordinal >= 1);
    }
    assert.equal(new Set(pool.sources.map((s) => s.sourceLabel)).size, 2, 'sources are distinguishable');
  }
  const compact = compactView(frame([older, newer]), false, NOW);
  assert.equal(compact.rows.length, 1);
  assert.equal(compact.rows[0].factValue, '34 / 100 percent used');
  assert.equal(compact.more, 0);
  assert.equal(typeof view.sourceRows, 'function', 'view.mjs must describe the contributing sources');
  const listed = view.sourceRows(present([older, newer])[0]);
  assert.equal(listed.length, 2);
  assert.ok(listed.every((s) => /^openai-codex \d+/.test(s.text)), JSON.stringify(listed));
  assert.equal(listed.filter((s) => s.primary).length, 1, 'exactly one source is the one shown');
});

test('same observation time with a different reading shows a sources-disagree badge, never a sum or average', () => {
  const a = source({ connectorId: 'connector-a', observedAt: at('10:05:00'), windows: [weekly(30)] });
  const b = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), windows: [weekly(34)] });
  const rows = present([a, b]);
  assert.equal(rows.length, 1);
  const w = rows[0].windows[0];
  assert.ok(w.conflict, 'a disagreement must be carried on the window');
  assert.deepEqual(w.conflict.map((r) => r.used).sort((x, y) => x - y), [30, 34]);
  assert.ok([30, 34].includes(w.used), 'the shown value is one source reading');
  const detail = windowRow(rows[0], w);
  assert.ok(detail.conflict, 'the detail view shows the disagreement');
  assert.match(detail.conflict.text, /^Sources disagree/);
  assert.match(detail.conflict.text, /30 \/ 100 percent used/);
  assert.match(detail.conflict.text, /34 \/ 100 percent used/);
  const row = compactView(frame([a, b]), false, NOW).rows[0];
  assert.equal(row.badge, 'Disagree');
  assert.match(row.badgeDescription, /Sources disagree/);
  assert.match(row.badgeDescription, /30 \/ 100/);
  assert.match(row.badgeDescription, /34 \/ 100/);
  for (const text of [detail.fact, detail.conflict.text, row.fact, row.badgeDescription]) {
    assert.doesNotMatch(text, /\b64\b/, 'a pooled reading was summed: ' + text);
    assert.doesNotMatch(text, /\b32\b/, 'a pooled reading was averaged: ' + text);
  }
  const agree = present([a, { ...b, windows: [weekly(30)] }])[0];
  assert.equal(agree.windows[0].conflict, null, 'equal readings are not a disagreement');
  assert.equal(compactView(frame([a, { ...b, windows: [weekly(30)] }]), false, NOW).rows[0].badge, 'Reported');
});

test('a stale source never manufactures a disagreement', () => {
  const stale = source({ connectorId: 'connector-a', observedAt: at('09:00:00'), windows: [weekly(90)] });
  const fresh = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), windows: [weekly(34)] });
  const rows = present([stale, fresh]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].windows[0].used, 34);
  assert.equal(rows[0].windows[0].conflict, null);
  assert.equal(rows[0].sources.length, 2);
  assert.equal(rows[0].sources.find((s) => s.connectorId === 'connector-a').stale, true);
});

test('the same label on a different providerAccountId stays a separate entry', () => {
  const rows = present([older, source({ connectorId: 'connector-b', providerAccountId: 'pool-2', observedAt: at('10:05:00') })]);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((r) => r.displayLabel)).size, 2, 'equal labels must stay distinguishable');
  assert.ok(rows.every((r) => r.sources?.length === 1), 'each entry lists its one source');
});

test('a different provider with the same providerAccountId stays a separate entry', () => {
  const rows = present([older, source({ connectorId: 'connector-b', provider: 'claude-code', sourceProduct: 'claude-code', observedAt: at('10:05:00') })]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.provider).sort(), ['claude-code', 'openai']);
  assert.ok(rows.every((r) => r.sources?.length === 1), 'each entry lists its one source');
});

test('no pooled entry shows a value above any of its sources', () => {
  const inputs = [
    [older, newer],
    [source({ observedAt: at('10:05:00'), windows: [weekly(30)] }), source({ connectorId: 'connector-b', observedAt: at('10:05:00'), windows: [weekly(34)] })],
    [source({ windows: [weekly(12), { id: 'credits', label: 'Credits', unit: 'credits', used: 7, limit: 20 }] }),
      source({ connectorId: 'connector-b', observedAt: at('10:04:00'), windows: [weekly(15), { id: 'credits', label: 'Credits', unit: 'credits', used: 9, limit: 20 }] }),
      source({ connectorId: 'connector-c', sourceProduct: 'openai-codex-cli', observedAt: at('10:02:00'), windows: [weekly(14)] })],
  ];
  for (const input of inputs) {
    const rows = present(input);
    assert.equal(rows.length, 1, 'one provider account is one entry');
    for (const pool of rows) {
      assert.equal(pool.sources?.length, input.length);
      for (const w of pool.windows) {
        const readings = input
          .filter((s) => s.provider === pool.provider && s.providerAccountId === pool.providerAccountId)
          .flatMap((s) => s.windows.filter((x) => x.id === w.id));
        assert.ok(readings.length > 0);
        assert.ok(w.used <= Math.max(...readings.map((r) => r.used)), `${w.id} shows ${w.used}, above every source`);
        assert.ok(readings.some((r) => r.used === w.used && r.limit === w.limit), `${w.id} shows a value no source reported`);
        assert.ok(w.percent <= 100);
      }
    }
  }
});

test('a tombstone from one source does not hide another source report', () => {
  const removed = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), status: 'removed', windows: [] });
  const rows = present([older, removed]);
  assert.equal(rows.length, 1, 'the other source still reports this account');
  assert.equal(rows[0].windows[0].used, 30);
  assert.deepEqual(rows[0].sources?.map((s) => s.connectorId), ['connector-a'], 'a tombstone is not a contributing source');
  assert.deepEqual(present([removed]), [], 'a pool with only tombstones vanishes');
});

test('an expired window still suppresses the current bar of a pooled entry', () => {
  const due = { resetsAt: at('10:05:30') };
  const a = source({ connectorId: 'connector-a', observedAt: at('10:00:00'), windows: [weekly(30, due)] });
  const b = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), windows: [weekly(34, due)] });
  const rows = present([a, b]);
  assert.equal(rows.length, 1);
  const detail = windowRow(rows[0], rows[0].windows[0]);
  assert.equal(detail.state, 'awaiting');
  assert.equal(detail.bar, null);
  assert.equal(detail.conflict ?? null, null, 'an expired reading is not a current disagreement');
  const row = compactView(frame([a, b]), false, NOW).rows[0];
  assert.equal(row.badge, 'Awaiting');
  assert.equal(row.bar, null);
  assert.equal(row.fact, 'Last known: Weekly 34 / 100 percent used');
});

test('a newer status-only snapshot never hides a reported quota on the same account', () => {
  const pending = source({ connectorId: 'connector-b', observedAt: at('10:05:00'), status: 'not-reported', windows: [] });
  const rows = present([older, pending]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'reported');
  assert.equal(rows[0].windows[0].used, 30);
  assert.equal(rows[0].sources.length, 2);
});
