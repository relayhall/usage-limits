import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmitter, heightMessage, validHeight, windowEmitter, RESIZE_MESSAGE } from '../public/resize.mjs';

/** A rig with a hand-cranked animation frame, so coalescing is observable. */
function rig(origin = 'https://host.example', released = true) {
  const sent = [];
  const frames = [];
  let current = 0;
  const emitter = createEmitter({
    measure: () => current,
    post: (message, target) => sent.push({ message, target }),
    schedule: (fn) => frames.push(fn),
    origin,
  });
  const rigged = {
    emitter, sent, frames,
    measure(value) { current = value; },
    runFrame() { frames.splice(0, frames.length).forEach((fn) => fn()); },
    tick(value) { if (value !== undefined) current = value; emitter.request(); this.runFrame(); },
    heights() { return sent.map((s) => s.message.height); },
  };
  // Most tests are about steady-state behaviour, so they start released. The
  // load-race test below deliberately does not.
  if (released) { emitter.release(); rigged.runFrame(); }
  return rigged;
}

test('an emitted message matches the host contract exactly', () => {
  const r = rig();
  r.tick(158.2);
  assert.equal(r.sent.length, 1);
  const { message, target } = r.sent[0];
  assert.deepEqual(message, { type: 'iframeResize', height: 159 });
  assert.deepEqual(Object.keys(message), ['type', 'height']);
  assert.equal(message.type, RESIZE_MESSAGE);
  assert.ok(Number.isInteger(message.height), 'height must be an integer, got ' + message.height);
  // This rig SUPPLIES the origin, so all this can show is that createEmitter
  // forwards the one it was given. The claim that the widget never posts to a
  // wildcard is a claim about production code and is made below, and again
  // end to end in tests/browser-gates.mjs.
  assert.equal(target, 'https://host.example', 'createEmitter must forward the origin it was given');
  assert.deepEqual(heightMessage(48), { type: 'iframeResize', height: 48 });
});

test('a measurement that is not a positive finite number is never emitted', () => {
  const r = rig();
  const junk = [NaN, Infinity, -Infinity, 0, -0, -1, -158, '120', '', null, undefined, {}, [], true, 1n];
  for (const bad of junk) {
    assert.equal(validHeight(bad), false, 'validHeight accepted ' + String(bad));
    r.tick(bad);
  }
  assert.deepEqual(r.sent, [], 'these were emitted: ' + JSON.stringify(r.heights()));
  r.tick(64);
  assert.deepEqual(r.heights(), [64], 'the emitter must still work after rejecting junk');
});

test('an unchanged measurement emits nothing further', () => {
  const r = rig();
  r.tick(158);
  r.tick();
  r.tick();
  assert.deepEqual(r.heights(), [158]);
  r.tick(157.6);
  assert.deepEqual(r.heights(), [158], 'sub-pixel noise under the same integer is not a change');
});

test('the widget shrinks back, it does not only grow', () => {
  const r = rig();
  r.tick(30);
  r.tick(158);
  r.tick(30);
  assert.deepEqual(r.heights(), [30, 158, 30]);
  assert.ok(r.heights()[2] < r.heights()[1],
    'returning to the empty state must report a SMALLER height, got ' + JSON.stringify(r.heights()));
  assert.equal(r.emitter.lastEmitted, 30);
});

test('many observations inside one frame cost exactly one message', () => {
  const r = rig();
  r.measure(100);
  r.emitter.request();
  r.emitter.request();
  r.emitter.request();
  r.emitter.request();
  assert.equal(r.frames.length, 1, 'one frame should be scheduled, not ' + r.frames.length);
  r.runFrame();
  assert.deepEqual(r.heights(), [100]);
  r.measure(120);
  r.emitter.request();
  assert.equal(r.frames.length, 1, 'a later request schedules the next frame');
  r.runFrame();
  assert.deepEqual(r.heights(), [100, 120]);
});

test('the plugin never clamps: the floor and ceiling are the host decision', () => {
  const r = rig();
  r.tick(30);
  r.tick(4000);
  assert.deepEqual(r.heights(), [30, 4000],
    'a pre-clamped plugin hides its true size from a host that knows the bounds');
});

/**
 * The whole sequence, not the pieces: the widget measures BEFORE the document
 * has loaded, the parent then resets the frame to its manifest fallback at
 * load, and the measurement that follows is the SAME height as the early one.
 * A build that emits early and dedupes for ever goes silent here and leaves the
 * widget stuck at the fallback.
 */
test('an emission attempted before load never silences the post-load one', () => {
  const r = rig('https://host.example', false);

  // 1. the widget renders its first state and measures, before load
  r.measure(30);
  r.emitter.request();
  r.runFrame();
  assert.deepEqual(r.heights(), [],
    'nothing may be emitted before load, or the host fallback will overwrite it');
  assert.equal(r.emitter.lastEmitted, null, 'a pre-load measurement must not enter the cache');

  // 2. the document loads; the parent has just reset the frame to the fallback
  r.emitter.release();
  r.runFrame();

  // 3. the post-load measurement is the SAME number as the pre-load one
  assert.deepEqual(r.heights(), [30],
    'the post-load measurement must be sent even though it equals the pre-load one');
  assert.equal(r.emitter.lastEmitted, 30);
});

/**
 * The gate must not be paid for with the dedupe: dropping changed-only would
 * trade a stuck widget for the ratchet the convergence drill exists to catch.
 */
test('opening the gate does not disable the changed-only rule', () => {
  const r = rig('https://host.example', false);
  r.measure(100);
  r.emitter.release();
  r.runFrame();
  r.tick();
  r.tick();
  r.emitter.release();
  r.runFrame();
  assert.deepEqual(r.heights(), [100],
    'release opens the gate; it must not clear the cache or repeat a height');
});

/**
 * The wildcard claim, made against production code.
 *
 * The window is the only input; `windowEmitter` derives the target origin from
 * it. Nothing here tells the emitter what origin to use, so this cannot be
 * satisfied the way the rig above can, and an edit to a wildcard reddens it.
 */
test('the height is posted to the embedding window own origin, never a wildcard', () => {
  const post = (win) => {
    const sent = [];
    const frames = [];
    const target = {
      location: { origin: win },
      parent: { postMessage: (message, origin) => sent.push({ message, origin }) },
    };
    const emitter = windowEmitter(target, { measure: () => 120, schedule: (fn) => frames.push(fn) });
    emitter.release();
    frames.splice(0).forEach((fn) => fn());
    return sent;
  };

  const first = post('https://relayhall.example');
  assert.equal(first.length, 1, 'the widget did not post at all');
  assert.equal(first[0].origin, 'https://relayhall.example');
  assert.notEqual(first[0].origin, '*', 'a wildcard hands the payload to whatever frames this widget');
  assert.equal(first[0].message.type, RESIZE_MESSAGE);

  // Two different windows must produce two different origins, so a hard-coded
  // constant that happens to match the first one cannot pass either.
  const second = post('https://another.example');
  assert.equal(second[0].origin, 'https://another.example');
  assert.notEqual(second[0].origin, first[0].origin);
});

/** A parent that has gone away must not take the widget down with it. */
test('a parent that refuses the message is not an error', () => {
  const frames = [];
  const target = {
    location: { origin: 'https://relayhall.example' },
    parent: { postMessage: () => { throw new Error('parent is gone'); } },
  };
  const emitter = windowEmitter(target, { measure: () => 64, schedule: (fn) => frames.push(fn) });
  emitter.release();
  assert.doesNotThrow(() => frames.splice(0).forEach((fn) => fn()));
});
