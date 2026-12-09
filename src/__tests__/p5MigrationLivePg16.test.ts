/**
 * Live PostgreSQL 16: plugin migration 005 (Usage Limits 1.8.0).
 *
 * Two databases of its own, created and dropped here (never the shared test
 * database, whose other suites replay 003 by hand):
 *  - FRESH: 001..005 apply in one run; the new column, the widened CHECKs and
 *    their refusals are what 005 says.
 *  - PREVIOUS VERSION: 001..004 apply (= the 1.7.0 schema), every table is
 *    seeded, then the full runner applies ONLY 005. Proof that no existing row
 *    changed: for every table, every row's (ctid, xmin, md5 of its 1.7.0
 *    columns) is identical before and after, the row counts are identical, and
 *    no table's relfilenode moved (no rewrite). A control mutates one row in a
 *    scratch copy of the same comparison to show the detector fires.
 *
 * Needs BUDGETS_TEST_DATABASE_URL on 127.0.0.1/localhost with CREATEDB rights;
 * skipped otherwise, like every other live suite here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { extractTokenCount } from '../evaluator/evaluateBudget.js';

const TEST_DB_URL = (process.env.BUDGETS_TEST_DATABASE_URL ?? '').trim();
const describeLive = TEST_DB_URL ? describe : describe.skip;

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');
const M005 = '005_budgets_p5_antigravity_all_tokens.sql';
const PREVIOUS = [
  '001_budgets_p1_foundation.sql',
  '002_budgets_p2_groups_overrides_alerts.sql',
  '003_budgets_p3_telemetry_and_templates.sql',
  '004_budgets_p4_calendars_quiet_agents.sql',
];

const ACCOUNT = '55555555-5555-4555-8555-555555555555';
const CONN = '55555555-1111-4111-8111-111111111111';
const CONN_2 = '55555555-2222-4222-8222-222222222222';
const SECRET_KEY = 'p5-live-pg16-secret-encryption-key-32bytes!!';

type Snapshot = Map<string, { columns: string[]; relfilenode: string; rows: Map<string, string> }>;

/** Every base table in public, with its columns as of NOW, its relfilenode and every row's (ctid, xmin) -> md5. */
async function snapshot(pool: pg.Pool, columnsFrom?: Snapshot): Promise<Snapshot> {
  const tables = await pool.query<{ t: string }>(
    `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`,
  );
  const out: Snapshot = new Map();
  for (const { t } of tables.rows) {
    const cols = columnsFrom?.get(t)?.columns ?? (await pool.query<{ c: string }>(
      `SELECT attname AS c FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
      [t],
    )).rows.map((r) => r.c);
    const node = await pool.query<{ n: string }>(`SELECT relfilenode::text AS n FROM pg_class WHERE oid = $1::regclass`, [t]);
    const list = cols.map((c) => pg.escapeIdentifier(c)).join(', ');
    const rows = await pool.query<{ k: string; h: string }>(
      `SELECT ctid::text || '/' || xmin::text AS k, md5(row_to_json(r)::text) AS h
         FROM (SELECT ctid, xmin, ${list} FROM ${pg.escapeIdentifier(t)}) s,
              LATERAL (SELECT ${cols.map((c) => 's.' + pg.escapeIdentifier(c)).join(', ')}) r`,
    );
    out.set(t, { columns: cols, relfilenode: node.rows[0].n, rows: new Map(rows.rows.map((r) => [r.k, r.h])) });
  }
  return out;
}

/** The tables, counts and row keys/hashes that differ between two snapshots of the SAME columns. */
function differences(before: Snapshot, after: Snapshot): string[] {
  const out: string[] = [];
  for (const [t, b] of before) {
    const a = after.get(t);
    if (!a) { out.push(`${t}: table gone`); continue; }
    if (a.relfilenode !== b.relfilenode) out.push(`${t}: rewritten (relfilenode ${b.relfilenode} -> ${a.relfilenode})`);
    if (a.rows.size !== b.rows.size) out.push(`${t}: rows ${b.rows.size} -> ${a.rows.size}`);
    for (const [k, h] of b.rows) {
      if (!a.rows.has(k)) out.push(`${t}: row ${k} moved or gone`);
      else if (a.rows.get(k) !== h) out.push(`${t}: row ${k} changed`);
    }
  }
  return out;
}

async function seedPrevious(pool: pg.Pool): Promise<void> {
  // Every 1.7.0 table that matters to 005 gets rows, and the rest get what a real install has.
  await pool.query(
    `INSERT INTO budgets_account_enrolments (account_id, hold_connector_id, key_hint, credential_ciphertext, credential_iv, credential_tag, linked_by)
     VALUES ($1::uuid, $2::uuid, 'rh_…hint', '\\x01'::bytea, decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), $1::uuid)`,
    [ACCOUNT, CONN_2],
  );
  const budgets = [
    ['Quota weekly', 'claude-code', 'provider_quota', null, null],
    ['Codex weekly', 'openai', 'provider_quota', null, null],
    ['Tokens total', 'custom', 'telemetry_tokens', '{"tokenKind":"total"}', 5000],
    ['Tokens cached', 'github-copilot', 'telemetry_tokens', '{"tokenKind":"cached_read"}', 9000],
    ['Requests', 'custom', 'telemetry_requests', '{}', 300],
    ['Cost', 'custom', 'telemetry_cost', '{"currency":"USD"}', 12.5],
  ] as const;
  for (const [name, provider, measure, selector, amount] of budgets) {
    await pool.query(
      `INSERT INTO budgets (account_id, name, connector_id, provider, measure_kind, telemetry_selector, allowance_amount,
                            window_selector, period_kind, burn_plan_mode, pace_percent, target_days, created_by,
                            working_days_weights, quiet_hours_enabled, quiet_start_minute, quiet_end_minute, quiet_reserve_pct)
       VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6::jsonb, $7, $8::jsonb, 'weekly', 'pace_percent', 100, 7, $1::uuid,
               '[0,1,1,1,1,1,0]'::jsonb, true, 1320, 360, 10)`,
      [ACCOUNT, name, CONN, provider, measure, selector, amount,
        measure === 'provider_quota' ? '{"mode":"provider_weekly"}' : '{"mode":"telemetry"}'],
    );
  }
  await pool.query(
    `INSERT INTO budget_observations_cache (account_id, connector_id, provider, provider_account_id, window_id, window_label, used, limit_val, unit, resets_at, observed_at)
     VALUES ($1::uuid, $2::uuid, 'claude-code', 'acct-1', 'seven_day', 'Weekly', 41, 100, 'percent', '2026-11-30T00:00:00Z', '2026-11-23T12:00:00Z')`,
    [ACCOUNT, CONN],
  );
  for (let h = 0; h < 24; h += 1) {
    await pool.query(
      `INSERT INTO budget_telemetry_hours_cache (account_id, connector_id, hour_utc, events, requests, input_tokens, output_tokens,
                                                 cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens, total_tokens)
       VALUES ($1::uuid, $2::uuid, '2026-11-23T00:00:00Z'::timestamptz + make_interval(hours => $3), 3, 3, 100 * $3, 20 * $3, 900, 0, 5, 0, 120 * $3)`,
      [ACCOUNT, CONN, h],
    );
  }
  await pool.query(
    `INSERT INTO budget_telemetry_cost_cache (account_id, connector_id, hour_utc, currency, basis, amount, events)
     VALUES ($1::uuid, $2::uuid, '2026-11-23T05:00:00Z', 'USD', 'estimated', 0.42, 2)`,
    [ACCOUNT, CONN],
  );
  const budgetId = (await pool.query<{ id: string }>(`SELECT id FROM budgets WHERE name = 'Tokens total'`)).rows[0].id;
  await pool.query(
    `INSERT INTO budget_evaluations (budget_id, account_id, connector_id, evaluated_at, previous_state, next_state, reason_code, used_pct, used_amount)
     VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-11-23T12:00:00Z', 'not_measured', 'on_plan', 'ON_PLAN', 12.5, 625)`,
    [budgetId, ACCOUNT, CONN],
  );
  await pool.query(
    `INSERT INTO budget_hold_actions (account_id, budget_id, connector_id, action, reason_code, outcome)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'set', 'budget-burst', 'applied')`,
    [ACCOUNT, budgetId, CONN],
  );
}

describeLive('Live PostgreSQL 16: plugin migration 005 (Usage Limits 1.8.0)', () => {
  let admin: pg.Pool;
  const suffix = crypto.randomBytes(4).toString('hex');
  const names = { fresh: `ul_p5_fresh_${suffix}`, prev: `ul_p5_prev_${suffix}` };
  const pools: Record<string, pg.Pool> = {};
  const urlFor = (db: string) => { const u = new URL(TEST_DB_URL); u.pathname = '/' + db; return u.toString(); };

  beforeAll(async () => {
    const parsed = new URL(TEST_DB_URL);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw new Error(`Refusing non-local test DB host: ${parsed.hostname}`);
    admin = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
    for (const db of Object.values(names)) {
      await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(db)}`);
    }
    pools.fresh = new pg.Pool({ connectionString: urlFor(names.fresh), max: 4 });
    pools.prev = new pg.Pool({ connectionString: urlFor(names.prev), max: 4 });
  });

  afterAll(async () => {
    for (const p of Object.values(pools)) await p.end().catch(() => undefined);
    for (const db of Object.values(names)) {
      await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(db)} WITH (FORCE)`).catch(() => undefined);
    }
    await admin.end();
  });

  it('there is exactly ONE new migration, numbered 005, after the four 1.7.0 ones', async () => {
    const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toEqual([...PREVIOUS, M005]);
  });

  it('005 holds no UPDATE, DELETE, INSERT, TRUNCATE, DROP TABLE/COLUMN, type change or COMMIT', async () => {
    const sql = (await fs.readFile(path.join(MIGRATIONS_DIR, M005), 'utf8'))
      .split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    for (const forbidden of [/\bUPDATE\b/i, /\bDELETE\b/i, /\bINSERT\b/i, /\bTRUNCATE\b/i, /\bDROP\s+(TABLE|COLUMN|INDEX)\b/i,
      /\bALTER\s+COLUMN\b/i, /\bTYPE\b/i, /\bCOMMIT\b/i, /\bRENAME\b/i]) {
      expect(sql, String(forbidden)).not.toMatch(forbidden);
    }
    // The only DROPs are of the two CHECKs it widens.
    const drops = sql.match(/DROP\s+CONSTRAINT[^;]*/gi) ?? [];
    expect(drops).toEqual(['DROP CONSTRAINT IF EXISTS budgets_telemetry_selector_check', 'DROP CONSTRAINT %I\', matched[1])']);
  });

  it('FRESH: 001..005 apply in one run, then a second run applies nothing', async () => {
    const pool = pools.fresh;
    const first = await runMigrations(pool);
    expect(first.applied).toEqual([...PREVIOUS, M005]);
    const second = await runMigrations(pool);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([...PREVIOUS, M005]);

    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'budget_telemetry_hours_cache' AND column_name = 'all_tokens'`,
    );
    expect(col.rows).toEqual([{ data_type: 'double precision', is_nullable: 'NO', column_default: '0' }]);

    const checks = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'budgets'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* '\\yprovider\\y'`,
    );
    expect(checks.rows.map((r) => r.conname)).toEqual(['budgets_provider_check']);
  });

  it('FRESH: the widened CHECKs admit antigravity and all, and still refuse anything else', async () => {
    const pool = pools.fresh;
    const insert = (provider: string, measure: string, selector: string | null, amount: number | null) => pool.query(
      `INSERT INTO budgets (account_id, name, connector_id, provider, measure_kind, telemetry_selector, allowance_amount,
                            window_selector, period_kind, burn_plan_mode, pace_percent, target_days, created_by)
       VALUES ($1::uuid, 'check', $2::uuid, $3, $4, $5::jsonb, $6, '{"mode":"telemetry"}'::jsonb, 'daily', 'pace_percent', 100, 1, $1::uuid)`,
      [ACCOUNT, CONN, provider, measure, selector, amount],
    );
    await expect(insert('antigravity', 'telemetry_tokens', '{"tokenKind":"all"}', 1000)).resolves.toBeDefined();
    for (const kind of ['total', 'input', 'output', 'cached_read', 'cached_write', 'reasoning', 'tool']) {
      await expect(insert('claude-code', 'telemetry_tokens', `{"tokenKind":"${kind}"}`, 1000)).resolves.toBeDefined();
    }
    for (const provider of ['claude-code', 'openai', 'github-copilot', 'custom']) {
      await expect(insert(provider, 'telemetry_requests', '{}', 10)).resolves.toBeDefined();
    }
    await expect(insert('gemini', 'telemetry_tokens', '{"tokenKind":"all"}', 1000)).rejects.toThrow(/budgets_provider_check/);
    await expect(insert('antigravity', 'telemetry_tokens', '{"tokenKind":"everything"}', 1000)).rejects.toThrow(/budgets_telemetry_selector_check/);
    await expect(pool.query(
      `INSERT INTO budget_telemetry_hours_cache (account_id, connector_id, hour_utc, all_tokens) VALUES ($1::uuid, $2::uuid, now(), -1)`,
      [ACCOUNT, CONN],
    )).rejects.toThrow(/budget_telemetry_hours_cache_all_tokens_check/);
  });

  it('FRESH: the store caches and reads back allTokens, and an Antigravity all-tokens budget round-trips', async () => {
    const store = new BudgetsStore(pools.fresh, SECRET_KEY);
    await store.cacheTelemetryRollups(ACCOUNT, {
      from: null, to: null, clock: 'observed_at', truncated: false, rejectedCostRows: 0, cost: [],
      hours: [{
        connectorId: CONN, hour: '2026-11-24T09:00:00.000Z', events: 2, requests: 2, inputTokens: 300, outputTokens: 40,
        cachedReadTokens: 4000, cachedWriteTokens: 0, reasoningTokens: 0, toolTokens: 0, totalTokens: 340, allTokens: 4340,
      }],
    });
    const hours = await store.listCachedTelemetryHours(ACCOUNT, '2026-11-24T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
    expect(hours).toHaveLength(1);
    expect(hours[0]).toMatchObject({ totalTokens: 340, allTokens: 4340 });
    expect(extractTokenCount(hours[0], 'all')).toBe(4340);

    const created = await store.createBudget(ACCOUNT, ACCOUNT, {
      name: 'Antigravity all tokens', connectorId: CONN, provider: 'antigravity', measureKind: 'telemetry_tokens',
      telemetrySelector: { tokenKind: 'all' }, allowanceAmount: 2_000_000, periodKind: 'weekly',
    });
    expect(created.provider).toBe('antigravity');
    expect(created.telemetrySelector).toEqual({ tokenKind: 'all' });
    await expect(store.createBudget(ACCOUNT, ACCOUNT, {
      name: 'Antigravity quota', connectorId: CONN, provider: 'antigravity', measureKind: 'provider_quota', periodKind: 'weekly',
    })).rejects.toMatchObject({ code: 'BUDGET_PROVIDER_QUOTA_UNSUPPORTED' });
  });

  it('PREVIOUS VERSION: 005 on a seeded 1.7.0 database changes no existing row and rewrites no table', async () => {
    const pool = pools.prev;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ul-p5-prev-'));
    try {
      for (const f of PREVIOUS) await fs.copyFile(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
      expect((await runMigrations(pool, dir)).applied).toEqual(PREVIOUS);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    await seedPrevious(pool);
    const before = await snapshot(pool);
    const total = [...before.values()].reduce((n, t) => n + t.rows.size, 0);
    expect(before.get('budgets')!.rows.size).toBe(6);
    expect(before.get('budget_telemetry_hours_cache')!.rows.size).toBe(24);
    expect(total).toBeGreaterThanOrEqual(6 + 24 + 1 + 1 + 1 + 1 + 1 + 4);

    const run = await runMigrations(pool);
    expect(run.applied).toEqual([M005]);
    expect(run.skipped).toEqual(PREVIOUS);

    // Same 1.7.0 columns, read again: identical rows, same physical places, same xmin, no rewrite.
    const after = await snapshot(pool, before);
    const ledger = after.get('budgets_schema_migrations')!;
    expect(ledger.rows.size).toBe(before.get('budgets_schema_migrations')!.rows.size + 1);
    const diff = differences(before, after).filter((d) => !d.startsWith('budgets_schema_migrations: rows'));
    expect(diff).toEqual([]);

    // The new column reads its constant default on every existing row; no value was computed or copied.
    const zeros = await pool.query<{ n: string; z: string }>(
      `SELECT count(*)::text AS n, count(*) FILTER (WHERE all_tokens = 0)::text AS z FROM budget_telemetry_hours_cache`,
    );
    expect(zeros.rows[0]).toEqual({ n: '24', z: '24' });
    // And an existing budget still validates under the widened CHECKs (they admit what they admitted).
    await expect(pool.query(`ALTER TABLE budgets VALIDATE CONSTRAINT budgets_provider_check`)).resolves.toBeDefined();
  });

  it('CONTROL: the row comparison detects one changed row and a rewritten table', async () => {
    const pool = pools.prev;
    const before = await snapshot(pool);
    await pool.query(`UPDATE budget_telemetry_hours_cache SET events = events WHERE hour_utc = '2026-11-23T03:00:00Z'`);
    const touched = differences(before, await snapshot(pool, before));
    expect(touched.some((d) => d.startsWith('budget_telemetry_hours_cache: row') )).toBe(true);
    const mid = await snapshot(pool);
    await pool.query(`VACUUM FULL budget_observations_cache`);
    const rewritten = differences(mid, await snapshot(pool, mid));
    expect(rewritten.some((d) => d.startsWith('budget_observations_cache: rewritten'))).toBe(true);
  });
});
