"""Persistent SQLite-backed async Redis-compatible KV store for zero-Docker local mode.

Replaces ephemeral fakeredis in native Windows execution so ATSE consensus votes,
subagent state, governor counters, and curiosity history survive process restarts.
"""
from __future__ import annotations

import fnmatch
import json
import sqlite3
import time
from pathlib import Path
from typing import Any, AsyncIterator


class _LocalPipeline:
    def __init__(self, kv: "PersistentLocalKV"):
        self._kv = kv
        self._ops: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def set(self, key: str, value: Any, ex: int | None = None, **kwargs) -> "_LocalPipeline":
        self._ops.append(("set", (key, value), {"ex": ex, **kwargs}))
        return self

    def incr(self, key: str, amount: int = 1) -> "_LocalPipeline":
        self._ops.append(("incr", (key, amount), {}))
        return self

    def expire(self, key: str, seconds: int) -> "_LocalPipeline":
        self._ops.append(("expire", (key, seconds), {}))
        return self

    def hset(self, name: str, key: str | None = None, value: Any = None, mapping: dict[str, Any] | None = None) -> "_LocalPipeline":
        self._ops.append(("hset", (name, key, value), {"mapping": mapping}))
        return self

    def delete(self, *keys: str) -> "_LocalPipeline":
        self._ops.append(("delete", keys, {}))
        return self

    async def execute(self) -> list[Any]:
        results = []
        for method_name, args, kwargs in self._ops:
            fn = getattr(self._kv, method_name)
            results.append(await fn(*args, **kwargs))
        self._ops.clear()
        return results

    async def __aenter__(self) -> "_LocalPipeline":
        return self

    async def __aexit__(self, *args) -> None:
        self._ops.clear()


class PersistentLocalKV:
    """Async Redis-subset implementation backed by SQLite WAL."""

    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=30.0)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS kv_store (
                k TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                v TEXT NOT NULL,
                expires_at REAL
            )
            """
        )
        self._conn.commit()

    def _purge_if_expired(self, key: str) -> None:
        row = self._conn.execute("SELECT expires_at FROM kv_store WHERE k = ?", (key,)).fetchone()
        if row and row[0] is not None and row[0] <= time.time():
            self._conn.execute("DELETE FROM kv_store WHERE k = ?", (key,))
            self._conn.commit()

    def _get_row(self, key: str) -> tuple[str, str, float | None] | None:
        self._purge_if_expired(key)
        return self._conn.execute("SELECT kind, v, expires_at FROM kv_store WHERE k = ?", (key,)).fetchone()

    def _put_row(self, key: str, kind: str, payload: Any, expires_at: float | None = None) -> None:
        self._conn.execute(
            "INSERT INTO kv_store (k, kind, v, expires_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(k) DO UPDATE SET kind=excluded.kind, v=excluded.v, expires_at=excluded.expires_at",
            (key, kind, json.dumps(payload), expires_at),
        )
        self._conn.commit()

    async def ping(self) -> bool:
        return True

    async def get(self, key: str) -> str | None:
        row = self._get_row(key)
        if not row or row[0] != "str":
            return None
        val = json.loads(row[1])
        return str(val) if val is not None else None

    async def set(self, key: str, value: Any, ex: int | None = None, px: int | None = None, nx: bool = False, **_kwargs) -> bool:
        if nx and self._get_row(key) is not None:
            return False
        exp = None
        if ex is not None:
            exp = time.time() + int(ex)
        elif px is not None:
            exp = time.time() + (int(px) / 1000.0)
        self._put_row(key, "str", str(value), exp)
        return True

    async def setex(self, key: str, seconds: int, value: Any) -> bool:
        return await self.set(key, value, ex=seconds)

    async def delete(self, *keys: str) -> int:
        deleted = 0
        for key in keys:
            cur = self._conn.execute("DELETE FROM kv_store WHERE k = ?", (key,))
            deleted += cur.rowcount
        self._conn.commit()
        return deleted

    async def exists(self, *keys: str) -> int:
        return sum(1 for k in keys if self._get_row(k) is not None)

    async def incr(self, key: str, amount: int = 1) -> int:
        row = self._get_row(key)
        curr = int(json.loads(row[1])) if row and row[0] == "str" else 0
        nxt = curr + int(amount)
        exp = row[2] if row else None
        self._put_row(key, "str", str(nxt), exp)
        return nxt

    async def expire(self, key: str, seconds: int) -> bool:
        row = self._get_row(key)
        if not row:
            return False
        self._conn.execute("UPDATE kv_store SET expires_at = ? WHERE k = ?", (time.time() + int(seconds), key))
        self._conn.commit()
        return True

    async def ttl(self, key: str) -> int:
        row = self._get_row(key)
        if not row:
            return -2
        if row[2] is None:
            return -1
        return max(0, int(row[2] - time.time()))

    async def keys(self, pattern: str = "*") -> list[str]:
        now = time.time()
        self._conn.execute("DELETE FROM kv_store WHERE expires_at IS NOT NULL AND expires_at <= ?", (now,))
        self._conn.commit()
        rows = self._conn.execute("SELECT k FROM kv_store").fetchall()
        return [r[0] for r in rows if fnmatch.fnmatch(r[0], pattern)]

    async def scan_iter(self, match: str = "*", **_kwargs) -> AsyncIterator[str]:
        for k in await self.keys(match):
            yield k

    async def hset(self, name: str, key: str | None = None, value: Any = None, mapping: dict[str, Any] | None = None) -> int:
        row = self._get_row(name)
        data = json.loads(row[1]) if row and row[0] == "hash" else {}
        added = 0
        if key is not None:
            if str(key) not in data:
                added += 1
            data[str(key)] = str(value)
        if mapping:
            for mk, mv in mapping.items():
                if str(mk) not in data:
                    added += 1
                data[str(mk)] = str(mv)
        self._put_row(name, "hash", data, row[2] if row else None)
        return added

    async def hget(self, name: str, key: str) -> str | None:
        row = self._get_row(name)
        if not row or row[0] != "hash":
            return None
        return json.loads(row[1]).get(str(key))

    async def hgetall(self, name: str) -> dict[str, str]:
        row = self._get_row(name)
        if not row or row[0] != "hash":
            return {}
        return dict(json.loads(row[1]))

    async def hdel(self, name: str, *keys: str) -> int:
        row = self._get_row(name)
        if not row or row[0] != "hash":
            return 0
        data = json.loads(row[1])
        removed = sum(1 for k in keys if data.pop(str(k), None) is not None)
        self._put_row(name, "hash", data, row[2])
        return removed

    async def lpush(self, name: str, *values: Any) -> int:
        row = self._get_row(name)
        items = json.loads(row[1]) if row and row[0] == "list" else []
        for v in values:
            items.insert(0, str(v))
        self._put_row(name, "list", items, row[2] if row else None)
        return len(items)

    async def rpush(self, name: str, *values: Any) -> int:
        row = self._get_row(name)
        items = json.loads(row[1]) if row and row[0] == "list" else []
        items.extend(str(v) for v in values)
        self._put_row(name, "list", items, row[2] if row else None)
        return len(items)

    async def lrange(self, name: str, start: int, end: int) -> list[str]:
        row = self._get_row(name)
        if not row or row[0] != "list":
            return []
        items = json.loads(row[1])
        stop = None if end == -1 else end + 1
        return items[start:stop]

    async def ltrim(self, name: str, start: int, end: int) -> bool:
        row = self._get_row(name)
        if not row or row[0] != "list":
            return True
        items = json.loads(row[1])
        stop = None if end == -1 else end + 1
        self._put_row(name, "list", items[start:stop], row[2])
        return True

    async def sadd(self, name: str, *values: Any) -> int:
        row = self._get_row(name)
        items = set(json.loads(row[1])) if row and row[0] == "set" else set()
        before = len(items)
        items.update(str(v) for v in values)
        self._put_row(name, "set", sorted(items), row[2] if row else None)
        return len(items) - before

    async def smembers(self, name: str) -> set[str]:
        row = self._get_row(name)
        if not row or row[0] != "set":
            return set()
        return set(json.loads(row[1]))

    async def srem(self, name: str, *values: Any) -> int:
        row = self._get_row(name)
        if not row or row[0] != "set":
            return 0
        items = set(json.loads(row[1]))
        removed = sum(1 for v in values if str(v) in items and not items.discard(str(v)))
        self._put_row(name, "set", sorted(items), row[2])
        return removed

    async def publish(self, _channel: str, _message: str) -> int:
        return 0

    def pipeline(self) -> _LocalPipeline:
        return _LocalPipeline(self)

    async def aclose(self) -> None:
        self._conn.close()

    async def close(self) -> None:
        self._conn.close()
