"""Tests for PersistentLocalKV SQLite WAL persistence across restarts."""
import sys
from pathlib import Path

import pytest

AGENT_CORE_DIR = Path(__file__).resolve().parent.parent
if str(AGENT_CORE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_CORE_DIR))

from src.db.local_kv import PersistentLocalKV


@pytest.mark.asyncio
async def test_local_kv_persists_across_restarts(tmp_path):
    db_file = tmp_path / "kv.db"
    kv1 = PersistentLocalKV(db_file)
    await kv1.set("atse:last_target", "telemetry_atse.py")
    await kv1.incr("gov:calls", 3)
    await kv1.hset("consensus:prop_1", mapping={"critic": "APPROVE", "judge": "APPROVE"})
    await kv1.rpush("atse:history", "cycle_1", "cycle_2")
    await kv1.sadd("enclave:files", "auth.py", "sandbox.py")
    await kv1.aclose()

    # Re-open from disk (simulating process restart)
    kv2 = PersistentLocalKV(db_file)
    assert await kv2.get("atse:last_target") == "telemetry_atse.py"
    assert await kv2.get("gov:calls") == "3"
    assert await kv2.hgetall("consensus:prop_1") == {"critic": "APPROVE", "judge": "APPROVE"}
    assert await kv2.lrange("atse:history", 0, -1) == ["cycle_1", "cycle_2"]
    assert await kv2.smembers("enclave:files") == {"auth.py", "sandbox.py"}
    await kv2.aclose()
