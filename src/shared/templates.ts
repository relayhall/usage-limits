import type {
  ActionOnBlock,
  BudgetProvider,
  BurnPlanMode,
  MeasureKind,
  MonthlyMode,
  PeriodKind,
  TelemetrySelector,
  WindowSelector,
  WorkingDaysWeights,
} from './types.js';

export type BudgetTemplateId =
  | 'rotated-weekly-free-accounts'
  | 'monthly-plan-mon-fri'
  | 'automation-daily-token-cap';

export interface WorkingDayHint {
  /** Mon..Sun weights (7 elements, Monday index 0 .. Sunday index 6). */
  monFriWeights: readonly [number, number, number, number, number, number, number];
  workingDaysPer30: number;
  perWorkingDayPct: number;
}

export interface BudgetTemplateDefinition {
  id: BudgetTemplateId;
  name: string;
  description: string;
  previewNote: string;
  provider: BudgetProvider;
  measureKind: MeasureKind;
  telemetrySelector: TelemetrySelector | null;
  allowanceAmount: number | null;
  windowSelector: WindowSelector;
  periodKind: PeriodKind;
  monthlyMode: MonthlyMode;
  workingDaysWeights: WorkingDaysWeights | null;
  allowancePct: number;
  burnPlanMode: BurnPlanMode;
  pacePercent: number;
  targetDays: number;
  burstEnabled: boolean;
  burstWindowHours: number;
  burstDayFraction: number;
  actionOnBlock: ActionOnBlock;
  agentsOnly: boolean;
  workingDayHint: WorkingDayHint | null;
}

/**
 * Ratified starter templates (Budgets design E492 §4.3, §7 & §9).
 * Pre-fill the budget editor form with clean defaults and preview notes.
 */
export const BUDGET_TEMPLATES: readonly BudgetTemplateDefinition[] = Object.freeze([
  {
    id: 'rotated-weekly-free-accounts',
    name: 'Rotated weekly free accounts',
    description: 'Burn a weekly provider quota across rotated accounts at 300% of even pace (~2.3 days).',
    previewNote: '300% of even pace → the weekly allowance lasts about 2.3 days',
    provider: 'claude-code',
    measureKind: 'provider_quota',
    telemetrySelector: null,
    allowanceAmount: null,
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'provider_reset',
    monthlyMode: 'rolling_30d',
    workingDaysWeights: null,
    allowancePct: 100,
    burnPlanMode: 'pace_percent',
    pacePercent: 300,
    targetDays: Math.round((7 / 3) * 1_000_000) / 1_000_000,
    burstEnabled: true,
    burstWindowHours: 3,
    burstDayFraction: 0.5,
    actionOnBlock: 'hold_connector',
    agentsOnly: false,
    workingDayHint: null,
  },
  {
    id: 'monthly-plan-mon-fri',
    name: 'Monthly plan, Mon–Fri',
    description: 'Monthly provider quota paced across weekday working days (Mon–Fri only).',
    previewNote: 'Last 30 days, Mon–Fri only → about 4.8% per working day',
    provider: 'claude-code',
    measureKind: 'provider_quota',
    telemetrySelector: null,
    allowanceAmount: null,
    windowSelector: { mode: 'provider_weekly' },
    periodKind: 'monthly',
    monthlyMode: 'rolling_30d',
    workingDaysWeights: [0, 1, 1, 1, 1, 1, 0],
    allowancePct: 100,
    burnPlanMode: 'target_days',
    pacePercent: 100,
    targetDays: 30,
    burstEnabled: true,
    burstWindowHours: 3,
    burstDayFraction: 0.5,
    actionOnBlock: 'hold_connector',
    agentsOnly: false,
    workingDayHint: {
      monFriWeights: [1, 1, 1, 1, 1, 0, 0],
      workingDaysPer30: 21,
      perWorkingDayPct: 4.8,
    },
  },
  {
    id: 'automation-daily-token-cap',
    name: 'Automation daily token cap',
    description: 'Daily telemetry token cap (1,000,000 total tokens) with 50% in 3 h burst block.',
    previewNote: "50% of the day's cap in 3 h",
    provider: 'custom',
    measureKind: 'telemetry_tokens',
    telemetrySelector: { tokenKind: 'total' },
    allowanceAmount: 1_000_000,
    windowSelector: { mode: 'telemetry' },
    periodKind: 'daily',
    monthlyMode: 'rolling_30d',
    workingDaysWeights: null,
    allowancePct: 100,
    burnPlanMode: 'pace_percent',
    pacePercent: 100,
    targetDays: 1,
    burstEnabled: true,
    burstWindowHours: 3,
    burstDayFraction: 0.5,
    actionOnBlock: 'hold_connector',
    agentsOnly: false,
    workingDayHint: null,
  },
]);

export function getBudgetTemplate(id: string | null | undefined): BudgetTemplateDefinition | null {
  if (!id) return null;
  return BUDGET_TEMPLATES.find((t) => t.id === id) ?? null;
}
