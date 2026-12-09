/**
 * View model for the two surfaces this plugin serves (UI-03).
 *
 * Pure and DOM-free, so the honesty rules are testable directly: the sidebar
 * widget must never invent a quota, and "no accounts", "unsupported", "not
 * reporting" and "stale" have to stay four different, readable statements
 * rather than collapsing into one grey line.
 *
 * The compact surface lists EVERY account by default (1.3.0, E409: the block
 * is open, so it is unfolded). From 1.3.1 (E433) the host grows the frame to
 * the whole list (`ui.sidebar_widget.grow`), so the open view has no scroll bar
 * of its own; a host older than that field keeps the declared height and the
 * list scrolls inside it. "Show fewer" is an optional per-viewer FOLD: folded it
 * shows at most the sidebar-accounts setting's rows (never more than
 * COMPACT_ROWS, the count the declared height was measured at) and says how
 * many it withheld; that "+N more" line unfolds it again.
 */
import { presentAccounts, PROVIDERS } from './model.mjs';

/** Accounts drawn in the FOLDED sidebar widget before it starts counting instead. */
export const COMPACT_ROWS = 3;

/** The fold control's words when unfolded; folded, it is the "+N more" line itself. */
export const FOLD_TEXT = 'Show fewer';

/**
 * The viewer's own stored fold (browser storage, this viewer only). Only the
 * value `folded` under `key` means folded; anything else, nothing stored, or no
 * storage at all means unfolded, so a viewer who never chose sees every account.
 */
export const FOLD_STORAGE = { key: 'relayhall-usage-limits:quick-view-folded', folded: '1' };
export const startsUnfolded = (stored) => stored !== FOLD_STORAGE.folded;

/**
 * Minutes a quota window spans, read from the ids and labels the collectors
 * emit (collectors/adapters.mjs): Claude's five_hour and seven_day* ids, and
 * "<n> minutes", "<n> hours", "<n> days", "Weekly" or "Daily" in a label.
 * Unknown is Infinity, so a window of unknown span never wins a tie.
 */
export function windowSpanMinutes(window) {
  const id = String(window?.id ?? ''), label = String(window?.label ?? '');
  if (id === 'five_hour') return 300;
  if (/^seven_day/.test(id)) return 10080;
  for (const [pattern, minutes] of [[/(\d+(?:\.\d+)?)\s*minutes?\b/i, 1], [/(\d+(?:\.\d+)?)\s*hours?\b/i, 60], [/(\d+(?:\.\d+)?)\s*days?\b/i, 1440]]) {
    const match = pattern.exec(label);
    if (match) return Number(match[1]) * minutes;
  }
  if (/\bweekly\b|\bweek\b/i.test(label)) return 10080;
  if (/\bdaily\b/i.test(label)) return 1440;
  return Infinity;
}

/** used/limit, or null when the window has no usable limit. */
const pressure = (w) => (typeof w?.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 &&
  typeof w.used === 'number' && Number.isFinite(w.used) ? w.used / w.limit : null);

/**
 * The window CLOSEST to its limit (1.3.0, E409): the highest used/limit ratio;
 * on a tie the shorter window; a window without a limit never wins over one
 * with a limit. A window whose reset time has passed holds only a last-known
 * value, so it never wins over a current one either: one expired window must
 * not suppress a separate unexpired quota (tests/reset-awaiting.test.mjs).
 * Otherwise the first window wins, as before.
 */
export function closestWindow(windows) {
  const rank = (w) => {
    const p = pressure(w);
    return [p === null ? 0 : 1, w?.resetDue ? 0 : 1, p ?? 0, -windowSpanMinutes(w)];
  };
  let best, bestRank;
  for (const w of windows ?? []) {
    const r = rank(w);
    const better = best === undefined || (() => {
      for (let i = 0; i < r.length; i += 1) if (r[i] !== bestRank[i]) return r[i] > bestRank[i];
      return false;
    })();
    if (better) { best = w; bestRank = r; }
  }
  return best;
}

/** Built-in Theme names the host publishes (backend/src/services/pluginTheme.ts). */
export const BUILT_IN_THEMES = ['relay-dark', 'relay-light', 'high-contrast'];

/** Full-page-only elements. The widget removes them, so it renders no heading. */
export const PAGE_ONLY_IDS = ['page-head', 'coverage', 'page-overview', 'page-budgets', 'page-setup', 'page-foot'];

/** One word per state, and a different word for every state. */
export const BADGE = {
  reported: 'Reported',
  'not-reported': 'Not reporting',
  unsupported: 'Unsupported',
  stale: 'Stale',
  offline: 'Offline',
  awaiting: 'Awaiting observation',
};

/**
 * What to say when no quota window is known. Each of these is a statement
 * about KNOWLEDGE and deliberately contains no digit: a placeholder number
 * here would be a fabricated quota, which is the one thing this plugin exists
 * not to do.
 */
export const ABSENT = {
  reported: 'No quota window reported.',
  'not-reported': 'No quota reported yet.',
  unsupported: 'No supported quota source.',
  stale: 'Stale; no quota window.',
  offline: 'No current reading.',
};

/**
 * The full page's second line for an account with no supported quota source
 * (1.8.0). It says what the empty bar MEANS, so it is read neither as a failure
 * nor as a quota of nothing; like ABSENT it carries no digit. A provider may
 * add one sentence of its own (PROVIDER_NOTES).
 */
export const UNAVAILABLE = 'Quota not available: no supported source reads this provider’s quota. This is not an error, and not zero usage.';
export const PROVIDER_NOTES = {
  antigravity: 'Antigravity quota is not read (unsupported by ruling); its sessions, models and tokens appear under Session and model usage.',
};

/** Nothing to list at all — two different reasons, two different sentences. */
export const EMPTY = {
  none: 'No accounts reported.',
  offline: 'Waiting for RelayHall.',
};

const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
/**
 * Two decimal places would round a real, positive quantity down to `0`, which
 * reads as "none" when the truth is "a very small amount". Say that instead.
 */
export const format = (value) => (value > 0 && value < 0.01 ? '< 0.01' : numbers.format(value));

export function accountState(account, offline = false) {
  if (offline) return 'offline';
  if (account.stale) return 'stale';
  return Object.hasOwn(BADGE, account.status) ? account.status : 'not-reported';
}

/*
 * The states that draw a bar (1.4.0, E445(1)). A current reading draws one, and
 * so does a STALE reading inside its window: it was really observed and its
 * window has not ended, so the bar keeps the last known value and is marked
 * stale (`{percent, stale: true}`; the widget hatches it and says "Stale" and
 * "Last known"). A window whose reset time has passed draws none, stale or not,
 * until a new observation replaces it (E405): that value may already be gone.
 */
const BAR_STATES = new Set(['reported', 'stale']);
const barFor = (state, window) => (BAR_STATES.has(state) && !window.resetDue
  ? (state === 'stale' ? { percent: window.percent, stale: true } : { percent: window.percent })
  : null);

/** A reset deadline expires one window, not every quota on the account. */
export function windowRow(account, window, offline = false) {
  const accountStatus = accountState(account, offline);
  const state = accountStatus === 'reported' && window.resetDue ? 'awaiting' : accountStatus;
  const historical = state === 'stale' || window.resetDue;
  return {
    state,
    historical,
    bar: barFor(state, window),
    fact: (historical ? 'Last known: ' : '') +
      `${format(window.used)} / ${format(window.limit)} ${window.unit} used · ${format(window.remaining)} remaining`,
    resetLabel: window.resetDue ? 'Reset time reached; awaiting fresh observation' : 'Resets',
    /*
     * Two current readings of this window from different sources of the same
     * provider account. Every value is listed as reported; none is summed,
     * averaged or chosen as the truth.
     */
    conflict: state === 'reported' && window.conflict
      ? {
        values: window.conflict,
        text: DISAGREE + ' — ' + window.conflict
          .map((r) => `${r.source}: ${format(r.used)} / ${format(r.limit)} ${r.unit} used`).join(' · '),
      }
      : null,
  };
}

/** The badge for a pooled account whose sources report different current values. */
export const DISAGREE = 'Sources disagree';

/**
 * The runtimes contributing to one provider account entry, in a stable order,
 * named by product and an ordinal. `primary` marks the one whose values are shown.
 */
export function sourceRows(account) {
  return (account.sources ?? []).map((s) => {
    const state = s.stale ? 'stale' : Object.hasOwn(BADGE, s.status) ? s.status : 'not-reported';
    return {
      key: s.key,
      primary: s.primary === true,
      state,
      text: `${s.sourceLabel} · ${BADGE[state]}${s.primary && account.sources.length > 1 ? ' · shown' : ''}`,
      title: `Reporter ${s.connectorId}`,
      observedAt: s.observedAt,
    };
  });
}

/** Rows that show the window closest to its limit; other states keep their first window. */
const CLOSEST_STATES = new Set(['reported', 'stale']);

/*
 * A reported row, and a stale row's last-known values, show the window closest
 * to its limit, so a nearly spent weekly window is not hidden behind a quiet
 * five-hour one; "(+N)" counts the others. Not-reporting and unsupported rows
 * are unchanged, and offline shows none.
 */
export const displayedWindow = (account, offline = false) => (offline ? undefined
  : CLOSEST_STATES.has(accountState(account)) ? closestWindow(account.windows) : account.windows[0]);

export function accountRow(account, offline = false) {
  const window = displayedWindow(account, offline);
  const view = window ? windowRow(account, window, offline) : null;
  const state = view?.state ?? accountState(account, offline);
  const quota = window
    ? { label: window.label, used: window.used, limit: window.limit, unit: window.unit, percent: window.percent }
    : null;
  const extraWindows = offline ? 0 : Math.max(0, account.windows.length - 1);
  const conflicts = state === 'reported'
    ? account.windows.map((w) => ({ w, c: windowRow(account, w, offline).conflict })).filter((x) => x.c)
    : [];
  const sources = offline ? [] : (account.sources ?? []);
  return {
    key: account.key,
    label: account.displayLabel ?? account.label,
    provider: account.provider,
    providerLabel: PROVIDERS[account.provider] ?? account.provider,
    sources: sources.map((s) => s.sourceLabel),
    state,
    conflict: conflicts.length > 0,
    badge: state === 'awaiting' ? 'Awaiting' : conflicts.length ? 'Disagree' : BADGE[state],
    badgeDescription: state === 'awaiting'
      ? 'Awaiting fresh observation'
      : conflicts.length
        ? conflicts.map(({ w, c }) => `${w.label} — ${c.text}`).join('; ')
        : null,
    quota,
    /*
     * A bar is drawn for a current reading, and for a stale reading still
     * inside its window, marked stale (1.4.0, E445(1)). Once this window's
     * reset is due it shows none: only a fresh observation can replace it.
     */
    bar: view?.bar ?? null,
    extraWindows,
    /*
     * The quota line is split in two because its height has to be BOUNDED: the
     * schema allows a 160-character window label, and a line that wraps freely
     * makes the declared sidebar height a guess. The label side gives up its
     * width first, so under ordinary pressure it is the window's NAME that is
     * shortened. The value side is not exempt, though - a value wider than the
     * row is ellipsised too, visibly, because a quota number cut without a mark
     * would be read as the whole figure. style.css carries that guarantee.
     *
     * A stale row shows the numbers that were really observed, qualified so the
     * line itself says they are not current — the badge is not the only thing
     * separating a stale reading from a live one.
     */
    factLabel: quota
      ? (view.historical ? 'Last known: ' : '') + quota.label +
        (extraWindows ? ` (+${extraWindows})` : '')
      : ABSENT[state],
    factValue: quota ? `${format(quota.used)} / ${format(quota.limit)} ${quota.unit} used` : null,
    get fact() {
      return this.factValue ? `${this.factLabel} ${this.factValue}` : this.factLabel;
    },
  };
}

/**
 * Settings (1.2.0, core E380 Stage 1). plugin.json declares two settings in
 * `ui.settings_schema`; the host resolves them per Account (the person's own
 * value, else the administrators' value, else the declared default) and sends
 * the result in the bridge as `settings: {values, sources}`. They change only
 * what this plugin already did:
 *  - `sidebar-accounts`: how many accounts the sidebar draws while a viewer
 *    has FOLDED it, before it counts the rest (1.3.0: by default it is
 *    unfolded and draws every account). The default and the upper bound ARE
 *    COMPACT_ROWS, the cap the declared sidebar height was measured at, so no
 *    setting can outgrow it;
 *  - `expected-providers`: which providers the full page names when it has no
 *    reporting account for them. Default: every provider this plugin knows.
 *    Accounts of a provider left out are still shown when they report.
 *  - `sidebar-grouping` (1.4.0, E445(3)): when true the sidebar shows one row
 *    per provider, its tightest account (see quickView); the full page keeps
 *    every account. Default false: one row per account, as before.
 *
 * Every value is read defensively. A bridge without `settings` (a host older
 * than Stage 1, or a manifest installed without the schema) or without a key
 * uses the built-in default ('absent'); a value outside its type or bounds
 * uses the default for that key ('invalid'). A bad setting never rejects the
 * quota data. The full page's connection line says when defaults are in use.
 */
export const UL_SETTINGS = {
  sidebarAccounts: { key: 'sidebar-accounts', default: COMPACT_ROWS, min: 1, max: COMPACT_ROWS },
  expectedProviders: { key: 'expected-providers', default: Object.keys(PROVIDERS) },
  sidebarGrouping: { key: 'sidebar-grouping', default: false },
};
export const SETTINGS_NOTICE = {
  absent: 'settings: built-in defaults (RelayHall sent none)',
  invalid: 'settings: built-in defaults where RelayHall sent an unreadable value',
};

export function readSettings(bridge) {
  const defaults = {
    sidebarAccounts: UL_SETTINGS.sidebarAccounts.default,
    expectedProviders: [...UL_SETTINGS.expectedProviders.default],
    sidebarGrouping: UL_SETTINGS.sidebarGrouping.default,
  };
  const raw = bridge?.settings;
  if (raw === undefined) return { ...defaults, status: 'absent' };
  const values = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.values : undefined;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { ...defaults, status: 'invalid' };
  let status = 'host';
  const out = { ...defaults };
  const rows = UL_SETTINGS.sidebarAccounts;
  if (!Object.hasOwn(values, rows.key)) status = 'absent';
  else {
    const v = values[rows.key];
    if (Number.isSafeInteger(v) && v >= rows.min && v <= rows.max) out.sidebarAccounts = v;
    else status = 'invalid';
  }
  const providers = UL_SETTINGS.expectedProviders.key;
  if (!Object.hasOwn(values, providers)) { if (status === 'host') status = 'absent'; }
  else {
    const v = values[providers];
    if (Array.isArray(v) && new Set(v).size === v.length && v.every((p) => Object.hasOwn(PROVIDERS, p))) {
      out.expectedProviders = Object.keys(PROVIDERS).filter((p) => v.includes(p));
    } else status = 'invalid';
  }
  const grouping = UL_SETTINGS.sidebarGrouping.key;
  if (!Object.hasOwn(values, grouping)) { if (status === 'host') status = 'absent'; }
  else if (typeof values[grouping] === 'boolean') out.sidebarGrouping = values[grouping];
  else status = 'invalid';
  return { ...out, status };
}

/** The full page's connection line; it names the built-in defaults when they are in use. */
export function connectionText(bridge, offline = false) {
  if (offline) return 'Offline — waiting for RelayHall';
  const { status } = readSettings(bridge);
  return status === 'host' ? 'Connected to RelayHall' : `Connected to RelayHall · ${SETTINGS_NOTICE[status]}`;
}

/** The full page's coverage line: a bounded snapshot, and the expected providers no account reports for. */
export function coverageText(bridge, accounts) {
  const absent = readSettings(bridge).expectedProviders.filter((p) => !accounts.some((a) => a.provider === p));
  return [
    bridge?.quotas.truncated ? 'More accounts exist than this bounded snapshot displays.' : '',
    absent.length ? `No reporter accounts discovered for: ${absent.map((p) => PROVIDERS[p]).join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

/**
 * The sidebar rows. UNFOLDED draws every account, with no cap and nothing
 * counted (E409); FOLDED draws the `sidebar-accounts` setting's number of
 * accounts and counts the rest. This primitive keeps its 1.1.0 default
 * (folded) for the golden; the widget's default is quickView's (unfolded).
 */
export function compactView(bridge, offline = false, now = Date.now(), unfolded = false) {
  const all = offline ? [] : presentAccounts(bridge, now);
  const shown = unfolded ? all : all.slice(0, readSettings(bridge).sidebarAccounts);
  const more = all.length - shown.length;
  const truncated = !offline && bridge?.quotas?.truncated === true;
  return {
    link: offline ? 'offline' : 'connected',
    empty: shown.length ? null : { kind: offline ? 'offline' : 'none', text: offline ? EMPTY.offline : EMPTY.none },
    rows: shown.map((account) => accountRow(account, offline)),
    more,
    truncated,
    moreText:
      more > 0
        ? `+${more} more${truncated ? ' (more exist)' : ''}`
        : truncated
          ? 'More accounts than shown'
          : null,
  };
}

/* ------------------------------------------------------------ the meter ---
 * Usage Limits v2 (1.4.0, owner ruling E445), modelled on the idea of the old
 * sidebar usage card: each bar shows what is LEFT and drains towards zero,
 * a reset countdown sits under it, and a pace pointer marks how much of the
 * window has gone by (`pace.at`, the elapsed share; ui.mjs draws it from the
 * bar's empty end, so the fill reaches past it exactly when under pace). Every
 * rule here is a named constant so the browser gate's mutants can move it.
 *
 * LEVEL, from the share left: `plenty` above LEFT.warn (30 % left, i.e. under
 * 70 % used), `low` at LEFT.warn and below, `critical` at LEFT.critical (10 %
 * left) and below.
 *
 * PACE, from the share USED against the share of the window ELAPSED, both in
 * percent: `over` when used exceeds elapsed by more than PACE_BAND points
 * (burning faster than time), `under` when it trails by more than PACE_BAND
 * (burning slower than time), otherwise `on`. Not judged on a stale reading
 * (usage may have moved since) and not computed when the window's length or
 * its reset time is unknown.
 *
 * TONE, the bar's colour: `critical` (red) at 10 % left and below whatever the
 * pace; `warn` (yellow) at 30 % left and below whatever the pace; above that,
 * `warn` when over pace, `good` (green) when under pace, otherwise `calm`
 * (blue). The level always wins near empty. The tone is never the only signal:
 * "N% left" is text, the pace is a word under the bar, and the row's
 * accessible name says both in words.
 */
export const LEFT = Object.freeze({ warn: 30, critical: 10 });
export const PACE_BAND = 10;
/** A reset up to this share of the window further away than the window is long is read as the window's start (providers round reset times). */
export const SPAN_SLACK = 0.05;
/** The tone in words, for the accessible name: colour is never the only signal. */
export const TONE_WORDS = Object.freeze({
  good: 'plenty left, used slower than time passes',
  calm: 'plenty left',
  warn: 'running low, or used faster than time passes',
  critical: 'nearly empty',
});
const PACE_WORDS = { under: 'under pace', on: 'on pace', over: 'over pace' };
/* Six decimals: enough for any reading, and 0.07 * 100 stays 7 rather than 7.000000000000001. */
const tidy = (x) => Math.round(x * 1e6) / 1e6;

/** The share of a window LEFT, 0..100, or null without a usable limit. */
export function percentLeft(window) {
  if (pressure(window) === null) return null;
  return tidy(100 * Math.max(0, window.limit - window.used) / window.limit);
}

/** "N% left", rounded DOWN so it never claims more than is left; a sliver is "< 1% left", not zero. */
export const leftText = (left) => (left > 0 && left < 1 ? '< 1% left' : `${Math.floor(left)}% left`);

export const levelOf = (left) => (left <= LEFT.critical ? 'critical' : left <= LEFT.warn ? 'low' : 'plenty');

export function toneOf(left, pace) {
  if (left <= LEFT.critical) return 'critical';
  if (left <= LEFT.warn) return 'warn';
  if (pace === 'over') return 'warn';
  if (pace === 'under') return 'good';
  return 'calm';
}

export function paceOf(usedPercent, elapsedPercent) {
  const ahead = usedPercent - elapsedPercent;
  return ahead > PACE_BAND ? 'over' : ahead < -PACE_BAND ? 'under' : 'on';
}

/**
 * The share of the window already elapsed, 0..1, from its length (read from
 * the id or label, windowSpanMinutes) and its reset time. Null, so no pointer
 * is drawn, when the length is unknown, the reset is not reported or already
 * reached, or the reset is further away than the window is long (beyond
 * SPAN_SLACK): then the window is not the length its name says.
 */
export function windowElapsed(window, now) {
  const span = windowSpanMinutes(window);
  if (!Number.isFinite(span) || span <= 0 || typeof window?.resetsAt !== 'string') return null;
  const reset = Date.parse(window.resetsAt);
  if (!Number.isFinite(reset)) return null;
  const spanMs = span * 60_000, remaining = reset - now;
  if (remaining <= 0 || remaining > spanMs * (1 + SPAN_SLACK)) return null;
  return tidy(Math.min(1, Math.max(0, 1 - remaining / spanMs)));
}

/** "2d 4h", "4h 12m", "12m" or "< 1m": whole units, rounded down. */
export function countdown(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '< 1m';
  const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function resetText(window, now) {
  if (typeof window?.resetsAt !== 'string') return 'reset time not reported';
  const remaining = Date.parse(window.resetsAt) - now;
  return remaining > 0 ? 'resets in ' + countdown(remaining) : 'reset time reached';
}

/**
 * The meter for one row's displayed window, or null when the row draws no bar
 * (no current or last known reading inside its window, or no usable limit).
 */
export function meterFor(row, window, now) {
  if (!row.bar || !window) return null;
  const left = percentLeft(window);
  if (left === null) return null;
  const stale = row.bar.stale === true;
  const elapsed = windowElapsed(window, now);
  let pace = null;
  if (elapsed !== null) {
    const at = Math.round(elapsed * 1000) / 10;
    pace = { at, state: stale ? null : paceOf(100 - left, at) };
  }
  const level = levelOf(left);
  const tone = toneOf(left, pace?.state ?? null);
  const used = Math.round(100 - left);
  const paceSentence = pace === null
    ? (Number.isFinite(windowSpanMinutes(window)) ? 'no pace marker without a reset time' : 'window length unknown; no pace marker')
    : pace.state === null
      ? `${Math.round(pace.at)}% of the window gone; pace not judged on a last known reading`
      : `${PACE_WORDS[pace.state]}: ${used}% used with ${Math.round(pace.at)}% of the window gone`;
  return {
    left,
    fill: left,
    leftText: leftText(left),
    level,
    tone,
    stale,
    span: windowSpanMinutes(window),
    pace,
    reset: resetText(window, now),
    description: `${leftText(left)}${stale ? ' (last known)' : ''}, ${TONE_WORDS[tone]}; ${resetText(window, now)}; ${paceSentence}`,
  };
}

/** Least left first; a tie prefers a current reading, then the shorter window. */
const byLeft = (a, b) => a.meter.left - b.meter.left;
const compareTight = (a, b) => byLeft(a, b) || (a.meter.stale === b.meter.stale ? 0 : a.meter.stale ? 1 : -1)
  || (a.meter.span === b.meter.span ? 0 : a.meter.span < b.meter.span ? -1 : 1);

/**
 * The TIGHTEST of a provider's sidebar rows: the one with the least left in its
 * displayed window, whatever that window's length. Rows without a meter (not
 * reporting, unsupported, past their reset) are never chosen. Undefined when no
 * row has a meter. The sort is stable, so the listed order breaks a full tie.
 */
export function tightest(rows) {
  return rows.filter((r) => r.meter).sort(compareTight)[0];
}

/**
 * One sidebar row of the v2 quick view: accountRow (unchanged, the golden) plus
 * what the widget draws for it.
 *  - `headText`: "N% left" beside the name, or null without a meter;
 *  - `badgeText`: the state word, shown when it says something the bar does
 *    not: Stale, Awaiting, Not reporting, Unsupported, Disagree, Refresh failed;
 *    null for a current, agreeing, refreshed reading;
 *  - `subText` and `subValue`: the line under the bar: the window, "Last
 *    known:" when it is not current, and the reset countdown; on the right the
 *    pace word, or the last known value when there is no bar;
 *  - `description`: the row's accessible name after its name.
 */
export function sidebarRow(account, now, offline = false) {
  const row = accountRow(account, offline);
  const window = displayedWindow(account, offline);
  const meter = meterFor(row, window, now);
  const failed = row.state === 'reported' && !row.conflict && account.errorCode !== undefined;
  const badgeText = row.state === 'reported' && !row.conflict && !failed ? null : failed ? 'Refresh failed' : row.badge;
  const subText = window
    ? `${row.factLabel} · ${meter ? meter.reset : window.resetDue ? 'reset time reached' : resetText(window, now)}`
    : row.factLabel;
  const subValue = meter ? (meter.pace?.state ? PACE_WORDS[meter.pace.state] : '') : (row.factValue ?? '');
  const parts = [badgeText ?? row.badge, row.badgeDescription, meter?.description, row.fact].filter(Boolean);
  return {
    ...row,
    name: accountName(row),
    meter,
    headText: meter ? meter.leftText : null,
    badgeText,
    subText,
    subValue,
    description: parts.join(' · '),
  };
}

const plural = (n) => `${n} ${n === 1 ? 'account' : 'accounts'}`;

/**
 * Grouped (the `sidebar-grouping` setting, E445(3)): one row per provider, in
 * the order the accounts are listed, drawn from its TIGHTEST account (least
 * left, with that account's own window, pace pointer and reset), never a sum or
 * an average: windows differ per account, so no combined pointer would be
 * honest. With no account to rank it shows the first account's own row. The
 * per-account detail stays on the plugin page.
 */
function groupRows(rows) {
  return [...new Set(rows.map((r) => r.provider))].map((provider) => {
    const members = rows.filter((r) => r.provider === provider);
    const pick = tightest(members);
    const shown = pick ?? members[0];
    const label = `${shown.providerLabel} · ${plural(members.length)}`;
    const others = members.filter((m) => m.state !== 'reported').length;
    const name = label + (pick ? ` · tightest: ${pick.label}` : '');
    return {
      ...shown,
      key: 'group:' + provider,
      label,
      group: { count: members.length, tightest: pick ? pick.label : null, accounts: members.map((m) => m.label) },
      name,
      description: [shown.description, others ? `${others} of ${plural(members.length)} without a current reading` : null].filter(Boolean).join(' · '),
    };
  });
}

/**
 * The sidebar quick view (1.3.0, E409; 1.4.0, E445). UNFOLDED is the default:
 * every row, no "+N more", no cap. A row is an account (sidebarRow), or with
 * `sidebar-grouping` a provider (groupRows).
 *  - `toggle` is offered only when folding would withhold a row: unfolded it
 *    reads FOLD_TEXT; folded, its text is the "+N more" line. `expanded` is
 *    its aria-expanded.
 *  - `note` is the line drawn as plain text: a bounded snapshot's notice when
 *    it is not already inside the control, otherwise nothing.
 * compactView is untouched, so the 1.1.0 golden still holds.
 */
export function quickView(bridge, offline = false, now = Date.now(), unfolded = true) {
  const settings = readSettings(bridge);
  const accounts = offline ? [] : presentAccounts(bridge, now);
  const perAccount = accounts.map((account) => sidebarRow(account, now));
  const all = settings.sidebarGrouping ? groupRows(perAccount) : perAccount;
  const foldable = !offline && all.length > settings.sidebarAccounts;
  const rows = foldable && !unfolded ? all.slice(0, settings.sidebarAccounts) : all;
  const more = all.length - rows.length;
  const truncated = !offline && bridge?.quotas?.truncated === true;
  const moreText = more > 0 ? `+${more} more${truncated ? ' (more exist)' : ''}` : truncated ? 'More accounts than shown' : null;
  return {
    link: offline ? 'offline' : 'connected',
    empty: rows.length ? null : { kind: offline ? 'offline' : 'none', text: offline ? EMPTY.offline : EMPTY.none },
    rows,
    more,
    truncated,
    moreText,
    grouped: settings.sidebarGrouping,
    unfolded: foldable && unfolded,
    toggle: foldable ? { expanded: unfolded, text: unfolded ? FOLD_TEXT : moreText } : null,
    note: foldable && !unfolded ? null : moreText,
  };
}

/**
 * A row's full name: provider and account label, untruncated, plus its sources
 * when it pools more than one. The widget puts it on the row as the title
 * (hover) and in the row's accessible name (focus); the visible name may be
 * ellipsised to keep the row one line.
 */
export function accountName(row) {
  return `${row.providerLabel} · ${row.label}` + (row.sources.length > 1 ? ` · sources: ${row.sources.join(', ')}` : '');
}

/**
 * The host publishes its Theme at `<mount>/plugins/theme.css`
 * (docs/plugin-development.md). Derive the mount from our own path rather than
 * assuming `/api`, so a deployment that mounts the proxy elsewhere still
 * resolves its own stylesheet.
 */
export function themeBase(pathname) {
  const marker = '/plugins/';
  const index = pathname.indexOf(marker);
  return index >= 0 ? pathname.slice(0, index + marker.length) : '/api/plugins/';
}

/** Only a built-in Theme name is ever put in the query; anything else is dropped. */
export function themeHref(pathname, theme) {
  const href = themeBase(pathname) + 'theme.css';
  return BUILT_IN_THEMES.includes(theme) ? href + '?theme=' + encodeURIComponent(theme) : href;
}

/**
 * Read the host's active Theme. `read` reaches into the embedding document and
 * MAY throw (a cross-origin parent) — that is not an error, it just means the
 * deployment default stays in force and the widget still renders themed.
 */
export function hostTheme(read) {
  let value = null;
  try {
    value = read();
  } catch {
    return null;
  }
  return BUILT_IN_THEMES.includes(value) ? value : null;
}

/** Match the resolved host Theme, including system preferences resolved by the host. */
export function themeColorScheme(theme) {
  if (theme === 'relay-light') return 'light';
  if (theme === 'relay-dark' || theme === 'high-contrast') return 'dark';
  return ''; // Standalone/cross-origin: retain the stylesheet's system fallback.
}
