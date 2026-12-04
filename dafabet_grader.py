from dotenv import load_dotenv
load_dotenv()
import os
import requests
from datetime import datetime, timezone
from supabase import create_client

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

PUBLIC_SCORE_FEEDS = [
    "https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard",
]


def norm(name: str) -> str:
    return "".join(ch for ch in name.lower() if ch.isalnum())


def fetch_finished_scores() -> list[dict]:
    finished = []
    for url in PUBLIC_SCORE_FEEDS:
        try:
            resp = requests.get(url, timeout=20)
            if resp.status_code != 200:
                continue
            for ev in resp.json().get("events", []):
                status = ev.get("status", {}).get("type", {}).get("completed", False)
                if not status:
                    continue
                comps = ev.get("competitions", [{}])[0].get("competitors", [])
                home = next((c for c in comps if c.get("homeAway") == "home"), None)
                away = next((c for c in comps if c.get("homeAway") == "away"), None)
                if home and away:
                    finished.append({
                        "home": home["team"]["displayName"],
                        "away": away["team"]["displayName"],
                        "home_goals": int(home.get("score", 0)),
                        "away_goals": int(away.get("score", 0)),
                    })
        except Exception:
            continue
    return finished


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
        print("No started matches to grade.")
        return

    finished_scores = fetch_finished_scores()
    if not finished_scores:
        print("No completed scores returned from public feed.")
        return

    grouped = {}
    for row in ticks:
        key = (row["match_id"], row["outcome_name"], float(row["point"]))
        grouped.setdefault(key, []).append(row)

    results_to_upsert = {}
    graded_rows = []

    for (match_id, outcome_name, point), list_rows in grouped.items():
        first = list_rows[0]
        last = list_rows[-1]
        h_norm = norm(first["home_team"])
        a_norm = norm(first["away_team"])

        matched_score = next(
            (
                s for s in finished_scores
                if (h_norm in norm(s["home"]) or norm(s["home"]) in h_norm)
                and (a_norm in norm(s["away"]) or norm(s["away"]) in a_norm)
            ),
            None,
        )
        if not matched_score:
            continue

        total_goals = matched_score["home_goals"] + matched_score["away_goals"]
        results_to_upsert[match_id] = {
            "match_id": match_id,
            "home_goals": matched_score["home_goals"],
            "away_goals": matched_score["away_goals"],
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

    print(f"Graded {len(graded_rows)} lines and stored winning odds.")


if __name__ == "__main__":
    grade_and_store_winning_odds()

