import { NextRequest, NextResponse } from "next/server";

function getTelegramEnv() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").trim();
  return { token, chatId };
}

export async function GET() {
  const { token, chatId } = getTelegramEnv();
  if (!token || !chatId) {
    return NextResponse.json({
      ok: false,
      configured: false,
      error: "Add TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID in Vercel env vars",
    });
  }

  const started = Date.now();
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      cache: "no-store",
    });
    const data = await res.json();
    const latencyMs = Date.now() - started;

    if (!res.ok || !data?.ok) {
      return NextResponse.json({
        ok: false,
        configured: true,
        error: data?.description || `Telegram API error (${res.status})`,
      });
    }

    return NextResponse.json({
      ok: true,
      configured: true,
      botUsername: data.result?.username || "bot",
      botName: data.result?.first_name || "Quantum Bot",
      chatIdMasked: chatId.length > 4 ? `***${chatId.slice(-4)}` : "***",
      latencyMs,
    });
  } catch (err) {
    return NextResponse.json({
      ok: false,
      configured: true,
      error: err instanceof Error ? err.message : "Network error reaching Telegram",
    });
  }
}

export async function POST(req: NextRequest) {
  const { token, chatId } = getTelegramEnv();
  if (!token || !chatId) {
    return NextResponse.json(
      {
        ok: false,
        message: "Set TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID in Vercel env vars first.",
      },
      { status: 400 }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action === "signals" ? "signals" : "ping";

    let text = "";
    if (action === "signals") {
      const rawPayload = typeof body?.payload === "string" ? body.payload.trim() : "";
      if (!rawPayload) {
        return NextResponse.json(
          { ok: false, message: "No active 12H/24H signals to send." },
          { status: 400 }
        );
      }
      text = rawPayload.slice(0, 3900);
    } else {
      const istNow = new Date().toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour12: true,
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
      text = [
        "? *DREAM QUANTUM TERMINAL ? BOT VERIFIED*",
        "? Pipeline Bridge: *ONLINE*",
        `? Timestamp (IST): \`${istNow}\``,
        "? Ready for 12H/24H totals & steam dispatches.",
      ].join("\n");
    }

    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...(action === "ping" ? { parse_mode: "Markdown" } : {}),
        disable_web_page_preview: true,
      }),
    });

    const data = await res.json();
    if (!res.ok || !data?.ok) {
      return NextResponse.json(
        {
          ok: false,
          message: data?.description || `Send failed (${res.status})`,
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      ok: true,
      message:
        action === "signals"
          ? "12H/24H Alpha Card pushed to Telegram!"
          : "Test ping delivered to Telegram!",
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, message: err instanceof Error ? err.message : "Telegram dispatch error" },
      { status: 500 }
    );
  }
}
