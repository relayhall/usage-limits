/*
 * 1.4.2 (owner ruling E465): the sidebar widget has no background of its own and
 * the sidebar menu's type. The rendered proof is browser gate 8 (a real Chrome,
 * a patterned sidebar, a pixel comparison with the frame hidden); these are the
 * static rules that name what it measures, so an edit that reintroduces the
 * panel fails `npm test` as well, without a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const css = read('../public/style.css');
const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
const ui = read('../public/ui.mjs');

/** Every `selector-list { declarations }` block, with the selector list as written. */
const blocks = (text) => [...text.matchAll(/(?<=^|\})\s*([^{}@]+?)\s*\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
const compact = blocks(rules).filter((b) => /(^|[\s,])(body)?\.compact\b/.test(b.selector));

test('no compact rule gives html, body, main or a row a background; only the bars and the pointer draw one', () => {
  const drawing = compact.filter((b) => /(^|;|\s)background(-color|-image)?\s*:/.test(b.body)
    && !/^body\.compact$/.test(b.selector));
  const allowed = [/\.bar$/, /\.bar i$/, /\.row\[data-tone="[a-z]+"\] \.bar i$/, /\.row\[data-stale\] \.bar i$/, /\.pointer(::before)?$/, /button\.more$/];
  const stray = drawing.filter((b) => b.selector.split(',').some((s) => !allowed.some((a) => a.test(s.trim()))));
  assert.deepEqual(stray.map((b) => b.selector), [], 'a background outside the bars and the pointer would be a panel');
  const body = compact.find((b) => b.selector === 'body.compact');
  assert.ok(body, 'style.css no longer has a body.compact rule');
  assert.match(body.body, /background:\s*transparent\s*;/);
  // The rest of a document's canvas: html is transparent too, and no rule paints main.
  assert.match(rules, /(?:^|\})\s*html\s*\{\s*background:\s*transparent\s*\}/);
  const bar = compact.find((b) => b.selector === '.compact button.more');
  assert.match(bar.body, /background:\s*transparent/, 'the fold control has no background at rest');
});

test('the widget takes the iframe element\'s own colour scheme, so the browser paints no opaque backdrop (E465)', () => {
  // Chromium paints an opaque backdrop behind an iframe document whose scheme differs from the element's.
  const line = ui.split('\n').find((l) => l.includes('document.documentElement.style.colorScheme'));
  assert.ok(line, 'ui.mjs no longer sets the document colour scheme');
  assert.match(line, /compact\s*\?\s*\(embeddingScheme\(\)\s*\?\?\s*'normal'\)\s*:\s*themeColorScheme\(theme\)/);
  assert.match(ui, /window\.frameElement/);
  assert.match(ui, /getComputedStyle\(element\)\.colorScheme/);
});

test('the type is the sidebar menu\'s: menu item size and weight, meta size, the host body family (E465)', () => {
  const body = compact.find((b) => b.selector === 'body.compact').body;
  assert.match(body, /font:\s*400\s+14px\/1\.3\s+var\(--rh-font-body,/, 'the menu item is 14 px, weight 400, in the published body family');
  assert.match(body, /color:\s*var\(--rh-text-primary,/);
  const size = (selector) => /font-size:\s*(\d+)px/.exec(compact.find((b) => b.selector === selector)?.body ?? '')?.[1];
  assert.equal(size('.compact .who em'), '12', 'the provider is the menu\'s meta size');
  assert.equal(size('.compact .badge'), '12', 'the badge is the menu\'s meta size');
  assert.equal(size('.compact .fact'), '12', 'the window line is the menu\'s meta size');
  assert.equal(size('.compact .empty'), '12', 'the empty line is the menu\'s meta size');
  // No emphasis the menu does not have: the menu's weight is the body's 400.
  for (const b of compact) assert.doesNotMatch(b.body, /font-weight:\s*(500|600|700|bold)/, `${b.selector} is heavier than the menu`);
  // Smaller than the menu's meta size is the old widget (10 and 11 px).
  for (const b of compact) assert.doesNotMatch(b.body, /font-size:\s*(9|10|11)px/, `${b.selector} is smaller than the menu's meta text`);
});

test('the ink is the menu\'s tokens: tertiary for the provider and the fold, secondary for the window line (E465)', () => {
  const colour = (selector) => /(?:^|[;\s])color:\s*var\((--rh-[a-z-]+)/.exec(compact.find((b) => b.selector === selector)?.body ?? '')?.[1];
  assert.equal(colour('.compact .who em'), '--rh-text-tertiary');
  assert.equal(colour('.compact .fact'), '--rh-text-secondary');
  assert.equal(colour('.compact button.more'), '--rh-text-tertiary');
  assert.equal(colour('.compact .row > .q'), '--rh-text-primary');
});

test('"Show fewer" is drawn as a sidebar link: no underline, no background, the ink rises on hover (E465)', () => {
  const more = compact.find((b) => b.selector === '.compact button.more').body;
  assert.match(more, /text-decoration:\s*none/);
  assert.doesNotMatch(more, /underline/);
  // The rows start at the frame's edge: a wash wider than the text, or a negative margin, would be cut by the frame.
  assert.doesNotMatch(more, /margin:[^;]*-\d/, 'no negative margin: it would run outside the frame');
  assert.match(more, /margin:\s*2px\s+0\s*;/);
  assert.match(more, /padding:\s*2px\s+0\s*;/);
  const hover = compact.find((b) => b.selector === '.compact button.more:hover');
  assert.ok(hover, 'the fold control still answers hover');
  assert.match(hover.body, /color:\s*var\(--rh-text-primary/);
  assert.doesNotMatch(hover.body, /background/);
});

test('the rows begin at 0 inside the frame: the host supplies the 10 px that lines them up with the headings (E465 round 2)', () => {
  /*
   * The shipped core's section body has `padding: 0 10px`, the inset of the section heading and of the menu's
   * group headings. A widget that added the inset as well put the rows 10 px right of the heading and cost 40 px
   * of width (round-1 review). The rendered proof is browser gate 9.
   */
  const main = compact.find((b) => b.selector === '.compact main').body;
  assert.match(main, /padding:\s*0\s*(;|$)/);
  assert.match(main, /margin:\s*0\s*;/);
  assert.match(main, /display:\s*flow-root/);
  assert.doesNotMatch(main, /border|background|box-shadow|border-radius/);
});

test('the provider is shown whole beside the name or not at all (E465 round 2)', () => {
  const who = compact.find((b) => b.selector === '.compact .who').body;
  assert.match(who, /flex-wrap:\s*wrap/, 'a provider that does not fit wraps out of the one-line box');
  assert.match(who, /(?<!max-)block-size:\s*1\.3em/, 'the box is one line tall, so the wrapped provider is clipped');
  const em = compact.find((b) => b.selector === '.compact .who em').body;
  assert.match(em, /flex:\s*none/, 'the provider never shrinks to a fragment');
  assert.doesNotMatch(em, /flex-shrink/);
  assert.match(em, /max-width:\s*50%/);
  assert.match(compact.find((b) => b.selector === '.compact .row:focus .who')?.body ?? '', /block-size:\s*auto/, 'focus lifts the clip so the whole name wraps into view');
});
