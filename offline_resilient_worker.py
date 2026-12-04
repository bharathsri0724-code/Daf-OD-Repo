import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)

HEARTBEAT_FILE = DATA_DIR / "worker_heartbeat.json"
PENDING_SYNC_FILE = DATA_DIR / "pending_supabase_sync.jsonl"
INTERVAL_SECONDS = 300


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    print(f"[{ts}] {msg}", flush=True)


def run_step(script_name: str) -> bool:
    script_path = BASE_DIR / script_name
    if not script_path.exists():
        log(f"Skip missing script: {script_name}")
        return False
    try:
        proc = subprocess.run(
            [sys.executable, str(script_path)],
            cwd=str(BASE_DIR),
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode == 0:
            log(f"{script_name} completed.")
            return True
        err_tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
        log(f"{script_name} failed (code {proc.returncode}) - keeping local cache: {' | '.join(err_tail)}")
        return False
    except Exception as exc:
        log(f"{script_name} exception (offline/timeout safe): {exc}")
        return False


def write_heartbeat(collector_ok: bool, grader_ok: bool) -> None:
    payload = {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "collector_ok": collector_ok,
        "grader_ok": grader_ok,
        "pending_sync_lines": (
            sum(1 for _ in PENDING_SYNC_FILE.open("r", encoding="utf-8") if _.strip())
            if PENDING_SYNC_FILE.exists()
            else 0
        ),
    }
    HEARTBEAT_FILE.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def main() -> None:
    once = "--once" in sys.argv
    log("Starting continuous offline-resilient Dafabet collector & result analyzer...")
    while True:
        c_ok = run_step("dafabet_auto_runner.py")
        g_ok = run_step("dafabet_grader.py")
        write_heartbeat(c_ok, g_ok)
        if once:
            break
        time.sleep(INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
