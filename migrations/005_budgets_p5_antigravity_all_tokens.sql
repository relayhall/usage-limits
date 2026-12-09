-- Budgets plugin Slice P5 (Usage Limits 1.8.0): the Antigravity provider and the
-- `all` token kind (telemetry design v3 section 3.4 item 2, ratified E961(c)).
-- Owned strictly by the Budgets plugin in its own isolated PostgreSQL database;
-- never run against the RelayHall Core database. Replay-safe, no COMMIT.
--
-- What this migration does, and nothing else:
--   1. ADDS one column, budget_telemetry_hours_cache.all_tokens, with a constant
--      default (no table rewrite; an existing row reads 0, which the evaluator
--      treats as "not cached" and replaces with input + output as a floor).
--   2. WIDENS budgets_telemetry_selector_check so tokenKind may also be 'all'.
--   3. WIDENS the provider CHECK on budgets so provider may also be 'antigravity'.
-- Each widened CHECK admits every value its predecessor admitted plus exactly
-- one new value. No UPDATE, DELETE or backfill of any existing row.

ALTER TABLE budget_telemetry_hours_cache
  ADD COLUMN IF NOT EXISTS all_tokens DOUBLE PRECISION NOT NULL DEFAULT 0
    CONSTRAINT budget_telemetry_hours_cache_all_tokens_check CHECK (all_tokens >= 0);

ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_telemetry_selector_check;
ALTER TABLE budgets
  ADD CONSTRAINT budgets_telemetry_selector_check CHECK (
    (measure_kind = 'provider_quota' AND telemetry_selector IS NULL)
    OR (
      measure_kind = 'telemetry_tokens'
      AND telemetry_selector IS NOT NULL
      AND telemetry_selector->>'tokenKind' IN (
        'total', 'all', 'input', 'output', 'cached_read', 'cached_write', 'reasoning', 'tool'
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

-- 001 declared the provider CHECK inline, so its name is PostgreSQL's choice.
-- Find it the way 003 finds measure_kind: the one CHECK on budgets whose
-- definition names the provider column (provider_account_id is a different
-- word under \y). Anything other than exactly one match fails the migration.
DO $$
DECLARE
  matched text[];
BEGIN
  SELECT array_agg(conname ORDER BY conname)
    INTO matched
    FROM pg_constraint
   WHERE conrelid = 'budgets'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) ~* '\yprovider\y';
  IF matched IS NULL OR array_length(matched, 1) <> 1 THEN
    RAISE EXCEPTION 'budgets provider CHECK: expected exactly one, found %', COALESCE(array_length(matched, 1), 0);
  END IF;
  EXECUTE format('ALTER TABLE budgets DROP CONSTRAINT %I', matched[1]);
END $$;

ALTER TABLE budgets
  ADD CONSTRAINT budgets_provider_check CHECK (
    provider IN ('claude-code', 'openai', 'github-copilot', 'custom', 'antigravity')
  );
