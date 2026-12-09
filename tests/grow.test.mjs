/**
 * The open quick view has no scroll area of its own (1.3.1).
 *
 * With the block open the widget lists every account (1.3.0), and from 1.3.1
 * the host sizes the frame to that whole list instead of clamping it to the
 * declared height: the manifest opts in with `ui.sidebar_widget.grow: true`,
 * the widget reports the height of its CONTENT, and the sidebar column
 * scrolls as a whole when it has to. These are the static halves of that
 * claim; the rendered half (no element with a scroll bar at 4, 5 and 12
 * accounts, every row visible, the reported heights, the fold shrinking the
 * frame back) is gate 5 in tests/browser-gates.mjs, against a host harness
 * that honours `grow` as the core does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const ui = readFileSync(new URL('../public/ui.mjs', import.meta.url), 'utf8');

test('the sidebar widget opts in to grow with exactly the boolean true', () => {
  const widget = manifest.ui.sidebar_widget;
  // The host refuses any non-boolean, and only an exact `true` reaches the dashboard.
  assert.equal(widget.grow, true, 'ui.sidebar_widget.grow must be the boolean true');
  assert.deepEqual(Object.keys(widget).sort(), ['frame', 'grow', 'height', 'path']);
  assert.equal(widget.path, '/avatar');
});

test('the sidebar widget opts in to the section frame with exactly the string "section" (1.4.1, E458)', () => {
  /*
   * `ui.sidebar_widget.frame` is the core's opt-in for drawing this widget as a
   * sidebar section (a folding heading, then the frame at the full content
   * width) instead of its bordered block. The core accepts exactly "section";
   * any other value, type or absence keeps the bordered block, so a misspelling
   * would silently keep the box the owner asked to lose.
   */
  assert.equal(manifest.ui.sidebar_widget.frame, 'section');
});

test('the compact page has no container and no outer spacing at all (1.4.1, E458; 1.4.2 round 2, E465)', () => {
  /*
   * The padding around the rows is the host's: the section frame adds the
   * sidebar's own spacing, and a core without the frame field still draws its
   * block (with its padding) around the iframe. A second layer here would take
   * back the width the owner asked for. 1.4.2 round 2 (E465): the shipped core
   * insets the section body by the 10 px of the heading and of the menu's group
   * headings, so the rows begin at 0 inside the frame and line up with them;
   * the widget adds none of it. Gated as rendered by browser gates 7 and 9.
   */
  const main = /(?:^|\})\s*\.compact main\s*\{([^}]*)\}/m.exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
  assert.ok(main, 'style.css no longer has a .compact main rule');
  assert.match(main[1], /padding:\s*0\s*(;|$)/, '.compact main has no padding: the host insets the frame');
  assert.match(main[1], /margin:\s*0\s*;/);
  // Without padding the last child's margin would collapse through the wrapper the height is measured from.
  assert.match(main[1], /display:\s*flow-root/, '.compact main must contain its children margins');
  assert.doesNotMatch(main[1], /border|background|box-shadow|border-radius/, '.compact main must draw no container');
  const body = /(?:^|\})\s*body\.compact\s*\{([^}]*)\}/m.exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
  assert.match(body[1], /background:\s*transparent/);
});

test('the rows reach the frame\'s edges, so the pace pointer and the focus ring are kept inside it (1.4.1, E458)', () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  // The pointer's centre is clamped 4 px (half its width) inside the bar's ends; ui.mjs hands it the elapsed share as --at.
  const pointer = /(?:^|\})\s*\.compact \.pointer\s*\{([^}]*)\}/.exec(rules);
  assert.ok(pointer, 'style.css no longer has a .compact .pointer rule');
  assert.match(pointer[1], /inset-inline-end:\s*clamp\(\s*4px\s*,\s*var\(--at[^)]*\)\s*,\s*calc\(100%\s*-\s*4px\)\s*\)/);
  assert.match(ui, /pointer\.style\.setProperty\('--at', row\.meter\.pace\.at \+ '%'\)/);
  assert.doesNotMatch(ui, /pointer\.style\.insetInlineEnd/);
  // A ring drawn outside a row that touches the frame's edge would be cut off: it is drawn inside.
  const focus = /(?:^|\})\s*\.compact \.row:focus-visible, \.compact button\.more:focus-visible\s*\{([^}]*)\}/.exec(rules);
  assert.ok(focus, 'style.css no longer has the focus ring rule');
  assert.match(focus[1], /outline-offset:\s*-\d+px/);
});

test('the declared height is the folded view\'s derived height and inside the host bound 48..240', () => {
  const { height } = manifest.ui.sidebar_widget;
  // The FOLDED view's derived height (docs/install.md): the frame starts at it,
  // returns to it on reload, and an older host keeps using it. 1.4.2 (E465):
  // three folded three-line rows in the sidebar menu's type (14 px names, 12 px
  // meta lines) measure 193.8 px (browser gates 2 and 5; 1.4.1 measured 174.3 px
  // in 12/11/10 px type), plus the same 18 px font-escalation margin as before,
  // rounded up: 212 px (1.4.1: 193 px, 1.4.0: 203 px, 1.3.1: 176 px).
  assert.equal(height, 212);
  assert.ok(Number.isInteger(height) && height >= 48 && height <= 240);
});

test('the manifest declares the minimum core version that carries the hold switch (1.5.0, E492 §4.1)', () => {
  /*
   * Ratified Budgets design E492 §4.1: from 1.5.0 (Slice P1) the plugin sets
   * `relayhall.min_version` to 1.0.0-beta.113, the release that shipped the H1/H2
   * per-Account hold Connector and `/connector-holds/*` switch.
   */
  assert.equal(manifest.relayhall.min_version, '1.0.0-beta.113');
});

test('the compact view declares no scroll container of its own', () => {
  // Any overflow that can scroll would be a second, inner scroll bar.
  assert.doesNotMatch(css, /overflow(-[xy]|-block|-inline)?\s*:\s*(auto|scroll|overlay)/,
    'style.css declares a scrollable overflow');
  assert.doesNotMatch(css, /max-(height|block-size)\s*:/, 'a capped height would bring the inner scroll bar back');
});

test('the reported height is the content wrapper, never the document scroll height', () => {
  /*
   * documentElement.scrollHeight never reports less than the frame's current
   * height, so a widget measuring it can grow but never shrink back when the
   * block folds. The browser gate proves the shrink; this names the rule.
   */
  const measure = /measure:\s*\(\)\s*=>\s*([^\n,]+)/.exec(ui);
  assert.ok(measure, 'ui.mjs no longer passes a measure function');
  assert.equal(measure[1].trim(), 'wrapper.getBoundingClientRect().height');
  assert.doesNotMatch(measure[1], /scrollHeight|innerHeight|clientHeight|documentElement/);
});
