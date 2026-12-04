from dotenv import load_dotenv
load_dotenv(override=True)

import os
import json
from datetime import datetime, timezone
from pydantic import BaseModel
from google import genai
from google.genai import types
from supabase import create_client

SUPABASE_URL = os.environ["SUPABASE_URL"].strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip()
GEMINI_API_KEY = os.environ["GEMINI_API_KEY"].strip()

supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
ai_client = genai.Client(api_key=GEMINI_API_KEY)


class TotalPrediction(BaseModel):
    recommended_side: str        # "Over" or "Under"
    estimated_prob_pct: float    # e.g. 61.5
    confidence: str              # "HIGH", "MEDIUM", "LOW"
    rationale: str               # 1-sentence reason grounded in recent form/injuries


def analyze_upcoming_matches(limit: int = 12):
    now_iso = datetime.now(timezone.utc).isoformat()
    resp = (
        supabase.table("prematch_totals")
        .select("match_id,sport,home_team,away_team,commence_time,outcome_name,point,odds")
        .eq("bookmaker", "Dafabet")
        .gt("commence_time", now_iso)
        .order("commence_time", desc=False)
        .limit(200)
        .execute()
    )
    rows = resp.data or []
    if not rows:
        print("No upcoming matches found in prematch_totals.")
        return

    pairs = {}
    for r in rows:
        k = (r["match_id"], float(r["point"]))
        pairs.setdefault(k, {"meta": r})[r["outcome_name"]] = float(r["odds"])

    upserts = []
    for (match_id, point), item in list(pairs.items())[:limit]:
        if "Over" not in item or "Under" not in item:
            continue

        meta = item["meta"]
        over_odds, under_odds = item["Over"], item["Under"]
        raw_over = 1.0 / over_odds
        raw_under = 1.0 / under_odds
        fair_over_prob = round((raw_over / (raw_over + raw_under)) * 100, 1)

        prompt = (
            f"Analyze the upcoming football match: {meta['home_team']} vs {meta['away_team']} "
            f"({meta['sport']}, kickoff {meta['commence_time']}). "
            f"Dafabet Total Goals Line: {point} (Over @ {over_odds}, Under @ {under_odds}; "
            f"bookmaker vig-free Over probability is {fair_over_prob}%). "
            f"Use Google Search to check recent team form, goals scored/conceded, and key injuries, "
            f"then return your Over/Under probability assessment."
        )

        try:
            response = ai_client.models.generate_content(
                model="gemini-2.5-flash",
                contents=prompt,
                config=types.GenerateContentConfig(
                    tools=[{"google_search": {}}],
                    response_mime_type="application/json",
                    response_schema=TotalPrediction,
                    temperature=0.2,
                ),
            )
            pred = json.loads(response.text)
            side = pred["recommended_side"].capitalize()
            picked_odds = over_odds if side == "Over" else under_odds
            prob = float(pred["estimated_prob_pct"]) / 100.0
            ev_pct = round(((prob * picked_odds) - 1.0) * 100, 2)

            upserts.append({
                "match_id": str(match_id),
                "sport": meta.get("sport"),
                "home_team": meta["home_team"],
                "away_team": meta["away_team"],
                "commence_time": meta["commence_time"],
                "point": point,
                "over_odds": over_odds,
                "under_odds": under_odds,
                "fair_over_prob_pct": fair_over_prob,
                "recommended_side": side,
                "estimated_prob_pct": round(float(pred["estimated_prob_pct"]), 1),
                "ev_pct": ev_pct,
                "confidence": pred["confidence"].upper(),
                "rationale": pred["rationale"],
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })

            print(
                f"{meta['home_team']} vs {meta['away_team']} (Line {point}): "
                f"{side} @ {picked_odds} | AI Prob: {pred['estimated_prob_pct']}% | "
                f"EV: {ev_pct:+.1f}% | {pred['rationale']}"
            )
        except Exception as e:
            print(f"Skipped {meta['home_team']} vs {meta['away_team']}: {e}")

    if upserts:
        supabase.table("match_ai_predictions").upsert(
            upserts, on_conflict="match_id,point"
        ).execute()
        print(f"Upserted {len(upserts)} AI predictions into Supabase match_ai_predictions.")


if __name__ == "__main__":
    analyze_upcoming_matches(limit=12)
