-- Budgets plugin store foundation (F15 Slice P1, ratified design E492, choice C5).
-- Owned strictly by the Budgets plugin in its own isolated PostgreSQL database;
-- never run against the RelayHall Core database. Replay-safe.

CREATE TABLE IF NOT EXISTS budgets_account_enrolments (
  account_id UUID PRIMARY KEY,
  hold_connector_id UUID,
  key_hint TEXT NOT NULL CHECK (char_length(key_hint) BETWEEN 1 AND 64),
  credential_ciphertext BYTEA NOT NULL CHECK (octet_length(credential_ciphertext) > 0),
  credential_iv BYTEA NOT NULL CHECK (octet_length(credential_iv) = 12),
  credential_tag BYTEA NOT NULL CHECK (octet_length(credential_tag) = 16),
  key_id TEXT NOT NULL DEFAULT 'v1' CHECK (char_length(key_id) BETWEEN 1 AND 32),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'invalid')),
  last_read_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  linked_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  connector_id UUID NOT NULL,
  connector_label TEXT CHECK (connector_label IS NULL OR char_length(connector_label) <= 160),
  provider TEXT NOT NULL CHECK (provider IN ('claude-code', 'openai', 'github-copilot', 'custom')),
  provider_account_id TEXT CHECK (provider_account_id IS NULL OR char_length(provider_account_id) BETWEEN 1 AND 128),
  measure_kind TEXT NOT NULL DEFAULT 'provider_quota' CHECK (measure_kind IN ('provider_quota')),
  window_selector JSONB NOT NULL,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('provider_reset', 'daily', 'weekly', 'monthly', 'custom_days')),
  custom_period_days DOUBLE PRECISION CHECK (custom_period_days IS NULL OR (custom_period_days > 0 AND custom_period_days <= 366)),
  anchor_at TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'UTC' CHECK (char_length(btrim(timezone)) BETWEEN 1 AND 80),
  allowance_pct DOUBLE PRECISION NOT NULL DEFAULT 100 CHECK (allowance_pct > 0 AND allowance_pct <= 100),
  burn_plan_mode TEXT NOT NULL CHECK (burn_plan_mode IN ('pace_percent', 'target_days')),
  pace_percent DOUBLE PRECISION NOT NULL CHECK (pace_percent > 0 AND pace_percent <= 10000),
  target_days DOUBLE PRECISION NOT NULL CHECK (target_days > 0 AND target_days <= 366),
  warn_margin_pts DOUBLE PRECISION CHECK (warn_margin_pts IS NULL OR (warn_margin_pts > 0 AND warn_margin_pts <= 100)),
  block_margin_pts DOUBLE PRECISION CHECK (block_margin_pts IS NULL OR (block_margin_pts > 0 AND block_margin_pts <= 100)),
  burst_enabled BOOLEAN NOT NULL DEFAULT true,
  burst_window_hours DOUBLE PRECISION NOT NULL DEFAULT 3 CHECK (burst_window_hours > 0 AND burst_window_hours <= 168),
  burst_day_fraction DOUBLE PRECISION NOT NULL DEFAULT 0.5 CHECK (burst_day_fraction > 0 AND burst_day_fraction <= 10),
  action_on_block TEXT NOT NULL DEFAULT 'hold_connector' CHECK (action_on_block IN ('hold_connector', 'warn_only')),
  agents_only BOOLEAN NOT NULL DEFAULT false,
  enabled BOOLEAN NOT NULL DEFAULT true,
  current_state TEXT NOT NULL DEFAULT 'not_measured' CHECK (current_state IN ('on_plan', 'warning', 'blocked', 'stale', 'not_measured')),
  last_evaluated_at TIMESTAMPTZ,
  last_observed_at TIMESTAMPTZ,
  last_used_pct DOUBLE PRECISION,
  last_expected_pct DOUBLE PRECISION,
  last_burst_delta_pct DOUBLE PRECISION,
  last_resets_at TIMESTAMPTZ,
  active_hold_id UUID,
  active_hold_reason_code TEXT CHECK (active_hold_reason_code IS NULL OR char_length(active_hold_reason_code) <= 64),
  held_at_used_pct DOUBLE PRECISION,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT budgets_custom_period_check CHECK (
    (period_kind = 'custom_days' AND custom_period_days IS NOT NULL)
    OR (period_kind <> 'custom_days' AND custom_period_days IS NULL)
  ),
  CONSTRAINT budgets_margin_order_check CHECK (
    warn_margin_pts IS NULL OR block_margin_pts IS NULL OR warn_margin_pts < block_margin_pts
  )
);

CREATE INDEX IF NOT EXISTS idx_budgets_account_connector ON budgets (account_id, connector_id);
CREATE INDEX IF NOT EXISTS idx_budgets_account_enabled ON budgets (account_id, enabled);

CREATE TABLE IF NOT EXISTS budget_observations_cache (
  account_id UUID NOT NULL,
  connector_id UUID NOT NULL,
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  window_label TEXT,
  used DOUBLE PRECISION NOT NULL CHECK (used >= 0),
  limit_val DOUBLE PRECISION NOT NULL CHECK (limit_val > 0),
  unit TEXT NOT NULL CHECK (unit IN ('percent', 'requests', 'tokens', 'credits')),
  duration_minutes INTEGER CHECK (duration_minutes IS NULL OR (duration_minutes > 0 AND duration_minutes <= 527040)),
  resets_at TIMESTAMPTZ,
  observed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (account_id, connector_id, provider, provider_account_id, window_id, observed_at)
);

CREATE INDEX IF NOT EXISTS idx_budget_observations_lookup
  ON budget_observations_cache (account_id, connector_id, observed_at);

CREATE TABLE IF NOT EXISTS budget_evaluations (
  id BIGSERIAL PRIMARY KEY,
  budget_id UUID NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  account_id UUID NOT NULL,
  connector_id UUID NOT NULL,
  evaluated_at TIMESTAMPTZ NOT NULL,
  previous_state TEXT NOT NULL CHECK (previous_state IN ('on_plan', 'warning', 'blocked', 'stale', 'not_measured')),
  next_state TEXT NOT NULL CHECK (next_state IN ('on_plan', 'warning', 'blocked', 'stale', 'not_measured')),
  reason_code TEXT CHECK (reason_code IS NULL OR char_length(reason_code) <= 64),
  reason_text TEXT CHECK (reason_text IS NULL OR char_length(reason_text) <= 300),
  used_pct DOUBLE PRECISION,
  expected_pct DOUBLE PRECISION,
  ahead_pct DOUBLE PRECISION,
  warn_line_pct DOUBLE PRECISION,
  block_line_pct DOUBLE PRECISION,
  burst_delta_pct DOUBLE PRECISION,
  burst_limit_pct DOUBLE PRECISION,
  extra_share_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  reset_detected BOOLEAN NOT NULL DEFAULT false,
  stale BOOLEAN NOT NULL DEFAULT false,
  core_read_degraded BOOLEAN NOT NULL DEFAULT false,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_budget_evaluations_budget_time
  ON budget_evaluations (budget_id, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS idx_budget_evaluations_account_time
  ON budget_evaluations (account_id, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS budget_hold_actions (
  id BIGSERIAL PRIMARY KEY,
  account_id UUID NOT NULL,
  budget_id UUID REFERENCES budgets(id) ON DELETE SET NULL,
  connector_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('set', 'clear')),
  reason_code TEXT NOT NULL CHECK (char_length(reason_code) BETWEEN 1 AND 64),
  reason_text TEXT CHECK (reason_text IS NULL OR char_length(reason_text) <= 300),
  new_crossing BOOLEAN NOT NULL DEFAULT false,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'kept', 'refused_released_until', 'failed_open', 'refused_other')),
  http_status INTEGER,
  core_hold_id UUID,
  error_code TEXT CHECK (error_code IS NULL OR char_length(error_code) <= 80),
  error_detail TEXT CHECK (error_detail IS NULL OR char_length(error_detail) <= 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_budget_hold_actions_account_time
  ON budget_hold_actions (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_budget_hold_actions_connector_time
  ON budget_hold_actions (connector_id, created_at DESC);
