import math
import os
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple
from dotenv import load_dotenv
from supabase import create_client

for env_file in [".env.local", ".env"]:
    if Path(env_file).exists():
        load_dotenv(env_file, override=False)

SUPABASE_URL = os.environ.get("NEXT_PUBLIC_SUPABASE_URL") or os.environ.get("SUPABASE_URL")
SUPABASE_KEY = (
    os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    or os.environ.get("NEXT_PUBLIC_SUPABASE_ANON_KEY")
)

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Missing Supabase credentials in .env.local / .env")

sb = create_client(SUPABASE_URL, SUPABASE_KEY)


def settle_outcome(outcome_name: str, point: float, total_goals: int) -> str:
    """Return WON, LOST, or PUSH for Asian/decimal Over/Under goal totals."""
    frac = round(point % 1, 2)
    if abs(frac - 0.25) < 1e-6 or abs(frac - 0.75) < 1e-6:
        low_pt = point - 0.25
        high_pt = point + 0.25
        s1 = settle_outcome(outcome_name, low_pt, total_goals)
        s2 = settle_outcome(outcome_name, high_pt, total_goals)
        if s1 == s2:
            return s1
        return "HALF_WIN" if "WON" in (s1, s2) else "HALF_LOSS"

    if abs(point - round(point)) < 1e-6 and total_goals == int(round(point)):
        return "PUSH"

    if outcome_name == "Over":
        return "WON" if total_goals > point else "LOST"
    if outcome_name == "Under":
        return "WON" if total_goals < point else "LOST"
    return "PUSH"


def grade_finished_matches() -> int:
    """Grade matches present in prematch_results against tracked lines."""
    results_resp = (
        sb.table("prematch_results")
        .select("match_id,home_goals,away_goals")
        .limit(1000)
        .execute()
    )
    results = results_resp.data or []
    graded_count = 0

    for res in results:
        status = str(res.get("status") or "").upper()
        if "status" in res and status and status not in ("FT", "FINISHED", "FINAL", "COMPLETED", "AET"):
            continue
        mid = str(res.get("match_id") or "").strip()
        if not mid:
            continue
        try:
            total_goals = int(res["home_goals"]) + int(res["away_goals"])
        except (TypeError, ValueError, KeyError):
            continue

        ticks_resp = (
            sb.table("live_totals_ticks")
            .select("match_id,point,outcome_name,odds,fetched_at,home_team,away_team,sport")
            .eq("match_id", mid)
            .order("fetched_at", desc=False)
            .limit(500)
            .execute()
        )
        ticks = ticks_resp.data or []
        grouped: Dict[Tuple[float, str], List[float]] = defaultdict(list)
        meta: Dict[Tuple[float, str], Dict[str, Any]] = {}

        for t in ticks:
            pt = round(float(t["point"]), 2)
            side = str(t["outcome_name"])
            odds = float(t["odds"])
            grouped[(pt, side)].append(odds)
            meta[(pt, side)] = t

        for (pt, side), series in grouped.items():
            if not series:
                continue
            status_grade = settle_outcome(side, pt, total_goals)
            m_row = meta[(pt, side)]
            payload = {
                "match_id": mid,
                "point": pt,
                "outcome_name": side,
                "open_odds": series[0],
                "closing_odds": series[-1],
                "final_total_goals": total_goals,
                "grade_status": status_grade,
                "graded_at": datetime.now(timezone.utc).isoformat(),
            }
            sb.table("graded_line_outcomes").upsert(
                payload, on_conflict="match_id,point,outcome_name"
            ).execute()
            graded_count += 1

    return graded_count


def refresh_historical_line_stats() -> int:
    """Aggregate graded_line_outcomes into historical_line_stats."""
    rows_resp = (
        sb.table("graded_line_outcomes")
        .select("point,outcome_name,open_odds,closing_odds,grade_status")
        .limit(5000)
        .execute()
    )
    rows = rows_resp.data or []
    agg: Dict[Tuple[float, str, str], List[int]] = defaultdict(lambda: [0, 0, 0, 0])

    for r in rows:
        grade = str(r.get("grade_status") or "").upper()
        if grade not in ("WON", "LOST", "PUSH", "HALF_WIN", "HALF_LOSS"):
            continue
        try:
            pt = round(float(r["point"]), 2)
            side = str(r["outcome_name"])
            o_open = float(r.get("open_odds") or 0)
            o_close = float(r.get("closing_odds") or 0)
            move_pct = ((o_close - o_open) / o_open * 100.0) if o_open > 1 and o_close > 1 else 0.0
            bucket = "STEAM" if move_pct <= -2.0 else ("DRIFT" if move_pct >= 2.0 else "FLAT")

            b = agg[(pt, side, bucket)]
            b[0] += 1
            if grade == "WON":
                b[1] += 1
            elif grade == "LOST":
                b[2] += 1
            elif grade == "PUSH":
                b[3] += 1
            elif grade == "HALF_WIN":
                b[1] += 1
            elif grade == "HALF_LOSS":
                b[2] += 1
        except (TypeError, ValueError, KeyError):
            continue

    now_iso = datetime.now(timezone.utc).isoformat()
    out_rows: List[Dict[str, Any]] = []
    for (pt, side, bucket), (total, wins, losses, pushes) in agg.items():
        decided = wins + losses
        hit_rate = round((wins / decided) * 100.0, 2) if decided > 0 else 0.0
        out_rows.append(
            {
                "point": pt,
                "outcome_name": side,
                "move_bucket": bucket,
                "total_settled": total,
                "wins": wins,
                "losses": losses,
                "pushes": pushes,
                "hit_rate_pct": hit_rate,
                "updated_at": now_iso,
            }
        )

    if not out_rows:
        return 0
    sb.table("historical_line_stats").upsert(
        out_rows, on_conflict="point,outcome_name,move_bucket"
    ).execute()
    return len(out_rows)


def run_calibration_cycle() -> Tuple[int, int]:
    graded = grade_finished_matches()
    stats_updated = refresh_historical_line_stats()
    return graded, stats_updated


if __name__ == "__main__":
    g, s = run_calibration_cycle()
    print(f"Graded lines: {g} | Historical stat buckets updated: {s}")
