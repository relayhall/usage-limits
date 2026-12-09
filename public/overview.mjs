/**
 * The Overview tab's usage rollups and budgets strip (1.8.0, telemetry design
 * v3 section 3.4 item 5). Pure and DOM-free, like view.mjs, so the honesty
 * rules are testable directly:
 *  - every figure comes from the bridge's `telemetryStats` member (core
 *    pluginHost, schema `rh.plugin.telemetry-stats/1`) or from this plugin's
 *    own budgets list; nothing is estimated, summed across conventions or
 *    filled in;
 *  - a missing or unreadable member is a SENTENCE without a digit, never a 0:
 *    "not available" and "none used" are different statements;
 *  - money stays the string Core sent, with its currency and basis.
 */
import { PROVIDERS } from './model.mjs';

export const ROLLUP_SCHEMA = 'rh.plugin.telemetry-stats/1';

/** Why there are no rollups, in words; deliberately free of digits. */
export const ROLLUP_ABSENT = {
  absent: 'Session and model usage is not available: RelayHall sent no telemetry statistics to this page.',
  invalid: 'Session and model usage is not available: RelayHall sent statistics this page cannot read.',
};

/** Why there is no budgets strip, in words; deliberately free of digits. */
export const BUDGETS_ABSENT = {
  loading: 'Budgets: reading…',
  unavailable: 'Budgets summary not available.',
};

/** Rows shown per breakdown; the rest are counted, never dropped silently. */
export const ROLLUP_ROWS = 12;

const count = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const text = (x) => typeof x === 'string' && x.length > 0 && x.length <= 200;
const optText = (x) => x === null || text(x);
const list = (x, max = 1000) => Array.isArray(x) && x.length <= max;

const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
export const tokens = (n) => numbers.format(n);

/** "3h 12m", "12m", "45s" or "< 1s": whole units, rounded down. */
export function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return ms > 0 ? '< 1s' : '0s';
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${s}s`;
}

const EFFORT_WORD = (e) => (e === null ? 'not stated' : e);

function validTotals(t) {
  return !!t && typeof t === 'object' && ['events', 'sessions', 'requests', 'inputTokens', 'outputTokens',
    'cachedReadTokens', 'reasoningTokens', 'totalTokens', 'allTokens', 'allTokensUnknownConvention']
    .every((k) => count(t[k]));
}
const validModel = (r) => !!r && optText(r.provider) && optText(r.model) && count(r.events) && count(r.allTokens);
const validEffort = (r) => !!r && optText(r.effort) && count(r.sessions);
const validCost = (r) => !!r && optText(r.currency) && text(r.basis) && typeof r.amount === 'string'
  && /^\d{1,15}(\.\d{1,12})?$/.test(r.amount) && count(r.events);
const validBreakdown = (r) => !!r && text(r.connectorId) && text(r.sourceProduct) && optText(r.provider)
  && optText(r.model) && list(r.efforts, 16) && r.efforts.every(text) && count(r.sessions) && count(r.events)
  && count(r.allTokens) && count(r.durationMs);
const validHealth = (r) => !!r && text(r.connectorId) && text(r.status) && list(r.reasonCodes, 64) && r.reasonCodes.every(text);

/**
 * The rollups for the Overview tab, or the reason there are none. All tokens
 * are Core's (each token once, by its provider's convention); the part whose
 * convention Core does not know is stated beside it, not hidden.
 */
export function rollupView(bridge) {
  const s = bridge?.telemetryStats;
  if (s === undefined || s === null) return { state: 'absent', text: ROLLUP_ABSENT.absent };
  const ok = typeof s === 'object' && s.schemaVersion === ROLLUP_SCHEMA && count(s.windowDays) && s.windowDays > 0
    && validTotals(s.totals) && list(s.modelMix) && s.modelMix.every(validModel)
    && list(s.effortMix) && s.effortMix.every(validEffort) && list(s.cost) && s.cost.every(validCost)
    && list(s.byConnectorProductModel) && s.byConnectorProductModel.every(validBreakdown)
    && (s.adapterHealth === undefined || (list(s.adapterHealth) && s.adapterHealth.every(validHealth)));
  if (!ok) return { state: 'invalid', text: ROLLUP_ABSENT.invalid };

  const t = s.totals;
  const durationMs = s.byConnectorProductModel.reduce((sum, r) => sum + r.durationMs, 0);
  const products = new Map();
  for (const r of s.byConnectorProductModel) {
    const p = products.get(r.sourceProduct) ?? { product: r.sourceProduct, models: new Set(), efforts: new Set(), events: 0, allTokens: 0, durationMs: 0 };
    if (r.model) p.models.add(r.model);
    for (const e of r.efforts) p.efforts.add(e);
    p.events += r.events; p.allTokens += r.allTokens; p.durationMs += r.durationMs;
    products.set(r.sourceProduct, p);
  }
  const productRows = [...products.values()]
    .sort((a, b) => b.allTokens - a.allTokens || a.product.localeCompare(b.product))
    .map((p) => ({
      product: p.product,
      label: PROVIDERS[p.product] ?? p.product,
      models: [...p.models].sort(),
      efforts: [...p.efforts].sort(),
      events: p.events,
      allTokens: p.allTokens,
      durationMs: p.durationMs,
    }));
  const models = s.modelMix.map((r) => ({
    label: [r.provider, r.model].filter(Boolean).join(' · ') || 'model not stated',
    events: r.events,
    allTokens: r.allTokens,
  }));
  return {
    state: 'ok',
    windowDays: s.windowDays,
    observedAt: typeof s.observedAt === 'string' ? s.observedAt : null,
    totals: [
      ['Sessions', tokens(t.sessions)],
      ['Events', tokens(t.events)],
      ['Requests', tokens(t.requests)],
      ['Input tokens', tokens(t.inputTokens)],
      ['Output tokens', tokens(t.outputTokens)],
      ['Cached read tokens', tokens(t.cachedReadTokens)],
      ['Reasoning tokens', tokens(t.reasoningTokens)],
      ['All tokens', tokens(t.allTokens)],
      ['Duration (summed)', duration(durationMs)],
    ],
    unknownConvention: t.allTokensUnknownConvention > 0
      ? `${tokens(t.allTokensUnknownConvention)} of the All tokens come from rows whose token convention is unknown (counted as input + output).`
      : null,
    products: productRows.slice(0, ROLLUP_ROWS),
    productsMore: Math.max(0, productRows.length - ROLLUP_ROWS),
    models: models.slice(0, ROLLUP_ROWS),
    modelsMore: Math.max(0, models.length - ROLLUP_ROWS),
    efforts: s.effortMix.map((r) => `${EFFORT_WORD(r.effort)}: ${tokens(r.sessions)} ${r.sessions === 1 ? 'session' : 'sessions'}`),
    cost: s.cost.map((r) => `${r.amount} ${r.currency ?? '(currency not stated)'} · ${r.basis}`),
    truncated: s.breakdownTruncated === true,
    health: (s.adapterHealth ?? []).filter((h) => h.status !== 'healthy')
      .map((h) => `Reporter ${h.connectorId.slice(0, 8)}: ${h.status}${h.reasonCodes.length ? ' (' + h.reasonCodes.join(', ') + ')' : ''}`),
  };
}

const STATE_WORDS = [
  ['on_plan', 'on plan'],
  ['warning', 'warning'],
  ['blocked', 'blocked'],
  ['stale', 'stale'],
  ['not_measured', 'not measured'],
];

/**
 * The Active Budgets strip from this plugin's own `GET /api/budgets` answer,
 * or the reason there is none. Only ENABLED budgets are counted.
 */
export function budgetsSummary(answer) {
  if (answer === undefined) return BUDGETS_ABSENT.loading;
  const budgets = answer?.budgets;
  if (!Array.isArray(budgets) || !budgets.every((b) => b && typeof b === 'object' && typeof b.enabled === 'boolean')) {
    return BUDGETS_ABSENT.unavailable;
  }
  const active = budgets.filter((b) => b.enabled);
  if (!active.length) return 'Budgets: none active.';
  const parts = STATE_WORDS.map(([state, word]) => [word, active.filter((b) => b.currentState === state).length])
    .filter(([, n]) => n > 0).map(([word, n]) => `${n} ${word}`);
  return `Budgets: ${active.length} active${parts.length ? ' · ' + parts.join(' · ') : ''}.`;
}
