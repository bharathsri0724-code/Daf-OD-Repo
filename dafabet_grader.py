from dotenv import load_dotenv
load_dotenv(override=True)

import os
import re
import json
import requests
from datetime import datetime, timezone, timedelta
from pydantic import BaseModel
from supabase import create_client

SUPABASE_URL = os.environ["SUPABASE_URL"].strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip()
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()

supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

ai_client = None
if GEMINI_API_KEY:
    try:
        from google import genai
        from google.genai import types
        ai_client = genai.Client(api_key=GEMINI_API_KEY)
    except Exception:
        ai_client = None

ESPN_SCOREBOARD_FEEDS = [
    "https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.2/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.3/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.4/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.5/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/fra.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/irn.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/ind.1/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard",
    "https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa/scoreboard",
]

SOFASCORE_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://www.sofascore.com/",
    "Origin": "https://www.sofascore.com",
}

STRIP_WORDS = {"fc", "cf", "sc", "ac", "afc", "united", "city", "club", "de", "real"}


class VerifiedMatchScore(BaseModel):
    found: bool
    is_final: bool
    home_goals: int
    away_goals: int


TEAM_ALIASES = {
    "tochigi uva": "tochigi city",
    "tochigi uva fc": "tochigi city",
    "tochigi city fc": "tochigi city",
}


def normalize_team_name(name: str) -> str:
    cleaned = " ".join((name or "").lower().strip().split())
    return TEAM_ALIASES.get(cleaned, cleaned)


def clean_team_tokens(name: str) -> set[str]:
    words = re.findall(r"[a-z0-9]+", normalize_team_name(name))
    return {w for w in words if w not in STRIP_WORDS and len(w) > 2}


def teams_match(db_home: str, db_away: str, feed_home: str, feed_away: str) -> bool:
    h1, h2 = clean_team_tokens(db_home), clean_team_tokens(feed_home)
    a1, a2 = clean_team_tokens(db_away), clean_team_tokens(feed_away)
    return bool(h1 & h2) and bool(a1 & a2)


def fetch_espn_scores() -> list[dict]:
    matches = []
    seen_ids = set()

    for url in ESPN_SCOREBOARD_FEEDS:
        try:
            resp = requests.get(url, timeout=15)
            if resp.status_code != 200:
                continue
            for ev in resp.json().get("events", []):
                eid = ev.get("id")
                if eid in seen_ids:
                    continue
                seen_ids.add(eid)

                status_obj = ev.get("status", {}).get("type", {})
                state = status_obj.get("state")
                completed = bool(status_obj.get("completed", False))
                clock = ev.get("status", {}).get("displayClock", "")

                if state not in ("in", "post") and not completed:
                    continue

                comps = ev.get("competitions", [{}])[0].get("competitors", [])
                home = next((c for c in comps if c.get("homeAway") == "home"), None)
                away = next((c for c in comps if c.get("homeAway") == "away"), None)
                if home and away:
                    matches.append({
                        "source": "ESPN",
                        "home": home["team"]["displayName"],
                        "away": away["team"]["displayName"],
                        "home_goals": int(home.get("score") or 0),
                        "away_goals": int(away.get("score") or 0),
                        "completed": completed or state == "post",
                        "clock": clock,
                    })
        except Exception:
            continue

    return matches


def parse_sofascore_events(events: list, out_list: list, seen_ids: set):
    for ev in events or []:
        if not isinstance(ev, dict):
            continue
        eid = ev.get("id")
        if eid in seen_ids:
            continue

        status_type = (ev.get("status") or {}).get("type", "")
        status_desc = (ev.get("status") or {}).get("description", "")
        if status_type not in ("inprogress", "finished"):
            continue

        home_team = (ev.get("homeTeam") or {}).get("name")
        away_team = (ev.get("awayTeam") or {}).get("name")
        home_score = (ev.get("homeScore") or {}).get("current")
        away_score = (ev.get("awayScore") or {}).get("current")

        if not home_team or not away_team or home_score is None or away_score is None:
            continue

        seen_ids.add(eid)
        out_list.append({
            "source": "Sofascore",
            "home": home_team,
            "away": away_team,
            "home_goals": int(home_score),
            "away_goals": int(away_score),
            "completed": status_type == "finished",
            "clock": status_desc,
        })


def fetch_sofascore_scores() -> list[dict]:
    now_utc = datetime.now(timezone.utc)
    dates_to_check = [
        (now_utc - timedelta(days=1)).strftime("%Y-%m-%d"),
        now_utc.strftime("%Y-%m-%d"),
    ]
    urls = ["https://api.sofascore.com/api/v1/sport/football/events/live"] + [
        f"https://api.sofascore.com/api/v1/sport/football/scheduled-events/{d}"
        for d in dates_to_check
    ]

    matches = []
    seen_ids = set()
    blocked = False

    for url in urls:
        try:
            resp = requests.get(url, headers=SOFASCORE_HEADERS, timeout=15)
            if resp.status_code == 200:
                parse_sofascore_events(resp.json().get("events", []), matches, seen_ids)
            elif resp.status_code in (403, 429):
                blocked = True
                break
        except Exception:
            blocked = True
            break

    if blocked and not matches:
        try:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(
                    user_agent=SOFASCORE_HEADERS["User-Agent"],
                    locale="en-IN",
                )
                page = context.new_page()
                for url in urls:
                    try:
                        api_resp = page.request.get(url, headers=SOFASCORE_HEADERS, timeout=15000)
                        if api_resp.status == 200:
                            parse_sofascore_events(api_resp.json().get("events", []), matches, seen_ids)
                    except Exception:
                        pass
                browser.close()
        except Exception:
            pass

    return matches


def fetch_google_final_score(home: str, away: str, sport: str, commence_iso: str) -> dict | None:
    """Tier-3 fallback: uses Google Search Grounding to verify full-time 90-min scores."""
    if ai_client is None:
        return None

    try:
        kickoff = datetime.fromisoformat(commence_iso.replace("Z", "+00:00"))
        # Only query Google once full-time window (~125 mins post-kickoff) has elapsed
        if datetime.now(timezone.utc) < kickoff + timedelta(minutes=125):
            return None
        date_str = kickoff.strftime("%Y-%m-%d")
    except Exception:
        date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    prompt = (
        f"Find the exact official full-time (90-minute regular time) football match result for "
        f"{home} vs {away} in {sport} played on {date_str}. "
        f"Return found=true and is_final=true ONLY if the match has officially finished and you verified the exact final score."
    )

    try:
        from google.genai import types
        resp = ai_client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=prompt,
            config=types.GenerateContentConfig(
                tools=[{"google_search": {}}],
                response_mime_type="application/json",
                response_schema=VerifiedMatchScore,
            ),
        )
        data = json.loads(resp.text)
        if data.get("found") and data.get("is_final"):
            return {
                "source": "GoogleSearch",
                "home": home,
                "away": away,
                "home_goals": int(data["home_goals"]),
                "away_goals": int(data["away_goals"]),
                "completed": True,
                "clock": "FT",
            }
    except Exception:
        return None

    return None


def fetch_all_live_and_finished_scores() -> list[dict]:
    espn = fetch_espn_scores()
    sofa = fetch_sofascore_scores()
    print(f"Source counts -> Sofascore: {len(sofa)} | ESPN: {len(espn)}")
    return sofa + espn


def grade_and_store_winning_odds():
    now_iso = datetime.now(timezone.utc).isoformat()
    ticks_resp = (
        supabase.table("prematch_totals")
        .select("*")
        .eq("bookmaker", "Dafabet")
        .lt("commence_time", now_iso)
        .order("fetched_at", desc=False)
        .limit(5000)
        .execute()
    )
    ticks = ticks_resp.data or []
    if not ticks:
        print("No started matches in prematch_totals yet.")
        return

    live_and_final = fetch_all_live_and_finished_scores()
    live_count = sum(1 for m in live_and_final if not m["completed"])
    final_count = sum(1 for m in live_and_final if m["completed"])
    print(f"Primary feeds: {live_count} live and {final_count} completed matches.")

    grouped = {}
    for row in ticks:
        key = (row["match_id"], row["outcome_name"], float(row["point"]))
        grouped.setdefault(key, []).append(row)

    google_cache = {}
    google_disabled = False
    results_to_upsert = {}
    graded_rows = []

    for (match_id, outcome_name, point), list_rows in grouped.items():
        first = list_rows[0]
        last = list_rows[-1]

        candidates = [
            m for m in live_and_final
            if teams_match(first["home_team"], first["away_team"], m["home"], m["away"])
        ]

        if candidates:
            matched = next((c for c in candidates if c["completed"]), candidates[0])
        else:
            # Tier-3 fallback: check Google Search once per unmatched match_id
            if match_id not in google_cache and not google_disabled:
                g_res = fetch_google_final_score(
                    first["home_team"],
                    first["away_team"],
                    first.get("sport", "Football"),
                    first["commence_time"],
                )
                google_cache[match_id] = g_res
                if g_res:
                    print(
                        f"  [Google Search FT] {first['home_team']} "
                        f"{g_res['home_goals']}-{g_res['away_goals']} {first['away_team']}"
                    )
            matched = google_cache.get(match_id)
            if not matched:
                continue

        total_goals = matched["home_goals"] + matched["away_goals"]

        if not matched["completed"]:
            print(
                f"  [LIVE {matched['source']} {matched['clock']}] {first['home_team']} "
                f"{matched['home_goals']}-{matched['away_goals']} {first['away_team']} "
                f"(Total: {total_goals} vs Line {point})"
            )
            continue

        results_to_upsert[match_id] = {
            "match_id": match_id,
            "home_goals": matched["home_goals"],
            "away_goals": matched["away_goals"],
            "total_goals": total_goals,
        }

        diff = (total_goals - point) if outcome_name == "Over" else (point - total_goals)
        if diff > 0:
            status = "WON"
            is_winner = True
        elif diff < 0:
            status = "LOST"
            is_winner = False
        else:
            status = "PUSH"
            is_winner = False

        open_odds = float(first["odds"])
        closing_odds = float(last["odds"])
        float_move_pct = round(((closing_odds - open_odds) / open_odds) * 100, 2) if open_odds > 0 else 0.0

        graded_rows.append({
            "match_id": match_id,
            "sport": first.get("sport"),
            "home_team": first["home_team"],
            "away_team": first["away_team"],
            "commence_time": first["commence_time"],
            "bookmaker": "Dafabet",
            "outcome_name": outcome_name,
            "point": point,
            "open_odds": open_odds,
            "closing_odds": closing_odds,
            "float_move_pct": float_move_pct,
            "snapshots": len(list_rows),
            "total_goals": total_goals,
            "grade_status": status,
            "is_winner": is_winner,
            "winning_odds": closing_odds if is_winner else None,
        })

    if results_to_upsert:
        supabase.table("prematch_results").upsert(list(results_to_upsert.values())).execute()
    if graded_rows:
        supabase.table("graded_line_outcomes").upsert(
            graded_rows, on_conflict="match_id,bookmaker,outcome_name,point"
        ).execute()

    print(f"Settled {len(graded_rows)} final lines into graded_line_outcomes.")


if __name__ == "__main__":
    grade_and_store_winning_odds()
