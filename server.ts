import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApiRouter } from './src/server/api.ts';
import { WorkforceStore, workforceStore } from './src/server/store.ts';
import { coreBridge } from './src/server/coreBridge.ts';
import { openHandsBridge } from './src/server/openHandsBridge.ts';
import { createOpenHandsProxyHandlers } from './src/server/openHandsProxy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createServerApp(store: WorkforceStore = workforceStore) {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Permissive CORS & Iframe embedding headers (AI Studio Webview, Google AI Studio preview, Localhost)
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Content-Security-Policy', "frame-ancestors *");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Serve preserved Agent WASP static icons & brand assets
  const staticDir = path.resolve(__dirname, 'public', 'static');
  if (fs.existsSync(staticDir)) {
    app.use('/static', express.static(staticDir));
  }

  // Health probe with Python Core + OpenHands Agent Server bridge telemetry
  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      service: 'agent-wasp-workforce',
      core_bridge: coreBridge.getStatus(),
      openhands_bridge: openHandsBridge.getStatus(),
      timestamp: new Date().toISOString(),
    });
  });

  // Canonical versioned Workforce Management API
  app.use('/api/v1', createApiRouter(store));

  // OpenHands Agent Server & Automation Ingress Proxy (RBAC -> X-Session-API-Key)
  const ohProxy = createOpenHandsProxyHandlers();
  app.use('/api/oh', ohProxy.agentServerMiddleware);
  app.use('/api/automation', ohProxy.automationMiddleware);

  return app;
}

async function startServer() {
  const app = createServerApp();
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3001;
  const host = '0.0.0.0';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Sync with Python Agent Core (http://127.0.0.1:1434) on startup
  try {
    await coreBridge.syncAgents(workforceStore);
    await coreBridge.syncTasks(workforceStore);
    console.log('[CoreBridge] Initial sync with Python core completed.');
  } catch (e) {
    console.warn('[CoreBridge] Python core initial sync deferred (core offline or starting):', e);
  }

  // Periodic background telemetry sync with Python Core + OpenHands (every 10s)
  const syncTimer = setInterval(async () => {
    try {
      await coreBridge.syncAgents(workforceStore);
      await coreBridge.syncTasks(workforceStore);
      await openHandsBridge.syncConversations(workforceStore);
    } catch {
      // Quietly ignore transient network disconnects
    }
  }, 10000);
  syncTimer.unref();

  const ohProxy = createOpenHandsProxyHandlers();
  const server = app.listen(port, host, () => {
    console.log(`Agent WASP Workforce Management server listening on http://${host}:${port}`);
  });
  server.on('upgrade', ohProxy.handleUpgrade);
}

// Only start HTTP listener when executed directly (not when imported by acceptance tests)
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryPath === __filename) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
