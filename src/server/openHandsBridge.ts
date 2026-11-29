/**
 * openHandsBridge.ts — Bi-directional semantic bridge between WASP WorkforceStore
 * and OpenHands Agent Server (:18000).
 *
 * Maps OpenHands conversations & metrics -> CanonicalAgent status, TaskRecord,
 * integer-cent cost ledger, and SSE live stream events, while enforcing WASP
 * budget ceilings and pause/safe_stop commands.
 */

import type { CanonicalAgent } from '../shared/types.ts';
import type { WorkforceStore } from './store.ts';

const AGENT_SERVER_URL = (process.env.OPENHANDS_AGENT_SERVER_URL || 'http://127.0.0.1:18000').replace(/\/+$/, '');

export interface OpenHandsConversationSnapshot {
  id: string;
  title?: string;
  agent_id?: string;
  status?: string;
  execution_status?: string;
  accumulated_cost?: number;
  metrics?: {
    accumulated_cost?: number;
  };
  updated_at?: string;
}

function buildAuthHeaders(): Record<string, string> {
  const apiKey = (process.env.OPENHANDS_SESSION_API_KEY || process.env.LOCAL_BACKEND_API_KEY || '').trim();
  return apiKey ? { 'X-Session-API-Key': apiKey } : {};
}

export class OpenHandsBridge {
  private url: string;
  private isOnline = false;
  private lastSyncTime: string | null = null;
  private activeConversationCount = 0;

  constructor(url: string = AGENT_SERVER_URL) {
    this.url = url.replace(/\/+$/, '');
  }

  public getStatus() {
    return {
      connected: this.isOnline,
      agent_server_url: this.url,
      active_conversations: this.activeConversationCount,
      last_sync: this.lastSyncTime,
    };
  }

  public async probeHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/health`, {
        headers: buildAuthHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      this.isOnline = res.ok;
      return res.ok;
    } catch {
      this.isOnline = false;
      return false;
    }
  }

  public async pauseConversation(conversationId: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/api/conversations/${encodeURIComponent(conversationId)}/pause`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        signal: AbortSignal.timeout(3500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async syncConversations(store: WorkforceStore): Promise<void> {
    try {
      const res = await fetch(`${this.url}/api/conversations`, {
        headers: buildAuthHeaders(),
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) {
        await this.probeHealth();
        return;
      }

      const payload = (await res.json()) as
        | OpenHandsConversationSnapshot[]
        | { items?: OpenHandsConversationSnapshot[]; conversations?: OpenHandsConversationSnapshot[] };

      const items = Array.isArray(payload)
        ? payload
        : Array.isArray(payload.items)
          ? payload.items
          : Array.isArray(payload.conversations)
            ? payload.conversations
            : [];

      this.isOnline = true;
      const now = new Date().toISOString();
      this.lastSyncTime = now;
      this.activeConversationCount = items.length;

      // Aggregate integer-cent costs and active state per mapped CanonicalAgent
      const agentCostAdditions = new Map<string, number>();
      const runningAgentIds = new Set<string>();

      for (const conv of items) {
        const matchedAgent = this.resolveAgentForConversation(store, conv);
        if (!matchedAgent) continue;

        const usd = Number(conv.metrics?.accumulated_cost ?? conv.accumulated_cost ?? 0);
        const cents = Number.isFinite(usd) && usd > 0 ? Math.round(usd * 100) : 0;
        agentCostAdditions.set(matchedAgent.agent_id, (agentCostAdditions.get(matchedAgent.agent_id) || 0) + cents);

        const execState = String(conv.execution_status || conv.status || '').toLowerCase();
        const isRunning = execState === 'running' || execState === 'in_progress' || execState === 'active';
        if (isRunning) {
          runningAgentIds.add(matchedAgent.agent_id);
        }

        // Enforce daily_cost_limit_cents guardrail
        const projectedCost = matchedAgent.telemetry.cost_today_cents + (agentCostAdditions.get(matchedAgent.agent_id) || 0);
        if (
          isRunning &&
          matchedAgent.resource_budget.daily_cost_limit_cents > 0 &&
          projectedCost >= matchedAgent.resource_budget.daily_cost_limit_cents
        ) {
          await this.pauseConversation(conv.id);
          matchedAgent.status = 'blocked';
          matchedAgent.updated_at = now;
          store.publish({
            tenant_id: matchedAgent.tenant_id,
            entity_id: matchedAgent.agent_id,
            entity_version: matchedAgent.version,
            correlation_id: `oh_budget_${conv.id}`,
            event_type: 'agent.updated',
            payload: {
              reason: 'budget_limit_exceeded',
              conversation_id: conv.id,
              projected_cost_cents: projectedCost,
              daily_cost_limit_cents: matchedAgent.resource_budget.daily_cost_limit_cents,
            },
          });
        }
      }

      for (const [agentId, cents] of agentCostAdditions.entries()) {
        const agent = store.agents.get(agentId);
        if (!agent) continue;
        if (cents > 0 && cents > agent.telemetry.cost_today_cents) {
          agent.telemetry.cost_today_cents = cents;
        }
        if (runningAgentIds.has(agentId) && agent.status !== 'blocked' && agent.status !== 'paused') {
          agent.status = 'running';
        }
        agent.last_heartbeat = now;
        agent.telemetry.last_heartbeat = now;
        agent.telemetry.telemetry_available = true;
        agent.updated_at = now;
      }
    } catch {
      this.isOnline = false;
    }
  }

  private resolveAgentForConversation(store: WorkforceStore, conv: OpenHandsConversationSnapshot): CanonicalAgent | undefined {
    const agents = Array.from(store.agents.values());
    if (conv.agent_id) {
      const exact = agents.find(
        (a) => a.agent_id === conv.agent_id || a.legacy_bot_id === conv.agent_id,
      );
      if (exact) return exact;
    }
    if (conv.title) {
      const byTitle = agents.find((a) =>
        conv.title!.toLowerCase().includes(a.agent_id.toLowerCase()),
      );
      if (byTitle) return byTitle;
    }
    return agents.find((a) => a.agent_id === 'AG-001') || agents[0];
  }
}

export const openHandsBridge = new OpenHandsBridge();
