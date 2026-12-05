export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const ALLOWED_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();
const REPO = (process.env.GITHUB_REPO || "bharathsri0724-code/Daf-OD-Repo").trim();
const WORKFLOW_FILE = "dafabet-24x7-pipeline.yml";

function getSupabase() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ""
  ).trim();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

async function replyTelegram(chatId: string | number, html: string) {
  if (!BOT_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
}

export async function GET(req: NextRequest) {
  // Optional helper: visit /api/telegram/webhook?setup=1 once after deploy to register webhook with Telegram
  const setup = req.nextUrl.searchParams.get("setup");
  if (setup === "1") {
    if (!BOT_TOKEN) {
      return NextResponse.json({ ok: false, error: "TELEGRAM_BOT_TOKEN not configured" }, { status: 400 });
    }
    const origin = req.nextUrl.origin;
    const webhookUrl = `${origin}/api/telegram/webhook`;
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: webhookUrl, allowed_updates: ["message"] }),
    });
    const data = await res.json();
    return NextResponse.json({ ok: Boolean(data?.ok), webhookUrl, telegram: data });
  }

  return NextResponse.json({
    ok: true,
    endpoint: "Dream Quantum Telegram Slash-Command Webhook",
    commands: ["/12h", "/24h", "/results", "/status", "/grade"],
  });
}

export async function POST(req: NextRequest) {
  try {
    const update = await req.json().catch(() => ({}));
    const msg = update?.message;
    const chatId = msg?.chat?.id ? String(msg.chat.id) : "";
    const text = typeof msg?.text === "string" ? msg.text.trim() : "";

    if (!chatId || !text) {
      return NextResponse.json({ ok: true });
    }

    // Restrict slash commands to your authorized chat ID if configured
    if (ALLOWED_CHAT_ID && chatId !== ALLOWED_CHAT_ID) {
      return NextResponse.json({ ok: true });
    }

    const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();
    const sb = getSupabase();

    if (cmd === "/start" || cmd === "/help") {
      await replyTelegram(
        chatId,
        [
          "<b>DREAM QUANTAM ? DESK COMMANDS</b>",
          "? <code>/12h</code> ? Next 12H qualified picks",
          "? <code>/24h</code> ? 12H?24H qualified picks",
          "? <code>/results</code> ? Last 8 settled picks &amp; record",
          "? <code>/status</code> ? GitHub Actions &amp; DB status",
          "? <code>/grade</code> ? Run fast Grade-Only sweep",
        ].join("\n")
      );
      return NextResponse.json({ ok: true });
    }

    if (cmd === "/12h" || cmd === "/24h") {
      if (!sb) {
        await replyTelegram(chatId, "?? Supabase credentials missing on server.");
        return NextResponse.json({ ok: true });
      }
      const bucket = cmd === "/12h" ? "12H" : "24H";
      const nowIso = new Date().toISOString();
      const { data, error } = await sb
        .from("pattern_predictions")
        .select("home_team,away_team,outcome_name,point,odds,win_pct,wins,losses,commence_time")
        .eq("window_bucket", bucket)
        .gte("commence_time", nowIso)
        .order("commence_time", { ascending: true })
        .limit(12);

      if (error) {
        await replyTelegram(chatId, `?? Query error: ${error.message}`);
        return NextResponse.json({ ok: true });
      }

      const rows = data || [];
      if (rows.length === 0) {
        await replyTelegram(chatId, `No active <b>${bucket}</b> qualified picks right now.`);
        return NextResponse.json({ ok: true });
      }

      const lines = [`<b>DREAM QUANTAM ? ${bucket} SELECTION (${rows.length})</b>\n`];
      for (const r of rows) {
        const kick = new Date(r.commence_time).toISOString().slice(11, 16) + " UTC";
        lines.push(
          `? ${r.home_team} vs ${r.away_team} ? <b>${r.outcome_name} ${r.point} @ ${Number(r.odds).toFixed(2)}</b> (${r.win_pct}% | ${r.wins}W-${r.losses}L | ${kick})`
        );
      }
      await replyTelegram(chatId, lines.join("\n"));
      return NextResponse.json({ ok: true });
    }

    if (cmd === "/results") {
      if (!sb) {
        await replyTelegram(chatId, "?? Supabase credentials missing on server.");
        return NextResponse.json({ ok: true });
      }
      const { data } = await sb
        .from("graded_line_outcomes")
        .select("home_team,away_team,outcome_name,point,closing_odds,total_goals,grade_status,commence_time")
        .in("grade_status", ["WON", "LOST"])
        .order("commence_time", { ascending: false })
        .limit(8);

      const rows = data || [];
      if (rows.length === 0) {
        await replyTelegram(chatId, "No settled results logged yet.");
        return NextResponse.json({ ok: true });
      }

      const wins = rows.filter((r) => r.grade_status === "WON").length;
      const losses = rows.filter((r) => r.grade_status === "LOST").length;
      const lines = [`<b>RECENT SETTLED (${wins}W-${losses}L)</b>\n`];
      for (const r of rows) {
        const icon = r.grade_status === "WON" ? "?" : "?";
        lines.push(
          `${icon} ${r.home_team} vs ${r.away_team} ? <b>${r.outcome_name} ${r.point}</b> @ ${Number(r.closing_odds).toFixed(2)} (${r.total_goals} goals)`
        );
      }
      await replyTelegram(chatId, lines.join("\n"));
      return NextResponse.json({ ok: true });
    }

    if (cmd === "/status") {
      const ghHeaders: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (process.env.GITHUB_TOKEN) {
        ghHeaders.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      }
      const ghRes = await fetch(
        `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`,
        { headers: ghHeaders, cache: "no-store" }
      );
      let ghaLine = "GitHub Actions: unavailable";
      if (ghRes.ok) {
        const ghJson = await ghRes.json();
        const run = ghJson?.workflow_runs?.[0];
        if (run) {
          ghaLine = `GitHub Actions: Run #${run.run_number} ? <b>${run.status === "completed" ? run.conclusion : run.status}</b>`;
        }
      }

      let predLine = "Active Predictions: N/A";
      if (sb) {
        const { count } = await sb
          .from("pattern_predictions")
          .select("*", { count: "exact", head: true })
          .gte("commence_time", new Date().toISOString());
        predLine = `Active 24H Signals: <b>${count ?? 0}</b>`;
      }

      await replyTelegram(chatId, `<b>DREAM QUANTAM ? SYSTEM STATUS</b>\n? ${ghaLine}\n? ${predLine}`);
      return NextResponse.json({ ok: true });
    }

    if (cmd === "/grade") {
      if (!process.env.GITHUB_TOKEN) {
        await replyTelegram(chatId, "?? Add <code>GITHUB_TOKEN</code> in Vercel env vars to dispatch runs from Telegram.");
        return NextResponse.json({ ok: true });
      }
      const res = await fetch(
        `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
        {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ref: "main", inputs: { mode: "grade_only" } }),
        }
      );
      await replyTelegram(
        chatId,
        res.ok
          ? "? Dispatched fast <b>Grade-Only</b> pipeline run!"
          : `?? Dispatch failed (${res.status})`
      );
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: true });
  }
}
