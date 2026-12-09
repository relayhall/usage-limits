# Changelog

## 1.8.0

Telemetry design v3 section 3.4 (ratified E961(c)), Slice TEL-5. Owner ruling
E978 item 1 (TQ1 = unsupported) keeps the E456 ceiling: no Antigravity quota is
read, so its quota bars stay empty and say why.

- **Antigravity provider.** `antigravity` joins the providers (`public/model.mjs`
  `PROVIDERS`, `BudgetProvider`, the `expected-providers` setting's options and
  default). A registered Antigravity account is listed on the page and in the
  sidebar with status **Unsupported**: no bar, no percentage, no error badge,
  and on the full page the line "Quota not available: … This is not an error,
  and not zero usage." The plugin's own collector (`collectors/adapters.mjs`)
  accepts an `antigravity` registration and always answers `unsupported` with
  no window and no `errorCode`, reading nothing an observation carries.
- **`tokenKind: 'all'`** for telemetry token budgets: Core's All tokens (each
  token once, additive cache included where the provider reports it so). An
  hour without the figure (cached before migration 005, or from an older Core)
  counts input + output as a floor. A quota-percent budget on Antigravity is
  refused (`BUDGET_PROVIDER_QUOTA_UNSUPPORTED`); its telemetry measures work.
- **Known undercount of `all`.** Hours cached before migration 005 hold only input + output, so they count no cache tokens under `all`. The evaluator reads cached hours back max(custom period + 2, 37) days, so a budget with a long custom period can undercount for up to about 368 days after the upgrade, and a hold may fire late.
- **Migration `005_budgets_p5_antigravity_all_tokens.sql`** (the only one): adds
  `budget_telemetry_hours_cache.all_tokens` (constant default, no rewrite) and
  widens two CHECKs on `budgets` by one value each (`tokenKind` `all`, provider
  `antigravity`). No existing row is updated, deleted or backfilled.
- **Capabilities `["usage.quotas", "telemetry.sessions"]`** (the C7 two; no new
  capability string). The bridge then carries Core's `telemetryStats`.
- **Overview & Quotas tab** (default): the account quotas, an Active Budgets
  strip, and Session and model usage for the last 7 days (sessions, models,
  reasoning efforts, duration, input / output / cached / reasoning / All
  tokens, cost as Core sent it, reporter health). Anything RelayHall did not
  send is a sentence, never a zero. The Budgets tab is unchanged apart from
  the two new options.

## 1.5.0

Budgets Slice P1 (ratified Budgets design E492, choices C1–C12, and Owner
Ruling E482). Usage Limits grows into **Budgets & usage** while keeping the
entire 1.4.2 quota bridge display, sidebar section meter and Theme contract
unchanged.

- **Isolated PostgreSQL store (choice C5):** `migrations/001_budgets_p1_foundation.sql`
  and the transactional migration runner (`src/db/migrate.ts`) manage
  plugin-owned tables (`budgets_account_enrolments`, `budgets`,
  `budget_observations_cache`, `budget_evaluations`, `budget_hold_actions`)
  under a PostgreSQL advisory lock. `assertIsolatedPluginDatabase` refuses to
  run if pointed at RelayHall Core's database (`principals` /
  `connector_holds`). Every query scopes data strictly to the verified
  Account (`sub` in `X-RelayHall-Assertion`).
- **Per-Account hold Connector identity & fail-open Core client (choices C3, C4):**
  per-Account `holds:write` credentials from Core H2 (`POST /connector-holds/enrolment`)
  are stored encrypted at rest with AES-256-GCM (`BUDGETS_SECRET_KEY`), never
  returned in responses, and verified against `GET /connector-holds/holder/connectors`
  to refuse cross-Account credential mismatches. Plugin mutations require the
  `manage` capability and `actor === sub` (Connectors and Agents acting for an
  Account cannot modify budgets or enrolments). Core `423`, `5xx` and network
  errors fail open (`C3`) without crashing the evaluator or altering holds.
- **Provider quota budget model & minute evaluator (choices C6, C9; E482):**
  - Provider weekly window matching (`src/shared/windowMatch.ts`): `claude-code`
    matches `seven_day` (ignoring per-model windows); `openai` matches any
    window whose label contains `weekly` case-insensitively (or raw H2
    `durationMinutes === 10080`), enforcing `unit === "percent"` and
    `limit === 100`.
  - Default margins widen with period length (`warn = max(10, 1 day of planned burn)`,
    `block = max(25, 2 days of planned burn)`, fixed `10` / `25` pts for plans
    of `1` day or less, capped at effective allowance).
  - Reset-aware burst rule (`C6`, `R2-N4`): blocks when positive consumption
    deltas over the burst window (default `3 h`, requiring `>= 30 min` of
    non-stale observations) exceed half a day of planned burn (`21.4` pts in
    `3 h` at `300%` weekly pace; `7.1` pts in `3 h` at `100%` weekly pace).
  - Stale data (`C9`): stale observations (`> 15 min`) never open a hold and
    never clear an existing hold; holds clear automatically only on a verified
    new period (`reason: "reset"`) or budget removal (`reason: "budget-removed"`),
    and respect active human release windows (`HOLD_RELEASED_UNTIL` / `newCrossing`).
- **Simple editor UI & live burn calculator (design §4.2, §4.3, §7):**
  full-page `Budgets` tab (`public/index.html`, `src/frontend/budgetsEditor.ts`)
  styled exclusively with RelayHall `--rh-*` semantic theme tokens, two-way
  coupled Pace % ⇄ Target Days inputs, live burn calculator (`"300% = ~2.3 days"`,
  `"300% of even pace = 42.9% of the weekly allowance per day"`, burst and
  margin readouts), and folded `Advanced` options (including `agents-only`
  honest disclosure).
- **Compatibility:** sets `relayhall.min_version` to `"1.0.0-beta.113"` (the
  Core release carrying H1/H2 `/connector-holds/*` and `holds:write`).


## 1.4.2

The sidebar widget has no background of its own and uses the sidebar menu's
type (owner ruling E465). The 1.4.0 meter (drain bars, tones, pace pointer,
countdown, stale bar, grouping option) and the 1.4.1 section frame are
unchanged; bars, tones and badge colours stay as built.

- Cause, measured in a real Chromium (browser gate 8, a patterned sidebar,
  pixel comparison of the frame drawn and hidden): the "darker panel" was the
  browser's opaque iframe backdrop, not a background of the page. Chromium
  paints it whenever the iframe document's colour scheme differs from the
  embedding iframe element's. The core declares none for its iframes
  (`normal`), and 1.4.1 gave the document the Theme's scheme (`dark` in
  relay-dark and high-contrast), so those Themes painted about 12,600 pixels
  that were not ink; relay-light agreed by accident. `html`, `body` and `main`
  were already transparent.
- Fix: the sidebar widget takes the colour scheme of the iframe element it is
  embedded in (read through `window.frameElement`, `normal` when the host
  cannot be read), so the two are equal by construction and no backdrop is
  painted whatever the host declares, now or later. The full page still follows
  the Theme (it paints its own surface). html, body, main and every row have no
  background in all three Themes.
- Type and ink are the sidebar menu's: the menu item's 14 px, weight 400, in the
  published body family for the name, "N% left" and "Show fewer"; the 12 px meta
  size for the provider, the window line, the badge and the empty line; tokens
  `--rh-text-primary` (the active item's ink: name, figure), `--rh-text-secondary`
  (the account row's ink: window line, empty line) and `--rh-text-tertiary` (the
  menu items' and group headings' ink: provider, "Show fewer"). The old 600
  weight and the 10 and 11 px sizes are gone. The state badge keeps its colours
  and words and takes the headings' 12 px, 0.08 em uppercase.
- "Show fewer" (and "+N more") is drawn as a sidebar link: tertiary ink, no
  underline, no background; on hover the ink rises to the primary. The menu's
  hover wash is not drawn: the rows begin at the frame's edge, so a wash wider
  than the text would be cut by the frame.
- The 10 px heading-indent nit is the HOST's inset, not the widget's (round 2).
  The core that draws the section frame insets the section body by the 10 px of
  the heading and of the menu's group headings (`padding: 0 10px` on its
  section body), and the rows begin at 0 inside the frame
  (`.compact main { padding: 0 }`, as in 1.4.1), so the heading text, the rows,
  "Show fewer" and the menu's group icons share one x. Round 1 inset the rows in
  the widget as well; with that core the two layers made 20 px, put the rows 10
  px right of the heading and cost 20 px of row width a side. The pace pointer
  is still kept inside the bar's ends.
- The provider name is shown whole beside the account name or not at all: the
  name line is one line tall and wraps, so a provider that does not fit whole
  drops out of sight instead of being squeezed to a clipped fragment before the
  state badge.
- Declared height 193 px -> 212 px (`ui.sidebar_widget.height`): the folded worst
  case measures 192.9 px in the menu's type (174.3 px before), with the same
  18 px margin. Open heights are 51, 251, 309 and 713 px at 1, 4, 5 and 12
  accounts; grouped 135 px (round 2: the name line is now a fixed one line tall).
- Compatibility: no `relayhall.min_version`. The panel fix is plugin-side (a
  core that declared a scheme per Theme is followed, a core that declares none
  gets `normal`) and needs no core change. The heading alignment needs the core
  that insets the section body: on a core that draws the section frame without
  that inset the rows sit at the frame's edge, 10 px left of the heading, until
  the core is updated; on a core without the frame the block's own padding
  insets them as before. Install it over 1.4.1.
- Tests: browser gate 8 (a real Chrome; patterned sidebar; three Themes x host
  scheme none, light, dark x both OS preferences) asserts that the drawn frame
  differs from the hidden frame only on text, bars and the pace pointer, that the
  document's and the iframe element's schemes are equal, that no element but
  the bars has a background, that the type and the ink equal the host menu's
  (family, size, weight, and the colours of the published tokens), that "Show
  fewer" is undecorated and that the rows' text aligns with the section heading;
  four more `--red-proof` mutants (the Theme's scheme on the document, a body
  background, the menu font family dropped, "Show fewer" underlined) each
  redden it, `--canvas-only` runs it alone. Gates 6 and 7 follow the new
  heights; the pointer gate now measures against the bar's own ends.
  `tests/canvas.test.mjs` pins the static rules.
- Round 2 tests: the gates' host model is the shipped core's section (a heading,
  a transparent body inset 10 px a side, the frame in it) and its navigation has
  a group heading with an icon. Gate 9 runs the widget in it at 1440 and 375 px
  in all three Themes and asserts that the section heading's text, the rows'
  text, "Show fewer" and the menu group's icon share one x (26), that rows and
  bars have the frame's full width and that the provider is drawn whole or not
  at all; gates 6 and 7 assert the rows begin at 0 in the frame. Two more
  `--red-proof` mutants (the inset applied by the widget as well, the provider
  squeezed to a fragment) each redden it. The gates' sample account names are
  invented labels.

## 1.4.1

The sidebar widget becomes a sidebar section (owner ruling E458): no visible
container, the rows gain the width the padding took. The 1.4.0 meter (drain
bars, tones, pace pointer from the empty end, countdown, stale bar, grouping
option) is unchanged.

- `plugin.json`: `ui.sidebar_widget` gains `"frame": "section"`, the core's
  per-widget opt-in (exactly that string) for drawing the widget as a sidebar
  section: a folding heading in the style of the sidebar's own groups, then the
  frame at the full content width, with no border, background, radius or
  padding. The fold button, its `aria-expanded`/`aria-controls`, its remembered
  state and the compact-sidebar behaviour are the core's and unchanged. `path`
  and `grow` are unchanged.
- The widget page adds no outer spacing of its own: `.compact main` loses its
  4/4/6 px padding, so every row and bar runs from the frame's left edge to its
  right edge. The spacing around them is the host's. The pace pointer is kept
  inside the bar's ends instead of being cut by the frame, and the focus ring is
  drawn inside the row for the same reason. The in-widget "Show fewer" fold is
  unchanged.
- Declared height 203 px -> 193 px (`ui.sidebar_widget.height`): the folded
  worst case measures 10 px less without the padding (174.3 px, was 184.3 px),
  with the same 18 px margin. Open heights are 10 px lower as well (47, 229, 283
  and 660 px at 1, 4, 5 and 12 accounts; grouped 121 px).
- Compatibility: `relayhall.min_version` stays unset. A core that does not know
  `frame` keeps drawing its bordered block around the frame; the block's own
  padding then insets the rows (the widget no longer adds a second layer, so
  the rows are 8 px wider in it than in 1.4.0). Install this version after the
  core release that carries `frame`, to see the section.
- Tests: browser gate 7 renders the widget in both of the core's drawings (the
  section and the bordered block) at 1440 and 375 px and asserts that the
  widget adds no spacing, that every row and bar reaches the frame's full width
  (the section's rows are exactly the block's 14 px wider), that nothing
  scrolls and that the pointer stays inside the bar at both ends of a window;
  three more `--red-proof` mutants (padding re-added, pointer cut by the frame,
  manifest without `frame`) each redden it. A unit test pins the round-down of
  "N% left" (used 7.4 is "92% left"). The retired product name is gone from
  comments and docs.

## 1.4.0

Usage Limits v2 (owner ruling E445): one defect fixed, a new sidebar meter in
the style of the old sidebar usage card, and an optional grouping. Plugin
presentation only; no core change (the `grow` contract from 1.3.1 is used as
is).

- Defect (E445(1)): a stale row drew no bar ("Last known: ... 7 / 100 percent
  used" with nothing under it), because only a current reading drew one. A
  stale reading still inside its window now draws its last known bar, hatched,
  with the "Stale" badge and "Last known:" kept; the full page draws its
  progress bar too. A window whose reset time has passed still draws none until
  a new observation, stale or not (E405, a different case).
- The meter (E445(2)): three lines per row across the full sidebar width.
  - The bar shows what is LEFT and drains towards zero; "N% left" beside the
    name (rounded down; "< 1% left" for a sliver).
  - Tone from the host's status tokens: red at 10 % left or less, yellow at
    30 % left or less, otherwise green when under pace, yellow when over pace,
    blue when on pace or when the pace cannot be judged. The level always wins
    near empty.
  - Pace: the share used against the share of the window elapsed, with a
    10-point band ("under pace", "on pace", "over pace"). The window's length
    comes from its id or label; not judged on a stale reading.
  - A pace pointer under the bar at the elapsed share, drawn from the bar's
    empty end, so the fill reaches past it exactly when under pace; omitted
    when the window length or the reset time is unknown.
  - A reset countdown under the bar ("resets in 2d 4h").
  - The colour is never the only signal: the share left, the pace and the
    reset are text, and the row's accessible name says all of it with the
    exact reported value.
  - A "Refresh failed" badge on a reading whose last refresh failed; a current,
    agreeing reading shows no badge (the bar says it).
- Grouping (E445(3)), an option, OFF by default until the owner's look: the
  new boolean setting `sidebar-grouping` shows one sidebar row per provider
  ("Claude Code · 3 accounts") drawn from its tightest account (least left,
  with its own pointer and reset), never a sum. Ties prefer a current reading,
  then the shorter window. The plugin page keeps every account; the fold counts
  provider rows.
- The declared sidebar height is 203 px (was 176 px): three folded
  three-line rows measure 184.3 px, plus the same 18 px margin. Open heights
  with two-window accounts: 57, 239, 293 and 670 px at 1, 4, 5 and 12
  accounts; grouped (two providers) 131 px.
- Tests: `tests/meter.test.mjs` (the defect and E405, the share left,
  thresholds, the pace rule, the pointer, the countdown, text alternatives,
  every state, the setting, tightest-account selection with differing
  windows, grouped folding); the three tests that pinned "a stale reading
  never draws a bar" now pin the ruled behaviour. Browser gate 5 runs 1, 4, 5
  and 12 accounts in both variants; new gate 6 checks the meter as rendered in
  all three Themes at 1440 and 375 px (fill, tone, pointer, stale mark,
  contrast, axe); five new `--red-proof` mutants.
- Compatibility: a core without plugin settings ignores the new setting
  (per-account rows, as before). A core older than `grow` keeps the declared
  203 px and scrolls the open list inside it.

## 1.3.1

The open quick view has no inner scroll bar (owner rulings E433 and E438(1)).

- `plugin.json` declares `ui.sidebar_widget.grow: true`. On a RelayHall core
  that carries the field (the first release after 1.0.0-beta.75 that ships
  the E438(1) plugin-host change), the host sizes the widget frame to the content
  height the widget reports, up to its ceiling of 1600 px, so with the block
  open every account is shown with no scroll area or scroll bar inside the
  widget, and the sidebar column scrolls as a whole when it has to. 12
  accounts take 565 px.
- The declared height stays 176 px: the frame starts at it, returns to it on
  every reload, and the folded view still fits it (E391 unchanged).
- The widget already reported its content wrapper's height, never
  `document.documentElement.scrollHeight` (which cannot shrink below the
  frame), so folding shrinks the frame back and unfolding grows it again; this
  is now gated. The compact stylesheet declares no scrollable overflow and no
  capped height.
- Compatibility: an older core ignores `grow` (its validator does not refuse
  the key and its dashboard clamps to the declared height), which is exactly
  the 1.3.0 behaviour: the frame stays at 176 px and the open list scrolls
  inside it. `relayhall.min_version` is deliberately not set, so installing
  1.3.1 on an older core never fails; the scroll bar goes away once the core
  that carries `grow` is deployed.
- `npm run test:browser` gains gate 5 (a host modelled on the core's
  `PluginSidebarWidget`, 48..1600 with `grow`; at 1440 and 375 px with 4, 5
  and 12 accounts: no box with a scroll bar, every row inside the frame,
  reported heights 204, 249 and 565 px, the fold shrinks the frame and the
  unfold restores it, the sidebar column scrolls at 12, axe on the open view;
  plus the same widget on a host without `grow`) and three `--red-proof`
  mutants (a manifest without `grow`, a widget reporting
  `documentElement.scrollHeight`, an inner scroll area). `--only=<text>` runs
  the candidate and the matching mutants. `tests/grow.test.mjs` holds the
  static half.

## 1.3.0

The sidebar quick view (owner ruling E409).

- Whenever the widget is shown it lists EVERY reported account by default,
  with no "+N more" and no cap, and scrolls inside the declared 176 px.
  "Show fewer" is an optional per-viewer fold: folded, the widget lists the
  `sidebar-accounts` setting's number of accounts, as 1.2.0 did, and its
  "+N more" line is a button that unfolds it again. A fold is remembered per
  viewer in this browser only; a viewer with no stored fold sees every
  account. `sidebar-accounts` governs the folded view only; its help text
  says so and its default (3) is unchanged.
- Account names still ellipsise to keep each row one line. Each row is now
  focusable and carries the full name (provider, label and pooled sources) as
  its title for hover and in its accessible name for the keyboard; while a row
  has focus its name wraps, so the whole name is on screen. The widget redraws
  only when its content changes, so focus and a hover title survive the
  bridge's one-second re-publish.
- A current reported row shows the window CLOSEST to its limit (the highest
  used/limit ratio; on a tie the shorter window; a window without a limit
  never wins over one with a limit) instead of always the first one, and
  counts the others in "(+N)". A 7 % five-hour and 99 % weekly account now
  shows the weekly window. A stale row does the same with its last-known
  values ("Last known: Weekly (+1)"). Not-reporting and unsupported rows are
  unchanged; the full page has no summary line and still lists every window.
- `npm run test:browser` gains gate 4 (every account by default, fold and
  unfold by keyboard, the fold remembered across a reload, at desktop rail
  width and 375 px; ellipsis plus full name on hover and focus; every row
  reachable and in view), four more `--red-proof` mutants, and an optional
  axe-core run with `--axe=/path/to/axe.min.js`. Gate 2 checks that every
  account is drawn by default and measures the height ceiling on the folded
  view.

Collectors (added to this tree after 1.2.0; not part of the image):

- `collectors/claude-runtime.mjs` and `collectors/claude-report.mjs`: Claude Code plan quota from the
  installed runtime's own `get_usage` answer, one snapshot per Anthropic account, no turn started.
- `claudeWindows` reads both the statusline shape and the get_usage shape under the same window ids,
  normalises reset times to millisecond ISO and clamps overage to 100 percent used.

## 1.2.0

Host settings (RelayHall core E380 Stage 1, core 1.0.0-beta.60 or newer).

- `plugin.json` declares `ui.settings_schema` with two settings. Both are
  `account_overridable`: administrators set the default for everyone and may
  lock it; otherwise each person may choose their own value.
  - `sidebar-accounts` (integer, 1 to 3, default 3): how many accounts the
    sidebar widget lists before it counts the rest as "+N more". The default
    and the ceiling are `COMPACT_ROWS`, the row cap the declared sidebar height
    was measured at, so no value can outgrow the widget.
  - `expected-providers` (OpenAI, GitHub Copilot, Claude Code; default all
    three): which providers the full page names when no account reports for
    them. Accounts of a provider left out are still shown when they report.
- The plugin reads its effective values from the host bridge
  (`settings.values`) on every bridge post.
- The defaults are the 1.1.0 behaviour: with them the sidebar renders every
  golden frame exactly as 1.1.0 did (`tests/fixtures/compact-1.1.0.json`), and
  the full page's connection and coverage lines say what 1.1.0 said.
- A bridge without settings (a host older than Stage 1, or a manifest
  installed without the schema) or with a value the plugin cannot read uses
  the built-in defaults, and the full page's connection line says so. A bad
  settings member never rejects the quota data.

## 1.1.0

One Usage Limits entry per provider account pool across Connectors.

## 1.0.0

Account-scoped provider quota windows through the host bridge.
