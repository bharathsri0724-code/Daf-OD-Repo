import importlib.util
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
LIVE_SCORES_API_URL = os.environ.get(
    "LIVE_SCORES_API_URL", "https://daf-od-repo.vercel.app/api/live-scores"
).strip()
POLL_SECONDS = int(os.environ.get("LIVE_POLL_SECONDS", "20"))

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Missing Supabase URL or key in .env.local / environment")

sb = create_client(SUPABASE_URL, SUPABASE_KEY)


def load_runner_module():
    runner_path = Path(__file__).resolve().parent / "dafabet_auto_runner.py"
    spec = importlib.util.spec_from_file_location("dafabet_auto_runner", runner_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {runner_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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
                }
                score_map[mid] = info
                score_map[norm] = info
    except Exception as exc:
        print(f"[live-scores] fallback ({exc})")
    return score_map


def collect_live_rows_from_runner() -> List[Dict[str, Any]]:
    runner = load_runner_module()
    from playwright.sync_api import sync_playwright

    sports_urls_raw = os.getenv("DAFABET_SPORTS_URLS", "https://sports.playveer.com/in/sports/240-FOOT")
    urls = [u.strip() for u in sports_urls_raw.split(",") if u.strip()]
    proxy = os.getenv("DAFABET_PROXY")

    events_by_id: Dict[str, Dict[str, Any]] = {}
    market_to_event: Dict[str, str] = {}
    live_event_ids: set[str] = set()
    live_markets: List[Dict[str, Any]] = []

    def handle_response(response):
        try:
            ct = (response.headers or {}).get("content-type", "").lower()
            if "json" not in ct or response.status != 200:
                return
            data = response.json()
            url = response.url or ""
            if "/xapi/rest/live/events" in url and isinstance(data, dict):
                evs = data.get("events") or data.get("data") or []
                for ev in evs:
                    if isinstance(ev, dict):
                        runner.index_event(ev, events_by_id, market_to_event, is_live=True)
                        eid = str(ev.get("id") or ev.get("eventId") or "")
                        if eid:
                            live_event_ids.add(eid)
            elif isinstance(data, dict) and isinstance(data.get("markets"), list):
                for m in data["markets"]:
                    if isinstance(m, dict):
                        live_markets.append(m)
        except Exception:
            pass

    launch_kwargs: Dict[str, Any] = {"headless": True}
    if proxy:
        launch_kwargs["proxy"] = {"server": proxy}

    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs)
        context = browser.new_context(ignore_https_errors=True)
        page = context.new_page()
        page.on("response", handle_response)
        for u in urls:
            page.goto(u, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(4000)
        browser.close()

    rows: List[Dict[str, Any]] = []
    for m in live_markets:
        parsed: List[Dict[str, Any]] = []
        runner.parse_market_into_rows(m, events_by_id, market_to_event, parsed)
        for r in parsed:
            mid = str(r.get("match_id") or "")
            raw_eid = mid.removeprefix("dafabet_")
            if raw_eid in live_event_ids or "[LIVE]" in str(r.get("sport") or r.get("league") or ""):
                rows.append(r)
    return rows


def run_once() -> int:
    now_iso = datetime.now(timezone.utc).isoformat()
    scores = fetch_live_scores_map()
    raw_rows = collect_live_rows_from_runner()

    ticks: List[Dict[str, Any]] = []
    for r in raw_rows:
        mid = str(r.get("match_id") or "").strip()
        home_team = str(r.get("home_team") or "").strip()
        away_team = str(r.get("away_team") or "").strip()
        outcome_name = str(r.get("outcome_name") or "").strip()
        if not mid or not home_team or not away_team or outcome_name not in ("Over", "Under"):
            continue

        sc = scores.get(mid) or scores.get(mid.removeprefix("dafabet_")) or {}
        ticks.append(
            {
                "match_id": mid if mid.startswith("dafabet_") else f"dafabet_{mid}",
                "sport": str(r.get("sport") or r.get("league") or "Football"),
                "home_team": home_team,
                "away_team": away_team,
                "commence_time": r.get("commence_time"),
                "match_minute": max(0, min(120, int(sc.get("minute", 0)))),
                "current_home_goals": max(0, int(sc.get("home_goals", 0))),
                "current_away_goals": max(0, int(sc.get("away_goals", 0))),
                "bookmaker": "Dafabet",
                "outcome_name": outcome_name,
                "point": float(r["point"]),
                "odds": float(r["odds"]),
                "fetched_at": now_iso,
            }
        )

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
