import math
import os
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple
from dotenv import load_dotenv
from supabase import create_client

import live_dafabet_collector as collector
import live_grader_and_calibrator as calibrator

for env_file in [".env.local", ".env"]:
    if Path(env_file).exists():
        load_dotenv(env_file, override=False)

SUPABASE_URL = os.environ.get("NEXT_PUBLIC_SUPABASE_URL") or os.environ.get("SUPABASE_URL")
SUPABASE_KEY = (
    os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    or os.environ.get("NEXT_PUBLIC_SUPABASE_ANON_KEY")
)
POLL_SECONDS = int(os.environ.get("LIVE_POLL_SECONDS", "25"))

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Missing Supabase credentials in .env.local / .env")

sb = create_client(SUPABASE_URL, SUPABASE_KEY)

def _safe_upsert_live_predictions(rows):
    if not rows:
        return 0
    payload = [dict(r) for r in rows]
    while payload:
        try:
            sb.table("live_predictions").upsert(
                payload, on_conflict="match_id,point,outcome_name"
            ).execute()
            return len(payload)
        except Exception as exc:
            msg = str(exc)
            # Handle PGRST204: Could not find the '<col>' column of 'live_predictions'
            if "PGRST204" in msg and "column of 'live_predictions'" in msg:
                import re
                m = re.search(r"Could not find the '([^']+)' column", msg)
                if m:
                    bad_col = m.group(1)
                    for item in payload:
                        item.pop(bad_col, None)
                    continue
            raise
    return 0




def poisson_pmf(k: int, lam: float) -> float:
    if k < 0 or lam <= 0:
        return 0.0
    log_p = -lam + k * math.log(lam) - sum(math.log(i) for i in range(2, k + 1))
    return math.exp(log_p)


def over_win_probability(point: float, current_goals: int, lam_rem: float) -> float:
    max_add = max(14, math.ceil(lam_rem + 8 * math.sqrt(max(0.2, lam_rem))))

    def single_prob(pt: float) -> float:
        is_whole = abs(pt - math.floor(pt)) < 1e-6
        prob = 0.0
        for add in range(max_add + 1):
            total = current_goals + add
            if (total > math.floor(pt)) if is_whole else (total > pt):
                prob += poisson_pmf(add, lam_rem)
        return prob

    frac = round(point % 1, 2)
    if abs(frac - 0.25) < 1e-6 or abs(frac - 0.75) < 1e-6:
        return 0.5 * (single_prob(point - 0.25) + single_prob(point + 0.25))
    return single_prob(point)


def load_historical_hit_rates() -> Dict[Tuple[float, str, str], float]:
    """Build hit rate lookup by (point, outcome_name, move_bucket) from graded_line_outcomes."""
    res = (
        sb.table("graded_line_outcomes")
        .select("point,outcome_name,grade_status,open_odds,closing_odds")
        .in_("grade_status", ["WON", "LOST"])
        .limit(5000)
        .execute()
    )
    stats: Dict[Tuple[float, str, str], List[int]] = defaultdict(lambda: [0, 0])
    for row in res.data or []:
        try:
            pt = round(float(row["point"]), 2)
            side = str(row["outcome_name"])
            o_open = float(row.get("open_odds") or 0)
            o_close = float(row.get("closing_odds") or 0)
            move_pct = ((o_close - o_open) / o_open * 100.0) if o_open > 1 and o_close > 1 else 0.0
            bucket = "STEAM" if move_pct <= -2.0 else ("DRIFT" if move_pct >= 2.0 else "FLAT")
            stats[(pt, side, bucket)][1] += 1
            if row["grade_status"] == "WON":
                stats[(pt, side, bucket)][0] += 1
        except (TypeError, ValueError, KeyError):
            continue

    rates: Dict[Tuple[float, str, str], float] = {}
    for key, (wins, total) in stats.items():
        if total >= 5:
            rates[key] = round((wins / total) * 100.0, 1)
    return rates


def load_prematch_baselines(match_ids: List[str]) -> Dict[Tuple[str, float, str], Tuple[float, float, float]]:
    """Return {(match_id, point, outcome_name): (open_odds, closing_odds, move_pct)}."""
    if not match_ids:
        return {}
    clean_ids = list({m if m.startswith("dafabet_") else f"dafabet_{m}" for m in match_ids})
    res = (
        sb.table("prematch_totals")
        .select("match_id,point,outcome_name,odds,fetched_at")
        .in_("match_id", clean_ids)
        .order("fetched_at", desc=False)
        .limit(4000)
        .execute()
    )
    grouped: Dict[Tuple[str, float, str], List[float]] = defaultdict(list)
    for row in res.data or []:
        try:
            mid = str(row["match_id"])
            pt = round(float(row["point"]), 2)
            side = str(row["outcome_name"])
            odds = float(row["odds"])
            if odds > 1.0:
                grouped[(mid, pt, side)].append(odds)
        except (TypeError, ValueError, KeyError):
            continue

    baselines: Dict[Tuple[str, float, str], Tuple[float, float, float]] = {}
    for key, series in grouped.items():
        o_open = series[0]
        o_close = series[-1]
        move_pct = round(((o_close - o_open) / o_open) * 100.0, 2) if o_open > 1 else 0.0
        baselines[key] = (o_open, o_close, move_pct)
    return baselines


def generate_and_store_predictions() -> int:
    recent = (
        sb.table("live_totals_ticks")
        .select("*")
        .order("fetched_at", desc=True)
        .limit(600)
        .execute()
    )
    rows = recent.data or []
    if not rows:
        return 0

    latest_by_key: Dict[Tuple[str, float, str], Dict[str, Any]] = {}
    pair_odds: Dict[Tuple[str, float], Dict[str, float]] = defaultdict(dict)

    for r in rows:
        mid = str(r["match_id"])
        pt = round(float(r["point"]), 2)
        side = str(r["outcome_name"])
        key = (mid, pt, side)
        if key not in latest_by_key:
            latest_by_key[key] = r
            pair_odds[(mid, pt)][side] = float(r["odds"])

    match_ids = list({k[0] for k in latest_by_key})
    baselines = load_prematch_baselines(match_ids)
    hist_rates = load_historical_hit_rates()
    now_iso = datetime.now(timezone.utc).isoformat()

    predictions: List[Dict[str, Any]] = []
    for (mid, pt, side), r in latest_by_key.items():
        curr_odds = float(r["odds"])
        if curr_odds <= 1.01:
            continue

        # 1. No-vig market probability
        pair = pair_odds.get((mid, pt), {})
        if "Over" in pair and "Under" in pair and pair["Over"] > 1 and pair["Under"] > 1:
            inv_sum = (1.0 / pair["Over"]) + (1.0 / pair["Under"])
            no_vig_pct = ((1.0 / curr_odds) / inv_sum) * 100.0
        else:
            no_vig_pct = (1.0 / curr_odds) * 100.0

        # 2. Pre-match baseline & historical bucket calibration
        pre_open, pre_close, pre_move = baselines.get((mid, pt, side), (curr_odds, curr_odds, 0.0))
        bucket = "STEAM" if pre_move <= -2.0 else ("DRIFT" if pre_move >= 2.0 else "FLAT")
        hist_hit = hist_rates.get((pt, side, bucket))

        # 3. Remaining-time Poisson anchored to pre-match expected goals
        minute = max(0, min(95, int(r.get("match_minute") or 0)))
        h_goals = int(r.get("current_home_goals") or 0)
        a_goals = int(r.get("current_away_goals") or 0)
        curr_goals = h_goals + a_goals

        # Adjust baseline total expectation if pre-match market steamed toward Over or Under
        pre_lambda = pt
        if side == "Over" and pre_move <= -3.0:
            pre_lambda += 0.25
        elif side == "Under" and pre_move <= -3.0:
            pre_lambda = max(0.8, pre_lambda - 0.25)

        rem_frac = max(0.04, (90 - min(minute, 89)) / 90.0)
        lam_rem = max(0.08, pre_lambda * rem_frac)
        over_prob = over_win_probability(pt, curr_goals, lam_rem)
        poisson_pct = (over_prob * 100.0) if side == "Over" else ((1.0 - over_prob) * 100.0)

        # Blend: 55% live no-vig + 30% remaining-time Poisson + 15% historical bucket hit rate
        if hist_hit is not None:
            win_pct = 0.55 * no_vig_pct + 0.30 * poisson_pct + 0.15 * hist_hit
        else:
            win_pct = 0.65 * no_vig_pct + 0.35 * poisson_pct

        win_pct = round(max(2.0, min(98.0, win_pct)), 1)
        fair_odds = round(100.0 / win_pct, 2)
        edge_pct = round(((curr_odds - fair_odds) / fair_odds) * 100.0, 1)

        if edge_pct >= 6.0 and win_pct >= 54.0:
            signal = f"STRONG_{side.upper()}"
        elif edge_pct >= 2.5:
            signal = f"VALUE_{side.upper()}"
        elif edge_pct <= -5.0:
            signal = "AVOID"
        else:
            signal = "HOLD"

        predictions.append(
            {
                "match_id": mid,
                "point": pt,
                "outcome_name": side,
                "home_team": r["home_team"],
                "away_team": r["away_team"],
                "league": r.get("sport") or "Football",
                "match_minute": minute,
                "score_label": f"{h_goals}-{a_goals}",
                "prematch_open_odds": pre_open,
                "prematch_closing_odds": pre_close,
                "prematch_move_pct": pre_move,
                "live_odds": curr_odds,
                "fair_odds": fair_odds,
                "predicted_win_pct": win_pct,
                "edge_pct": edge_pct,
                "historical_bucket_hit_rate": hist_hit,
                "signal_tag": signal,
                "updated_at": now_iso,
            }
        )

    if not predictions:
        return 0

    sb.table("live_predictions").upsert(
        predictions, on_conflict="match_id,point,outcome_name"
    ).execute()
    return len(predictions)


def main() -> None:
    print(f"Starting Automated Live Odds & Prediction Worker (interval={POLL_SECONDS}s)...")
    cycle = 0
    while True:
        cycle += 1
        try:
            ticks_inserted = collector.run_once()
            preds_updated = generate_and_store_predictions()
            cal_msg = ""
            if cycle % 10 == 1:
                g_cnt, s_cnt = calibrator.run_calibration_cycle()
                cal_msg = f" | Graded: {g_cnt}, Stats: {s_cnt}"
            print(
                f"[{datetime.now().strftime('%H:%M:%S')}] "
                f"Live ticks inserted: {ticks_inserted} | Predictions updated: {preds_updated}{cal_msg}"
            )
        except Exception as exc:
            print(f"[{datetime.now().strftime('%H:%M:%S')}] Worker error: {exc}")
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
