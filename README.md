# RelayHall Budgets & Usage Limits (`usage-limits`)

MIT-licensed `rh.plugin/1` plugin for [RelayHall](https://github.com/relayhall/relayhall) providing account-scoped provider quota windows, telemetry-backed token/cost/session budgets, and automated burn-rate holds (`usage.quotas`, `telemetry.sessions`).

OpenAI, GitHub Copilot, Claude Code, and Antigravity remain separate, including multiple accounts with identical labels. Unknown values never become zero; stale observations remain dated; unlike quota units are never added together.

## Capabilities (`1.8.0`)

- **Overview & Quotas + Budgets tabs:** Default **Overview** view renders account quota bars, Active Budgets summary, and 7-day session/model telemetry rollups (input, output, cached, reasoning, `all` tokens, duration, cost as Core reported it, and reporter health). Dedicated **Budgets** tab manages account, group, calendar, and telemetry budgets.
- **Antigravity transparency (`1.8.0`):** `antigravity` is registered as an expected provider and always reports `Unsupported` for provider quota bars ("Quota not available … This is not an error, and not zero usage") while supporting telemetry-based budgets.
- **Telemetry & `tokenKind: 'all'` budgets (`1.6.0–1.8.0`):** Supports quota-percent windows as well as telemetry measures (`all` tokens counting each token once, plus input/output/cached/cost/sessions) with hourly rollup caching, templates, and known pre-migration-`005` `all` undercount warnings.
- **Groups, calendars, overrides & warnings (`1.6.0–1.7.0`):** Group budgets, temporary overrides, quiet-hours reserve, calendar schedules, and configurable webhook warnings (refusing private/RFC1918 webhook targets).
- **Isolated PostgreSQL store (`migrations/001`–`005`):** Plugin-owned migrations manage `budgets_account_enrolments`, `budgets`, `budget_observations_cache`, `budget_telemetry_hours_cache`, `budget_evaluations`, and `budget_hold_actions` under an advisory lock and refuse to run against RelayHall Core's database (`principals` / `connector_holds`).
- **Per-Account hold Connector integration:** Stores each Account's one-time `holds:write` credential encrypted at rest (AES-256-GCM via `BUDGETS_SECRET_KEY`), reads `/connector-holds/holder/readings`, sets holds via `POST /connector-holds/batch-set`, and clears holds only on verified period reset (`reason: "reset"`) or budget removal (`reason: "budget-removed"`). Core `423`/`5xx`/network errors fail open.

## Sidebar Widget & Quota Display

The sidebar widget follows the host's Theme through its published plugin stylesheet and stays bounded: it lists every account (three lines each: remaining share bar colored by level and pace, pace pointer, and reset countdown), uses the transparent sidebar section frame (`ui.sidebar_widget.frame: "section"`), and grows to fit (`ui.sidebar_widget.grow`); a viewer may fold it with **"Show fewer"** to `sidebar-accounts` rows (`1..3`, default `3`). Optional `sidebar-grouping` collapses accounts into one row per provider drawn from the tightest account.

## Container & Development

Serves HTTP on port `3031` with `/health` (`Dockerfile`). Do not expose port `3031` directly on a public interface — run behind RelayHall's authenticated plugin proxy.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Set `BUDGETS_TEST_DATABASE_URL` to a disposable PostgreSQL 16 database to run the 6 PG16 integration suites alongside the `130` legacy contract tests and `12` unit/DOM Vitest suites (`62` tests). See [installation](docs/install.md) and [official provider evidence](docs/provider-support.md). No live collector is installed by this repository.

## License

MIT — see [LICENSE](LICENSE).
