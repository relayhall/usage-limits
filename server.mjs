import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const publicRoot = fileURLToPath(new URL('./public/', import.meta.url));
const distRoot = fileURLToPath(new URL('./dist/', import.meta.url));

const publicFiles = {
  '/': 'index.html',
  '/budgets': 'index.html',
  '/avatar': 'index.html',
  '/index.html': 'index.html',
  '/ui.mjs': 'ui.mjs',
  '/view.mjs': 'view.mjs',
  '/resize.mjs': 'resize.mjs',
  '/model.mjs': 'model.mjs',
  '/overview.mjs': 'overview.mjs',
  '/style.css': 'style.css',
};

const compiledBrowserFiles = {
  '/budgets/frontend/budgetsEditor.js': 'frontend/budgetsEditor.js',
  '/budgets/shared/burnChart.js': 'shared/burnChart.js',
  '/budgets/shared/calculator.js': 'shared/calculator.js',
  '/budgets/shared/webhookUrl.js': 'shared/webhookUrl.js',
  '/budgets/shared/windowMatch.js': 'shared/windowMatch.js',
  '/budgets/shared/templates.js': 'shared/templates.js',
};

export function createAppHandler(options = {}) {
  const apiHandler = options.apiHandler ?? null;
  return async function appHandler(req, res) {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'",
    );

    if (apiHandler && (path === '/api' || path.startsWith('/api/'))) {
      const handled = await apiHandler(req, res);
      if (handled) return;
    }

    if (!['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(405);
      res.end();
      return;
    }

    if (path === '/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({status:'ok',service:'usage-limits',version:'1.8.0'}));
      return;
    }

    const pubFile = publicFiles[path];
    if (pubFile) {
      try {
        const body = await readFile(resolve(publicRoot, pubFile));
        res.setHeader(
          'Content-Type',
          pubFile.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : pubFile.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
        );
        res.end(req.method === 'HEAD' ? undefined : body);
      } catch {
        res.writeHead(500);
        res.end();
      }
      return;
    }

    const browserMod = compiledBrowserFiles[path];
    if (browserMod) {
      try {
        const body = await readFile(resolve(distRoot, browserMod));
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.end(req.method === 'HEAD' ? undefined : body);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  };
}

export const handler = createAppHandler();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { startBudgetsBackendFromEnv } = await import('./dist/server/runtime.js');
  const runtime = await startBudgetsBackendFromEnv(process.env);
  const server = createServer(createAppHandler({ apiHandler: runtime.handleApiRequest }));
  server.listen(Number(process.env.PORT || 3031), '0.0.0.0');
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.close(() => {
        runtime.close().finally(() => process.exit(0));
      });
    });
  }
}
