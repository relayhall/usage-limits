/**
 * Today's sidebar readings, kept as a golden (1.2.0, host settings).
 *
 * The settings in plugin.json must not change anything while they hold their
 * defaults. tests/fixtures/compact-1.1.0.json was written by THIS file run
 * against the 1.1.0 code (commit 0f4dac74) before any settings code existed:
 * compactView() for a fixed set of bridge frames on one fixed clock.
 * tests/settings.test.mjs renders the same frames with the current code.
 *
 *   node tests/compact-snapshot.mjs --write
 *
 * Only run --write on the code whose behaviour the golden is meant to keep.
 * Values are integers so that the runner's number locale cannot move them.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compactView } from '../public/view.mjs';

export const GOLDEN = fileURLToPath(new URL('./fixtures/compact-1.1.0.json', import.meta.url));
export const NOW = Date.parse('2026-10-20T09:00:00.000Z');
const iso = (t) => new Date(t).toISOString();
const base = {
  schemaVersion: 'rh.usage-quota/1', connectorId: 'c1', sourceProduct: 'openai-codex',
  provider: 'openai', providerAccountId: 'a1', label: 'Personal',
  observedAt: iso(NOW - 60_000), status: 'reported', windows: [],
};
const weekly = { id: 'weekly', label: 'Weekly', unit: 'percent', used: 35, limit: 100, resetsAt: iso(NOW + 86_400_000) };
const daily = { id: 'daily', label: 'Daily', unit: 'requests', used: 12, limit: 50 };
const quotas = (accounts, truncated = false) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(NOW),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated, accounts },
});

/** name -> [bridge frame or null, offline] */
export const FRAMES = {
  'empty': [quotas([]), false],
  'offline-no-frame': [null, true],
  'offline-last-frame': [quotas([{ ...base, windows: [weekly] }]), true],
  'one-reported': [quotas([{ ...base, windows: [weekly] }]), false],
  'four-states': [quotas([
    { ...base, windows: [weekly, daily] },
    { ...base, providerAccountId: 'a2', label: 'Work', observedAt: iso(NOW - 3_600_000), checkedAt: iso(NOW), errorCode: 'unavailable', windows: [weekly] },
    { ...base, provider: 'github-copilot', sourceProduct: 'copilot', providerAccountId: 'g1', status: 'unsupported', windows: [] },
    { ...base, provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: 'k1', status: 'not-reported', windows: [] },
  ]), false],
  'twelve-accounts': [quotas(Array.from({ length: 12 }, (_, i) => ({ ...base, providerAccountId: 'n' + i, label: 'Account ' + i, windows: [weekly] }))), false],
  'truncated': [quotas([{ ...base, windows: [weekly] }], true), false],
  'pool-disagrees': [quotas([
    { ...base, windows: [weekly] },
    { ...base, connectorId: 'c2', observedAt: iso(NOW - 30_000), windows: [{ ...weekly, used: 40 }] },
  ]), false],
  'reset-due': [quotas([{ ...base, windows: [{ ...weekly, resetsAt: iso(NOW - 1_000) }] }]), false],
  'same-labels': [quotas([
    { ...base, windows: [weekly] },
    { ...base, providerAccountId: 'a9', windows: [daily] },
  ]), false],
};

/** compactView for every frame; `settingsFor(name)` gives the bridge `settings` member to attach (undefined: none). */
export function readings({ settingsFor } = {}) {
  const out = {};
  for (const [name, [frame, offline]] of Object.entries(FRAMES)) {
    const settings = settingsFor ? settingsFor(name) : undefined;
    const bridge = frame && settings !== undefined ? { ...frame, settings } : frame;
    out[name] = JSON.parse(JSON.stringify(compactView(bridge, offline, NOW)));
  }
  return out;
}

export const readGolden = () => JSON.parse(readFileSync(GOLDEN, 'utf8'));

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
  writeFileSync(GOLDEN, JSON.stringify(readings(), null, 1) + '\n');
  console.log('wrote tests/fixtures/compact-1.1.0.json');
}
