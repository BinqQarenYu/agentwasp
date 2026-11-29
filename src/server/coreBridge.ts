/**
 * coreBridge.ts — Bi-directional bridge between Express Workforce Console
 * and Python Agent Core (FastAPI at http://127.0.0.1:1434).
 */

import type { AgentCommandType, CanonicalAgent, TaskRecord } from '../shared/types.ts';
import type { WorkforceStore } from './store.ts';

const CORE_BACKEND_URL = process.env.CORE_BACKEND_URL || 'http://127.0.0.1:1434';

function buildCoreHeaders(): Record<string, string> {
  const token = process.env.WASP_CORE_BRIDGE_TOKEN?.trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface PythonAgentSnapshot {
  id: string;
  name: string;
  description?: string;
  status?: string;
  active_goal_count?: number;
  budget_used_steps?: number;
  budget_max_steps?: number;
  metadata?: Record<string, unknown>;
  updated_at?: string;
}

interface PythonTaskSnapshot {
  task_id: string;
  name: string;
  instruction?: string;
  interval_seconds?: number;
  interval_fmt?: string;
  next_run?: string;
  last_run?: string;
  last_result?: string;
  last_success?: boolean;
  run_count?: number;
  failure_count?: number;
  enabled?: boolean;
  is_workflow?: boolean;
  is_goal?: boolean;
  created_at?: string;
}

export class CoreBridge {
  private url: string;
  private isOnline = false;
  private lastSyncTime: string | null = null;

  constructor(url: string = CORE_BACKEND_URL) {
    this.url = url.replace(/\/+$/, '');
  }

  public getStatus() {
    return {
      connected: this.isOnline,
      core_url: this.url,
      last_sync: this.lastSyncTime,
    };
  }

  /**
   * Health probe against Python FastAPI core.
   */
  public async probeHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/healthz`, {
        signal: AbortSignal.timeout(2000),
      });
      this.isOnline = res.ok;
      return res.ok;
    } catch {
      // Fallback probe to tasks API
      try {
        const res = await fetch(`${this.url}/tasks/api/status`, {
          signal: AbortSignal.timeout(2000),
        });
        this.isOnline = res.ok;
        return res.ok;
      } catch {
        this.isOnline = false;
        return false;
      }
    }
  }

  /**
   * Pull live agent status from Python Core and update WorkforceStore.
   */
  public async syncAgents(store: WorkforceStore): Promise<void> {
    try {
      const res = await fetch(`${this.url}/agents/api/status`, {
        headers: buildCoreHeaders(),
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) {
        await this.probeHealth();
        return;
      }

      const data = (await res.json()) as { agents?: PythonAgentSnapshot[] };
      if (!Array.isArray(data.agents)) {
        await this.probeHealth();
        return;
      }

      this.isOnline = true;
      const now = new Date().toISOString();
      this.lastSyncTime = now;

      for (const pyAgent of data.agents) {
        // Match against existing canonical agents by legacy_bot_id, name, or id
        const matched = Array.from(store.agents.values()).find(
          (a) =>
            a.legacy_bot_id === pyAgent.name ||
            a.legacy_bot_id === pyAgent.id ||
            a.agent_id === pyAgent.id ||
            a.display_name.toLowerCase() === pyAgent.name.toLowerCase(),
        );

        if (matched) {
          // Normalize Python agent status to Canonical status
          if (pyAgent.status === 'running') matched.status = 'running';
          else if (pyAgent.status === 'paused') matched.status = 'paused';
          else if (pyAgent.status === 'archived' || pyAgent.status === 'failed') matched.status = 'offline';
          else matched.status = 'idle';

          matched.last_heartbeat = now;
          matched.telemetry.last_heartbeat = now;
          matched.telemetry.telemetry_available = true;
          matched.telemetry.active_workers = pyAgent.active_goal_count || (matched.status === 'running' ? 1 : 0);
          matched.updated_at = pyAgent.updated_at || now;
        }
      }
    } catch {
      // Core unreachable; do not wipe in-memory state
      this.isOnline = false;
    }
  }

  /**
   * Pull live tasks from Python Core and update WorkforceStore.
   */
  public async syncTasks(store: WorkforceStore): Promise<void> {
    try {
      const res = await fetch(`${this.url}/tasks/api/status`, {
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) return;

      const data = (await res.json()) as { tasks?: PythonTaskSnapshot[] };
      if (!Array.isArray(data.tasks)) return;

      const now = new Date().toISOString();

      for (const pyTask of data.tasks) {
        const taskId = pyTask.task_id;
        const existing = store.tasks.get(taskId);

        const isCompleted = pyTask.last_success === true || (pyTask.interval_fmt || '').includes('COMPLETED');
        const isFailed = (pyTask.failure_count ?? 0) > 0 || (pyTask.interval_fmt || '').includes('FAILED');
        const isRunning = pyTask.enabled === true;

        const taskStatus = isCompleted ? 'completed' : isFailed ? 'failed' : isRunning ? 'running' : 'queued';
        const progressPct = isCompleted ? 100 : isFailed ? 60 : isRunning ? 50 : 0;

        if (existing) {
          existing.title = pyTask.name || existing.title;
          existing.objective = pyTask.instruction || existing.objective;
          existing.status = taskStatus;
          existing.progress_pct = progressPct;
          existing.outputs_summary = pyTask.last_result || existing.outputs_summary;
          existing.updated_at = now;
        } else {
          const newTask: TaskRecord = {
            task_id: taskId,
            tenant_id: 'tenant-wasp-ops',
            workspace: 'Operations',
            title: pyTask.name || `Task ${taskId.slice(0, 8)}`,
            objective: pyTask.instruction || 'Autonomous scheduled task',
            parent_goal: pyTask.is_goal ? 'Core Self-Healing & Reflection' : 'Weekly Operations Reliability',
            project: 'Agent WASP Operations',
            agent_id: 'AG-006', // Default mapped to root-liaison
            owner_id: 'usr-jlee',
            priority: 'normal',
            status: taskStatus,
            progress_pct: progressPct,
            inputs_summary: pyTask.instruction || 'Scheduled instruction',
            outputs_summary: pyTask.last_result || null,
            checkpoint_ref: null,
            external_side_effects: 'none',
            evidence: [
              {
                evidence_id: `ev_${taskId.slice(0, 8)}`,
                label: 'Core Execution Record',
                source_uri: `${this.url}/tasks`,
                verified_at: pyTask.last_run || now,
              },
            ],
            acceptance_checks: [
              {
                check: 'Core execution telemetry verified',
                passed: pyTask.last_success !== false,
              },
            ],
            depends_on_task_ids: [],
            handoff_to_agent_id: null,
            handoff_label: null,
            blocker_reason: isFailed ? (pyTask.last_result || 'Core task failure') : null,
            attempts: pyTask.failure_count ?? 0,
            correlation_id: `core_${taskId.slice(0, 8)}`,
            created_at: pyTask.created_at || now,
            updated_at: now,
          };
          store.tasks.set(taskId, newTask);
        }
      }
    } catch {
      // Core unreachable
    }
  }

  /**
   * Dispatch control commands (pause, resume, retry) to Python Core.
   */
  public async dispatchAgentCommand(agent: CanonicalAgent, command: AgentCommandType): Promise<boolean> {
    const targetId = agent.legacy_bot_id || agent.agent_id;
    try {
      let endpoint = '';
      if (command === 'pause' || command === 'safe_stop') {
        endpoint = `${this.url}/agents/api/${encodeURIComponent(targetId)}/pause`;
      } else if (command === 'resume') {
        endpoint = `${this.url}/agents/api/${encodeURIComponent(targetId)}/resume`;
      } else if (command === 'retry') {
        endpoint = `${this.url}/agents/api/${encodeURIComponent(targetId)}/start`;
      }

      if (!endpoint) return true;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Trigger task execution on Python Core.
   */
  public async triggerTask(taskId: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/tasks/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: taskId }),
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Toggle task enabled/disabled state on Python Core.
   */
  public async toggleTask(taskId: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/tasks/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: taskId }),
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Create a new task on Python Core.
   */
  public async createTask(payload: { name: string; instruction: string; interval_seconds?: number }): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/tasks/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export const coreBridge = new CoreBridge();
