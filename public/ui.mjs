import { connect, presentAccounts, PROVIDERS } from './model.mjs';
import { budgetsSummary, rollupView, tokens, duration } from './overview.mjs';
import {
  ABSENT, BADGE, EMPTY, FOLD_STORAGE, PAGE_ONLY_IDS, PROVIDER_NOTES, UNAVAILABLE,
  accountState, connectionText, coverageText, format, hostTheme, quickView, sourceRows, startsUnfolded, themeHref, themeColorScheme, windowRow,
} from './view.mjs';
import { windowEmitter } from './resize.mjs';

const compact = location.pathname.replace(/\/$/, '').endsWith('/avatar');
document.body.classList.toggle('compact', compact);
/*
 * UI-03. The host already labels this block "USAGE LIMITS" in the sidebar
 * (Sidebar.tsx renders .sidebar-plugin-widget-label), so the widget carries no
 * heading of its own. The page-only blocks are REMOVED rather than hidden:
 * a visually hidden heading is still a heading in the accessibility tree.
 */
if (compact) for (const id of PAGE_ONLY_IDS) document.getElementById(id)?.remove();

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const time = (value) => new Date(value).toLocaleString();

/* ---------------------------------------------------------------- UI-01 --
 * Follow the host's Theme instead of the operating system's preference.
 * The host publishes its semantic tokens at `<mount>/plugins/theme.css` and
 * writes the active Theme name on its own document element (theme.ts). We read
 * that name when the embedding document is reachable and ask for that Theme;
 * otherwise the route's deployment default applies. Nothing here hard-codes a
 * light or a dark palette — see style.css.
 */
const readParentTheme = () => {
  const parent = window.parent;
  if (parent === window) return null;
  return parent.document.documentElement.getAttribute('data-theme');
};

/* The colour scheme the host gave the iframe element this page is embedded in, or null when it cannot be read. */
function embeddingScheme() {
  try {
    const element = window.frameElement;
    const value = element?.ownerDocument?.defaultView?.getComputedStyle(element).colorScheme;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

function applyTheme() {
  const link = document.getElementById('rh-theme');
  if (!link) return;
  const theme = hostTheme(readParentTheme);
  /*
   * Transparent iframe canvases still obey color-scheme. Chromium paints an
   * OPAQUE backdrop behind an iframe document whenever that document's scheme
   * differs from the embedding iframe ELEMENT's. A host that declares no scheme
   * of its own (every core so far) leaves the element at `normal`, so a document
   * that asked for the Theme's `dark` got a dark panel over the sidebar (E465).
   * The sidebar widget therefore takes the element's own computed scheme - equal
   * by construction, so no backdrop is painted whatever the host declares, now
   * or later - and `normal` when the host cannot be read. The full page paints
   * its own opaque surface, so it follows the Theme as before.
   */
  document.documentElement.style.colorScheme = compact ? (embeddingScheme() ?? 'normal') : themeColorScheme(theme);
  const href = themeHref(location.pathname, theme);
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}

function watchTheme() {
  applyTheme();
  try {
    const parent = window.parent;
    if (parent === window) return;
    new MutationObserver(applyTheme)
      .observe(parent.document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  } catch {
    /* Cross-origin parent: the deployment default stays in force. */
  }
}

/* ------------------------------------------------------------- fold ------
 * 1.3.0 (E409). Unfolded (the default) the widget draws every account, and
 * "Show fewer" folds it; folded it draws the sidebar-accounts setting's rows
 * and its "+N more" line is a button that unfolds it again. Folding is this
 * viewer's own convenience, remembered in this browser only; storage may be
 * unavailable, and then the widget simply starts unfolded.
 */
const readFold = () => { try { return localStorage.getItem(FOLD_STORAGE.key); } catch { return null; } };
const writeFold = (folded) => {
  try { if (folded) localStorage.setItem(FOLD_STORAGE.key, FOLD_STORAGE.folded); else localStorage.removeItem(FOLD_STORAGE.key); } catch { /* not remembered */ }
};
let unfolded = startsUnfolded(readFold());
let last = { frame: null, offline: true };
let drawn = null;
let budgetsWorkspace = null;

/* Which control has focus, by identity, so a redraw can put it back. */
const focusKey = (node) => node?.dataset?.account ? 'row:' + node.dataset.account
  : node?.classList?.contains('more') && node.tagName === 'BUTTON' ? 'toggle' : null;

function renderCompact(frame, offline) {
  last = { frame, offline };
  const view = quickView(frame, offline, Date.now(), unfolded);
  document.body.dataset.link = view.link;
  /*
   * Redraw only when something changed. The bridge re-publishes every second;
   * rebuilding identical rows would drop keyboard focus and a hover title
   * under the pointer each time.
   */
  const signature = JSON.stringify(view);
  if (signature === drawn) return;
  drawn = signature;
  const root = document.getElementById('accounts');
  const focused = focusKey(root.contains(document.activeElement) ? document.activeElement : null);
  root.replaceChildren();
  if (view.empty) {
    const line = el('p', view.empty.text, 'empty');
    line.dataset.state = view.empty.kind === 'offline' ? 'offline' : 'empty';
    line.title = view.empty.text;
    root.append(line);
    return;
  }
  const list = el('ul', undefined, 'rows');
  list.id = 'quick-rows';
  for (const row of view.rows) {
    /*
     * 1.4.0 (E445), three lines per row, modelled on the idea of the old
     * sidebar usage card:
     *   name ............................ [state word] N% left
     *   [=========== bar: what is LEFT ===========      ]
     *               ^ pace pointer: share of the window gone
     *   window · resets in 2d 4h ................ under pace
     * The bar and pointer repeat what the text says, so they are hidden from
     * assistive technology; the row's accessible name says it in words.
     */
    const item = el('li', undefined, 'row');
    item.dataset.state = row.state;
    item.dataset.account = row.key;
    if (row.conflict) item.dataset.conflict = 'true';
    if (row.group) item.dataset.group = String(row.group.count);
    if (row.meter) {
      item.dataset.tone = row.meter.tone;
      if (row.meter.stale) item.dataset.stale = 'true';
      if (row.meter.pace?.state) item.dataset.pace = row.meter.pace.state;
    }
    /*
     * The full name, whatever the row has room to show: the title for hover,
     * and a focusable row whose accessible name carries it for the keyboard.
     * While focused the name also wraps instead of ellipsising (style.css).
     */
    item.tabIndex = 0;
    item.title = row.name;
    item.setAttribute('aria-label', `${row.name}: ${row.description}`);
    const who = el('span', undefined, 'who');
    who.append(el('b', row.label));
    /* A provider row names its tightest account where an account row names its provider. */
    who.append(el('em', row.group ? (row.group.tightest ?? '') : row.providerLabel));
    /* One line per row is the height contract, so the sources live in the title. */
    who.title = row.name;
    item.append(who);
    if (row.badgeText) {
      const badge = el('span', undefined, 'badge');
      if (row.badgeDescription) {
        const visible = el('span', row.badgeText);
        visible.setAttribute('aria-hidden', 'true');
        badge.append(visible, el('span', row.badgeDescription, 'badge-description'));
        badge.title = row.badgeDescription;
      } else badge.textContent = row.badgeText;
      item.append(badge);
    }
    if (row.headText) item.append(el('b', row.headText, 'q'));
    if (row.meter) {
      const gauge = el('span', undefined, 'gauge');
      gauge.setAttribute('aria-hidden', 'true');
      const bar = el('span', undefined, 'bar');
      const fill = el('i');
      fill.style.inlineSize = row.meter.fill + '%';
      bar.append(fill);
      gauge.append(bar);
      if (row.meter.pace) {
        /*
         * The share of the window elapsed, measured from the bar's EMPTY end
         * (the right), the end usage eats into: the pointer walks left as time
         * runs out, draining with the bar. While the fill reaches past it, more
         * of the quota is left than of the window (under pace).
         */
        const pointer = el('b', undefined, 'pointer');
        pointer.style.setProperty('--at', row.meter.pace.at + '%');
        gauge.append(pointer);
      }
      item.append(gauge);
    }
    const fact = el('span', undefined, 'fact');
    fact.append(el('em', row.subText, 'w'));
    if (row.subValue) fact.append(el('b', row.subValue, row.meter ? 'pace' : 'q'));
    fact.title = row.subValue ? `${row.subText} · ${row.subValue}` : row.subText;
    item.append(fact);
    list.append(item);
  }
  root.append(list);
  if (view.toggle) {
    const toggle = el('button', view.toggle.text, 'more');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(view.toggle.expanded));
    toggle.setAttribute('aria-controls', list.id);
    toggle.title = view.toggle.expanded ? 'Show the first accounts only' : 'Show every account';
    toggle.addEventListener('click', () => {
      unfolded = !unfolded;
      writeFold(!unfolded);
      render(last.frame, last.offline);
    });
    root.append(toggle);
  }
  if (view.note) {
    const more = el('p', view.note, 'more');
    more.title = view.note;
    root.append(more);
  }
  const again = focused === 'toggle' ? root.querySelector('button.more')
    : focused ? [...root.querySelectorAll('.row')].find((n) => 'row:' + n.dataset.account === focused) : null;
  again?.focus({ preventScroll: false });
}

function renderFull(frame, offline) {
  document.body.dataset.link = offline ? 'offline' : 'connected';
  document.getElementById('connection').textContent = connectionText(frame, offline);
  const root = document.getElementById('accounts');
  root.replaceChildren();
  const accounts = offline ? [] : presentAccounts(frame);
  if (budgetsWorkspace && !offline) {
    const candidates = (frame?.quotas?.accounts ?? []).filter((a) => a.status !== 'removed').map((a) => ({
      connectorId: a.connectorId,
      label: a.label,
      provider: a.provider,
      providerAccountId: a.providerAccountId,
      windows: a.windows,
    }));
    budgetsWorkspace.updateBridgeCandidates(candidates);
  }
  if (!accounts.length) {
    const line = el('p', offline ? EMPTY.offline : EMPTY.none, 'empty');
    line.dataset.state = offline ? 'offline' : 'empty';
    root.append(line);
  }
  for (const provider of [...new Set(accounts.map((a) => a.provider))]) {
    const section = el('section');
    section.append(el('h2', PROVIDERS[provider] ?? provider));
    for (const account of accounts.filter((a) => a.provider === provider)) {
      const state = accountState(account, offline);
      const card = el('article');
      card.dataset.account = account.key;
      card.dataset.state = state;
      card.append(el('h3', account.displayLabel ?? account.label));
      const sources = sourceRows(account);
      card.append(el('small', `${account.providerAccountId} · ${sources.length} ${sources.length === 1 ? 'source' : 'sources'}`));
      /*
       * One entry per provider account: every runtime reporting it is named
       * here, by product and ordinal, so a pooled entry never hides where its
       * values came from. No control here changes a source.
       */
      const list = el('ul', undefined, 'sources');
      list.setAttribute('aria-label', `Sources for ${account.displayLabel ?? account.label}`);
      for (const s of sources) {
        const line = el('li', `${s.text} · observed ${time(s.observedAt)}`);
        line.dataset.state = s.state;
        if (s.primary) line.dataset.primary = 'true';
        line.title = s.title;
        list.append(line);
      }
      card.append(list);
      card.append(el('p', BADGE[state], 'state'));
      if (account.errorCode) {
        card.append(el('p', 'Last refresh failed; values retain their original observation time.', 'notice'));
      }
      if (!account.windows.length) card.append(el('p', ABSENT[state], 'notice'));
      if (state === 'unsupported') {
        const why = el('p', UNAVAILABLE, 'notice unavailable');
        why.dataset.unavailable = 'quota';
        card.append(why);
        if (PROVIDER_NOTES[account.provider]) card.append(el('p', PROVIDER_NOTES[account.provider], 'notice'));
      }
      for (const w of account.windows) {
        const view = windowRow(account, w, offline);
        const row = el('div', undefined, 'window');
        row.dataset.state = view.state;
        row.append(el('strong', w.label));
        row.append(el('span', view.fact));
        if (view.bar) {
          const bar = el('progress');
          bar.max = w.limit;
          bar.value = Math.min(w.used, w.limit);
          bar.setAttribute('aria-label', `${PROVIDERS[provider] ?? provider} · ${account.displayLabel ?? account.label} · ${w.label}: ${view.bar.stale ? 'last known ' : ''}${format(w.used)} of ${format(w.limit)} ${w.unit} used`);
          row.append(bar);
        }
        if (view.conflict) row.append(el('p', view.conflict.text, 'disagree'));
        row.append(el('small', w.resetsAt
          ? `${view.resetLabel} ${time(w.resetsAt)}`
          : 'Reset time not reported'));
        card.append(row);
      }
      card.append(el('small', `${account.status === 'reported' ? 'Quota observed' : 'Account status observed'} ${time(account.observedAt)}`));
      if (account.checkedAt) card.append(el('small', `Last quota attempt ${time(account.checkedAt)}`));
      section.append(card);
    }
    root.append(section);
  }
  document.getElementById('coverage').textContent = coverageText(frame, accounts);
  renderRollups(offline ? undefined : frame);
}

/* ----------------------------------------------------------- overview ----
 * 1.8.0 (telemetry design v3 section 3.4 item 5): the Overview tab adds the
 * Active Budgets strip and the Session and model usage rollups under the
 * account quotas. overview.mjs decides every word and number; a rollup that
 * RelayHall did not send is said in a sentence, never drawn as zero.
 */
let drawnRollups = null;
function renderRollups(frame) {
  const root = document.getElementById('rollups');
  if (!root) return;
  const view = frame ? rollupView(frame) : { state: 'absent', text: EMPTY.offline };
  const signature = JSON.stringify(view);
  if (signature === drawnRollups) return;
  drawnRollups = signature;
  root.replaceChildren();
  root.dataset.state = view.state;
  if (view.state !== 'ok') { root.append(el('p', view.text, 'empty')); return; }
  root.append(el('p', `Last ${view.windowDays} days${view.observedAt ? ' · observed ' + time(view.observedAt) : ''}`, 'rollup-window'));
  const totals = el('dl', undefined, 'rollup-totals');
  for (const [label, value] of view.totals) totals.append(el('dt', label), el('dd', value));
  root.append(totals);
  if (view.unknownConvention) root.append(el('p', view.unknownConvention, 'notice'));
  const table = (caption, head, rows, more) => {
    const t = el('table', undefined, 'rollup-table');
    t.append(el('caption', caption));
    const hr = el('tr');
    for (const h of head) { const th = el('th', h); th.scope = 'col'; hr.append(th); }
    const thead = el('thead'); thead.append(hr); t.append(thead);
    const body = el('tbody');
    for (const r of rows) { const tr = el('tr'); for (const c of r) tr.append(el('td', c)); body.append(tr); }
    t.append(body);
    root.append(t);
    if (more) root.append(el('p', `+${more} more not shown`, 'more'));
  };
  if (view.products.length) {
    table('By product', ['Product', 'Models', 'Reasoning efforts', 'Events', 'All tokens', 'Duration'],
      view.products.map((p) => [p.label, p.models.join(', ') || 'not stated', p.efforts.join(', ') || 'not stated',
        tokens(p.events), tokens(p.allTokens), duration(p.durationMs)]), view.productsMore);
  } else root.append(el('p', 'No sessions reported in this window.', 'empty'));
  if (view.models.length) {
    table('Selected models', ['Model', 'Events', 'All tokens'],
      view.models.map((m) => [m.label, tokens(m.events), tokens(m.allTokens)]), view.modelsMore);
  }
  if (view.efforts.length) root.append(el('p', 'Reasoning efforts: ' + view.efforts.join(' · '), 'rollup-line'));
  root.append(el('p', view.cost.length ? 'Cost: ' + view.cost.join(' · ') : 'Cost: none reported.', 'rollup-line'));
  if (view.truncated) root.append(el('p', 'More usage rows exist than RelayHall sent; the breakdown is bounded.', 'notice'));
  for (const line of view.health) root.append(el('p', line, 'notice'));
}

/*
 * The Active Budgets strip reads this plugin's own GET /api/budgets (the same
 * route the Budgets tab reads). A failed read says so; it never shows a count.
 */
let budgetsAnswer;
function renderBudgetsSummary() {
  const line = document.getElementById('budgets-summary');
  if (line) line.textContent = budgetsSummary(budgetsAnswer);
}
function startBudgetsSummary() {
  if (compact || !document.getElementById('budgets-summary')) return;
  const base = resolvePluginBase(location.pathname);
  const read = () => fetch(`${base}/api/budgets`, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((answer) => { budgetsAnswer = answer; renderBudgetsSummary(); });
  renderBudgetsSummary();
  read();
  setInterval(read, 60_000);
}

function resolvePluginBase(pathname) {
  const marker = '/plugins/usage-limits';
  const index = pathname.indexOf(marker);
  return index >= 0 ? pathname.slice(0, index + marker.length) : '';
}

function initFullPageTabs() {
  if (compact) return;
  const tabQuotas = document.getElementById('tab-quotas');
  const tabBudgets = document.getElementById('tab-budgets');
  const budgetsSec = document.getElementById('page-budgets');
  const accountsDiv = document.getElementById('accounts');
  const coverageP = document.getElementById('coverage');
  const setupSec = document.getElementById('page-setup');
  const overviewSec = document.getElementById('page-overview');
  if (!tabQuotas || !tabBudgets || !budgetsSec) return;

  const setActive = (which) => {
    const showBudgets = which === 'budgets';
    tabQuotas.setAttribute('aria-pressed', String(!showBudgets));
    tabBudgets.setAttribute('aria-pressed', String(showBudgets));
    budgetsSec.hidden = !showBudgets;
    if (accountsDiv) accountsDiv.hidden = showBudgets;
    if (coverageP) coverageP.hidden = showBudgets;
    if (setupSec) setupSec.hidden = showBudgets;
    if (overviewSec) overviewSec.hidden = showBudgets;
  };

  tabQuotas.addEventListener('click', () => setActive('quotas'));
  tabBudgets.addEventListener('click', () => setActive('budgets'));

  const params = new URLSearchParams(location.search);
  const initialConnectorId = params.get('connectorId');
  const wantsBudgets =
    location.pathname.replace(/\/$/, '').endsWith('/budgets') ||
    params.get('tab') === 'budgets' ||
    Boolean(initialConnectorId);
  if (wantsBudgets) setActive('budgets');

  const base = resolvePluginBase(location.pathname);
  import(`${base || '.'}/budgets/frontend/budgetsEditor.js`)
    .then(({ mountBudgetsWorkspace }) => {
      budgetsWorkspace = mountBudgetsWorkspace(budgetsSec, {
        initialConnectorId,
      });
    })
    .catch(() => {
      /* Static preview without compiled backend modules leaves Quotas view intact. */
    });
}

/* ------------------------------------------------------------- height ----
 * Report our intrinsic height so the host can size the frame to the content
 * instead of to the manifest's fallback. 1.3.1 (E433, E438(1)): the manifest
 * declares `ui.sidebar_widget.grow: true`, so a host that knows the field sizes
 * the frame to this height up to its own ceiling (1600 px) and the open quick
 * view needs no scroll bar of its own; the sidebar column scrolls instead. A
 * host older than the field keeps the declared height as the ceiling, which is
 * the 1.3.0 behaviour, so this is still an improvement and never a dependency.
 *
 * The CONTENT is measured, not the document: documentElement.scrollHeight never
 * reports less than the frame's current height, so a widget that measured it
 * could grow but never shrink back when the viewer folds the block.
 */
function startHeightReports() {
  if (!compact) return () => {};
  const parent = window.parent;
  if (parent === window) return () => {};
  const wrapper = document.querySelector('main');
  if (!wrapper || typeof ResizeObserver !== 'function') return () => {};
  /*
   * The target origin is chosen inside windowEmitter, from the window passed
   * here — see resize.mjs. Keeping that decision out of this file means a unit
   * test can observe the value production derives instead of one a test rig
   * supplied, and the browser gate in tests/browser-gates.mjs proves it end to
   * end against a foreign framer.
   */
  const emitter = windowEmitter(window, {
    /*
     * The content wrapper's border box: its own height plus its padding, and
     * nothing that depends on the frame we have been given. `main` has no
     * declared height, so this is intrinsic.
     */
    measure: () => wrapper.getBoundingClientRect().height,
  });
  requestHeight = () => emitter.request();
  const observer = new ResizeObserver(requestHeight);
  observer.observe(wrapper, { box: 'border-box' });
  requestHeight();
  /*
   * Open the gate only once the document has loaded, so our first message is
   * strictly later than the fallback height the host applies at load. The
   * emission itself is deferred through requestAnimationFrame, which puts it
   * after the parent's synchronous iframe-load handling as well; the load-reset
   * drill is what proves that ordering rather than assuming it.
   */
  if (document.readyState === 'complete') emitter.release();
  else window.addEventListener('load', () => emitter.release(), { once: true });
  /* A late webfont re-wraps nothing here, but it does change line boxes. */
  document.fonts?.ready?.then(requestHeight, () => {});
  return () => {
    observer.disconnect();
    requestHeight = () => {};
  };
}

let requestHeight = () => {};

const render = (frame, offline) => {
  (compact ? renderCompact : renderFull)(frame, offline);
  requestHeight();
};

watchTheme();
initFullPageTabs();
startBudgetsSummary();
let stopHeight = startHeightReports();
let stop = connect(window, render);
window.addEventListener('pagehide', () => { stop(); stop = () => {}; stopHeight(); stopHeight = () => {}; });
window.addEventListener('pageshow', (e) => { if (e.persisted) { stopHeight = startHeightReports(); stop = connect(window, render); } });
