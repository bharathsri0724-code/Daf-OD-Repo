from dotenv import load_dotenv
load_dotenv(override=True)

import os
import re
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright
from supabase import create_client

SUPABASE_URL = os.environ["SUPABASE_URL"].strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip()
DAFABET_PROXY = os.getenv("DAFABET_PROXY")

raw_urls = os.getenv(
    "DAFABET_CRICKET_URLS",
    "https://sports.playveer.com/in/sports/215-CRIC,https://sports.playveer.com/in/live/sport/215-CRIC",
)
TARGET_URLS = [u.strip() for u in raw_urls.split(",") if u.strip()]

supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)


def insert_prematch_totals_safe(supabase_client, rows):
    if not rows:
        return
    deduped = {}
    for r in rows:
        key = (
            r.get("match_id"),
            r.get("bookmaker"),
            r.get("outcome_name"),
            r.get("point"),
            r.get("odds"),
        )
        deduped[key] = r
    unique_rows = list(deduped.values())
    try:
        supabase_client.table("prematch_totals").upsert(
            unique_rows,
            on_conflict="match_id,bookmaker,outcome_name,point,odds",
            ignore_duplicates=True,
        ).execute()
    except Exception:
        for r in unique_rows:
            try:
                supabase_client.table("prematch_totals").upsert(
                    r,
                    on_conflict="match_id,bookmaker,outcome_name,point,odds",
                    ignore_duplicates=True,
                ).execute()
            except Exception as inner_exc:
                if "23505" not in str(inner_exc):
                    raise


def split_teams(description: str) -> tuple[str, str]:
    for sep in [" vs ", " v ", " - "]:
        if sep in description:
            parts = description.split(sep, 1)
            return parts[0].strip(), parts[1].strip()
    return description.strip(), "Opponent"


def extract_league(event_paths: list) -> str:
    if not isinstance(event_paths, list) or not event_paths:
        return "Cricket"
    names = [p.get("description") for p in event_paths if isinstance(p, dict) and p.get("description")]
    if len(names) >= 3:
        return f"{names[1]} - {names[2]}"
    return names[-1] if names else "Cricket"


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


def is_simulated_cricket(league: str, description: str) -> bool:
    blob = f"{league} {description}".lower()
    return (
        "simulated reality" in blob
        or "virtual cricket" in blob
        or "electronic league" in blob
        or "e-cricket" in blob
        or bool(re.search(r"\bsrl\b", blob))
    )


def index_event(ev: dict, events_by_id: dict, market_to_event: dict, is_live: bool):
    if not isinstance(ev, dict):
        return
    if ev.get("sportCode") and ev.get("sportCode") != "CRIC":
        return

    eid = ev.get("id")
    desc = ev.get("description") or ""
    if not eid or not desc:
        return

    home, away = split_teams(desc)
    league = extract_league(ev.get("eventPaths") or [])
    if is_simulated_cricket(league, desc):
        return
    tag = f"[LIVE] [CRICKET] {league}" if is_live else f"[CRICKET] {league}"

    commence = ev.get("eventDate") or datetime.now(timezone.utc).isoformat()
    events_by_id[str(eid)] = {
        "match_id": str(eid),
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


def normalize_team_side(o_desc: str, home: str, away: str, idx: int) -> str | None:
    low = o_desc.lower().strip()
    h_low = home.lower().strip()
    a_low = away.lower().strip()
    if low in ("1", "home", h_low) or (len(h_low) >= 4 and h_low in low):
        return "Home"
    if low in ("2", "away", a_low) or (len(a_low) >= 4 and a_low in low):
        return "Away"
    if "draw" in low or "tie" in low or low == "x":
        return None
    if idx == 0:
        return "Home"
    if idx == 1:
        return "Away"
    return None


def parse_cricket_market(
    m: dict,
    events_by_id: dict,
    market_to_event: dict,
    captured_rows: list,
    fetched_at: str,
):
    if not isinstance(m, dict):
        return
    if m.get("status") not in (None, "open", "OPEN"):
        return

    mid = str(m.get("id") or "")
    eid = str(m.get("eventId") or market_to_event.get(mid) or "")
    ev_info = events_by_id.get(eid)
    if not ev_info:
        return

    m_desc = str(m.get("description") or "").strip().lower()
    outcomes = [o for o in (m.get("outcomes") or []) if isinstance(o, dict) and not o.get("hidden") and not o.get("withdrawn")]
    if not outcomes:
        return

    # 1. Match Winner (2-way or 3-way moneyline -> Home / Away at point=0.0)
    is_winner_market = any(
        k in m_desc for k in ("match winner", "winner", "to win", "money line", "moneyline", "head to head", "match odds")
    ) and not any(excl in m_desc for excl in ("toss", "over", "innings", "bowler", "batsman", "player", "method", "session"))

    if is_winner_market and len(outcomes) in (2, 3):
        for idx, out in enumerate(outcomes):
            o_desc = str(out.get("description") or out.get("name") or "").strip()
            side = normalize_team_side(o_desc, ev_info["home_team"], ev_info["away_team"], idx)
            if not side:
                continue
            odds_val = extract_decimal_price(out)
            if 1.01 <= odds_val <= 50.0:
                captured_rows.append({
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

    # 2. Match / 1st Innings Total Runs Over/Under (point 20.0 .. 850.0)
    is_runs_total = (
        ("total" in m_desc or "over/under" in m_desc or "runs" in m_desc)
        and not any(excl in m_desc for excl in ("wicket", "six", "four", "boundary", "wide", "extra", "player", "batsman", "bowler", "over 1", "1st over"))
    )
    if is_runs_total:
        for out in outcomes:
            o_desc = str(out.get("description") or out.get("name") or "").strip()
            match_line = re.match(r"^(Over|Under)\s*[:\-]?\s*(\d+(?:\.\d+)?)$", o_desc, re.I)
            if not match_line:
                continue
            side = match_line.group(1).capitalize()
            point = float(match_line.group(2))
            odds_val = extract_decimal_price(out)
            if 20.0 <= point <= 850.0 and 1.01 <= odds_val <= 50.0:
                captured_rows.append({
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


def collect_cricket_odds():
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
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            ),
            locale="en-IN",
            ignore_https_errors=True,
        )
        page = context.new_page()

        def handle_response(response):
            try:
                ct = response.headers.get("content-type", "")
                if "json" not in ct or response.status != 200:
                    return
                url = response.url
                if "/xapi/rest/" not in url:
                    return

                data = response.json()

                if "/xapi/rest/live/events" in url and isinstance(data, dict):
                    for sp in data.get("sports") or []:
                        if isinstance(sp, dict) and (sp.get("sportCode") == "CRIC" or sp.get("id") == 215):
                            for ev in sp.get("events") or []:
                                index_event(ev, events_by_id, market_to_event, is_live=True)
                                for m in ev.get("markets") or []:
                                    if isinstance(m, dict) and "outcomes" in m:
                                        m.setdefault("eventId", ev.get("id"))
                                        raw_markets.append(m)

                elif "/xapi/rest/events" in url and isinstance(data, list):
                    for ev in data:
                        index_event(ev, events_by_id, market_to_event, is_live=False)
                        for m in ev.get("markets") or []:
                            if isinstance(m, dict) and "outcomes" in m:
                                m.setdefault("eventId", ev.get("id"))
                                raw_markets.append(m)

                elif "/xapi/rest/markets/" in url and isinstance(data, list):
                    raw_markets.extend(data)
            except Exception:
                pass

        page.on("response", handle_response)

        for target_url in TARGET_URLS:
            try:
                print(f"Navigating to {target_url} ...")
                page.goto(target_url, wait_until="domcontentloaded", timeout=45000)
                page.wait_for_timeout(8000)
                for _ in range(4):
                    page.mouse.wheel(0, 1400)
                    page.wait_for_timeout(1000)
            except Exception as exc:
                print(f"Warning loading {target_url}: {exc}")

        browser.close()

    captured_rows = []
    for m in raw_markets:
        parse_cricket_market(m, events_by_id, market_to_event, captured_rows, fetched_at)

    deduped = {}
    for r in captured_rows:
        key = (r["match_id"], r["outcome_name"], r["point"])
        deduped[key] = r

    rows = list(deduped.values())
    print(
        f"[{fetched_at}] Indexed Cricket events: {len(events_by_id)} | "
        f"Markets inspected: {len(raw_markets)} | Captured Cricket rows: {len(rows)}"
    )

    if rows:
        insert_prematch_totals_safe(supabase, rows)


if __name__ == "__main__":
    collect_cricket_odds()
