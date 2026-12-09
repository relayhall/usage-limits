/**
 * Host settings (1.2.0, core E380 Stage 1).
 *
 *  - plugin.json declares exactly two settings, and each default IS what the
 *    plugin did before settings existed (read from the code, not restated);
 *  - with those defaults delivered by the host, the sidebar renders every
 *    golden frame exactly as 1.1.0 did, and the full page says what 1.1.0 said;
 *  - each setting changes the behaviour it names, at both of its bounds;
 *  - a bridge with no settings, or a setting the plugin cannot read, falls
 *    back to the defaults and the full page's connection line says so.
 * The schema's validity under the core's own validator is proved outside this
 * repository (the core is not a dependency of this plugin).
 *
 * The view module is imported per test, so a run against code without settings
 * reports every missing behaviour rather than one import error.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FRAMES, NOW, readGolden, readings } from './compact-snapshot.mjs';

const view = () => import('../public/view.mjs');
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const schema = manifest.ui?.settings_schema ?? [];
const declared = (key) => schema.find((s) => s.key === key);
/** The bridge `settings` member a Stage 1 host sends when no layer holds a value: the declared defaults. */
const atDefaults = () => ({
  values: Object.fromEntries(schema.map((s) => [s.key, s.default])),
  sources: Object.fromEntries(schema.map((s) => [s.key, { source: 'default', locked: false }])),
});
const withSettings = (values) => ({ values, sources: Object.fromEntries(Object.keys(values).map((k) => [k, { source: 'account', locked: false }])) });
const iso = (t) => new Date(t).toISOString();
const account = (provider, id, extra = {}) => ({
  schemaVersion: 'rh.usage-quota/1', connectorId: 'c', sourceProduct: 'p', provider, providerAccountId: id, label: 'Account ' + id,
  observedAt: iso(NOW - 60_000), status: 'reported',
  windows: [{ id: 'weekly', label: 'Weekly', unit: 'percent', used: 35, limit: 100 }], ...extra,
});
const bridge = (accounts, settings, truncated = false) => ({
  schemaVersion: 'rh.plugin.bridge/1', observedAt: iso(NOW),
  quotas: { schemaVersion: 'rh.usage-quota/1', truncated, accounts },
  ...(settings === undefined ? {} : { settings }),
});
const twelve = Array.from({ length: 12 }, (_, i) => account('openai', 'n' + i));
// 1.8.0: Antigravity joins the default expected providers (telemetry design v3 section 3.4 item 2).
const ALL = 'No reporter accounts discovered for: OpenAI, GitHub Copilot, Claude Code, Antigravity.';
const THREE = 'No reporter accounts discovered for: OpenAI, GitHub Copilot, Claude Code.';

test('plugin.json declares exactly three settings, and each default is what the plugin already did', async () => {
  const { COMPACT_ROWS, UL_SETTINGS } = await view();
  const { PROVIDERS } = await import('../public/model.mjs');
  assert.deepEqual(schema.map((s) => s.key), ['sidebar-accounts', 'expected-providers', 'sidebar-grouping']);
  // 1.4.0 (E445(3)): grouping is an option, OFF until the owner's look: per-account rows, as before.
  const grouping = declared('sidebar-grouping');
  assert.deepEqual([grouping.type, grouping.default], ['boolean', false]);
  assert.equal(UL_SETTINGS.sidebarGrouping.key, grouping.key);
  assert.equal(UL_SETTINGS.sidebarGrouping.default, grouping.default);
  const rows = declared('sidebar-accounts');
  assert.deepEqual([rows.type, rows.min, rows.max, rows.default], ['integer', 1, COMPACT_ROWS, COMPACT_ROWS],
    'the sidebar default and ceiling are the row cap the declared height was measured at');
  const providers = declared('expected-providers');
  assert.equal(providers.type, 'multi_enum');
  assert.deepEqual(providers.options, Object.entries(PROVIDERS).map(([value, label]) => ({ value, label })));
  assert.deepEqual(providers.default, Object.keys(PROVIDERS), 'by default every provider the plugin knows is expected, as in 1.1.0');
  for (const s of schema) {
    assert.equal(s.scope, 'account_overridable', s.key + ': administrators set it, a person may override it unless it is locked');
    assert.ok(typeof s.label === 'string' && s.label.length > 0 && s.label.length <= 80, s.key + ' label');
    assert.ok(typeof s.help === 'string' && s.help.length > 0 && s.help.length <= 400, s.key + ' help');
    assert.deepEqual(Object.keys(s).filter((k) => !['key', 'label', 'help', 'type', 'options', 'min', 'max', 'default', 'scope'].includes(k)), [], s.key + ' fields');
  }
  // The code reads the same keys and defaults the manifest declares.
  assert.equal(UL_SETTINGS.sidebarAccounts.key, rows.key);
  assert.deepEqual([UL_SETTINGS.sidebarAccounts.default, UL_SETTINGS.sidebarAccounts.min, UL_SETTINGS.sidebarAccounts.max], [rows.default, rows.min, rows.max]);
  assert.equal(UL_SETTINGS.expectedProviders.key, providers.key);
  assert.deepEqual(UL_SETTINGS.expectedProviders.default, providers.default);
});

test('with the defaults delivered by the host, and with none, the sidebar renders every golden frame exactly as 1.1.0 did', () => {
  const golden = readGolden();
  assert.deepEqual(Object.keys(golden), Object.keys(FRAMES), 'the golden covers every frame');
  assert.deepEqual(readings({ settingsFor: () => atDefaults() }), golden, 'defaults delivered');
  assert.deepEqual(readings(), golden, 'no settings member');
});

test('with the defaults the full page says what 1.1.0 said, naming Antigravity too from 1.8.0', async () => {
  const { connectionText, coverageText } = await view();
  // The literals are 1.1.0's ui.mjs strings.
  assert.equal(connectionText(bridge([], atDefaults()), false), 'Connected to RelayHall');
  assert.equal(connectionText(bridge([], atDefaults()), true), 'Offline — waiting for RelayHall');
  assert.equal(connectionText(null, true), 'Offline — waiting for RelayHall');
  assert.equal(coverageText(bridge([], atDefaults()), []), ALL);
  assert.equal(coverageText(bridge([], atDefaults(), true), []), 'More accounts exist than this bounded snapshot displays. ' + ALL);
  const some = [account('openai', 'a'), account('claude-code', 'b')];
  assert.equal(coverageText(bridge(some, atDefaults()), some), 'No reporter accounts discovered for: GitHub Copilot, Antigravity.');
  const every = [...some, account('github-copilot', 'c', { status: 'unsupported', windows: [] })];
  assert.equal(coverageText(bridge(every, atDefaults()), every), 'No reporter accounts discovered for: Antigravity.');
  const all = [...every, account('antigravity', 'd', { status: 'unsupported', windows: [] })];
  assert.equal(coverageText(bridge(all, atDefaults()), all), '');
  assert.equal(coverageText(null, []), ALL, 'offline keeps the 1.1.0 coverage line');
});

test('sidebar accounts: at its lower bound (1) and upper bound (3) it moves where the widget starts counting', async () => {
  const { compactView } = await view();
  let v = compactView(bridge(twelve, withSettings({ 'sidebar-accounts': 1, 'expected-providers': ['openai'] })), false, NOW);
  assert.deepEqual([v.rows.length, v.more, v.moreText], [1, 11, '+11 more']);
  v = compactView(bridge(twelve, withSettings({ 'sidebar-accounts': 3, 'expected-providers': ['openai'] })), false, NOW);
  assert.deepEqual([v.rows.length, v.more, v.moreText], [3, 9, '+9 more']);
  v = compactView(bridge(twelve.slice(0, 2), withSettings({ 'sidebar-accounts': 1, 'expected-providers': ['openai'] })), false, NOW);
  assert.deepEqual([v.rows.length, v.more, v.moreText], [1, 1, '+1 more']);
  // The truncation notice still rides along with a smaller cap.
  v = compactView(bridge(twelve.slice(0, 2), withSettings({ 'sidebar-accounts': 1, 'expected-providers': ['openai'] }), true), false, NOW);
  assert.equal(v.moreText, '+1 more (more exist)');
});

test('expected providers: none, one and all change which providers the full page names, never which accounts are shown', async () => {
  const { coverageText, compactView } = await view();
  const openaiOnly = [account('openai', 'a')];
  const set = (providers) => bridge(openaiOnly, withSettings({ 'sidebar-accounts': 3, 'expected-providers': providers }));
  assert.equal(coverageText(set([]), []), '', 'nothing expected, nothing named');
  assert.equal(coverageText(set(['claude-code']), openaiOnly), 'No reporter accounts discovered for: Claude Code.');
  assert.equal(coverageText(set(['openai']), openaiOnly), '', 'an expected provider that reports is not named');
  // Order follows the plugin's provider order, not the order the setting lists them in.
  assert.equal(coverageText(set(['claude-code', 'openai', 'github-copilot']), []), THREE);
  assert.equal(coverageText(set(['antigravity', 'claude-code', 'openai', 'github-copilot']), []), ALL);
  // A provider left out is still shown when it reports.
  const v = compactView(set(['claude-code']), false, NOW);
  assert.deepEqual(v.rows.map((r) => r.provider), ['openai']);
});

test('a missing, malformed or out-of-bounds setting uses the built-in default, and the connection line says so', async () => {
  const { compactView, connectionText, coverageText, readSettings, SETTINGS_NOTICE } = await view();
  assert.equal(readSettings(bridge([], atDefaults())).status, 'host');
  const OPENAI = 'No reporter accounts discovered for: OpenAI.';
  // [settings member, status, rows the sidebar draws, coverage line with no accounts]
  const cases = {
    'no settings member (a host before E380 Stage 1)': [undefined, 'absent', 3, ALL],
    'settings without the keys (manifest installed without the schema)': [{ values: {}, sources: {} }, 'absent', 3, ALL],
    'one key missing': [withSettings({ 'sidebar-accounts': 1 }), 'absent', 1, ALL],
    'settings is not an object': ['3', 'invalid', 3, ALL],
    'settings is null': [null, 'invalid', 3, ALL],
    'values is an array': [{ values: [3] }, 'invalid', 3, ALL],
    'rows below the bound': [withSettings({ 'sidebar-accounts': 0, 'expected-providers': ['openai'] }), 'invalid', 3, OPENAI],
    'rows above the bound': [withSettings({ 'sidebar-accounts': 4, 'expected-providers': ['openai'] }), 'invalid', 3, OPENAI],
    'rows fractional': [withSettings({ 'sidebar-accounts': 2.5, 'expected-providers': ['openai'] }), 'invalid', 3, OPENAI],
    'rows as a string': [withSettings({ 'sidebar-accounts': '2', 'expected-providers': ['openai'] }), 'invalid', 3, OPENAI],
    'providers not a list': [withSettings({ 'sidebar-accounts': 2, 'expected-providers': 'openai' }), 'invalid', 2, ALL],
    'providers duplicated': [withSettings({ 'sidebar-accounts': 2, 'expected-providers': ['openai', 'openai'] }), 'invalid', 2, ALL],
    'providers unknown': [withSettings({ 'sidebar-accounts': 2, 'expected-providers': ['not-a-provider'] }), 'invalid', 2, ALL],
  };
  for (const [name, [settings, status, rows, coverage]] of Object.entries(cases)) {
    const b = bridge(twelve, settings);
    assert.equal(readSettings(b).status, status, name);
    assert.equal(compactView(b, false, NOW).rows.length, rows, name + ': rows');
    assert.equal(coverageText(b, []), coverage, name + ': coverage');
    assert.equal(connectionText(b, false), 'Connected to RelayHall · ' + SETTINGS_NOTICE[status], name);
  }
  // Out-of-bounds rows fall back to 3 even when the providers value is readable (and is honoured).
  const mixed = bridge(twelve, withSettings({ 'sidebar-accounts': 9, 'expected-providers': ['claude-code'] }));
  assert.equal(compactView(mixed, false, NOW).rows.length, 3);
  assert.equal(coverageText(mixed, []), 'No reporter accounts discovered for: Claude Code.');
  // Offline says nothing about settings: nothing is connected.
  assert.equal(connectionText(bridge([], 'garbage'), true), 'Offline — waiting for RelayHall');
  // The sidebar never grows a notice: it has no status line to put one in.
  assert.deepEqual(compactView(bridge(twelve, 'garbage'), false, NOW), compactView(bridge(twelve, atDefaults()), false, NOW));
});

test('a bad settings member never rejects the quota data', async () => {
  const { acceptMessage } = await import('../public/model.mjs');
  const parent = {};
  const payload = bridge([account('openai', 'a')], 'garbage');
  const event = { origin: 'https://host', source: parent, data: { type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits', payload } };
  assert.ok(acceptMessage(event, 'https://host', parent));
});

test('one version, 1.8.0, across the package, the manifest, the image tag and /health', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.equal(pkg.version, '1.8.0');
  assert.equal(manifest.version, '1.8.0');
  assert.equal(manifest.docker.image, 'relayhall-usage-limits:1.8.0');
  assert.match(server, /service:'usage-limits',version:'1\.8\.0'/);
});
