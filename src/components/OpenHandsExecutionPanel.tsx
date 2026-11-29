import React, { useCallback, useEffect, useState } from 'react';
import { Pause, Play, RefreshCw, Terminal } from 'lucide-react';
import { getClientAuth } from '../api/client';

interface OpenHandsBridgeStatus {
  connected: boolean;
  agent_server_url: string;
  active_conversations: number;
  last_sync: string | null;
}

interface ConversationSummary {
  id: string;
  title?: string;
  execution_status?: string;
  status?: string;
  accumulated_cost?: number;
}

interface OpenHandsExecutionPanelProps {
  agentId: string;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function OpenHandsExecutionPanel({ agentId, onNotify }: OpenHandsExecutionPanelProps) {
  const [bridge, setBridge] = useState<OpenHandsBridgeStatus | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  const loadState = useCallback(async () => {
    try {
      const hRes = await fetch('/healthz');
      if (hRes.ok) {
        const hJson = (await hRes.json()) as { openhands_bridge?: OpenHandsBridgeStatus };
        if (hJson.openhands_bridge) {
          setBridge(hJson.openhands_bridge);
        }
        if (hJson.openhands_bridge?.connected) {
          const auth = getClientAuth();
          const cRes = await fetch('/api/oh/conversations', {
            headers: {
              'X-Tenant-Id': auth.tenantId,
              'X-Actor-Id': auth.actorId,
              'X-Actor-Name': auth.actorName,
              'X-Actor-Role': auth.actorRole,
            },
          });
          if (cRes.ok) {
            const cData = (await cRes.json()) as { items?: ConversationSummary[] } | ConversationSummary[];
            const list = Array.isArray(cData) ? cData : cData.items ?? [];
            setConversations(list);
          }
        } else {
          setConversations([]);
        }
      }
    } catch {
      // Preserve last known bridge state
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState, agentId]);

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || busy) return;
    setBusy(true);
    try {
      const auth = getClientAuth();
      const res = await fetch('/api/oh/conversations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-Id': auth.tenantId,
          'X-Actor-Id': auth.actorId,
          'X-Actor-Name': auth.actorName,
          'X-Actor-Role': auth.actorRole,
        },
        body: JSON.stringify({
          initial_user_msg: `[Agent ${agentId}] ${prompt.trim()}`,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(err.error?.message || `HTTP ${res.status}`);
      }
      setPrompt('');
      onNotify(`Dispatched OpenHands sandbox conversation for ${agentId}`, 'success');
      await loadState();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to dispatch OpenHands conversation', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async (convId: string) => {
    const auth = getClientAuth();
    const res = await fetch(`/api/oh/conversations/${encodeURIComponent(convId)}/pause`, {
      method: 'POST',
      headers: {
        'X-Tenant-Id': auth.tenantId,
        'X-Actor-Id': auth.actorId,
        'X-Actor-Name': auth.actorName,
        'X-Actor-Role': auth.actorRole,
      },
    });
    if (res.ok) {
      onNotify(`Paused OpenHands conversation ${convId}`, 'info');
      await loadState();
    } else {
      onNotify(`Failed to pause conversation (${res.status})`, 'error');
    }
  };

  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-slate-600" />
          <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
            OpenHands Execution Sandbox ({agentId})
          </h4>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              bridge?.connected ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
            }`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${bridge?.connected ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            {bridge?.connected ? 'Agent Server Online' : 'Agent Server Offline'}
          </span>
          <button
            type="button"
            onClick={() => void loadState()}
            className="rounded-md border border-slate-200 p-1 text-slate-500 hover:bg-slate-50"
            title="Refresh OpenHands bridge"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {bridge?.connected ? (
        <>
          <form onSubmit={handleDispatch} className="mt-3 flex gap-2">
            <input
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={`Dispatch coding or research task to OpenHands sandbox for ${agentId}...`}
              className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || !prompt.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Play className="h-3 w-3" />
              Run in Sandbox
            </button>
          </form>

          {conversations.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {conversations.slice(0, 5).map((c) => (
                <div
                  key={c.id}
                  className="flex items-center justify-between rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-mono text-[11px] text-slate-700">{c.id}</span>
                    {c.title && <span className="ml-2 text-slate-600">{c.title}</span>}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-500">{c.execution_status || c.status || 'active'}</span>
                    <button
                      type="button"
                      onClick={() => void handlePause(c.id)}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                    >
                      <Pause className="h-3 w-3" />
                      Pause
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <p className="mt-2 text-xs text-slate-500">
          Waiting for OpenHands Agent Server at <code className="font-mono">{bridge?.agent_server_url || 'http://127.0.0.1:18000'}</code>.
          All sandbox dispatches enforce WASP RBAC and daily cost limits.
        </p>
      )}
    </div>
  );
}
