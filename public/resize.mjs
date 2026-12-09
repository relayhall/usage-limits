/**
 * Sidebar height emission.
 *
 * The host sizes the widget frame from `ui.sidebar_widget.height` and, where a
 * receiver exists, from the height this module reports. Everything here is
 * deliberately free of the DOM so the rules that matter can be tested without a
 * browser: only a finite positive integer is ever sent, the same height is never
 * sent twice, and many observations inside one frame produce at most one message.
 *
 * WHAT IS MEASURED IS THE CALLER'S PROBLEM, AND IT MATTERS. The caller must
 * measure the intrinsic content wrapper INCLUDING its padding. Measuring
 * `document.body.scrollHeight` or anything derived from `100vh` measures the
 * height the host just assigned this frame, so the reading feeds the host its
 * own answer back and the two ratchet against each other instead of settling.
 * `document.documentElement.scrollHeight` is the same trap from the other
 * side: it never reports less than the frame's current height, so on a host
 * that grows the frame to the report (`grow`, 1.3.1) the widget could grow but
 * never shrink back when the block folds.
 */

/** The host's sidebar receiver accepts exactly this message type. */
export const RESIZE_MESSAGE = 'iframeResize';

/**
 * A height worth sending. Anything else — NaN, Infinity, zero, negative, a
 * string that looks like a number — is not a measurement, and a receiver should
 * never have to defend itself against one of ours.
 */
export function validHeight(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function heightMessage(height) {
  return { type: RESIZE_MESSAGE, height };
}

/**
 * `measure` returns the intrinsic wrapper height, `post(message, origin)` sends
 * it, `schedule(fn)` defers to the next animation frame. No clamping happens
 * here: the floor and the ceiling are the host's to apply, and a plugin that
 * pre-clamped would hide its true size from a host that knows better.
 */
export function createEmitter({ measure, post, schedule, origin }) {
  let last = null;
  let queued = false;
  /*
   * THE GATE. Nothing leaves before the document has loaded, because the host
   * applies its manifest fallback to the frame at load. An emission made before
   * that is a message the host is about to overwrite — and since a height is
   * never sent twice, that wasted message would poison the cache: the post-load
   * measurement is usually the SAME number, the dedupe would swallow it, and the
   * widget would sit at the fallback for ever with nothing more to say. A
   * channel that looks implemented and silently does nothing is worse than no
   * channel, because it is indistinguishable from an old host.
   *
   * Gating is one rule. Forcing a duplicate after load would instead put a
   * second special case inside the dedupe — the very mechanism that stops the
   * host's answer feeding back in as the next question.
   */
  let released = false;

  const flush = () => {
    queued = false;
    if (!released) return;   // deliberately WITHOUT touching `last`
    const measured = measure();
    if (!validHeight(measured)) return;
    const height = Math.ceil(measured);
    if (!validHeight(height)) return;
    if (height === last) return;
    last = height;
    post(heightMessage(height), origin);
  };

  return {
    /** Coalesce: any number of calls before the frame runs cost one message. */
    request() {
      if (queued) return;
      queued = true;
      schedule(flush);
    },
    /**
     * The document has loaded and the host has applied its fallback. Open the
     * gate and measure once more. This opens the gate; it does NOT clear the
     * cache, so the changed-only rule is untouched from here on.
     */
    release() {
      released = true;
      this.request();
    },
    get lastEmitted() {
      return last;
    },
  };
}

/**
 * The emitter for a real embedding window.
 *
 * The target origin is DERIVED HERE from the window this widget is running in.
 * It is deliberately not a parameter: when the caller supplies the origin, a
 * test that then asserts on it proves only that the value was forwarded, and a
 * one-line edit to `'*'` has nowhere to be caught. Posting to `'*'` would hand
 * the widget's payload to whatever ends up framing it.
 *
 * `win.parent.postMessage` may throw if the parent has gone away; that is not an
 * error worth surfacing, because the manifest height still applies.
 */
export function windowEmitter(win, { measure, schedule = (fn) => win.requestAnimationFrame(fn) }) {
  return createEmitter({
    measure,
    post: (message, origin) => {
      try {
        win.parent.postMessage(message, origin);
      } catch {
        /* No receiver, or the parent went away: the manifest height still applies. */
      }
    },
    schedule,
    origin: win.location.origin,
  });
}
