import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export async function POST() {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json(
        { ok: false, message: "Missing Supabase URL or API key in environment." },
        { status: 400 }
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    const cutoffIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();

    const targets: Array<{ table: string; column: string }> = [
      { table: "live_raw_ticks", column: "captured_at" },
      { table: "live_predictions", column: "created_at" },
    ];

    let totalDeleted = 0;
    const details: string[] = [];

    for (const t of targets) {
      const { count, error } = await supabase
        .from(t.table)
        .delete({ count: "exact" })
        .lt(t.column, cutoffIso);

      if (!error) {
        const deleted = count ?? 0;
        totalDeleted += deleted;
        details.push(`${t.table}: ${deleted}`);
      }
    }

    return NextResponse.json({
      ok: true,
      deleted: totalDeleted,
      message:
        totalDeleted > 0
          ? `Pruned ${totalDeleted} old rows (${details.join(", ")}).`
          : "DB clean — no rows older than 14 days found.",
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, message: err?.message || "Database prune failed." },
      { status: 500 }
    );
  }
}
