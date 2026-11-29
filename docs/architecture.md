# Agent WASP — Workforce Management Architecture

## Runtime Architecture
- **Single-process Full-Stack Runtime**: Express 5 (`server.ts`) serves versioned `/api/v1/*` REST endpoints, `/api/v1/events/stream` (SSE), `/healthz`, and the React 19 + TypeScript + Tailwind CSS v4 SPA (via Vite middleware in development and static `dist/` in production) on `0.0.0.0:3001` (configurable via `PORT`).
- **Bi-Directional Python Core Bridge (`src/server/coreBridge.ts`)**: Syncs agents and scheduled tasks with the FastAPI Python Agent Core (`CORE_BACKEND_URL`, default `http://127.0.0.1:1434`) on startup and every 10 seconds, and forwards agent commands and task trigger/toggle actions.
- **Canonical Data Model (`src/shared/types.ts`)**: Every surface (Workforce Command Center, Agent Detail Workspace, Organization & Handoff View, Tasks, Incidents, Audit) reads from one canonical `CanonicalAgent` record keyed by stable `agent_id` (`AG-001`..`AG-018`) and scoped by `tenant_id`.
- **Financial Precision**: All monetary values (`cost_today_cents`, `daily_cost_limit_cents`) are stored in integer minor units (USD cents) and formatted deterministically via `formatCentsUsd()`.

## State Machines & Safety Guarantees (`src/server/stateMachine.ts`)
- **Agent Lifecycle Transitions**: Explicit transition graph across `registering`, `running`, `idle`, `paused`, `blocked`, `degraded`, `failed`, `offline`, `awaiting_approval`, `safe_stopping`, and `disabled`. Invalid transitions return `409 INVALID_TRANSITION`.
- **Idempotency & Concurrency**:
  - `POST /api/v1/agents/:agent_id/commands` requires a unique `idempotency_key` and replays cached results without double execution.
  - `PATCH /api/v1/agents/:agent_id/configuration` requires `expected_version` and returns `409 VERSION_CONFLICT` on stale writers.
  - `POST /api/v1/integrations/:integration_id/sync` deduplicates repeated sync keys.
- **Task Completion Gate**: `PATCH /api/v1/tasks/:task_id` rejects `completed` transitions with `422 COMPLETION_EVIDENCE_REQUIRED` unless completion evidence is non-empty and all acceptance checks pass.
- **Explicit Stale Telemetry**: Agents whose heartbeat exceeds 5 minutes or report `telemetry_available: false` surface `health: 'stale'` rather than fabricated zero metrics.

## Asynchronous Graphify Refresh
- `POST /api/v1/graph/refresh` returns `202 Accepted` immediately and executes a staged async build (`running` → `validating` → `promoted` | `failed`).
- On validation failure, the previous valid `GraphifySnapshot` remains intact and `last_error` is recorded cleanly.

## Security & Access Control (`src/server/security.ts`)
- Every `/api/v1/*` endpoint extracts tenant and actor context (`X-Tenant-Id`, `X-Actor-Role`, `X-Actor-Id`, `X-Actor-Name`, `X-Correlation-Id`) and enforces server-side RBAC (`supervisor`, `operator`, `auditor`, `viewer`).
- Cross-tenant queries return `404` and never leak records across tenants (`tenant-wasp-ops` vs `tenant-external-beta`).
- Restricted memory entries are omitted server-side for roles without `memory:read_restricted`.
- Regex secret redaction strips bearer tokens and API key patterns from text fields and audit payloads.

## Persistence Boundary
- **Local-First & Zero-Docker Mode**:
  - Express Workforce Console (`src/server/store.ts`) maintains canonical `CanonicalAgent` records (`AG-001`..`AG-018`) with tenant isolation (`tenant-wasp-ops` vs `tenant-external-beta`).
  - Python Core (`containers/agent-core/src/db/models.py`, `session.py`, `local_kv.py`) uses dialect-safe SQLAlchemy variants (`_UUID`, `_JSON`, `_STR_ARRAY`) and `PersistentLocalKV` (SQLite WAL in `data/agent_core.db` and `data/wasp_kv.db`) when PostgreSQL/Redis are offline, booted cleanly via `scripts/run_core_local.py` (`127.0.0.1:1434`).
- **Production Boundary**: Replace local SQLite/in-memory stores with PostgreSQL (Row-Level Security on `tenant_id`, append-only audit partitions) and Redis (distributed idempotency keys, rate limits, and SSE fan-out).

## OpenHands Integration ("The Wasp & The Hands")
- **Unified Ingress Proxy (`src/server/openHandsProxy.ts`)**: Routes `/api/oh/*` and `/sockets` (WebSocket upgrades) to OpenHands Agent Server (`OPENHANDS_AGENT_SERVER_URL`, default `http://127.0.0.1:18000`) and `/api/automation/*` to OpenHands Automation (`http://127.0.0.1:18001`). Enforces WASP RBAC (`agent:read` for reads, `agent:control` for mutations) before injecting `X-Session-API-Key` server-side.
- **Bi-Directional Semantic Bridge (`src/server/openHandsBridge.ts`)**: Syncs OpenHands conversations every 10s, converts USD costs to integer cents (`telemetry.cost_today_cents`), auto-pauses conversations that exceed `daily_cost_limit_cents` (transitioning the agent to `blocked` and publishing an `agent.updated` SSE event), and surfaces status on `/healthz`.
- **Workforce Execution Sandbox UI (`src/components/OpenHandsExecutionPanel.tsx`)**: Embedded in the Agent Detail `Tasks` tab to display live bridge status, dispatch sandboxed conversations, and pause active runs.
- **ATSE Live Signal & Sandbox Loop (`containers/agent-core/src/curiosity/live_signal_ingestor.py`, `src/scheduler/autonomic_evolution_job.py`)**: Prioritizes real log/Graphify gaps over static fallbacks, verifies staged changes via OpenHands or local `tsc`/`py_compile`, and triggers `POST /api/v1/graph/refresh` post-promotion.
