import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
LAST_CLEANUP_FILE = BASE_DIR / ".last_db_cleanup_utc"


def run_step(script_name: str, extra_args: list[str] | None = None) -> int:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    cmd = [sys.executable, str(BASE_DIR / script_name)]
    if extra_args:
        cmd.extend(extra_args)
    print(f"[{ts}] Running {' '.join(cmd)}...", flush=True)
    proc = subprocess.run(cmd, cwd=str(BASE_DIR))
    print(f"[{ts}] {script_name} exited with code {proc.returncode}", flush=True)
    return proc.returncode


def should_run_daily_cleanup() -> bool:
    if os.getenv("DISABLE_DB_CLEANUP", "0") == "1":
        return False
    if os.getenv("FORCE_DB_CLEANUP", "0") == "1":
        return True
    today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if LAST_CLEANUP_FILE.exists():
        last_day = LAST_CLEANUP_FILE.read_text(encoding="utf-8").strip()
        if last_day == today_utc:
            return False
    return True


def mark_cleanup_ran_today() -> None:
    today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    LAST_CLEANUP_FILE.write_text(today_utc + "\n", encoding="utf-8")


def main() -> int:
    mode = os.getenv("PIPELINE_MODE", "full").strip().lower()
    if mode == "grade_only":
        print("[MODE: grade_only] Skipping dafabet_auto_runner.py scraper step.", flush=True)
        c_code = 0
    else:
        c_code = run_step("dafabet_auto_runner.py")
    g_code = run_step("dafabet_grader.py")
    cc_code = 0 if mode == "grade_only" else run_step("cricket_auto_runner.py")
    cg_code = run_step("cricket_grader.py")
    ms_code = 0 if mode == "grade_only" else run_step("multi_sport_runner.py")

    cl_code = 0
    cleanup_script = BASE_DIR / "db_cleanup.py"
    if cleanup_script.exists() and should_run_daily_cleanup():
        args = []
        if os.getenv("CLEANUP_DRY_RUN", "0") == "1":
            args.append("--dry-run")
        cl_code = run_step("db_cleanup.py", args)
        if cl_code == 0 and os.getenv("CLEANUP_DRY_RUN", "0") != "1":
            mark_cleanup_ran_today()

    if cleanup_script.exists() and os.getenv("DISABLE_DB_CLEANUP", "0") != "1":
        dedup_args = ["--dedup-odds"]
        if os.getenv("CLEANUP_DRY_RUN", "0") == "1":
            dedup_args.append("--dry-run")
        d_code = run_step("db_cleanup.py", dedup_args)
        if d_code != 0:
            cl_code = d_code

    n_code = run_step("notify_predictions.py")
    return 0 if (c_code == 0 and g_code == 0 and cc_code == 0 and cg_code == 0 and ms_code == 0 and cl_code == 0 and n_code == 0) else 1


if __name__ == "__main__":
    raise SystemExit(main())
