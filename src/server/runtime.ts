import pg from 'pg';
import { CoreHoldsClient } from '../core/coreHoldsClient.js';
import { runMigrations } from '../db/migrate.js';
import { BudgetsStore } from '../db/store.js';
import { BudgetEvaluatorService } from '../evaluator/evaluatorService.js';
import { createApiRouter } from './apiRouter.js';

export interface BudgetsBackendRuntime {
  handleApiRequest: ReturnType<typeof createApiRouter>;
  evaluator: BudgetEvaluatorService | null;
  close: () => Promise<void>;
}

/**
 * Bootstrap the optional PostgreSQL-backed Budgets runtime from environment:
 *  - `BUDGETS_DATABASE_URL`: isolated plugin PostgreSQL database (choice C5);
 *  - `BUDGETS_SECRET_KEY`: >=32-byte key encrypting per-Account `holds:write` credentials;
 *  - `USAGE_LIMITS_ASSERTION_KEY` (or `PLUGIN_ASSERTION_KEY`): >=32-byte HS256 key shared with Core;
 *  - `RELAYHALL_CORE_URL`: Core API base URL for `/connector-holds/*`;
 *  - `BUDGETS_EVALUATOR_INTERVAL_MS`: evaluator cadence (default 60000 ms; 0 disables background timer).
 */
export async function startBudgetsBackendFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<BudgetsBackendRuntime> {
  const dbUrl = (env.BUDGETS_DATABASE_URL ?? '').trim();
  const coreUrl = (env.RELAYHALL_CORE_URL ?? '').trim();
  const coreClient = new CoreHoldsClient({ coreUrl });

  let pool: pg.Pool | null = null;
  let store: BudgetsStore | null = null;
  let evaluator: BudgetEvaluatorService | null = null;

  if (dbUrl) {
    pool = new pg.Pool({
      connectionString: dbUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    await runMigrations(pool);
    store = new BudgetsStore(pool, env.BUDGETS_SECRET_KEY ?? '');
    evaluator = new BudgetEvaluatorService(store, coreClient, {
      logger: {
        warn: (msg) => console.warn(msg),
        error: (msg) => console.error(msg),
      },
    });
    const intervalMs = Number.parseInt(env.BUDGETS_EVALUATOR_INTERVAL_MS ?? '60000', 10);
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      evaluator.start(intervalMs);
      void evaluator.runPass().catch((err) => {
        const code = err instanceof Error ? err.name : 'EVALUATOR_PASS_ERROR';
        console.error(`[budgets-evaluator] initial pass failed (${code})`);
      });
    }
  }

  const handleApiRequest = createApiRouter({
    store,
    coreClient,
    evaluator,
    getAssertionKey: () => env.USAGE_LIMITS_ASSERTION_KEY || env.PLUGIN_ASSERTION_KEY,
  });

  return {
    handleApiRequest,
    evaluator,
    close: async () => {
      evaluator?.stop();
      if (pool) {
        await pool.end();
      }
    },
  };
}
