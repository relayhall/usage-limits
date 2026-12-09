# Installation and reporter contract

Requires RelayHall host contract rh.plugin/1 with usage.quotas, Node 22+, and a private service network. Start `node server.mjs` or build the supplied Dockerfile. Do not publish port 3031 externally. The service contains only static UI; all quota data arrives through the authenticated same-origin host bridge. No provider or board credentials belong in this repository or image.

Copy plugin.json into the installation's plugin manifest directory, configure its private service URL and an explicit per-Account `view` grant in RelayHall's private plugin configuration. Use the host's documented plugin installer/configuration schema; this repository does not modify the board. Routes are `/plugins/usage-limits` and `/avatar` relative to its proxied service. The iframe accepts only its actual same-origin parent. Configure the host to poll only mounted widgets, with failed authorization clearing/unmounting the iframe.

## Host theme and sidebar footprint

The UI loads RelayHall's published plugin stylesheet (`<mount>/plugins/theme.css`) and styles itself only from the semantic `--rh-*` tokens, so it follows whichever built-in Theme the host has active: `relay-dark`, `relay-light` or `high-contrast`. When the embedding document is reachable the widget reads the host's active Theme name from it and asks for that Theme; when it is not, the route's deployment default applies and the UI still renders themed. Nothing here keys off the operating system's `prefers-color-scheme`. That preference is not the host's Theme, and following it is what made the widget render as a pale rectangle inside a dark sidebar.

The sidebar widget is the compact surface: when folded (see below; unfolded, every account, is the default), at most three accounts, three lines each (1.4.0: the name with the share left, the bar with its pace pointer, the window with its reset countdown; see "The meter (1.4.0)" below), a one-word state badge when the state is not a current, agreeing reading, and no heading of its own because the host already labels the block. Setup and diagnostic prose lives on the full page and in this document, never in the sidebar. The host allocates `ui.sidebar_widget.height` from `plugin.json` and clamps it to 48..240. A host without the `grow` field never sizes the frame past it, and every host starts the frame at it and returns to it on reload (see "No inner scroll bar (1.3.1)" below), so that declared value has to be derived rather than guessed: an under-declared height clips silently and an over-declared one wastes the rail. Every row is bounded by construction - the account label and the window label ellipsise, the quota value does not wrap - so content height depends on the number of rows and not on what a reporter calls things. Measured worst case (1.4.2) is 192.9 px, reached both by six ordinary accounts and by the schema's legal maximum (160-character account and window labels, sixteen windows, nine-digit values): three folded three-line rows and the "+N more" line. The declared 212 px is that worst case, rounded up, plus 18 px. (1.4.1 measured 174.3 px in 12, 11 and 10 px type and declared 193 px; 1.4.2 draws the menu's 14 px and 12 px type, which is 19.5 px taller in all. 1.4.0 measured 184.3 px and declared 203 px; its 10 px difference from 1.4.1 is the widget's own outer padding, 4 px above and 6 px below, which 1.4.1 no longer has, see "Sidebar section (1.4.1)" below.) In 1.3.1 (158 px worst case, 176 px declared) the 18 px was twice the 9 px that a full 1 px increase in the widget's font size was measured to cost; the 1.4.0 rows have the same two text lines each (12 px and 11 px at a unitless `line-height` of 1.3, about 2.6 px per row per font step, plus the fold line), so the same margin is kept for two steps of font-size escalation - a minimum-font-size setting or a user zoom of the text, not a change of font family. It was not re-measured at an escalated font size for 1.4.0 or 1.4.1.

The height is derived from a MEASUREMENT, and the measurement is the only proof of it. Two things it depends on are invisible to the unit suite: the row cap `COMPACT_ROWS`, and the `white-space: nowrap` declarations that keep every row to one line. Both are gated - the cap as a literal, the declarations as a static check - but a green suite is not evidence about height. Run `npm run test:browser` whenever either changes: it asserts the rendered height against the manifest ceiling, which is a number this code does not own, and `npm test` does not cover it. A wider drill covering convergence, shrink-back and old-host fallback lives outside this repository at `qa/ui-audit/usage-resize-20260917` in the RelayHall project working area; it is NOT tracked here and not runnable from a clean checkout, so treat it as working notes rather than a gate.

## Quick view fold (1.3.0)

Whenever the widget is shown it lists every reported account by default, with no "+N more" and no cap, and offers "Show fewer". Unfolded content may be taller than the declared height. On a host that honours `grow` (1.3.1, below) the frame grows to it; on an older host the frame stays at the declared height, the widget's own document scrolls, and every row is focusable, so the keyboard reaches and scrolls to each one. "Show fewer" is an optional per-viewer fold: folded, the widget lists the `sidebar-accounts` setting's number of accounts and its "+N more" line is a button that unfolds it again. The derivation above is for that FOLDED view, which is what the browser gate measures against the ceiling. A fold is remembered per viewer in this browser only (`localStorage`); a viewer with no stored fold, or without storage, sees every account.

Each row keeps one line by ellipsising the account name, carries the full name (provider, label and pooled sources) as its `title` for hover and in its accessible name for focus, and wraps the name while it has focus. A reported row, and a stale row's last-known values ("Last known: <window> (+N)"), show the window closest to its limit (highest used/limit; on a tie the shorter window, read from the window id or label; a window without a limit never wins; a window past its reset never wins over a current one), and "(+N)" counts the others. Not-reporting and unsupported rows are unchanged. `npm run test:browser` gate 4 covers the default, the fold and its memory, the names and keyboard reach at desktop rail width and 375 px; add `--axe=/path/to/axe-core/axe.min.js` to run axe-core (WCAG A/AA) on the same states.

## No inner scroll bar (1.3.1)

With the block open, the quick view shows every account with no scroll area or scroll bar of its own (owner rulings E433 and E438(1)). `plugin.json` declares:

```json
"sidebar_widget": { "path": "/avatar", "height": 212, "grow": true, "frame": "section" }
```

(1.3.1 declared 176 px, 1.4.0 203 px and 1.4.1 193 px; 1.4.2 declares 212 px because the type is now the sidebar menu's, see "No background, the menu's type (1.4.2)" below. The section frame is 1.4.1, see "Sidebar section (1.4.1)".)

`grow` is the core's opt-in boolean (plugin host contract rh.plugin/1, "Frame sizing"). A core that carries it starts the frame at the declared height, returns to it on every reload, and otherwise sizes the frame to the height the widget reports, rounded up and clamped between 48 and the host ceiling of 1600 px; the sidebar column scrolls as a whole when the widgets are taller than the window. The widget reports the height of its content wrapper (`main`), never `document.documentElement.scrollHeight`, which cannot report less than the frame's current height: measured that way the frame could grow but never shrink back when the viewer folds the block. With two-window accounts the 1.4.2 open widget is 52 px at 1 account, 252 px at 4, 311 px at 5 and 718 px at 12 (1.4.1: 47, 229, 283 and 660 px; 1.4.0: 57, 239, 293 and 670 px; 1.3.1: 204, 249 and 565 px at 4, 5 and 12), the same at desktop rail width and 375 px; grouped by provider (two providers) it is 136 px; folded it is back under the declared 212 px. Content taller than 1600 px (more than about 26 such accounts, at about 58 px each) would scroll inside the frame again, because the host clamps a larger report.

Compatibility: an older core does not refuse the key (its manifest check reads only `path` and `height`) and its dashboard ignores it, so the frame stays at the declared height and the open list scrolls inside it, exactly as in 1.3.0. `relayhall.min_version` is deliberately not set, so every 1.3.x and 1.4.x release installs on any core that runs 1.3.0; the scroll bar disappears once the core release that carries `grow` is deployed, and the section appears once the one that carries `frame` is (1.4.1, below). Install a release after the core release whose feature you want to see: 1.3.1 and later after `grow`, 1.4.1 after `frame`. Nothing in 1.4.0 needs more of the core than `grow`; 1.4.1 needs `frame` for its look only, never to work.

`npm run test:browser` gate 5 proves this against a host harness modelled on the core's `PluginSidebarWidget` (the clamp, the reset on load, the same-origin and source checks), at 1440 and 375 px with 4, 5 and 12 accounts: no box in the widget document can scroll, every row is inside the frame, the reported height equals the content height and the frame takes it, the fold shrinks the frame and the unfold restores it, the sidebar column scrolls at 12 accounts, and axe passes on the open view. It also runs the same widget on a host without `grow` (the 1.3.0 behaviour). Its `--red-proof` mutants (a manifest without `grow`, a widget reporting `documentElement.scrollHeight`, an inner scroll area in the stylesheet) each redden it. 1.4.0 runs gate 5 with 1, 4, 5 and 12 accounts in both sidebar variants: one row per account, and grouped by provider with the fold set to one row.

## Sidebar section (1.4.1)

Owner ruling E458: the sidebar widget has no visible container. The core draws every non-identity plugin widget as a bordered, rounded, tinted block with its own padding around the frame, so the 1.4.0 rows lost width twice (the block's 7 px a side, then the widget's own 4 px). 1.4.1 asks the core to draw this widget as a sidebar SECTION instead, with one more `plugin.json` field:

```json
"sidebar_widget": { "path": "/avatar", "height": 212, "grow": true, "frame": "section" }
```

`frame` is the core's per-widget opt-in (plugin host contract rh.plugin/1), in the same manifest object as `grow` and read the same way: exactly the string `"section"` counts; any other value, any other type, or no field keeps today's bordered block, byte for byte, so other plugins' widgets are untouched. With `"section"` the core draws a heading that folds and unfolds, in the style of the sidebar's own collapsible groups, and the frame directly under it at the full width of the sidebar's content column, with the sidebar's own spacing: no border, background, radius or padding. The fold button, its `aria-expanded` and `aria-controls`, the remembered folded state and the compact-sidebar behaviour are the core's, unchanged.

The widget page carries no outer spacing, margin, container or background of its own (1.4.1: `.compact main { padding: 0 }`, every row and every bar running from the left edge of the frame to its right edge; 1.4.2 keeps it, the inset that lines the rows up with the heading is the core's, see "No background, the menu's type (1.4.2)" below), directly under the heading. The pace pointer is kept inside the ends of the bar, and a focused row draws its focus ring inside itself, because the frame would cut anything drawn outside the row. The meter, the in-widget "Show fewer" fold and the grouping option are exactly as in 1.4.0.

On a core WITHOUT `frame` the widget still renders correctly inside the old block: the block's own padding (1 px border and 6 px) supplies the inset, so the rows are 8 px wider than in 1.4.0 (which added its own 4 px a side on top); in the section frame the core's body inset (10 px a side, see below) leaves them 6 px narrower than the block's. Nothing is lost there, and the section appears once the core release that carries `frame` is deployed.

`npm run test:browser` gate 7 proves it with a host harness that draws the widget both ways, at 1440 and 375 px with 4 and 12 accounts: the manifest asks for `"section"`; the widget adds no padding, margin, border or background; every row and bar runs edge to edge in the frame (0 px of its own), and the frame is the content column less exactly what the host model, which is the shipped core's section, leaves it (the body's 10 px a side; the block's 7 px); nothing scrolls, every row is inside the frame, and the reported height is the content height; the pace pointer stays inside the bar at both ends of a window; axe passes on the section. Its three new `--red-proof` mutants (the outer padding put back, a pointer the frame cuts, a manifest without `frame`) each redden it.

## No background, the menu's type (1.4.2)

Owner ruling E465: under the USAGE LIMITS heading the rows sat on a darker panel than the sidebar (the sidebar is translucent over the wallpaper; the widget area was opaque). The fix is plugin-side and measured, not assumed.

Where the panel came from. In a real Chromium, with the widget drawn over a patterned sidebar and compared pixel for pixel with the same page with the frame hidden (browser gate 8), the 1.4.1 widget paints about 12,600 pixels that are not text, bars or the pointer exactly when the document's colour scheme differs from the colour scheme of the iframe element that embeds it, and never otherwise: `html`, `body` and `main` were already transparent. Chromium paints an opaque backdrop behind an iframe document whose scheme differs from the element's. The core declares no scheme for its iframes (`normal`), and 1.4.1 gave its document the Theme's scheme (`dark` in relay-dark and high-contrast), so those two Themes drew a dark panel; relay-light happened to agree (`normal` is light). A host that declared its own scheme per Theme would have shown the same panel the other way round.

What 1.4.2 does. The sidebar widget takes the colour scheme of the iframe element it is embedded in, read from the host document through `window.frameElement` (the frame is same-origin with the host, as the bridge already requires), and `normal` when the host cannot be read. The two are equal by construction, so no backdrop is painted whatever the host declares now or later. The full page keeps following the Theme: it paints its own opaque surface. html, body, main and every row have no background in all three Themes; the only filled things are the bars (and the pace pointer's ink).

The type is the sidebar menu's. The core's menu item (`.sidebar-nav-link`, `.nav-label`) is 14 px, weight 400, in the published body family; its group headings (`.nav-group-label`) are 12 px, uppercase, 0.08 em, tertiary ink; the account row is 12 px in secondary ink. The widget now maps onto them, through the published `--rh-*` tokens (which are the core's `--text-primary`, `--text-secondary`, `--text-tertiary` and `--font-body`):

| Widget text | Size, weight | Token (core token) |
| --- | --- | --- |
| account name | 14 px, 400 | `--rh-text-primary` (`--text-primary`, the active item's ink) |
| "N% left" | 14 px, 400 | `--rh-text-primary` |
| provider | 12 px, 400 | `--rh-text-tertiary` (`--text-tertiary`, the menu items' and headings' ink) |
| window and reset line | 12 px, 400 | `--rh-text-secondary` (`--text-secondary`, the account row's ink) |
| state badge | 12 px, 400, 0.08 em, uppercase | unchanged: success, warning or tertiary by state |
| "Show fewer" / "+N more" | 14 px, 400 | `--rh-text-tertiary`, no underline |
| empty line | 12 px, 400 | `--rh-text-secondary` |

"Show fewer" is drawn as the sidebar draws its links (`.sidebar-nav-link`): the menu item's type, the tertiary ink, no underline, and on hover the ink rises to the primary; it has no background (the menu's hover wash is not drawn, because the rows begin at the frame's edge and the frame would cut a wash wider than the text). Bars, tones, the pace pointer and the badges' colours and words are as in 1.4.0. Weights are the menu's 400; the widget no longer uses 600.

The heading nit. The core's section heading and the menu's group headings inset their text 10 px; the 1.4.1 rows started at the frame's edge, so the heading text sat 10 px to the right of the rows. The inset is the host's, applied once: the core that draws the section frame insets the section body by the same 10 px (`.sidebar-plugin-widget-body--section { padding: 0 10px }`), and the rows begin at 0 inside the frame (`.compact main { padding: 0 }`), so the heading text, the rows, "Show fewer" and the menu's group icons share one x. Round 1 added the inset in the widget as well; with that core it was applied twice (rows 10 px right of the heading, 20 px of row width lost a side). On a core that draws the section frame without that body inset the rows sit at the frame's edge until the core is updated; on a core without the `frame` field (the old bordered block) the block's own padding insets them.

Declared height 193 -> 212 px: the menu's type is taller than the 12, 11 and 10 px type it replaces (folded worst case 174.3 -> 192.9 px, with the same 18 px margin). Open heights are in "No inner scroll bar" above.

`npm run test:browser` gate 8 proves all of it in a real Chrome, over a patterned sidebar, in all three Themes, under every host colour scheme the core could give its iframe (none, light, dark) and both operating-system preferences (18 pages): the pixels of the drawn frame and the hidden frame differ only on text, bars and the pointer; the iframe's and the document's schemes are equal; no element but the bars has a background; the name, the figure and "Show fewer" have the host menu item's family, size and weight, the provider, the window line and the badge its meta size; each has the colour the host menu gives that role (read back from a menu built from the same published tokens); "Show fewer" is not decorated; the rows' text starts where the section heading's and the menu's group headings' text start. Gate 9 pins the numbers in the shipped core's geometry: at 1440 and 375 px in all three Themes the section heading's text, the rows' text, "Show fewer" and the menu group's icon share x = 26 (16 px of sidebar padding + the 10 px inset), rows and bars have the frame's full width, and the provider is drawn whole beside the name or not at all; its two `--red-proof` mutants (the inset applied by the widget as well, the provider squeezed to a fragment) each redden it. `--canvas-only` runs it alone, and `--red-proof` adds four mutants (the Theme's scheme back on the document, a background back on the body, the menu's font family dropped, "Show fewer" underlined) that each redden it. The static rules are pinned in `tests/canvas.test.mjs`.

## The meter (1.4.0)

Usage Limits v2 (owner ruling E445), modelled on the idea of the old sidebar usage card. Each sidebar row is three lines across the full width of the sidebar column:

```
Claude · account-a  Claude Code                       80% left
[==============================================            ]
                              ^
5 hours · resets in 2h 30m                           under pace
```

(80 % left, half of the five-hour window gone: the pointer sits half way along the bar from its empty right-hand end, and the fill reaches past it.)

- **The bar shows what is LEFT** and drains towards zero as the window is used; "N% left" beside the name says the same in text (rounded down, so it never claims more than is left; a sliver is "< 1% left"). For a window counted in requests, tokens or credits the share is remaining / limit; the exact reported value ("7 / 100 percent used") is in the row's hover title and accessible name.
- **The colour** comes from the host's status tokens, so it follows the Theme:
  - **red** (`--rh-status-danger`) at **10 % left or less**, whatever the pace;
  - **yellow** (`--rh-status-warning`) at **30 % left or less** (70 % used), whatever the pace, and also above 30 % when usage is **over pace**;
  - **green** (`--rh-status-success`) above 30 % left when usage is **under pace**;
  - **blue** (`--rh-status-info`) above 30 % left when usage is on pace, or when the pace cannot be judged.
- **The pointer** under the bar (a small arrow with a tick across the bar) marks the share of the window already ELAPSED, measured from the bar's empty right-hand end, the end that usage eats into: it starts at the right when the window opens and walks left as the window runs out, draining with the bar. The window's length is read from its id or label (5 hours, Weekly, Daily, "300 minutes", ...) and its start is the reset time minus that length. While the fill reaches past the pointer, more of the quota is left than of the window: you are using it slower than time passes. When the fill stops short of it, you are using it faster. The pointer is omitted when the window's length is unknown (for example a gateway spend limit), when no reset time is reported, when the reset has passed, or when the reset is further away than the window is long (more than 5 % beyond it; providers round reset times, so up to that is read as the window's start).
- **Pace**, the word on the right of the third line, compares the share USED with the share ELAPSED, in percentage points, with a band of 10: **over pace** when used is more than 10 points ahead of elapsed, **under pace** when it is more than 10 points behind, otherwise **on pace**. The level always wins near empty: at 30 % left or less the bar is yellow or red even when under pace.
- **The reset countdown** under the bar: "resets in 2d 4h", "resets in 4h 12m", "resets in 12m", "resets in < 1m" (whole units, rounded down); "reset time not reported" when the provider sends none.
- **Every state stays readable without colour.** The colour is never the only signal: the share left is text, the pace is a word, and the row's accessible name carries both in words with the reset and the exact value; the bar and pointer repeat it and are hidden from assistive technology.
  - **Stale** (no observation for 15 minutes, owner ruling E445(1)): the row still draws its bar from the last known value, hatched, with a "Stale" badge and "Last known:" before the window. The pointer is drawn (time is known) but the pace is not judged: usage may have moved since.
  - **Reset time reached** (E405, a different case): a window whose reset has passed draws no bar until a new observation, stale or not; the line says "reset time reached" and keeps the last known value as text, with an "Awaiting" badge.
  - **Refresh failed**: a "Refresh failed" badge; the values keep their original observation time.
  - **Unknown window length**: a bar, no pointer, no pace word.
  - **Not reporting, unsupported, offline**: no bar and no number, as before.
  - **Unlimited**: the quota contract (`rh.usage-quota/1`) requires a positive limit on every window, so an unlimited window cannot be reported and is never shown; an account with no window says so in words.

`npm run test:browser` gate 6 checks all of this as rendered, per account and grouped, at 1440 and 375 px in all three Themes: the fill against the share left, the tone, the pointer position against the elapsed share, the stale mark, 3:1 contrast for the fill and the pointer and 4.5:1 for the text against the sidebar surfaces, and axe. Its `--red-proof` mutants (a stale row without its bar, a bar filled by what is used, the warn threshold at 20 %, the pointer at the used share, a group showing its least tight account) each redden it. The rules are named constants in `public/view.mjs` (`LEFT`, `PACE_BAND`, `SPAN_SLACK`, `toneOf`, `paceOf`, `windowElapsed`, `countdown`) and pinned in `tests/meter.test.mjs`.

The full page keeps its per-window detail; from 1.4.0 a stale window inside its window also draws its (last known) progress bar there.

## Grouping by provider (1.4.0, optional)

The `sidebar-grouping` setting (off by default, E445(3)) shows one sidebar row per provider, for example "Claude Code · 3 accounts", drawn from its **tightest** account: the one with the least left in its displayed window, whatever that window's length, with that account's own bar, pace pointer and reset; its name is beside the provider and in the row's hover title ("tightest: ..."). It is never a sum or an average: the accounts' windows differ in length and in reset time, so no combined pointer could be honest. A tie prefers a current reading over a stale one, then the shorter window. A window past its reset, a not-reporting or an unsupported account is never chosen; a provider with none to choose shows its first account's own row. The per-account detail stays on the plugin page, and the fold ("Show fewer", the `sidebar-accounts` setting) counts provider rows.

## Settings (1.2.0)

On a host with plugin settings (core E380 Stage 1, 1.0.0-beta.60 or newer) `plugin.json` declares three settings (two from 1.2.0, `sidebar-grouping` from 1.4.0), all `account_overridable`: administrators set them under Settings, Plugins, and may lock them; otherwise each person may choose their own.

- `sidebar-accounts` (1 to 3, default 3): how many accounts the sidebar widget lists while a viewer has folded it, before it counts the rest (1.3.0: by default the widget is unfolded and lists every account). The default and the ceiling are `COMPACT_ROWS`, the row cap the declared height was measured at, so a setting can only make the widget shorter; the height derivation above is unchanged.
- `expected-providers` (OpenAI, GitHub Copilot, Claude Code; default all three): which providers the full page names when no account reports for them. A provider left out is not named; its accounts are still shown whenever they report.
- `sidebar-grouping` (boolean, default off; 1.4.0): one sidebar row per provider showing its tightest account, see "Grouping by provider" above. A value that is not a boolean uses the default, and the full page's connection line says so.

Install the 1.2.0 `plugin.json` together with the 1.2.0 image, then restart the backend so the loader reads the schema. The plugin reads the effective values from the bridge (`settings.values`); it has no backend and stores nothing. Without settings from the host it uses the defaults, which are the 1.1.0 behaviour, and the full page's connection line says "settings: built-in defaults". The sidebar never shows that notice: it has no status line.

## Sidebar height channel

Where the host implements a sidebar receiver, the widget reports its own height and the host sizes the frame to it. `ui.sidebar_widget.height` remains the ceiling a host without `grow` clamps to (with `grow` the host's own 1600 px ceiling applies) and the height an old host with no receiver keeps using, so this is an improvement on a working default and never a dependency.

The widget measures the intrinsic content wrapper including its padding, never `document.body.scrollHeight`, `document.documentElement.scrollHeight` and nothing derived from `100vh`: those are downstream of the height the host has just assigned the frame, so reading them feeds the host its own answer back and the pair ratchets instead of settling. Observations are coalesced through one animation frame, only integers are sent, and a height is never sent twice. The plugin does not clamp - the floor and the ceiling are the host's, and a pre-clamped plugin would hide its true size from a host that knows the bounds.

Nothing is sent before the document has loaded. The host applies the fallback height at load, so an earlier message is one the host is about to overwrite, and because a height is never repeated that wasted message would leave the widget stuck at the fallback with nothing more to say.

Messages are posted to the embedding window's own origin, never to `*`, which would hand the payload to whatever ends up framing the widget. Two things check that, and neither is `npm test`'s job alone. `tests/resize.test.mjs` asserts it against `windowEmitter`, which derives the origin from the window it is given, so the assertion observes what production computes rather than a value the test supplied. `tests/browser-gates.mjs` then proves it end to end: it frames the widget from a SECOND origin and records every message reaching that parent *before* any check of its own, so delivery is decided solely by the `targetOrigin` the widget passed. **`npm test` does not run it** - it needs a real Chrome, which this repository does not depend on. Run `npm run test:browser` (add `--chrome=/path/to/chrome` if it is not on a usual path, and `-- --red-proof` to watch the gates fail against a deliberately broken build). It exits 0 when the gates pass, 2 when one fails and 3 when it could not run at all, because "could not run" must never read as "passed". The same file also measures the rendered height against the manifest ceiling, so the derivation below has a browser gate inside the repository rather than only a one-off measurement.

Two ways of checking the origin that look right and are not, recorded so they are not retried: asserting on what such a parent *accepts* measures the receiver's own origin check and passes a `*` build, and wrapping the parent's `postMessage` to read the argument rewrites `event.source` and breaks the channel being measured.

## Account discovery

Discovery starts from explicit account registrations verified by the credential-owning runtime. Quota reporting is a later, independent observation. Discovery never scans home directories, credential files or other users. Keep a private JSON registration document outside the product:

```json
{"schemaVersion":"rh.quota-registrations/1","accounts":[{"registrationId":"personal-codex-runtime","provider":"openai","providerAccountId":"opaque-account-one","sourceProduct":"openai-codex","label":"Personal","discoveredAt":"2026-09-10T18:30:00Z"}]}
```

Use a random stable nonsecret providerAccountId; no email or credential-derived ID. `discoveredAt` is the stable timestamp when the owning runtime first verified that registration. Do not replace it on polling or process restart. Each registration is bound by the deployment operator to the credential-owning runtime and the RelayHall Connector under the owning Account. A different runtime or account needs another registration. Equal labels never merge accounts.

### One provider account, several runtimes

Reusing one providerAccountId across registrations is the owner's explicit link: do it only for runtimes known to share one provider account and therefore one quota pool (for example two machines signed in to the same subscription). The page then shows that provider account as ONE entry, grouped by the exact pair (provider, providerAccountId) within the viewing Account's own data:

- the newest reported observation supplies the values shown; a newer status-only snapshot (not reporting, unsupported) never hides an older reported quota;
- every contributing runtime is listed by its sourceProduct and a stable ordinal (`openai-codex 1`, `openai-codex 2`), the one supplying the values marked as shown;
- when two current (non-stale, not past their reset) reported sources give different values for the same window id, the window carries a "Sources disagree" badge listing each source's value. Values are never summed, averaged or reconciled;
- a removed tombstone from one runtime does not hide another runtime's report; the entry disappears only when no runtime reports it;
- the same label with a different providerAccountId, and the same providerAccountId under a different provider, stay separate entries.

Runtimes on different provider accounts, or whose shared pool is not known, keep distinct providerAccountIds and stay separate. The page never adds percentages across entries and offers no account action.

The owning runtime supplies observations with registrationId, ok, checkedAt, and, on success, observedAt and data. Every authorized registration immediately emits an account-status snapshot: OpenAI and Claude Code start as not-reported; GitHub Copilot starts as unsupported. These contain zero windows, never a fabricated zero quota. Before a successful quota read, observedAt remains the stable discovery timestamp. A first failed refresh adds checkedAt and errorCode unavailable without changing that timestamp. Later failures retain the previous successful observation time and values. A removed account must be sent as an explicit removed tombstone by the authorized runtime before registration removal, or its Connector grant must be revoked.

For Claude Code, `node collectors/claude-report.mjs /private/registration.json <claude executable>` prints one snapshot for one registration from the installed runtime's own get_usage answer. Run it once per Anthropic account, each with that account's `CLAUDE_CONFIG_DIR` (unset means the default login). It prints nothing and exits 1 when the runtime refuses or is unavailable. The reporter that runs it must check that the directory still holds the registered account before posting.

`node collectors/collect.mjs /private/registrations.json /private/observations.json /private/previous-results.json` emits only sanitized registration IDs and snapshots. Previous results are optional. Never pass an auth file as an input. The parser does not log input values on failure. Persist any result cache with owner-only permissions in the owning runtime. Send each non-null snapshot (not the outer CLI record) to the explicitly configured RelayHall `POST /telemetry/quotas` using that runtime's telemetry:write Connector. The server derives ownership; no Account or owner body field is sent. Transport/installation remains with the host's authorized reporter, and credentials remain there.

OpenAI runtime integration can import collectCodexRegistration from collectors/codex-runtime.mjs. It starts the installed `codex app-server` under the same OS identity/profile, performs a quota read and closes the subprocess. It does not log in, switch accounts, refresh credentials itself, generate, buy credits or reset limits. See provider-support.md for Claude/GitHub availability constraints.

## Upgrade, disable and remove

Pin a reviewed commit/image. Stop the old private service, replace it with the candidate and verify the manifest/health and authenticated UI. Rollback selects the preceding image/config. Disabling/removing the host manifest removes navigation and bridge grants; stop the service and disable any separately installed reporter. Preserve private registrations, quota history and receipts. This plugin never purges retained data.

## Acceptance

Run `npm test` (single process at a time). It covers the view model and static gates on the shipped stylesheet and markup; sidebar footprint, Theme coherence and the rendered empty/unsupported/stale readings are browser evidence, not fixture tests. Parent integration must separately prove two authenticated Accounts cannot discover each other's labels/limits, moved/revoked Connector data disappears, refresh failures retain age, sidebar/fullscreen mounting releases timers, and current provider/runtime receipt semantics. Fixture tests are not live provider or browser acceptance.

## Budgets backend and store (1.5.0)

From 1.5.0 (Slice P1, ratified Budgets design E492 and Owner Ruling E482), `plugin.json` sets `relayhall.min_version` to `"1.0.0-beta.113"` and declares write allow rules under `/api/budgets` and `/api/enrolment` gated by the `manage` capability.

Environment variables for the Budgets backend (`server.mjs`):

- `BUDGETS_DATABASE_URL`: connection string to the plugin's own isolated PostgreSQL 16 database (choice C5). The migration runner (`src/db/migrate.ts`) refuses to run if `public.principals` or `public.connector_holds` exists in the target database.
- `BUDGETS_SECRET_KEY`: at least 32 UTF-8 bytes used to derive the AES-256-GCM key encrypting per-Account `holds:write` credentials at rest.
- `USAGE_LIMITS_ASSERTION_KEY`: at least 32 UTF-8 bytes matching the installation's `access.assertion_key_env` in RelayHall Core (`X-RelayHall-Assertion`, HS256).
- `RELAYHALL_CORE_URL`: internal RelayHall Core API origin for `/connector-holds/*` reads and hold writes.
- `BUDGETS_EVALUATOR_INTERVAL_MS`: evaluator cadence in milliseconds (default `60000`; `0` disables the background timer).

Grant `["view", "manage"]` in the private plugin configuration for Accounts allowed to link their `holds:write` hold Connector credential and edit budgets. Mutations additionally require `actor === sub` in the verified assertion so Connectors and Agents cannot alter budgets.

## Antigravity and the Overview tab (1.8.0)

1.8.0 runs migration `005_budgets_p5_antigravity_all_tokens.sql` at start, like 001–004 (one transaction, the advisory lock, the checksum ledger). It adds one column and widens two CHECKs; it updates no existing row. `relayhall.min_version` is unchanged: on a Core older than the release that sends `telemetryStats` (telemetry design v3 section 3.4 item 3), the Overview says "Session and model usage is not available" and everything else works; budget hours from such a Core count `all` tokens as input + output.

Undercount bound for `tokenKind: 'all'`: Hours cached before migration 005 hold only input + output, so they count no cache tokens under `all`. The evaluator reads cached hours back max(custom period + 2, 37) days, so a budget with a long custom period can undercount for up to about 368 days after the upgrade, and a hold may fire late.

The manifest now declares `["usage.quotas", "telemetry.sessions"]`, so the bridge also carries Core's session list and `telemetryStats` for the viewer's own Account.

Antigravity accounts appear once a collector registers them (`provider` and `sourceProduct` `antigravity`). Their quota is never read (owner ruling E978 item 1), so each shows **Unsupported** with no bar. Turning the Antigravity source on in an installation, and any credential for it, are the owner's acts; installing this version does neither.
