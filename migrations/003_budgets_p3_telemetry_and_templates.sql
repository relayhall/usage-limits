-- Budgets plugin telemetry measures and hourly rollup caches (F15 Slice P3,
-- ratified design E492 §3.3, §4.2, §7, §9, N7, N8; choice C5).
-- Owned strictly by the Budgets plugin in its own isolated PostgreSQL database;
-- never run against the RelayHall Core database. Replay-safe & idempotent.
-- Migration seam: P2 owns 002_* (`budget_groups`, `budget_overrides`); P3 owns 003_*.

ALTER TABLE budgets
  ADD COLUMN IF NOT EXISTS telemetry_selector JSONB,
  ADD COLUMN IF NOT EXISTS allowance_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS last_used_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS held_at_used_amount DOUBLE PRECISION;

DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'budgets'::regclass
       AND contype = 'c'
       AND (
         conname IN (
           'budgets_measure_kind_check',
           'budgets_allowance_amount_check',
           'budgets_telemetry_allowance_check',
           'budgets_telemetry_selector_check'
         )
         OR pg_get_constraintdef(oid) ~* '\ymeasure_kind\y'
       )
  LOOP
    EXECUTE format('ALTER TABLE budgets DROP CONSTRAINT %I', c_name);
  END LOOP;
END $$;

ALTER TABLE budgets
  ADD CONSTRAINT budgets_measure_kind_check CHECK (
    measure_kind IN ('provider_quota', 'telemetry_tokens', 'telemetry_requests', 'telemetry_cost')
  ),
  ADD CONSTRAINT budgets_allowance_amount_check CHECK (
    allowance_amount IS NULL OR allowance_amount > 0
  ),
  ADD CONSTRAINT budgets_telemetry_allowance_check CHECK (
    measure_kind = 'provider_quota' OR (allowance_amount IS NOT NULL AND allowance_amount > 0)
  ),
  ADD CONSTRAINT budgets_telemetry_selector_check CHECK (
    (measure_kind = 'provider_quota' AND telemetry_selector IS NULL)
    OR (
      measure_kind = 'telemetry_tokens'
      AND telemetry_selector IS NOT NULL
      AND telemetry_selector->>'tokenKind' IN (
        'total', 'input', 'output', 'cached_read', 'cached_write', 'reasoning', 'tool'
      )
    )
    OR (
      measure_kind = 'telemetry_requests'
      AND (telemetry_selector IS NULL OR jsonb_typeof(telemetry_selector) = 'object')
    )
    OR (
      measure_kind = 'telemetry_cost'
      AND telemetry_selector IS NOT NULL
      AND (telemetry_selector->>'currency') ~ '^[A-Z]{3}$'
    )
  );

ALTER TABLE budget_evaluations
  ADD COLUMN IF NOT EXISTS used_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS allowance_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS burst_delta_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS burst_limit_amount DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS extra_amount DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS budget_telemetry_hours_cache (
  account_id UUID NOT NULL,
  connector_id UUID NOT NULL,
  hour_utc TIMESTAMPTZ NOT NULL,
  events DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (events >= 0),
  requests DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (requests >= 0),
  input_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_read_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (cached_read_tokens >= 0),
  cached_write_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (cached_write_tokens >= 0),
  reasoning_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  tool_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (tool_tokens >= 0),
  total_tokens DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, connector_id, hour_utc)
);

CREATE INDEX IF NOT EXISTS idx_budget_telemetry_hours_lookup
  ON budget_telemetry_hours_cache (account_id, connector_id, hour_utc);

CREATE TABLE IF NOT EXISTS budget_telemetry_cost_cache (
  account_id UUID NOT NULL,
  connector_id UUID NOT NULL,
  hour_utc TIMESTAMPTZ NOT NULL,
  currency TEXT NOT NULL CHECK (char_length(currency) BETWEEN 1 AND 32),
  basis TEXT NOT NULL DEFAULT 'estimated' CHECK (char_length(btrim(basis)) BETWEEN 1 AND 32),
  amount DOUBLE PRECISION NOT NULL CHECK (amount >= 0),
  events DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (events >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, connector_id, hour_utc, currency, basis)
);

CREATE INDEX IF NOT EXISTS idx_budget_telemetry_cost_lookup
  ON budget_telemetry_cost_cache (account_id, connector_id, hour_utc);
