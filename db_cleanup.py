import argparse
import os
from datetime import datetime, timedelta, timezone
from supabase import create_client


from pathlib import Path


def load_local_env() -> None:
    base = Path(__file__).resolve().parent
    for env_name in (".env.local", ".env"):
        env_path = base / env_name
        if not env_path.exists():
            continue
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val


def get_supabase():
    load_local_env()
    url = (os.getenv("SUPABASE_URL") or os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip()
    key = (
        os.getenv("SUPABASE_SERVICE_ROLE_KEY")
        or os.getenv("SUPABASE_KEY")
        or ""
    ).strip()
    if not url or not key:
        raise RuntimeError("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY for db_cleanup.py")
    return create_client(url, key)


def detect_timestamp_col(sb, table_name: str, candidates: list[str]) -> str | None:
    sample = sb.table(table_name).select("*").limit(1).execute()
    if not sample.data:
        return candidates[0] if candidates else None
    keys = set(sample.data[0].keys())
    for col in candidates:
        if col in keys:
            return col
    return None


def prune_older_than(sb, table_name: str, date_cols: list[str], cutoff_iso: str, dry_run: bool) -> int:
    col = detect_timestamp_col(sb, table_name, date_cols)
    if not col:
        print(f"  [skip] {table_name}: no matching timestamp column among {date_cols}")
        return 0

    existing = sb.table(table_name).select("*", count="exact").lt(col, cutoff_iso).limit(1).execute()
    matched = existing.count if existing.count is not None else len(existing.data or [])

    mode_label = "DRY-RUN" if dry_run else "DELETE"
    print(f"  [{mode_label}] {table_name}.{col} < {cutoff_iso}: {matched} row(s) matched")

    if not dry_run and matched > 0:
        sb.table(table_name).delete().lt(col, cutoff_iso).execute()
        print(f"  [deleted] {table_name}: pruned rows older than {cutoff_iso}")

    return matched




def deduplicate_odds_rows(sb, table_name: str = "prematch_totals", dry_run: bool = False) -> int:
    """Remove duplicate odds rows sharing (match_id, bookmaker, outcome_name, point, odds), keeping latest."""
    try:
        resp = sb.table(table_name).select("*").limit(5000).execute()
    except Exception as exc:
        print(f"  [skip] {table_name} dedup query failed: {exc}")
        return 0

    rows = resp.data or []
    if not rows:
        print(f"  [dedup] {table_name}: no rows found")
        return 0

    ts_col = next(
        (c for c in ["captured_at", "fetched_at", "recorded_at", "created_at", "updated_at"] if c in rows[0]),
        None,
    )
    pk_col = next((c for c in ["id", "row_id", "uuid"] if c in rows[0]), None)

    seen_keep: dict[tuple, dict] = {}
    dup_ids = []

    def sort_key(r: dict):
        t_val = str(r.get(ts_col) or "") if ts_col else ""
        p_val = str(r.get(pk_col) or "") if pk_col else ""
        return (t_val, p_val)

    for r in sorted(rows, key=sort_key, reverse=True):
        key = (
            r.get("match_id"),
            r.get("bookmaker"),
            r.get("outcome_name"),
            r.get("point"),
            r.get("odds"),
        )
        if key not in seen_keep:
            seen_keep[key] = r
        elif pk_col and r.get(pk_col) is not None:
            dup_ids.append(r.get(pk_col))

    mode_label = "DRY-RUN" if dry_run else "DELETE"
    print(f"  [{mode_label}] {table_name} duplicate odds rows found: {len(dup_ids)}")

    if not dry_run and pk_col and dup_ids:
        chunk_size = 100
        deleted = 0
        for i in range(0, len(dup_ids), chunk_size):
            chunk = dup_ids[i : i + chunk_size]
            sb.table(table_name).delete().in_(pk_col, chunk).execute()
            deleted += len(chunk)
        print(f"  [deleted] {table_name}: removed {deleted} duplicate odds row(s)")
        return deleted

    return len(dup_ids)


def main() -> int:
    parser = argparse.ArgumentParser(description="Prune stale high-volume rows while preserving results/win ratios.")
    parser.add_argument("--dry-run", action="store_true", help="Count matching rows without deleting.")
    parser.add_argument("--dedup-odds", action="store_true", help="Delete duplicate odds rows in prematch_totals.")
    parser.add_argument(
        "--days",
        type=int,
        default=int(os.getenv("CLEANUP_RETENTION_DAYS", "14")),
        help="Retention window in days (default: 14).",
    )
    args = parser.parse_args()

    dry_run = args.dry_run or (os.getenv("CLEANUP_DRY_RUN", "0") == "1")
    retention_days = max(1, args.days)
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)
    cutoff_iso = cutoff.isoformat()

    print(f"Running db_cleanup.py (retention={retention_days}d, cutoff={cutoff_iso}, dry_run={dry_run})")
    sb = get_supabase()

    # 1. Prune old raw odds ticks in prematch_totals (keeps recent 14 days for active/recent grading)
    prune_older_than(
        sb,
        "prematch_totals",
        ["captured_at", "fetched_at", "recorded_at", "updated_at", "created_at", "commence_time"],
        cutoff_iso,
        dry_run=dry_run,
    )

    # 2. Prune old sent alert deduplication rows past retention window
    prune_older_than(
        sb,
        "sent_prediction_alerts",
        ["sent_at", "created_at", "updated_at", "commence_time"],
        cutoff_iso,
        dry_run=dry_run,
    )

    if args.dedup_odds or (os.getenv("DEDUP_ODDS", "1") == "1"):
        deduplicate_odds_rows(sb, "prematch_totals", dry_run=dry_run)

    # NOTE: prematch_results and graded_line_outcomes are intentionally untouched to preserve win ratios.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
