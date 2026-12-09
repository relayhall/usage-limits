import crypto from 'node:crypto';

export const PLUGIN_NAME = 'usage-limits';
export const WRITE_CAPABILITY = 'manage';
export const ADMIN_CAPABILITY = 'admin';
export const CLOCK_SKEW_SECONDS = 5;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface VerifiedPluginCaller {
  accountId: string;
  actorId: string;
  capability: string;
  taskId: string | null;
}

export class PluginAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PluginAuthError';
    this.status = status;
    this.code = code;
  }
}

function base64urlJson(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/**
 * Verify `X-RelayHall-Assertion` signed by RelayHall Core (`PluginAssertion.ts`):
 *  - HS256 algorithm pinned;
 *  - constant-time HMAC-SHA256 verification before trusting claims;
 *  - `iss === 'relayhall'`, `aud === pluginName`, unexpired `exp`;
 *  - valid UUID `sub` (Account) and `actor` (acting principal).
 */
export function verifyPluginAssertion(
  token: string | string[] | undefined,
  assertionKey: string | undefined,
  options: { pluginName?: string; nowSeconds?: number } = {},
): VerifiedPluginCaller | null {
  const key = typeof assertionKey === 'string' ? assertionKey : '';
  if (Buffer.byteLength(key, 'utf8') < 32) return null;
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header: unknown;
  let claims: unknown;
  try {
    header = base64urlJson(parts[0]);
    claims = base64urlJson(parts[1]);
  } catch {
    return null;
  }

  if (!header || typeof header !== 'object' || (header as Record<string, unknown>).alg !== 'HS256') {
    return null;
  }

  const expectedSig = crypto.createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest();
  let givenSig: Buffer;
  try {
    givenSig = Buffer.from(parts[2], 'base64url');
  } catch {
    return null;
  }
  if (givenSig.length !== expectedSig.length || !crypto.timingSafeEqual(givenSig, expectedSig)) {
    return null;
  }

  if (!claims || typeof claims !== 'object') return null;
  const c = claims as Record<string, unknown>;
  const pluginName = options.pluginName ?? PLUGIN_NAME;
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (c.iss !== 'relayhall') return null;
  if (c.aud !== pluginName) return null;
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp) || c.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
    return null;
  }
  if (typeof c.sub !== 'string' || !UUID_RE.test(c.sub)) return null;
  if (typeof c.actor !== 'string' || !UUID_RE.test(c.actor)) return null;
  if (typeof c.capability !== 'string' || c.capability.length === 0) return null;
  if (c.taskId !== undefined && typeof c.taskId !== 'string') return null;

  return {
    accountId: c.sub.toLowerCase(),
    actorId: c.actor.toLowerCase(),
    capability: c.capability,
    taskId: typeof c.taskId === 'string' ? c.taskId : null,
  };
}

/**
 * Budgets design §3.2 (lines 108–109):
 *  - Writes require explicit `manage` capability (never `view`);
 *  - "Plugin routes that change a budget refuse an assertion whose `actor` ≠ `sub`
 *    (a Connector or Agent acting for the Account)."
 */
export function assertDirectAccountMutation(caller: VerifiedPluginCaller): void {
  if (caller.capability !== WRITE_CAPABILITY) {
    throw new PluginAuthError(403, 'CAPABILITY_REQUIRED', 'Budget mutations require the manage capability');
  }
  if (caller.actorId !== caller.accountId || caller.taskId !== null) {
    throw new PluginAuthError(
      403,
      'ACTOR_MUST_BE_ACCOUNT',
      'Connectors and Agents cannot modify budgets or hold enrolments; sign in directly as the Account',
    );
  }
}

/**
 * Budgets design §6.7 / Choice C11:
 * Cross-account admin overview and edits require the explicit deployment-config
 * `admin` capability grant on a direct Account session (`actor === sub`).
 */
export function assertDirectAdminCapability(caller: VerifiedPluginCaller): void {
  if (caller.capability !== ADMIN_CAPABILITY) {
    throw new PluginAuthError(
      403,
      'ADMIN_CAPABILITY_REQUIRED',
      'Cross-account admin visibility and editing require an explicit deployment-config admin capability grant',
    );
  }
  if (caller.actorId !== caller.accountId || caller.taskId !== null) {
    throw new PluginAuthError(
      403,
      'ACTOR_MUST_BE_ACCOUNT',
      'Admin plugin routes require a direct Account session (actor must equal sub)',
    );
  }
}
