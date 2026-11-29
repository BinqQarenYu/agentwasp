/**
 * openHandsProxy.ts — Single-origin HTTP & WebSocket proxy for OpenHands Agent Server
 * and Automation Backend with WASP RBAC -> X-Session-API-Key translation.
 */

import http from 'node:http';
import type { Duplex } from 'node:stream';
import type { Request, Response } from 'express';
import { extractContext, hasPermission } from './security.ts';

const AGENT_SERVER_URL = (process.env.OPENHANDS_AGENT_SERVER_URL || 'http://127.0.0.1:18000').replace(/\/+$/, '');
const AUTOMATION_URL = (process.env.OPENHANDS_AUTOMATION_URL || 'http://127.0.0.1:18001').replace(/\/+$/, '');

function getSessionApiKey(): string {
  return (process.env.OPENHANDS_SESSION_API_KEY || process.env.LOCAL_BACKEND_API_KEY || '').trim();
}

function isMutatingMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

export function checkOpenHandsRbac(req: Request): { allowed: boolean; status: number; code: string; message: string; correlationId: string } {
  const ctx = extractContext(req);
  const mutating = isMutatingMethod(req.method);
  const requiredPerm = mutating ? 'agent:control' : 'agent:read';

  if (!hasPermission(ctx.actor_role, requiredPerm)) {
    return {
      allowed: false,
      status: 403,
      code: 'FORBIDDEN',
      message: `Role '${ctx.actor_role}' lacks '${requiredPerm}' permission for OpenHands execution.`,
      correlationId: ctx.correlation_id,
    };
  }

  return {
    allowed: true,
    status: 200,
    code: 'OK',
    message: 'Allowed',
    correlationId: ctx.correlation_id,
  };
}

async function forwardHttp(
  req: Request,
  res: Response,
  targetBaseUrl: string,
  targetPath: string,
): Promise<void> {
  const authCheck = checkOpenHandsRbac(req);
  if (!authCheck.allowed) {
    res.status(authCheck.status).json({
      error: {
        code: authCheck.code,
        message: authCheck.message,
        correlation_id: authCheck.correlationId,
        retryable: false,
      },
    });
    return;
  }

  const targetUrl = new URL(targetPath, targetBaseUrl);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'content-length' || lk === 'x-session-api-key') continue;
    headers[k] = Array.isArray(v) ? v.join(', ') : v;
  }

  const apiKey = getSessionApiKey();
  if (apiKey) {
    headers['X-Session-API-Key'] = apiKey;
  }

  const hasBody = isMutatingMethod(req.method) && req.body !== undefined && Object.keys(req.body || {}).length > 0;
  const bodyPayload = hasBody ? JSON.stringify(req.body) : undefined;
  if (hasBody && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: bodyPayload,
      signal: AbortSignal.timeout(15000),
    });

    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      const lk = key.toLowerCase();
      if (lk === 'transfer-encoding' || lk === 'content-encoding' || lk === 'content-length') return;
      res.setHeader(key, value);
    });

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(502).json({
      error: {
        code: 'OPENHANDS_UPSTREAM_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'OpenHands backend unreachable',
        correlation_id: authCheck.correlationId,
        retryable: true,
      },
    });
  }
}

export function createOpenHandsProxyHandlers(
  agentServerUrl: string = AGENT_SERVER_URL,
  automationUrl: string = AUTOMATION_URL,
) {
  return {
    agentServerMiddleware: async (req: Request, res: Response) => {
      const stripped = req.originalUrl.replace(/^\/api\/oh/, '/api');
      await forwardHttp(req, res, agentServerUrl, stripped);
    },
    automationMiddleware: async (req: Request, res: Response) => {
      await forwardHttp(req, res, automationUrl, req.originalUrl);
    },
    handleUpgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = req.url || '/';
      if (!url.startsWith('/sockets')) {
        socket.destroy();
        return;
      }

      const target = new URL(agentServerUrl);
      const upstreamHeaders: Record<string, string | string[] | undefined> = { ...req.headers, host: target.host };
      const apiKey = getSessionApiKey();
      if (apiKey) {
        upstreamHeaders['x-session-api-key'] = apiKey;
      }

      const proxyReq = http.request({
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: url,
        method: req.method,
        headers: upstreamHeaders,
      });

      proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
        const statusLine = `HTTP/1.1 ${proxyRes.statusCode || 101} ${proxyRes.statusMessage || 'Switching Protocols'}\r\n`;
        const rawHeaders = Object.entries(proxyRes.headers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`)
          .join('');
        socket.write(statusLine + rawHeaders + '\r\n');
        if (proxyHead.length > 0) socket.write(proxyHead);
        if (head.length > 0) proxySocket.write(head);
        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      });

      proxyReq.on('error', () => {
        socket.destroy();
      });

      proxyReq.end();
    },
  };
}
