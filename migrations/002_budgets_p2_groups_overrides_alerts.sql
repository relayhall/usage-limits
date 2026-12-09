-- Budgets plugin Slice P2: connector groups, overrides, warnings, evaluator heartbeat
-- (F15 Slice P2, ratified design E492: C5, C7, C8, C10, C11, N2, N4, N5, N6, R2-N4, R2-N5, R2-N6).
-- Owned strictly by the Budgets plugin in its own isolated PostgreSQL database;
-- replay-safe and idempotent. Never modifies P3 telemetry columns.

CREATE TABLE IF NOT EXISTS budget_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  block_scope TEXT NOT NULL DEFAULT 'ahead_member' CHECK (block_scope IN ('ahead_member', 'whole_group')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_budget_groups_account
  ON budget_groups (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS budget_group_members (
  group_id UUID NOT NULL REFERENCES budget_groups(id) ON DELETE CASCADE,
  account_id UUID NOT NULL,
  connector_id UUID NOT NULL,
  connector_label TEXT CHECK (connector_label IS NULL OR char_length(connector_label) <= 160),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, connector_id)
);

CREATE INDEX IF NOT EXISTS idx_budget_group_members_account_connector
  ON budget_group_members (account_id, connector_id);

ALTER TABLE budgets ALTER COLUMN connector_id DROP NOT NULL;

ALTER TABLE budgets ADD COLUMN IF NOT EXISTS owner_kind TEXT NOT NULL DEFAULT 'connector';
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES budget_groups(id) ON DELETE CASCADE;
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS webhook_url TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'budgets_owner_kind_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_owner_kind_check
      CHECK (owner_kind IN ('connector', 'group'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'budgets_owner_target_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_owner_target_check
      CHECK (
        (owner_kind = 'connector' AND connector_id IS NOT NULL AND group_id IS NULL)
        OR (owner_kind = 'group' AND group_id IS NOT NULL AND connector_id IS NULL)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'budgets_webhook_url_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_webhook_url_check
      CHECK (webhook_url IS NULL OR (char_length(webhook_url) <= 512 AND webhook_url LIKE 'https://%'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_budgets_account_group
  ON budgets (account_id, group_id) WHERE group_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS budget_member_holds (
  budget_id UUID NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  connector_id UUID NOT NULL,
  account_id UUID NOT NULL,
  core_hold_id UUID,
  hold_reason_code TEXT CHECK (hold_reason_code IS NULL OR char_length(hold_reason_code) <= 64),
  held_at_used_pct DOUBLE PRECISION,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (budget_id, connector_id)
);

CREATE INDEX IF NOT EXISTS idx_budget_member_holds_account_connector
  ON budget_member_holds (account_id, connector_id);

ALTER TABLE budget_evaluations ALTER COLUMN connector_id DROP NOT NULL;
ALTER TABLE budget_evaluations ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES budget_groups(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS budget_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  budget_id UUID NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  override_kind TEXT NOT NULL CHECK (override_kind IN ('snooze_warnings', 'allowance_override', 'release_request')),
  actor_id UUID NOT NULL,
  actor_is_admin BOOLEAN NOT NULL DEFAULT false,
  extra_pct DOUBLE PRECISION CHECK (extra_pct IS NULL OR (extra_pct > 0 AND extra_pct <= 1000)),
  extra_amount DOUBLE PRECISION CHECK (extra_amount IS NULL OR extra_amount > 0),
  duration_hours DOUBLE PRECISION NOT NULL CHECK (duration_hours > 0 AND duration_hours <= 168),
  expires_at TIMESTAMPTZ NOT NULL,
  core_hold_id UUID,
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_budget_overrides_budget_active
  ON budget_overrides (budget_id, expires_at DESC) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_budget_overrides_account_time
  ON budget_overrides (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS budget_warnings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  budget_id UUID REFERENCES budgets(id) ON DELETE CASCADE,
  warning_kind TEXT NOT NULL CHECK (warning_kind IN ('ahead_of_plan', 'pool_runway', 'evaluator_stale')),
  since TIMESTAMPTZ NOT NULL,
  seen_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  summary TEXT NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 500),
  webhook_sent_for_since TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_budget_warnings_account_active
  ON budget_warnings (account_id, resolved_at, seen_at, since DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_warnings_open_episode
  ON budget_warnings (account_id, COALESCE(budget_id, '00000000-0000-0000-0000-000000000000'::uuid), warning_kind)
  WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS budgets_evaluator_heartbeat (
  singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
  last_pass_at TIMESTAMPTZ NOT NULL,
  accounts_processed INTEGER NOT NULL DEFAULT 0 CHECK (accounts_processed >= 0),
  last_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (last_duration_ms >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
