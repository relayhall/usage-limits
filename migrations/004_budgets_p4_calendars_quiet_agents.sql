-- Budgets plugin Slice P4: working-day calendars, calendar-month vs rolling-30d,
-- plan start offset, quiet hours + reserve, and agents-only parity
-- (F15 Slice P4, ratified design E492: §4.2, §4.3, §6.5, §7, §8, C5, C6, C12, N10).
-- Owned strictly by the Budgets plugin in its own isolated PostgreSQL database;
-- replay-safe and idempotent. Never modifies 001..003 or RelayHall Core tables.

ALTER TABLE budgets
  ADD COLUMN IF NOT EXISTS working_days_weights JSONB,
  ADD COLUMN IF NOT EXISTS plan_start_offset_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_mode TEXT NOT NULL DEFAULT 'rolling_30d',
  ADD COLUMN IF NOT EXISTS quiet_hours_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS quiet_start_minute INTEGER,
  ADD COLUMN IF NOT EXISTS quiet_end_minute INTEGER,
  ADD COLUMN IF NOT EXISTS quiet_reserve_pct DOUBLE PRECISION;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_working_days_weights_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_working_days_weights_check CHECK (
      working_days_weights IS NULL OR (
        jsonb_typeof(working_days_weights) = 'array'
        AND jsonb_array_length(working_days_weights) = 7
        AND jsonb_typeof(working_days_weights->0) = 'number'
        AND jsonb_typeof(working_days_weights->1) = 'number'
        AND jsonb_typeof(working_days_weights->2) = 'number'
        AND jsonb_typeof(working_days_weights->3) = 'number'
        AND jsonb_typeof(working_days_weights->4) = 'number'
        AND jsonb_typeof(working_days_weights->5) = 'number'
        AND jsonb_typeof(working_days_weights->6) = 'number'
        AND (working_days_weights->>0)::double precision >= 0
        AND (working_days_weights->>1)::double precision >= 0
        AND (working_days_weights->>2)::double precision >= 0
        AND (working_days_weights->>3)::double precision >= 0
        AND (working_days_weights->>4)::double precision >= 0
        AND (working_days_weights->>5)::double precision >= 0
        AND (working_days_weights->>6)::double precision >= 0
        AND (
          (working_days_weights->>0)::double precision +
          (working_days_weights->>1)::double precision +
          (working_days_weights->>2)::double precision +
          (working_days_weights->>3)::double precision +
          (working_days_weights->>4)::double precision +
          (working_days_weights->>5)::double precision +
          (working_days_weights->>6)::double precision
        ) > 0
      )
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_plan_start_offset_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_plan_start_offset_check CHECK (
      plan_start_offset_pct >= 0 AND plan_start_offset_pct < 100
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_monthly_mode_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_monthly_mode_check CHECK (
      monthly_mode IN ('calendar_month', 'rolling_30d')
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_quiet_start_minute_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_quiet_start_minute_check CHECK (
      quiet_start_minute IS NULL OR (quiet_start_minute >= 0 AND quiet_start_minute <= 1439)
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_quiet_end_minute_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_quiet_end_minute_check CHECK (
      quiet_end_minute IS NULL OR (quiet_end_minute >= 0 AND quiet_end_minute <= 1439)
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_quiet_reserve_pct_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_quiet_reserve_pct_check CHECK (
      quiet_reserve_pct IS NULL OR (quiet_reserve_pct > 0 AND quiet_reserve_pct < 100)
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'budgets_quiet_hours_config_check' AND conrelid = 'budgets'::regclass
  ) THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_quiet_hours_config_check CHECK (
      NOT quiet_hours_enabled
      OR (
        quiet_start_minute IS NOT NULL
        AND quiet_end_minute IS NOT NULL
        AND quiet_start_minute <> quiet_end_minute
        AND quiet_reserve_pct IS NOT NULL
        AND quiet_reserve_pct > 0
        AND quiet_reserve_pct < 100
      )
    );
  END IF;
END $$;
