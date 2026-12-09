import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type { FetchLike } from '../core/coreHoldsClient.js';
import type { OwnerKind, WarningKind } from '../shared/types.js';
import { isBlockedIpAddress, validateWebhookUrlSyntax, WebhookUrlError } from '../shared/webhookUrl.js';

export type DnsLookupAll = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family: number }>>;

export type HttpsRequestFn = typeof https.request;

export interface WebhookWarningPayload {
  event: 'budget.warning';
  budgetId: string;
  budgetName: string;
  ownerKind: OwnerKind;
  warningKind: WarningKind;
  since: string;
  summary: string;
  usedPct: number | null;
  expectedPct: number | null;
}

export interface WebhookDispatchResult {
  ok: boolean;
  status: number;
  errorCode: string | null;
  ssrfBlocked: boolean;
}

export const WEBHOOK_TIMEOUT_MS = 5000;

async function sendPinnedHttpsPost(
  parsed: URL,
  cleanHostname: string,
  pinnedAddrs: ReadonlyArray<{ address: string; family: 4 | 6 }>,
  bodyText: string,
  timeoutMs: number,
  httpsRequestImpl: HttpsRequestFn,
): Promise<WebhookDispatchResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: WebhookDispatchResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const customLookup: net.LookupFunction = (_host, options, callback) => {
      const opts = typeof options === 'object' && options !== null ? options : {};
      if (opts.all) {
        callback(
          null,
          pinnedAddrs.map((p) => ({ address: p.address, family: p.family })),
        );
        return;
      }
      const chosen =
        opts.family === 6
          ? (pinnedAddrs.find((p) => p.family === 6) ?? pinnedAddrs[0])
          : (pinnedAddrs.find((p) => p.family === 4) ?? pinnedAddrs[0]);
      callback(null, chosen.address, chosen.family);
    };

    const isIpLiteral = net.isIP(cleanHostname) !== 0;
    const req = httpsRequestImpl(
      {
        protocol: 'https:',
        hostname: cleanHostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        servername: isIpLiteral ? undefined : cleanHostname,
        rejectUnauthorized: true,
        lookup: customLookup,
        headers: {
          Host: parsed.host,
          'Content-Type': 'application/json',
          'User-Agent': 'RelayHall-Budgets/1.6',
          'Content-Length': String(Buffer.byteLength(bodyText)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Drain response without following redirects (N6).
        res.resume();
        if (status >= 300 && status < 400) {
          res.destroy();
          finish({
            ok: false,
            status,
            errorCode: 'WEBHOOK_REDIRECT_REJECTED',
            ssrfBlocked: true,
          });
          return;
        }
        if (status < 200 || status >= 300) {
          finish({
            ok: false,
            status,
            errorCode: `WEBHOOK_HTTP_${status}`,
            ssrfBlocked: false,
          });
          return;
        }
        finish({
          ok: true,
          status,
          errorCode: null,
          ssrfBlocked: false,
        });
      },
    );

    timer = setTimeout(() => {
      req.destroy(new Error('WEBHOOK_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();

    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => {
      req.destroy(new Error('WEBHOOK_TIMEOUT'));
    });
    req.on('error', () => {
      clearTimeout(timer);
      finish({
        ok: false,
        status: 0,
        errorCode: 'WEBHOOK_FETCH_FAILED',
        ssrfBlocked: false,
      });
    });

    req.write(bodyText);
    req.end();
  });
}

/**
 * SSRF-safe HTTPS webhook delivery (design §6.4, N6):
 *  1. Validates `https://`, <=512 chars, no credentials, non-localhost/internal hostname;
 *  2. Resolves `dns.lookup(hostname, { all: true })` once and rejects if ANY
 *     returned IP falls in loopback, RFC1918, link-local, CGNAT, metadata, or reserved CIDRs;
 *  3. Pins the validated IP(s) onto the HTTPS socket `lookup` (preventing DNS-rebinding TOCTOU)
 *     while keeping TLS SNI + cert validation intact, refusing redirects, and timing out at 5s;
 *  4. Emits zero secrets in payload or error info.
 */
export async function dispatchBudgetWebhook(
  rawUrl: string,
  payload: WebhookWarningPayload,
  deps: {
    lookupImpl?: DnsLookupAll;
    fetchImpl?: FetchLike;
    httpsRequestImpl?: HttpsRequestFn;
    timeoutMs?: number;
  } = {},
): Promise<WebhookDispatchResult> {
  let validatedUrl: string | null;
  try {
    validatedUrl = validateWebhookUrlSyntax(rawUrl);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      errorCode: err instanceof WebhookUrlError ? 'WEBHOOK_SSRF_BLOCKED' : 'WEBHOOK_INVALID_URL',
      ssrfBlocked: true,
    };
  }

  if (!validatedUrl) {
    return { ok: false, status: 0, errorCode: 'WEBHOOK_EMPTY', ssrfBlocked: false };
  }

  const parsed = new URL(validatedUrl);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

  const ipLiteralFamily = net.isIP(hostname);
  let resolved: Array<{ address: string; family: number }>;
  if (ipLiteralFamily === 4 || ipLiteralFamily === 6) {
    resolved = [{ address: hostname, family: ipLiteralFamily }];
  } else {
    const lookupImpl: DnsLookupAll = deps.lookupImpl ?? ((host, opts) => dns.lookup(host, opts));
    try {
      resolved = await lookupImpl(hostname, { all: true, verbatim: true });
    } catch {
      return {
        ok: false,
        status: 0,
        errorCode: 'WEBHOOK_DNS_FAILED',
        ssrfBlocked: false,
      };
    }
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    return {
      ok: false,
      status: 0,
      errorCode: 'WEBHOOK_DNS_EMPTY',
      ssrfBlocked: false,
    };
  }

  const pinnedAddrs: Array<{ address: string; family: 4 | 6 }> = [];
  for (const entry of resolved) {
    if (!entry || typeof entry.address !== 'string' || isBlockedIpAddress(entry.address)) {
      return {
        ok: false,
        status: 0,
        errorCode: 'WEBHOOK_SSRF_BLOCKED',
        ssrfBlocked: true,
      };
    }
    const fam = entry.family === 6 || net.isIPv6(entry.address) ? 6 : 4;
    pinnedAddrs.push({ address: entry.address, family: fam });
  }

  const timeoutMs = deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const bodyText = JSON.stringify(payload);

  if (deps.fetchImpl) {
    try {
      const res = await deps.fetchImpl(validatedUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'RelayHall-Budgets/1.6',
        },
        body: bodyText,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          status: res.status,
          errorCode: 'WEBHOOK_REDIRECT_REJECTED',
          ssrfBlocked: true,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          errorCode: `WEBHOOK_HTTP_${res.status}`,
          ssrfBlocked: false,
        };
      }
      return {
        ok: true,
        status: res.status,
        errorCode: null,
        ssrfBlocked: false,
      };
    } catch {
      return {
        ok: false,
        status: 0,
        errorCode: 'WEBHOOK_FETCH_FAILED',
        ssrfBlocked: false,
      };
    }
  }

  return sendPinnedHttpsPost(
    parsed,
    hostname,
    pinnedAddrs,
    bodyText,
    timeoutMs,
    deps.httpsRequestImpl ?? https.request,
  );
}
