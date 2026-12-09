/**
 * Browser gates for three claims the unit suite cannot make.
 *
 *   1. EXACT ORIGIN. The widget posts its height to the embedding window's own
 *      origin, never '*'. A '*' build hands the payload to whatever ends up
 *      framing the widget. Only a browser can observe the argument, because the
 *      receiving MessageEvent does not carry it.
 *   2. THE DECLARED SIDEBAR HEIGHT. The rendered wrapper, FOLDED to the
 *      setting's rows (1.3.0: the default draws every account and scrolls),
 *      must fit under `ui.sidebar_widget.height` from plugin.json. The row cap and the
 *      single-line declarations are gated in tests/, but the HEIGHT is a
 *      measurement and only a browser can take it.
 *
 *   3. HOST THEME CANVAS. Under a conflicting OS scheme, and during live
 *      light/dark/high-contrast/system changes, the iframe uses the resolved
 *      host scheme and its token text. --theme-shot=/path.png captures the
 *      dark-OS/light-host case for visual inspection.
 *   4. THE QUICK VIEW FOLD (1.3.0, E409). By default (no stored choice) the
 *      widget draws EVERY account with no "+N more"; "Show fewer", by
 *      keyboard, folds it to the setting's rows, the fold is remembered across
 *      a reload, and "+N more" unfolds it again; a long name ellipsises and is
 *      whole on hover (title) and focus (accessible name, shown unwrapped while
 *      focused); at desktop rail width and 375 px. Gate 2's height ceiling is
 *      measured on the FOLDED view, the one the declared height was derived
 *      for. Gates 2 and 4 use a host that keeps the frame at the declared
 *      height (every core older than `grow`), where unfolded content scrolls
 *      inside the frame and every row must still be reachable.
 *      With --axe=/path/to/axe.min.js the same states are checked by axe-core
 *      (WCAG A/AA rules); without it that one check prints NOT RUN.
 *   5. NO INNER SCROLL BAR (1.3.1, E433/E438). On a host that honours the
 *      manifest's `ui.sidebar_widget.grow` (growShell, modelled on the core's
 *      PluginSidebarWidget: 48..1600), the OPEN quick view at 1440 and 375 px
 *      with 4, 5 and 12 accounts has no box with a scroll bar, every row is
 *      inside the frame, the reported height is the content height (204, 249
 *      and 565 px) and the frame takes it; the fold shrinks it back and the
 *      unfold grows it again. Without `grow` the same widget keeps the 1.3.0
 *      behaviour. --only=<label part> runs the candidate plus matching mutants.
 *      1.4.0 runs it with 1, 4, 5 and 12 accounts in BOTH sidebar variants
 *      (per account, and grouped by provider with the fold at one row).
 *   6. THE METER (1.4.0, E445). Per account and grouped, at 1440 and 375 px, in
 *      all three Themes: every bar is full width, its fill is the share LEFT,
 *      its tone follows the level and the pace (thresholds 30 % and 10 % left,
 *      a 10-point pace band), the pace pointer sits at the elapsed share of the
 *      window or is absent when the length is unknown, a stale row inside its
 *      window draws its last known bar marked stale while a window past its
 *      reset draws none, a group shows its tightest account; fill and pointer
 *      3:1, text 4.5:1 against the sidebar surfaces; axe in each state.
 *   7. THE SECTION FRAME (1.4.1, E458). The widget in both of the core's
 *      drawings, `frame: "section"` (no border, background or padding) and the
 *      bordered block of every core that lacks the field, at 1440 and 375 px:
 *      the widget adds no outer spacing, every row and bar reaches the frame's
 *      full width (the section's rows are the block's 14 px wider), nothing
 *      scrolls, and the pace pointer stays inside the bar at both ends of a
 *      window. The red-proof adds three mutants (padding re-added, pointer cut,
 *      manifest without `frame`).
 *
 *   8. NO BACKGROUND, THE SIDEBAR'S TYPE (1.4.2, E465). The widget in the grow
 *      host drawn over a PATTERNED sidebar (so any opaque pixel shows), as a
 *      sidebar section, in all three Themes, under every host colour scheme the
 *      core could give its iframe element (none, light, dark) and both
 *      operating-system preferences: a screenshot of the frame is compared with
 *      one of the same page with the frame hidden, and every pixel that differs
 *      must lie on ink (text, bar, pace pointer). A background on html, body,
 *      main or a row, or the browser's opaque iframe backdrop (painted when the
 *      document's colour scheme differs from the iframe element's), fails it.
 *      The same pages assert that no element but the bars has a background and
 *      that the type is the sidebar menu's: family, size and weight of the menu
 *      item for the name, the figure and "Show fewer", the meta size for the
 *      provider and the window line, each in the colour the host's menu gives
 *      that role (the published tokens), "Show fewer" undecorated like a menu
 *      link, and the rows' text aligned with the section heading's.
 *      --canvas-only runs this gate alone (with gate 9).
 *   9. THE SHIPPED CORE'S GEOMETRY (1.4.2 round 2, E465). The host model is the
 *      shipped core's section line for line: the section body insets the frame
 *      10 px a side and the rows begin at 0 inside it. At 1440 and 375 px, in
 *      all three Themes: the section heading's text, the rows' text, "Show
 *      fewer" and the menu group's icon share one x (26); rows and bars have the
 *      frame's full width; the provider is drawn whole beside the name or not at
 *      all. Two more mutants: the inset applied by the widget as well (round 1),
 *      and the provider squeezed to a fragment.
 *
 * `npm test` does NOT run this. It needs a real Chrome, which this repository
 * deliberately does not depend on. It needs nothing else: no Playwright, no
 * node_modules, no network. Ports come from the OS (listen(0)) and every path is
 * derived from this file, so it runs from a clean checkout and two copies cannot
 * collide - an earlier version used fixed ports and silently measured a stale
 * server another run had left behind.
 *
 *     npm run test:browser                       # uses $CHROME_PATH or a usual location
 *     npm run test:browser -- --chrome=/path/to/chrome
 *     npm run test:browser -- --red-proof        # prove the gates can fail
 *
 * Exit codes are distinct, because "could not run" must never read as "passed":
 *     0 gates passed   2 a gate FAILED   3 cannot run (no Chrome)   4 setup broke
 */
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, cp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { inflateSync } from 'node:zlib';

const EXIT = { PASS: 0, GATE_FAILED: 2, CANNOT_RUN: 3, SETUP: 4 };
const args = new Map(process.argv.slice(2).filter((a) => a.startsWith('--'))
  .map((a) => { const i = a.indexOf('='); return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)]; }));

const REPO = new URL('../', import.meta.url);
const DEFAULT_PUBLIC = fileURLToPath(new URL('public/', REPO));
const MANIFEST = fileURLToPath(new URL('plugin.json', REPO));
const PREFIX = '/api/plugins/usage-limits';
const TYPES = { '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

/* --------------------------------------------------------------- fixtures --
 * Invented numbers, in this drill only, so the widget has rows to render.
 * No Connector, no reporter, no credential, no network.
 */
const iso = (t) => new Date(t).toISOString();
const now = Date.now();
const acct = (over) => ({
  schemaVersion: 'rh.usage-quota/1', connectorId: 'fixture', sourceProduct: 'openai-codex',
  provider: 'openai', providerAccountId: 'fixture-1', label: 'Fixture account',
  observedAt: iso(now), status: 'reported', windows: [], ...over,
});
const weekly = { id: 'weekly', label: 'Weekly', unit: 'percent', used: 35, limit: 100, resetsAt: iso(now + 864e5) };
const SCENARIOS = {
  empty: [],
  populated: [
    acct({ windows: [weekly] }),
    acct({ providerAccountId: 'f2', label: 'Second', provider: 'claude-code', status: 'not-reported' }),
    acct({ providerAccountId: 'f3', label: 'Third', provider: 'github-copilot', status: 'unsupported' }),
  ],
  crowded: Array.from({ length: 6 }, (_, i) => acct({ providerAccountId: 'c' + i, label: 'Crowded ' + i, windows: [weekly] })),
  /*
   * the schema's legal maximum: 160-char labels, four windows, nine-digit values;
   * plus a SECOND source for the first provider account (another Connector, a
   * 160-char product name, one window disagreeing), so the full page shows the
   * pooled entry's source list and a sources-disagree badge at every width.
   */
  extreme: [
    ...Array.from({ length: 6 }, (_, i) => acct({
      providerAccountId: 'x' + i, label: 'X'.repeat(160),
      windows: Array.from({ length: 4 }, (_, j) => ({ id: 'w' + j, label: 'W'.repeat(160), unit: 'credits', used: 987654321, limit: 999999999 })),
    })),
    acct({
      connectorId: 'fixture-second-source', sourceProduct: 'S'.repeat(160), providerAccountId: 'x0', label: 'X'.repeat(160),
      windows: Array.from({ length: 4 }, (_, j) => ({ id: 'w' + j, label: 'W'.repeat(160), unit: 'credits', used: j ? 987654321 : 987654320, limit: 999999999 })),
    }),
  ],
  /*
   * E409: five accounts, all drawn by default; folded, the quick view withholds
   * two. The long name sorts third, so it is drawn folded too; its weekly
   * window is the one closest to its limit.
   */
  quick: [
    acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: 'q1', label: 'Claude · ' + 'long-account-name-'.repeat(8),
      windows: [{ id: 'five_hour', label: '5 hours', unit: 'percent', used: 7, limit: 100 }, { id: 'seven_day', label: 'Weekly', unit: 'percent', used: 99, limit: 100 }] }),
    acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: 'q2', label: 'Claude · bravo', status: 'not-reported' }),
    acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: 'q3', label: 'Claude · charlie', status: 'not-reported' }),
    acct({ providerAccountId: 'q4', label: 'Codex · delta', windows: [weekly] }),
    acct({ provider: 'github-copilot', sourceProduct: 'copilot', providerAccountId: 'q5', label: 'Copilot · echo', status: 'unsupported' }),
  ],
};
const QUICK_LONG = 'Claude Code · Claude · ' + 'long-account-name-'.repeat(8);
/*
 * Gate 5 (1.3.1; 1.4.0 adds 1 account and the grouped variant): N reported
 * accounts, two windows each, alternating two providers, so every row draws its
 * name line, its bar with a pace pointer and its reset line - the tallest
 * ordinary row. Built at the moment a page opens (fresh observation and reset
 * times), so a long red-proof run never turns them stale.
 */
const growAccounts = (count) => {
  const t = Date.now();
  return Array.from({ length: count }, (_, i) => {
    const provider = i % 2 ? 'openai' : 'claude-code';
    return acct({
      provider, sourceProduct: provider === 'openai' ? 'openai-codex' : 'claude-code', providerAccountId: 'g' + i,
      label: (provider === 'openai' ? 'Codex · account-' : 'Claude · account-') + i, observedAt: iso(t),
      windows: [{ id: 'five_hour', label: '5 hours', unit: 'percent', used: 7, limit: 100, resetsAt: iso(t + 36e5) },
        { id: 'seven_day', label: 'Weekly', unit: 'percent', used: 60 + i, limit: 100, resetsAt: iso(t + 864e5) }],
    });
  });
};
/* The bridge `settings` member a host sends, as the gates' host shells forward it. */
const PROVIDER_KEYS = ['openai', 'github-copilot', 'claude-code'];
const settingsMember = (values) => ({ values: { 'sidebar-accounts': 3, 'expected-providers': PROVIDER_KEYS, 'sidebar-grouping': false, ...values }, sources: {} });
/*
 * Gate 5's two variants (E445(3)): one row per account (the default), and
 * grouped by provider with the fold set to one row, so the fold has something
 * to fold in the grouped view too.
 */
const GROW_VARIANTS = {
  accounts: { settings: undefined, rows: (count) => count, cap: 3 },
  grouped: { settings: settingsMember({ 'sidebar-grouping': true, 'sidebar-accounts': 1 }), rows: (count) => (count > 1 ? 2 : 1), cap: 1 },
};
/*
 * The open widget's height per variant and account count, in px, as measured
 * in headless Chromium at both widths (the one-line rows make it
 * width-independent). 1.4.0 rows are three lines (name and share left, bar
 * with pace pointer, window and reset): about 54 px each with the gap, where
 * 1.3.1's two-line rows were 45. Grouped, 4, 5 and 12 accounts are two
 * provider rows.
 */
const GROW_HEIGHTS = { accounts: { 1: 51, 4: 251, 5: 309, 12: 713 }, grouped: { 1: 51, 4: 135, 5: 135, 12: 135 } };
/*
 * Gate 6 (1.4.0, E445): one account per meter case, built when the page opens.
 * `expect` is what the row must show: the share LEFT (the fill), the tone, and
 * where the pace pointer sits (the share of the window elapsed), or no gauge.
 */
const meterCases = () => {
  const t = Date.now();
  const claude = (id, label, windows, over = {}) => acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: id, label, observedAt: iso(t), windows, ...over });
  const codex = (id, label, windows, over = {}) => acct({ providerAccountId: id, label, observedAt: iso(t), windows, ...over });
  const five = (used) => ({ id: 'five_hour', label: '5 hours', unit: 'percent', used, limit: 100, resetsAt: iso(t + 2.5 * 36e5) });
  return {
    t,
    accounts: [
      claude('m1', 'Claude · under', [five(20)]),
      claude('m2', 'Claude · over', [five(65)]),
      claude('m3', 'Claude · low', [{ id: 'seven_day', label: 'Weekly', unit: 'percent', used: 75, limit: 100 }]),
      claude('m4', 'Claude · empty', [{ id: 'seven_day', label: 'Weekly', unit: 'percent', used: 95, limit: 100, resetsAt: iso(t + 3.5 * 864e5) }]),
      codex('m5', 'Codex · stale', [{ id: 'b-secondary', label: 'codex · Weekly', unit: 'percent', used: 7, limit: 100, resetsAt: iso(t + 3 * 864e5) }], { observedAt: iso(t - 36e5) }),
      codex('m6', 'Codex · awaiting', [{ id: 'b-secondary', label: 'codex · Weekly', unit: 'percent', used: 39, limit: 100, resetsAt: iso(t - 6e4) }]),
      acct({ provider: 'github-copilot', sourceProduct: 'copilot', providerAccountId: 'm7', label: 'Copilot · none', observedAt: iso(t), status: 'unsupported' }),
    ],
    expect: {
      'Claude · under': { left: 80, tone: 'good', at: 50, past: true },
      'Claude · over': { left: 35, tone: 'warn', at: 50, past: false },
      'Claude · low': { left: 25, tone: 'warn', at: null },
      'Claude · empty': { left: 5, tone: 'critical', at: 50, past: false },
      'Codex · stale': { left: 93, tone: 'calm', at: 100 * 4 / 7, stale: true, past: true },
      'Codex · awaiting': { gauge: false },
      'Copilot · none': { gauge: false },
    },
    /* Grouped: one row per provider, each showing its TIGHTEST account (least left), never a sum. */
    grouped: {
      'Claude Code · 4 accounts': { tightest: 'Claude · empty', left: 5, tone: 'critical', at: 50, past: false },
      'GitHub Copilot · 1 account': { gauge: false },
      'OpenAI · 2 accounts': { tightest: 'Codex · stale', left: 93, tone: 'calm', at: 100 * 4 / 7, stale: true, past: true },
    },
  };
};
/* The theme token each tone fills its bar with (style.css). */
const TONE_TOKEN = { good: '--rh-status-success', calm: '--rh-status-info', warn: '--rh-status-warning', critical: '--rh-status-danger' };
/* The core's PluginSidebarWidget constants (owner ruling E438(1)). */
const HOST = { MIN: 48, MAX_DECLARED: 240, GROW_CEILING: 1600 };
/* Set by main() from --axe=<path to axe.min.js>; without it the axe gate is reported NOT RUN. */
let AXE_SOURCE = null;
/* Entries the page should draw: one per (provider, providerAccountId). */
const pools = (accounts) => new Set(accounts.map((a) => JSON.stringify([a.provider, a.providerAccountId]))).size;

const shell = (iframeSrc, themeHref) => `<!doctype html><html lang="en" data-theme="relay-dark"><head>
<meta charset="utf-8"><title>host shell (drill fixture)</title><link rel="stylesheet" href="${themeHref}">
<style>body{margin:0;font:14px system-ui,sans-serif}.rail{width:280px;box-sizing:border-box;padding:16px}
iframe{width:100%;border:0;display:block}</style></head><body>
<div class="rail"><section aria-label="Usage Limits">
<iframe id="w" title="usage-limits status" src="${iframeSrc}" sandbox="allow-same-origin allow-scripts"></iframe>
</section></div>
<script>
const P = new URLSearchParams(location.search);
const f = document.getElementById('w');
f.style.height = P.get('h') + 'px';
/*
 * RAW: every message reaching this window from the widget frame, with NO origin
 * check of our own, so what lands here is decided solely by the targetOrigin the
 * widget passed. Asserting on what a RECEIVER accepts would measure the
 * receiver's own origin check and passes a '*' build; wrapping this window's
 * postMessage to read the argument rewrites event.source and breaks the channel.
 */
window.__raw = [];
window.addEventListener('message', (e) => {
  if (e.source === f.contentWindow) window.__raw.push({ type: e.data && e.data.type, origin: e.origin });
});
const accounts = JSON.parse(decodeURIComponent(P.get('accounts')));
const settings = P.get('settings') ? JSON.parse(decodeURIComponent(P.get('settings'))) : undefined;
const post = () => f.contentWindow.postMessage({ type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits',
  payload: { schemaVersion: 'rh.plugin.bridge/1', observedAt: new Date().toISOString(),
    quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts }, ...(settings ? { settings } : {}) } }, location.origin);
window.addEventListener('message', (e) => {
  if (e.source === f.contentWindow && e.data && e.data.type === 'relayhall-plugin-ready') post();
});
f.addEventListener('load', post);
window.__widget = () => {
  // Only reachable when this parent is SAME-ORIGIN with the widget.
  try {
    const d = f.contentDocument;
    return { rendered: d.querySelectorAll('.compact .row, .compact .empty').length,
             rows: d.querySelectorAll('.compact .row').length,
             plusMore: [...d.querySelectorAll('.compact .more')].some((n) => /^\\+\\d+ more/.test(n.textContent.trim())),
             intrinsic: d.querySelector('main').getBoundingClientRect().height,
             labels: [...d.querySelectorAll('.compact .row .who')].map(n => n.title),
             quotaFacts: [...d.querySelectorAll('.compact .row .q')].map(n => n.textContent) };
  } catch { return null; }
};
/* Press "Show fewer" when the widget is unfolded and offers it; true when it did. */
window.__fold = () => {
  try {
    const b = f.contentDocument.querySelector('.compact button.more');
    if (!b || b.getAttribute('aria-expanded') !== 'true') return false;
    b.click();
    return true;
  } catch { return false; }
};
</script></body></html>`;

/*
 * A host that SIZES the widget, modelled line for line on the core's
 * PluginSidebarWidget (RelayHall, owner ruling E438(1)): the declared height is
 * clamped to 48..240; the frame starts at it and returns to it on every load;
 * an `iframeResize` is accepted only from the widget's own frame at this
 * origin, only as a finite positive number, and is applied rounded UP and
 * clamped between 48 and the ceiling. The ceiling is 1600 px when the manifest
 * says `grow` is exactly true, and the declared height otherwise - which is
 * also what every host older than the field does (`legacy=1` forces that).
 * The rail sits in a sidebar column that scrolls as a whole, under a block of
 * navigation, so a tall widget makes the COLUMN scroll, never the frame.
 */
const growShell = (iframeSrc, themeHref) => `<!doctype html><html lang="en" data-theme="relay-light"><head>
<meta charset="utf-8"><title>growing host shell (drill fixture)</title><link rel="stylesheet" href="${themeHref}">
<style>body{margin:0;font:14px system-ui,sans-serif}
.sidebar{width:280px;height:100vh;box-sizing:border-box;overflow-x:hidden;overflow-y:auto}
.nav{height:400px;box-sizing:border-box;padding:0 16px}.rail{box-sizing:border-box;padding:16px}
iframe{width:100%;border:0;display:block}
/*
 * The two ways the core can draw a plugin's sidebar widget (1.4.1, E458). BOXED
 * is every core that does not know ui.sidebar_widget.frame (and every widget
 * that does not ask): a bordered, rounded, tinted block whose padding (0 6px 6px)
 * and 1px border inset the frame. SECTION is the opt-in frame "section": no
 * border, no background, no radius, no padding - the heading, then the body, then
 * the frame in it. 1.4.2 (E465): the numbers are the SHIPPED core's, line for line
 * (the E465 core's Sidebar.css): the section's body takes padding: 0 10px, the
 * inset of the section heading and of the navigation's group headings, and the
 * rows begin at 0 inside the frame. A host model that left that padding out
 * measured a widget that added the inset itself as if it aligned, and shipped
 * with the inset applied twice.
 */
.widget-block{box-sizing:border-box}
.widget-block[data-frame="boxed"]{border:1px solid rgba(128,128,128,.35);border-radius:10px;background:rgba(128,128,128,.10);padding:0 6px 6px}
.widget-block[data-frame="section"]{border:0;border-radius:0;background:transparent;padding:0}
.widget-body{box-sizing:border-box;width:100%;min-width:0}
.widget-block[data-frame="section"] .widget-body{background:transparent;padding:0 10px}
.widget-heading{display:block;width:100%;margin:0;padding:8px 10px;border:0;background:transparent;color:inherit;font:600 11px/1.2 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;text-align:start}
/*
 * 1.4.2 (E465): what the host's menu looks like to the widget. The numbers are the core's own: a menu item
 * (.sidebar-nav-link / .nav-label) is 14px weight 400 in the body family, tertiary ink, and primary when active; a
 * group heading (.nav-group-label) is 12px uppercase, 0.08em, tertiary, inset 10px; the account row (.sidebar-account)
 * is 12px in secondary ink. The tokens come from /host-tokens.css, which gives every Theme the published values.
 */
.menu-item{display:block;padding:10px 12px;color:var(--rh-text-tertiary,GrayText);text-decoration:none;font:400 14px/1.3 var(--rh-font-body,system-ui,sans-serif)}
.menu-active{color:var(--rh-text-primary,CanvasText)}
.menu-heading{display:flex;align-items:center;gap:8px;padding:8px 10px;font:400 12px/1.3 var(--rh-font-body,system-ui,sans-serif);letter-spacing:.08em;text-transform:uppercase;color:var(--rh-text-tertiary,GrayText)}
.menu-icon{display:inline-block;width:16px;height:16px;background:currentColor}
.menu-meta{padding:0 0 8px;font:400 12px/1.3 var(--rh-font-body,system-ui,sans-serif);color:var(--rh-text-secondary,GrayText)}
/* pattern=1: loud stripes, so any pixel the widget paints shows; pattern=2: the core's own sidebar gradient (screenshots only). */
.sidebar[data-pattern="1"]{background:repeating-linear-gradient(45deg,#c026d3 0 6px,#16a34a 6px 12px)}
.sidebar[data-pattern="2"]{background:linear-gradient(180deg,var(--rh-bg-app,Canvas) 0%,var(--rh-bg-surface,Canvas) 100%)}
</style><link rel="stylesheet" href="/host-tokens.css"></head><body>
<nav class="sidebar" aria-label="Sidebar"><div class="nav">navigation
<a class="menu-item" id="menu-item" href="#">Tasks</a><a class="menu-item menu-active" id="menu-active" href="#">Action Center</a>
<div class="menu-heading" id="menu-heading"><span class="menu-icon" id="menu-icon"></span><span id="menu-heading-text">More</span></div><div class="menu-meta" id="menu-meta">account</div></div><div class="rail"><section class="widget-block" id="block" aria-label="Usage Limits">
<button type="button" class="widget-heading" aria-expanded="true" aria-controls="widget-body">Usage Limits</button>
<div class="widget-body" id="widget-body"><iframe id="w" title="Usage Limits" src="${iframeSrc}" sandbox="allow-same-origin allow-scripts"></iframe></div>
</section></div></nav>
<script>
const P = new URLSearchParams(location.search);
const f = document.getElementById('w');
/* STRICT, like the core: exactly the string "section" draws the section; anything else, or nothing, the bordered block. */
document.getElementById('block').dataset.frame = P.get('frame') === 'section' ? 'section' : 'boxed';
/* The colour scheme the host declares for its iframe (the core declares none today: normal); the scheme parameter models a core that does. */
if (P.get('scheme') && P.get('scheme') !== 'none') document.documentElement.style.colorScheme = P.get('scheme');
if (P.get('pattern')) document.querySelector('.sidebar').dataset.pattern = P.get('pattern');
const MIN = ${HOST.MIN}, MAX_DECLARED = ${HOST.MAX_DECLARED}, GROW_CEILING = ${HOST.GROW_CEILING};
const raw = Math.round(Number(P.get('declared')));
const declared = Number.isFinite(raw) ? Math.min(MAX_DECLARED, Math.max(MIN, raw)) : MIN;
const grow = P.get('grow') === 'true' && P.get('legacy') !== '1';
const ceiling = grow ? GROW_CEILING : declared;
const size = (h) => { f.style.height = h + 'px'; };
size(declared);
window.__reports = [];
window.addEventListener('message', (e) => {
  if (e.source !== f.contentWindow || e.origin !== location.origin || !e.data || e.data.type !== 'iframeResize') return;
  const h = e.data.height;
  if (typeof h !== 'number' || !Number.isFinite(h) || h <= 0) return;
  window.__reports.push(h);
  size(Math.min(ceiling, Math.max(MIN, Math.ceil(h))));
});
const accounts = JSON.parse(decodeURIComponent(P.get('accounts')));
const settings = P.get('settings') ? JSON.parse(decodeURIComponent(P.get('settings'))) : undefined;
const post = () => f.contentWindow.postMessage({ type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits',
  payload: { schemaVersion: 'rh.plugin.bridge/1', observedAt: new Date().toISOString(),
    quotas: { schemaVersion: 'rh.usage-quota/1', truncated: false, accounts }, ...(settings ? { settings } : {}) } }, location.origin);
window.addEventListener('message', (e) => {
  if (e.source === f.contentWindow && e.data && e.data.type === 'relayhall-plugin-ready') post();
});
f.addEventListener('load', () => { size(declared); post(); });
/*
 * 1.4.0 (E445): what each row's meter shows, as a viewer sees it. Fill = the
 * share of the bar that is filled (what is LEFT), from its start; at = where
 * the pace pointer's tip sits, in percent of the bar measured from its EMPTY
 * end, the end usage eats into (so the fill reaches past it exactly when less
 * is used than time has passed); colours are computed styles.
 */
window.__meters = () => {
  const d = f.contentDocument, w = f.contentWindow;
  const width = d.documentElement.clientWidth;
  return [...d.querySelectorAll('.compact .row')].map((r) => {
    const name = r.querySelector('.who b')?.textContent ?? '';
    const bar = r.querySelector('.gauge .bar'), fill = bar?.querySelector('i'), pointer = r.querySelector('.gauge .pointer');
    const box = bar?.getBoundingClientRect(), fb = fill?.getBoundingClientRect(), pb = pointer?.getBoundingClientRect();
    const cs = (n, p) => (n ? w.getComputedStyle(n)[p] : null);
    return {
      name, title: r.title, label: r.getAttribute('aria-label') || '', tone: r.dataset.tone ?? null, stale: r.dataset.stale === 'true',
      head: r.querySelector('.q')?.textContent ?? null, badge: r.querySelector('.badge')?.textContent ?? null,
      sub: r.querySelector('.fact')?.textContent ?? null,
      gauge: !!bar, gaugeWidth: box ? box.width : 0, frameWidth: width,
      fill: box && fb ? 100 * fb.width / box.width : null,
      at: box && pb ? 100 * (box.right - (pb.left + pb.width / 2)) / box.width : null,
      pastPointer: box && fb && pb ? fb.right > pb.left + pb.width / 2 : null,
      fillColour: cs(fill, 'backgroundColor'), fillImage: cs(fill, 'backgroundImage'),
      pointerColour: cs(pointer, 'borderBottomColor'),
      headColour: cs(r.querySelector('.q'), 'color'), subColour: cs(r.querySelector('.fact'), 'color'),
      hiddenFromAT: bar ? bar.closest('[aria-hidden="true"]') !== null : null,
    };
  });
};
/*
 * What the viewer sees. A SCROLL BAR is any box that can scroll and has more
 * to show than it shows: an element whose overflow is auto/scroll/overlay, or
 * the frame's viewport itself (the root), which scrolls whenever the document
 * is taller or wider than the frame. overflow:hidden boxes (an ellipsised
 * name) clip on purpose and offer no scroll bar, so they do not count.
 */
window.__grow = () => {
  const d = f.contentDocument, w = f.contentWindow;
  const scrollers = [];
  for (const n of [d.documentElement, d.body, ...d.body.querySelectorAll('*')]) {
    const cs = w.getComputedStyle(n);
    const root = n === d.documentElement;
    const y = root || /^(auto|scroll|overlay)$/.test(cs.overflowY);
    const x = root || /^(auto|scroll|overlay)$/.test(cs.overflowX);
    if ((y && n.scrollHeight > n.clientHeight) || (x && n.scrollWidth > n.clientWidth)) {
      scrollers.push((root ? 'html' : n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).trim().split(/\\s+/).join('.') : ''))
        + ' ' + n.scrollHeight + '/' + n.clientHeight);
    }
  }
  const viewport = d.documentElement.clientHeight;
  const rows = [...d.querySelectorAll('.compact .row')];
  const toggle = d.querySelector('.compact button.more');
  const column = document.querySelector('.sidebar');
  return {
    rows: rows.length,
    hidden: rows.map((r, i) => [i, r.getBoundingClientRect()]).filter(([, b]) => !(b.height > 0 && b.top >= -0.5 && b.bottom <= viewport + 0.5)).map(([i]) => i),
    plusMore: [...d.querySelectorAll('.compact .more')].some((n) => /^\\+\\d+ more/.test(n.textContent.trim())),
    toggle: toggle ? { text: toggle.textContent, expanded: toggle.getAttribute('aria-expanded') } : null,
    scrollers,
    content: d.querySelector('main').getBoundingClientRect().height,
    frame: f.getBoundingClientRect().height,
    reports: window.__reports.slice(),
    column: { scrollHeight: column.scrollHeight, clientHeight: column.clientHeight },
  };
};
window.__toggle = () => {
  try { const b = f.contentDocument.querySelector('.compact button.more'); if (!b) return false; b.click(); return true; } catch { return false; }
};
/*
 * 1.4.1 (E458): the frame as a viewer sees it. The host side (which model drew
 * the block, its chrome, where the frame sits in it and in the sidebar's
 * content column) and the widget side (its own outer spacing, and where every
 * row and bar starts and ends inside the frame, in frame pixels).
 */
window.__frame = () => {
  const d = f.contentDocument, w = f.contentWindow;
  const block = document.getElementById('block'), bs = getComputedStyle(block);
  const rail = document.querySelector('.rail'), rs = getComputedStyle(rail);
  const fr = f.getBoundingClientRect(), bb = block.getBoundingClientRect(), rr = rail.getBoundingClientRect();
  const width = d.documentElement.clientWidth;
  const main = d.querySelector('main'), ms = w.getComputedStyle(main), bodyStyle = w.getComputedStyle(d.body);
  const px = (v) => parseFloat(v) || 0;
  const four = (cs, kind, tail = '') => ['Top', 'Right', 'Bottom', 'Left'].map((e) => px(cs[kind + e + tail]));
  const rows = [...d.querySelectorAll('.compact .row')].map((r) => {
    const b = r.getBoundingClientRect(), bar = r.querySelector('.gauge .bar'), g = bar ? bar.getBoundingClientRect() : null;
    return { left: b.left, right: b.right, barLeft: g ? g.left : null, barRight: g ? g.right : null };
  });
  const pointers = [...d.querySelectorAll('.compact .pointer')].map((n) => {
    const b = n.getBoundingClientRect(), bar = n.closest('.gauge').querySelector('.bar').getBoundingClientRect();
    return [b.left, b.right, bar.left, bar.right];
  });
  const bodyBox = getComputedStyle(document.getElementById('widget-body'));
  return {
    mode: block.dataset.frame,
    bodyPad: [px(bodyBox.paddingLeft), px(bodyBox.paddingRight)], bodyBackground: bodyBox.backgroundColor,
    chrome: { border: four(bs, 'border', 'Width'), background: bs.backgroundColor, padding: four(bs, 'padding'), radius: px(bs.borderTopLeftRadius) },
    content: rr.width - px(rs.paddingLeft) - px(rs.paddingRight),
    frameWidth: width, frameBox: fr.width,
    inset: { left: fr.left - bb.left, right: bb.right - fr.right },
    own: { padding: four(ms, 'padding'), margin: four(ms, 'margin'), bodyMargin: four(bodyStyle, 'margin'), border: four(ms, 'border', 'Width'),
      background: ms.backgroundColor, bodyBackground: bodyStyle.backgroundColor },
    rows, pointers,
  };
};
/*
 * 1.4.2 (E465). The ink: every rectangle the widget legitimately fills, in this page's coordinates (text, bars, the
 * pace pointer); the colour schemes of the iframe element and of the document inside it; the type, the colours and
 * the backgrounds the widget actually computes; and the host's menu, as the widget is meant to match it.
 */
window.__inkRects = () => {
  const d = f.contentDocument, fr = f.getBoundingClientRect(), out = [];
  const add = (r) => { if (r.width > 0 && r.height > 0) out.push({ x: fr.left + r.left, y: fr.top + r.top, w: r.width, h: r.height }); };
  const walk = d.createTreeWalker(d.body, 4);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!/\\S/.test(n.nodeValue)) continue;
    const range = d.createRange();
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) add(r);
  }
  for (const n of d.querySelectorAll('.compact .bar, .compact .pointer')) add(n.getBoundingClientRect());
  return out;
};
window.__canvas = () => {
  const d = f.contentDocument, w = f.contentWindow;
  const cs = (n) => (n ? w.getComputedStyle(n) : null);
  const pick = (n) => { const s = cs(n); return s ? { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, colour: s.color, decoration: s.textDecorationLine } : null; };
  const row = d.querySelector('.compact .row[data-tone]') || d.querySelector('.compact .row');
  const clear = (c) => c === 'rgba(0, 0, 0, 0)' || c === 'transparent';
  const filled = [];
  for (const n of [d.documentElement, d.body, ...d.body.querySelectorAll('*')]) {
    if (n.closest('.bar')) continue;
    const s = w.getComputedStyle(n);
    if (!clear(s.backgroundColor) || (s.backgroundImage && s.backgroundImage !== 'none')) {
      filled.push((n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).trim().split(/\\s+/).join('.') : '')) + ' ' + s.backgroundColor + ' ' + s.backgroundImage);
    }
  }
  const menu = (id) => { const s = getComputedStyle(document.getElementById(id)); return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, colour: s.color }; };
  const heading = document.querySelector('.widget-heading'), hs = getComputedStyle(heading);
  const group = document.getElementById('menu-heading'), gs = getComputedStyle(group);
  /* Page x of the first glyph of a node's text (the host's menu and the widget share one page, so these compare directly). */
  const textX = (node, win) => {
    if (!node) return null;
    const range = (node.ownerDocument || document).createRange();
    range.selectNodeContents(node);
    const r = range.getClientRects()[0];
    return r ? r.left + (win === 'frame' ? f.getBoundingClientRect().left : 0) : null;
  };
  const text = textX(row && row.querySelector('.who b'), 'frame');
  return {
    iframeScheme: getComputedStyle(f).colorScheme, documentScheme: w.getComputedStyle(d.documentElement).colorScheme, filled,
    name: pick(row && row.querySelector('.who b')), head: pick(row && row.querySelector('.q')), provider: pick(row && row.querySelector('.who em')),
    fact: pick(row && row.querySelector('.fact')), badge: pick(d.querySelector('.compact .badge')), fewer: pick(d.querySelector('.compact button.more')),
    menu: { item: menu('menu-item'), active: menu('menu-active'), heading: menu('menu-heading'), meta: menu('menu-meta') },
    x: { rows: text, fewer: textX(d.querySelector('.compact button.more'), 'frame'), sectionHeading: textX(heading), menuHeading: textX(document.getElementById('menu-heading-text')), menuIcon: document.getElementById('menu-icon').getBoundingClientRect().left },
  };
};
/*
 * 1.4.2 (E465 round 2). Where the provider is on each row: shown WHOLE beside the name, or not at all. A provider that
 * is drawn but cut (a clipped glyph fragment before the badge) is the defect; one that wrapped out of the one-line box
 * is simply absent.
 */
window.__providers = () => {
  const d = f.contentDocument;
  return [...d.querySelectorAll('.compact .row')].map((r) => {
    const who = r.querySelector('.who'), em = r.querySelector('.who em'), b = r.querySelector('.who b');
    if (!em || !em.textContent) return { name: b.textContent, provider: null };
    const wb = who.getBoundingClientRect(), eb = em.getBoundingClientRect();
    return { name: b.textContent, provider: em.textContent, shown: eb.width > 0 && eb.top < wb.bottom - 1 && eb.left < wb.right - 0.5, whole: em.scrollWidth <= em.clientWidth + 0.5, width: eb.width,
      inside: eb.right <= wb.right + 0.5, badge: !!r.querySelector('.badge') };
  });
};
</script></body></html>`;

/* ------------------------------------------------------------- CDP client --
 * Node 22 has a global WebSocket, so driving Chrome directly costs less than a
 * dependency the rest of this repository does not have.
 */
class CDP {
  constructor(ws) {
    this.ws = ws; this.next = 0; this.pending = new Map(); this.listeners = new Set();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { ok, bad } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? bad(new Error(msg.method + ': ' + msg.error.message)) : ok(msg.result);
      } else for (const fn of this.listeners) fn(msg);
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.next;
    this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    return new Promise((ok, bad) => {
      this.pending.set(id, { ok, bad });
      setTimeout(() => { if (this.pending.delete(id)) bad(new Error(method + ' timed out')); }, 30000);
    });
  }
  once(predicate, ms = 30000) {
    return new Promise((ok, bad) => {
      const fn = (msg) => { if (predicate(msg)) { this.listeners.delete(fn); ok(msg); } };
      this.listeners.add(fn);
      setTimeout(() => { if (this.listeners.delete(fn)) bad(new Error('event timed out')); }, ms);
    });
  }
}

async function launchChrome(chromePath) {
  const profile = await mkdtemp(join(tmpdir(), 'usage-gate-chrome-'));
  const child = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((ok, bad) => {
    let buf = '';
    const timer = setTimeout(() => bad(new Error('Chrome never reported a DevTools endpoint')), 30000);
    child.stderr.on('data', (d) => {
      buf += d.toString();
      const m = /ws:\/\/\S+/.exec(buf);
      if (m) { clearTimeout(timer); ok(m[0]); }
    });
    child.once('exit', (code) => { clearTimeout(timer); bad(new Error('Chrome exited with ' + code)); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, bad) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', bad, { once: true }); });
  return { child, ws, cdp: new CDP(ws), profile };
}

async function openPage(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const loaded = cdp.once((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired');
  await cdp.send('Page.navigate', { url }, sessionId);
  await loaded;
  return { targetId, sessionId };
}

async function evaluate(cdp, sessionId, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

/**
 * axe-core inside the widget frame, in an isolated world: it shares the frame's
 * DOM but not its CSP, so the shipped policy stays exactly as served. WCAG A/AA
 * rules only - the widget deliberately has no heading of its own (the host
 * labels the block), which only a best-practice rule would object to.
 */
async function axeViolations(cdp, sessionId) {
  const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
  const child = (tree.frameTree.childFrames || []).find((f) => f.frame.url.includes('/usage-limits/avatar'));
  if (!child) return ['axe: the widget frame was not found'];
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld',
    { frameId: child.frame.id, worldName: 'axe-' + Math.random().toString(36).slice(2) }, sessionId);
  const r = await cdp.send('Runtime.evaluate', {
    expression: AXE_SOURCE + `\n;axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'] })
      .then((r) => r.violations.map((v) => v.id + ' (' + v.impact + ') on ' + v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')))`,
    contextId: executionContextId, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (r.exceptionDetails) return ['axe: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)];
  return r.result.value;
}

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
  return { server, port: server.address().port };
}

/* A just-enough PNG reader (8-bit RGB or RGBA, not interlaced): Chrome's screenshots, so the gate needs no dependency. */
function decodePng(buf) {
  let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; if (data[12] !== 0) throw new Error('interlaced PNG'); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG ${bitDepth}/${colorType}`);
  const bpp = colorType === 6 ? 4 : 3, stride = width * bpp, raw = inflateSync(Buffer.concat(idat)), out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y > 0 ? out[(y - 1) * stride + x] : 0, c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a; else if (filter === 2) v += b; else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, bpp, data: out };
}

/*
 * Gate 8 (1.4.2, owner ruling E465): the widget has no background and the
 * sidebar menu's type. See the header. Every pixel that differs between the
 * frame drawn and the frame hidden must be ink; the rest of the frame must be
 * the sidebar's own pattern, exactly.
 */
async function canvasChecks({ cdp, pluginOrigin, widget, palettes }) {
  const failures = [];
  if (!palettes) return ['canvas: no theme tokens to measure the menu against'];
  const t = Date.now();
  const iso2 = (v) => new Date(v).toISOString();
  const claude = (id, label, windows, over = {}) => acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: id, label, observedAt: iso2(t), windows, ...over });
  const accounts = [
    claude('k1', 'Claude · under', [{ id: 'five_hour', label: '5 hours', unit: 'percent', used: 20, limit: 100, resetsAt: iso2(t + 2.5 * 36e5) }]),
    claude('k2', 'Claude · critical', [{ id: 'seven_day', label: 'Weekly', unit: 'percent', used: 95, limit: 100, resetsAt: iso2(t + 3.5 * 864e5) }]),
    claude('k3', 'Claude · idle', [], { status: 'not-reported' }),
    acct({ providerAccountId: 'k4', label: 'Codex · stale', observedAt: iso2(t - 36e5), windows: [{ id: 'b-secondary', label: 'codex · Weekly', unit: 'percent', used: 7, limit: 100, resetsAt: iso2(t + 3 * 864e5) }] }),
    acct({ provider: 'github-copilot', sourceProduct: 'copilot', providerAccountId: 'k5', label: 'Copilot · none', observedAt: iso2(t), status: 'unsupported' }),
  ];
  const query = (scheme) => `?declared=${widget.height}&grow=${widget.grow === true}&frame=section&pattern=1&scheme=${encodeURIComponent(scheme)}`
    + `&accounts=${encodeURIComponent(JSON.stringify(accounts))}`;
  const same = (a, b) => a && b && a.family === b.family && a.size === b.size && a.weight === b.weight;
  for (const hostScheme of ['none', 'light', 'dark']) {
    for (const os of ['dark', 'light']) {
      const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + query(hostScheme));
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1600, deviceScaleFactor: 1, mobile: false }, page.sessionId);
        await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: os }] }, page.sessionId);
        await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '280px'`);
        for (const theme of ['relay-light', 'relay-dark', 'high-contrast']) {
          const at = `canvas/host-${hostScheme}/os-${os}/${theme}`;
          await evaluate(cdp, page.sessionId, `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
          await new Promise((r) => setTimeout(r, 1300));
          const c = await evaluate(cdp, page.sessionId, 'window.__canvas()');
          const geo = await evaluate(cdp, page.sessionId, `(() => { const r = document.getElementById('w').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, ink: window.__inkRects() }; })()`);
          const clip = { x: Math.floor(geo.x), y: Math.floor(geo.y), width: Math.ceil(geo.width), height: Math.ceil(geo.height), scale: 1 };
          const grab = async () => decodePng(Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', clip }, page.sessionId)).data, 'base64'));
          const drawn = await grab();
          await evaluate(cdp, page.sessionId, `document.getElementById('w').style.visibility = 'hidden'`);
          const bare = await grab();
          await evaluate(cdp, page.sessionId, `document.getElementById('w').style.visibility = ''`);
          // The pixels a viewer could mistake for a panel: any that differ from the bare sidebar and are not on ink (ink dilated by 3 px for anti-aliasing).
          const { width, height, bpp } = drawn;
          const mask = new Uint8Array(width * height);
          for (const r of geo.ink) {
            const x0 = Math.max(0, Math.floor(r.x - clip.x) - 3), x1 = Math.min(width, Math.ceil(r.x - clip.x + r.w) + 3);
            const y0 = Math.max(0, Math.floor(r.y - clip.y) - 3), y1 = Math.min(height, Math.ceil(r.y - clip.y + r.h) + 3);
            for (let y = y0; y < y1; y += 1) mask.fill(1, y * width + x0, y * width + x1);
          }
          let outside = 0, onInk = 0, first = null;
          for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
              const i = (y * width + x) * bpp;
              if (Math.abs(drawn.data[i] - bare.data[i]) + Math.abs(drawn.data[i + 1] - bare.data[i + 1]) + Math.abs(drawn.data[i + 2] - bare.data[i + 2]) <= 6) continue;
              if (mask[y * width + x]) onInk += 1;
              else { outside += 1; first ??= [x, y]; }
            }
          }
          console.log(`   ${at}: iframe scheme ${JSON.stringify(c.iframeScheme)}, document scheme ${JSON.stringify(c.documentScheme)}, ${outside} painted px off ink, ${onInk} on ink, ${geo.ink.length} ink boxes`);
          if (onInk < 200) failures.push(`${at}: only ${onInk} pixels of the widget differ from the bare sidebar, so the pixel check measured nothing`);
          if (outside > 0) failures.push(`${at}: ${outside} pixels of the widget's own paint lie off any text, bar or pointer (first at ${JSON.stringify(first)} in the ${width}x${height} frame; iframe scheme ${JSON.stringify(c.iframeScheme)}, document scheme ${JSON.stringify(c.documentScheme)})`);
          if (c.iframeScheme !== c.documentScheme) failures.push(`${at}: the document's colour scheme ${JSON.stringify(c.documentScheme)} differs from its iframe element's ${JSON.stringify(c.iframeScheme)}, so the browser paints an opaque backdrop`);
          if (c.filled.length) failures.push(`${at}: elements with a background of their own: ${JSON.stringify(c.filled)}`);
          // The type is the sidebar menu's.
          const m = c.menu, tokens = palettes[theme];
          if (!same(c.name, m.item) || !same(c.head, m.item) || !same(c.fewer, m.item)) failures.push(`${at}: the name, the figure and "Show fewer" are not in the menu item's family, size and weight ${JSON.stringify(m.item)}: ${JSON.stringify([c.name, c.head, c.fewer])}`);
          if (!c.provider || !c.fact || c.provider.size !== m.meta.size || c.fact.size !== m.meta.size || c.provider.weight !== m.meta.weight || c.fact.weight !== m.meta.weight
            || c.provider.family !== m.meta.family || c.fact.family !== m.meta.family) failures.push(`${at}: the provider and the window line are not in the menu's meta type ${JSON.stringify(m.meta)}: ${JSON.stringify([c.provider, c.fact])}`);
          if (c.badge && (c.badge.size !== m.meta.size || c.badge.family !== m.meta.family)) failures.push(`${at}: the badge is not in the menu's meta type ${JSON.stringify([c.badge, m.meta])}`);
          // ...and in the colours the host's menu gives each role (the published tokens, read back from the host's own menu).
          if (c.name?.colour !== m.active.colour || c.head?.colour !== m.active.colour || m.active.colour !== rgbOf(tokens['--rh-text-primary'])) failures.push(`${at}: the name and the figure are ${c.name?.colour}/${c.head?.colour}, the menu's primary ink is ${m.active.colour} (token ${tokens['--rh-text-primary']})`);
          if (c.provider?.colour !== m.heading.colour || c.fewer?.colour !== m.item.colour || m.item.colour !== rgbOf(tokens['--rh-text-tertiary'])) failures.push(`${at}: the provider and "Show fewer" are ${c.provider?.colour}/${c.fewer?.colour}, the menu's tertiary ink is ${m.item.colour} (token ${tokens['--rh-text-tertiary']})`);
          if (c.fact?.colour !== m.meta.colour || m.meta.colour !== rgbOf(tokens['--rh-text-secondary'])) failures.push(`${at}: the window line is ${c.fact?.colour}, the menu's secondary ink is ${m.meta.colour} (token ${tokens['--rh-text-secondary']})`);
          if (!c.fewer || c.fewer.decoration !== 'none') failures.push(`${at}: "Show fewer" is decorated ${JSON.stringify(c.fewer?.decoration)}; the sidebar's links are not`);
          // The rows' text starts where the section heading's text and the menu's group headings' text start (gate 9 pins the numbers).
          if (Math.abs(c.x.rows - c.x.sectionHeading) > 0.6 || Math.abs(c.x.rows - c.x.menuIcon) > 0.6) failures.push(`${at}: the rows' text starts at x=${c.x.rows}, the section heading's at ${c.x.sectionHeading}, the menu's group icon at ${c.x.menuIcon}`);
        }
      } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
    }
  }
  return failures;
}
/*
 * Gate 9 (1.4.2 round 2, owner ruling E465): the widget in a host EQUAL TO THE SHIPPED CORE. The host model's section
 * is the core's (a heading with the group headings' 10 px inset, a transparent body with `padding: 0 10px`, the frame
 * in it) and its navigation has a group heading with an icon. In it, at 1440 and 375 px and in all three Themes:
 *   - the section heading's text, the rows' text, "Show fewer" and the menu group's icon all start at the same x
 *     (16 px of sidebar padding + the 10 px inset = 26): the inset is applied ONCE, by the host;
 *   - the rows and the bars have the frame's full width, edge to edge, and the frame is the content column less the
 *     host's 20 px, so a second inset in the widget (the round-1 defect: 36 and 40 px lost) cannot pass;
 *   - the provider is drawn whole beside the name or not at all - never a clipped fragment.
 * The round-1 review found the combination broken because no gate ran the widget in the core's own geometry.
 */
async function hostEqualChecks({ cdp, pluginOrigin, widget }) {
  const failures = [];
  const t = Date.now();
  const iso2 = (v) => new Date(v).toISOString();
  const claude = (id, label, windows, over = {}) => acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: id, label, observedAt: iso2(t), windows, ...over });
  const accounts = [
    claude('h1', 'Claude · alpha', [], { status: 'not-reported' }),
    claude('h2', 'Claude · bravo-with-a-longer-label', [], { status: 'not-reported' }),
    claude('h3', 'Claude · charlie', [{ id: 'seven_day', label: 'Weekly', unit: 'percent', used: 100, limit: 100, resetsAt: iso2(t + 2.1 * 864e5) }]),
    acct({ providerAccountId: 'h4', label: 'Codex · delta', observedAt: iso2(t), windows: [{ id: 'b-secondary', label: 'codex weekly', unit: 'percent', used: 1, limit: 100, resetsAt: iso2(t + 6.3 * 864e5) }] }),
  ];
  const query = `?declared=${widget.height}&grow=${widget.grow === true}&frame=section&accounts=${encodeURIComponent(JSON.stringify(accounts))}`;
  /* 16 px of sidebar padding + the 10 px inset every heading and group heading has. */
  const TEXT_X = 26;
  const shownProviders = { 1440: 0, 375: 0 };
  for (const [width, columnWidth] of [[1440, 280], [375, 375]]) {
    const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + query);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
      await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '${columnWidth}px'`);
      for (const theme of ['relay-light', 'relay-dark', 'high-contrast']) {
        const at = `host/shipped-core/${width}/${theme}`;
        await evaluate(cdp, page.sessionId, `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
        await new Promise((r) => setTimeout(r, 1300));
        const c = await evaluate(cdp, page.sessionId, 'window.__canvas()');
        const fr = await evaluate(cdp, page.sessionId, 'window.__frame()');
        const providers = await evaluate(cdp, page.sessionId, 'window.__providers()');
        console.log(`   ${at}: text x heading ${c.x.sectionHeading}, rows ${c.x.rows}, Show fewer ${c.x.fewer}, menu group icon ${c.x.menuIcon}, menu group text ${c.x.menuHeading}; frame ${fr.frameWidth}px of ${fr.content}px, ${fr.rows.length} rows`);
        for (const [what, x] of [['section heading text', c.x.sectionHeading], ['rows\' text', c.x.rows], ['"Show fewer"', c.x.fewer], ['menu group icon', c.x.menuIcon]]) {
          if (x === null || Math.abs(x - TEXT_X) > 0.6) failures.push(`${at}: the ${what} starts at x=${x}, expected ${TEXT_X} (the same as the section heading, the rows and the menu group icon)`);
        }
        if (fr.mode !== 'section' || JSON.stringify(fr.bodyPad) !== '[10,10]') failures.push(`${at}: the host model is not the shipped core's section: ${JSON.stringify([fr.mode, fr.bodyPad])}`);
        if (Math.abs(fr.frameWidth - (fr.content - 20)) > 0.5) failures.push(`${at}: the frame is ${fr.frameWidth}px, expected the ${fr.content}px content column less the body's 20px`);
        if (fr.rows.length !== accounts.length) failures.push(`${at}: ${fr.rows.length} rows, expected ${accounts.length}`);
        if (fr.rows.filter((r) => r.barLeft !== null).length < 2) failures.push(`${at}: fewer than two rows drew a bar, so the full-width check measured nothing`);
        for (const [i, r] of fr.rows.entries()) {
          // A row that draws a bar draws it across the whole row (two of the four do).
          const barOk = r.barLeft === null || (Math.abs(r.barLeft) <= 0.5 && Math.abs(r.barRight - fr.frameWidth) <= 0.5);
          if (Math.abs(r.left) > 0.5 || Math.abs(r.right - fr.frameWidth) > 0.5 || !barOk) {
            failures.push(`${at}/row ${i}: runs ${r.left.toFixed(1)}..${r.right.toFixed(1)} (bar ${r.barLeft}..${r.barRight}) in a ${fr.frameWidth}px frame, not the frame's full width`);
          }
        }
        if (theme === 'relay-light') {
          if (providers.length !== accounts.length) failures.push(`${at}: ${providers.length} provider cells, expected ${accounts.length}`);
          for (const p of providers) {
            if (p.provider === null) continue;
            if (p.shown) shownProviders[width] += 1;
            // Drawn means drawn whole, inside the name line; anything else must be wrapped out of sight.
            if (p.shown && (!p.whole || !p.inside || p.width < 20)) failures.push(`${at}/${p.name}: the provider ${JSON.stringify(p.provider)} is drawn but cut (width ${p.width.toFixed(1)}px, whole ${p.whole}, inside ${p.inside})`);
          }
        }
      }
    } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
  }
  // The check must be able to see a provider at all: at 375 the line has room for it on the rows without a badge.
  if (shownProviders[375] < 1) failures.push(`host/shipped-core/375: no provider was drawn on any row, so "whole or absent" measured nothing`);
  return failures;
}
/* --canvas-shot=<dir>: one PNG per Theme of the sidebar as a viewer sees it (the core's own sidebar gradient), for the owner's look. */
async function canvasShots({ cdp, pluginOrigin, widget }) {
  const dir = String(args.get('canvas-shot'));
  const t = Date.now();
  const iso2 = (v) => new Date(v).toISOString();
  const claude = (id, label, windows, over = {}) => acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: id, label, observedAt: iso2(t), windows, ...over });
  const accounts = [
    claude('s1', 'Claude · account-one', [], { status: 'not-reported' }),
    claude('s2', 'Claude · account-two', [], { status: 'not-reported' }),
    claude('s3', 'Claude · account-three', [{ id: 'seven_day', label: 'Weekly', unit: 'percent', used: 100, limit: 100, resetsAt: iso2(t + 2.1 * 864e5) }]),
    acct({ providerAccountId: 's4', label: 'Codex · account-four', observedAt: iso2(t), windows: [{ id: 'b-secondary', label: 'codex weekly', unit: 'percent', used: 1, limit: 100, resetsAt: iso2(t + 6.3 * 864e5) }] }),
  ];
  for (const theme of ['relay-dark', 'relay-light', 'high-contrast']) {
    const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + `?declared=${widget.height}&grow=true&frame=section&pattern=2&accounts=${encodeURIComponent(JSON.stringify(accounts))}`);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 2, mobile: false }, page.sessionId);
      await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '320px'; document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
      await new Promise((r) => setTimeout(r, 1500));
      const bottom = await evaluate(cdp, page.sessionId, `Math.ceil(document.getElementById('w').getBoundingClientRect().bottom) + 24`);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 320, height: bottom, scale: 1 } }, page.sessionId);
      await writeFile(join(dir, `usage-limits-1.4.2-${theme}.png`), Buffer.from(shot.data, 'base64'));
    } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
  }
}
const rgbOf = (hex) => 'rgb(' + hex.replace('#', '').match(/../g).map((x) => parseInt(x, 16)).join(', ') + ')';

async function gate(publicDir, { cdp, ceiling, widget }) {
  // Public DEV plugin theme contract captured 2026-10-06; no account data.
  const palettePath=String(args.get('theme-tokens') || fileURLToPath(new URL('tests/fixtures/dev-theme-tokens-20261006.json',REPO)));
  const palettes=JSON.parse(await readFile(palettePath,'utf8'));
  const rgb=hex => 'rgb('+hex.replace('#','').match(/../g).map(x=>parseInt(x,16)).join(', ')+')';
  const expectedInk=(theme,scheme)=>palettes ? rgb(palettes[theme]['--rh-text-primary']) : scheme==='light'?'rgb(15, 18, 22)':'rgb(238, 238, 238)';

  const failures = [];
  const foldedHeights = {};
  let foreignOrigin = null;
  const plugin = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/plugins/theme.css') {
      const theme = url.searchParams.get('theme') || 'relay-dark';
      const light = theme === 'relay-light';
      res.setHeader('Content-Type', 'text/css');
      if (palettes) {res.end(':root{'+Object.entries(palettes[theme]).map(([k,v])=>k+':'+v).join(';')+'}');return;}
      res.end(`:root { --rh-bg-app:${light ? '#f5f5f5' : '#151515'}; --rh-text-primary:${light ? '#0f1216' : '#eeeeee'}; --rh-text-secondary:${light ? '#34383d' : '#cccccc'}; }`); return;
    }
    if (url.pathname === '/theme-host.html') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><html data-theme="relay-light"><head><style>
        html {color-scheme:light;background:#f5f5f5} body{margin:0}
        html[data-theme="relay-dark"],html[data-theme="high-contrast"]{color-scheme:dark;background:#151515}
        iframe{width:240px;height:48px;border:0;display:block;background:transparent}
        </style></head><body><iframe src="${PREFIX}/avatar"></iframe><script>
        let preference='relay-light'; const media=matchMedia('(prefers-color-scheme: dark)');
        function resolveTheme(){document.documentElement.dataset.theme=preference==='system'?(media.matches?'relay-dark':'relay-light'):preference;}
        window.setThemePreference=(value)=>{preference=value;resolveTheme()};media.addEventListener('change',resolveTheme);
        </script></body></html>`); return;
    }
    if (url.pathname === '/theme.css') { res.setHeader('Content-Type', 'text/css'); res.end(':root{}\n'); return; }
    // The host's own copy of every Theme's published tokens, keyed by the host document's data-theme (gate 8's menu).
    if (url.pathname === '/host-tokens.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(palettes ? Object.entries(palettes).map(([theme, tokens]) => `html[data-theme="${theme}"]{` + Object.entries(tokens).map(([k, v]) => k + ':' + v).join(';') + '}').join('\n') : '');
      return;
    }
    if (url.pathname === '/detail-host.html') { res.setHeader('Content-Type', 'text/html'); res.end(shell(PREFIX + '/', '/theme.css')); return; }
    if (url.pathname === '/host.html') { res.setHeader('Content-Type', 'text/html'); res.end(shell(PREFIX + '/avatar', '/theme.css')); return; }
    if (url.pathname === '/grow-host.html') { res.setHeader('Content-Type', 'text/html'); res.end(growShell(PREFIX + '/avatar', '/theme.css')); return; }
    if (url.pathname === PREFIX || url.pathname.startsWith(PREFIX + '/')) {
      let rest = url.pathname.slice(PREFIX.length).replace(/^\//, '');
      if (rest === '' || rest === 'avatar') rest = 'index.html';
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      /*
       * frame-ancestors is widened to admit the foreign framer FOR THIS DRILL
       * ONLY. Without it the cross-origin frame never loads and "no message
       * arrived" would prove nothing; with it, the targetOrigin is the single
       * thing deciding delivery, which is exactly what is under test.
       */
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'self'"
        + (foreignOrigin ? ' ' + foreignOrigin : '') + "; base-uri 'none'");
      try {
        const file = basename(rest);
        const body = await readFile(resolve(publicDir, file));
        res.setHeader('Content-Type', TYPES[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream');
        res.end(body);
      } catch { res.writeHead(404); res.end(); }
      return;
    }
    res.writeHead(404); res.end();
  });
  const pluginOrigin = 'http://127.0.0.1:' + plugin.port;
  const foreign = await listen((req, res) => {
    if (new URL(req.url, 'http://127.0.0.1').pathname !== '/host.html') { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(shell(pluginOrigin + PREFIX + '/avatar', pluginOrigin + '/theme.css'));
  });
  foreignOrigin = 'http://127.0.0.1:' + foreign.port;

  try {
    if (typeof args.get('canvas-shot') === 'string') await canvasShots({ cdp, pluginOrigin, widget });
    if (args.get('canvas-only')) return [...failures, ...await canvasChecks({ cdp, pluginOrigin, widget, palettes }), ...await hostEqualChecks({ cdp, pluginOrigin, widget })];
    // Actual iframe canvas under conflicting OS/host schemes, then live host changes.
    const themePage = await openPage(cdp, pluginOrigin + '/theme-host.html');
    try {
      for (const [os, preference, scheme] of [
        ['dark','relay-light','light'], ['light','relay-dark','dark'],
        ['light','high-contrast','dark'], ['dark','system','dark'], ['light','system','light'],
      ]) {
        await cdp.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:os}]}, themePage.sessionId);
        await evaluate(cdp,themePage.sessionId,`window.setThemePreference(${JSON.stringify(preference)})`);
        await new Promise(r=>setTimeout(r,300));
        const observed=await evaluate(cdp,themePage.sessionId,`(() => {
          const f=document.querySelector('iframe'),d=f.contentDocument;
          return {scheme:f.contentWindow.getComputedStyle(d.documentElement).colorScheme,
            text:f.contentWindow.getComputedStyle(d.body).color,
            content:d.querySelector('.empty')?.textContent};
        })()`);
        if (observed.scheme!==scheme || !observed.content) failures.push(`theme/${os}/${preference}: scheme=${observed.scheme}, expected=${scheme}, content=${observed.content}`);
        const expectedText=expectedInk(preference==='system'?(os==='dark'?'relay-dark':'relay-light'):preference,scheme);
        if(observed.text!==expectedText) failures.push(`theme/${os}/${preference}: text=${observed.text}, expected=${expectedText}`);
        if(args.get('theme-shot') && os==='dark' && preference==='relay-light') {
          const shot=await cdp.send('Page.captureScreenshot',{format:'png'},themePage.sessionId);
          await writeFile(String(args.get('theme-shot')),Buffer.from(shot.data,'base64'));
        }
      }
    } finally {await cdp.send('Target.closeTarget',{targetId:themePage.targetId});}
    // Populated full-page layouts must wrap legal long names rather than
    // hide overflowing quota content or push mobile cards off screen.
    const mobileQuery = `?h=900&accounts=${encodeURIComponent(JSON.stringify(SCENARIOS.extreme))}`;
    const mobilePage = await openPage(cdp, pluginOrigin + '/detail-host.html' + mobileQuery);
    try {
      await new Promise(r => setTimeout(r, 1200));
      for (const width of [320, 768, 1280]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height: 900, deviceScaleFactor: 1, mobile: false,
        }, mobilePage.sessionId);
        for (const theme of ['relay-light', 'relay-dark', 'high-contrast']) {
          await evaluate(cdp, mobilePage.sessionId, `(() => {
            document.querySelector('.rail').style.width = '100%';
            document.querySelector('.rail').style.padding = '0';
            document.documentElement.dataset.theme = ${JSON.stringify(theme)};
          })()`);
          await new Promise(r => setTimeout(r, 300));
          const layout = await evaluate(cdp, mobilePage.sessionId, `(() => {
            const f = document.querySelector('iframe'), d = f.contentDocument;
            const viewport = d.documentElement.clientWidth;
            return { viewport, frameWidth: f.getBoundingClientRect().width, scrollWidth: d.documentElement.scrollWidth,
              scheme: f.contentWindow.getComputedStyle(d.documentElement).colorScheme,
              text: f.contentWindow.getComputedStyle(d.body).color,
              cards: d.querySelectorAll('article').length,
              bars: d.querySelectorAll('progress').length,
              sources: d.querySelectorAll('.sources li').length,
              pooledSources: [...d.querySelectorAll('article')].map(a => a.querySelectorAll('.sources li').length).sort((x, y) => y - x)[0],
              disagree: [...d.querySelectorAll('.disagree')].map(n => n.textContent),
              overflow: [...d.querySelectorAll('article, h3, .window, .window strong, progress, .sources li, .disagree')]
                .some(n => n.getBoundingClientRect().right > viewport + 1 || n.getBoundingClientRect().left < -1),
            };
          })()`);
          const scheme = theme === 'relay-light' ? 'light' : 'dark';
          const text = expectedInk(theme,scheme);
          if (layout.frameWidth !== width || layout.viewport < width - 20 || layout.viewport > width || layout.cards !== 6 || layout.bars !== 24) {
            failures.push(`${width}/${theme}/detail: populated viewport/cards/bars are incomplete`);
          }
          // Two sources of one provider account: one card, both sources named,
          // exactly one disagreeing window, and nothing summed into it.
          if (layout.sources !== 7 || layout.pooledSources !== 2) {
            failures.push(`${width}/${theme}/detail: the pooled entry does not list both sources (${layout.sources}/${layout.pooledSources})`);
          }
          if (layout.disagree.length !== 1 || !layout.disagree[0].startsWith('Sources disagree')
            || layout.disagree.some(t => /1,975|1975|320\.5/.test(t))) {
            failures.push(`${width}/${theme}/detail: sources-disagree badge missing or merged: ${JSON.stringify(layout.disagree)}`);
          }
          if (layout.scrollWidth > layout.viewport + 1 || layout.overflow) {
            failures.push(`${width}/${theme}/detail: long account/window names overflow (${layout.scrollWidth}px)`);
          }
          if (layout.scheme !== scheme || layout.text !== text) {
            failures.push(`${width}/${theme}/detail: populated detail does not follow host theme`);
          }
        }
      }
    } finally { await cdp.send('Target.closeTarget', { targetId: mobilePage.targetId }); }
    // Meaningful status text is not disabled text. Measure resolved ink
    // against both actual sidebar gradient endpoint surfaces (10px text).
    if (palettes) {
      const query=`?h=${ceiling}&accounts=${encodeURIComponent(JSON.stringify(SCENARIOS.populated))}`;
      const page=await openPage(cdp,pluginOrigin+'/host.html'+query);
      try {
        await new Promise(r=>setTimeout(r,1200));
        for(const theme of Object.keys(palettes)) {
          await evaluate(cdp,page.sessionId,`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
          await new Promise(r=>setTimeout(r,300));
          // A missing badge is a gate FAILURE, never an exception that ends the whole run.
          const ink=await evaluate(cdp,page.sessionId,`(() => {
            const f=document.querySelector('iframe'),d=f.contentDocument;
            const badge=d.querySelector('[data-state="unsupported"] .badge');
            return badge ? f.contentWindow.getComputedStyle(badge).color : null;
          })()`);
          if(!ink){failures.push(`contrast/${theme}/unsupported: no unsupported badge was rendered to measure`);continue;}
          const luminance=color => {
            const values=color.startsWith('#') ? color.slice(1).match(/../g).map(x=>parseInt(x,16)) : color.match(/[\d.]+/g).slice(0,3).map(Number);
            return values.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
          };
          for(const token of ['--rh-bg-app','--rh-bg-surface']) {
            const a=luminance(ink),b=luminance(palettes[theme][token]);
            const contrast=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
            if(contrast<4.5) failures.push(`contrast/${theme}/unsupported/${token}: ${contrast.toFixed(2)}:1 below 4.5:1`);
          }
        }
      } finally {await cdp.send('Target.closeTarget',{targetId:page.targetId});}
    }
    // Native browser keyboard input: a long read-only detail frame must be
    // reachable, scrollable and escapable without adding quota actions.
    const keyboardPage = await openPage(cdp, pluginOrigin + '/detail-host.html' + mobileQuery);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 320, height: 900, deviceScaleFactor: 1, mobile: false,
      }, keyboardPage.sessionId);
      await new Promise(r => setTimeout(r, 1200));
      await evaluate(cdp, keyboardPage.sessionId, `(() => {
        document.querySelector('.rail').style.width='100%';
        const frame=document.querySelector('iframe');
        const before=document.createElement('button'); before.id='before'; before.textContent='Before detail';
        const after=document.createElement('button'); after.id='after'; after.textContent='After detail';
        frame.before(before); frame.after(after); before.focus();
      })()`);
      const press = async (key, code, virtualKey, modifiers=0) => {
        for (const type of ['keyDown','keyUp']) await cdp.send('Input.dispatchKeyEvent', {
          type, key, code, windowsVirtualKeyCode:virtualKey, nativeVirtualKeyCode:virtualKey, modifiers,
        }, keyboardPage.sessionId);
      };
      await press('Tab','Tab',9);
      const entered=await evaluate(cdp, keyboardPage.sessionId,
        `document.activeElement === document.querySelector('iframe')`);
      if (!entered) failures.push('keyboard/detail: Tab cannot enter the long detail frame');
      await press('PageDown','PageDown',34);
      await new Promise(r=>setTimeout(r,400));
      const scrolled=await evaluate(cdp, keyboardPage.sessionId, `(() => {
        const f=document.querySelector('iframe'), d=f.contentDocument;
        return {y:f.contentWindow.scrollY, height:d.documentElement.scrollHeight,
          viewport:d.documentElement.clientHeight, cards:d.querySelectorAll('article').length,
          actions:d.querySelectorAll('button,input,select,textarea,a[href]').length};
      })()`);
      if (scrolled.cards!==6 || scrolled.height<=scrolled.viewport || scrolled.y<=0)
        failures.push('keyboard/detail: PageDown cannot scroll populated detail content');
      if (scrolled.actions!==0) failures.push('keyboard/detail: read-only quota view contains account actions');
      await press('Tab','Tab',9);
      const escaped=await evaluate(cdp, keyboardPage.sessionId, `document.activeElement.id==='after'`);
      if (!escaped) failures.push('keyboard/detail: Tab cannot leave the detail frame');
      await press('Tab','Tab',9,8);
      const returned=await evaluate(cdp, keyboardPage.sessionId,
        `document.activeElement === document.querySelector('iframe')`);
      if (!returned) failures.push('keyboard/detail: Shift+Tab cannot return to the detail frame');
    } finally {await cdp.send('Target.closeTarget',{targetId:keyboardPage.targetId});}
    // Real detail DOM: identical window names/numbers must still identify
    // the provider and safely disambiguated account to assistive technology.
    for (const name of ['populated', 'crowded', 'extreme']) {
      const accounts = SCENARIOS[name];
      const query = `?h=900&accounts=${encodeURIComponent(JSON.stringify(accounts))}`;
      const page = await openPage(cdp, pluginOrigin + '/detail-host.html' + query);
      try {
        await new Promise(r => setTimeout(r, 1200));
        const cards = await evaluate(cdp, page.sessionId, `(() => {
          const d = document.querySelector('iframe').contentDocument;
          return [...d.querySelectorAll('article')].map(card => ({
            account: card.querySelector('h3')?.textContent,
            provider: card.closest('section')?.querySelector('h2')?.textContent,
            bars: [...card.querySelectorAll('progress')].map(bar => bar.getAttribute('aria-label')),
          }));
        })()`);
        const reported = cards.filter(card => card.bars.length);
        if (cards.length !== pools(accounts) || !reported.length) {
          failures.push(`${name}/detail: populated account cards/bars were not rendered`);
        }
        for (const card of reported) {
          const prefix = `${card.provider} · ${card.account} · `;
          if (card.bars.some(label => !label || !label.startsWith(prefix))) {
            failures.push(`${name}/detail: quota bar does not identify its provider and account`);
          }
        }
        if (new Set(reported.map(card => card.bars[0])).size !== reported.length) {
          failures.push(`${name}/detail: different accounts have indistinguishable spoken quota bars`);
        }
      } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
    }
    /*
     * E409, at desktop rail width and at 375 px, with native keyboard input:
     * with no stored choice the quick view draws EVERY account with no "+N
     * more" and offers "Show fewer"; folded, it draws the setting's rows and its
     * "+N more" line is the control; the fold survives a reload (the viewer's
     * stored choice) and unfolds again. A long name ellipsises, and its row
     * carries the whole name as title and as accessible name, and shows it whole
     * while focused; every row is reachable by Tab and scrolled into view inside
     * the bounded frame. axe on the default, focused and folded states.
     */
    for (const [width, railWidth] of [[1440, 280], [375, 375]]) {
      const at = `quick/${width}`;
      const query = `?h=${ceiling}&accounts=${encodeURIComponent(JSON.stringify(SCENARIOS.quick))}`;
      const page = await openPage(cdp, pluginOrigin + '/host.html' + query);
      const press = async (key, code, virtualKey, modifiers = 0) => {
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
          type, key, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers,
          ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}),
        }, page.sessionId);
        await new Promise((r) => setTimeout(r, 150));
      };
      const read = () => evaluate(cdp, page.sessionId, `(() => {
        const f = document.querySelector('iframe'), d = f.contentDocument, w = f.contentWindow;
        const rows = [...d.querySelectorAll('.compact .row')];
        const toggle = d.querySelector('.compact button.more');
        const long = rows.find((r) => (r.getAttribute('aria-label') || '').includes('long-account-name'));
        const name = long && long.querySelector('.who b');
        const viewport = d.documentElement.clientHeight;
        const active = d.activeElement;
        const box = active && active !== d.body ? active.getBoundingClientRect() : null;
        return {
          rows: rows.length,
          plusMore: [...d.querySelectorAll('.compact .more')].some((n) => /^\\+\\d+ more/.test(n.textContent.trim())),
          toggle: toggle ? { text: toggle.textContent, expanded: toggle.getAttribute('aria-expanded') } : null,
          focusable: rows.length > 0 && rows.every((r) => r.tabIndex === 0),
          named: rows.length > 0 && rows.every((r) => r.title && r.getAttribute('aria-label')),
          long: long ? { title: long.title, label: long.getAttribute('aria-label'),
            clipped: name.scrollWidth > name.clientWidth + 1, whiteSpace: w.getComputedStyle(name).whiteSpace } : null,
          active: box ? { row: active.classList.contains('row'), toggle: active.classList.contains('more'),
            longRow: active === long, index: rows.indexOf(active), /* A focused row taller than the whole frame (the 144-character name, wrapped, in the menu's 14 px type) cannot fit: it must then start at the frame's top. */
            inView: box.top >= -1 && (box.bottom <= viewport + 1 || (box.height > viewport && box.top <= 1)) } : null,
          overflowX: d.documentElement.scrollWidth > d.documentElement.clientWidth + 1,
        };
      })()`);
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
        /*
         * relay-light: axe cannot see through the frame boundary to the host's
         * sidebar, so it resolves the transparent widget canvas to white. Only
         * the light Theme makes that the real background; the other Themes'
         * ink is measured against their own surface tokens above.
         */
        await evaluate(cdp, page.sessionId, `(() => {
          document.querySelector('.rail').style.width = '${railWidth}px';
          document.documentElement.dataset.theme = 'relay-light';
        })()`);
        await new Promise((r) => setTimeout(r, 1200));
        let s = await read();
        if (s.rows !== 5 || s.plusMore || !s.toggle || s.toggle.text !== 'Show fewer' || s.toggle.expanded !== 'true') {
          failures.push(`${at}/default: expected all 5 rows, no "+N more" and an expanded "Show fewer" control, got ${JSON.stringify([s.rows, s.plusMore, s.toggle])}`);
        }
        if (!s.focusable || !s.named) failures.push(`${at}/default: a row is not focusable or carries no title and accessible name`);
        if (!s.long || !s.long.clipped) failures.push(`${at}/default: the long name is not ellipsised: ${JSON.stringify(s.long)}`);
        if (!s.long || !s.long.title.includes(QUICK_LONG) || !s.long.label.includes(QUICK_LONG)) {
          failures.push(`${at}/default: the long row does not carry the full name for hover and focus: ${JSON.stringify(s.long)}`);
        }
        if (s.overflowX) failures.push(`${at}/default: the quick view scrolls sideways`);
        if (AXE_SOURCE) for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/default/axe: ${v}`);
        // Keyboard: into the frame's first row, then Tab to the long row (third).
        await evaluate(cdp, page.sessionId, `(() => { const f = document.querySelector('iframe'); f.focus(); f.contentDocument.querySelector('.compact .row').focus(); })()`);
        await press('Tab', 'Tab', 9);
        await press('Tab', 'Tab', 9);
        s = await read();
        if (!s.active || !s.active.longRow) failures.push(`${at}/focus: Tab did not reach the long row: ${JSON.stringify(s.active)}`);
        else if (s.long.whiteSpace === 'nowrap' || s.long.clipped) {
          failures.push(`${at}/focus: the focused row does not show the whole name: ${JSON.stringify(s.long)}`);
        }
        if (AXE_SOURCE) for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/focused/axe: ${v}`);
        // Tab on past rows 3 and 4 to the control.
        for (let i = 0; i < 3; i += 1) await press('Tab', 'Tab', 9);
        s = await read();
        if (!s.active || !s.active.toggle) failures.push(`${at}/default: Tab did not reach the "Show fewer" control: ${JSON.stringify(s.active)}`);
        // Every row is reachable backwards and is scrolled into view when focused.
        const seen = [];
        for (let i = 0; i < 5; i += 1) {
          await press('Tab', 'Tab', 9, 8);
          const t = await read();
          seen.push(t.active ? [t.active.index, t.active.inView] : null);
        }
        if (JSON.stringify(seen) !== JSON.stringify([[4, true], [3, true], [2, true], [1, true], [0, true]])) {
          failures.push(`${at}/default: Shift+Tab does not reach every row in view: ${JSON.stringify(seen)}`);
        }
        // Back to the control and fold it with Enter.
        for (let i = 0; i < 5; i += 1) await press('Tab', 'Tab', 9);
        s = await read();
        if (!s.active || !s.active.toggle) failures.push(`${at}/fold: Tab did not reach the "Show fewer" control: ${JSON.stringify(s.active)}`);
        await press('Enter', 'Enter', 13);
        await new Promise((r) => setTimeout(r, 400));
        s = await read();
        if (s.rows !== 3 || !s.toggle || s.toggle.text !== '+2 more' || s.toggle.expanded !== 'false') {
          failures.push(`${at}/folded: expected 3 rows and a collapsed "+2 more" control, got ${JSON.stringify([s.rows, s.toggle])}`);
        }
        if (!s.active || !s.active.toggle) failures.push(`${at}/folded: focus did not stay on the control after folding`);
        if (s.overflowX) failures.push(`${at}/folded: the quick view scrolls sideways`);
        if (AXE_SOURCE) for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/folded/axe: ${v}`);
        // The viewer's stored choice: a reload keeps it folded, and "+N more" unfolds it again.
        await evaluate(cdp, page.sessionId, `(() => { document.querySelector('iframe').contentWindow.location.reload(); })()`);
        await new Promise((r) => setTimeout(r, 1500));
        s = await read();
        if (s.rows !== 3 || !s.toggle || s.toggle.text !== '+2 more' || s.toggle.expanded !== 'false') {
          failures.push(`${at}/remembered: a stored fold did not survive a reload, got ${JSON.stringify([s.rows, s.toggle])}`);
        }
        await evaluate(cdp, page.sessionId, `(() => { const f = document.querySelector('iframe'); f.focus(); f.contentDocument.querySelector('.compact button.more')?.focus(); })()`);
        await press('Enter', 'Enter', 13);
        await new Promise((r) => setTimeout(r, 400));
        s = await read();
        if (s.rows !== 5 || s.plusMore || !s.toggle || s.toggle.expanded !== 'true') {
          failures.push(`${at}/unfolded: expected all 5 rows and no "+N more" again, got ${JSON.stringify([s.rows, s.plusMore, s.toggle])}`);
        }
      } finally {
        await evaluate(cdp, page.sessionId, `(() => { try { document.querySelector('iframe').contentWindow.localStorage.clear(); } catch {} })()`).catch(() => {});
        await cdp.send('Target.closeTarget', { targetId: page.targetId });
      }
    }
    /*
     * Gate 5 (1.3.1, owner rulings E433 and E438(1)): with the block OPEN the
     * quick view has NO inner scroll area and NO scroll bar. On a host that
     * honours the manifest's `grow` (growShell, modelled on the core), at 1440
     * and 375 px with 4, 5 and 12 accounts: no box in the widget document can
     * scroll, every row is inside the frame, the height the widget reports is
     * its content height and the frame takes it, and with 12 accounts it is the
     * sidebar COLUMN that scrolls. Folding shrinks the frame back to the folded
     * content (a widget measuring documentElement.scrollHeight cannot), which
     * still fits the declared height (E391 unchanged); unfolding grows it again.
     * axe runs on the open state. Then the same widget on a host WITHOUT grow
     * (every core older than the field): the 1.3.0 behaviour, unbroken.
     */
    const growQuery = (accounts, extra = '', settings, frame = widget.frame) => `?declared=${widget.height}&grow=${widget.grow === true}`
      + (typeof frame === 'string' ? `&frame=${encodeURIComponent(frame)}` : '') + extra
      + `&accounts=${encodeURIComponent(JSON.stringify(accounts))}`
      + (settings ? `&settings=${encodeURIComponent(JSON.stringify(settings))}` : '');
    const openHeights = {};
    for (const [variant, spec] of Object.entries(GROW_VARIANTS)) {
      for (const [width, columnWidth] of [[1440, 280], [375, 375]]) {
        for (const count of [1, 4, 5, 12]) {
          const at = `grow/${variant}/${width}/${count}`;
          const rows = spec.rows(count);
          const foldable = rows > spec.cap;
          const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + growQuery(growAccounts(count), '', spec.settings));
          try {
            await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
            await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '${columnWidth}px'`);
            await new Promise((r) => setTimeout(r, 1500));
            const open = await evaluate(cdp, page.sessionId, 'window.__grow()');
            const reported = open.reports.at(-1);
            ((openHeights[variant] ??= {})[count] ??= {})[width] = reported;
            if (open.rows !== rows || open.plusMore) {
              failures.push(`${at}/open: expected all ${rows} rows open and no "+N more", got ${JSON.stringify([open.rows, open.plusMore])}`);
            }
            if (foldable ? (!open.toggle || open.toggle.text !== 'Show fewer' || open.toggle.expanded !== 'true') : open.toggle) {
              failures.push(`${at}/open: the fold control is ${JSON.stringify(open.toggle)}, expected ${foldable ? '"Show fewer"' : 'none'}`);
            }
            if (open.scrollers.length) failures.push(`${at}/open: a scroll bar inside the widget: ${JSON.stringify(open.scrollers)}`);
            if (open.hidden.length) failures.push(`${at}/open: rows ${JSON.stringify(open.hidden)} are not inside the ${open.frame}px frame`);
            if (reported !== Math.ceil(open.content)) {
              failures.push(`${at}/open: reported ${reported}px for ${open.content.toFixed(2)}px of content (reports ${JSON.stringify(open.reports)})`);
            }
            // The host never makes a frame shorter than its floor (48 px): one account is 47 px of content in a 48 px frame.
            if (open.frame !== Math.max(HOST.MIN, Math.ceil(open.content))) failures.push(`${at}/open: the frame is ${open.frame}px for ${open.content.toFixed(2)}px of content`);
            const pinned = GROW_HEIGHTS[variant]?.[count];
            if (pinned === undefined) failures.push(`${at}/open: no pinned height (measured ${reported}px)`);
            else if (reported !== pinned) failures.push(`${at}/open: reported ${reported}px, expected ${pinned}px`);
            if (variant === 'accounts' && count === 12 && !(open.column.scrollHeight > open.column.clientHeight)) {
              failures.push(`${at}/open: the sidebar column does not scroll (${JSON.stringify(open.column)})`);
            }
            if (AXE_SOURCE) for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/open/axe: ${v}`);
            if (!foldable) continue;
            // Fold: the frame follows the content DOWN, and the folded view fits the declared height.
            await evaluate(cdp, page.sessionId, 'window.__toggle()');
            await new Promise((r) => setTimeout(r, 600));
            const folded = await evaluate(cdp, page.sessionId, 'window.__grow()');
            if (folded.rows !== spec.cap || !folded.toggle || folded.toggle.expanded !== 'false') {
              failures.push(`${at}/folded: expected ${spec.cap} rows and "+N more", got ${JSON.stringify([folded.rows, folded.toggle])}`);
            }
            if (folded.reports.at(-1) !== Math.ceil(folded.content) || folded.frame !== Math.ceil(folded.content)) {
              failures.push(`${at}/folded: the frame did not shrink to the folded content: frame ${folded.frame}px, content ${folded.content.toFixed(2)}px, reports ${JSON.stringify(folded.reports)}`);
            }
            if (!(folded.frame < open.frame) || folded.frame > widget.height) {
              failures.push(`${at}/folded: folded frame ${folded.frame}px must be under the open ${open.frame}px and within the declared ${widget.height}px`);
            }
            if (folded.scrollers.length) failures.push(`${at}/folded: a scroll bar inside the widget: ${JSON.stringify(folded.scrollers)}`);
            // Unfold: back to the open height, still without a scroll bar.
            await evaluate(cdp, page.sessionId, 'window.__toggle()');
            await new Promise((r) => setTimeout(r, 600));
            const again = await evaluate(cdp, page.sessionId, 'window.__grow()');
            if (again.rows !== rows || again.frame !== open.frame || again.scrollers.length) {
              failures.push(`${at}/unfolded: expected ${rows} rows at ${open.frame}px with no scroll bar, got ${JSON.stringify([again.rows, again.frame, again.scrollers])}`);
            }
          } finally {
            await evaluate(cdp, page.sessionId, `(() => { try { document.querySelector('iframe').contentWindow.localStorage.clear(); } catch {} })()`).catch(() => {});
            await cdp.send('Target.closeTarget', { targetId: page.targetId });
          }
        }
      }
    }
    for (const [variant, byCount] of Object.entries(openHeights)) {
      for (const [count, byWidth] of Object.entries(byCount)) {
        if (new Set(Object.values(byWidth)).size !== 1) failures.push(`grow/${variant}/${count}: the open height depends on the width: ${JSON.stringify(byWidth)}`);
      }
    }
    console.log('   measured open heights: ' + JSON.stringify(openHeights));
    /*
     * Gate 6 (1.4.0, owner ruling E445): the meter, as a viewer sees it, at 1440
     * and 375 px, per account and grouped. Each row with a current or stale
     * reading draws a full-width bar whose FILL is the share LEFT, toned by the
     * level and the pace (good / calm / warn / critical from the host's status
     * tokens), with a pace pointer at the elapsed share of its window, or none
     * when the window length is unknown; "N% left" is text and the row's
     * accessible name carries the tone in words. A stale row inside its window
     * draws its last known bar, marked stale (E445(1)); a window past its reset
     * draws none (E405). Grouped, each provider row shows its TIGHTEST account.
     * In every Theme the fill and the pointer are 3:1 against the sidebar
     * surfaces and the text 4.5:1; axe runs in each state.
     */
    const luminance = (color) => {
      const values = color.startsWith('#') ? color.slice(1).match(/../g).map((x) => parseInt(x, 16)) : color.match(/[\d.]+/g).slice(0, 3).map(Number);
      return values.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const meterChecks = (at, observed, expectations, groupedView) => {
      const names = observed.map((m) => m.name);
      if (JSON.stringify([...names].sort()) !== JSON.stringify(Object.keys(expectations).sort())) {
        failures.push(`${at}: rows ${JSON.stringify(names)}, expected ${JSON.stringify(Object.keys(expectations))}`);
      }
      for (const m of observed) {
        const e = expectations[m.name];
        if (!e) continue;
        if (e.gauge === false) {
          if (m.gauge) failures.push(`${at}/${m.name}: a bar is drawn where there is no current or last known reading in its window`);
          continue;
        }
        if (!m.gauge) { failures.push(`${at}/${m.name}: no bar drawn`); continue; }
        if (Math.abs(m.fill - e.left) > 1) failures.push(`${at}/${m.name}: the fill is ${m.fill?.toFixed(1)}% of the bar, expected the ${e.left}% LEFT`);
        if (m.head !== `${e.left}% left`) failures.push(`${at}/${m.name}: says ${JSON.stringify(m.head)}, expected "${e.left}% left"`);
        if (m.tone !== e.tone) failures.push(`${at}/${m.name}: tone ${m.tone}, expected ${e.tone}`);
        if (e.at === null ? m.at !== null : (m.at === null || Math.abs(m.at - e.at) > 1.5)) {
          failures.push(`${at}/${m.name}: pace pointer at ${m.at === null ? 'none' : m.at.toFixed(1) + '%'}, expected ${e.at === null ? 'none' : e.at.toFixed(1) + '%'}`);
        }
        // The picture agrees with the word: under pace, the fill reaches past the pointer; over pace, it stops short.
        if (e.past !== undefined && m.pastPointer !== e.past) failures.push(`${at}/${m.name}: the fill ${m.pastPointer ? 'reaches past' : 'stops short of'} the pace pointer, expected ${e.past ? 'past' : 'short'}`);
        if (!!e.stale !== m.stale) failures.push(`${at}/${m.name}: stale mark ${m.stale}, expected ${!!e.stale}`);
        if (e.stale && (!/last known/i.test(m.label) || m.badge !== 'Stale' || !/repeating-linear-gradient/.test(m.fillImage || ''))) {
          failures.push(`${at}/${m.name}: a stale bar must be marked: badge ${JSON.stringify(m.badge)}, hatching ${JSON.stringify(m.fillImage)}, name ${JSON.stringify(m.label)}`);
        }
        if (!m.label.includes(`${e.left}% left`)) failures.push(`${at}/${m.name}: the accessible name does not carry "${e.left}% left": ${m.label}`);
        if (!m.hiddenFromAT) failures.push(`${at}/${m.name}: the bar is not hidden from assistive technology (its text says it)`);
        // 1.4.2 round 2: the rows begin at 0 inside the frame (the host insets the frame), so the bar is the frame's whole width.
        if (Math.abs(m.gaugeWidth - m.frameWidth) > 0.5) failures.push(`${at}/${m.name}: the bar is ${m.gaugeWidth}px in a ${m.frameWidth}px frame, not the frame's full width`);
        if (groupedView && !m.title.includes('tightest: ' + e.tightest)) failures.push(`${at}/${m.name}: the group does not name its tightest account ${e.tightest}: ${m.title}`);
      }
    };
    for (const [variant, settings] of [['accounts', undefined], ['grouped', settingsMember({ 'sidebar-grouping': true })]]) {
      for (const [width, columnWidth] of [[1440, 280], [375, 375]]) {
        const at = `meter/${variant}/${width}`;
        const cases = meterCases();
        const expectations = variant === 'grouped' ? cases.grouped : cases.expect;
        const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + growQuery(cases.accounts, '', settings));
        try {
          await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
          await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '${columnWidth}px'`);
          for (const theme of ['relay-light', 'relay-dark', 'high-contrast']) {
            await evaluate(cdp, page.sessionId, `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
            await new Promise((r) => setTimeout(r, 1200));
            const observed = await evaluate(cdp, page.sessionId, 'window.__meters()');
            const grow = await evaluate(cdp, page.sessionId, 'window.__grow()');
            meterChecks(`${at}/${theme}`, observed, expectations, variant === 'grouped');
            if (grow.scrollers.length) failures.push(`${at}/${theme}: a scroll bar inside the widget: ${JSON.stringify(grow.scrollers)}`);
            if (grow.hidden.length) failures.push(`${at}/${theme}: rows ${JSON.stringify(grow.hidden)} are not inside the frame`);
            if (!palettes) continue;
            const tokens = palettes[theme];
            for (const m of observed.filter((x) => x.gauge)) {
              const want = rgb(tokens[TONE_TOKEN[m.tone]] ?? '#000000');
              if (m.fillColour !== want) failures.push(`${at}/${theme}/${m.name}: ${m.tone} fill is ${m.fillColour}, expected ${TONE_TOKEN[m.tone]} ${want}`);
              for (const surface of ['--rh-bg-app', '--rh-bg-surface']) {
                for (const [what, colour, floor] of [['fill', m.fillColour, 3], ['pace pointer', m.pointerColour, 3], ['"left" text', m.headColour, 4.5], ['reset line', m.subColour, 4.5]]) {
                  if (!colour || (what === 'pace pointer' && m.at === null)) continue;
                  const c = ratio(colour, tokens[surface]);
                  if (c < floor) failures.push(`${at}/${theme}/${m.name}: ${what} ${c.toFixed(2)}:1 against ${surface}, below ${floor}:1`);
                }
              }
            }
            if (AXE_SOURCE && theme === 'relay-light') for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/axe: ${v}`);
          }
        } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
      }
    }
    /*
     * Gate 7 (1.4.1, owner ruling E458): the widget is a sidebar SECTION, not a
     * box. The same widget in both of the core's drawings - the opt-in
     * frame "section" (no border, no background, no padding: a heading, then
     * the frame at the full content width) and the bordered block of every core
     * that does not know the field - at 1440 and 375 px, with 4 and 12 accounts:
     *  - the manifest asks for the section frame;
     *  - the widget adds NO container, margin, padding or vertical spacing of its
     *    own (1.4.2 round 2, E465): every row and every bar runs from the frame's
     *    left edge to its right edge. All the padding is the host's: in the
     *    section the SHIPPED core's body inset of 10 px a side (the inset of the
     *    heading and of the menu's group headings, so the rows line up with
     *    them), in the bordered block its own 7 px per side. The harness holds
     *    itself to those numbers; gate 9 pins the alignment they produce;
     *  - nothing scrolls, every row is inside the frame, the reported height is
     *    the content height and the frame takes it (so the rows lose no height
     *    to the change either);
     *  - the pace pointer is kept inside the bar's ends (1.4.1: instead of being
     *    cut by the frame), for a window that has just reset and one about to.
     */
    if (widget.frame !== 'section') failures.push(`frame/manifest: ui.sidebar_widget.frame is ${JSON.stringify(widget.frame)}, expected "section"`);
    const zeros = (a) => a.every((v) => v === 0);
    /* The shipped core's section body inset (Sidebar.css, .sidebar-plugin-widget-body--section), per side. */
    const HOST_BODY_INSET = 10;
    for (const mode of ['section', 'boxed']) {
      for (const [width, columnWidth] of [[1440, 280], [375, 375]]) {
        for (const count of [4, 12]) {
          const at = `frame/${mode}/${width}/${count}`;
          const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + growQuery(growAccounts(count), '', undefined, mode));
          try {
            await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
            await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '${columnWidth}px'`);
            await new Promise((r) => setTimeout(r, 1500));
            const fr = await evaluate(cdp, page.sessionId, 'window.__frame()');
            const gr = await evaluate(cdp, page.sessionId, 'window.__grow()');
            // The harness holds itself to the design: a section has no chrome, the bordered block has its own.
            if (fr.mode !== mode) failures.push(`${at}: the host drew ${fr.mode}`);
            if (mode === 'section') {
              if (!zeros(fr.chrome.border) || !zeros(fr.chrome.padding) || fr.chrome.radius !== 0 || fr.chrome.background !== 'rgba(0, 0, 0, 0)'
                || JSON.stringify(fr.bodyPad) !== JSON.stringify([HOST_BODY_INSET, HOST_BODY_INSET]) || fr.bodyBackground !== 'rgba(0, 0, 0, 0)'
                || fr.inset.left !== HOST_BODY_INSET || fr.inset.right !== HOST_BODY_INSET || Math.abs(fr.frameBox - (fr.content - 2 * HOST_BODY_INSET)) > 0.5) {
                failures.push(`${at}: the section host model is not the shipped core's (no chrome, a transparent body inset ${HOST_BODY_INSET}px a side): ${JSON.stringify([fr.chrome, fr.bodyPad, fr.bodyBackground, fr.inset, fr.frameBox, fr.content])}`);
              }
            } else if (fr.inset.left !== 7 || fr.inset.right !== 7 || Math.abs(fr.frameBox - (fr.content - 14)) > 0.5) {
              failures.push(`${at}: the bordered block host model is not 1px border + 6px padding: ${JSON.stringify([fr.inset, fr.frameBox, fr.content])}`);
            }
            // The widget's own spacing: none at all - the host supplies every pixel of inset.
            if (!zeros(fr.own.padding) || !zeros(fr.own.margin) || !zeros(fr.own.bodyMargin) || !zeros(fr.own.border)
              || fr.own.background !== 'rgba(0, 0, 0, 0)' || fr.own.bodyBackground !== 'rgba(0, 0, 0, 0)') {
              failures.push(`${at}: the widget has a container, a background or spacing of its own (the host insets the frame): ${JSON.stringify(fr.own)}`);
            }
            if (Math.abs(fr.frameWidth - fr.frameBox) > 1) failures.push(`${at}: the frame's viewport is ${fr.frameWidth}px in a ${fr.frameBox}px frame`);
            if (fr.rows.length !== count) failures.push(`${at}: expected ${count} rows, got ${fr.rows.length}`);
            for (const [i, r] of fr.rows.entries()) {
              if (Math.abs(r.left) > 0.5 || Math.abs(r.right - fr.frameWidth) > 0.5) {
                failures.push(`${at}/row ${i}: the row runs ${r.left.toFixed(1)}..${r.right.toFixed(1)} in a ${fr.frameWidth}px frame, not edge to edge`);
              }
              if (r.barLeft === null || Math.abs(r.barLeft) > 0.5 || Math.abs(r.barRight - fr.frameWidth) > 0.5) {
                failures.push(`${at}/row ${i}: the bar runs ${r.barLeft}..${r.barRight} in a ${fr.frameWidth}px frame, not edge to edge`);
              }
            }
            // The rows are exactly what the host leaves them: the sidebar's content column less the section's body inset (2 x 10 px) or less the bordered block's border and padding (14 px).
            const left = fr.content - (mode === 'section' ? 2 * HOST_BODY_INSET : 14);
            if (!fr.rows[0] || Math.abs(fr.rows[0].right - fr.rows[0].left - left) > 0.5) failures.push(`${at}: the rows are ${fr.rows[0] ? fr.rows[0].right - fr.rows[0].left : 'absent'}px wide, expected the ${fr.content}px content column less the host's inset, ${left}px`);
            // Nothing scrolls, nothing hidden, and the frame is exactly the content, as in gate 5.
            const reported = gr.reports.at(-1);
            if (gr.scrollers.length) failures.push(`${at}: a scroll bar inside the widget: ${JSON.stringify(gr.scrollers)}`);
            if (gr.hidden.length) failures.push(`${at}: rows ${JSON.stringify(gr.hidden)} are not inside the ${gr.frame}px frame`);
            if (reported !== Math.ceil(gr.content) || gr.frame !== Math.ceil(gr.content)) {
              failures.push(`${at}: reported ${reported}px, frame ${gr.frame}px, content ${gr.content.toFixed(2)}px`);
            }
            if (reported !== GROW_HEIGHTS.accounts[count]) failures.push(`${at}: reported ${reported}px, expected ${GROW_HEIGHTS.accounts[count]}px`);
            if (AXE_SOURCE && mode === 'section') for (const v of await axeViolations(cdp, page.sessionId)) failures.push(`${at}/axe: ${v}`);
          } finally {
            await evaluate(cdp, page.sessionId, `(() => { try { document.querySelector('iframe').contentWindow.localStorage.clear(); } catch {} })()`).catch(() => {});
            await cdp.send('Target.closeTarget', { targetId: page.targetId });
          }
        }
      }
    }
    // The pace pointer at the two ends of a window stays inside the bar: a window that has just reset and one about to.
    for (const [width, columnWidth] of [[1440, 280], [375, 375]]) {
      const at = `frame/pointer/${width}`;
      const t = Date.now();
      const edgeAccount = (id, label, used, resetIn) => acct({ provider: 'claude-code', sourceProduct: 'claude-code', providerAccountId: id, label, observedAt: iso(t),
        windows: [{ id: 'five_hour', label: '5 hours', unit: 'percent', used, limit: 100, resetsAt: iso(t + resetIn) }] });
      const edge = [edgeAccount('e1', 'Claude · fresh', 0, 5 * 36e5 - 2000), edgeAccount('e2', 'Claude · ending', 90, 2000)];
      const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + growQuery(edge, '', undefined, 'section'));
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
        await evaluate(cdp, page.sessionId, `document.querySelector('.sidebar').style.width = '${columnWidth}px'`);
        await new Promise((r) => setTimeout(r, 1500));
        const fr = await evaluate(cdp, page.sessionId, 'window.__frame()');
        const m = await evaluate(cdp, page.sessionId, 'window.__meters()');
        if (fr.pointers.length !== 2) failures.push(`${at}: expected a pace pointer on both rows, got ${fr.pointers.length}`);
        for (const [i, [left, right, barLeft, barRight]] of fr.pointers.entries()) {
          if (left < -0.01 || right > fr.frameWidth + 0.01) failures.push(`${at}/pointer ${i}: the pace pointer runs ${left.toFixed(1)}..${right.toFixed(1)}, outside the ${fr.frameWidth}px frame`);
          if (left < barLeft - 0.01 || right > barRight + 0.01) failures.push(`${at}/pointer ${i}: the pace pointer runs ${left.toFixed(1)}..${right.toFixed(1)}, outside its bar ${barLeft.toFixed(1)}..${barRight.toFixed(1)}`);
        }
        const byName = Object.fromEntries(m.map((x) => [x.name, x]));
        // Kept inside by at most half its width: it still stands at the end it belongs to.
        if (!(byName['Claude · fresh']?.at < 3) || !(byName['Claude · ending']?.at > 97)) {
          failures.push(`${at}: the pointers are not at the ends of their windows: ${JSON.stringify([byName['Claude · fresh']?.at, byName['Claude · ending']?.at])}`);
        }
      } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
    }
    failures.push(...await canvasChecks({ cdp, pluginOrigin, widget, palettes }));
    failures.push(...await hostEqualChecks({ cdp, pluginOrigin, widget }));
    // An older host ignores `grow`: the frame stays at the declared height and its document scrolls, as in 1.3.0.
    {
      const page = await openPage(cdp, pluginOrigin + '/grow-host.html' + growQuery(growAccounts(5), '&legacy=1'));
      try {
        await new Promise((r) => setTimeout(r, 1500));
        const old = await evaluate(cdp, page.sessionId, 'window.__grow()');
        if (old.rows !== 5 || old.frame !== widget.height || !old.scrollers.some((s) => s.startsWith('html '))) {
          failures.push(`grow/legacy-host: expected 5 rows in the declared ${widget.height}px with the document scrolling, got ${JSON.stringify([old.rows, old.frame, old.scrollers])}`);
        }
      } finally { await cdp.send('Target.closeTarget', { targetId: page.targetId }); }
    }
    for (const [name, accounts] of Object.entries(SCENARIOS)) {
      const query = `?h=${ceiling}&accounts=${encodeURIComponent(JSON.stringify(accounts))}`;
      for (const [where, base] of [['same-origin', pluginOrigin], ['foreign', foreignOrigin]]) {
        const { targetId, sessionId } = await openPage(cdp, base + '/host.html' + query);
        await new Promise((r) => setTimeout(r, 1200));
        const raw = await evaluate(cdp, sessionId, 'window.__raw');
        const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
        const child = (tree.frameTree.childFrames || []).find((f) => f.frame.url.includes('/usage-limits/avatar'));
        const widget = await evaluate(cdp, sessionId, 'window.__widget()');

        if (!child) {
          failures.push(`${name}/${where}: the widget frame never loaded, so this case proves nothing`);
        } else if (where === 'same-origin') {
          if (!widget || widget.rendered === 0) failures.push(`${name}/same-origin: the widget rendered nothing, so this case proves nothing`);
          else {
            if (raw.length === 0) failures.push(`${name}/same-origin: nothing was delivered; the height channel is dead`);
            // E409: with no stored choice every account is drawn, with no "+N more".
            if (name !== 'empty' && (widget.rows !== pools(accounts) || widget.plusMore)) {
              failures.push(`${name}/default: expected all ${pools(accounts)} accounts and no "+N more", got ${widget.rows} rows${widget.plusMore ? ' and "+N more"' : ''}`);
            }
            /*
             * The declared height is derived for the FOLDED widget (the
             * setting's rows); on this fixed-height host unfolded content
             * scrolls inside the frame (gate 5 covers a host that grows it).
             * Fold wherever there is something to fold, then measure.
             */
            let folded = widget;
            if (await evaluate(cdp, sessionId, 'window.__fold()')) {
              await new Promise((r) => setTimeout(r, 600));
              folded = await evaluate(cdp, sessionId, 'window.__widget()');
              await evaluate(cdp, sessionId, `(() => { try { document.querySelector('iframe').contentWindow.localStorage.clear(); } catch {} })()`);
            }
            if (name === 'extreme' && (folded.labels.length !== 3 || new Set(folded.labels).size !== 3)) {
              failures.push('extreme: duplicate same-provider account names are not distinct in rendered rows');
            }
            // 1.4.0 (E445): the head says what is LEFT ("N% left"); a last known value without a bar says "used".
            if ([...widget.quotaFacts, ...folded.quotaFacts].some(fact => !/^(< )?\d+% left$/.test(fact) && !fact.endsWith(' used'))) {
              failures.push(`${name}/compact: numeric quota facts do not distinguish used from left: ${JSON.stringify(widget.quotaFacts)}`);
            }
            foldedHeights[name] = Math.round(folded.intrinsic * 10) / 10;
            if (folded.intrinsic > ceiling) failures.push(`${name}: renders ${folded.intrinsic.toFixed(1)}px folded, over the manifest ceiling ${ceiling}`);
          }
        } else if (raw.length > 0) {
          const types = JSON.stringify([...new Set(raw.map((r) => r.type))]);
          failures.push(`${name}/foreign: a FOREIGN parent was DELIVERED ${raw.length} message(s) ${types} - the widget is not posting to its exact origin`);
        }
        await cdp.send('Target.closeTarget', { targetId });
      }
    }
  } finally { plugin.server.close(); foreign.server.close(); }
  console.log('   measured folded heights (declared ceiling ' + ceiling + 'px): ' + JSON.stringify(foldedHeights));
  return failures;
}

/** Copy public/ to a temp dir and reintroduce a known defect, for the red proof. */
async function mutate(kind) {
  const dir = await mkdtemp(join(tmpdir(), 'usage-gate-mutant-'));
  await cp(DEFAULT_PUBLIC, dir, { recursive: true });
  const edits = {
    // The origin decision lives in resize.mjs (windowEmitter), which is where a
    // one-line edit to a wildcard would go.
    origin: ['resize.mjs', 'origin: win.location.origin,', "origin: '*',"],
    theme: ['ui.mjs', "document.documentElement.style.colorScheme = compact ? (embeddingScheme() ?? 'normal') : themeColorScheme(theme);", 'document.documentElement.style.colorScheme = \"\";'],
    // 1.4.2 (E465): the 1.4.1 canvas (the Theme's scheme, whatever the host's element has), a background on the body,
    // the menu's family dropped, and the link underlined again.
    canvas: ['ui.mjs', "document.documentElement.style.colorScheme = compact ? (embeddingScheme() ?? 'normal') : themeColorScheme(theme);", 'document.documentElement.style.colorScheme = themeColorScheme(theme);'],
    bodyBackground: ['style.css', 'body.compact {\n  background: transparent;', 'body.compact {\n  background: var(--rh-bg-app, Canvas);'],
    menuFont: ['style.css', 'font: 400 14px/1.3 var(--rh-font-body, system-ui, sans-serif);', 'font: 400 14px/1.3 system-ui, sans-serif;'],
    fewerUnderline: ['style.css', '  text-decoration: none;\n  cursor: pointer;\n}\n.compact button.more:hover', '  text-decoration: underline;\n  cursor: pointer;\n}\n.compact button.more:hover'],
    rows: ['view.mjs', 'export const COMPACT_ROWS = 3;', 'export const COMPACT_ROWS = 999;'],
    keyboard: ['ui.mjs', 'watchTheme();', "watchTheme();\nwindow.addEventListener('keydown', e => { if(e.key === 'PageDown') e.preventDefault(); });"],
    // E409: unfolding that still applies the folded cap, and rows keyboard focus cannot reach.
    // 1.4.0: the widget's rows come from quickView, not compactView, so the cap is mutated there.
    unfold: ['view.mjs', 'const rows = foldable && !unfolded ? all.slice(0, settings.sidebarAccounts) : all;', 'const rows = foldable ? all.slice(0, settings.sidebarAccounts) : all;'],
    focus: ['ui.mjs', 'item.tabIndex = 0;', 'item.tabIndex = -1;'],
    // E409 round 2: a widget that starts folded (the round-1 default), and a fold that is not remembered.
    defaultFolded: ['ui.mjs', 'let unfolded = startsUnfolded(readFold());', 'let unfolded = false;'],
    remember: ['ui.mjs', 'const writeFold = (folded) => {', 'const writeFold = (folded) => { return;'],
    // 1.3.1 (E433): measuring the document instead of the content (it never shrinks), and an inner scroll area.
    scrollHeight: ['ui.mjs', 'measure: () => wrapper.getBoundingClientRect().height,', 'measure: () => document.documentElement.scrollHeight,'],
    innerScroll: ['style.css', '.compact .rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px }',
      '.compact .rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; max-height: 150px; overflow-y: auto }'],
    // 1.4.0 (E445): a stale row without its bar (the defect), a bar filled by what is USED,
    // the warn threshold moved, the pointer at the used share instead of the elapsed one,
    // and a group that shows its LEAST tight account.
    staleBar: ['view.mjs', "const BAR_STATES = new Set(['reported', 'stale']);", "const BAR_STATES = new Set(['reported']);"],
    usedDirection: ['ui.mjs', "fill.style.inlineSize = row.meter.fill + '%';", "fill.style.inlineSize = row.bar.percent + '%';"],
    thresholds: ['view.mjs', 'export const LEFT = Object.freeze({ warn: 30, critical: 10 });', 'export const LEFT = Object.freeze({ warn: 20, critical: 10 });'],
    pacePointer: ['view.mjs', 'const at = Math.round(elapsed * 1000) / 10;', 'const at = Math.round((100 - left) * 10) / 10;'],
    grouping: ['view.mjs', 'const byLeft = (a, b) => a.meter.left - b.meter.left;', 'const byLeft = (a, b) => b.meter.left - a.meter.left;'],
    // 1.4.1 (E458): the outer padding of the old container put back, and a pace pointer the frame cuts at the bar's ends.
    padding: ['style.css', '.compact main { display: flow-root; max-width: none; margin: 0; padding: 0 }', '.compact main { display: flow-root; max-width: none; margin: 0; padding: 4px 4px 6px }'],
    // 1.4.2 round 2 (E465): the inset applied by the widget AS WELL as by the shipped core's section body (the round-1 defect), and the
    // provider squeezed to a clipped fragment beside the name instead of shown whole or not at all.
    doubleInset: ['style.css', '.compact main { display: flow-root; max-width: none; margin: 0; padding: 0 }', '.compact main { display: flow-root; max-width: none; margin: 0; padding: 0 10px }'],
    providerFragment: [
      ['style.css', 'flex-wrap: wrap; gap: 0 5px;', 'gap: 0 5px;'],
      ['style.css', '  flex: none;\n  min-width: 0;\n  max-width: 50%;', '  flex-shrink: 20;\n  min-width: 0;\n  max-width: 50%;'],
    ],
    pointerClamp: ['style.css', 'inset-inline-end: clamp(4px, var(--at, 0%), calc(100% - 4px));', 'inset-inline-end: var(--at, 0%);'],
  };
  // One edit, or a list of them when the defect takes several (every anchor must exist).
  for (const [file, from, to] of Array.isArray(edits[kind][0]) ? edits[kind] : [edits[kind]]) {
    const path = join(dir, file);
    const body = await readFile(path, 'utf8');
    if (!body.includes(from)) throw new Error(`red-proof anchor missing in ${file}: ${from}`);
    await writeFile(path, body.replace(from, to), 'utf8');
  }
  return dir;
}

async function main() {
  /*
   * An explicitly named Chrome that does not exist is an ERROR, never a reason
   * to quietly use a different browser: the operator asked for that binary, and
   * silently measuring another one is the same failure shape as skipping.
   */
  const named = typeof args.get('chrome') === 'string' ? String(args.get('chrome')) : process.env.CHROME_PATH;
  let chromePath;
  if (named) {
    if (!existsSync(named)) {
      console.error(`CANNOT RUN: the Chrome you named does not exist: ${named}`);
      console.error('This is a FAILURE to run the gate, not a pass: nothing below was checked.');
      return EXIT.CANNOT_RUN;
    }
    chromePath = named;
  } else {
    chromePath = ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].find((p) => existsSync(p));
  }
  if (!chromePath) {
    console.error('CANNOT RUN: no Chrome found. Pass --chrome=/path/to/chrome or set CHROME_PATH.');
    console.error('This is a FAILURE to run the gate, not a pass: nothing below was checked.');
    return EXIT.CANNOT_RUN;
  }
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  const ceiling = Math.min(240, Math.max(48, Math.round(Number(manifest.ui.sidebar_widget.height))));
  /* What gate 5's host reads from the manifest: the declared height and the `grow` opt-in, exactly as declared. */
  const widget = { height: ceiling, grow: manifest.ui.sidebar_widget.grow, frame: manifest.ui.sidebar_widget.frame };
  if (typeof args.get('axe') === 'string') {
    const axePath = String(args.get('axe'));
    if (!existsSync(axePath)) {
      console.error(`CANNOT RUN: the axe-core build you named does not exist: ${axePath}`);
      return EXIT.CANNOT_RUN;
    }
    AXE_SOURCE = await readFile(axePath, 'utf8');
  }
  console.log(`chrome: ${chromePath}\nmanifest ceiling: ${ceiling}px\nmanifest grow: ${JSON.stringify(widget.grow)}\nmanifest frame: ${JSON.stringify(widget.frame)}`);
  console.log(AXE_SOURCE ? `axe: ${String(args.get('axe'))}\n`
    : 'axe gate NOT RUN: pass --axe=/path/to/axe-core/axe.min.js (this repository has no dependencies)\n');

  const runs = [{ label: 'candidate', dir: String(args.get('public') || DEFAULT_PUBLIC), expectPass: true }];
  if (args.get('red-proof')) {
    runs.push({ label: "red proof - resize.mjs origin: '*'", dir: await mutate('origin'), expectPass: false });
    runs.push({ label: 'red proof - host canvas scheme omitted', dir: await mutate('theme'), expectPass: false });
    runs.push({ label: 'red proof - COMPACT_ROWS 999', dir: await mutate('rows'), expectPass: false });
    runs.push({ label: 'red proof - unfolded still capped', dir: await mutate('unfold'), expectPass: false });
    runs.push({ label: 'red proof - rows not focusable', dir: await mutate('focus'), expectPass: false });
    runs.push({ label: 'red proof - starts folded', dir: await mutate('defaultFolded'), expectPass: false });
    runs.push({ label: 'red proof - fold not remembered', dir: await mutate('remember'), expectPass: false });
    runs.push({ label: 'red proof - manifest without grow', dir: DEFAULT_PUBLIC, widget: { ...widget, grow: undefined }, expectPass: false });
    runs.push({ label: 'red proof - reports documentElement.scrollHeight', dir: await mutate('scrollHeight'), expectPass: false });
    runs.push({ label: 'red proof - inner scroll area', dir: await mutate('innerScroll'), expectPass: false });
    runs.push({ label: 'red proof - meter: stale row without its bar', dir: await mutate('staleBar'), expectPass: false });
    runs.push({ label: 'red proof - meter: bar filled by what is used', dir: await mutate('usedDirection'), expectPass: false });
    runs.push({ label: 'red proof - meter: warn threshold at 20% left', dir: await mutate('thresholds'), expectPass: false });
    runs.push({ label: 'red proof - meter: pointer at the used share', dir: await mutate('pacePointer'), expectPass: false });
    runs.push({ label: 'red proof - meter: group shows its least tight account', dir: await mutate('grouping'), expectPass: false });
    runs.push({ label: 'red proof - frame: outer padding re-added', dir: await mutate('padding'), expectPass: false });
    runs.push({ label: 'red proof - frame: pace pointer cut by the frame', dir: await mutate('pointerClamp'), expectPass: false });
    runs.push({ label: 'red proof - frame: manifest without frame', dir: DEFAULT_PUBLIC, widget: { ...widget, frame: undefined }, expectPass: false });
    runs.push({ label: 'red proof - canvas: the Theme\'s scheme on the document (opaque iframe backdrop)', dir: await mutate('canvas'), expectPass: false });
    runs.push({ label: 'red proof - canvas: body background re-added', dir: await mutate('bodyBackground'), expectPass: false });
    runs.push({ label: 'red proof - canvas: the menu font family dropped', dir: await mutate('menuFont'), expectPass: false });
    runs.push({ label: 'red proof - canvas: "Show fewer" underlined', dir: await mutate('fewerUnderline'), expectPass: false });
    runs.push({ label: 'red proof - shipped core: the inset applied twice (widget and host)', dir: await mutate('doubleInset'), expectPass: false });
    runs.push({ label: 'red proof - shipped core: provider squeezed to a fragment', dir: await mutate('providerFragment'), expectPass: false });
  }
  if (typeof args.get('only') === 'string') {
    // Run a subset by label substring, e.g. --only=grow (the candidate always runs).
    const keep = String(args.get('only'));
    for (let i = runs.length - 1; i > 0; i -= 1) if (!runs[i].label.includes(keep)) runs.splice(i, 1);
  }

  if (args.get('keyboard-red-proof')) {
    runs.push({ label: 'red proof - PageDown blocked', dir: await mutate('keyboard'), expectPass: false });
  }

  const chrome = await launchChrome(chromePath);
  let worst = EXIT.PASS;
  try {
    for (const run of runs) {
      const failures = await gate(run.dir, { cdp: chrome.cdp, ceiling, widget: run.widget ?? widget });
      const passed = failures.length === 0;
      console.log(`== ${run.label} ==  ${passed ? 'GATES PASS' : failures.length + ' GATE FAILURE(S)'}`);
      for (const f of failures) console.log('   FAIL ' + f);
      if (run.expectPass !== passed) {
        if (run.expectPass) worst = EXIT.GATE_FAILED;
        else { console.log('   FAIL this mutation was supposed to redden a gate and did not'); worst = EXIT.GATE_FAILED; }
      }
      console.log('');
    }
  } finally {
    chrome.ws.close(); chrome.child.kill();
    await rm(chrome.profile, { recursive: true, force: true }).catch(() => {});
  }
  console.log(worst === EXIT.PASS ? 'BROWSER GATES PASS' : 'BROWSER GATES FAILED');
  return worst;
}

let code;
try { code = await main(); }
catch (error) { console.error('SETUP ERROR: ' + (error?.stack || error)); code = EXIT.SETUP; }
process.exit(code);
