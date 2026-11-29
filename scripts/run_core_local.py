"""Unmocked Local Python Core Runner (port 1434) for Agent WASP.

Uses real SQLite WAL (data/agent_core.db) and PersistentLocalKV (data/wasp_kv.db)
when Docker Postgres/Redis are offline, with zero FakeRow mocks.
"""
from __future__ import annotations

import asyncio
import os
import socket
import sys
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
AGENT_CORE_DIR = ROOT_DIR / "containers" / "agent-core"
if str(AGENT_CORE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_CORE_DIR))

DATA_DIR = ROOT_DIR / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)


def _port_open(host: str, port: int, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


if "DATABASE_URL" not in os.environ and not _port_open("127.0.0.1", 5432):
    os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{(DATA_DIR / 'agent_core.db').as_posix()}"

if not os.environ.get("MEDIA_SIGNING_SECRET"):
    os.environ.setdefault("MEDIA_SIGNING_DEBUG", "true")
os.environ.setdefault("DASHBOARD_PORT", "1434")
os.environ.setdefault("DASHBOARD_HOST", "127.0.0.1")

import redis.asyncio as aioredis
import uvicorn
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from src.config import settings
from src.db.local_kv import PersistentLocalKV
from src.db.session import close_db, init_db

_local_kv: PersistentLocalKV | None = None
if not _port_open("127.0.0.1", 6379):
    _local_kv = PersistentLocalKV(DATA_DIR / "wasp_kv.db")
    aioredis.from_url = lambda url, **kwargs: _local_kv


def build_local_core_app() -> FastAPI:
    from src.dashboard.app import create_app

    core_app = create_app(
        memory=None,
        model_manager=None,
        skill_registry=None,
        skill_executor=None,
        scheduler=None,
        bus=None,
        redis_url=settings.redis_url,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await init_db()
        yield
        await close_db()
        if _local_kv is not None:
            await _local_kv.aclose()

    core_app.router.lifespan_context = lifespan

    @core_app.get("/healthz")
    async def healthz():
        return JSONResponse({
            "ok": True,
            "service": "agent-wasp-core",
            "persistence": "sqlite-wal" if settings.database_url.startswith("sqlite") else "postgres",
            "kv": "local-sqlite-kv" if _local_kv is not None else "redis",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        })

    return core_app


if __name__ == "__main__":
    app = build_local_core_app()
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=int(os.environ.get("DASHBOARD_PORT", "1434")),
        log_level="info",
    )
