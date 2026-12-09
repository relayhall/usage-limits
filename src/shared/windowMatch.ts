import type { BudgetProvider, QuotaObservationPoint, WindowSelector } from './types.js';

/**
 * Provider quota window matching (Ratified Budgets design E492 §3.3 N3, §4.2,
 * and Owner Ruling E482):
 *  - Unit check: percent windows only (`unit === 'percent'` and `limit === 100`,
 *    `0 <= used <= 100`). Non-percent windows (`tokens`, `requests`, `credits`)
 *    never match a provider quota percentage budget.
 *  - `claude-code` weekly (`provider_weekly`): `windowId === 'seven_day'` only;
 *    per-model windows (such as `seven_day_sonnet` or `"Weekly · Fable"`) stay ignored.
 *  - `openai` weekly (`provider_weekly`, E482):
 *      * when a window `label` is present, matches case-insensitive `'weekly'` in
 *        `label`, whatever `windowId` is (`quota-…-primary`, `quota-…-secondary`, etc.);
 *      * when `label` is absent on a raw Core `usage_quota_observations` row
 *        (slice H2, `ConnectorHoldEnrolmentService.observations`), matches
 *        `durationMinutes === 10080` or case-insensitive `'weekly'` in `windowId`.
 *  - Explicit `window_id` selector: matches exact `windowId` (still requiring
 *    valid percent unit and limit 100).
 */
export function isPercentQuotaReading(obs: Pick<QuotaObservationPoint, 'unit' | 'limit' | 'used'>): boolean {
  return (
    obs.unit === 'percent' &&
    typeof obs.limit === 'number' &&
    obs.limit === 100 &&
    typeof obs.used === 'number' &&
    Number.isFinite(obs.used) &&
    obs.used >= 0 &&
    obs.used <= 100
  );
}

export function matchesProviderQuotaWindow(
  obs: QuotaObservationPoint,
  target: {
    connectorId: string;
    provider: BudgetProvider;
    providerAccountId?: string | null;
    windowSelector: WindowSelector;
  },
): boolean {
  if (obs.connectorId !== target.connectorId) return false;
  if (obs.provider !== target.provider) return false;
  if (target.providerAccountId && obs.providerAccountId !== target.providerAccountId) return false;
  if (!isPercentQuotaReading(obs)) return false;

  const selector = target.windowSelector;
  if (selector.mode === 'window_id') {
    return Boolean(selector.windowId) && obs.windowId === selector.windowId;
  }

  // `provider_weekly` mode (E482 + H2 durationMinutes)
  if (target.provider === 'claude-code') {
    return obs.windowId === 'seven_day';
  }
  if (target.provider === 'openai') {
    if (typeof obs.label === 'string' && obs.label.trim().length > 0) {
      return /weekly/i.test(obs.label);
    }
    return obs.durationMinutes === 10080 || /weekly/i.test(obs.windowId);
  }
  return false;
}
