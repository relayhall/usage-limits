/**
 * Usage Limits 1.8.0 (telemetry design v3 section 3.4 item 2, E961(c)): the
 * `antigravity` provider and the `all` token kind, without a database.
 *  - extractTokenCount('all') counts Core's All tokens, and an hour without the
 *    figure (cached before migration 005, or from an older Core) counts
 *    input + output as a floor, never less and never an invented cache share;
 *  - the Core rollup parser carries allTokens, reads an absent one as 0 and
 *    drops an hour whose allTokens is malformed, like any other count;
 *  - budget validation admits provider antigravity with a telemetry measure
 *    and refuses a quota-percent measure on it (E978 item 1: TQ1 unsupported);
 *  - the editor offers both new values.
 */
import { describe, expect, it } from 'vitest';
import { parseTelemetryRollups } from '../core/coreHoldsClient.js';
import { BudgetValidationError, normalizeBudgetInput } from '../db/store.js';
import { extractTokenCount } from '../evaluator/evaluateBudget.js';
import type { TelemetryHourRollupPoint, TokenKind } from '../shared/types.js';

const CONN = '11111111-2222-4333-8444-555555555555';

const hour = (over: Partial<TelemetryHourRollupPoint> = {}): TelemetryHourRollupPoint => ({
  connectorId: CONN,
  hour: '2026-11-24T10:00:00.000Z',
  events: 4,
  requests: 4,
  inputTokens: 1_000,
  outputTokens: 200,
  cachedReadTokens: 5_000,
  cachedWriteTokens: 0,
  reasoningTokens: 50,
  toolTokens: 0,
  totalTokens: 1_200,
  allTokens: 6_200,
  ...over,
});

describe('extractTokenCount: the all token kind', () => {
  it('counts Core All tokens (additive cache included) where Core sent them', () => {
    expect(extractTokenCount(hour(), 'all')).toBe(6_200);
    expect(extractTokenCount(hour(), 'total')).toBe(1_200);
  });

  it('counts input + output as a floor for an hour without the figure, never less, never more', () => {
    expect(extractTokenCount(hour({ allTokens: 0 }), 'all')).toBe(1_200);
    // A row built by an older module that never set the field at all.
    const legacy = hour();
    delete (legacy as Partial<TelemetryHourRollupPoint>).allTokens;
    expect(extractTokenCount(legacy, 'all')).toBe(1_200);
  });

  it('a genuinely empty hour is zero, not a floor of something', () => {
    expect(extractTokenCount(hour({ inputTokens: 0, outputTokens: 0, totalTokens: 0, allTokens: 0 }), 'all')).toBe(0);
  });

  it('every other kind is unchanged', () => {
    const kinds: Array<[TokenKind, number]> = [
      ['input', 1_000], ['output', 200], ['cached_read', 5_000], ['cached_write', 0], ['reasoning', 50], ['tool', 0],
    ];
    for (const [kind, want] of kinds) expect(extractTokenCount(hour(), kind)).toBe(want);
  });
});

describe('parseTelemetryRollups: allTokens', () => {
  const core = (h: Record<string, unknown>) => parseTelemetryRollups({ hours: [{ connectorId: CONN, hour: '2026-11-24T10:00:00Z', ...h }], cost: [] });

  it('carries Core allTokens next to totalTokens', () => {
    const parsed = core({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 100, allTokens: 115, totalTokens: 15 });
    expect(parsed.hours).toHaveLength(1);
    expect(parsed.hours[0]).toMatchObject({ totalTokens: 15, allTokens: 115 });
  });

  it('reads an absent allTokens (an older Core) as 0, so the evaluator uses the floor', () => {
    const parsed = core({ inputTokens: 10, outputTokens: 5 });
    expect(parsed.hours[0].allTokens).toBe(0);
    expect(extractTokenCount(parsed.hours[0], 'all')).toBe(15);
  });

  it('drops an hour whose allTokens is malformed, like any other malformed count', () => {
    for (const bad of [-1, 'lots', Number.NaN, { n: 1 }]) {
      expect(core({ inputTokens: 10, outputTokens: 5, allTokens: bad }).hours).toEqual([]);
    }
  });
});

describe('budget validation: provider antigravity and tokenKind all', () => {
  const base = {
    name: 'Antigravity tokens',
    connectorId: CONN,
    provider: 'antigravity' as const,
    periodKind: 'daily' as const,
  };

  it('admits an Antigravity telemetry_tokens budget counting all tokens', () => {
    const n = normalizeBudgetInput({
      ...base,
      measureKind: 'telemetry_tokens',
      telemetrySelector: { tokenKind: 'all' },
      allowanceAmount: 1_000_000,
    });
    expect(n.provider).toBe('antigravity');
    expect(n.telemetrySelector).toEqual({ tokenKind: 'all' });
  });

  it('refuses a quota-percent budget on Antigravity: its quota is unsupported (E978 item 1)', () => {
    let caught: unknown;
    try {
      normalizeBudgetInput({ ...base, measureKind: 'provider_quota', periodKind: 'weekly' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetValidationError);
    expect((caught as BudgetValidationError).code).toBe('BUDGET_PROVIDER_QUOTA_UNSUPPORTED');
  });

  it('still refuses an unknown token kind and an unknown provider', () => {
    expect(() => normalizeBudgetInput({
      ...base, measureKind: 'telemetry_tokens', telemetrySelector: { tokenKind: 'everything' as TokenKind }, allowanceAmount: 1,
    })).toThrow(BudgetValidationError);
    expect(() => normalizeBudgetInput({
      ...base, provider: 'gemini' as never, measureKind: 'telemetry_tokens', telemetrySelector: { tokenKind: 'all' }, allowanceAmount: 1,
    })).toThrow(BudgetValidationError);
  });
});
