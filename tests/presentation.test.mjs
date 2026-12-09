/**
 * Gates on the SHIPPED assets. These check the two properties the browser
 * evidence cannot re-prove on every run: that no colour bypasses the host's
 * published theme tokens, and that the widget has no heading to duplicate.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PAGE_ONLY_IDS } from '../public/view.mjs';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const css = read('style.css');
/* Comments may DISCUSS a rule; only real declarations are evidence. */
const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, '');
const html = read('index.html');

/** Remove `var(...)` groups, including their fallbacks, paren-balanced. */
function stripVar(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith('var(', i)) {
      let depth = 0;
      let j = i + 3;
      for (; j < text.length; j += 1) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')') { depth -= 1; if (depth === 0) break; }
      }
      i = j;
      continue;
    }
    out += text[i];
  }
  return out;
}

/* A colour NAME must not be part of a hyphenated identifier: `white-space`
   is not a colour, `white` is. */
const COLOUR_LITERAL =
  /#[0-9a-f]{3,8}(?![\w-])|(?<![\w-])rgba?\(|(?<![\w-])hsla?\(|(?<![\w-])(white|black|red|green|blue|gray|grey|silver|navy|teal|aqua|lime|maroon|olive|purple|fuchsia|yellow|orange)(?![\w-])/i;

test('no colour bypasses the host theme tokens', () => {
  const residue = stripVar(cssRules);
  const offenders = residue.split(/[;{}]/).map((d) => d.trim()).filter((d) => COLOUR_LITERAL.test(d));
  assert.deepEqual(offenders, [], 'colour literals outside a --rh- token fallback: ' + JSON.stringify(offenders));
  assert.ok(css.includes('var(--rh-text-primary'), 'the stylesheet must read the published text token');
  assert.ok(css.includes('var(--rh-bg-app'), 'the stylesheet must read the published surface token');
});

test('the stylesheet never keys off the operating system colour scheme', () => {
  assert.ok(!cssRules.includes('prefers-color-scheme'),
    'prefers-color-scheme decides light/dark from the OS, not from the host Theme');
});

test('the host theme stylesheet is linked, and before this plugin stylesheet', () => {
  const theme = html.indexOf('id="rh-theme"');
  const own = html.indexOf('href="./style.css"');
  assert.ok(theme >= 0, 'index.html must link the host theme stylesheet');
  assert.match(html.slice(theme, theme + 200), /plugins\/theme\.css/);
  assert.ok(own >= 0 && theme < own, 'the host Theme must load before this plugin overrides anything');
});

test('every heading lives in a block the sidebar widget removes', () => {
  let stripped = html;
  for (const id of PAGE_ONLY_IDS) {
    const block = new RegExp('<([a-z]+)[^>]*id="' + id + '"[^>]*>[\\s\\S]*?</\\1>', 'i');
    assert.match(stripped, block, 'index.html is missing the page-only block: ' + id);
    stripped = stripped.replace(block, '');
  }
  assert.doesNotMatch(stripped, /<h[1-6][\s>]/i,
    'a heading outside the page-only blocks would duplicate the sidebar section label');
});

/**
 * The host clamps ui.sidebar_widget.height to 48..240 (PluginSidebarWidget.tsx);
 * with `grow` (1.3.1) it is still the height the frame starts at and returns
 * to on reload, and the ceiling on a host older than that field. A declared
 * value outside that range is silently replaced, so the manifest would be
 * stating a height the sidebar does not use.
 */
test('the declared sidebar height is one the host will actually honour', () => {
  const declared = manifest.ui.sidebar_widget.height;
  assert.equal(typeof declared, 'number');
  assert.equal(declared, Math.min(240, Math.max(48, Math.round(declared))),
    'the host would clamp this value to something else: ' + declared);
});

/**
 * The declaration block for an EXACT selector list, or null.
 *
 * Anchored on a rule boundary on purpose. A plain indexOf for
 * `.compact .fact b {` also matches inside `.compact .fact em, .compact .fact b {`
 * and returns the wrong block - which is how the alignment gate below first
 * passed a mutant that reintroduced the defect it names.
 */
function ruleBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp('(?:^|\\})\\s*' + escaped + '\\s*\\{([^}]*)\\}').exec(css);
  return match ? match[1] : null;
}

/**
 * The height derivation rests entirely on one line per row. A `nowrap` lost to
 * an edit reddens NOTHING behavioural - it was measured at 1000px in a browser
 * while the whole suite stayed green - so the declaration is gated here and the
 * rendered height is gated against the manifest ceiling in the sidebar drill.
 */
test('the compact rows are still declared single-line', () => {
  for (const selector of ['.compact .fact em, .compact .fact b', '.compact .who b']) {
    const block = ruleBlock(cssRules, selector);
    assert.ok(block, 'style.css no longer has a rule for: ' + selector);
    assert.match(block, /white-space:\s*nowrap/,
      selector + ' must stay single-line, or the declared sidebar height stops being derivable');
  }
});

/**
 * A quota value that is too wide must be clipped INSIDE its own box so the
 * ellipsis fires. `justify-self: end` breaks that: the box is sized to its
 * content and its end edge pinned right, so the overflow runs to the start edge
 * where `text-overflow` never acts and 4613px of a real number disappears with
 * no mark. `text-align: end` over a STRETCHED box was measured to be fine, not
 * broken; it is refused here only to hold this line to the one configuration
 * the truncation and height evidence was gathered against, so a future edit has
 * to re-measure rather than swap one plausible spelling for another.
 */
test('the quota value is never aligned so that it clips without a mark', () => {
  const block = ruleBlock(cssRules, '.compact .fact b');
  assert.ok(block, 'style.css no longer has a rule for the quota value');
  assert.doesNotMatch(block, /justify-self:\s*end/);
  assert.doesNotMatch(block, /text-align:\s*(end|right)/);
  const shared = ruleBlock(cssRules, '.compact .fact em, .compact .fact b');
  assert.match(shared, /text-overflow:\s*ellipsis/, 'the truncation mark must stay declared');
});
