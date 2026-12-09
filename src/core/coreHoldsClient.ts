import type {
  OpenCoreHoldInfo,
  QuotaObservationPoint,
  ReleaseWindowInfo,
  TelemetryCostRollupPoint,
  TelemetryHourRollupPoint,
  TelemetryRollupsData,
} from '../shared/types.js';

export interface CoreConnectorInfo {
  connectorId: string;
  handle: string;
  displayName: string | null;
  status: string;
  serviceSlug: string | null;
  serviceName: string | null;
}

export interface CoreAccountReadings {
  accountId: string;
  asOf: string;
  from: string;
  to: string;
  connectors: CoreConnectorInfo[];
  holds: OpenCoreHoldInfo[];
  releaseWindows: ReleaseWindowInfo[];
  observations: QuotaObservationPoint[];
  observationsTruncated: boolean;
  rollups: TelemetryRollupsData;
}

export type CoreCallResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      transientFailOpen: boolean;
    };

export type FetchLike = typeof globalThis.fetch;

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Strict parser for Core `rollups.cost[].amount` (returned as a STRING from
 * `TelemetryProjectionService.connectorUsageRollup`) and rollup counters.
 * Rejects empty strings, non-numeric suffixes, `NaN`, `Infinity`, and `< 0`.
 */
export function parseStrictNonNegativeAmount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed === 0 ? 0 : parsed;
}

function parseOptionalCount(raw: unknown): number | null {
  if (raw === undefined || raw === null) return 0;
  return parseStrictNonNegativeAmount(raw);
}

/**
 * Type-safe parser for Core `readings.rollups` (`TelemetryProjectionService.connectorUsageRollup`).
 * Rejects invalid, NaN, or negative cost amounts without poisoning the Account pass.
 */
export function parseTelemetryRollups(raw: unknown): TelemetryRollupsData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      from: null,
      to: null,
      clock: null,
      truncated: false,
      hours: [],
      cost: [],
      rejectedCostRows: 0,
    };
  }
  const r = raw as Record<string, unknown>;
  const hours: TelemetryHourRollupPoint[] = [];
  for (const item of Array.isArray(r.hours) ? r.hours : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const h = item as Record<string, unknown>;
    const connectorId = typeof h.connectorId === 'string' ? h.connectorId.trim().toLowerCase() : '';
    const hourMs = typeof h.hour === 'string' ? Date.parse(h.hour) : NaN;
    if (!connectorId || !Number.isFinite(hourMs)) continue;

    const events = parseOptionalCount(h.events);
    const requests = parseOptionalCount(h.requests);
    const inputTokens = parseOptionalCount(h.inputTokens);
    const outputTokens = parseOptionalCount(h.outputTokens);
    const cachedReadTokens = parseOptionalCount(h.cachedReadTokens);
    const cachedWriteTokens = parseOptionalCount(h.cachedWriteTokens);
    const reasoningTokens = parseOptionalCount(h.reasoningTokens);
    const toolTokens = parseOptionalCount(h.toolTokens);
    if (
      events === null ||
      requests === null ||
      inputTokens === null ||
      outputTokens === null ||
      cachedReadTokens === null ||
      cachedWriteTokens === null ||
      reasoningTokens === null ||
      toolTokens === null
    ) {
      continue;
    }
    const totalTokens =
      h.totalTokens === undefined || h.totalTokens === null
        ? inputTokens + outputTokens
        : parseStrictNonNegativeAmount(h.totalTokens);
    if (totalTokens === null) continue;
    // 1.8.0: Core's All tokens. Absent (a Core older than telemetry design v3
    // section 3.4 (4)) reads 0, and the evaluator counts totalTokens instead;
    // present but malformed drops the hour like any other malformed count.
    const allTokens = parseOptionalCount(h.allTokens);
    if (allTokens === null) continue;

    hours.push({
      connectorId,
      hour: new Date(hourMs).toISOString(),
      events,
      requests,
      inputTokens,
      outputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      reasoningTokens,
      toolTokens,
      totalTokens,
      allTokens,
    });
  }

  const cost: TelemetryCostRollupPoint[] = [];
  let rejectedCostRows = 0;
  for (const item of Array.isArray(r.cost) ? r.cost : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      rejectedCostRows += 1;
      continue;
    }
    const c = item as Record<string, unknown>;
    const connectorId = typeof c.connectorId === 'string' ? c.connectorId.trim().toLowerCase() : '';
    const hourMs = typeof c.hour === 'string' ? Date.parse(c.hour) : NaN;
    const amount = parseStrictNonNegativeAmount(c.amount);
    const events = parseOptionalCount(c.events);
    if (!connectorId || !Number.isFinite(hourMs) || amount === null || events === null) {
      rejectedCostRows += 1;
      continue;
    }
    const currency =
      typeof c.currency === 'string' && c.currency.trim().length > 0 ? c.currency.trim().toUpperCase() : null;
    const basis =
      typeof c.basis === 'string' && c.basis.trim().length > 0 ? c.basis.trim() : 'estimated';
    cost.push({
      connectorId,
      hour: new Date(hourMs).toISOString(),
      currency,
      basis,
      amount,
      events,
    });
  }

  return {
    from: typeof r.from === 'string' ? r.from : null,
    to: typeof r.to === 'string' ? r.to : null,
    clock: typeof r.clock === 'string' ? r.clock : null,
    truncated: r.truncated === true,
    hours,
    cost,
    rejectedCostRows,
  };
}

export class CoreHoldsClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: { coreUrl: string; fetchImpl?: FetchLike; timeoutMs?: number }) {
    this.baseUrl = options.coreUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  private async requestJson(
    secret: string,
    method: 'GET' | 'POST',
    subPath: string,
    body?: Record<string, unknown>,
  ): Promise<CoreCallResult<Record<string, unknown>>> {
    if (!this.baseUrl) {
      return {
        ok: false,
        status: 0,
        code: 'CORE_URL_UNCONFIGURED',
        message: 'RELAYHALL_CORE_URL is not configured',
        transientFailOpen: true,
      };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${secret.trim()}`,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${subPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return {
        ok: false,
        status: 0,
        code: 'CORE_UNREACHABLE',
        message: 'RelayHall Core hold endpoint could not be reached',
        transientFailOpen: true,
      };
    }

    let parsed: Record<string, unknown> = {};
    try {
      const json = await response.json();
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      if (response.ok) {
        return {
          ok: false,
          status: response.status,
          code: 'CORE_INVALID_JSON',
          message: 'RelayHall Core returned unreadable JSON',
          transientFailOpen: true,
        };
      }
    }

    if (!response.ok) {
      const status = response.status;
      const transientFailOpen = status === 423 || status >= 500 || status === 429;
      const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : `HTTP_${status}`;
      const message =
        typeof parsed.message === 'string' && parsed.message
          ? parsed.message.slice(0, 240)
          : `Core answered HTTP ${status}`;
      return {
        ok: false,
        status,
        code,
        message,
        transientFailOpen,
      };
    }

    return { ok: true, status: response.status, data: parsed };
  }

  async readConnectors(
    secret: string,
  ): Promise<CoreCallResult<{ accountId: string; connectors: CoreConnectorInfo[] }>> {
    const res = await this.requestJson(secret, 'GET', '/connector-holds/holder/connectors');
    if (!res.ok) return res;
    const accountId = typeof res.data.accountId === 'string' ? res.data.accountId.toLowerCase() : '';
    const rawConnectors = Array.isArray(res.data.connectors) ? res.data.connectors : [];
    if (!accountId) {
      return {
        ok: false,
        status: res.status,
        code: 'CORE_SCHEMA_MISMATCH',
        message: 'Core holder connectors response omitted accountId',
        transientFailOpen: true,
      };
    }
    const connectors: CoreConnectorInfo[] = rawConnectors
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        connectorId: String(c.connectorId ?? '').toLowerCase(),
        handle: String(c.handle ?? ''),
        displayName: c.displayName === null || c.displayName === undefined ? null : String(c.displayName),
        status: String(c.status ?? 'active'),
        serviceSlug: c.serviceSlug === null || c.serviceSlug === undefined ? null : String(c.serviceSlug),
        serviceName: c.serviceName === null || c.serviceName === undefined ? null : String(c.serviceName),
      }))
      .filter((c) => c.connectorId.length > 0);
    return { ok: true, status: res.status, data: { accountId, connectors } };
  }

  async readAccountReadings(
    secret: string,
    range: { from: string; to: string },
  ): Promise<CoreCallResult<CoreAccountReadings>> {
    const qs = new URLSearchParams({ from: range.from, to: range.to }).toString();
    const res = await this.requestJson(secret, 'GET', `/connector-holds/holder/readings?${qs}`);
    if (!res.ok) return res;
    const d = res.data;
    const accountId = typeof d.accountId === 'string' ? d.accountId.toLowerCase() : '';
    if (!accountId) {
      return {
        ok: false,
        status: res.status,
        code: 'CORE_SCHEMA_MISMATCH',
        message: 'Core holder readings response omitted accountId',
        transientFailOpen: true,
      };
    }
    const connectors: CoreConnectorInfo[] = (Array.isArray(d.connectors) ? d.connectors : [])
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        connectorId: String(c.connectorId ?? '').toLowerCase(),
        handle: String(c.handle ?? ''),
        displayName: c.displayName === null || c.displayName === undefined ? null : String(c.displayName),
        status: String(c.status ?? 'active'),
        serviceSlug: c.serviceSlug === null || c.serviceSlug === undefined ? null : String(c.serviceSlug),
        serviceName: c.serviceName === null || c.serviceName === undefined ? null : String(c.serviceName),
      }));
    const holds: OpenCoreHoldInfo[] = (Array.isArray(d.holds) ? d.holds : [])
      .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
      .map((h) => ({
        id: String(h.id ?? '').toLowerCase(),
        connectorId: String(h.connectorId ?? '').toLowerCase(),
        reasonCode: String(h.reasonCode ?? ''),
        agentsOnly: h.agentsOnly === true,
        openedAt: typeof h.openedAt === 'string' ? h.openedAt : null,
        expiresAt: typeof h.expiresAt === 'string' ? h.expiresAt : null,
        inForce: h.inForce === true,
      }));
    const releaseWindows: ReleaseWindowInfo[] = (Array.isArray(d.releaseWindows) ? d.releaseWindows : [])
      .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
      .map((w) => ({
        holdId: String(w.holdId ?? '').toLowerCase(),
        connectorId: String(w.connectorId ?? '').toLowerCase(),
        releasedAt: typeof w.releasedAt === 'string' ? w.releasedAt : null,
        extraShare: typeof w.extraShare === 'number' && Number.isFinite(w.extraShare) ? w.extraShare : null,
        extraAmount: typeof w.extraAmount === 'number' && Number.isFinite(w.extraAmount) ? w.extraAmount : null,
        until: typeof w.until === 'string' ? w.until : null,
        active: w.active === true,
      }));
    const observations: QuotaObservationPoint[] = (Array.isArray(d.observations) ? d.observations : [])
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        connectorId: String(o.connectorId ?? '').toLowerCase(),
        provider: String(o.provider ?? ''),
        providerAccountId: String(o.providerAccountId ?? ''),
        windowId: String(o.windowId ?? ''),
        label: typeof o.label === 'string' ? o.label : null,
        used: Number(o.used ?? 0),
        limit: Number(o.limit ?? 100),
        unit: String(o.unit ?? 'percent'),
        durationMinutes: typeof o.durationMinutes === 'number' ? o.durationMinutes : null,
        resetsAt: typeof o.resetsAt === 'string' ? o.resetsAt : null,
        observedAt: String(o.observedAt ?? ''),
      }))
      .filter((o) => o.connectorId.length > 0 && o.observedAt.length > 0);

    return {
      ok: true,
      status: res.status,
      data: {
        accountId,
        asOf: typeof d.asOf === 'string' ? d.asOf : range.to,
        from: typeof d.from === 'string' ? d.from : range.from,
        to: typeof d.to === 'string' ? d.to : range.to,
        connectors,
        holds,
        releaseWindows,
        observations,
        observationsTruncated: d.observationsTruncated === true,
        rollups: parseTelemetryRollups(d.rollups),
      },
    };
  }

  async setHoldBatch(
    secret: string,
    payload: {
      connectorIds: string[];
      reasonCode: string;
      reasonText: string;
      agentsOnly?: boolean;
      newCrossing?: boolean;
    },
  ): Promise<CoreCallResult<{ opened: string[]; kept: string[] }>> {
    const body: Record<string, unknown> = {
      connectorIds: payload.connectorIds.map((id) => id.toLowerCase()),
      reasonCode: payload.reasonCode,
      reasonText: payload.reasonText.trim().slice(0, 300),
      agentsOnly: payload.agentsOnly === true,
      newCrossing: payload.newCrossing === true,
    };
    const res = await this.requestJson(secret, 'POST', '/connector-holds/batch-set', body);
    if (!res.ok) return res;
    const opened = Array.isArray(res.data.opened) ? res.data.opened.map(String) : [];
    const kept = Array.isArray(res.data.kept) ? res.data.kept.map(String) : [];
    return { ok: true, status: res.status, data: { opened, kept } };
  }

  async clearHoldBatch(
    secret: string,
    payload: { connectorIds: string[]; reason: 'reset' | 'budget-removed' },
  ): Promise<CoreCallResult<{ cleared: string[] }>> {
    const body: Record<string, unknown> = {
      connectorIds: payload.connectorIds.map((id) => id.toLowerCase()),
      reason: payload.reason,
    };
    const res = await this.requestJson(secret, 'POST', '/connector-holds/batch-clear', body);
    if (!res.ok) return res;
    const cleared = Array.isArray(res.data.cleared) ? res.data.cleared.map(String) : [];
    return { ok: true, status: res.status, data: { cleared } };
  }
}
