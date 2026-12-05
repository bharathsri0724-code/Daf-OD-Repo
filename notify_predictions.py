import json
import os
import re
import smtplib
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path
from typing import Any

import requests
from dotenv import load_dotenv
from supabase import create_client

for env_file in (".env", ".env.local"):
    if Path(env_file).exists():
        load_dotenv(dotenv_path=Path(env_file), override=True)

SUPABASE_URL = os.getenv("SUPABASE_URL") or os.getenv("NEXT_PUBLIC_SUPABASE_URL")
SUPABASE_KEY = (
    os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    or os.getenv("SUPABASE_KEY")
    or os.getenv("NEXT_PUBLIC_SUPABASE_ANON_KEY")
)

TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()

ALERT_EMAIL_TO = os.getenv("ALERT_EMAIL_TO", "").strip()
SMTP_HOST = os.getenv("SMTP_HOST", "smtp.gmail.com").strip()
SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER = os.getenv("SMTP_USER", "").strip()
SMTP_PASS = os.getenv("SMTP_PASS", "").strip()

MIN_SETTLED = 2
MIN_WIN_RATIO_PCT = 55.0
SERIES_OVERRIDE_MIN_SETTLED = 6
SERIES_OVERRIDE_MIN_DELTA_PCT = 10.0
DEFAULT_STAKE_INR = 1000


def is_cricket_row(sport_val: str) -> bool:
    return "[cricket]" in str(sport_val or "").lower()


def is_simulated_cricket(sport_val: str, home: str = "", away: str = "") -> bool:
    blob = f"{sport_val} {home} {away}".lower()
    return (
        "simulated reality" in blob
        or "virtual cricket" in blob
        or "electronic league" in blob
        or "e-cricket" in blob
        or bool(re.search(r"\bsrl\b", blob))
    )


def normalize_cricket_series(sport_val: str) -> str:
    s = re.sub(r"\[live\]|\[cricket\]", "", str(sport_val or ""), flags=re.I).strip()
    return s if s else "Cricket Global"


def base_sig_key(outcome_name: str, point: float, odds: float, is_cricket: bool) -> str:
    raw_side = str(outcome_name or "").strip().lower()
    if is_cricket and float(point) == 0.0:
        side = "Away" if raw_side == "away" else "Home"
        return f"CRIC|WIN|{side}|0.00|{float(odds):.2f}"
    side = "Under" if raw_side == "under" else "Over"
    prefix = "CRIC|TOT" if is_cricket else "FOOT"
    return f"{prefix}|{side}|{float(point):.2f}|{float(odds):.2f}"


def send_telegram(text: str) -> bool:
    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_ID:
        return False
    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage"
    resp = requests.post(
        url,
        json={"chat_id": TELEGRAM_CHAT_ID, "text": text, "parse_mode": "HTML"},
        timeout=20,
    )
    return resp.ok


def send_email(subject: str, body: str) -> bool:
    if not (ALERT_EMAIL_TO and SMTP_USER and SMTP_PASS):
        return False
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = SMTP_USER
    msg["To"] = ALERT_EMAIL_TO
    msg.set_content(body)
    with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=20) as server:
        server.starttls()
        server.login(SMTP_USER, SMTP_PASS)
        server.send_message(msg)
    return True


def is_six_hour_digest_slot(now_utc: datetime) -> bool:
    force_flag = os.getenv("FORCE_6H_SLATE", "0").strip() == "1"
    return force_flag or (now_utc.hour % 6 == 0 and now_utc.minute < 25)


def resolve_signature_stat(
    row: dict,
    global_sigs: dict[str, dict[str, float]],
    series_sigs: dict[tuple[str, str], dict[str, float]],
) -> tuple[str, dict[str, float] | None, str]:
    sport_val = str(row.get("sport") or "")
    cricket = is_cricket_row(sport_val)
    point = float(row.get("point") or 0.0)
    odds = float(row.get("odds") or 0.0)
    sig = base_sig_key(row.get("outcome_name", "Over"), point, odds, cricket)
    g_stat = global_sigs.get(sig)

    if not cricket:
        return sig, g_stat, ""

    series_name = normalize_cricket_series(sport_val)
    s_stat = series_sigs.get((series_name, sig))
    if s_stat and s_stat["total"] >= SERIES_OVERRIDE_MIN_SETTLED:
        if not g_stat or abs(s_stat["win_pct"] - g_stat["win_pct"]) >= SERIES_OVERRIDE_MIN_DELTA_PCT:
            if s_stat["win_pct"] >= MIN_WIN_RATIO_PCT:
                return f"{sig}|{series_name}", s_stat, f" [SERIES: {series_name}]"
            return f"{sig}|{series_name}", None, ""

    if g_stat:
        return sig, g_stat, " [CRICKET GLOBAL]"
    return sig, None, ""


def build_six_hour_all_games_message(
    now_utc: datetime,
    all_upcoming_rows: list[dict],
    global_sigs: dict[str, dict[str, float]],
    series_sigs: dict[tuple[str, str], dict[str, float]],
) -> str:
    qualified_lines = []
    other_lines = []

    for row in all_upcoming_rows:
        sport_val = str(row.get("sport") or "")
        if is_simulated_cricket(sport_val, str(row.get("home_team") or ""), str(row.get("away_team") or "")):
            continue
        ct_raw = row.get("commence_time")
        point = row.get("point")
        odds = float(row.get("odds") or 0)
        if not ct_raw or point is None or odds <= 1.0:
            continue
        ct = datetime.fromisoformat(str(ct_raw).replace("Z", "+00:00"))
        hours_out = (ct - now_utc).total_seconds() / 3600.0
        if hours_out <= 0 or hours_out > 24:
            continue

        _, stat, tier_tag = resolve_signature_stat(row, global_sigs, series_sigs)
        sport_prefix = "[CRIC] " if is_cricket_row(sport_val) else ""
        match_lbl = f"{sport_prefix}{row.get('home_team')} vs {row.get('away_team')}"
        pick_lbl = (
            f"Winner: {row.get('outcome_name')} @ {odds:.2f}"
            if is_cricket_row(sport_val) and float(point) == 0.0
            else f"{row.get('outcome_name')} {point} @ {odds:.2f}"
        )

        if stat:
            qualified_lines.append(
                f"• {match_lbl} — <b>{pick_lbl}</b>{tier_tag} ({stat['win_pct']}% | {int(stat['wins'])}W-{int(stat['losses'])}L | {round(hours_out, 1)}h)"
            )
        else:
            other_lines.append(f"• {match_lbl} — {pick_lbl} ({round(hours_out, 1)}h)")

    total_games = len(qualified_lines) + len(other_lines)
    if total_games == 0:
        return ""

    slot_tag = now_utc.strftime("%Y-%m-%d %H:00 UTC")
    out = [f"<b>DREAM QUANTAM • 6H FULL SLATE ({slot_tag})</b>", f"Total 24H Matches Scanned: <b>{total_games}</b>"]

    if qualified_lines:
        out.append(f"<b>Rule-Qualified Matches ({len(qualified_lines)}):</b>")
        out.extend(qualified_lines[:15])

    if other_lines:
        out.append(f"<b>All Other Upcoming Matches ({len(other_lines)}):</b>")
        out.extend(other_lines[:25])
        if len(other_lines) > 25:
            out.append(f"<i>...and {len(other_lines) - 25} more matches in 24H window</i>")

    return "\n".join(out)


def main() -> int:
    if not SUPABASE_URL or not SUPABASE_KEY:
        print("Missing Supabase credentials; skipping notifications.")
        return 0

    sb = create_client(SUPABASE_URL, SUPABASE_KEY)

    settled_res = (
        sb.table("graded_line_outcomes")
        .select("sport,home_team,away_team,outcome_name,point,closing_odds,winning_odds,grade_status")
        .in_("grade_status", ["WON", "LOST"])
        .limit(5000)
        .execute()
    )
    global_tally: dict[str, dict[str, int]] = {}
    series_tally: dict[tuple[str, str], dict[str, int]] = {}

    for row in settled_res.data or []:
        sport_val = str(row.get("sport") or "")
        if is_simulated_cricket(sport_val, str(row.get("home_team") or ""), str(row.get("away_team") or "")):
            continue
        odds = float(row.get("closing_odds") or row.get("winning_odds") or 0)
        point = row.get("point")
        if odds <= 1.0 or point is None:
            continue
        cricket = is_cricket_row(sport_val)
        key = base_sig_key(row.get("outcome_name", "Over"), float(point), odds, cricket)
        won = str(row.get("grade_status")).upper() == "WON"

        gb = global_tally.setdefault(key, {"wins": 0, "losses": 0})
        gb["wins" if won else "losses"] += 1

        if cricket:
            s_name = normalize_cricket_series(sport_val)
            sb_bucket = series_tally.setdefault((s_name, key), {"wins": 0, "losses": 0})
            sb_bucket["wins" if won else "losses"] += 1

    global_sigs: dict[str, dict[str, float]] = {}
    for key, b in global_tally.items():
        total = b["wins"] + b["losses"]
        if total < MIN_SETTLED:
            continue
        win_pct = round(100.0 * b["wins"] / total, 1)
        if win_pct >= MIN_WIN_RATIO_PCT:
            global_sigs[key] = {"wins": b["wins"], "losses": b["losses"], "total": total, "win_pct": win_pct}

    series_sigs: dict[tuple[str, str], dict[str, float]] = {}
    for s_key, b in series_tally.items():
        total = b["wins"] + b["losses"]
        if total >= SERIES_OVERRIDE_MIN_SETTLED:
            win_pct = round(100.0 * b["wins"] / total, 1)
            series_sigs[s_key] = {"wins": b["wins"], "losses": b["losses"], "total": total, "win_pct": win_pct}

    now = datetime.now(timezone.utc)
    upcoming_res = (
        sb.table("prematch_totals")
        .select("match_id,sport,home_team,away_team,commence_time,outcome_name,point,odds")
        .gte("commence_time", now.isoformat())
        .limit(4000)
        .execute()
    )

    already_sent: set[str] = set()
    try:
        sent_res = sb.table("sent_prediction_alerts").select("alert_key").limit(5000).execute()
        already_sent = {r["alert_key"] for r in (sent_res.data or []) if r.get("alert_key")}
    except Exception:
        pass

    active_pred_rows = []
    fresh_12h = []
    fresh_24h = []
    new_alert_rows = []

    for row in upcoming_res.data or []:
        sport_val = str(row.get("sport") or "")
        if is_simulated_cricket(sport_val, str(row.get("home_team") or ""), str(row.get("away_team") or "")):
            continue
        ct_raw = row.get("commence_time")
        point = row.get("point")
        odds = float(row.get("odds") or 0)
        if not ct_raw or point is None or odds <= 1.0:
            continue
        ct = datetime.fromisoformat(str(ct_raw).replace("Z", "+00:00"))
        hours_out = (ct - now).total_seconds() / 3600.0
        if hours_out <= 0 or hours_out > 24:
            continue

        sig_id, stat, tier_tag = resolve_signature_stat(row, global_sigs, series_sigs)
        if not stat:
            continue

        alert_key = f"{row.get('match_id')}|{sig_id}"
        if alert_key in already_sent:
            continue

        cricket = is_cricket_row(sport_val)
        sport_prefix = "[CRIC] " if cricket else ""
        pick_txt = (
            f"Winner: {row.get('outcome_name')} @ {odds:.2f}"
            if cricket and float(point) == 0.0
            else f"{row.get('outcome_name')} {point} @ {odds:.2f}"
        )

        window_bucket = "12H" if hours_out <= 12 else "24H"
        active_pred_rows.append({
            "alert_key": alert_key,
            "match_id": str(row.get("match_id")),
            "home_team": row.get("home_team"),
            "away_team": row.get("away_team"),
            "commence_time": ct.isoformat(),
            "window_bucket": window_bucket,
            "outcome_name": row.get("outcome_name"),
            "point": float(point),
            "odds": float(odds),
            "win_pct": float(stat["win_pct"]),
            "wins": int(stat["wins"]),
            "losses": int(stat["losses"]),
            "updated_at": now.isoformat(),
        })
        item = {
            "alert_key": alert_key,
            "match": f"{sport_prefix}{row.get('home_team')} vs {row.get('away_team')}",
            "pick": f"{pick_txt}{tier_tag}",
            "hours": round(hours_out, 1),
            "win_pct": stat["win_pct"],
            "record": f"{int(stat['wins'])}W-{int(stat['losses'])}L",
            "odds": odds,
        }
        if hours_out <= 12:
            fresh_12h.append(item)
        else:
            fresh_24h.append(item)
        new_alert_rows.append({"alert_key": alert_key, "payload": json.dumps(item)})

    try:
        sb.table("pattern_predictions").delete().lt("commence_time", now.isoformat()).execute()
        if active_pred_rows:
            sb.table("pattern_predictions").upsert(active_pred_rows, on_conflict="alert_key").execute()
            print(f"Synced {len(active_pred_rows)} active 12H/24H predictions to pattern_predictions.")
    except Exception as exc:
        print(f"Note: pattern_predictions sync ({exc}).")

    if is_six_hour_digest_slot(now):
        slate_key = f"6h_slate|{now.strftime('%Y-%m-%d|%H')}"
        if slate_key not in already_sent:
            slate_msg = build_six_hour_all_games_message(now, upcoming_res.data or [], global_sigs, series_sigs)
            if slate_msg and send_telegram(slate_msg):
                print(f"Dispatched 6-hour full upcoming slate ({slate_key}).")
                try:
                    sb.table("sent_prediction_alerts").upsert(
                        [{"alert_key": slate_key, "payload": json.dumps({"slot": slate_key})}],
                        on_conflict="alert_key",
                    ).execute()
                except Exception:
                    pass

    if not new_alert_rows:
        print("No new 12H/24H pattern alerts to dispatch.")
        return 0

    lines = ["<b>DREAM QUANTAM • 12H &amp; 24H Pattern Alerts</b>"]
    if fresh_12h:
        lines.append("\n<b>Next 12 Hours Selection:</b>")
        for x in fresh_12h[:10]:
            lines.append(f"• {x['match']} — <b>{x['pick']}</b> ({x['win_pct']}% | {x['record']} | {x['hours']}h)")
    if fresh_24h:
        lines.append("\n<b>12H–24H Selection:</b>")
        for x in fresh_24h[:10]:
            lines.append(f"• {x['match']} — <b>{x['pick']}</b> ({x['win_pct']}% | {x['record']} | {x['hours']}h)")

    top_legs = (fresh_12h + fresh_24h)[:3]
    if len(top_legs) >= 2:
        acca_odds = 1.0
        for leg in top_legs:
            acca_odds *= leg["odds"]
        est_inr = round(DEFAULT_STAKE_INR * acca_odds)
        lines.append(f"\n<b>Top {len(top_legs)}-Leg Acca:</b> {acca_odds:.2f}x (₹{DEFAULT_STAKE_INR:,} → <b>₹{est_inr:,}</b>)")

    tg_msg = "\n".join(lines)
    plain_msg = tg_msg.replace("<b>", "").replace("</b>", "").replace("&amp;", "&")

    tg_ok = send_telegram(tg_msg)
    mail_ok = send_email("Dream Quantam: New 12H/24H Odds Pattern Signals", plain_msg)
    print(f"Dispatched {len(new_alert_rows)} new alerts (Telegram={tg_ok}, Email={mail_ok}).")

    try:
        sb.table("sent_prediction_alerts").upsert(new_alert_rows, on_conflict="alert_key").execute()
    except Exception as exc:
        print(f"Note: sent_prediction_alerts upsert ({exc}).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
