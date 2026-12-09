import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  calculateBurnPlan,
  computePlanLinesAt,
  paceFromTargetDays,
  targetDaysFromPace,
} from '../shared/calculator.js';
import { matchesProviderQuotaWindow } from '../shared/windowMatch.js';

describe('Burn calculator & widening margins (C6, design §4.2–4.3)', () => {
  it('computes 300% weekly rotation plan ("300% = ~2.3 days", 42.9%/day, +42.9/+85.7 margins, 21.4 burst)', () => {
    const res = calculateBurnPlan({
      periodKind: 'provider_reset',
      windowDurationMinutes: 10080,
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 300,
    });

    expect(res.periodDays).toBe(7);
    expect(res.targetDays).toBeCloseTo(7 / 3, 5);
    expect(res.dailyShareOfAllowancePct).toBeCloseTo(42.8571, 3);
    expect(res.defaultWarnMarginPts).toBeCloseTo(42.8571, 3);
    expect(res.defaultBlockMarginPts).toBeCloseTo(85.7143, 3);
    expect(res.burstLimitPct).toBeCloseTo(21.4286, 3);
    expect(res.burstHourlyRatePct).toBeCloseTo(7.1429, 3);

    expect(res.summaryBadge).toBe('300% = ~2.3 days');
    expect(res.durationSentence).toBe('300% of even pace → the weekly allowance lasts about 2.3 days');
    expect(res.dailyShareSentence).toBe('300% of even pace = 42.9% of the weekly allowance per day');
    expect(res.burstSentence).toContain('Bursts above 21.4 points in 3 h (7.1%/h) are held');
  });

  it('computes weekly 100% even pace (+14.3 warn, +28.6 block, 7.1 pts in 3 h burst)', () => {
    const res = calculateBurnPlan({
      periodKind: 'weekly',
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
    });

    expect(res.summaryBadge).toBe('100% = 7 days');
    expect(res.defaultWarnMarginPts).toBeCloseTo(14.2857, 3);
    expect(res.defaultBlockMarginPts).toBeCloseTo(28.5714, 3);
    expect(res.burstLimitPct).toBeCloseTo(7.1429, 3);
    expect(res.burstHourlyRatePct).toBeCloseTo(2.381, 2);
  });

  it('uses fixed 10 / 25 point margins for plans of 1 day or less (C6)', () => {
    const daily = calculateBurnPlan({
      periodKind: 'daily',
      allowancePct: 100,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
    });
    expect(daily.defaultWarnMarginPts).toBe(10);
    expect(daily.defaultBlockMarginPts).toBe(25);
    expect(daily.burstLimitPct).toBe(50);

    const fastWeekly = calculateBurnPlan({
      periodKind: 'weekly',
      allowancePct: 100,
      burnPlanMode: 'target_days',
      targetDays: 0.8,
    });
    expect(fastWeekly.defaultWarnMarginPts).toBe(10);
    expect(fastWeekly.defaultBlockMarginPts).toBe(25);
  });

  it('couples pacePercent and targetDays symmetrically and caps blockLine at effective allowance', () => {
    expect(targetDaysFromPace(7, 200)).toBe(3.5);
    expect(paceFromTargetDays(7, 3.5)).toBe(200);

    const plan = calculateBurnPlan({
      periodKind: 'weekly',
      allowancePct: 80,
      burnPlanMode: 'pace_percent',
      pacePercent: 100,
    });
    const resetMs = Date.parse('2026-11-20T00:00:00.000Z');
    const nowMs = resetMs - 1 * 86_400_000; // 6 of 7 days elapsed -> expected 68.57%
    const lines = computePlanLinesAt({
      plan,
      nowMs,
      resetsAt: new Date(resetMs).toISOString(),
    });
    expect(lines.expectedPct).toBeCloseTo(68.5714, 3);
    expect(lines.warnLinePct).toBe(80);
    expect(lines.blockLinePct).toBe(80);
  });
});

describe('Provider quota window matching (Owner Ruling E482 & H2)', () => {
  const CONN = '11111111-1111-4111-8111-111111111111';

  it('matches OpenAI weekly windows case-insensitively by label regardless of windowId, and enforces percent unit check (E482)', () => {
    const target = {
      connectorId: CONN,
      provider: 'openai' as const,
      windowSelector: { mode: 'provider_weekly' as const },
    };

    // Production Codex shape: id `quota-...-primary`, label `codex weekly`
    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-57de4cf40144bdf7d000-primary',
          label: 'codex weekly',
          used: 42,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(true);

    // Secondary / mixed-case label
    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'arbitrary-slot-id',
          label: 'GPT-5 · WEEKLY quota',
          used: 15,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(true);

    // Non-weekly label is rejected even if durationMinutes says 10080
    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-57de4cf40144bdf7d000-primary',
          label: 'codex 300 minutes',
          durationMinutes: 10080,
          used: 15,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(false);

    // Unit check: non-percent unit (`tokens`, `requests`, `credits`) or limit !== 100 is rejected!
    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-57de4cf40144bdf7d000-primary',
          label: 'codex weekly',
          used: 42,
          limit: 100,
          unit: 'tokens',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(false);

    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-57de4cf40144bdf7d000-primary',
          label: 'codex weekly',
          used: 42,
          limit: 200,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(false);

    // Raw Core H2 observation row (no label column, durationMinutes = 10080)
    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'openai',
          providerAccountId: 'acct-1',
          windowId: 'quota-57de4cf40144bdf7d000-primary',
          label: null,
          durationMinutes: 10080,
          used: 33,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(true);
  });

  it('matches Claude Code seven_day window only and ignores per-model weekly windows (E482)', () => {
    const target = {
      connectorId: CONN,
      provider: 'claude-code' as const,
      windowSelector: { mode: 'provider_weekly' as const },
    };

    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'claude-code',
          providerAccountId: 'ant-1',
          windowId: 'seven_day',
          label: 'Weekly',
          used: 55,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(true);

    expect(
      matchesProviderQuotaWindow(
        {
          connectorId: CONN,
          provider: 'claude-code',
          providerAccountId: 'ant-1',
          windowId: 'seven_day_sonnet',
          label: 'Weekly · Fable',
          used: 95,
          limit: 100,
          unit: 'percent',
          observedAt: '2026-11-18T07:00:00.000Z',
        },
        target,
      ),
    ).toBe(false);
  });

  it('validates plugin.json against RelayHall rh.plugin/1 host contract invariants', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../../plugin.json', import.meta.url), 'utf8'));
    expect(manifest.schema_version).toBe('rh.plugin/1');
    expect(manifest.name).toBe('usage-limits');
    expect(manifest.relayhall.api_version).toBe(1);
    expect(manifest.relayhall.trust).toBe('installed');
    expect(manifest.relayhall.min_version).toBe('1.0.0-beta.113');
    expect(manifest.api.base_path).toBe('/plugins/usage-limits');

    for (const rule of manifest.api.allow) {
      expect(rule.path === '/' || !rule.path.endsWith('/')).toBe(true);
      const writes = rule.methods.some((m: string) => !['GET', 'HEAD'].includes(m));
      if (writes) {
        expect(rule.capability).toBe(rule.path.startsWith('/api/admin') ? 'admin' : 'manage');
      }
    }
  });
});
