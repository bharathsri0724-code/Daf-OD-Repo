import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List
import requests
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
LIVE_ODDS_API_URL = os.environ.get("LIVE_DAFABET_ODDS_URL", "").strip()
LIVE_SCORES_API_URL = os.environ.get(
    "LIVE_SCORES_API_URL", "http://127.0.0.1:3000/api/live-scores"
).strip()
POLL_SECONDS = int(os.environ.get("LIVE_POLL_SECONDS", "20"))

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Missing Supabase URL or key in .env.local / environment")

sb = create_client(SUPABASE_URL, SUPABASE_KEY)


def fetch_live_scores_map() -> Dict[str, Dict[str, Any]]:
    score_map: Dict[str, Dict[str, Any]] = {}
    try:
        resp = requests.get(LIVE_SCORES_API_URL, timeout=8)
        if resp.ok:
            payload = resp.json()
            items = payload if isinstance(payload, list) else payload.get("matches", [])
            for item in items:
                mid = str(item.get("match_id") or item.get("id") or "").strip()
                if not mid:
                    continue
                norm = mid.removeprefix("dafabet_")
                info = {
                    "minute": int(item.get("minute") or item.get("match_minute") or 0),
                    "home_goals": int(item.get("home_goals") or item.get("homeScore") or 0),
                    "away_goals": int(item.get("away_goals") or item.get("awayScore") or 0),
                    "is_live": bool(item.get("isLive", True)),
                }
                score_map[mid] = info
                score_map[norm] = info
    except Exception as exc:
        print(f"[live-scores] fallback ({exc})")
    return score_map


def fetch_live_odds_rows() -> List[Dict[str, Any]]:
    if not LIVE_ODDS_API_URL:
        return []
    resp = requests.get(LIVE_ODDS_API_URL, timeout=12)
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else data.get("rows", [])


def normalize_live_tick(
    raw: Dict[str, Any], scores: Dict[str, Dict[str, Any]], now_iso: str
) -> Dict[str, Any] | None:
    raw_id = str(raw.get("match_id") or "").strip()
    home_team = str(raw.get("home_team") or "").strip()
    away_team = str(raw.get("away_team") or "").strip()
    outcome_name = str(raw.get("outcome_name") or "").strip()
    try:
        point = float(raw.get("point"))
        odds = float(raw.get("odds"))
    except (TypeError, ValueError):
        return None

    if not raw_id or not home_team or not away_team or odds <= 1.0:
        return None
    if outcome_name not in ("Over", "Under"):
        return None

    match_id = raw_id if raw_id.startswith("dafabet_") else f"dafabet_{raw_id}"
    sc = scores.get(match_id) or scores.get(raw_id.removeprefix("dafabet_")) or {}

    minute = int(raw.get("match_minute") if raw.get("match_minute") is not None else sc.get("minute", 0))
    h_goals = int(
        raw.get("current_home_goals")
        if raw.get("current_home_goals") is not None
        else sc.get("home_goals", 0)
    )
    a_goals = int(
        raw.get("current_away_goals")
        if raw.get("current_away_goals") is not None
        else sc.get("away_goals", 0)
    )

    return {
        "match_id": match_id,
        "sport": str(raw.get("sport") or "Football"),
        "home_team": home_team,
        "away_team": away_team,
        "commence_time": raw.get("commence_time"),
        "match_minute": max(0, min(120, minute)),
        "current_home_goals": max(0, h_goals),
        "current_away_goals": max(0, a_goals),
        "bookmaker": "Dafabet",
        "outcome_name": outcome_name,
        "point": point,
        "odds": odds,
        "fetched_at": now_iso,
    }


def run_once() -> int:
    now_iso = datetime.now(timezone.utc).isoformat()
    scores = fetch_live_scores_map()
    raw_rows = fetch_live_odds_rows()
    ticks = [
        tick
        for r in raw_rows
        if (tick := normalize_live_tick(r, scores, now_iso)) is not None
    ]
    if not ticks:
        return 0
    sb.table("live_totals_ticks").insert(ticks).execute()
    return len(ticks)


def main() -> None:
    print(f"Starting live Dafabet collector (interval={POLL_SECONDS}s)...")
    while True:
        try:
            inserted = run_once()
            print(f"[{datetime.now().strftime('%H:%M:%S')}] Inserted {inserted} live ticks")
        except Exception as exc:
            print(f"[{datetime.now().strftime('%H:%M:%S')}] Collector error: {exc}")
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
