"""Tests for live_signal_ingestor (Phase 4: T4.1)."""
import sys
import time
from pathlib import Path

import pytest

AGENT_CORE_DIR = Path(__file__).resolve().parent.parent
if str(AGENT_CORE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_CORE_DIR))

from src.curiosity.live_signal_ingestor import ingest_live_gaps


def test_ingest_live_gaps_detects_log_error_and_stale_graph(tmp_path):
    # Create stale graph.json (> 24h old)
    graph_dir = tmp_path / "containers" / "agent-core" / "src" / "graphify-out"
    graph_dir.mkdir(parents=True)
    graph_file = graph_dir / "graph.json"
    graph_file.write_text('{"nodes": [], "edges": []}', encoding="utf-8")
    old_time = time.time() - (48 * 3600)
    import os
    os.utime(graph_file, (old_time, old_time))

    # Create evaluator.py target so it exists on disk
    eval_file = tmp_path / "containers" / "agent-core" / "src" / "curiosity" / "evaluator.py"
    eval_file.parent.mkdir(parents=True, exist_ok=True)
    eval_file.write_text("# evaluator", encoding="utf-8")

    # Create target file referenced in worker_daemon.log error
    broken_file = tmp_path / "src" / "broken_mod.py"
    broken_file.parent.mkdir(parents=True, exist_ok=True)
    broken_file.write_text("x = 1", encoding="utf-8")

    log_dir = tmp_path / "logs"
    log_dir.mkdir(parents=True)
    (log_dir / "worker_daemon.log").write_text(
        "2026-11-29 12:00:00 [error] failed executing src/broken_mod.py: ValueError\n",
        encoding="utf-8",
    )

    signals = ingest_live_gaps(tmp_path)
    sources = {s.source for s in signals}
    targets = {s.target_file for s in signals}
    assert "graphify_freshness" in sources
    assert "worker_daemon_log" in sources
    assert "src/broken_mod.py" in targets
