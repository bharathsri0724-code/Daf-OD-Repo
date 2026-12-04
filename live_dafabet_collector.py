import importlib.util
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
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
POLL_SECONDS = int(os.environ.get("LIVE_POLL_SECONDS", "25"))

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Missing Supabase credentials in .env.local / .env")

sb = create_client(SUPABASE_URL, SUPABASE_KEY)


def load_runner_module():
    runner_path = Path(__file__).resolve().parent / "dafabet_auto_runner.py"
    spec = importlib.util.spec_from_file_location("dafabet_auto_runner", runner_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {runner_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_line_point(raw_line: str) -> Optional[float]:
    nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", raw_line or "")]
    if not nums:
        return None
    val = sum(nums) / len(nums)
    return round(val, 2)


def extract_live_score_and_minute(ev: Dict[str, Any]) -> Tuple[int, int, int]:
    clock = ev.get("clock") if isinstance(ev.get("clock"), dict) else {}
    minute = max(0, min(120, int(clock.get("minutes") or 0)))

    home_id = None
    away_id = None
    opponents = ev.get("opponents") if isinstance(ev.get("opponents"), list) else []
    if len(opponents) >= 1 and isinstance(opponents[0], dict):
        home_id = opponents[0].get("id")
    if len(opponents) >= 2 and isinstance(opponents[1], dict):
        away_id = opponents[1].get("id")

    home_goals = 0
    away_goals = 0
    scores_obj = ev.get("scores") if isinstance(ev.get("scores"), dict) else {}
    score_list = scores_obj.get("score") if isinstance(scores_obj.get("score"), list) else []

    for idx, entry in enumerate(score_list):
        if not isinstance(entry, dict):
            continue
        pts = int(float(entry.get("points") or entry.get("formattedPoints") or 0))
        oid = entry.get("opponentId")
        if home_id is not None and oid == home_id:
            home_goals = pts
        elif away_id is not None and oid == away_id:
            away_goals = pts
        elif home_id is None and away_id is None:
            if idx == 0:
                home_goals = pts
            elif idx == 1:
                away_goals = pts

    return minute, home_goals, away_goals


def parse_live_market(
    m: Dict[str, Any],
    events_by_id: Dict[str, Dict[str, Any]],
    market_to_event: Dict[str, str],
    runner: Any,
    fetched_at: str,
) -> List[Dict[str, Any]]:
    if not isinstance(m, dict):
        return []
    status = str(m.get("status") or "").lower()
    if status and status not in ("open", "active", "suspended_display", ""):
        if status not in ("open",):
            return []

    m_desc = str(m.get("description") or "").strip().lower()
    is_totals = (
        m_desc in ("total goals", "over/under", "over / under", "o/u", "match total", "total match goals")
        or (
            ("total" in m_desc or "over/under" in m_desc or "over / under" in m_desc)
            and not any(
                excl in m_desc
                for excl in (
                    "team",
                    "home",
                    "away",
                    "corner",
                    "card",
                    "booking",
                    "half",
                    "1st",
                    "2nd",
                    "player",
                    "goal range",
                    "asian",
                )
            )
        )
    )
    if not is_totals:
        return []

    mid = str(m.get("id") or "")
    eid = str(m.get("eventId") or market_to_event.get(mid) or "")
    ev_info = events_by_id.get(eid)
    if not ev_info:
        return []

    rows: List[Dict[str, Any]] = []
    for out in m.get("outcomes") or []:
        if not isinstance(out, dict):
            continue
        if out.get("hidden") or out.get("withdrawn"):
            continue

        o_desc = str(out.get("description") or out.get("name") or "").strip()
        side_match = re.match(r"^(Over|Under)\b(.*)$", o_desc, re.I)
        if not side_match:
            continue

        side = side_match.group(1).capitalize()
        line_str = side_match.group(2).strip()
        if not line_str and m.get("handicap") is not None:
            line_str = str(m.get("handicap"))
        if not line_str and out.get("handicap") is not None:
            line_str = str(out.get("handicap"))

        point = parse_line_point(line_str)
        if point is None:
            continue

        odds_val = float(runner.extract_decimal_price(out) or 0.0)
        if 0.5 <= point <= 9.5 and 1.01 <= odds_val <= 100.0:
            rows.append(
                {
                    "match_id": ev_info["match_id"],
                    "sport": ev_info["sport"],
                    "home_team": ev_info["home_team"],
                    "away_team": ev_info["away_team"],
                    "commence_time": ev_info["commence_time"],
                    "bookmaker": "Dafabet",
                    "outcome_name": side,
                    "point": point,
                    "odds": round(odds_val, 3),
                    "fetched_at": fetched_at,
                }
            )
    return rows


def collect_live_rows_from_runner(fetched_at: str) -> Tuple[List[Dict[str, Any]], Dict[str, Tuple[int, int, int]]]:
    runner = load_runner_module()
    from playwright.sync_api import sync_playwright

    default_live_urls = "https://sports.playveer.com/in/live/sport/240-FOOT"
    live_urls_raw = os.getenv("DAFABET_LIVE_URLS") or default_live_urls
    urls = [u.strip() for u in live_urls_raw.split(",") if u.strip()]
    proxy = os.getenv("DAFABET_PROXY")

    events_by_id: Dict[str, Dict[str, Any]] = {}
    market_to_event: Dict[str, str] = {}
    live_event_ids: set[str] = set()
    event_state_by_id: Dict[str, Tuple[int, int, int]] = {}
    raw_markets: List[Dict[str, Any]] = []

    def register_event(ev: Dict[str, Any], force_live: bool = False):
        if not isinstance(ev, dict):
            return
        if ev.get("sportCode") and ev.get("sportCode") != "FOOT":
            return
        eid = str(ev.get("id") or "").strip()
        if not eid:
            return
        is_live_ev = force_live or bool(
            ev.get("isLive") or ev.get("inPlay") or ev.get("clock") or ev.get("currentPeriodNumber")
        )
        runner.index_event(ev, events_by_id, market_to_event, is_live=is_live_ev)
        if is_live_ev:
            live_event_ids.add(eid)
            event_state_by_id[eid] = extract_live_score_and_minute(ev)
        for m in ev.get("markets") or []:
            if isinstance(m, dict) and "outcomes" in m:
                m.setdefault("eventId", ev.get("id"))
                raw_markets.append(m)

    def handle_response(response):
        try:
            ct = (response.headers or {}).get("content-type", "")
            if "json" not in ct or response.status != 200:
                return
            url = response.url
            if "/xapi/rest/" not in url:
                return

            data = response.json()

            if "/xapi/rest/live/events" in url and isinstance(data, dict):
                for sp in data.get("sports") or []:
                    if isinstance(sp, dict) and (sp.get("sportCode") == "FOOT" or sp.get("id") == 240):
                        for ev in sp.get("events") or []:
                            register_event(ev, force_live=True)

            elif "/xapi/rest/events" in url and isinstance(data, list):
                for ev in data:
                    register_event(ev, force_live=("includeliveevents=true" in url.lower()))

            elif "/xapi/rest/markets/" in url and isinstance(data, list):
                for m in data:
                    if isinstance(m, dict):
                        raw_markets.append(m)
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
            page.wait_for_timeout(7000)
            for _ in range(5):
                page.mouse.wheel(0, 1400)
                page.wait_for_timeout(1200)
        browser.close()

    captured_rows: List[Dict[str, Any]] = []
    for m in raw_markets:
        captured_rows.extend(parse_live_market(m, events_by_id, market_to_event, runner, fetched_at))

    deduped: Dict[Tuple[str, str, float], Dict[str, Any]] = {}
    for r in captured_rows:
        mid = str(r.get("match_id") or "")
        raw_eid = mid.removeprefix("dafabet_")
        sport_label = str(r.get("sport") or r.get("league") or "")
        if raw_eid in live_event_ids or "[LIVE]" in sport_label:
            key = (mid, str(r["outcome_name"]), float(r["point"]))
            deduped[key] = r

    print(
        f"[{fetched_at}] Live Football events: {len(live_event_ids)} | "
        f"Markets inspected: {len(raw_markets)} | Live O/U rows: {len(deduped)}"
    )
    return list(deduped.values()), event_state_by_id


def run_once() -> int:
    now_iso = datetime.now(timezone.utc).isoformat()
    raw_rows, event_state_by_id = collect_live_rows_from_runner(now_iso)

    ticks: List[Dict[str, Any]] = []
    for r in raw_rows:
        mid = str(r.get("match_id") or "").strip()
        home_team = str(r.get("home_team") or "").strip()
        away_team = str(r.get("away_team") or "").strip()
        outcome_name = str(r.get("outcome_name") or "").strip()
        if not mid or not home_team or not away_team or outcome_name not in ("Over", "Under"):
            continue

        raw_eid = mid.removeprefix("dafabet_")
        minute, h_goals, a_goals = event_state_by_id.get(raw_eid, (0, 0, 0))
        ticks.append(
            {
                "match_id": mid if mid.startswith("dafabet_") else f"dafabet_{mid}",
                "sport": str(r.get("sport") or r.get("league") or "Football"),
                "home_team": home_team,
                "away_team": away_team,
                "commence_time": r.get("commence_time"),
                "match_minute": minute,
                "current_home_goals": h_goals,
                "current_away_goals": a_goals,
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
