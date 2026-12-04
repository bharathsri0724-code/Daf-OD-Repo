import { getSupabaseBrowserClient } from "@/lib/supabase";

function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const headers = Array.from(
    rows.reduce((set, row) => {
      Object.keys(row).forEach((k) => set.add(k));
      return set;
    }, new Set<string>())
  );
  const escapeCell = (val: unknown): string => {
    if (val === null || val === undefined) return "";
    const str = typeof val === "object" ? JSON.stringify(val) : String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const lines = [
    headers.join(","),
    ...rows.map((r) => headers.map((h) => escapeCell(r[h])).join(",")),
  ];
  return "\uFEFF" + lines.join("\r\n");
}

function triggerDownload(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export async function downloadOddsHistoryCsv(): Promise<number> {
  const supabase = getSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("prematch_totals")
    .select("*")
    .order("fetched_at", { ascending: false })
    .limit(10000);

  if (error) throw error;
  const rows = (data ?? []) as Record<string, unknown>[];
  const stamp = new Date().toISOString().slice(0, 10);
  triggerDownload(`dafabet_odds_history_${stamp}.csv`, toCsv(rows));
  return rows.length;
}

export async function downloadSettledResultsCsv(): Promise<number> {
  const supabase = getSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("graded_line_outcomes")
    .select("*")
    .order("graded_at", { ascending: false })
    .limit(10000);

  if (error) throw error;
  const rows = (data ?? []) as Record<string, unknown>[];
  const stamp = new Date().toISOString().slice(0, 10);
  triggerDownload(`dafabet_match_results_${stamp}.csv`, toCsv(rows));
  return rows.length;
}
