import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createServerApp } from '../server.ts';
import { OpenHandsBridge } from '../src/server/openHandsBridge.ts';
import { createOpenHandsProxyHandlers } from '../src/server/openHandsProxy.ts';
import { WorkforceStore } from '../src/server/store.ts';
import express from 'express';

describe('Phase 1 & 2: OpenHands Ingress Proxy, RBAC & Semantic Bridge', () => {
  it('enforces WASP RBAC on /api/oh/* and injects X-Session-API-Key server-side', async () => {
    let seenApiKey: string | undefined;
    let seenPath: string | undefined;

    const mockAgentServer = http.createServer((req, res) => {
      seenApiKey = req.headers['x-session-api-key'] as string | undefined;
      seenPath = req.url;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'conv_123', status: 'running' }));
    });
    await new Promise<void>((resolve) => mockAgentServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (mockAgentServer.address() as { port: number }).port;

    process.env.OPENHANDS_SESSION_API_KEY = 'secret-oh-session-key';
    const app = express();
    app.use(express.json());
    const proxy = createOpenHandsProxyHandlers(`http://127.0.0.1:${mockPort}`, `http://127.0.0.1:${mockPort}`);
    app.use('/api/oh', proxy.agentServerMiddleware);

    const bffServer = http.createServer(app);
    await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
    const bffPort = (bffServer.address() as { port: number }).port;

    try {
      // 1. Viewer cannot mutate /api/oh/conversations -> 403
      const viewerRes = await fetch(`http://127.0.0.1:${bffPort}/api/oh/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Actor-Role': 'viewer',
        },
        body: JSON.stringify({ initial_user_msg: 'hello' }),
      });
      assert.equal(viewerRes.status, 403);

      // 2. Operator succeeds -> 201 and upstream receives X-Session-API-Key
      const opRes = await fetch(`http://127.0.0.1:${bffPort}/api/oh/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Actor-Role': 'operator',
        },
        body: JSON.stringify({ initial_user_msg: 'hello' }),
      });
      assert.equal(opRes.status, 201);
      assert.equal(seenPath, '/api/conversations');
      assert.equal(seenApiKey, 'secret-oh-session-key');
    } finally {
      bffServer.closeAllConnections?.();
      mockAgentServer.closeAllConnections?.();
      bffServer.close();
      mockAgentServer.close();
    }
  });

  it('maps OpenHands conversation cost to integer cents and auto-pauses when daily_cost_limit_cents exceeded', async () => {
    const pausedConversations: string[] = [];
    const mockAgentServer = http.createServer((req, res) => {
      if (req.url === '/api/conversations' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'conv_over_budget',
                agent_id: 'AG-001',
                execution_status: 'running',
                accumulated_cost: 12.5, // $12.50 = 1250 cents
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/conversations/conv_over_budget/pause' && req.method === 'POST') {
        pausedConversations.push('conv_over_budget');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockAgentServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (mockAgentServer.address() as { port: number }).port;

    const store = new WorkforceStore();
    const agent = store.agents.get('AG-001')!;
    agent.telemetry.cost_today_cents = 0;
    agent.resource_budget.daily_cost_limit_cents = 1000; // $10.00 limit

    const bridge = new OpenHandsBridge(`http://127.0.0.1:${mockPort}`);

    try {
      await bridge.syncConversations(store);
      assert.equal(bridge.getStatus().connected, true);
      assert.equal(agent.telemetry.cost_today_cents, 1250);
      assert.equal(agent.status, 'blocked');
      assert.deepEqual(pausedConversations, ['conv_over_budget']);
    } finally {
      mockAgentServer.closeAllConnections?.();
      mockAgentServer.close();
    }
  });

  it('exposes openhands_bridge telemetry on /healthz', async () => {
    const app = createServerApp(new WorkforceStore());
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; openhands_bridge?: { connected: boolean } };
      assert.equal(body.ok, true);
      assert.ok(body.openhands_bridge);
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  });
});
