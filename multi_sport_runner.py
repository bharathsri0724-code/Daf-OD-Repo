from dotenv import load_dotenv
from pathlib import Path

for env_file in (".env", ".env.local"):
    if Path(env_file).exists():
        load_dotenv(dotenv_path=Path(env_file), override=True)

import os
import re
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright
from supabase import create_client

SUPABASE_URL = os.environ["SUPABASE_URL"].strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip()
DAFABET_PROXY = os.getenv("DAFABET_PROXY")

# Set INCLUDE_FOOT_AND_CRIC=1 only if you want multi_sport_runner.py to also collect FOOT & CRIC
INCLUDE_FOOT_AND_CRIC = os.getenv("INCLUDE_FOOT_AND_CRIC", "0").strip() == "1"

# Strictly scoped to UI SportFilter options and selected full-match markets
UI_SPORT_CONFIG = {
    "TENN": {
        "tag": "TENNIS",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 12.5,
        "max_pt": 55.5,
    },
    "BASK": {
        "tag": "BASKETBALL",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 120.5,
        "max_pt": 275.5,
    },
    "TABL": {
        "tag": "TABLE_TENNIS",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 45.5,
        "max_pt": 135.5,
    },
    "ICEH": {
        "tag": "ICE_HOCKEY",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 3.5,
        "max_pt": 9.5,
    },
}

if INCLUDE_FOOT_AND_CRIC:
    UI_SPORT_CONFIG["FOOT"] = {
        "tag": "FOOTBALL",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 0.5,
        "max_pt": 9.5,
    }
    UI_SPORT_CONFIG["CRIC"] = {
        "tag": "CRICKET",
        "allow_winner": True,
        "allow_totals": True,
        "min_pt": 20.0,
        "max_pt": 850.0,
    }

DEFAULT_URLS = [
    "https://sports.playveer.com/in/sports/239-TENN",
    "https://sports.playveer.com/in/live/sport/239-TENN",
    "https://sports.playveer.com/in/sports/227-BASK",
    "https://sports.playveer.com/in/live/sport/227-BASK",
    "https://sports.playveer.com/in/sports/245-TABL",
    "https://sports.playveer.com/in/live/sport/245-TABL",
    "https://sports.playveer.com/in/sports/210-ICEH",
    "https://sports.playveer.com/in/live/sport/210-ICEH",
]
if INCLUDE_FOOT_AND_CRIC:
    DEFAULT_URLS.extend([
        "https://sports.playveer.com/in/sports/240-FOOT",
        "https://sports.playveer.com/in/sports/215-CRIC",
    ])

raw_urls = os.getenv("DAFABET_MULTISPORT_URLS", ",".join(DEFAULT_URLS))
TARGET_URLS = [u.strip() for u in raw_urls.split(",") if u.strip()]

supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)


def is_simulated(blob: str) -> bool:
    low = blob.lower()
    return (
        "simulated reality" in low
        or "virtual" in low
        or "electronic league" in low
        or "e-basket" in low
        or "e-hockey" in low
        or "e-football" in low
        or "e-soccer" in low
        or "e-cricket" in low
        or "esport" in low
        or bool(re.search(r"\bsrl\b", low))
    )


def split_teams(description: str) -> tuple[str, str]:
    for sep in [" vs ", " v ", " - "]:
        if sep in description:
            parts = description.split(sep, 1)
            return parts[0].strip(), parts[1].strip()
    return description.strip(), "Opponent"


def extract_league(event_paths: list, fallback: str) -> str:
    if not isinstance(event_paths, list) or not event_paths:
        return fallback
    names = [p.get("description") for p in event_paths if isinstance(p, dict) and p.get("description")]
    if len(names) >= 3:
        return f"{names[1]} - {names[2]}"
    return names[-1] if names else fallback


def extract_decimal_price(outcome: dict) -> float:
    cp = outcome.get("consolidatedPrice")
    if isinstance(cp, dict):
        cur = cp.get("currentPrice")
        if isinstance(cur, dict) and cur.get("decimal") is not None:
            return float(cur["decimal"])
    price = outcome.get("price")
    if isinstance(price, dict):
        val = price.get("decimal") or price.get("dec") or price.get("odds") or price.get("price")
        if val is not None:
            return float(val)
    elif price is not None:
        return float(price)
    for k in ("decimalOdds", "odds", "dec"):
        if outcome.get(k) is not None:
            return float(outcome[k])
    return 0.0


def index_event(ev: dict, events_by_id: dict, market_to_event: dict, is_live: bool):
    if not isinstance(ev, dict):
        return
    sp_code = str(ev.get("sportCode") or "").upper()
    cfg = UI_SPORT_CONFIG.get(sp_code)
    if not cfg:
        return

    eid = ev.get("id")
    desc = ev.get("description") or ""
    if not eid or not desc:
        return

    league = extract_league(ev.get("eventPaths") or [], cfg["tag"])
    if is_simulated(f"{sp_code} {league} {desc}"):
        return

    home, away = split_teams(desc)
    tag = f"[LIVE] [{cfg['tag']}] {league}" if is_live else f"[{cfg['tag']}] {league}"
    commence = ev.get("eventDate") or datetime.now(timezone.utc).isoformat()

    events_by_id[str(eid)] = {
        "match_id": str(eid),
        "sp_code": sp_code,
        "sport": tag,
        "home_team": home,
        "away_team": away,
        "commence_time": str(commence),
    }
    for m in ev.get("markets") or []:
        if isinstance(m, dict) and m.get("id") is not None:
            market_to_event[str(m["id"])] = str(eid)
        elif isinstance(m, (int, str)):
            market_to_event[str(m)] = str(eid)


def normalize_side(o_desc: str, home: str, away: str, idx: int) -> str | None:
    low = o_desc.lower().strip()
    h_low = home.lower().strip()
    a_low = away.lower().strip()
    if low in ("1", "home", h_low) or (len(h_low) >= 4 and h_low in low):
        return "Home"
    if low in ("2", "away", a_low) or (len(a_low) >= 4 and a_low in low):
        return "Away"
    if "draw" in low or "tie" in low or low == "x":
        return None
    return "Home" if idx == 0 else ("Away" if idx == 1 else None)


def parse_selected_market(m: dict, events_by_id: dict, market_to_event: dict, captured: list, fetched_at: str):
    if not isinstance(m, dict) or m.get("status") not in (None, "open", "OPEN"):
        return
    mid = str(m.get("id") or "")
    eid = str(m.get("eventId") or market_to_event.get(mid) or "")
    ev_info = events_by_id.get(eid)
    if not ev_info:
        return

    cfg = UI_SPORT_CONFIG.get(ev_info["sp_code"])
    if not cfg:
        return

    m_desc = str(m.get("description") or "").strip().lower()
    outcomes = [o for o in (m.get("outcomes") or []) if isinstance(o, dict) and not o.get("hidden") and not o.get("withdrawn")]
    if not outcomes:
        return

    # Selected Market 1: Full-Match Winner (point = 0.0)
    is_winner = cfg["allow_winner"] and any(
        k in m_desc for k in ("match winner", "winner", "money line", "moneyline", "to win", "1x2", "match result")
    ) and not any(
        excl in m_desc for excl in ("set ", "quarter", "half", "period", "player", "handicap", "spread", "toss")
    )
    if is_winner and len(outcomes) in (2, 3):
        for idx, out in enumerate(outcomes):
            o_desc = str(out.get("description") or out.get("name") or "").strip()
            side = normalize_side(o_desc, ev_info["home_team"], ev_info["away_team"], idx)
            if not side:
                continue
            odds_val = extract_decimal_price(out)
            if 1.01 <= odds_val <= 50.0:
                captured.append({
                    "match_id": ev_info["match_id"],
                    "sport": ev_info["sport"],
                    "home_team": ev_info["home_team"],
                    "away_team": ev_info["away_team"],
                    "commence_time": ev_info["commence_time"],
                    "bookmaker": "Dafabet",
                    "outcome_name": side,
                    "point": 0.0,
                    "odds": round(odds_val, 3),
                    "fetched_at": fetched_at,
                })
        return

    # Selected Market 2: Full-Match Totals Over / Under within sport line range
    is_total = cfg["allow_totals"] and ("total" in m_desc or "over/under" in m_desc or "over / under" in m_desc) and not any(
        excl in m_desc for excl in ("team", "set ", "quarter", "half", "period", "player", "card", "penalty", "wicket", "six", "four")
    )
    if is_total:
        for out in outcomes:
            o_desc = str(out.get("description") or out.get("name") or "").strip()
            match_line = re.match(r"^(Over|Under)\s*[:\-]?\s*(\d+(?:\.\d+)?)$", o_desc, re.I)
            if not match_line:
                continue
            side = match_line.group(1).capitalize()
            point = float(match_line.group(2))
            odds_val = extract_decimal_price(out)
            if cfg["min_pt"] <= point <= cfg["max_pt"] and 1.01 <= odds_val <= 50.0:
                captured.append({
                    "match_id": ev_info["match_id"],
                    "sport": ev_info["sport"],
                    "home_team": ev_info["home_team"],
                    "away_team": ev_info["away_team"],
                    "commence_time": ev_info["commence_time"],
                    "bookmaker": "Dafabet",
                    "outcome_name": side,
                    "point": round(point, 2),
                    "odds": round(odds_val, 3),
                    "fetched_at": fetched_at,
                })


def collect_multi_sport():
    fetched_at = datetime.now(timezone.utc).isoformat()
    events_by_id = {}
    market_to_event = {}
    raw_markets = []

    launch_kwargs = {"headless": True}
    if DAFABET_PROXY:
        launch_kwargs["proxy"] = {"server": DAFABET_PROXY}

    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs)
        context = browser.new_context(
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            locale="en-IN",
            ignore_https_errors=True,
        )
        page = context.new_page()

        def handle_response(response):
            try:
                ct = response.headers.get("content-type", "")
                if "json" not in ct or response.status != 200 or "/xapi/rest/" not in response.url:
                    return
                data = response.json()
                if "/xapi/rest/live/events" in response.url and isinstance(data, dict):
                    for sp in data.get("sports") or []:
                        if isinstance(sp, dict) and str(sp.get("sportCode") or "").upper() in UI_SPORT_CONFIG:
                            for ev in sp.get("events") or []:
                                index_event(ev, events_by_id, market_to_event, is_live=True)
                                for m in ev.get("markets") or []:
                                    if isinstance(m, dict) and "outcomes" in m:
                                        m.setdefault("eventId", ev.get("id"))
                                        raw_markets.append(m)
                elif "/xapi/rest/events" in response.url and isinstance(data, list):
                    for ev in data:
                        index_event(ev, events_by_id, market_to_event, is_live=False)
                        for m in ev.get("markets") or []:
                            if isinstance(m, dict) and "outcomes" in m:
                                m.setdefault("eventId", ev.get("id"))
                                raw_markets.append(m)
                elif "/xapi/rest/markets/" in response.url and isinstance(data, list):
                    raw_markets.extend(data)
            except Exception:
                pass

        page.on("response", handle_response)
        for u in TARGET_URLS:
            try:
                print(f"Navigating to {u} ...")
                page.goto(u, wait_until="domcontentloaded", timeout=45000)
                page.wait_for_timeout(6500)
                for _ in range(3):
                    page.mouse.wheel(0, 1400)
                    page.wait_for_timeout(900)
            except Exception as exc:
                print(f"Warning loading {u}: {exc}")
        browser.close()

    captured = []
    for m in raw_markets:
        parse_selected_market(m, events_by_id, market_to_event, captured, fetched_at)

    deduped = {(r["match_id"], r["outcome_name"], r["point"]): r for r in captured}
    rows = list(deduped.values())
    print(f"[{fetched_at}] UI Sports events: {len(events_by_id)} | Selected market rows: {len(rows)}")

    if rows:
        supabase.table("prematch_totals").upsert(
            rows, on_conflict="match_id,bookmaker,outcome_name,point,odds", ignore_duplicates=True
        ).execute()

        live_ticks = [
            {
                "match_id": r["match_id"],
                "sport": r["sport"],
                "home_team": r["home_team"],
                "away_team": r["away_team"],
                "commence_time": r["commence_time"],
                "match_minute": 1,
                "current_home_goals": 0,
                "current_away_goals": 0,
                "bookmaker": r["bookmaker"],
                "outcome_name": r["outcome_name"],
                "point": r["point"],
                "odds": r["odds"],
                "fetched_at": r["fetched_at"],
            }
            for r in rows
            if "[LIVE]" in r["sport"]
        ]
        if live_ticks:
            try:
                supabase.table("live_totals_ticks").upsert(
                    live_ticks, on_conflict="match_id,bookmaker,outcome_name,point,fetched_at", ignore_duplicates=True
                ).execute()
            except Exception:
                supabase.table("live_totals_ticks").insert(live_ticks).execute()
            print(f"Synced {len(live_ticks)} live UI-sport ticks into live_totals_ticks.")


if __name__ == "__main__":
    collect_multi_sport()
