import { buildBurnChartModel } from '../shared/burnChart.js';
import {
  calculateBurnPlan,
  DEFAULT_QUIET_END_MINUTE,
  DEFAULT_QUIET_RESERVE_PCT,
  DEFAULT_QUIET_START_MINUTE,
  formatMeasureAmount,
  formatOneDecimal,
  paceFromTargetDays,
  resolvePeriodDays,
  targetDaysFromPace,
} from '../shared/calculator.js';
import { BUDGET_TEMPLATES, getBudgetTemplate } from '../shared/templates.js';
import type {
  ActionOnBlock,
  BudgetDefinition,
  BudgetGroup,
  BudgetOverride,
  BudgetProvider,
  BudgetState,
  BudgetWarning,
  BurnPlanMode,
  EnrolmentStatusView,
  EvaluatorHeartbeatStatus,
  GroupBlockScope,
  GroupPoolSnapshot,
  MeasureKind,
  MonthlyMode,
  OwnerKind,
  PeriodKind,
  PreparedCoreRelease,
  TelemetrySelector,
  TokenKind,
  WindowSelector,
} from '../shared/types.js';
import { validateWebhookUrlSyntax, WebhookUrlError } from '../shared/webhookUrl.js';

export interface BridgeConnectorCandidate {
  connectorId: string;
  label: string;
  provider: BudgetProvider;
  providerAccountId?: string;
  windows?: Array<{ id: string; label: string; unit: string; limit: number; durationMinutes?: number }>;
}

export interface CoreConnectorCandidate {
  connectorId: string;
  handle: string;
  displayName: string | null;
  serviceSlug?: string | null;
  serviceName?: string | null;
}

export interface AdminOverviewPayload {
  admin: boolean;
  readOnlyByDefault: boolean;
  canEdit: boolean;
  budgets: BudgetDefinition[];
  groups: BudgetGroup[];
  warnings: BudgetWarning[];
}

export interface BudgetsWorkspaceApi {
  fetchState: () => Promise<{
    enrolment: EnrolmentStatusView;
    connectors: CoreConnectorCandidate[];
    budgets: BudgetDefinition[];
    groups?: BudgetGroup[];
    warnings?: BudgetWarning[];
    heartbeat?: EvaluatorHeartbeatStatus | null;
  }>;
  saveEnrolment: (secret: string) => Promise<{ enrolment: EnrolmentStatusView; warning?: string | null }>;
  removeEnrolment: () => Promise<{ enrolment: EnrolmentStatusView }>;
  saveBudget: (input: Record<string, unknown>, editingId: string | null) => Promise<{ budget: BudgetDefinition }>;
  deleteBudget: (id: string) => Promise<void>;
  checkWriteCapable?: () => Promise<boolean>;
  fetchWarnings?: () => Promise<{
    unseenCount: number;
    warnings: BudgetWarning[];
    heartbeat?: EvaluatorHeartbeatStatus | null;
  }>;
  markWarningSeen?: (warningId: string) => Promise<{ warning: BudgetWarning }>;
  fetchHeartbeat?: () => Promise<EvaluatorHeartbeatStatus>;
  saveGroup?: (input: Record<string, unknown>, editingGroupId: string | null) => Promise<{ group: BudgetGroup }>;
  deleteGroup?: (groupId: string) => Promise<void>;
  removeGroupMember?: (groupId: string, connectorId: string) => Promise<{ group: BudgetGroup }>;
  createOverride?: (
    budgetId: string,
    input: Record<string, unknown>,
  ) => Promise<{
    override: BudgetOverride;
    preparedRelease: PreparedCoreRelease | null;
    preparedReleases: PreparedCoreRelease[];
  }>;
  cancelOverride?: (overrideId: string) => Promise<{ override: BudgetOverride }>;
  fetchAdminOverview?: () => Promise<AdminOverviewPayload | null>;
  createAdminOverride?: (
    budgetId: string,
    input: Record<string, unknown>,
  ) => Promise<{
    override: BudgetOverride;
    preparedRelease: PreparedCoreRelease | null;
    preparedReleases: PreparedCoreRelease[];
  }>;
}

const STATE_LABELS: Record<BudgetState, string> = {
  on_plan: 'On plan',
  warning: 'Warning',
  blocked: 'Blocked (held)',
  stale: 'Stale',
  not_measured: 'Not measured',
};

const PROVIDER_LABELS: Record<BudgetProvider, string> = {
  'claude-code': 'Claude Code',
  openai: 'OpenAI (Codex)',
  'github-copilot': 'GitHub Copilot',
  custom: 'Custom',
  antigravity: 'Antigravity',
};

const TOKEN_KIND_OPTIONS: ReadonlyArray<readonly [TokenKind, string]> = [
  ['total', 'Total tokens (input + output)'],
  ['all', 'All tokens (incl. additive cache)'],
  ['input', 'Input tokens'],
  ['output', 'Output tokens'],
  ['cached_read', 'Cached read tokens'],
  ['cached_write', 'Cached write tokens'],
  ['reasoning', 'Reasoning tokens'],
  ['tool', 'Tool tokens'],
];

export const ALL_TOKENS_HELP =
  'Hours cached before Usage Limits 1.8.0 count only input + output tokens. Cached hours are kept for ' +
  'max(custom period + 2, 37) days, so a long custom-period budget can undercount for up to about 368 days ' +
  'after the upgrade, and a hold may fire late.';

export const CODEX_HONEST_NOTE =
  'Codex has no OTLP telemetry translation; its provider quota % measure works.';
export const TELEMETRY_N8_NOTE =
  'Telemetry rollups are per-Connector (Agent split exists only for Agent-credential OTLP envelopes).';

export const AGENTS_ONLY_DISCLOSURE =
  "Holds minted per-run Agents and refuses new Agent mints; requests using the Connector's own token directly keep working.";

const DAY_SHORT_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MON_FRI_WEIGHTS: readonly number[] = [0, 1, 1, 1, 1, 1, 0];

function minutesToTimeInput(minute: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.trunc(minute)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function timeInputToMinutes(raw: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function detectWorkingDaysMode(weights: readonly number[] | null | undefined): 'uniform' | 'mon_fri' | 'custom' {
  if (!weights || weights.length !== 7) return 'uniform';
  if (weights.every((w, idx) => Math.abs(w - MON_FRI_WEIGHTS[idx]) < 1e-6)) return 'mon_fri';
  return 'custom';
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function measureSummaryLabel(b: BudgetDefinition): string {
  if (b.measureKind === 'telemetry_tokens') {
    const sel = b.telemetrySelector;
    const tk = sel && 'tokenKind' in sel && typeof sel.tokenKind === 'string' ? sel.tokenKind : 'total';
    return `Tokens (${tk})`;
  }
  if (b.measureKind === 'telemetry_requests') {
    return 'Requests';
  }
  if (b.measureKind === 'telemetry_cost') {
    const sel = b.telemetrySelector;
    const cur = sel && 'currency' in sel && typeof sel.currency === 'string' ? sel.currency : 'USD';
    return `Cost (${cur})`;
  }
  return 'Quota %';
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function makeSvgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string | number>,
  text?: string,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderBurnChartSvg(
  doc: Document,
  model: ReturnType<typeof buildBurnChartModel>,
  testId: string,
): HTMLElement {
  const wrap = makeEl(doc, 'div', undefined, 'budgets-chart-wrap');
  const svg = makeSvgEl(doc, 'svg', {
    role: 'img',
    'data-testid': testId,
    viewBox: `0 0 ${model.width} ${model.height}`,
    'aria-label': model.ariaLabel,
    class: 'burn-chart-svg',
  });

  svg.append(makeSvgEl(doc, 'title', {}, model.title));
  svg.append(makeSvgEl(doc, 'desc', {}, model.description));

  const plotRight = model.width - model.padRight;
  const plotBottom = model.height - model.padBottom;
  const plotTop = model.padTop;
  const plotLeft = model.padLeft;

  // Horizontal grid + Y labels (0%, 50%, 100%)
  for (const pct of [0, 50, 100]) {
    if (pct > model.yMaxPct) continue;
    const y = Math.round((plotTop + (1 - pct / model.yMaxPct) * (plotBottom - plotTop)) * 10) / 10;
    svg.append(makeSvgEl(doc, 'line', { x1: plotLeft, y1: y, x2: plotRight, y2: y, class: 'burn-chart-grid' }));
    svg.append(makeSvgEl(doc, 'text', { x: plotLeft - 4, y: y + 3, 'text-anchor': 'end', class: 'burn-chart-label' }, `${pct}%`));
  }

  // Axes
  svg.append(
    makeSvgEl(doc, 'polyline', {
      points: `${plotLeft},${plotTop} ${plotLeft},${plotBottom} ${plotRight},${plotBottom}`,
      class: 'burn-chart-axis',
    }),
  );

  // Plan, Warn, Block, Used lines
  svg.append(makeSvgEl(doc, 'polyline', { points: model.planPoints, class: 'burn-chart-plan', 'data-series': 'plan' }));
  svg.append(makeSvgEl(doc, 'polyline', { points: model.warnPoints, class: 'burn-chart-warn', 'data-series': 'warn' }));
  svg.append(makeSvgEl(doc, 'polyline', { points: model.blockPoints, class: 'burn-chart-block', 'data-series': 'block' }));
  svg.append(makeSvgEl(doc, 'polyline', { points: model.usedPoints, class: 'burn-chart-used', 'data-series': 'used' }));

  if (model.usedPoint) {
    svg.append(
      makeSvgEl(doc, 'circle', {
        cx: model.usedPoint.cx,
        cy: model.usedPoint.cy,
        r: 3.5,
        class: 'burn-chart-used-dot',
        'data-series': 'used-marker',
      }),
    );
  }

  if (model.poolProjectionPoints) {
    svg.append(
      makeSvgEl(doc, 'polyline', {
        points: model.poolProjectionPoints,
        class: 'burn-chart-pool',
        'data-series': 'pool-projection',
      }),
    );
    if (model.poolResetMarkerX !== null) {
      svg.append(
        makeSvgEl(doc, 'line', {
          x1: model.poolResetMarkerX,
          y1: plotTop,
          x2: model.poolResetMarkerX,
          y2: plotBottom,
          class: 'burn-chart-reset-marker',
          'data-series': 'pool-reset',
        }),
      );
    }
  }

  svg.append(makeSvgEl(doc, 'text', { x: plotLeft, y: model.height - 6, class: 'burn-chart-label' }, 'Start'));
  svg.append(makeSvgEl(doc, 'text', { x: plotRight, y: model.height - 6, 'text-anchor': 'end', class: 'burn-chart-label' }, 'Period end'));

  const legend = makeEl(doc, 'div', undefined, 'burn-chart-legend');
  legend.append(
    makeEl(doc, 'span', 'Used'),
    makeEl(doc, 'span', 'Plan'),
    makeEl(doc, 'span', 'Warn'),
    makeEl(doc, 'span', 'Block'),
  );
  if (model.poolProjectionPoints) {
    legend.append(makeEl(doc, 'span', 'Pool runway projection'));
  }

  wrap.append(svg, legend);
  return wrap;
}

export function resolvePluginBasePath(pathname: string): string {
  const marker = '/plugins/usage-limits';
  const idx = pathname.indexOf(marker);
  if (idx >= 0) return pathname.slice(0, idx + marker.length);
  return '';
}

function isoToDatetimeLocalInZone(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 16);
  }
}

function datetimeLocalInZoneToIso(localVal: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localVal.trim());
  if (!m) {
    const parsed = Date.parse(localVal);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  const targetAsUtc = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] ?? '0'),
  );
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const offsetAt = (ms: number): number => {
      const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
      const zonedAsUtc = Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        Number(p.hour),
        Number(p.minute),
        Number(p.second),
      );
      return zonedAsUtc - ms;
    };
    let guess = targetAsUtc - offsetAt(targetAsUtc);
    guess = targetAsUtc - offsetAt(guess);
    return new Date(guess).toISOString();
  } catch {
    return new Date(targetAsUtc).toISOString();
  }
}

function defaultAnchorLocalInZone(nowMs: number, timeZone: string): string {
  const localStr = isoToDatetimeLocalInZone(new Date(nowMs).toISOString(), timeZone);
  return localStr ? `${localStr.slice(0, 10)}T00:00` : `${new Date(nowMs).toISOString().slice(0, 10)}T00:00`;
}

export function createDefaultBudgetsApi(basePath = ''): BudgetsWorkspaceApi {
  const base = basePath === '.' ? '' : basePath.replace(/\/+$/, '');
  const jsonReq = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg = typeof data.message === 'string' ? data.message : `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return data;
  };
  return {
    fetchState: async () => {
      const d = await jsonReq('/api/budgets');
      return {
        enrolment: (d.enrolment as EnrolmentStatusView) ?? {
          enrolled: false,
          holdConnectorId: null,
          keyHint: null,
          status: null,
          lastReadAt: null,
          lastErrorCode: null,
          updatedAt: null,
        },
        connectors: Array.isArray(d.connectors)
          ? (d.connectors as CoreConnectorCandidate[])
          : [],
        budgets: Array.isArray(d.budgets) ? (d.budgets as BudgetDefinition[]) : [],
        groups: Array.isArray(d.groups) ? (d.groups as BudgetGroup[]) : [],
      };
    },
    saveEnrolment: async (secret: string) => {
      let holdConnectorId: string | undefined;
      try {
        const coreRes = await fetch('/api/connector-holds/enrolment', { credentials: 'same-origin' });
        if (coreRes.ok) {
          const coreJson = (await coreRes.json()) as { enrolment?: { connectorId?: string | null } };
          const cid = coreJson?.enrolment?.connectorId;
          if (typeof cid === 'string' && cid.trim()) {
            holdConnectorId = cid.trim();
          }
        }
      } catch {
        // Standalone / unproxied environments omit holdConnectorId cleanly
      }
      const d = await jsonReq('/api/enrolment', {
        method: 'PUT',
        body: JSON.stringify(holdConnectorId ? { secret, holdConnectorId } : { secret }),
      });
      return {
        enrolment: d.enrolment as EnrolmentStatusView,
        warning: typeof d.warning === 'string' ? d.warning : null,
      };
    },
    removeEnrolment: async () => {
      const d = await jsonReq('/api/enrolment', { method: 'DELETE' });
      return { enrolment: d.enrolment as EnrolmentStatusView };
    },
    saveBudget: async (input: Record<string, unknown>, editingId: string | null) => {
      const d = await jsonReq(editingId ? `/api/budgets/${encodeURIComponent(editingId)}` : '/api/budgets', {
        method: editingId ? 'PUT' : 'POST',
        body: JSON.stringify(input),
      });
      return { budget: d.budget as BudgetDefinition };
    },
    deleteBudget: async (id: string) => {
      await jsonReq(`/api/budgets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    checkWriteCapable: async () => {
      try {
        const res = await fetch('/api/plugins', { credentials: 'same-origin' });
        if (!res.ok) return true;
        const body = (await res.json()) as { plugins?: Array<{ name?: string; hostProxyAccess?: { writeCapable?: boolean } }> };
        const entry = (body.plugins ?? []).find((p) => p.name === 'usage-limits');
        return entry ? entry.hostProxyAccess?.writeCapable === true : true;
      } catch {
        return true;
      }
    },
    fetchWarnings: async () => {
      const d = await jsonReq('/api/warnings');
      return {
        unseenCount: Number(d.unseenCount ?? 0),
        warnings: Array.isArray(d.warnings) ? (d.warnings as BudgetWarning[]) : [],
        heartbeat: (d.heartbeat as EvaluatorHeartbeatStatus | undefined) ?? null,
      };
    },
    markWarningSeen: async (warningId: string) => {
      const d = await jsonReq(`/api/warnings/${encodeURIComponent(warningId)}/seen`, { method: 'POST' });
      return { warning: d.warning as BudgetWarning };
    },
    fetchHeartbeat: async () => {
      const d = await jsonReq('/api/evaluator/heartbeat');
      return d as unknown as EvaluatorHeartbeatStatus;
    },
    saveGroup: async (input: Record<string, unknown>, editingGroupId: string | null) => {
      const d = await jsonReq(editingGroupId ? `/api/groups/${encodeURIComponent(editingGroupId)}` : '/api/groups', {
        method: editingGroupId ? 'PUT' : 'POST',
        body: JSON.stringify(input),
      });
      return { group: d.group as BudgetGroup };
    },
    deleteGroup: async (groupId: string) => {
      await jsonReq(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    },
    removeGroupMember: async (groupId: string, connectorId: string) => {
      const d = await jsonReq(
        `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(connectorId)}`,
        { method: 'DELETE' },
      );
      return { group: d.group as BudgetGroup };
    },
    createOverride: async (budgetId: string, input: Record<string, unknown>) => {
      const d = await jsonReq(`/api/budgets/${encodeURIComponent(budgetId)}/overrides`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return {
        override: d.override as BudgetOverride,
        preparedRelease: (d.preparedRelease as PreparedCoreRelease | null) ?? null,
        preparedReleases: Array.isArray(d.preparedReleases) ? (d.preparedReleases as PreparedCoreRelease[]) : [],
      };
    },
    cancelOverride: async (overrideId: string) => {
      const d = await jsonReq(`/api/overrides/${encodeURIComponent(overrideId)}/cancel`, { method: 'POST' });
      return { override: d.override as BudgetOverride };
    },
    fetchAdminOverview: async () => {
      try {
        const res = await fetch(`${base}/api/admin/budgets`, {
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) return null;
        return (await res.json()) as AdminOverviewPayload;
      } catch {
        return null;
      }
    },
    createAdminOverride: async (budgetId: string, input: Record<string, unknown>) => {
      const d = await jsonReq(`/api/admin/budgets/${encodeURIComponent(budgetId)}/overrides`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return {
        override: d.override as BudgetOverride,
        preparedRelease: (d.preparedRelease as PreparedCoreRelease | null) ?? null,
        preparedReleases: Array.isArray(d.preparedReleases) ? (d.preparedReleases as PreparedCoreRelease[]) : [],
      };
    },
  };
}

export interface BudgetsWorkspaceController {
  updateBridgeCandidates: (candidates: BridgeConnectorCandidate[]) => void;
  reload: () => Promise<void>;
}

/**
 * Mounts the Budgets workspace (Action Center Warnings, evaluator liveness alert,
 * enrolment credential link, Connector Groups, budgets list with overrides/prepared
 * Core releases, Simple+Advanced editor with live burn calculator & accessible SVG
 * burn chart, and C11 Admin overview) inside `container`.
 */
export function mountBudgetsWorkspace(
  container: HTMLElement,
  options: {
    api?: BudgetsWorkspaceApi;
    initialConnectorId?: string | null;
    defaultTimezone?: string;
  } = {},
): BudgetsWorkspaceController {
  const doc = container.ownerDocument;
  const api = options.api ?? createDefaultBudgetsApi(resolvePluginBasePath(doc.defaultView?.location?.pathname ?? ''));
  const defaultTz =
    options.defaultTimezone ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch {
        return 'UTC';
      }
    })();

  let bridgeCandidates: BridgeConnectorCandidate[] = [];
  let coreConnectors: CoreConnectorCandidate[] = [];
  let enrolment: EnrolmentStatusView = {
    enrolled: false,
    holdConnectorId: null,
    keyHint: null,
    status: null,
    lastReadAt: null,
    lastErrorCode: null,
    updatedAt: null,
  };
  let budgets: BudgetDefinition[] = [];
  let groups: BudgetGroup[] = [];
  let warnings: BudgetWarning[] = [];
  let heartbeat: EvaluatorHeartbeatStatus | null = null;
  let adminOverview: AdminOverviewPayload | null = null;
  let adminEditMode = false;
  let lastPreparedReleases: PreparedCoreRelease[] = [];

  let editingId: string | null = null;
  let editingGroupId: string | null = null;
  let writeCapable = true;
  let backendAvailable = true;
  let lastAppliedTemplateName: string | null = null;

  // Form state (Simple + Templates + Telemetry + folded Advanced)
  let nameVal = '';
  let ownerKindVal: OwnerKind = 'connector';
  let connectorIdVal = options.initialConnectorId ?? '';
  let groupIdVal = '';
  let providerVal: BudgetProvider = 'claude-code';
  let measureKindVal: MeasureKind = 'provider_quota';
  let tokenKindVal: TokenKind = 'total';
  let currencyVal = 'USD';
  let allowanceAmountVal = 1_000_000;
  let windowModeVal = 'provider_weekly';
  let periodKindVal: PeriodKind = 'provider_reset';
  let customPeriodDaysVal = 14;
  let allowancePctVal = 100;
  let burnPlanModeVal: BurnPlanMode = 'pace_percent';
  let pacePercentVal = 100;
  let targetDaysVal = 7;
  let actionOnBlockVal: ActionOnBlock = 'hold_connector';
  let webhookUrlVal = '';
  let customWarnMarginVal = '';
  let customBlockMarginVal = '';
  let burstEnabledVal = true;
  let burstWindowHoursVal = 3;
  let burstDayFractionVal = 0.5;
  let monthlyModeVal: MonthlyMode = 'rolling_30d';
  let workingDaysWeightsVal: number[] | null = null;
  let planStartOffsetPctVal = 0;
  let quietHoursEnabledVal = false;
  let quietStartMinuteVal = DEFAULT_QUIET_START_MINUTE;
  let quietEndMinuteVal = DEFAULT_QUIET_END_MINUTE;
  let quietReservePctVal = DEFAULT_QUIET_RESERVE_PCT;
  let agentsOnlyVal = false;
  let timezoneVal = defaultTz;
  let anchorLocalVal = defaultAnchorLocalInZone(Date.now(), defaultTz);

  container.replaceChildren();

  const header = makeEl(doc, 'div', undefined, 'budgets-header');
  header.append(
    makeEl(doc, 'h2', 'Budgets'),
    makeEl(
      doc,
      'p',
      'Set burn-rate budgets per connector or connector group, preview how long an allowance lasts, and automatically hold unattended runs before an overrun.',
      'notice',
    ),
  );
  container.append(header);

  const statusBanner = makeEl(doc, 'p', '', 'budgets-banner');
  statusBanner.setAttribute('role', 'status');
  statusBanner.hidden = true;
  const errorBanner = makeEl(doc, 'p', '', 'budgets-error');
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;
  container.append(statusBanner, errorBanner);

  const setBanner = (kind: 'ok' | 'err' | 'clear', msg = '') => {
    if (kind === 'clear') {
      statusBanner.hidden = true;
      errorBanner.hidden = true;
      statusBanner.textContent = '';
      errorBanner.textContent = '';
      return;
    }
    if (kind === 'ok') {
      statusBanner.textContent = msg;
      statusBanner.hidden = false;
      errorBanner.hidden = true;
    } else {
      errorBanner.textContent = msg;
      errorBanner.hidden = false;
      statusBanner.hidden = true;
    }
  };

  function nonHoldConnectors(): Array<{
    connectorId: string;
    label: string;
    provider?: BudgetProvider;
    serviceSlug?: string | null;
    serviceName?: string | null;
  }> {
    const holdId = enrolment.holdConnectorId?.toLowerCase() ?? null;
    const merged = new Map<
      string,
      {
        connectorId: string;
        label: string;
        provider?: BudgetProvider;
        serviceSlug?: string | null;
        serviceName?: string | null;
      }
    >();
    for (const c of coreConnectors) {
      const id = c.connectorId.toLowerCase();
      if (holdId && id === holdId) continue;
      merged.set(id, {
        connectorId: id,
        label: c.displayName ? `${c.displayName} (${c.handle})` : c.handle || c.connectorId,
        serviceSlug: c.serviceSlug,
        serviceName: c.serviceName,
      });
    }
    for (const b of bridgeCandidates) {
      const id = b.connectorId.toLowerCase();
      if (holdId && id === holdId) continue;
      const prev = merged.get(id);
      merged.set(id, {
        connectorId: id,
        label: prev ? prev.label : `${b.label} (${b.provider})`,
        provider: b.provider,
      });
    }
    return [...merged.values()];
  }

  // 0. Action Center Warnings & Evaluator Heartbeat Panel (§6.4, N5)
  const warningsCard = makeEl(doc, 'article', undefined, 'budgets-card budgets-warnings-panel');
  warningsCard.dataset.testid = 'warnings-panel';
  const warningsHead = makeEl(doc, 'div', undefined, 'budgets-warnings-head');
  warningsHead.append(makeEl(doc, 'h3', 'Action Center Warnings'));
  const unseenBadge = makeEl(doc, 'span', '0 unseen', 'budgets-warning-badge');
  unseenBadge.dataset.testid = 'warnings-unseen-badge';
  unseenBadge.dataset.unseen = '0';
  warningsHead.append(unseenBadge);
  const staleAlert = makeEl(doc, 'p', '', 'budgets-stale-alert');
  staleAlert.dataset.testid = 'evaluator-stale-alert';
  staleAlert.setAttribute('role', 'alert');
  staleAlert.hidden = true;
  const warningsList = makeEl(doc, 'ul', undefined, 'budgets-warning-list');
  const warningsEmpty = makeEl(doc, 'p', 'No active warnings.', 'notice');
  warningsCard.append(warningsHead, staleAlert, warningsList, warningsEmpty);
  container.append(warningsCard);

  function renderWarningsPanel(): void {
    const active = warnings.filter((w) => !w.resolvedAt);
    const unseen = active.filter((w) => !w.seenAt).length;
    unseenBadge.textContent = unseen > 0 ? `${unseen} unseen` : '0 unseen';
    unseenBadge.dataset.unseen = String(unseen);

    if (heartbeat?.stale && heartbeat.message) {
      staleAlert.textContent = heartbeat.message;
      staleAlert.hidden = false;
    } else {
      staleAlert.textContent = '';
      staleAlert.hidden = true;
    }

    warningsList.replaceChildren();
    warningsEmpty.hidden = active.length > 0 || Boolean(heartbeat?.stale);
    for (const w of active) {
      const li = makeEl(doc, 'li', undefined, 'budgets-warning-row');
      li.dataset.seen = w.seenAt ? 'true' : 'false';
      const textWrap = makeEl(doc, 'div');
      textWrap.append(
        makeEl(doc, 'strong', w.summary),
        makeEl(doc, 'small', `${w.warningKind} · since ${w.since}${w.seenAt ? ' · seen' : ' · unseen'}`),
      );
      li.append(textWrap);

      if (writeCapable) {
        const btns = makeEl(doc, 'div', undefined, 'budget-item-actions');
        if (!w.seenAt && api.markWarningSeen) {
          const seenBtn = makeEl(doc, 'button', 'Mark seen', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
          seenBtn.type = 'button';
          seenBtn.dataset.testid = 'warning-mark-seen';
          seenBtn.addEventListener('click', async () => {
            seenBtn.disabled = true;
            try {
              await api.markWarningSeen!(w.id);
              await reload();
            } catch (err) {
              setBanner('err', err instanceof Error ? err.message : 'Could not mark warning seen.');
            } finally {
              seenBtn.disabled = false;
            }
          });
          btns.append(seenBtn);
        }
        if (w.budgetId && api.createOverride) {
          const snoozeBtn = makeEl(doc, 'button', 'Snooze 24h', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
          snoozeBtn.type = 'button';
          snoozeBtn.dataset.testid = 'warning-snooze';
          snoozeBtn.addEventListener('click', async () => {
            snoozeBtn.disabled = true;
            try {
              await api.createOverride!(w.budgetId!, { kind: 'snooze_warnings', durationHours: 24 });
              setBanner('ok', 'Snoozed warnings for 24 hours.');
              await reload();
            } catch (err) {
              setBanner('err', err instanceof Error ? err.message : 'Could not snooze warning.');
            } finally {
              snoozeBtn.disabled = false;
            }
          });
          btns.append(snoozeBtn);
        }
        li.append(btns);
      }
      warningsList.append(li);
    }
  }

  // Prepared Core Release Panel (visible after a release_request override, C10 / R2-N5)
  const preparedReleaseBox = makeEl(doc, 'article', undefined, 'budgets-card budgets-release-panel');
  preparedReleaseBox.dataset.testid = 'prepared-release-panel';
  preparedReleaseBox.hidden = true;
  container.append(preparedReleaseBox);

  function renderPreparedReleases(): void {
    preparedReleaseBox.replaceChildren();
    if (lastPreparedReleases.length === 0) {
      preparedReleaseBox.hidden = true;
      return;
    }
    preparedReleaseBox.hidden = false;
    preparedReleaseBox.append(
      makeEl(doc, 'h3', 'Core hold release prepared (step-up required)'),
      makeEl(
        doc,
        'p',
        'Open Core holds are never cleared directly by the plugin (§3.2, C10). Confirm this release in RelayHall Core with your login session and step-up:',
        'notice',
      ),
    );
    for (const rel of lastPreparedReleases) {
      const row = makeEl(doc, 'div', undefined, 'budgets-overrides-box');
      row.append(
        makeEl(doc, 'strong', `${rel.method} ${rel.path}`),
        makeEl(doc, 'small', `Step-up action: ${rel.stepUp.action} · targetId: ${rel.stepUp.targetId}`),
        makeEl(doc, 'pre', JSON.stringify(rel.body, null, 2), 'budgets-release-code'),
      );
      preparedReleaseBox.append(row);
    }
    const dismissBtn = makeEl(doc, 'button', 'Dismiss', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
    dismissBtn.type = 'button';
    dismissBtn.addEventListener('click', () => {
      lastPreparedReleases = [];
      renderPreparedReleases();
    });
    preparedReleaseBox.append(dismissBtn);
  }

  // 1. Enrolment card
  const enrolmentCard = makeEl(doc, 'article', undefined, 'budgets-card budgets-enrolment-card');
  const enrolmentTitle = makeEl(doc, 'h3', 'Hold connection credential');
  const enrolmentStatusText = makeEl(doc, 'p', '', 'notice');
  enrolmentStatusText.dataset.testid = 'enrolment-status';
  const enrolmentForm = makeEl(doc, 'form', undefined, 'budgets-inline-form');
  const secretInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  secretInput.type = 'password';
  secretInput.name = 'holdSecret';
  secretInput.placeholder = 'Paste one-time rh_… holds:write credential';
  secretInput.autocomplete = 'off';
  secretInput.setAttribute('aria-label', 'Hold connection credential');
  const saveSecretBtn = makeEl(doc, 'button', 'Save credential', 'budgets-btn budgets-btn-primary') as HTMLButtonElement;
  saveSecretBtn.type = 'submit';
  const unlinkBtn = makeEl(doc, 'button', 'Unlink', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  unlinkBtn.type = 'button';
  enrolmentForm.append(secretInput, saveSecretBtn, unlinkBtn);
  enrolmentCard.append(enrolmentTitle, enrolmentStatusText, enrolmentForm);
  container.append(enrolmentCard);

  enrolmentForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    setBanner('clear');
    const val = secretInput.value.trim();
    if (!val) {
      setBanner('err', 'Paste the one-time holds:write credential from My connections → Budgets.');
      return;
    }
    saveSecretBtn.disabled = true;
    try {
      const res = await api.saveEnrolment(val);
      enrolment = res.enrolment;
      secretInput.value = '';
      setBanner('ok', res.warning ?? `Linked hold credential (${enrolment.keyHint ?? 'active'}).`);
      renderEnrolment();
      await reload();
    } catch (err) {
      setBanner('err', err instanceof Error ? err.message : 'Could not save hold credential.');
    } finally {
      saveSecretBtn.disabled = false;
    }
  });

  unlinkBtn.addEventListener('click', async () => {
    setBanner('clear');
    unlinkBtn.disabled = true;
    try {
      const res = await api.removeEnrolment();
      enrolment = res.enrolment;
      setBanner('ok', 'Unlinked hold credential and cleared plugin-opened holds.');
      renderEnrolment();
      await reload();
    } catch (err) {
      setBanner('err', err instanceof Error ? err.message : 'Could not unlink hold credential.');
    } finally {
      unlinkBtn.disabled = false;
    }
  });

  function renderEnrolment(): void {
    if (!backendAvailable) {
      enrolmentStatusText.textContent = 'Budgets database store is not connected; calculator preview remains active.';
      enrolmentForm.hidden = true;
      return;
    }
    enrolmentForm.hidden = !writeCapable;
    if (enrolment.enrolled) {
      const errSuffix = enrolment.lastErrorCode ? ` · last read warning: ${enrolment.lastErrorCode}` : '';
      enrolmentStatusText.textContent = `Active (${enrolment.keyHint ?? 'linked'})${errSuffix}`;
      unlinkBtn.disabled = !writeCapable;
    } else if (enrolment.status === 'invalid') {
      enrolmentStatusText.textContent = `Credential invalid (${enrolment.lastErrorCode ?? 'rejected'}) — paste a new holds:write credential from My connections → Budgets.`;
      unlinkBtn.disabled = !writeCapable;
    } else {
      enrolmentStatusText.textContent = 'Not enrolled yet. Enrol in My connections → Budgets and paste the one-time holds:write credential here.';
      unlinkBtn.disabled = true;
    }
  }

  // 2. Connector Groups Section (C7, C8, R2-N6)
  const groupsCard = makeEl(doc, 'article', undefined, 'budgets-card budgets-groups-card');
  groupsCard.dataset.testid = 'groups-section';
  groupsCard.append(makeEl(doc, 'h3', 'Connector groups (pool runway & rotation)'));
  const groupsListWrap = makeEl(doc, 'div');
  groupsListWrap.dataset.testid = 'groups-list';
  const groupForm = makeEl(doc, 'form', undefined, 'budgets-form');
  groupForm.dataset.testid = 'group-editor-form';

  const groupNameInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  groupNameInput.type = 'text';
  groupNameInput.name = 'groupName';
  groupNameInput.placeholder = 'e.g. Claude Weekly Rotation (3 accounts)';
  groupNameInput.maxLength = 120;

  const groupScopeSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  groupScopeSelect.name = 'blockScope';
  for (const [val, label] of [
    ['ahead_member', 'Ahead member only (default — keeps other members working)'],
    ['whole_group', 'Whole group (atomic batch hold on every member)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    groupScopeSelect.append(opt);
  }

  const groupMemberPicker = makeEl(doc, 'div', undefined, 'budgets-member-picker');
  groupMemberPicker.dataset.testid = 'group-member-picker';
  const groupManualUuid = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  groupManualUuid.type = 'text';
  groupManualUuid.name = 'groupMemberUuid';
  groupManualUuid.placeholder = 'Optional: add member connector UUID (comma-separated)';

  const saveGroupBtn = makeEl(doc, 'button', 'Save group', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  saveGroupBtn.type = 'submit';
  const cancelGroupBtn = makeEl(doc, 'button', 'Cancel group edit', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  cancelGroupBtn.type = 'button';
  cancelGroupBtn.hidden = true;

  const makeField = (labelText: string, control: HTMLElement, helpText?: string) => {
    const wrap = makeEl(doc, 'label', undefined, 'budgets-field');
    wrap.append(makeEl(doc, 'span', labelText, 'budgets-label'), control);
    if (helpText) wrap.append(makeEl(doc, 'small', helpText));
    return wrap;
  };

  groupForm.append(
    makeField('Group name', groupNameInput),
    makeField('Block scope', groupScopeSelect),
    makeField('Group members (hold Connector excluded)', groupMemberPicker),
    makeField('Additional member UUIDs', groupManualUuid),
    (() => {
      const row = makeEl(doc, 'div', undefined, 'budgets-submit-row');
      row.append(saveGroupBtn, cancelGroupBtn);
      return row;
    })(),
  );
  groupsCard.append(groupsListWrap, groupForm);
  container.append(groupsCard);

  let selectedGroupMembers = new Set<string>();

  function renderGroupMemberPicker(): void {
    groupMemberPicker.replaceChildren();
    const candidates = nonHoldConnectors();
    if (candidates.length === 0) {
      groupMemberPicker.append(makeEl(doc, 'small', 'No eligible connectors discovered yet; paste UUIDs below.'));
      return;
    }
    for (const c of candidates) {
      const row = makeEl(doc, 'label', undefined, 'budgets-check');
      const cb = makeEl(doc, 'input') as HTMLInputElement;
      cb.type = 'checkbox';
      cb.value = c.connectorId;
      cb.checked = selectedGroupMembers.has(c.connectorId);
      cb.addEventListener('change', () => {
        if (cb.checked) selectedGroupMembers.add(c.connectorId);
        else selectedGroupMembers.delete(c.connectorId);
      });
      row.append(cb, makeEl(doc, 'span', c.label));
      groupMemberPicker.append(row);
    }
  }

  function renderGroupsList(): void {
    groupsListWrap.replaceChildren();
    if (groups.length === 0) {
      groupsListWrap.append(makeEl(doc, 'p', 'No connector groups configured yet.', 'notice'));
      return;
    }
    for (const g of groups) {
      const row = makeEl(doc, 'div', undefined, 'budgets-overrides-box');
      row.append(
        makeEl(
          doc,
          'strong',
          `${g.name} · ${g.blockScope === 'whole_group' ? 'Whole group' : 'Ahead member only'} · ${g.members.length} ${g.members.length === 1 ? 'member' : 'members'}`,
        ),
      );
      const chips = makeEl(doc, 'div', undefined, 'budgets-member-chip-list');
      for (const m of g.members) {
        const chip = makeEl(doc, 'span', m.connectorLabel || m.connectorId, 'budgets-member-chip');
        if (writeCapable && api.removeGroupMember) {
          const rm = makeEl(doc, 'button', '×', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
          rm.type = 'button';
          rm.setAttribute('aria-label', `Remove ${m.connectorLabel || m.connectorId}`);
          rm.addEventListener('click', async () => {
            try {
              await api.removeGroupMember!(g.id, m.connectorId);
              await reload();
            } catch (err) {
              setBanner('err', err instanceof Error ? err.message : 'Could not remove member.');
            }
          });
          chip.append(rm);
        }
        chips.append(chip);
      }
      row.append(chips);
      if (writeCapable) {
        const actions = makeEl(doc, 'div', undefined, 'budget-item-actions');
        const editBtn = makeEl(doc, 'button', 'Edit group', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          editingGroupId = g.id;
          groupNameInput.value = g.name;
          groupScopeSelect.value = g.blockScope;
          selectedGroupMembers = new Set(g.members.map((m) => m.connectorId.toLowerCase()));
          cancelGroupBtn.hidden = false;
          renderGroupMemberPicker();
        });
        const delBtn = makeEl(doc, 'button', 'Delete group', 'budgets-btn budgets-btn-danger') as HTMLButtonElement;
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          if (!api.deleteGroup) return;
          delBtn.disabled = true;
          try {
            await api.deleteGroup(g.id);
            if (editingGroupId === g.id) {
              editingGroupId = null;
              cancelGroupBtn.hidden = true;
            }
            await reload();
          } catch (err) {
            setBanner('err', err instanceof Error ? err.message : 'Could not delete group.');
          } finally {
            delBtn.disabled = false;
          }
        });
        actions.append(editBtn, delBtn);
        row.append(actions);
      }
      groupsListWrap.append(row);
    }
  }

  cancelGroupBtn.addEventListener('click', () => {
    editingGroupId = null;
    groupNameInput.value = '';
    groupScopeSelect.value = 'ahead_member';
    groupManualUuid.value = '';
    selectedGroupMembers.clear();
    cancelGroupBtn.hidden = true;
    renderGroupMemberPicker();
  });

  groupForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    setBanner('clear');
    if (!api.saveGroup) return;
    const gName = groupNameInput.value.trim();
    if (!gName) {
      setBanner('err', 'Enter a group name.');
      return;
    }
    const holdId = enrolment.holdConnectorId?.toLowerCase() ?? null;
    const labelMap = new Map(nonHoldConnectors().map((c) => [c.connectorId, c.label]));
    const ids = new Set(selectedGroupMembers);
    for (const raw of groupManualUuid.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) {
        setBanner('err', `Invalid member UUID: ${raw}`);
        return;
      }
      ids.add(raw);
    }
    if (holdId && ids.has(holdId)) {
      setBanner('err', 'The Account hold Connector cannot be added to a group (R2-N6).');
      return;
    }
    saveGroupBtn.disabled = true;
    try {
      await api.saveGroup(
        {
          name: gName,
          blockScope: groupScopeSelect.value as GroupBlockScope,
          members: [...ids].map((cid) => ({
            connectorId: cid,
            connectorLabel: labelMap.get(cid) ?? null,
          })),
        },
        editingGroupId,
      );
      editingGroupId = null;
      groupNameInput.value = '';
      groupManualUuid.value = '';
      selectedGroupMembers.clear();
      cancelGroupBtn.hidden = true;
      setBanner('ok', `Saved connector group "${gName}".`);
      await reload();
    } catch (err) {
      setBanner('err', err instanceof Error ? err.message : 'Could not save connector group.');
    } finally {
      saveGroupBtn.disabled = false;
    }
  });

  // 3. Budgets list (with overrides + prepared release + card burn chart)
  const listWrap = makeEl(doc, 'div', undefined, 'budgets-list');
  listWrap.dataset.testid = 'budgets-list';
  container.append(listWrap);

  function renderBudgetsList(): void {
    listWrap.replaceChildren();
    if (budgets.length === 0) {
      listWrap.append(makeEl(doc, 'p', 'No budgets configured yet. Create one below.', 'notice'));
      return;
    }
    const groupMap = new Map(groups.map((g) => [g.id, g]));
    for (const b of budgets) {
      const card = makeEl(doc, 'article', undefined, 'budget-item');
      card.dataset.budgetId = b.id;
      card.dataset.budgetState = b.currentState;
      const isGroup = (b.ownerKind ?? 'connector') === 'group';
      const grp = isGroup && b.groupId ? groupMap.get(b.groupId) : undefined;
      const memberCount = grp ? Math.max(1, grp.members.length) : 1;

      const top = makeEl(doc, 'div', undefined, 'budget-item-head');
      top.append(
        makeEl(doc, 'h3', b.name),
        makeEl(doc, 'span', STATE_LABELS[b.currentState] ?? b.currentState, 'budget-state-badge'),
      );
      card.append(top);

      const calc = calculateBurnPlan({
        periodKind: b.periodKind,
        monthlyMode: b.monthlyMode,
        customPeriodDays: b.customPeriodDays,
        measureKind: b.measureKind,
        telemetrySelector: b.telemetrySelector,
        allowanceAmount: b.allowanceAmount,
        allowancePct: b.allowancePct,
        workingDaysWeights: b.workingDaysWeights,
        planStartOffsetPct: b.planStartOffsetPct,
        timezone: b.timezone,
        anchorAt: b.anchorAt,
        resetsAt: b.lastResetsAt,
        burnPlanMode: b.burnPlanMode,
        pacePercent: b.pacePercent,
        targetDays: b.targetDays,
        warnMarginPts: b.warnMarginPts,
        blockMarginPts: b.blockMarginPts,
        burstEnabled: b.burstEnabled,
        burstWindowHours: b.burstWindowHours,
        burstDayFraction: b.burstDayFraction,
        memberCount,
      });

      const ownerSummary = isGroup
        ? `Group: ${b.groupName || grp?.name || b.groupId} (${(b.blockScope ?? grp?.blockScope) === 'whole_group' ? 'whole_group' : 'ahead_member'})`
        : `${b.connectorLabel || b.connectorId}`;

      const p4Badges: string[] = [];
      if (b.periodKind === 'monthly' && b.monthlyMode === 'calendar_month') {
        p4Badges.push('Calendar month');
      }
      if (b.workingDaysWeights && b.workingDaysWeights.length === 7) {
        p4Badges.push(detectWorkingDaysMode(b.workingDaysWeights) === 'mon_fri' ? 'Mon–Fri calendar' : 'Working-day calendar');
      }
      if (b.quietHoursEnabled && typeof b.quietStartMinute === 'number' && typeof b.quietEndMinute === 'number') {
        p4Badges.push(
          `Quiet ${minutesToTimeInput(b.quietStartMinute)}–${minutesToTimeInput(b.quietEndMinute)} (${formatOneDecimal(b.quietReservePct ?? DEFAULT_QUIET_RESERVE_PCT)}% reserve)`,
        );
      }
      const metaSuffix = p4Badges.length > 0 ? ` · ${p4Badges.join(' · ')}` : '';
      const meta = makeEl(
        doc,
        'small',
        `${ownerSummary} · ${PROVIDER_LABELS[b.provider] ?? b.provider} · ${measureSummaryLabel(b)} · ${calc.summaryBadge} · ${
          b.actionOnBlock === 'warn_only' ? 'Warn only' : b.agentsOnly ? 'Hold agents only' : 'Hold connector'
        }${metaSuffix}`,
      );
      card.append(meta);

      const metricsParts: string[] = [];
      if (b.measureKind !== 'provider_quota' && typeof b.allowanceAmount === 'number') {
        const usedAmt = typeof b.lastUsedAmount === 'number' ? b.lastUsedAmount : 0;
        metricsParts.push(
          `${formatMeasureAmount(usedAmt, b.measureKind, b.telemetrySelector)} / ${formatMeasureAmount(b.allowanceAmount, b.measureKind, b.telemetrySelector)}${
            typeof b.lastUsedPct === 'number' ? ` (${formatOneDecimal(b.lastUsedPct)}%)` : ''
          }`,
        );
      } else if (typeof b.lastUsedPct === 'number') {
        metricsParts.push(`${formatOneDecimal(b.lastUsedPct)}% used`);
      }
      if (typeof b.lastExpectedPct === 'number') {
        metricsParts.push(`plan ${formatOneDecimal(b.lastExpectedPct)}%`);
      }
      if (typeof b.lastBurstDeltaPct === 'number') {
        metricsParts.push(
          `burst ${formatOneDecimal(b.lastBurstDeltaPct)}% / ${formatOneDecimal(calc.burstLimitPct)}% (${formatOneDecimal(b.burstWindowHours)}h)`,
        );
      }
      if (metricsParts.length > 0) {
        card.append(makeEl(doc, 'p', metricsParts.join(' · '), 'budget-metrics'));
      }
      if (b.activeHoldId || (b.memberHolds && b.memberHolds.length > 0)) {
        const holdCount = b.memberHolds?.length ?? 1;
        card.append(
          makeEl(
            doc,
            'small',
            `Active hold ${b.activeHoldId ?? ''} (${b.activeHoldReasonCode ?? 'held'}${holdCount > 1 ? `, ${holdCount} members held` : ''}) — release in Core Action Center with step-up.`,
          ),
        );
      }

      const chartModel = buildBurnChartModel({
        plan: calc,
        periodKind: b.periodKind,
        ownerKind: b.ownerKind ?? 'connector',
        usedPct: b.lastUsedPct,
        groupPool: isGroup
          ? ({
              poolRemainingPts: Math.max(0, memberCount * (100 - (b.lastUsedPct ?? 0))),
              burnRatePerHourPct: 0,
              projectedRunoutAt: null,
              earliestRefillResetAt: b.lastResetsAt,
              shortfallHours: null,
              blockScope: b.blockScope ?? grp?.blockScope ?? 'ahead_member',
              memberCount,
              members: [],
            } satisfies GroupPoolSnapshot)
          : null,
        resetsAt: b.lastResetsAt,
        anchorAt: b.anchorAt,
        timezone: b.timezone,
      });
      card.append(renderBurnChartSvg(doc, chartModel, 'budget-card-burn-chart'));

      // Active overrides display
      if (b.activeOverrides && b.activeOverrides.length > 0) {
        const ovBox = makeEl(doc, 'div', undefined, 'budgets-overrides-box');
        ovBox.append(makeEl(doc, 'strong', 'Active overrides'));
        for (const ov of b.activeOverrides) {
          const desc =
            ov.overrideKind === 'snooze_warnings'
              ? `Snoozed warnings until ${ov.expiresAt}`
              : `${ov.overrideKind}: +${ov.extraPct ?? ov.extraAmount ?? 0}${ov.extraPct ? '%' : ''} until ${ov.expiresAt}${ov.actorIsAdmin ? ' (admin)' : ''}`;
          const ovRow = makeEl(doc, 'div', undefined, 'budgets-inline-form');
          ovRow.append(makeEl(doc, 'small', desc));
          if (writeCapable && api.cancelOverride) {
            const cancelOvBtn = makeEl(doc, 'button', 'Cancel', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
            cancelOvBtn.type = 'button';
            cancelOvBtn.addEventListener('click', async () => {
              await api.cancelOverride!(ov.id);
              await reload();
            });
            ovRow.append(cancelOvBtn);
          }
          ovBox.append(ovRow);
        }
        card.append(ovBox);
      }

      if (writeCapable) {
        const actions = makeEl(doc, 'div', undefined, 'budget-item-actions');
        const editBtn = makeEl(doc, 'button', 'Edit', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => loadIntoEditor(b));

        if (api.createOverride) {
          const snoozeBtn = makeEl(doc, 'button', 'Snooze 24h', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
          snoozeBtn.type = 'button';
          snoozeBtn.addEventListener('click', async () => {
            try {
              await api.createOverride!(b.id, { kind: 'snooze_warnings', durationHours: 24 });
              setBanner('ok', `Snoozed warnings on "${b.name}" for 24h.`);
              await reload();
            } catch (err) {
              setBanner('err', err instanceof Error ? err.message : 'Could not snooze budget.');
            }
          });

          const hasOpenHold = Boolean(b.activeHoldId || (b.memberHolds && b.memberHolds.length > 0));
          const ovBtn = makeEl(
            doc,
            'button',
            hasOpenHold ? 'Prepare Core release (+10%)' : 'Allowance +10% (24h)',
            'budgets-btn budgets-btn-secondary',
          ) as HTMLButtonElement;
          ovBtn.type = 'button';
          ovBtn.dataset.testid = hasOpenHold ? 'prepare-release-btn' : 'allowance-override-btn';
          ovBtn.addEventListener('click', async () => {
            try {
              const out = await api.createOverride!(b.id, {
                kind: hasOpenHold ? 'release_request' : 'allowance_override',
                extraShare: 10,
                extraPct: 10,
                durationHours: 24,
              });
              lastPreparedReleases = out.preparedReleases.length
                ? out.preparedReleases
                : out.preparedRelease
                  ? [out.preparedRelease]
                  : [];
              renderPreparedReleases();
              setBanner(
                'ok',
                hasOpenHold
                  ? `Prepared Core release request for "${b.name}" (hold remains open until step-up release in Core).`
                  : `Added +10% allowance override for 24h on "${b.name}".`,
              );
              await reload();
            } catch (err) {
              setBanner('err', err instanceof Error ? err.message : 'Could not apply override.');
            }
          });
          actions.append(snoozeBtn, ovBtn);
        }

        const delBtn = makeEl(doc, 'button', 'Delete', 'budgets-btn budgets-btn-danger') as HTMLButtonElement;
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          delBtn.disabled = true;
          setBanner('clear');
          try {
            await api.deleteBudget(b.id);
            if (editingId === b.id) resetEditor();
            setBanner('ok', `Deleted budget "${b.name}".`);
            await reload();
          } catch (err) {
            setBanner('err', err instanceof Error ? err.message : 'Could not delete budget.');
          } finally {
            delBtn.disabled = false;
          }
        });
        actions.append(editBtn, delBtn);
        card.append(actions);
      }

      listWrap.append(card);
    }
  }

  // 4. Simple Editor + Live Burn Calculator + Accessible SVG Burn Chart (§7)
  const editorCard = makeEl(doc, 'article', undefined, 'budgets-card budgets-editor-card');
  const editorHeading = makeEl(doc, 'h3', 'New budget (Simple setup)');
  editorHeading.dataset.testid = 'editor-heading';
  editorCard.append(editorHeading);

  const form = makeEl(doc, 'form', undefined, 'budgets-form');
  form.dataset.testid = 'budget-editor-form';

  // Starter templates bar (§7, §9)
  const templatesBar = makeEl(doc, 'div', undefined, 'budgets-templates-bar');
  templatesBar.dataset.testid = 'templates-bar';
  const templateSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  templateSelect.name = 'templateId';
  templateSelect.dataset.testid = 'budget-template-select';
  const emptyTplOpt = makeEl(doc, 'option', '— Choose a starter template —') as HTMLOptionElement;
  emptyTplOpt.value = '';
  templateSelect.append(emptyTplOpt);
  for (const tpl of BUDGET_TEMPLATES) {
    const opt = makeEl(doc, 'option', tpl.name) as HTMLOptionElement;
    opt.value = tpl.id;
    templateSelect.append(opt);
  }
  const templateActions = makeEl(doc, 'div', undefined, 'budgets-template-actions');
  for (const tpl of BUDGET_TEMPLATES) {
    const btn = makeEl(doc, 'button', tpl.name, 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
    btn.type = 'button';
    btn.dataset.testid = `template-apply-${tpl.id}`;
    btn.dataset.templateId = tpl.id;
    btn.addEventListener('click', () => applyTemplate(tpl.id));
    templateActions.append(btn);
  }
  const templatePreviewNote = makeEl(doc, 'p', '', 'notice budgets-template-note');
  templatePreviewNote.dataset.testid = 'template-preview-note';
  templatePreviewNote.hidden = true;
  templatesBar.append(
    makeField('Starter templates', templateSelect, 'Pre-fills the editor with a ratified configuration.'),
    templateActions,
    templatePreviewNote,
  );

  const nameInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  nameInput.type = 'text';
  nameInput.name = 'name';
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = 'e.g. Claude Code weekly rotation';

  const ownerKindSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  ownerKindSelect.name = 'ownerKind';
  for (const [val, label] of [
    ['connector', 'Single connector'],
    ['group', 'Connector group (pool)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    ownerKindSelect.append(opt);
  }

  const connectorSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  connectorSelect.name = 'connectorId';
  const connectorSelectWrap = makeField('Owner connector', connectorSelect);
  const connectorUuidInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  connectorUuidInput.type = 'text';
  connectorUuidInput.name = 'customConnectorId';
  connectorUuidInput.placeholder = 'Connector UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)';
  const connectorUuidWrap = makeField(
    'Connector UUID',
    connectorUuidInput,
    'Selected automatically when choosing a discovered connector above.',
  );

  const groupSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  groupSelect.name = 'groupId';
  const groupSelectWrap = makeField('Owner connector group', groupSelect);
  groupSelectWrap.hidden = true;

  const providerSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  providerSelect.name = 'provider';
  for (const [val, label] of [
    ['claude-code', 'Claude Code (seven_day weekly)'],
    ['openai', 'OpenAI / Codex (weekly window)'],
    ['github-copilot', 'GitHub Copilot'],
    ['antigravity', 'Antigravity (telemetry measures; quota unsupported)'],
    ['custom', 'Custom / Automation'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    providerSelect.append(opt);
  }

  const measureSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  measureSelect.name = 'measureKind';
  measureSelect.dataset.testid = 'measure-kind-select';
  for (const [val, label] of [
    ['provider_quota', 'Provider quota (%)'],
    ['telemetry_tokens', 'Telemetry · Tokens'],
    ['telemetry_requests', 'Telemetry · Requests'],
    ['telemetry_cost', 'Telemetry · Cost (single currency)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    measureSelect.append(opt);
  }
  const measureFieldWrap = makeField('Measure', measureSelect);

  const windowSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  windowSelect.name = 'windowMode';
  const windowFieldWrap = makeField('Quota window', windowSelect);

  const tokenKindSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  tokenKindSelect.name = 'tokenKind';
  tokenKindSelect.dataset.testid = 'token-kind-select';
  for (const [val, label] of TOKEN_KIND_OPTIONS) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    if (val === 'all') opt.title = ALL_TOKENS_HELP;
    tokenKindSelect.append(opt);
  }
  const tokenKindWrap = makeField('Token kind', tokenKindSelect);
  tokenKindWrap.hidden = true;

  const currencyInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  currencyInput.type = 'text';
  currencyInput.name = 'currency';
  currencyInput.dataset.testid = 'currency-input';
  currencyInput.maxLength = 3;
  currencyInput.placeholder = 'USD';
  currencyInput.value = 'USD';
  const currencyWrap = makeField(
    'Currency (3-letter ISO, single currency)',
    currencyInput,
    'Cost budgets never convert currencies; only envelopes in this currency are summed.',
  );
  currencyWrap.hidden = true;

  const allowanceAmountInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  allowanceAmountInput.type = 'number';
  allowanceAmountInput.name = 'allowanceAmount';
  allowanceAmountInput.dataset.testid = 'allowance-amount-input';
  allowanceAmountInput.min = '0.0001';
  allowanceAmountInput.step = 'any';
  allowanceAmountInput.value = '1000000';
  const allowanceAmountLabel = makeEl(doc, 'span', 'Allowance amount', 'budgets-label');
  const allowanceAmountWrap = makeEl(doc, 'label', undefined, 'budgets-field');
  allowanceAmountWrap.append(
    allowanceAmountLabel,
    allowanceAmountInput,
    makeEl(doc, 'small', 'Required positive allowance for telemetry tokens, requests, or cost.'),
  );
  allowanceAmountWrap.hidden = true;

  const codexHonestNote = makeEl(doc, 'p', CODEX_HONEST_NOTE, 'notice budgets-note');
  codexHonestNote.dataset.testid = 'codex-telemetry-note';
  codexHonestNote.hidden = true;

  const telemetryN8Note = makeEl(doc, 'p', TELEMETRY_N8_NOTE, 'notice budgets-note');
  telemetryN8Note.dataset.testid = 'telemetry-n8-note';
  telemetryN8Note.hidden = true;

  const periodSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  periodSelect.name = 'periodKind';
  for (const [val, label] of [
    ['provider_reset', "Follow the provider's reset"],
    ['weekly', 'Weekly (7 days)'],
    ['daily', 'Daily (1 day)'],
    ['monthly', 'Monthly (30 days)'],
    ['custom_days', 'Custom N days'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    periodSelect.append(opt);
  }

  const customDaysWrap = makeEl(doc, 'div');
  const customDaysInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  customDaysInput.type = 'number';
  customDaysInput.name = 'customPeriodDays';
  customDaysInput.min = '0.5';
  customDaysInput.max = '366';
  customDaysInput.step = '0.5';
  customDaysInput.value = '14';
  customDaysWrap.append(makeField('Custom period length (days)', customDaysInput));
  customDaysWrap.hidden = true;

  const anchorWrap = makeEl(doc, 'div');
  anchorWrap.dataset.testid = 'anchor-wrap';
  const anchorInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  anchorInput.type = 'datetime-local';
  anchorInput.name = 'anchorAt';
  anchorInput.value = anchorLocalVal;
  anchorWrap.append(
    makeField(
      'Period anchor (start of cycle)',
      anchorInput,
      'Start date and time for daily, weekly, monthly, or custom cycles.',
    ),
  );
  anchorWrap.hidden = true;

  const allowanceInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  allowanceInput.type = 'number';
  allowanceInput.name = 'allowancePct';
  allowanceInput.min = '1';
  allowanceInput.max = '100';
  allowanceInput.step = '1';
  allowanceInput.value = '100';
  const allowancePctWrap = makeField('Allowance (% of window)', allowanceInput);

  const paceInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  paceInput.type = 'number';
  paceInput.name = 'pacePercent';
  paceInput.min = '1';
  paceInput.max = '10000';
  paceInput.step = 'any';
  paceInput.value = '100';

  const targetDaysInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  targetDaysInput.type = 'number';
  targetDaysInput.name = 'targetDays';
  targetDaysInput.min = '0.1';
  targetDaysInput.max = '366';
  targetDaysInput.step = 'any';
  targetDaysInput.value = '7';

  const presetsRow = makeEl(doc, 'div', undefined, 'budgets-presets');
  const preset100 = makeEl(doc, 'button', '100% (Even pace)', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  preset100.type = 'button';
  preset100.dataset.testid = 'preset-100';
  const preset300 = makeEl(doc, 'button', '300% (~2.3 days rotation)', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  preset300.type = 'button';
  preset300.dataset.testid = 'preset-300';
  presetsRow.append(preset100, preset300);

  const actionSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  actionSelect.name = 'actionOnBlock';
  for (const [val, label] of [
    ['hold_connector', 'Hold the connector'],
    ['warn_only', 'Warn only (do not hold)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    actionSelect.append(opt);
  }

  // Optional webhook URL directly in Simple editor (N6)
  const webhookInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  webhookInput.type = 'url';
  webhookInput.name = 'webhookUrl';
  webhookInput.maxLength = 512;
  webhookInput.placeholder = 'https://hooks.example.com/notify (optional overnight push)';

  const defaultsReadout = makeEl(doc, 'p', '', 'notice');
  defaultsReadout.dataset.testid = 'simple-defaults-readout';

  // Live Burn Calculator box + accessible SVG Burn Chart
  const calcBox = makeEl(doc, 'div', undefined, 'budgets-calculator');
  calcBox.setAttribute('role', 'region');
  calcBox.setAttribute('aria-label', 'Burn calculator');
  calcBox.dataset.testid = 'burn-calculator';
  const calcHead = makeEl(doc, 'div', undefined, 'budgets-calculator-head');
  const calcTitle = makeEl(doc, 'strong', 'Burn calculator');
  const calcBadge = makeEl(doc, 'span', '', 'budgets-calc-badge');
  calcBadge.dataset.testid = 'calc-badge';
  calcHead.append(calcTitle, calcBadge);
  const calcDuration = makeEl(doc, 'p', '', 'budgets-calc-line');
  calcDuration.dataset.testid = 'calc-duration';
  const calcDaily = makeEl(doc, 'p', '', 'budgets-calc-line');
  calcDaily.dataset.testid = 'calc-daily';
  const calcCalendar = makeEl(doc, 'p', '', 'budgets-calc-line');
  calcCalendar.dataset.testid = 'calc-calendar';
  calcCalendar.hidden = true;
  const calcBurst = makeEl(doc, 'p', '', 'budgets-calc-line');
  calcBurst.dataset.testid = 'calc-burst';
  const calcMargins = makeEl(doc, 'p', '', 'budgets-calc-line');
  calcMargins.dataset.testid = 'calc-margins';
  const chartSlot = makeEl(doc, 'div');
  chartSlot.dataset.testid = 'burn-chart-slot';
  calcBox.append(calcHead, calcDuration, calcDaily, calcCalendar, calcBurst, calcMargins, chartSlot);

  // Folded Advanced section (design §1 & §7)
  const advancedDetails = makeEl(doc, 'details', undefined, 'budgets-advanced');
  advancedDetails.dataset.testid = 'advanced-fold';
  const advancedSummary = makeEl(
    doc,
    'summary',
    'Advanced (working-day calendar, quiet hours + reserve, custom margins & agents-only)',
  );
  const advancedBody = makeEl(doc, 'div', undefined, 'budgets-advanced-body');

  const warnMarginInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  warnMarginInput.type = 'number';
  warnMarginInput.name = 'warnMarginPts';
  warnMarginInput.min = '1';
  warnMarginInput.max = '99';
  warnMarginInput.step = 'any';
  warnMarginInput.placeholder = 'Default (widens with period)';

  const blockMarginInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  blockMarginInput.type = 'number';
  blockMarginInput.name = 'blockMarginPts';
  blockMarginInput.min = '2';
  blockMarginInput.max = '100';
  blockMarginInput.step = 'any';
  blockMarginInput.placeholder = 'Default (widens with period)';

  const burstEnabledCheck = makeEl(doc, 'input') as HTMLInputElement;
  burstEnabledCheck.type = 'checkbox';
  burstEnabledCheck.name = 'burstEnabled';
  burstEnabledCheck.checked = true;
  const burstCheckWrap = makeEl(doc, 'label', undefined, 'budgets-check');
  burstCheckWrap.append(burstEnabledCheck, makeEl(doc, 'span', 'Enable burst rule brake'));

  const burstWindowInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  burstWindowInput.type = 'number';
  burstWindowInput.name = 'burstWindowHours';
  burstWindowInput.min = '0.5';
  burstWindowInput.max = '168';
  burstWindowInput.step = '0.5';
  burstWindowInput.value = '3';

  const burstFractionInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  burstFractionInput.type = 'number';
  burstFractionInput.name = 'burstDayFraction';
  burstFractionInput.min = '0.05';
  burstFractionInput.max = '10';
  burstFractionInput.step = '0.05';
  burstFractionInput.value = '0.5';

  const timezoneInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  timezoneInput.type = 'text';
  timezoneInput.name = 'timezone';
  timezoneInput.value = timezoneVal;

  const monthlyModeSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  monthlyModeSelect.name = 'monthlyMode';
  monthlyModeSelect.dataset.testid = 'monthly-mode-select';
  for (const [val, label] of [
    ['rolling_30d', 'Rolling 30 days (default)'],
    ['calendar_month', 'Calendar month (1st to 1st in budget timezone)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    monthlyModeSelect.append(opt);
  }
  const monthlyModeWrap = makeField(
    'Monthly period mode',
    monthlyModeSelect,
    'Applies when Period is Monthly (DST-safe calendar month boundaries in the budget timezone).',
  );

  const workingDaysModeSelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  workingDaysModeSelect.name = 'workingDaysMode';
  workingDaysModeSelect.dataset.testid = 'working-days-mode';
  for (const [val, label] of [
    ['uniform', 'Every day equally (default)'],
    ['mon_fri', 'Mon–Fri only (weekends 0)'],
    ['custom', 'Custom per-day weights (Sun–Sat)'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    workingDaysModeSelect.append(opt);
  }

  const workingDaysGrid = makeEl(doc, 'div', undefined, 'budgets-days-grid');
  workingDaysGrid.dataset.testid = 'working-days-weights-grid';
  workingDaysGrid.hidden = true;
  const workingDayInputs: HTMLInputElement[] = [];
  for (let dIdx = 0; dIdx < 7; dIdx += 1) {
    const dayCell = makeEl(doc, 'label', undefined, 'budgets-day-cell');
    const dayLbl = makeEl(doc, 'span', DAY_SHORT_LABELS[dIdx], 'budgets-label');
    const dayInp = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
    dayInp.type = 'number';
    dayInp.name = `workingDayWeight${dIdx}`;
    dayInp.dataset.testid = `working-day-weight-${dIdx}`;
    dayInp.min = '0';
    dayInp.step = 'any';
    dayInp.value = dIdx >= 1 && dIdx <= 5 ? '1' : '0';
    dayCell.append(dayLbl, dayInp);
    workingDaysGrid.append(dayCell);
    workingDayInputs.push(dayInp);
  }

  const planStartOffsetInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  planStartOffsetInput.type = 'number';
  planStartOffsetInput.name = 'planStartOffsetPct';
  planStartOffsetInput.dataset.testid = 'plan-start-offset-input';
  planStartOffsetInput.min = '0';
  planStartOffsetInput.max = '99.9';
  planStartOffsetInput.step = 'any';
  planStartOffsetInput.value = '0';

  const quietHoursCheck = makeEl(doc, 'input') as HTMLInputElement;
  quietHoursCheck.type = 'checkbox';
  quietHoursCheck.name = 'quietHoursEnabled';
  quietHoursCheck.dataset.testid = 'quiet-hours-enabled';
  const quietHoursWrap = makeEl(doc, 'label', undefined, 'budgets-check');
  quietHoursWrap.append(quietHoursCheck, makeEl(doc, 'span', 'Enable quiet hours reserve (overnight brake)'));

  const quietHoursFieldsWrap = makeEl(doc, 'div', undefined, 'budgets-quiet-fields');
  quietHoursFieldsWrap.dataset.testid = 'quiet-hours-fields';
  quietHoursFieldsWrap.hidden = true;

  const quietStartInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  quietStartInput.type = 'time';
  quietStartInput.name = 'quietStartTime';
  quietStartInput.dataset.testid = 'quiet-start-time';
  quietStartInput.value = minutesToTimeInput(DEFAULT_QUIET_START_MINUTE);

  const quietEndInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  quietEndInput.type = 'time';
  quietEndInput.name = 'quietEndTime';
  quietEndInput.dataset.testid = 'quiet-end-time';
  quietEndInput.value = minutesToTimeInput(DEFAULT_QUIET_END_MINUTE);

  const quietReserveInput = makeEl(doc, 'input', undefined, 'budgets-input') as HTMLInputElement;
  quietReserveInput.type = 'number';
  quietReserveInput.name = 'quietReservePct';
  quietReserveInput.dataset.testid = 'quiet-reserve-pct';
  quietReserveInput.min = '0.1';
  quietReserveInput.max = '99.9';
  quietReserveInput.step = 'any';
  quietReserveInput.value = String(DEFAULT_QUIET_RESERVE_PCT);

  quietHoursFieldsWrap.append(
    makeField('Quiet start (local time)', quietStartInput),
    makeField('Quiet end (local time)', quietEndInput),
    makeField('Reserve to keep until quiet end (%)', quietReserveInput),
  );

  const agentsOnlySelect = makeEl(doc, 'select', undefined, 'budgets-select') as HTMLSelectElement;
  agentsOnlySelect.name = 'agentsOnly';
  agentsOnlySelect.dataset.testid = 'agents-only-select';
  for (const [val, label] of [
    ['false', 'Everything under the connector (default)'],
    ['true', 'Agents only'],
  ] as const) {
    const opt = makeEl(doc, 'option', label) as HTMLOptionElement;
    opt.value = val;
    agentsOnlySelect.append(opt);
  }
  const agentsOnlyDisclosure = makeEl(doc, 'p', AGENTS_ONLY_DISCLOSURE, 'notice budgets-disclosure');
  agentsOnlyDisclosure.dataset.testid = 'agents-only-disclosure';
  const agentsOnlyWrap = makeEl(doc, 'div', undefined, 'budgets-field');
  agentsOnlyWrap.append(makeField('Hold target on block', agentsOnlySelect), agentsOnlyDisclosure);

  advancedBody.append(
    monthlyModeWrap,
    makeField('Working-day calendar', workingDaysModeSelect, 'Paces allowance across selected working days (weekends 0 stays on plan).'),
    workingDaysGrid,
    makeField('Plan start offset (% already used at start)', planStartOffsetInput),
    quietHoursWrap,
    quietHoursFieldsWrap,
    makeField('Custom warn margin (pts)', warnMarginInput),
    makeField('Custom block margin (pts)', blockMarginInput),
    burstCheckWrap,
    makeField('Burst window (hours)', burstWindowInput),
    makeField('Burst fraction of planned daily burn', burstFractionInput),
    makeField('Timezone (IANA)', timezoneInput),
    agentsOnlyWrap,
  );
  advancedDetails.append(advancedSummary, advancedBody);

  const submitRow = makeEl(doc, 'div', undefined, 'budgets-submit-row');
  const saveBudgetBtn = makeEl(doc, 'button', 'Save budget', 'budgets-btn budgets-btn-primary') as HTMLButtonElement;
  saveBudgetBtn.type = 'submit';
  const cancelEditBtn = makeEl(doc, 'button', 'Cancel edit', 'budgets-btn budgets-btn-secondary') as HTMLButtonElement;
  cancelEditBtn.type = 'button';
  cancelEditBtn.hidden = true;
  submitRow.append(saveBudgetBtn, cancelEditBtn);

  form.append(
    templatesBar,
    makeField('Budget name', nameInput),
    makeField('Owner type', ownerKindSelect),
    connectorSelectWrap,
    connectorUuidWrap,
    groupSelectWrap,
    makeField('Provider', providerSelect),
    measureFieldWrap,
    windowFieldWrap,
    tokenKindWrap,
    currencyWrap,
    allowanceAmountWrap,
    codexHonestNote,
    telemetryN8Note,
    makeField('Period', periodSelect),
    customDaysWrap,
    anchorWrap,
    allowancePctWrap,
    makeField('Pace (% of even pace)', paceInput, '100% = lasts the whole period; 300% = burns 3x faster (~2.3 days on weekly).'),
    presetsRow,
    makeField('Make it last (days)', targetDaysInput, 'Coupled with Pace % above — edit either field.'),
    makeField('Action on block', actionSelect),
    makeField('Overnight warning webhook URL (optional)', webhookInput, 'HTTPS public URL only (max 512 chars); never receives secrets and suppresses during snooze.'),
    defaultsReadout,
    calcBox,
    advancedDetails,
    submitRow,
  );
  editorCard.append(form);
  container.append(editorCard);

  // 5. Admin Cross-Account Overview Card (C11, visible only with explicit `admin` capability grant)
  const adminCard = makeEl(doc, 'article', undefined, 'budgets-card budgets-admin-card');
  adminCard.dataset.testid = 'admin-overview-section';
  adminCard.hidden = true;
  container.append(adminCard);

  function renderAdminOverview(): void {
    adminCard.replaceChildren();
    if (!adminOverview || !adminOverview.admin) {
      adminCard.hidden = true;
      return;
    }
    adminCard.hidden = false;
    const head = makeEl(doc, 'div', undefined, 'budgets-warnings-head');
    head.append(makeEl(doc, 'h3', 'Admin cross-account overview'));
    const toggleWrap = makeEl(doc, 'label', undefined, 'budgets-check');
    const toggleCb = makeEl(doc, 'input') as HTMLInputElement;
    toggleCb.type = 'checkbox';
    toggleCb.dataset.testid = 'admin-edit-toggle';
    toggleCb.checked = adminEditMode;
    toggleCb.addEventListener('change', () => {
      adminEditMode = toggleCb.checked;
      renderAdminOverview();
    });
    toggleWrap.append(toggleCb, makeEl(doc, 'span', 'Enable admin edit (explicit admin capability)'));
    head.append(toggleWrap);
    adminCard.append(
      head,
      makeEl(
        doc,
        'small',
        adminEditMode
          ? 'Admin edit enabled: overrides are audited as admin. Core holds still require step-up release in §3.2.'
          : 'Read-only by default (C11). Toggle above to prepare admin overrides.',
      ),
    );

    if (adminOverview.budgets.length === 0) {
      adminCard.append(makeEl(doc, 'p', 'No budgets across any Account.', 'notice'));
      return;
    }
    for (const b of adminOverview.budgets) {
      const row = makeEl(doc, 'div', undefined, 'budgets-overrides-box');
      row.append(
        makeEl(doc, 'strong', `${b.name} (${STATE_LABELS[b.currentState] ?? b.currentState})`),
        makeEl(doc, 'small', `Account ${b.accountId} · ${b.ownerKind === 'group' ? `Group ${b.groupName || b.groupId}` : `Connector ${b.connectorId}`}`),
      );
      if (adminEditMode && api.createAdminOverride) {
        const hasOpenHold = Boolean(b.activeHoldId || (b.memberHolds && b.memberHolds.length > 0));
        const btn = makeEl(
          doc,
          'button',
          hasOpenHold ? 'Admin: prepare release (+10%)' : 'Admin: allowance +10% (24h)',
          'budgets-btn budgets-btn-secondary',
        ) as HTMLButtonElement;
        btn.type = 'button';
        btn.addEventListener('click', async () => {
          try {
            const out = await api.createAdminOverride!(b.id, {
              kind: hasOpenHold ? 'release_request' : 'allowance_override',
              extraShare: 10,
              extraPct: 10,
              durationHours: 24,
            });
            lastPreparedReleases = out.preparedReleases.length
              ? out.preparedReleases
              : out.preparedRelease
                ? [out.preparedRelease]
                : [];
            renderPreparedReleases();
            await reload();
          } catch (err) {
            setBanner('err', err instanceof Error ? err.message : 'Admin override failed.');
          }
        });
        row.append(btn);
      }
      adminCard.append(row);
    }
  }

  function refreshGroupOptions(): void {
    groupSelect.replaceChildren();
    if (groups.length === 0) {
      const emptyOpt = makeEl(doc, 'option', '— Create a group above first —') as HTMLOptionElement;
      emptyOpt.value = '';
      groupSelect.append(emptyOpt);
      groupIdVal = '';
      return;
    }
    for (const g of groups) {
      const opt = makeEl(doc, 'option', `${g.name} (${g.members.length} members)`) as HTMLOptionElement;
      opt.value = g.id;
      groupSelect.append(opt);
    }
    if (groupIdVal && groups.some((g) => g.id === groupIdVal)) {
      groupSelect.value = groupIdVal;
    } else {
      groupIdVal = groups[0].id;
      groupSelect.value = groupIdVal;
    }
  }

  function refreshConnectorOptions(): void {
    const eligible = nonHoldConnectors();
    const byId = new Map(eligible.map((c) => [c.connectorId, c]));

    connectorSelect.replaceChildren();
    const customOpt = makeEl(
      doc,
      'option',
      eligible.length ? '— Enter connector UUID manually —' : '— Enter connector UUID below —',
    ) as HTMLOptionElement;
    customOpt.value = '';
    connectorSelect.append(customOpt);

    for (const entry of eligible) {
      const opt = makeEl(doc, 'option', entry.label) as HTMLOptionElement;
      opt.value = entry.connectorId;
      connectorSelect.append(opt);
    }

    if (!connectorIdVal && eligible.length > 0) {
      const first = eligible[0];
      connectorIdVal = first.connectorId;
      connectorUuidInput.value = first.connectorId;
      if (first.provider && (first.provider === 'claude-code' || first.provider === 'openai')) {
        providerVal = first.provider;
        providerSelect.value = first.provider;
      }
    }
    if (connectorIdVal && byId.has(connectorIdVal.toLowerCase())) {
      connectorSelect.value = connectorIdVal.toLowerCase();
      connectorUuidInput.value = connectorIdVal.toLowerCase();
    } else {
      connectorSelect.value = '';
      if (connectorIdVal) connectorUuidInput.value = connectorIdVal;
    }
    refreshGroupOptions();
    renderGroupMemberPicker();
    refreshWindowOptions();
  }

  function refreshWindowOptions(): void {
    windowSelect.replaceChildren();
    const weeklyLabel =
      providerVal === 'claude-code'
        ? 'Weekly quota window (seven_day)'
        : 'Weekly quota window (case-insensitive "weekly" label, E482)';
    const defOpt = makeEl(doc, 'option', weeklyLabel) as HTMLOptionElement;
    defOpt.value = 'provider_weekly';
    windowSelect.append(defOpt);

    const matchingBridge = bridgeCandidates.filter(
      (c) => (!connectorIdVal || c.connectorId.toLowerCase() === connectorIdVal.toLowerCase()) && c.provider === providerVal,
    );
    const seenIds = new Set<string>();
    for (const cand of matchingBridge) {
      for (const w of cand.windows ?? []) {
        if (w.unit === 'percent' && w.limit === 100 && !seenIds.has(w.id)) {
          seenIds.add(w.id);
          const opt = makeEl(doc, 'option', `${w.label} (${w.id})`) as HTMLOptionElement;
          opt.value = `window_id:${w.id}`;
          if (typeof w.durationMinutes === 'number') {
            opt.dataset.durationMinutes = String(w.durationMinutes);
          }
          windowSelect.append(opt);
        }
      }
    }
    if ([...windowSelect.options].some((o) => o.value === windowModeVal)) {
      windowSelect.value = windowModeVal;
    } else {
      windowModeVal = 'provider_weekly';
      windowSelect.value = 'provider_weekly';
    }
  }

  function selectedConnectorLooksLikeCodex(): boolean {
    if (providerVal === 'openai') return true;
    const cid = connectorIdVal.toLowerCase();
    if (!cid) return false;
    const coreMatch = coreConnectors.find((c) => c.connectorId.toLowerCase() === cid);
    if (coreMatch) {
      const hay = `${coreMatch.serviceSlug ?? ''} ${coreMatch.serviceName ?? ''} ${coreMatch.handle} ${coreMatch.displayName ?? ''}`;
      if (/codex|openai/i.test(hay)) return true;
    }
    const bridgeMatch = bridgeCandidates.find((c) => c.connectorId.toLowerCase() === cid);
    return Boolean(bridgeMatch && bridgeMatch.provider === 'openai');
  }

  function currentTelemetrySelector(): TelemetrySelector | null {
    if (measureKindVal === 'telemetry_tokens') return { tokenKind: tokenKindVal };
    if (measureKindVal === 'telemetry_cost') {
      const norm = currencyVal.trim().toUpperCase();
      return { currency: /^[A-Z]{3}$/.test(norm) ? norm : 'USD' };
    }
    if (measureKindVal === 'telemetry_requests') return {};
    return null;
  }

  function selectedWindowDurationMinutes(): number | undefined {
    if (measureKindVal !== 'provider_quota') return undefined;
    const selectedOpt = windowSelect.selectedOptions?.[0];
    if (selectedOpt?.dataset?.durationMinutes) {
      const parsed = Number(selectedOpt.dataset.durationMinutes);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return undefined;
  }

  function currentPeriodDays(): number {
    return resolvePeriodDays(periodKindVal, customPeriodDaysVal, selectedWindowDurationMinutes());
  }

  function syncOwnerVisibility(): void {
    const isGroup = ownerKindVal === 'group';
    connectorSelectWrap.hidden = isGroup;
    connectorUuidWrap.hidden = isGroup;
    groupSelectWrap.hidden = !isGroup;
    for (const opt of measureSelect.options) {
      if (opt.value !== 'provider_quota') {
        opt.disabled = isGroup;
      }
    }
    if (isGroup && measureKindVal !== 'provider_quota') {
      measureKindVal = 'provider_quota';
      measureSelect.value = 'provider_quota';
    }
  }

  function refreshMeasureVisibility(): void {
    const isTelemetry = ownerKindVal === 'connector' && measureKindVal !== 'provider_quota';
    windowFieldWrap.hidden = isTelemetry;
    allowancePctWrap.hidden = isTelemetry;
    allowanceAmountWrap.hidden = !isTelemetry;
    tokenKindWrap.hidden = !(isTelemetry && measureKindVal === 'telemetry_tokens');
    currencyWrap.hidden = !(isTelemetry && measureKindVal === 'telemetry_cost');

    if (measureKindVal === 'telemetry_tokens') {
      allowanceAmountLabel.textContent = 'Allowance (tokens)';
    } else if (measureKindVal === 'telemetry_requests') {
      allowanceAmountLabel.textContent = 'Allowance (requests)';
    } else if (measureKindVal === 'telemetry_cost') {
      allowanceAmountLabel.textContent = `Allowance (${currencyVal.trim().toUpperCase() || 'USD'})`;
    }

    const providerResetOpt = [...periodSelect.options].find((o) => o.value === 'provider_reset');
    if (providerResetOpt) {
      providerResetOpt.disabled = isTelemetry;
    }
    if (isTelemetry && periodKindVal === 'provider_reset') {
      periodKindVal = 'daily';
      periodSelect.value = 'daily';
      const pDays = currentPeriodDays();
      if (burnPlanModeVal === 'pace_percent') {
        targetDaysVal = targetDaysFromPace(pDays, pacePercentVal);
        targetDaysInput.value = formatOneDecimal(targetDaysVal);
      } else {
        pacePercentVal = paceFromTargetDays(pDays, targetDaysVal);
        paceInput.value = formatOneDecimal(pacePercentVal);
      }
    }

    codexHonestNote.hidden = !(isTelemetry || selectedConnectorLooksLikeCodex());
    telemetryN8Note.hidden = !isTelemetry;
  }

  function syncWorkingDayInputsFromState(): void {
    const mode = detectWorkingDaysMode(workingDaysWeightsVal);
    workingDaysModeSelect.value = mode;
    workingDaysGrid.hidden = mode === 'uniform';
    const vals = workingDaysWeightsVal ?? MON_FRI_WEIGHTS;
    for (let i = 0; i < 7; i += 1) {
      workingDayInputs[i].value = String(vals[i] ?? 0);
    }
  }

  function readWorkingDaysFromInputs(): number[] | null {
    if (workingDaysModeSelect.value === 'uniform') return null;
    const out: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const n = Number(workingDayInputs[i].value);
      out.push(Number.isFinite(n) && n >= 0 ? n : 0);
    }
    return out;
  }

  function updateCalculatorUI(): void {
    syncOwnerVisibility();
    refreshMeasureVisibility();
    customDaysWrap.hidden = periodKindVal !== 'custom_days';
    anchorWrap.hidden = periodKindVal === 'provider_reset';
    const warnNum = customWarnMarginVal.trim() === '' ? null : Number(customWarnMarginVal);
    const blockNum = customBlockMarginVal.trim() === '' ? null : Number(customBlockMarginVal);
    const selectedGroup = ownerKindVal === 'group' ? groups.find((g) => g.id === groupIdVal) : undefined;
    const memberCount = selectedGroup ? Math.max(1, selectedGroup.members.length) : 1;

    const previewAnchorIso =
      periodKindVal === 'provider_reset'
        ? null
        : datetimeLocalInZoneToIso(anchorInput.value || anchorLocalVal, timezoneVal || 'UTC');
    const editedBudget = editingId ? budgets.find((b) => b.id === editingId) : undefined;

    const calc = calculateBurnPlan({
      periodKind: periodKindVal,
      monthlyMode: monthlyModeVal,
      customPeriodDays: periodKindVal === 'custom_days' ? customPeriodDaysVal : null,
      windowDurationMinutes: selectedWindowDurationMinutes(),
      measureKind: measureKindVal,
      telemetrySelector: currentTelemetrySelector(),
      allowanceAmount: measureKindVal !== 'provider_quota' ? allowanceAmountVal : null,
      allowancePct: measureKindVal === 'provider_quota' ? allowancePctVal : 100,
      workingDaysWeights: workingDaysWeightsVal,
      planStartOffsetPct: planStartOffsetPctVal,
      timezone: timezoneVal,
      nowMs: Date.now(),
      anchorAt: editedBudget?.anchorAt ?? previewAnchorIso,
      resetsAt: editedBudget?.lastResetsAt ?? null,
      burnPlanMode: burnPlanModeVal,
      pacePercent: pacePercentVal,
      targetDays: targetDaysVal,
      warnMarginPts: warnNum !== null && Number.isFinite(warnNum) && warnNum > 0 ? warnNum : null,
      blockMarginPts: blockNum !== null && Number.isFinite(blockNum) && blockNum > 0 ? blockNum : null,
      burstEnabled: burstEnabledVal,
      burstWindowHours: burstWindowHoursVal,
      burstDayFraction: burstDayFractionVal,
      memberCount,
    });

    calcBadge.textContent = calc.summaryBadge;
    calcDuration.textContent = calc.durationSentence;
    calcDaily.textContent = calc.dailyShareSentence;
    if (calc.calendarSentence) {
      calcCalendar.textContent = calc.calendarSentence;
      calcCalendar.hidden = false;
    } else {
      calcCalendar.textContent = '';
      calcCalendar.hidden = true;
    }
    calcBurst.textContent = calc.burstSentence;
    calcMargins.textContent = calc.marginsSentence;
    defaultsReadout.textContent = `Default margins for this plan: Warn +${formatOneDecimal(calc.defaultWarnMarginPts)} pts · Block +${formatOneDecimal(calc.defaultBlockMarginPts)} pts`;

    const chartModel = buildBurnChartModel({
      plan: calc,
      periodKind: periodKindVal,
      ownerKind: ownerKindVal,
      usedPct: editedBudget?.lastUsedPct ?? null,
      resetsAt: editedBudget?.lastResetsAt ?? null,
      anchorAt: editedBudget?.anchorAt ?? previewAnchorIso,
      timezone: timezoneVal,
    });
    chartSlot.replaceChildren(renderBurnChartSvg(doc, chartModel, 'budget-burn-chart'));
  }

  function applyTemplate(templateId: string): void {
    const tpl = getBudgetTemplate(templateId);
    if (!tpl) {
      templatePreviewNote.textContent = '';
      templatePreviewNote.hidden = true;
      return;
    }

    templateSelect.value = tpl.id;
    if (!nameInput.value.trim() || lastAppliedTemplateName === nameInput.value.trim()) {
      nameVal = tpl.name;
      nameInput.value = tpl.name;
      lastAppliedTemplateName = tpl.name;
    }

    if (tpl.measureKind !== 'provider_quota' && ownerKindVal === 'group') {
      ownerKindVal = 'connector';
      ownerKindSelect.value = 'connector';
    }

    measureKindVal = tpl.measureKind;
    measureSelect.value = tpl.measureKind;
    providerVal = tpl.provider;
    providerSelect.value = tpl.provider;

    if (tpl.measureKind === 'telemetry_tokens' && tpl.telemetrySelector && 'tokenKind' in tpl.telemetrySelector) {
      tokenKindVal = tpl.telemetrySelector.tokenKind;
      tokenKindSelect.value = tokenKindVal;
    } else if (tpl.measureKind === 'telemetry_cost' && tpl.telemetrySelector && 'currency' in tpl.telemetrySelector) {
      currencyVal = tpl.telemetrySelector.currency;
      currencyInput.value = currencyVal;
    }

    if (tpl.allowanceAmount !== null) {
      allowanceAmountVal = tpl.allowanceAmount;
      allowanceAmountInput.value = String(tpl.allowanceAmount);
    }

    windowModeVal = tpl.windowSelector.mode === 'window_id' ? `window_id:${tpl.windowSelector.windowId}` : 'provider_weekly';
    periodKindVal = tpl.periodKind;
    periodSelect.value = tpl.periodKind;
    allowancePctVal = tpl.allowancePct;
    allowanceInput.value = String(tpl.allowancePct);
    burnPlanModeVal = tpl.burnPlanMode;
    pacePercentVal = tpl.pacePercent;
    paceInput.value = formatOneDecimal(tpl.pacePercent);
    targetDaysVal = tpl.targetDays;
    targetDaysInput.value = formatOneDecimal(tpl.targetDays);
    burstEnabledVal = tpl.burstEnabled;
    burstEnabledCheck.checked = tpl.burstEnabled;
    burstWindowHoursVal = tpl.burstWindowHours;
    burstWindowInput.value = String(tpl.burstWindowHours);
    burstDayFractionVal = tpl.burstDayFraction;
    burstFractionInput.value = String(tpl.burstDayFraction);
    monthlyModeVal = tpl.monthlyMode;
    monthlyModeSelect.value = tpl.monthlyMode;
    workingDaysWeightsVal = tpl.workingDaysWeights ? [...tpl.workingDaysWeights] : null;
    syncWorkingDayInputsFromState();
    planStartOffsetPctVal = 0;
    planStartOffsetInput.value = '0';
    actionOnBlockVal = tpl.actionOnBlock;
    actionSelect.value = tpl.actionOnBlock;
    agentsOnlyVal = tpl.agentsOnly;
    agentsOnlySelect.value = tpl.agentsOnly ? 'true' : 'false';

    templatePreviewNote.textContent = tpl.workingDayHint
      ? `${tpl.previewNote} (working-day weights Mon–Fri: ${tpl.workingDayHint.monFriWeights.join(', ')})`
      : tpl.previewNote;
    templatePreviewNote.hidden = false;

    refreshWindowOptions();
    updateCalculatorUI();
  }

  templateSelect.addEventListener('change', () => {
    applyTemplate(templateSelect.value);
  });

  measureSelect.addEventListener('change', () => {
    measureKindVal = measureSelect.value as MeasureKind;
    if (measureKindVal !== 'provider_quota' && providerVal === 'claude-code' && !editingId) {
      providerVal = 'custom';
      providerSelect.value = 'custom';
    }
    updateCalculatorUI();
  });

  tokenKindSelect.addEventListener('change', () => {
    tokenKindVal = tokenKindSelect.value as TokenKind;
    updateCalculatorUI();
  });

  currencyInput.addEventListener('input', () => {
    currencyVal = currencyInput.value.trim().toUpperCase();
    updateCalculatorUI();
  });

  allowanceAmountInput.addEventListener('input', () => {
    const num = Number(allowanceAmountInput.value);
    if (Number.isFinite(num) && num > 0) {
      allowanceAmountVal = num;
      updateCalculatorUI();
    }
  });

  // Event wiring for two-way pace <-> targetDays coupling
  ownerKindSelect.addEventListener('change', () => {
    ownerKindVal = ownerKindSelect.value === 'group' ? 'group' : 'connector';
    refreshGroupOptions();
    updateCalculatorUI();
  });

  groupSelect.addEventListener('change', () => {
    groupIdVal = groupSelect.value;
    updateCalculatorUI();
  });

  paceInput.addEventListener('input', () => {
    const num = Number(paceInput.value);
    if (Number.isFinite(num) && num > 0) {
      burnPlanModeVal = 'pace_percent';
      pacePercentVal = num;
      targetDaysVal = targetDaysFromPace(currentPeriodDays(), num);
      targetDaysInput.value = formatOneDecimal(targetDaysVal);
      updateCalculatorUI();
    }
  });

  targetDaysInput.addEventListener('input', () => {
    const num = Number(targetDaysInput.value);
    if (Number.isFinite(num) && num > 0) {
      burnPlanModeVal = 'target_days';
      targetDaysVal = num;
      pacePercentVal = paceFromTargetDays(currentPeriodDays(), num);
      paceInput.value = formatOneDecimal(pacePercentVal);
      updateCalculatorUI();
    }
  });

  preset100.addEventListener('click', () => {
    burnPlanModeVal = 'pace_percent';
    pacePercentVal = 100;
    paceInput.value = '100';
    targetDaysVal = targetDaysFromPace(currentPeriodDays(), 100);
    targetDaysInput.value = formatOneDecimal(targetDaysVal);
    updateCalculatorUI();
  });

  preset300.addEventListener('click', () => {
    burnPlanModeVal = 'pace_percent';
    pacePercentVal = 300;
    paceInput.value = '300';
    targetDaysVal = targetDaysFromPace(currentPeriodDays(), 300);
    targetDaysInput.value = formatOneDecimal(targetDaysVal);
    updateCalculatorUI();
  });

  periodSelect.addEventListener('change', () => {
    periodKindVal = periodSelect.value as PeriodKind;
    const pDays = currentPeriodDays();
    if (burnPlanModeVal === 'pace_percent') {
      targetDaysVal = targetDaysFromPace(pDays, pacePercentVal);
      targetDaysInput.value = formatOneDecimal(targetDaysVal);
    } else {
      pacePercentVal = paceFromTargetDays(pDays, targetDaysVal);
      paceInput.value = formatOneDecimal(pacePercentVal);
    }
    updateCalculatorUI();
  });

  customDaysInput.addEventListener('input', () => {
    const num = Number(customDaysInput.value);
    if (Number.isFinite(num) && num > 0) {
      customPeriodDaysVal = num;
      const pDays = currentPeriodDays();
      if (burnPlanModeVal === 'pace_percent') {
        targetDaysVal = targetDaysFromPace(pDays, pacePercentVal);
        targetDaysInput.value = formatOneDecimal(targetDaysVal);
      } else {
        pacePercentVal = paceFromTargetDays(pDays, targetDaysVal);
        paceInput.value = formatOneDecimal(pacePercentVal);
      }
      updateCalculatorUI();
    }
  });

  connectorSelect.addEventListener('change', () => {
    if (connectorSelect.value) {
      connectorIdVal = connectorSelect.value;
      connectorUuidInput.value = connectorSelect.value;
      if (measureKindVal === 'provider_quota') {
        const match = bridgeCandidates.find((c) => c.connectorId.toLowerCase() === connectorIdVal.toLowerCase());
        if (match && (match.provider === 'claude-code' || match.provider === 'openai')) {
          providerVal = match.provider;
          providerSelect.value = match.provider;
        }
      }
      refreshWindowOptions();
      updateCalculatorUI();
    }
  });

  connectorUuidInput.addEventListener('input', () => {
    connectorIdVal = connectorUuidInput.value.trim();
    updateCalculatorUI();
  });

  providerSelect.addEventListener('change', () => {
    providerVal = providerSelect.value as BudgetProvider;
    windowModeVal = 'provider_weekly';
    refreshWindowOptions();
    updateCalculatorUI();
  });

  windowSelect.addEventListener('change', () => {
    windowModeVal = windowSelect.value;
    updateCalculatorUI();
  });

  allowanceInput.addEventListener('input', () => {
    const num = Number(allowanceInput.value);
    if (Number.isFinite(num) && num > 0 && num <= 100) {
      allowancePctVal = num;
      updateCalculatorUI();
    }
  });

  actionSelect.addEventListener('change', () => {
    actionOnBlockVal = actionSelect.value as ActionOnBlock;
  });

  webhookInput.addEventListener('input', () => {
    webhookUrlVal = webhookInput.value;
  });

  warnMarginInput.addEventListener('input', () => {
    customWarnMarginVal = warnMarginInput.value;
    updateCalculatorUI();
  });

  blockMarginInput.addEventListener('input', () => {
    customBlockMarginVal = blockMarginInput.value;
    updateCalculatorUI();
  });

  burstEnabledCheck.addEventListener('change', () => {
    burstEnabledVal = burstEnabledCheck.checked;
    updateCalculatorUI();
  });

  burstWindowInput.addEventListener('input', () => {
    const num = Number(burstWindowInput.value);
    if (Number.isFinite(num) && num > 0) {
      burstWindowHoursVal = num;
      updateCalculatorUI();
    }
  });

  burstFractionInput.addEventListener('input', () => {
    const num = Number(burstFractionInput.value);
    if (Number.isFinite(num) && num > 0) {
      burstDayFractionVal = num;
      updateCalculatorUI();
    }
  });

  monthlyModeSelect.addEventListener('change', () => {
    monthlyModeVal = monthlyModeSelect.value === 'calendar_month' ? 'calendar_month' : 'rolling_30d';
    updateCalculatorUI();
  });

  workingDaysModeSelect.addEventListener('change', () => {
    const mode = workingDaysModeSelect.value;
    if (mode === 'uniform') {
      workingDaysWeightsVal = null;
      workingDaysGrid.hidden = true;
    } else if (mode === 'mon_fri') {
      workingDaysWeightsVal = [...MON_FRI_WEIGHTS];
      syncWorkingDayInputsFromState();
    } else {
      workingDaysGrid.hidden = false;
      workingDaysWeightsVal = readWorkingDaysFromInputs() ?? [...MON_FRI_WEIGHTS];
    }
    updateCalculatorUI();
  });

  for (const dayInp of workingDayInputs) {
    dayInp.addEventListener('input', () => {
      if (workingDaysModeSelect.value === 'mon_fri') {
        workingDaysModeSelect.value = 'custom';
      }
      workingDaysWeightsVal = readWorkingDaysFromInputs();
      updateCalculatorUI();
    });
  }

  planStartOffsetInput.addEventListener('input', () => {
    const num = Number(planStartOffsetInput.value);
    if (Number.isFinite(num) && num >= 0 && num < 100) {
      planStartOffsetPctVal = num;
      updateCalculatorUI();
    }
  });

  quietHoursCheck.addEventListener('change', () => {
    quietHoursEnabledVal = quietHoursCheck.checked;
    quietHoursFieldsWrap.hidden = !quietHoursEnabledVal;
  });

  quietStartInput.addEventListener('input', () => {
    const m = timeInputToMinutes(quietStartInput.value);
    if (m !== null) quietStartMinuteVal = m;
  });

  quietEndInput.addEventListener('input', () => {
    const m = timeInputToMinutes(quietEndInput.value);
    if (m !== null) quietEndMinuteVal = m;
  });

  quietReserveInput.addEventListener('input', () => {
    const n = Number(quietReserveInput.value);
    if (Number.isFinite(n) && n > 0 && n < 100) quietReservePctVal = n;
  });

  timezoneInput.addEventListener('input', () => {
    timezoneVal = timezoneInput.value.trim() || 'UTC';
    updateCalculatorUI();
  });

  anchorInput.addEventListener('input', () => {
    anchorLocalVal = anchorInput.value;
    updateCalculatorUI();
  });
  anchorInput.addEventListener('change', () => {
    anchorLocalVal = anchorInput.value;
    updateCalculatorUI();
  });

  agentsOnlySelect.addEventListener('change', () => {
    agentsOnlyVal = agentsOnlySelect.value === 'true';
  });

  nameInput.addEventListener('input', () => {
    nameVal = nameInput.value;
    if (nameVal !== lastAppliedTemplateName) {
      lastAppliedTemplateName = null;
    }
  });

  function loadIntoEditor(b: BudgetDefinition): void {
    editingId = b.id;
    lastAppliedTemplateName = null;
    templateSelect.value = '';
    templatePreviewNote.textContent = '';
    templatePreviewNote.hidden = true;
    editorHeading.textContent = `Edit budget: ${b.name}`;
    cancelEditBtn.hidden = false;
    nameVal = b.name;
    nameInput.value = b.name;
    ownerKindVal = b.ownerKind ?? 'connector';
    ownerKindSelect.value = ownerKindVal;
    connectorIdVal = b.connectorId ?? '';
    connectorUuidInput.value = b.connectorId ?? '';
    groupIdVal = b.groupId ?? '';
    providerVal = b.provider;
    providerSelect.value = b.provider;
    measureKindVal = b.measureKind ?? 'provider_quota';
    measureSelect.value = measureKindVal;
    if (measureKindVal === 'telemetry_tokens' && b.telemetrySelector && 'tokenKind' in b.telemetrySelector) {
      tokenKindVal = b.telemetrySelector.tokenKind;
      tokenKindSelect.value = tokenKindVal;
    }
    if (measureKindVal === 'telemetry_cost' && b.telemetrySelector && 'currency' in b.telemetrySelector) {
      currencyVal = b.telemetrySelector.currency;
      currencyInput.value = currencyVal;
    }
    if (typeof b.allowanceAmount === 'number' && b.allowanceAmount > 0) {
      allowanceAmountVal = b.allowanceAmount;
      allowanceAmountInput.value = String(b.allowanceAmount);
    }
    windowModeVal = b.windowSelector.mode === 'window_id' ? `window_id:${b.windowSelector.windowId}` : 'provider_weekly';
    periodKindVal = b.periodKind;
    periodSelect.value = b.periodKind;
    if (b.customPeriodDays) {
      customPeriodDaysVal = b.customPeriodDays;
      customDaysInput.value = String(b.customPeriodDays);
    }
    allowancePctVal = b.allowancePct;
    allowanceInput.value = String(b.allowancePct);
    burnPlanModeVal = b.burnPlanMode;
    pacePercentVal = b.pacePercent;
    paceInput.value = formatOneDecimal(b.pacePercent);
    targetDaysVal = b.targetDays;
    targetDaysInput.value = formatOneDecimal(b.targetDays);
    actionOnBlockVal = b.actionOnBlock;
    actionSelect.value = b.actionOnBlock;
    webhookUrlVal = b.webhookUrl ?? '';
    webhookInput.value = webhookUrlVal;
    customWarnMarginVal = b.warnMarginPts !== null ? String(b.warnMarginPts) : '';
    warnMarginInput.value = customWarnMarginVal;
    customBlockMarginVal = b.blockMarginPts !== null ? String(b.blockMarginPts) : '';
    blockMarginInput.value = customBlockMarginVal;
    burstEnabledVal = b.burstEnabled;
    burstEnabledCheck.checked = b.burstEnabled;
    burstWindowHoursVal = b.burstWindowHours;
    burstWindowInput.value = String(b.burstWindowHours);
    burstDayFractionVal = b.burstDayFraction;
    burstFractionInput.value = String(b.burstDayFraction);
    monthlyModeVal = b.monthlyMode === 'calendar_month' ? 'calendar_month' : 'rolling_30d';
    monthlyModeSelect.value = monthlyModeVal;
    workingDaysWeightsVal = b.workingDaysWeights ? [...b.workingDaysWeights] : null;
    syncWorkingDayInputsFromState();
    planStartOffsetPctVal = typeof b.planStartOffsetPct === 'number' ? b.planStartOffsetPct : 0;
    planStartOffsetInput.value = String(planStartOffsetPctVal);
    quietHoursEnabledVal = b.quietHoursEnabled === true;
    quietHoursCheck.checked = quietHoursEnabledVal;
    quietHoursFieldsWrap.hidden = !quietHoursEnabledVal;
    quietStartMinuteVal = typeof b.quietStartMinute === 'number' ? b.quietStartMinute : DEFAULT_QUIET_START_MINUTE;
    quietStartInput.value = minutesToTimeInput(quietStartMinuteVal);
    quietEndMinuteVal = typeof b.quietEndMinute === 'number' ? b.quietEndMinute : DEFAULT_QUIET_END_MINUTE;
    quietEndInput.value = minutesToTimeInput(quietEndMinuteVal);
    quietReservePctVal = typeof b.quietReservePct === 'number' ? b.quietReservePct : DEFAULT_QUIET_RESERVE_PCT;
    quietReserveInput.value = String(quietReservePctVal);
    timezoneVal = b.timezone;
    timezoneInput.value = b.timezone;
    anchorLocalVal = b.anchorAt
      ? isoToDatetimeLocalInZone(b.anchorAt, b.timezone)
      : defaultAnchorLocalInZone(Date.now(), b.timezone);
    anchorInput.value = anchorLocalVal;
    agentsOnlyVal = b.agentsOnly;
    agentsOnlySelect.value = b.agentsOnly ? 'true' : 'false';
    refreshConnectorOptions();
    updateCalculatorUI();
  }

  function resetEditor(): void {
    editingId = null;
    lastAppliedTemplateName = null;
    templateSelect.value = '';
    templatePreviewNote.textContent = '';
    templatePreviewNote.hidden = true;
    editorHeading.textContent = 'New budget (Simple setup)';
    cancelEditBtn.hidden = true;
    nameVal = '';
    nameInput.value = '';
    ownerKindVal = 'connector';
    ownerKindSelect.value = 'connector';
    measureKindVal = 'provider_quota';
    measureSelect.value = 'provider_quota';
    tokenKindVal = 'total';
    tokenKindSelect.value = 'total';
    currencyVal = 'USD';
    currencyInput.value = 'USD';
    allowanceAmountVal = 1_000_000;
    allowanceAmountInput.value = '1000000';
    periodKindVal = 'provider_reset';
    periodSelect.value = 'provider_reset';
    allowancePctVal = 100;
    allowanceInput.value = '100';
    burnPlanModeVal = 'pace_percent';
    pacePercentVal = 100;
    paceInput.value = '100';
    targetDaysVal = targetDaysFromPace(currentPeriodDays(), 100);
    targetDaysInput.value = formatOneDecimal(targetDaysVal);
    actionOnBlockVal = 'hold_connector';
    actionSelect.value = 'hold_connector';
    webhookUrlVal = '';
    webhookInput.value = '';
    customWarnMarginVal = '';
    warnMarginInput.value = '';
    customBlockMarginVal = '';
    blockMarginInput.value = '';
    burstEnabledVal = true;
    burstEnabledCheck.checked = true;
    burstWindowHoursVal = 3;
    burstWindowInput.value = '3';
    burstDayFractionVal = 0.5;
    burstFractionInput.value = '0.5';
    monthlyModeVal = 'rolling_30d';
    monthlyModeSelect.value = 'rolling_30d';
    workingDaysWeightsVal = null;
    syncWorkingDayInputsFromState();
    planStartOffsetPctVal = 0;
    planStartOffsetInput.value = '0';
    quietHoursEnabledVal = false;
    quietHoursCheck.checked = false;
    quietHoursFieldsWrap.hidden = true;
    quietStartMinuteVal = DEFAULT_QUIET_START_MINUTE;
    quietStartInput.value = minutesToTimeInput(DEFAULT_QUIET_START_MINUTE);
    quietEndMinuteVal = DEFAULT_QUIET_END_MINUTE;
    quietEndInput.value = minutesToTimeInput(DEFAULT_QUIET_END_MINUTE);
    quietReservePctVal = DEFAULT_QUIET_RESERVE_PCT;
    quietReserveInput.value = String(DEFAULT_QUIET_RESERVE_PCT);
    anchorLocalVal = defaultAnchorLocalInZone(Date.now(), timezoneVal);
    anchorInput.value = anchorLocalVal;
    agentsOnlyVal = false;
    agentsOnlySelect.value = 'false';
    updateCalculatorUI();
  }

  cancelEditBtn.addEventListener('click', () => {
    setBanner('clear');
    resetEditor();
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    setBanner('clear');
    const trimmedName = nameInput.value.trim();
    if (!trimmedName) {
      setBanner('err', 'Enter a name for this budget.');
      return;
    }

    const trimmedConn = connectorUuidInput.value.trim();
    if (ownerKindVal === 'connector') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedConn)) {
        setBanner('err', 'Choose a connector or enter a valid Connector UUID.');
        return;
      }
      if (enrolment.holdConnectorId && trimmedConn.toLowerCase() === enrolment.holdConnectorId.toLowerCase()) {
        setBanner('err', 'The Account hold Connector cannot have a budget (R2-N6).');
        return;
      }
    } else if (!groupSelect.value) {
      setBanner('err', 'Create and select a connector group first.');
      return;
    }

    let validatedWebhook: string | null = null;
    try {
      validatedWebhook = validateWebhookUrlSyntax(webhookInput.value);
    } catch (err) {
      if (err instanceof WebhookUrlError) {
        setBanner('err', err.message);
        return;
      }
      throw err;
    }

    const effectiveMeasureKind: MeasureKind = ownerKindVal === 'group' ? 'provider_quota' : measureKindVal;
    let telemetrySelector: Record<string, unknown> | null = null;
    let allowanceAmount: number | null = null;
    if (effectiveMeasureKind !== 'provider_quota') {
      const parsedAmount = Number(allowanceAmountInput.value);
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        setBanner('err', 'Enter a positive allowance amount (> 0) for telemetry budgets.');
        return;
      }
      allowanceAmount = parsedAmount;
      if (effectiveMeasureKind === 'telemetry_tokens') {
        telemetrySelector = { tokenKind: tokenKindVal };
      } else if (effectiveMeasureKind === 'telemetry_cost') {
        const cur = currencyInput.value.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(cur)) {
          setBanner('err', 'Enter a 3-letter ISO currency code (e.g. USD or EUR) for cost budgets.');
          return;
        }
        telemetrySelector = { currency: cur };
      } else {
        telemetrySelector = {};
      }
    }

    const windowSelector: WindowSelector =
      effectiveMeasureKind !== 'provider_quota'
        ? { mode: 'telemetry' }
        : windowModeVal.startsWith('window_id:')
          ? {
              mode: 'window_id',
              windowId: windowModeVal.slice('window_id:'.length),
              ...(selectedWindowDurationMinutes() ? { durationMinutes: selectedWindowDurationMinutes() } : {}),
            }
          : { mode: 'provider_weekly' };

    const selectedOptionText =
      ownerKindVal === 'connector' && connectorSelect.value && connectorSelect.selectedOptions?.[0]
        ? connectorSelect.selectedOptions[0].textContent
        : null;

    const resolvedTz = timezoneVal || 'UTC';
    const resolvedAnchorAt =
      periodKindVal === 'provider_reset'
        ? null
        : datetimeLocalInZoneToIso(anchorInput.value || anchorLocalVal, resolvedTz) ?? new Date().toISOString();

    let submittedWeights: number[] | null = null;
    if (workingDaysModeSelect.value !== 'uniform') {
      submittedWeights = [];
      let wSum = 0;
      for (let i = 0; i < 7; i += 1) {
        const w = Number(workingDayInputs[i].value);
        if (!Number.isFinite(w) || w < 0) {
          setBanner('err', 'Working-day weights must be finite numbers >= 0.');
          return;
        }
        submittedWeights.push(w);
        wSum += w;
      }
      if (!(wSum > 0)) {
        setBanner('err', 'Working-day weights must have a sum > 0.');
        return;
      }
    }

    const parsedOffset = planStartOffsetInput.value.trim() === '' ? 0 : Number(planStartOffsetInput.value);
    if (!Number.isFinite(parsedOffset) || parsedOffset < 0 || parsedOffset >= 100) {
      setBanner('err', 'Plan start offset must be >= 0 and < 100.');
      return;
    }

    let qStart: number | null = null;
    let qEnd: number | null = null;
    let qReserve: number | null = null;
    if (quietHoursCheck.checked) {
      qStart = timeInputToMinutes(quietStartInput.value);
      qEnd = timeInputToMinutes(quietEndInput.value);
      qReserve = Number(quietReserveInput.value);
      if (qStart === null || qEnd === null || qStart === qEnd) {
        setBanner('err', 'Quiet hours require valid start and end times that differ.');
        return;
      }
      if (!Number.isFinite(qReserve) || qReserve <= 0 || qReserve >= 100) {
        setBanner('err', 'Quiet hours reserve must be > 0% and < 100%.');
        return;
      }
    }

    const payload: Record<string, unknown> = {
      name: trimmedName,
      ownerKind: ownerKindVal,
      connectorId: ownerKindVal === 'connector' ? trimmedConn.toLowerCase() : null,
      groupId: ownerKindVal === 'group' ? groupSelect.value : null,
      connectorLabel: selectedOptionText,
      provider: providerVal,
      measureKind: effectiveMeasureKind,
      telemetrySelector,
      allowanceAmount,
      windowSelector,
      periodKind: periodKindVal,
      monthlyMode: monthlyModeSelect.value === 'calendar_month' ? 'calendar_month' : 'rolling_30d',
      customPeriodDays: periodKindVal === 'custom_days' ? customPeriodDaysVal : null,
      anchorAt: resolvedAnchorAt,
      timezone: resolvedTz,
      workingDaysWeights: submittedWeights,
      planStartOffsetPct: parsedOffset,
      allowancePct: effectiveMeasureKind === 'provider_quota' ? allowancePctVal : 100,
      burnPlanMode: burnPlanModeVal,
      pacePercent: pacePercentVal,
      targetDays: targetDaysVal,
      warnMarginPts: customWarnMarginVal.trim() === '' ? null : Number(customWarnMarginVal),
      blockMarginPts: customBlockMarginVal.trim() === '' ? null : Number(customBlockMarginVal),
      burstEnabled: burstEnabledVal,
      burstWindowHours: burstWindowHoursVal,
      burstDayFraction: burstDayFractionVal,
      actionOnBlock: actionOnBlockVal,
      agentsOnly: agentsOnlySelect.value === 'true',
      quietHoursEnabled: quietHoursCheck.checked,
      quietStartMinute: qStart,
      quietEndMinute: qEnd,
      quietReservePct: qReserve,
      webhookUrl: validatedWebhook,
      enabled: true,
    };

    saveBudgetBtn.disabled = true;
    try {
      const saved = await api.saveBudget(payload, editingId);
      setBanner('ok', editingId ? `Updated budget "${saved.budget.name}".` : `Created budget "${saved.budget.name}".`);
      resetEditor();
      await reload();
    } catch (err) {
      setBanner('err', err instanceof Error ? err.message : 'Could not save budget.');
    } finally {
      saveBudgetBtn.disabled = false;
    }
  });

  async function reload(): Promise<void> {
    try {
      if (api.checkWriteCapable) {
        writeCapable = await api.checkWriteCapable();
      }
      const state = await api.fetchState();
      backendAvailable = true;
      enrolment = state.enrolment;
      coreConnectors = state.connectors;
      budgets = state.budgets;
      groups = state.groups ?? [];
      if (state.warnings) warnings = state.warnings;
      if (state.heartbeat !== undefined) heartbeat = state.heartbeat;

      if (api.fetchWarnings) {
        const wData = await api.fetchWarnings().catch(() => null);
        if (wData) {
          warnings = wData.warnings;
          if (wData.heartbeat !== undefined) heartbeat = wData.heartbeat;
        }
      } else if (api.fetchHeartbeat) {
        heartbeat = await api.fetchHeartbeat().catch(() => heartbeat);
      }

      if (api.fetchAdminOverview) {
        adminOverview = await api.fetchAdminOverview().catch(() => null);
      }
    } catch {
      backendAvailable = false;
    }
    saveBudgetBtn.disabled = !writeCapable || !backendAvailable;
    saveGroupBtn.disabled = !writeCapable || !backendAvailable;
    renderWarningsPanel();
    renderPreparedReleases();
    renderEnrolment();
    renderGroupsList();
    renderBudgetsList();
    renderAdminOverview();
    refreshConnectorOptions();
    updateCalculatorUI();
  }

  refreshConnectorOptions();
  updateCalculatorUI();
  void reload();

  return {
    updateBridgeCandidates: (candidates: BridgeConnectorCandidate[]) => {
      bridgeCandidates = candidates;
      refreshConnectorOptions();
      updateCalculatorUI();
    },
    reload,
  };
}
