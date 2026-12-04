import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent


def run_step(script_name: str) -> int:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    print(f"[{ts}] Running {script_name}...", flush=True)
    proc = subprocess.run(
        [sys.executable, str(BASE_DIR / script_name)],
        cwd=str(BASE_DIR),
    )
    print(f"[{ts}] {script_name} exited with code {proc.returncode}", flush=True)
    return proc.returncode


def main() -> int:
    c_code = run_step("dafabet_auto_runner.py")
    g_code = run_step("dafabet_grader.py")
    n_code = run_step("notify_predictions.py")
    return 0 if (c_code == 0 and g_code == 0 and n_code == 0) else 1


if __name__ == "__main__":
    raise SystemExit(main())
