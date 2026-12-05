"use client";
import { downloadOddsHistoryCsv, downloadSettledResultsCsv } from "@/lib/exportCsv";
import { TerminalErrorBoundary } from "@/components/ErrorBoundary";
import { buildLiveLineFeatures, type LiveLineFeature, type LiveRawTick } from "@/lib/liveAnalytics";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import {
  findPrematchPatternAlerts,
  buildPatternAccumulatorLegs,
  type SettledOutcomeInput,
  type UpcomingLineInput,
} from "@/lib/ouPatternEngine";
import {
  buildLineFeatures,
  LineFeature,
  RawGradedOutcome,
  RawResult,
  RawTick,
} from "@/lib/analytics";

type LivePredictionRow = {
  match_id: string;
  point: number;
  outcome_name: "Over" | "Under" | string;
  predicted_win_pct: number;
  fair_odds: number;
  edge_pct: number;
  prematch_move_pct?: number | null;
  signal_tag?: string | null;
  updated_at?: string | null;
};

type WindowFilter = "ALL" | "LIVE" | "PRE_3H" | "PRE_6H" | "PRE_12H" | "PRE_24H";
type BoardSortMode = "EDGE_DESC" | "STEAM_ASC" | "KICKOFF_ASC";

interface LiveScoreItem {
  id: string;
  homeTeam: string;
  awayTeam: string;
  homeScore: string;
  awayScore: string;
  totalGoals: number;
  statusDetail: string;
  state: "pre" | "in" | "post";
  isLive: boolean;
  isCompleted: boolean;
  leagueName: string;
}

interface MatchGroup {
  match_id: string;
  league: string;
  home_team: string;
  away_team: string;
  commence_time: string;
  is_live_window: boolean;
  final_score_label: string | null;
  has_result: boolean;
  live_score: LiveScoreItem | null;
  best_edge: number;
  strongest_steam: number;
  lines: LineFeature[];
}

const WINDOW_OPTIONS: { key: WindowFilter; label: string }[] = [
  { key: "ALL", label: "All" },
  { key: "LIVE", label: "Live" },
  { key: "PRE_3H", label: "Pre 3h" },
  { key: "PRE_6H", label: "Pre 6h" },
  { key: "PRE_12H", label: "Pre 12h" },
  { key: "PRE_24H", label: "Pre 24h" },
];

const ODDS_PRESETS = [
  { label: "All Odds (1.01 – 100.0)", min: 1.01, max: 100.0 },
  { label: "Short Favorites (1.01 – 1.55)", min: 1.01, max: 1.55 },
  { label: "Core Market (1.55 – 2.15)", min: 1.55, max: 2.15 },
  { label: "Plus Money (2.15 – 3.50)", min: 2.15, max: 3.5 },
  { label: "High Odds (3.50+)", min: 3.5, max: 100.0 },
];

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function formatInr(amount: number): string {
  return `₹${amount.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function toDateKeys(isoString: string): string[] {
  if (!isoString) return [];
  const rawMatch = isoString.match(/^(\d{4}-\d{2}-\d{2})/);
  const keys = new Set<string>();
  if (rawMatch) keys.add(rawMatch[1]);

  const normalized =
    /[zZ]|[+-]\d{2}:?\d{2}$/.test(isoString) ? isoString : `${isoString}Z`;
  const dt = new Date(normalized);
  if (!Number.isNaN(dt.getTime())) {
    keys.add(dt.toLocaleDateString("en-CA"));
    keys.add(dt.toISOString().slice(0, 10));
  }
  return Array.from(keys);
}

function toLocalDateKey(isoString: string): string {
  return toDateKeys(isoString)[0] ?? "";
}

function formatMonthKey(year: number, monthIndex: number): string {
  return `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
}

function formatDayKey(year: number, monthIndex: number, day: number): string {
  return `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeTeamName(name: string): string {
  return name
    .toLowerCase()
    .replace(
      /\b(fc|cf|sc|ac|as|bk|fk|afc|ssc|ud|cd|sd|nk|gnk|b|u21|u23|ii|united|city)\b/g,
      " "
    )
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function teamSimilarityScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 100;
  const aTokens = new Set(a.split(" ").filter((t) => t.length >= 2));
  const bTokens = new Set(b.split(" ").filter((t) => t.length >= 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  let overlap = 0;
  for (const tok of aTokens) {
    if (bTokens.has(tok)) overlap += 1;
  }
  const minLen = Math.min(aTokens.size, bTokens.size);
  if (overlap === minLen && overlap >= 1) return 80 + overlap * 5;
  if (overlap >= 1) return overlap * 35;

  if (a.length >= 5 && b.length >= 5 && (a.includes(b) || b.includes(a))) {
    return 65;
  }
  return 0;
}

function matchLiveScore(
  homeTeam: string,
  awayTeam: string,
  scores: LiveScoreItem[]
): LiveScoreItem | null {
  const hNorm = normalizeTeamName(homeTeam);
  const aNorm = normalizeTeamName(awayTeam);
  if (!hNorm || !aNorm) return null;

  let bestItem: LiveScoreItem | null = null;
  let bestScore = 0;

  for (const s of scores) {
    const sh = normalizeTeamName(s.homeTeam);
    const sa = normalizeTeamName(s.awayTeam);

    const directScore = Math.min(
      teamSimilarityScore(hNorm, sh),
      teamSimilarityScore(aNorm, sa)
    );
    const swappedScore = Math.min(
      teamSimilarityScore(hNorm, sa),
      teamSimilarityScore(aNorm, sh)
    );
    const candidateScore = Math.max(directScore, swappedScore);

    if (candidateScore >= 65 && candidateScore > bestScore) {
      bestScore = candidateScore;
      bestItem = s;
    }
  }

  return bestItem;
}

function matchesWindow(
  line: LineFeature,
  windowFilter: WindowFilter,
  liveMatch: LiveScoreItem | null
): boolean {
  if (windowFilter === "ALL") return true;
  if (windowFilter === "LIVE") return Boolean(line.is_live_window || liveMatch?.isLive);
  const maxMins =
    windowFilter === "PRE_3H" ? 180
      : windowFilter === "PRE_6H" ? 360
      : windowFilter === "PRE_12H" ? 720
      : 1440;
  return line.minutes_to_kickoff > 0 && line.minutes_to_kickoff <= maxMins;
}

function deriveFinalScoreAndOutcome(
  line: LineFeature,
  liveMatch: LiveScoreItem | null
): { finalScore: string | null; grade: LineFeature["grade_status"]; winOdds: number | null } {
  let totalGoals: number | null = null;
  let finalScore: string | null = line.final_score_label;

  if (line.final_score_label) {
    const m = line.final_score_label.match(/\((\d+)\s*goals?\)/i);
    if (m) totalGoals = Number(m[1]);
  } else if (liveMatch?.isCompleted) {
    totalGoals = liveMatch.totalGoals;
    finalScore = `${liveMatch.homeScore}-${liveMatch.awayScore} (${liveMatch.totalGoals} goals)`;
  }

  if (line.grade_status !== "PENDING") {
    return {
      finalScore,
      grade: line.grade_status,
      winOdds: line.winning_odds,
    };
  }

  if (totalGoals === null || !Number.isFinite(totalGoals)) {
    return { finalScore, grade: "PENDING", winOdds: null };
  }

  if (Math.abs(totalGoals - line.point) < 1e-6) {
    return { finalScore, grade: "PUSH", winOdds: line.curr_odds };
  }

  const isOver = line.outcome_name.toLowerCase() === "over";
  const won = isOver ? totalGoals > line.point : totalGoals < line.point;
  return {
    finalScore,
    grade: won ? "WON" : "LOST",
    winOdds: won ? line.curr_odds : null,
  };
}

function clampPct(val: number): number {
  return Math.max(4, Math.min(96, val));
}

function CollapsibleCalendarPicker({
  themeMode = "light",
  selectedDate,
  onSelectDate,
  dateCounts,
  allDates,
}: {
  selectedDate: string;
  onSelectDate: (next: string) => void;
  dateCounts: Map<string, number>;
  allDates: [string, number][];
  themeMode?: "light" | "dark";
}) {
  const [isOpen, setIsOpen] = useState(false);

  const initialDate = useMemo(() => {
    if (selectedDate) {
      const [y, m] = selectedDate.split("-").map(Number);
      if (y && m) return new Date(y, m - 1, 1);
    }
    if (allDates.length > 0) {
      const [y, m] = allDates[0][0].split("-").map(Number);
      if (y && m) return new Date(y, m - 1, 1);
    }
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  }, [selectedDate, allDates]);

  const [viewYear, setViewYear] = useState<number>(initialDate.getFullYear());
  const [viewMonth, setViewMonth] = useState<number>(initialDate.getMonth());

  useEffect(() => {
    setViewYear(initialDate.getFullYear());
    setViewMonth(initialDate.getMonth());
  }, [initialDate.getFullYear(), initialDate.getMonth()]);

  const monthLabel = useMemo(() => {
    return new Date(viewYear, viewMonth, 1).toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
  }, [viewYear, viewMonth]);

  const calendarCells = useMemo(() => {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: { day: number | null; dateKey: string | null }[] = [];

    for (let i = 0; i < firstWeekday; i++) {
      cells.push({ day: null, dateKey: null });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({
        day: d,
        dateKey: formatDayKey(viewYear, viewMonth, d),
      });
    }
    return cells;
  }, [viewYear, viewMonth]);

  function stepMonth(delta: number) {
    const dt = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(dt.getFullYear());
    setViewMonth(dt.getMonth());
  }

  return (
    <div className="rounded-xl bg-white border border-slate-300 p-3 space-y-2.5 text-slate-900">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          className={`flex items-center justify-between w-full text-left text-xs font-bold ${themeMode === "dark" ? "text-white" : "text-neutral-950"}`}
        >
          <span>
            Calendar & Dates{" "}
            <span className={`font-mono font-semibold ${themeMode === "dark" ? "text-white" : "text-neutral-900"}`}>
              {selectedDate ? `(${selectedDate})` : `(${allDates.length})`}
            </span>
          </span>
          <span className={`text-[11px] font-mono px-2 py-0.5 rounded-md border ${themeMode === "dark" ? "text-white bg-white/10 border-white/25" : "text-neutral-900 bg-[#f1f5f9] border-[#cbd5e1]"}`}>
            {isOpen ? "Hide ▲" : "Expand ▼"}
          </span>
        </button>
      </div>

      {selectedDate && (
        <div className="flex items-center justify-between text-[11px] bg-[#ecfdf5] border border-emerald-300 text-emerald-900 rounded-lg px-2.5 py-1">
          <span className="font-mono font-semibold">Filtered: {selectedDate}</span>
          <button
            type="button"
            onClick={() => onSelectDate("")}
            className="font-bold underline"
          >
            Clear
          </button>
        </div>
      )}

      {isOpen && (
        <div className="space-y-2.5 pt-1 border-t border-[#e2e8f0]">
          <input
            type="date"
            value={selectedDate}
            onChange={(e) => onSelectDate(e.target.value)}
            aria-label="Pick exact calendar date"
            className="w-full rounded-lg bg-[#f8fafc] border border-[#cbd5e1] px-2.5 py-1.5 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-600"
          />

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => stepMonth(-1)}
              aria-label="Previous month"
              className="px-2 py-1 rounded-md bg-[#f1f5f9] hover:bg-[#e2e8f0] border border-[#cbd5e1] text-xs font-mono text-neutral-800"
            >
              ‹
            </button>
            <span className="text-xs font-semibold text-neutral-900">
              {monthLabel} ({formatMonthKey(viewYear, viewMonth)})
            </span>
            <button
              type="button"
              onClick={() => stepMonth(1)}
              aria-label="Next month"
              className="px-2 py-1 rounded-md bg-[#f1f5f9] hover:bg-[#e2e8f0] border border-[#cbd5e1] text-xs font-mono text-neutral-800"
            >
              ›
            </button>
          </div>

          <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-mono text-neutral-500">
            {WEEKDAYS.map((wd) => (
              <div key={wd} className="py-0.5">
                {wd}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1 text-center">
            {calendarCells.map((cell, idx) => {
              if (!cell.day || !cell.dateKey) {
                return <div key={`empty-${idx}`} className="h-8" />;
              }
              const count = dateCounts.get(cell.dateKey) ?? 0;
              const isSelected = selectedDate === cell.dateKey;
              return (
                <button
                  key={cell.dateKey}
                  type="button"
                  onClick={() => onSelectDate(isSelected ? "" : cell.dateKey!)}
                  title={`${cell.dateKey} (${count} lines)`}
                  className={`h-8 rounded-lg flex flex-col items-center justify-center border text-[11px] font-mono transition ${
                    isSelected ? "bg-neutral-900 text-white border-neutral-900 font-bold"
                      : count > 0 ? "bg-[#f1f5f9] text-neutral-900 border-neutral-400 hover:border-neutral-700"
                      : "bg-[#f8fafc] text-neutral-400 border-[#e2e8f0] hover:border-[#cbd5e1]"
                  }`}
                >
                  <span className="leading-none">{cell.day}</span>
                  {count > 0 && (
                    <span
                      className={`text-[8px] leading-none mt-0.5 ${
                        isSelected ? "text-emerald-300 font-bold" : "text-emerald-700 font-semibold"
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {allDates.length > 0 && (
            <div className="pt-1 border-t border-[#e2e8f0]">
              <div className="text-[10px] font-mono text-neutral-500 mb-1.5">
                All Active Dates ({allDates.length}):
              </div>
              <div className="flex flex-nowrap gap-1 max-h-24 overflow-y-auto pr-0.5">
                {allDates.map(([dKey, count]) => {
                  const active = selectedDate === dKey;
                  return (
                    <button
                      key={dKey}
                      type="button"
                      onClick={() => onSelectDate(active ? "" : dKey)}
                      className={`px-2 py-0.5 rounded-md text-[10px] font-mono border transition ${
                        active ? "bg-neutral-900 text-white border-neutral-900 font-bold"
                          : "bg-[#f8fafc] text-neutral-800 border-[#cbd5e1] hover:border-neutral-600"
                      }`}
                    >
                      {dKey} ({count})
                    </button>
                  );
                })}
              </div>
            </div>
          )}


        </div>
      )}
    </div>
  );
}

function LineAnatomyBar({ line }: { line: LineFeature }) {
  const low = Math.min(line.min_odds, line.curr_odds, line.fair_odds);
  const high = Math.max(line.max_odds, line.curr_odds, line.fair_odds);
  const span = high - low || 0.01;
  const nowPos = clampPct(((line.curr_odds - low) / span) * 100);
  const fairPos = clampPct(((line.fair_odds - low) / span) * 100);
  const confidenceLabel =
    line.snapshots >= 5 ? "HIGH DEPTH" : line.snapshots >= 3 ? "BUILDING" : "LOW DATA";

  return (
    <div className="rounded-xl bg-[#ffffff] border border-[#cbd5e1] p-3 space-y-2">
      <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-neutral-600">
        <span>Price Anatomy · Open → Now</span>
        <span className="text-emerald-700 font-bold">{confidenceLabel}</span>
      </div>

      <div className="relative h-2 rounded-full bg-[#e2e8f0] overflow-visible my-2">
        <div
          className="h-full rounded-full bg-gradient-to-r from-neutral-500 to-emerald-600"
          style={{ width: `${nowPos}%` }}
        />
        <div
          title={`Fair Odds ${line.fair_odds.toFixed(2)}`}
          className="absolute -top-1 h-4 w-1 rounded-full bg-amber-500"
          style={{ left: `calc(${fairPos}% - 2px)` }}
        />
        <div
          title={`Current Odds ${line.curr_odds.toFixed(2)}`}
          className="absolute -top-1 h-4 w-1.5 rounded-full bg-neutral-900"
          style={{ left: `calc(${nowPos}% - 3px)` }}
        />
      </div>

      <div className="flex items-center justify-between text-[10px] font-mono text-neutral-600 tabular-nums">
        <span>Min {low.toFixed(2)}</span>
        <span className="text-emerald-700 font-bold">
          Now {line.curr_odds.toFixed(2)}
        </span>
        <span className="text-amber-700 font-bold">
          Fair {line.fair_odds.toFixed(2)}
        </span>
        <span>Max {high.toFixed(2)}</span>
      </div>
    </div>
  );
}

function OddsSparkline({ values }: { values: number[] }) {
  if (!values || values.length < 2) {
    return (
      <div className="text-[11px] text-neutral-500">
        Single snapshot captured ? more ticks plot drift curve.
      </div>
    );
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 0.01;
  const w = 220;
  const h = 36;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * (w - 10) + 5;
      const y = h - 5 - ((v - min) / span) * (h - 10);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-9 overflow-visible">
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        className="text-emerald-600"
        points={pts}
      />
    </svg>
  );
}

function IconShield() {
  return (
    <svg className="w-5 h-5 text-emerald-700" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function IconRefresh({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={`w-3.5 h-3.5 text-neutral-700 ${spinning ? "animate-spin" : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  );
}

function IconLogout() {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" y1="12" x2="9" y2="12" />
    </svg>
  );
}

function IconFilter() {
  return (
    <svg className="w-3.5 h-3.5 text-neutral-800" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}

function IconFlame() {
  return (
    <svg className="w-3.5 h-3.5 text-amber-700" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
    </svg>
  );
}

function IconArrowDown() {
  return (
    <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <polyline points="7 7 17 17" />
      <polyline points="17 7 17 17 7 17" />
    </svg>
  );
}

function IconArrowUp() {
  return (
    <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <polyline points="7 17 17 7" />
      <polyline points="7 7 17 7 17 17" />
    </svg>
  );
}

function IconTrending() {
  return (
    <svg className="w-3.5 h-3.5 text-emerald-700" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
      <polyline points="16 7 22 7 22 13" />
    </svg>
  );
}

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`w-4 h-4 text-neutral-600 transition-transform ${open ? "rotate-180" : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function marketFilterPillClass(active: boolean, isDark: boolean): string {
  if (isDark) {
    return active
      ? "bg-amber-400 text-neutral-950 border-amber-300 font-bold shadow-2xs"
      : "bg-[#0f172a] text-slate-200 border-white/15 hover:border-white/35";
  }
  return active
    ? "bg-neutral-900 text-white border-neutral-900 font-bold"
    : "bg-white text-neutral-800 border-[#cbd5e1] hover:border-neutral-500";
}

export default function SportsbookTerminalPage() {
  const [pruningDb, setPruningDb] = useState<boolean>(false);
  const [pruneStatus, setPruneStatus] = useState<string>("");
  const [copiedSignalsDone, setCopiedSignalsDone] = useState<boolean>(false);

  const handlePruneDatabase = async () => {
    try {
      setPruningDb(true);
      setPruneStatus("Pruning >14d rows...");
      const res = await fetch("/api/prune-db", { method: "POST" });
      const data = await res.json();
      setPruneStatus(data?.message || (res.ok ? "Prune complete." : "Prune failed."));
    } catch (e: unknown) {
      setPruneStatus(e instanceof Error ? e.message : "Prune request failed.");
    } finally {
      setPruningDb(false);
    }
  };

  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [authReady, setAuthReady] = useState(false);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaFactorId, setMfaFactorId] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [emailInput, setEmailInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  const [nowMs, setNowMs] = useState<number>(0);
  const [ticks, setTicks] = useState<RawTick[]>([]);
  const [results, setResults] = useState<RawResult[]>([]);
  const [gradedOutcomes, setGradedOutcomes] = useState<RawGradedOutcome[]>([]);
  const [liveTicks, setLiveTicks] = useState<LiveRawTick[]>([]);
  const [livePredictions, setLivePredictions] = useState<LivePredictionRow[]>([]);
  const [liveScores, setLiveScores] = useState<LiveScoreItem[]>([]);
  const [expandedLeagues, setExpandedLeagues] = useState<Record<string, boolean>>({});
  const [expandedMatchIds, setExpandedMatchIds] = useState<Record<string, boolean>>({});
  const [isSelectedSportGamesCollapsed, setIsSelectedSportGamesCollapsed] = useState<boolean>(false);
  const [isAllGamesSectionCollapsed, setIsAllGamesSectionCollapsed] = useState<boolean>(false);
  const [activeRunningGameId, setActiveRunningGameId] = useState<string | null>(null);
  const [liveTierFilter, setLiveTierFilter] = useState<"ALL" | "STRONG" | "VALUE" | "HOLD" | "AVOID">("ALL");
  const [loadingData, setLoadingData] = useState(false);
  const [autoSync, setAutoSync] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("dream_quantum_auto_sync") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem("dream_quantum_auto_sync", autoSync ? "1" : "0");
    } catch {
      // ignore storage quota or privacy mode errors
    }
  }, [autoSync]);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [unitBankroll, setUnitBankroll] = useState<number>(25000);
  const [steamChime, setSteamChime] = useState<boolean>(false);
  const [copiedSignals, setCopiedSignals] = useState<boolean>(false);
  const [themeMode, setThemeMode] = useState<"light" | "dark">("light");
  const [signalGuard, setSignalGuard] = useState<{
    minWinPct: number;
    minSample: number;
  }>({
    minWinPct: 70,
    minSample: 5,
  });

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("dq_signal_guard_v1");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          setSignalGuard({
            minWinPct: [0, 70, 75, 80].includes(Number(parsed.minWinPct)) ? Number(parsed.minWinPct) : 70,
            minSample: [1, 5, 8, 10].includes(Number(parsed.minSample)) ? Number(parsed.minSample) : 5,
          });
        }
      }
    } catch {
      // ignore localStorage read errors
    }
  }, []);

  const [teamAliases, setTeamAliases] = useState<Array<{ from: string; to: string }>>([
    { from: "Tochigi Uva FC", to: "Tochigi City FC" },
  ]);
  const [aliasFromInput, setAliasFromInput] = useState("");
  const [aliasToInput, setAliasToInput] = useState("");
  const [aliasCopied, setAliasCopied] = useState(false);
  const [contactNote, setContactNote] = useState("");
  const [contactSending, setContactSending] = useState(false);
  const [contactStatus, setContactStatus] = useState("");

  const handleSendSupportNote = async () => {
    const msg = contactNote.trim();
    if (!msg) return;
    setContactSending(true);
    setContactStatus("");
    try {
      const res = await fetch("/api/telegram/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "signals",
          payload: `?? Dream Quantum Terminal ? Support / Note\n\n${msg}`,
        }),
      });
      const data = await res.json();
      if (data.ok) {
        setContactNote("");
        setContactStatus("Sent to Telegram!");
        window.setTimeout(() => setContactStatus(""), 3000);
      } else {
        setContactStatus(data.message || "Send failed");
      }
    } catch {
      setContactStatus("Network error");
    } finally {
      setContactSending(false);
    }
  };

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("dq_team_aliases_v1");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setTeamAliases(
            parsed.filter(
              (item) =>
                item &&
                typeof item.from === "string" &&
                typeof item.to === "string" &&
                item.from.trim() &&
                item.to.trim()
            )
          );
        }
      }
    } catch {
      // ignore localStorage read errors
    }
  }, []);

  const saveTeamAliases = (next: Array<{ from: string; to: string }>) => {
    setTeamAliases(next);
    try {
      window.localStorage.setItem("dq_team_aliases_v1", JSON.stringify(next));
    } catch {
      // ignore localStorage write errors
    }
  };

  const handleAddAlias = () => {
    const f = aliasFromInput.trim();
    const t = aliasToInput.trim();
    if (!f || !t) return;
    const filtered = teamAliases.filter((a) => a.from.toLowerCase() !== f.toLowerCase());
    saveTeamAliases([...filtered, { from: f, to: t }]);
    setAliasFromInput("");
    setAliasToInput("");
  };

  const handleRemoveAlias = (fromName: string) => {
    saveTeamAliases(teamAliases.filter((a) => a.from !== fromName));
  };

  const handleCopyAliasJson = async () => {
    const mapObj = Object.fromEntries(teamAliases.map((a) => [a.from, a.to]));
    try {
      await navigator.clipboard.writeText(JSON.stringify(mapObj, null, 2));
      setAliasCopied(true);
      window.setTimeout(() => setAliasCopied(false), 2500);
    } catch {
      // ignore clipboard error
    }
  };

  const updateSignalGuard = (patch: Partial<typeof signalGuard>) => {
    setSignalGuard((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem("dq_signal_guard_v1", JSON.stringify(next));
      } catch {
        // ignore localStorage write errors
      }
      return next;
    });
  };
  const [tgState, setTgState] = useState<{
    loading: boolean;
    sending: boolean;
    connected: boolean;
    botUsername: string;
    latencyMs: number | null;
    feedback: string;
  }>({
    loading: false,
    sending: false,
    connected: false,
    botUsername: "",
    latencyMs: null,
    feedback: "",
  });

  const sendTelegramAction = async (action: "ping" | "push") => {
    try {
      setTelegramBusy(true);
      setTelegramStatus(action === "ping" ? "Pinging bot..." : "Pushing 12H/24H...");
      const payloadText = action === "push" ? buildSignalsPayload() : undefined;
      const res = await fetch("/api/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, text: payloadText }),
      });
      const data = await res.json();
      setTelegramStatus(data?.message || (res.ok ? "Done." : "Failed."));
    } catch (e: any) {
      setTelegramStatus(e?.message || "Telegram request failed.");
    } finally {
      setTelegramBusy(false);
    }
  };

  const buildSignalsPayload = () => {
    const formatList = (title: string, list: typeof patternAlerts) => {
      if (!list.length) return `${title}: None`;
      return [
        `${title} (${list.length}):`,
        ...list.slice(0, 6).map(
          (s) =>
            `- ${s.home_team} vs ${s.away_team} | ${s.outcome_name} ${s.point} @ ${s.odds.toFixed(2)} (${s.winRatioPct}% | ${s.wins}W-${s.losses}L | ${s.hoursToKickoff}h)`
        ),
      ].join("\n");
    };
    const qualifiedAlerts = patternAlerts.filter(
      (a) => a.winRatioPct >= signalGuard.minWinPct && a.wins + a.losses >= signalGuard.minSample
    );
    const p12 = qualifiedAlerts.filter((a) => a.hoursToKickoff <= 12);
    const p24 = qualifiedAlerts.filter((a) => a.hoursToKickoff > 12 && a.hoursToKickoff <= 24);
    return [
      "Dream Quantum Terminal ? 12H/24H Signals",
      formatList("12H Window", p12),
      formatList("24H Window", p24),
    ].join("\n\n");
  };

  const fetchTelegramStatus = async () => {
    setTgState((prev) => ({ ...prev, loading: true }));
    try {
      const res = await fetch("/api/telegram/dispatch", { cache: "no-store" });
      const data = await res.json();
      setTgState((prev) => ({
        ...prev,
        loading: false,
        connected: Boolean(data.ok),
        botUsername: data.botUsername || "",
        latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : null,
        feedback: data.ok ? "" : (data.error || ""),
      }));
    } catch {
      setTgState((prev) => ({
        ...prev,
        loading: false,
        connected: false,
        feedback: "Unable to reach Telegram API",
      }));
    }
  };

  const dispatchTelegram = async (action: "ping" | "signals") => {
    setTgState((prev) => ({ ...prev, sending: true, feedback: "" }));
    try {
      const payload = action === "signals" ? buildSignalsPayload() : undefined;
      const res = await fetch("/api/telegram/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, payload }),
      });
      const data = await res.json();
      setTgState((prev) => ({
        ...prev,
        sending: false,
        connected: data.ok ? true : prev.connected,
        feedback: data.message || (data.ok ? "Sent to Telegram!" : "Send failed"),
      }));
      if (data.ok) {
        window.setTimeout(() => {
          setTgState((prev) => ({ ...prev, feedback: "" }));
        }, 3500);
      }
    } catch {
      setTgState((prev) => ({
        ...prev,
        sending: false,
        feedback: "Network error sending Telegram message",
      }));
    }
  };
  const [ghaStatus, setGhaStatus] = useState<{
    loading: boolean;
    dispatching: boolean;
    feedback: string;
    actionsUrl: string;
    avgDurationSec: number | null;
    recentRuns: Array<{
      id: number;
      runNumber: number;
      status: string;
      conclusion: string | null;
      updatedAt: string;
      htmlUrl: string;
      durationSec: number | null;
    }>;
    latestRun: {
      id: number;
      runNumber: number;
      status: string;
      conclusion: string | null;
      updatedAt: string;
      htmlUrl: string;
      durationSec: number | null;
    } | null;
  }>({
    loading: false,
    dispatching: false,
    feedback: "",
    actionsUrl: "https://github.com/bharathsri0724-code/Daf-OD-Repo/actions/workflows/dafabet-24x7-pipeline.yml",
    avgDurationSec: null,
    recentRuns: [],
    latestRun: null,
  });

  const fetchGithubActionsStatus = async () => {
    setGhaStatus((prev) => ({ ...prev, loading: true }));
    try {
      const res = await fetch("/api/github-actions", { cache: "no-store" });
      const data = await res.json();
      setGhaStatus((prev) => ({
        ...prev,
        loading: false,
        actionsUrl: data.actionsUrl || prev.actionsUrl,
        avgDurationSec: typeof data.avgDurationSec === "number" ? data.avgDurationSec : null,
        recentRuns: Array.isArray(data.recentRuns) ? data.recentRuns : [],
        latestRun: data.latestRun || null,
        feedback: data.ok ? "" : (data.error || ""),
      }));
    } catch {
      setGhaStatus((prev) => ({ ...prev, loading: false, feedback: "Unable to reach Actions API" }));
    }
  };

  const triggerGithubPipeline = async (opts?: { action?: "dispatch" | "rerun"; mode?: "full" | "grade_only"; runId?: number }) => {
    setGhaStatus((prev) => ({ ...prev, dispatching: true, feedback: "" }));
    try {
      const res = await fetch("/api/github-actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(opts || { action: "dispatch", mode: "full" }),
      });
      const data = await res.json();
      setGhaStatus((prev) => ({
        ...prev,
        dispatching: false,
        feedback: data.message || (data.ok ? "Pipeline dispatched!" : "Trigger failed"),
      }));
      if (data.ok) {
        window.setTimeout(() => {
          void fetchGithubActionsStatus();
        }, 3000);
      }
    } catch {
      setGhaStatus((prev) => ({ ...prev, dispatching: false, feedback: "Network error triggering run" }));
    }
  };

  useEffect(() => {
    if (profileMenuOpen) {
      void fetchGithubActionsStatus();
    }
  }, [profileMenuOpen]);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("dq_theme_mode");
      if (saved === "light" || saved === "dark") setThemeMode(saved);
    } catch {}
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem("dq_theme_mode", themeMode);
    } catch {}
  }, [themeMode]);
  useEffect(() => {
    try {
      const savedBankroll = window.localStorage.getItem("dq_unit_bankroll");
      if (savedBankroll) {
        const parsed = Number(savedBankroll);
        if (!Number.isNaN(parsed) && parsed >= 0) setUnitBankroll(parsed);
      }
      const savedChime = window.localStorage.getItem("dq_steam_chime");
      if (savedChime === "1") setSteamChime(true);
    } catch {}
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem("dq_unit_bankroll", String(unitBankroll));
    } catch {}
  }, [unitBankroll]);

  useEffect(() => {
    try {
      window.localStorage.setItem("dq_steam_chime", steamChime ? "1" : "0");
    } catch {}
  }, [steamChime]);

  const [activeTab, setActiveTab] = useState<"MARKETS" | "LIVE_FEED" | "IN_PLAY" | "RESULTS" | "SETTLED">("MARKETS");
  const [sortMode, setSortMode] = useState<BoardSortMode>("EDGE_DESC");

  const [searchQuery, setSearchQuery] = useState("");
  const [windowFilter, setWindowFilter] = useState<WindowFilter>("ALL");
  const [patternHours, setPatternHours] = useState<12 | 24>(12);
  const [patternStakeInr, setPatternStakeInr] = useState<number>(500);
  const [isLiveSectionCollapsed, setIsLiveSectionCollapsed] = useState<boolean>(false);
  const [isMiddleBoardCollapsed, setIsMiddleBoardCollapsed] = useState<boolean>(false);
  const [isPatternPanelCollapsed, setIsPatternPanelCollapsed] = useState<boolean>(false);
  const [horizonFilter, setHorizonFilter] = useState<"ALL" | "HIGH_WIN" | "OVER" | "UNDER">("ALL");
  const [copiedPickId, setCopiedPickId] = useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<string>("");
  const [telegramBusy, setTelegramBusy] = useState<boolean>(false);
  const notifiedPatternIdsRef = useRef<Set<string>>(new Set());
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedLeague, setSelectedLeague] = useState("ALL");
  const [isLiveFeedCollapsed, setIsLiveFeedCollapsed] = useState(false);
  const [isInPlayCollapsed, setIsInPlayCollapsed] = useState(false);
  const [expandedLiveGroups, setExpandedLiveGroups] = useState<Record<string, boolean>>({});
  const [selectedSide, setSelectedSide] = useState<"ALL" | "Over" | "Under">("ALL");
type SportFilter =
  | "ALL"
  | "FOOTBALL"
  | "CRICKET"
  | "TENNIS"
  | "BASKETBALL"
  | "TABLE_TENNIS"
  | "ICE_HOCKEY";

const SPORT_OPTIONS: { id: SportFilter; label: string }[] = [
  { id: "ALL", label: "All" },
  { id: "FOOTBALL", label: "Football" },
  { id: "CRICKET", label: "Cricket" },
  { id: "TENNIS", label: "Tennis" },
  { id: "BASKETBALL", label: "Basketball" },
  { id: "TABLE_TENNIS", label: "Table Tennis" },
  { id: "ICE_HOCKEY", label: "Ice Hockey" },
];

function formatGameMarketTag(
  marketType?: string | null,
  outcomeName?: string | null,
  point?: number | null
): string {
  const mt = String(marketType || "TOTAL_GOALS").toUpperCase();
  const out = String(outcomeName || "").trim();
  const outUpper = out.toUpperCase();
  const ptStr = typeof point === "number" && Number.isFinite(point) && point > 0 ? ` ${point}` : "";

  if (mt === "BTTS" || outUpper.includes("BTTS")) {
    return out ? `BTTS ? ${out}` : "BTTS";
  }
  if (mt === "DOUBLE_CHANCE" || ["1X", "X2", "12"].includes(outUpper)) {
    return out ? `DC ? ${out}` : "Double Chance";
  }
  if (mt === "DRAW" || outUpper === "DRAW" || outUpper === "X") {
    return "1X2 ? Draw (X)";
  }
  if (mt === "HOME_AWAY_WIN" || mt === "1X2" || mt === "MATCH_WINNER") {
    return out ? `1X2 ? ${out}` : "1X2 / Winner";
  }
  if (mt === "1H_TOTALS" || mt === "FIRST_HALF_TOTALS") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `1H O/U ? ${dir}${ptStr}`.trim();
  }
  if (mt === "POST_1ST_INN_WINNER" || mt === "POST_1ST_INNINGS_WINNER") {
    return out ? `1st Inn Win ? ${out}` : "After 1st Inn Winner";
  }
  if (mt === "POST_TOSS_TOTAL_RUNS" || mt === "POST_TOSS_OU") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `Post-Toss Runs ? ${dir}${ptStr}`.trim();
  }
  if (mt === "1ST_INN_TOTAL_RUNS") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `1st Inn Runs ? ${dir}${ptStr}`.trim();
  }
  if (mt === "TOSS_WINNER") {
    return out ? `Toss ? ${out}` : "Toss Winner";
  }
  if (mt === "SET_WINNER") {
    return out ? `Set Win ? ${out}` : "Set Winner";
  }
  if (mt === "SET_SCORE" || mt === "MATCH_SCORE") {
    return out ? `Score ? ${out}` : "Set / Match Score";
  }
  if (mt === "TOTAL_GAMES") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `Games O/U ? ${dir}${ptStr}`.trim();
  }
  if (mt === "SET1_GAMES") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `Set 1 O/U ? ${dir}${ptStr}`.trim();
  }
  if (mt === "QUARTER_WINNER") {
    return out ? `Qtr Win ? ${out}` : "Quarter Winner";
  }
  if (mt === "QUARTER_SCORE") {
    return out ? `Qtr Score ? ${out}` : "Quarter Score";
  }
  if (mt === "SPREAD" || mt === "SET_HANDICAP") {
    return out ? `Hcap ? ${out}${ptStr}` : `Hcap${ptStr}`;
  }
  if (mt === "TEAM_TOTALS") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `Team O/U ? ${dir}${ptStr}`.trim();
  }
  if (mt === "TOTAL_POINTS") {
    const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
    return `Pts O/U ? ${dir}${ptStr}`.trim();
  }

  const dir = outUpper === "UNDER" ? "U" : outUpper === "OVER" ? "O" : out;
  return `O/U ? ${dir}${ptStr}`.trim();
}

function resolveLiveTimeAndScore(
  matchId: string | number | null | undefined,
  homeTeam: string | null | undefined,
  awayTeam: string | null | undefined,
  liveScoreByMatchId: Map<string, { isLive?: boolean; score?: string; clock?: string; statusText?: string; homeTeam?: string; awayTeam?: string }>,
  activeLiveScoresList: Array<{ matchId?: string; homeTeam?: string; awayTeam?: string; score?: string; clock?: string; statusText?: string; isLive?: boolean }>
): { liveTime: string | null; liveScore: string | null } {
  const norm = (s?: string | null) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const hNorm = norm(homeTeam);
  const aNorm = norm(awayTeam);
  const mid = String(matchId || "").trim();

  let found: { score?: string; clock?: string; statusText?: string; isLive?: boolean } | null = null;
  if (mid && liveScoreByMatchId.has(mid)) {
    found = liveScoreByMatchId.get(mid) || null;
  }
  if (!found && (hNorm || aNorm)) {
    for (const sc of activeLiveScoresList) {
      const sh = norm(sc.homeTeam);
      const sa = norm(sc.awayTeam);
      if (
        (hNorm && aNorm && ((sh.includes(hNorm) && sa.includes(aNorm)) || (hNorm.includes(sh) && aNorm.includes(sa)))) ||
        (mid && sc.matchId && String(sc.matchId) === mid)
      ) {
        found = sc;
        break;
      }
    }
  }

  if (!found) {
    return { liveTime: null, liveScore: null };
  }

  const rawClock = String(found.clock || found.statusText || "").trim();
  const liveTime = rawClock ? (rawClock.toUpperCase().startsWith("LIVE") ? rawClock : `LIVE ${rawClock}`) : "LIVE";
  const rawScore = String(found.score || "").trim();
  const liveScore = rawScore || null;

  return { liveTime, liveScore };
}

function SportBadgeIcon({ sport }: { sport: SportFilter }) {
  switch (sport) {
    case "FOOTBALL":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9.5" fill="#10b981" stroke="#047857" strokeWidth="1.5" />
          <polygon points="12 7 16.2 10 14.6 15 9.4 15 7.8 10" fill="#ffffff" />
          <path d="M12 2.5V7M20.5 9L16.2 10M17.5 19.5L14.6 15M6.5 19.5L9.4 15M3.5 9L7.8 10" stroke="#ecfdf5" strokeWidth="1.3" />
        </svg>
      );
    case "CRICKET":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <path d="M14.5 3.5l6 6-8.8 8.8-6-6 8.8-8.8z" fill="#f59e0b" stroke="#b45309" strokeWidth="1.4" />
          <path d="M5.7 18.3L3 21" stroke="#78350f" strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="18.2" cy="18.2" r="2.6" fill="#ef4444" stroke="#991b1b" strokeWidth="1.2" />
        </svg>
      );
    case "TENNIS":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9.5" fill="#a3e635" stroke="#4d7c0f" strokeWidth="1.5" />
          <path d="M6.2 5.3c3.4 3.6 3.4 9.8 0 13.4" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M17.8 5.3c-3.4 3.6-3.4 9.8 0 13.4" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "BASKETBALL":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9.5" fill="#f97316" stroke="#9a3412" strokeWidth="1.5" />
          <path d="M2.8 12h18.4M12 2.8v18.4" stroke="#431407" strokeWidth="1.3" />
          <path d="M5.6 6.2c3.4 3.6 3.4 8 0 11.6" stroke="#431407" strokeWidth="1.3" />
          <path d="M18.4 6.2c-3.4 3.6-3.4 8 0 11.6" stroke="#431407" strokeWidth="1.3" />
        </svg>
      );
    case "TABLE_TENNIS":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <circle cx="10" cy="10" r="6.5" fill="#f43f5e" stroke="#9f1239" strokeWidth="1.4" />
          <path d="M14.6 14.6L19.8 19.8" stroke="#d97706" strokeWidth="2.6" strokeLinecap="round" />
          <circle cx="19" cy="6.5" r="2.3" fill="#fbbf24" stroke="#b45309" strokeWidth="1.1" />
        </svg>
      );
    case "ICE_HOCKEY":
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <path d="M4.5 4.5l8.8 13.5H19v-3h-4.2L7.2 3.5" fill="#38bdf8" stroke="#0369a1" strokeWidth="1.4" strokeLinejoin="round" />
          <ellipse cx="17.2" cy="20" rx="3.4" ry="1.6" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
        </svg>
      );
    default:
      return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9.5" fill="#6366f1" stroke="#3730a3" strokeWidth="1.5" />
          <ellipse cx="12" cy="12" rx="4.5" ry="9.2" stroke="#a5f3fc" strokeWidth="1.3" />
          <path d="M2.8 12h18.4" stroke="#a5f3fc" strokeWidth="1.3" />
        </svg>
      );
  }
}

function resolveItemSport(
  rawSport?: string | null,
  ...candidates: Array<string | null | undefined>
): SportFilter {
  const combined = candidates.filter(Boolean).join(" | ");
  return detectSport(rawSport || undefined, combined || undefined);
}

function matchesSelectedMarket(
  selectedMarket: string,
  marketType?: string | null,
  outcomeName?: string | null,
  point?: number | null
): boolean {
  if (!selectedMarket || selectedMarket === "ALL" || selectedMarket === "TOTALS") {
    return true;
  }
  const mt = String(marketType || "").toUpperCase();
  const out = String(outcomeName || "").toUpperCase();
  const pt = typeof point === "number" && Number.isFinite(point) ? point : null;

  if (selectedMarket === "HOME_AWAY_WIN") {
    return (
      mt === "HOME_AWAY_WIN" ||
      mt === "1X2" ||
      mt === "MATCH_WINNER" ||
      out === "HOME" ||
      out === "AWAY" ||
      out === "1" ||
      out === "2"
    );
  }
  if (selectedMarket === "DRAW") {
    return mt === "DRAW" || mt === "1X2" || out === "DRAW" || out === "X";
  }
  if (selectedMarket === "DOUBLE_CHANCE") {
    return (
      mt === "DOUBLE_CHANCE" ||
      ["1X", "X2", "12", "HOME/DRAW", "DRAW/AWAY", "HOME/AWAY"].includes(out)
    );
  }
  if (selectedMarket === "TOTAL_GOALS") {
    return (
      mt === "TOTAL_GOALS" ||
      mt === "TOTALS" ||
      (!mt && (out === "OVER" || out === "UNDER"))
    );
  }
  if (selectedMarket === "BTTS") {
    return (
      mt === "BTTS" ||
      out === "YES" ||
      out === "NO" ||
      out === "BTTS YES" ||
      out === "BTTS NO"
    );
  }
  if (selectedMarket === "1H_TOTALS") {
    return mt === "1H_TOTALS" || mt === "FIRST_HALF_TOTALS" || mt === "1ST_HALF_TOTALS";
  }
  if (selectedMarket === "POST_1ST_INN_WINNER") {
    return mt === "POST_1ST_INN_WINNER" || mt === "POST_1ST_INNINGS_WINNER";
  }
  if (selectedMarket === "MATCH_WINNER") {
    return mt === "MATCH_WINNER" || mt === "1X2" || mt === "HOME_AWAY_WIN";
  }
  if (selectedMarket === "POST_TOSS_TOTAL_RUNS") {
    return mt === "POST_TOSS_TOTAL_RUNS" || mt === "POST_TOSS_OU" || mt === "TOTAL_RUNS";
  }
  if (selectedMarket === "1ST_INN_TOTAL_RUNS") {
    return mt === "1ST_INN_TOTAL_RUNS" || (mt === "TOTAL_RUNS" && pt !== null);
  }
  if (selectedMarket === "TOSS_WINNER") {
    return mt === "TOSS_WINNER";
  }
  if (selectedMarket === "SET_WINNER") {
    return mt === "SET_WINNER";
  }
  if (selectedMarket === "SET_SCORE") {
    return mt === "SET_SCORE";
  }
  if (selectedMarket === "TOTAL_GAMES") {
    return mt === "TOTAL_GAMES";
  }
  if (selectedMarket === "SET1_GAMES") {
    return mt === "SET1_GAMES" || mt === "FIRST_SET_GAMES";
  }
  if (selectedMarket === "TOTAL_POINTS") {
    return mt === "TOTAL_POINTS" || mt === "TOTALS";
  }
  if (selectedMarket === "QUARTER_WINNER") {
    return mt === "QUARTER_WINNER";
  }
  if (selectedMarket === "QUARTER_SCORE") {
    return mt === "QUARTER_SCORE";
  }
  if (selectedMarket === "SPREAD") {
    return mt === "SPREAD" || mt === "HANDICAP";
  }
  if (selectedMarket === "TEAM_TOTALS") {
    return mt === "TEAM_TOTALS";
  }
  if (selectedMarket === "MATCH_SCORE") {
    return mt === "MATCH_SCORE" || mt === "SET_SCORE";
  }
  if (selectedMarket === "SET_HANDICAP") {
    return mt === "SET_HANDICAP" || mt === "SPREAD" || mt === "HANDICAP";
  }
  if (selectedMarket === "1X2") {
    return mt === "1X2" || mt === "MATCH_WINNER";
  }
  return mt === selectedMarket;
}

function detectSport(sport?: string, league?: string): SportFilter {
  const s = `${sport || ""} ${league || ""}`.toUpperCase();
  if (s.includes("[ICE_HOCKEY]") || s.includes("ICE_HOCKEY") || s.includes("ICE HOCKEY") || /(NHL|KHL|SHL|LIIGA|MESTIS|EHL|EXTRALIGA|DEL|NL|ICEHOCKEY)/.test(s)) {
    return "ICE_HOCKEY";
  }
  if (s.includes("[TABLE_TENNIS]") || s.includes("TABLE_TENNIS") || s.includes("TABLE TENNIS") || /(TT CUP|SETKA CUP|LIGA PRO|WIN CUP)/.test(s)) {
    return "TABLE_TENNIS";
  }
  if (s.includes("[BASKETBALL]") || s.includes("BASKETBALL") || /(NBA|WNBA|EUROLEAGUE|EUROCUP|FIBA|BBL|ACB|NBL)/.test(s)) {
    return "BASKETBALL";
  }
  if (s.includes("[TENNIS]") || s.includes("TENNIS") || /(ATP|WTA|ITF|CHALLENGER|DAVIS CUP|BILLIE JEAN)/.test(s)) {
    return "TENNIS";
  }
  if (s.includes("[CRICKET]") || s.includes("CRICKET") || /(T20|ODI|TEST|IPL|BBL|WBBL|PSL|CPL|SA20|ILT20|BIG BASH|SUPER SMASH|PLUNKET|VIJAY HAZARE|RANJI|SYED MUSHTAQ)/.test(s)) {
    return "CRICKET";
  }
  return "FOOTBALL";
}

  const [selectedSport, setSelectedSport] = useState<SportFilter>("ALL");
  const [selectedMarket, setSelectedMarket] = useState<string>("ALL");
const SPORT_MARKETS: Record<SportFilter, { id: string; label: string }[]> = {
  ALL: [
    { id: "ALL", label: "All Markets" },
    { id: "MATCH_WINNER", label: "Winners" },
    { id: "TOTALS", label: "Over / Under" },
    { id: "POST_1ST_INN_WINNER", label: "1st Inn Winner (Cricket)" },
  ],
  FOOTBALL: [
    { id: "ALL", label: "All Football" },
    { id: "HOME_AWAY_WIN", label: "Win Matches (1 / 2)" },
    { id: "DRAW", label: "Draw Matches (X)" },
    { id: "DOUBLE_CHANCE", label: "Double Chance (1X / X2 / 12)" },
    { id: "TOTAL_GOALS", label: "Over / Under Goals" },
    { id: "BTTS", label: "Both Teams Score" },
    { id: "1H_TOTALS", label: "1st Half O/U" },
  ],
  CRICKET: [
    { id: "ALL", label: "All Cricket" },
    { id: "POST_1ST_INN_WINNER", label: "After 1st Inn Winner" },
    { id: "MATCH_WINNER", label: "Match Winner" },
    { id: "POST_TOSS_TOTAL_RUNS", label: "O/U Runs (After Toss)" },
    { id: "1ST_INN_TOTAL_RUNS", label: "1st Inn Total Runs" },
    { id: "TOSS_WINNER", label: "Toss Winner" },
  ],
  TENNIS: [
    { id: "ALL", label: "All Tennis" },
    { id: "MATCH_WINNER", label: "Match Winner" },
    { id: "SET_WINNER", label: "Set Winner" },
    { id: "SET_SCORE", label: "Set Scores" },
    { id: "TOTAL_GAMES", label: "Total Games O/U" },
    { id: "SET1_GAMES", label: "Set 1 Games O/U" },
  ],
  BASKETBALL: [
    { id: "ALL", label: "All Basketball" },
    { id: "MATCH_WINNER", label: "Match Winner" },
    { id: "TOTAL_POINTS", label: "Over / Under Score" },
    { id: "QUARTER_WINNER", label: "Quarter Winners" },
    { id: "QUARTER_SCORE", label: "Quarter Scores" },
    { id: "SPREAD", label: "Point Spread" },
    { id: "TEAM_TOTALS", label: "Team Totals" },
  ],
  TABLE_TENNIS: [
    { id: "ALL", label: "All Table Tennis" },
    { id: "MATCH_WINNER", label: "Match Winner" },
    { id: "MATCH_SCORE", label: "Scores" },
    { id: "TOTAL_POINTS", label: "Total Points O/U" },
    { id: "SET_HANDICAP", label: "Set Handicap" },
  ],
  ICE_HOCKEY: [
    { id: "ALL", label: "All Ice Hockey" },
    { id: "MATCH_WINNER", label: "Match Winner" },
    { id: "1X2", label: "3-Way Regulation (1X2)" },
    { id: "TOTAL_GOALS", label: "Total Goals O/U" },
  ],
};

function getAvailableMarketsForSport(sport: SportFilter) {
  return SPORT_MARKETS[sport] || SPORT_MARKETS.ALL;
}

  const [selectedPredictionFilter, setSelectedPredictionFilter] = useState<"ALL" | "STRONG_OVER" | "STRONG_UNDER" | "VALUE_OVER" | "VALUE_UNDER" | "HOLD" | "AVOID">("ALL");
  const [selectedPoint, setSelectedPoint] = useState<string>("ALL");
  const [minOdds, setMinOdds] = useState<number>(1.01);
  const [maxOdds, setMaxOdds] = useState<number>(100.0);
  const [steamOnly, setSteamOnly] = useState(false);
  const [positiveEdgeOnly, setPositiveEdgeOnly] = useState(false);
  const [selectedLineKey, setSelectedLineKey] = useState<string | null>(null);
  const [stakeAmount, setStakeAmount] = useState<number>(1000);

  async function writeAuditLog(
    uid: string | null,
    email: string,
    eventType: "LOGIN_SUCCESS" | "LOGIN_FAILED" | "LOGOUT"
  ) {
    try {
      await supabase.from("login_audit_logs").insert({
        user_id: uid,
        email,
        event_type: eventType,
        user_agent:
          typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 200) : "web",
      });
    } catch {
      // Non-blocking audit write
    }
  }

  async function checkSessionAndMfa() {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      setUserEmail(null);
      setUserId(null);
      setMfaRequired(false);
      setAuthReady(true);
      return;
    }

    setUserEmail(user.email ?? null);
    setUserId(user.id);

    const { data: aal } =
      await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal && aal.nextLevel === "aal2" && aal.currentLevel !== "aal2") {
      const { data: factors } = await supabase.auth.mfa.listFactors();
      const totp = factors?.totp?.[0];
      if (totp) {
        setMfaFactorId(totp.id);
        setMfaRequired(true);
        setAuthReady(true);
        return;
      }
    }

    setMfaRequired(false);
    setAuthReady(true);
  }

  async function fetchLiveScores() {
    try {
      const res = await fetch("/api/live-scores", { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      if (Array.isArray(payload?.scores)) {
        setLiveScores(payload.scores as LiveScoreItem[]);
      }
    } catch {
      // Ignore transient live score network errors
    }
  }

  const fetchingMarketRef = useRef(false);

  async function fetchMarketData() {
    if (fetchingMarketRef.current) return;
    fetchingMarketRef.current = true;
    setLoadingData(true);
    try {
      const [
        { data: tickRows },
        { data: resultRows },
        { data: gradedRows },
        { data: liveTickRows },
        { data: livePredRows },
      ] = await Promise.all([
        supabase
          .from("prematch_totals")
          .select(
            "match_id,sport,home_team,away_team,commence_time,bookmaker,outcome_name,point,odds,fetched_at"
          )
          .eq("bookmaker", "Dafabet")
          .order("fetched_at", { ascending: false })
          .limit(8000),
        supabase
          .from("prematch_results")
          .select("match_id,home_goals,away_goals,total_goals"),
        supabase
          .from("graded_line_outcomes")
          .select(
            "match_id,outcome_name,point,float_move_pct,grade_status,is_winner,winning_odds"
          )
          .limit(2000),
        supabase
          .from("live_totals_ticks")
          .select(
            "match_id,sport,home_team,away_team,commence_time,match_minute,current_home_goals,current_away_goals,bookmaker,outcome_name,point,odds,fetched_at"
          )
          .order("fetched_at", { ascending: false })
          .limit(1200),
        supabase
          .from("live_predictions")
          .select(
            "match_id,point,outcome_name,predicted_win_pct,fair_odds,edge_pct,prematch_move_pct,signal_tag,updated_at"
          )
          .order("updated_at", { ascending: false })
          .limit(500),
      ]);

      setTicks((tickRows as RawTick[]) ?? []);
      setResults((resultRows as RawResult[]) ?? []);
      setGradedOutcomes((gradedRows as RawGradedOutcome[]) ?? []);
      setLiveTicks((liveTickRows as LiveRawTick[]) ?? []);
      setLivePredictions((livePredRows as LivePredictionRow[]) ?? []);
      setNowMs(Date.now());
      await fetchLiveScores();
    } finally {
      fetchingMarketRef.current = false;
      setLoadingData(false);
    }
  }

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!userId || !autoSync) return;
    const sb = getSupabaseBrowserClient();
    if (!sb) return;
    const channel = sb
      .channel("live-terminal-stream")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "live_totals_ticks" },
        () => {
          void fetchMarketData();
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "live_predictions" },
        () => {
          void fetchMarketData();
        }
      )
      .subscribe();

    return () => {
      void sb.removeChannel(channel);
    };
  }, [userId, autoSync]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    checkSessionAndMfa();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(() => {
      checkSessionAndMfa();
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (userId && !mfaRequired) {
      fetchMarketData();
    }
  }, [userId, mfaRequired]);

  useEffect(() => {
    if (!userId || mfaRequired || !autoSync) return;
    const interval = setInterval(() => {
      fetchMarketData();
    }, 60000);
    return () => clearInterval(interval);
  }, [userId, mfaRequired, autoSync]);

  function toggleLeagueExpand(leagueName: string) {
    setExpandedLeagues((prev) => ({
      ...prev,
      [leagueName]: !prev[leagueName],
    }));
  }

  function toggleMatchMore(matchId: string) {
    setExpandedMatchIds((prev) => ({
      ...prev,
      [matchId]: !prev[matchId],
    }));
  }

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: emailInput.trim(),
        password: passwordInput,
      });
      if (error) {
        await writeAuditLog(null, emailInput.trim() || "unknown", "LOGIN_FAILED");
        setAuthError(error.message);
        return;
      }
      await writeAuditLog(
        data.user?.id ?? null,
        data.user?.email ?? emailInput.trim(),
        "LOGIN_SUCCESS"
      );
      await checkSessionAndMfa();
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleVerifyMfa(e: React.FormEvent) {
    e.preventDefault();
    if (!mfaFactorId) return;
    setAuthError(null);
    setAuthLoading(true);
    try {
      const challenge = await supabase.auth.mfa.challenge({
        factorId: mfaFactorId,
      });
      if (challenge.error) {
        setAuthError(challenge.error.message);
        return;
      }
      const verify = await supabase.auth.mfa.verify({
        factorId: mfaFactorId,
        challengeId: challenge.data.id,
        code: mfaCode.trim(),
      });
      if (verify.error) {
        setAuthError(verify.error.message);
        return;
      }
      setMfaCode("");
      setMfaRequired(false);
      await fetchMarketData();
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleLogout() {
    if (userEmail) {
      await writeAuditLog(userId, userEmail, "LOGOUT");
    }
    await supabase.auth.signOut();
    setSelectedLineKey(null);
  }

  const allFeatures = useMemo(
    () => buildLineFeatures(ticks, results, gradedOutcomes, nowMs),
    [ticks, results, gradedOutcomes, nowMs]
  );

  const dateCountsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of allFeatures) {
      for (const key of toDateKeys(f.commence_time)) {
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [allFeatures, liveScores]);

  const availableDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of allFeatures) {
      const key = toLocalDateKey(f.commence_time);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [allFeatures]);

  const leagues = useMemo(() => {
    const set = new Set(allFeatures.map((f) => f.league));
    return ["ALL", ...Array.from(set).sort()];
  }, [allFeatures]);

  const points = useMemo(() => {
    const set = new Set(allFeatures.map((f) => f.point.toFixed(2)));
    return ["ALL", ...Array.from(set).sort((a, b) => Number(a) - Number(b))];
  }, [allFeatures]);

  const liveScoreByMatchId = useMemo(() => {
    const map = new Map<string, LiveScoreItem | null>();
    const seenMatches = new Map<string, { home: string; away: string }>();
    for (const f of allFeatures) {
      if (!seenMatches.has(f.match_id)) {
        seenMatches.set(f.match_id, { home: f.home_team, away: f.away_team });
      }
    }
    for (const [matchId, teams] of seenMatches.entries()) {
      map.set(matchId, matchLiveScore(teams.home, teams.away, liveScores));
    }
    return map;
  }, [allFeatures, liveScores]);

  const activeLiveScoresList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return liveScores.filter((s) => {
      if (!s.isLive) return false;
      if (selectedSport !== "ALL" && detectSport((s as { sport?: string }).sport, s.leagueName) !== selectedSport) {
        return false;
      }
      if (!q) return true;
      return `${s.homeTeam} ${s.awayTeam} ${s.leagueName}`.toLowerCase().includes(q);
    });
  }, [liveScores, searchQuery, selectedSport]);

  const liveFeatures = useMemo<LiveLineFeature[]>(() => {
    return buildLiveLineFeatures(liveTicks);
  }, [liveTicks]);

  const sportMatchCounts = useMemo(() => {
    const counts: Record<SportFilter, Set<string>> = {
      ALL: new Set<string>(),
      FOOTBALL: new Set<string>(),
      CRICKET: new Set<string>(),
      TENNIS: new Set<string>(),
      BASKETBALL: new Set<string>(),
      TABLE_TENNIS: new Set<string>(),
      ICE_HOCKEY: new Set<string>(),
    };
    for (const line of allFeatures) {
      const sp = resolveItemSport(
        (line as { sport?: string }).sport,
        line.league,
        line.home_team,
        line.away_team
      );
      const id = String(line.match_id || `${line.home_team}_${line.away_team}`);
      counts.ALL.add(id);
      counts[sp].add(id);
    }
    for (const lf of liveFeatures) {
      const sp = resolveItemSport(
        (lf as { sport?: string }).sport,
        lf.league,
        lf.home_team,
        lf.away_team
      );
      const id = String(lf.match_id || `${lf.home_team}_${lf.away_team}`);
      counts.ALL.add(id);
      counts[sp].add(id);
    }
    for (const sc of liveScores) {
      if (!sc.isLive) continue;
      const sp = resolveItemSport(
        (sc as { sport?: string }).sport,
        sc.leagueName,
        sc.homeTeam,
        sc.awayTeam
      );
      const id = String(sc.id || `${sc.homeTeam}_${sc.awayTeam}`);
      counts.ALL.add(id);
      counts[sp].add(id);
    }
    return {
      ALL: counts.ALL.size,
      FOOTBALL: counts.FOOTBALL.size,
      CRICKET: counts.CRICKET.size,
      TENNIS: counts.TENNIS.size,
      BASKETBALL: counts.BASKETBALL.size,
      TABLE_TENNIS: counts.TABLE_TENNIS.size,
      ICE_HOCKEY: counts.ICE_HOCKEY.size,
    };
  }, [allFeatures]);

  const filteredLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allFeatures.filter((line) => {
      const liveMatch = liveScoreByMatchId.get(line.match_id) ?? null;
      if (q) {
        const hay = `${line.home_team} ${line.away_team} ${line.league} ${line.point}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const lineSport = detectSport(
        (line as { sport?: string }).sport,
        `${line.league || ""} ${line.home_team || ""} ${line.away_team || ""}`
      );
      const lineMarketType = (line as { market_type?: string }).market_type;
      if (selectedSport !== "ALL" && lineSport !== selectedSport) {
        return false;
      }
      if (!matchesSelectedMarket(selectedMarket, lineMarketType, line.outcome_name, line.point)) {
        return false;
      }
      if (!matchesWindow(line, windowFilter, liveMatch)) return false;
      if (selectedDate && !toDateKeys(line.commence_time).includes(selectedDate)) {
        return false;
      }
      if (
        (activeTab === "LIVE_FEED" || activeTab === "IN_PLAY") &&
        !line.is_live_window &&
        !liveMatch?.isLive
      ) {
        return false;
      }
      if (activeTab === "SETTLED" && line.grade_status === "PENDING") return false;
      if (
        activeTab === "RESULTS" &&
        !line.final_score_label &&
        !liveMatch?.isCompleted &&
        line.grade_status === "PENDING"
      ) {
        return false;
      }
      if (selectedLeague !== "ALL" && line.league !== selectedLeague) return false;
      if (selectedSide !== "ALL" && line.outcome_name !== selectedSide) return false;
      if (selectedPoint !== "ALL" && line.point.toFixed(2) !== selectedPoint)
        return false;
      if (line.curr_odds < minOdds || line.curr_odds > maxOdds) return false;
      if (steamOnly && line.float_move_pct > -2.0) return false;
      if (positiveEdgeOnly && line.edge_pct <= 0) return false;
      return true;
    });
  }, [
    allFeatures,
    liveScoreByMatchId,
    searchQuery,
    windowFilter,
    selectedDate,
    activeTab,
    selectedLeague,
    selectedSide,
    selectedPoint,
    minOdds,
    maxOdds,
    steamOnly,
  ]);

  const patternAlerts = useMemo(() => {
    const upcomingCandidates: UpcomingLineInput[] = [];
    const seenLine = new Set<string>();
    for (const t of ticks) {
      const sideNorm = t.outcome_name?.toLowerCase() === "under" ? "Under" : "Over";
      const key = `${t.match_id}:${sideNorm}:${Number(t.point)}`;
      if (seenLine.has(key)) continue;
      seenLine.add(key);
      upcomingCandidates.push({
        match_id: t.match_id,
        sport: t.sport,
        home_team: t.home_team,
        away_team: t.away_team,
        commence_time: t.commence_time,
        outcome_name: sideNorm,
        point: Number(t.point),
        odds: Number(t.odds),
      });
    }
    const settledInputs: SettledOutcomeInput[] = gradedOutcomes.map((g) => ({
      match_id: g.match_id,
      outcome_name: g.outcome_name,
      point: Number(g.point),
      closing_odds: (g as RawGradedOutcome & { closing_odds?: number | null }).closing_odds ?? g.winning_odds ?? null,
      winning_odds: g.winning_odds ?? null,
      grade_status: g.grade_status,
      is_winner: g.is_winner,
    }));
    return findPrematchPatternAlerts(
      upcomingCandidates,
      settledInputs,
      nowMs,
      patternHours,
      3,
      58
    );
  }, [ticks, gradedOutcomes, nowMs, patternHours]);

  const patternAcca = useMemo(
    () => buildPatternAccumulatorLegs(patternAlerts, 6, 10),
    [patternAlerts]
  );

  useEffect(() => {
    if (patternAlerts.length === 0 || typeof window === "undefined") return;
    const fresh = patternAlerts.filter((a) => !notifiedPatternIdsRef.current.has(a.alertId));
    if (fresh.length === 0) return;
    fresh.forEach((a) => notifiedPatternIdsRef.current.add(a.alertId));

    if ("Notification" in window && Notification.permission === "granted") {
      const top = fresh[0];
      new Notification(
        `Pattern Hit (${top.windowTag}): ${top.outcome_name} ${top.point} @ ${top.odds.toFixed(2)}`,
        {
          body: `${top.home_team} vs ${top.away_team} ? ${top.winRatioPct}% Win Ratio (${top.wins}W-${top.losses}L) in ${top.hoursToKickoff}h`,
        }
      );
    }
  }, [patternAlerts]);

  const leagueGroups = useMemo(() => {
    const seenMatchIds = new Set<string>();
    const matchMap = new Map<string, MatchGroup>();

    for (const line of filteredLines) {
      const liveMatch = liveScoreByMatchId.get(line.match_id) ?? null;
      const lineSport = detectSport(
        (line as { sport?: string }).sport,
        liveMatch?.leagueName || line.league
      );
      if (selectedSport !== "ALL" && lineSport !== selectedSport) {
        continue;
      }
      if ((activeTab === "LIVE_FEED" || activeTab === "IN_PLAY") && !line.is_live_window && !liveMatch?.isLive) {
        continue;
      }
      const resolvedOutcome = deriveFinalScoreAndOutcome(line, liveMatch);
      const derivedFinal = resolvedOutcome.finalScore;

      const existing = matchMap.get(line.match_id);
      if (existing) {
        existing.lines.push(line);
        existing.best_edge = Math.max(existing.best_edge, line.edge_pct);
        existing.strongest_steam = Math.min(existing.strongest_steam, line.float_move_pct);
        if (!existing.final_score_label && derivedFinal) {
          existing.final_score_label = derivedFinal;
          existing.has_result = true;
        }
      } else {
        matchMap.set(line.match_id, {
          match_id: line.match_id,
          league: line.league,
          home_team: line.home_team,
          away_team: line.away_team,
          commence_time: line.commence_time,
          is_live_window: line.is_live_window,
          final_score_label: derivedFinal,
          has_result: Boolean(derivedFinal),
          live_score: liveMatch,
          best_edge: line.edge_pct,
          strongest_steam: line.float_move_pct,
          lines: [line],
        });
      }
    }

    const sortMatches = (arr: MatchGroup[]) =>
      [...arr].sort((a, b) => {
        if (sortMode === "EDGE_DESC") return b.best_edge - a.best_edge;
        if (sortMode === "STEAM_ASC") return a.strongest_steam - b.strongest_steam;
        return new Date(a.commence_time).getTime() - new Date(b.commence_time).getTime();
      });

    const byLeague = new Map<string, MatchGroup[]>();
    for (const m of matchMap.values()) {
      const arr = byLeague.get(m.league) ?? [];
      arr.push(m);
      byLeague.set(m.league, arr);
    }

    return Array.from(byLeague.entries())
      .map(([league, matches]) => ({
        league,
        matches: sortMatches(matches),
      }))
      .sort((a, b) => {
        if (sortMode === "EDGE_DESC") {
          const maxA = Math.max(...a.matches.map((x) => x.best_edge));
          const maxB = Math.max(...b.matches.map((x) => x.best_edge));
          return maxB - maxA;
        }
        if (sortMode === "STEAM_ASC") {
          const minA = Math.min(...a.matches.map((x) => x.strongest_steam));
          const minB = Math.min(...b.matches.map((x) => x.strongest_steam));
          return minA - minB;
        }
        return a.league.localeCompare(b.league);
      });
  }, [activeTab, filteredLines, liveScoreByMatchId, selectedSport, sortMode]);

  const totalMatchCount = useMemo(
    () => leagueGroups.reduce((acc, g) => acc + g.matches.length, 0),
    [leagueGroups]
  );

  const liveMatchCount = useMemo(
    () => activeLiveScoresList.length,
    [activeLiveScoresList]
  );

  const finishedMatchCount = useMemo(() => {
    const ids = new Set<string>();
    for (const f of allFeatures) {
      const liveMatch = liveScoreByMatchId.get(f.match_id) ?? null;
      if (f.final_score_label || liveMatch?.isCompleted || f.grade_status !== "PENDING") {
        ids.add(f.match_id);
      }
    }
    return Math.max(results.length, ids.size);
  }, [allFeatures, liveScoreByMatchId, results.length]);

  const activeLine = useMemo(() => {
    if (!allFeatures.length) return null;
    if (selectedLineKey) {
      const found = allFeatures.find((x) => x.key === selectedLineKey);
      if (found) return found;
    }
    return filteredLines[0] ?? allFeatures[0];
  }, [allFeatures, filteredLines, selectedLineKey]);

  const activeLiveMatch = useMemo(() => {
    if (!activeLine) return null;
    return liveScoreByMatchId.get(activeLine.match_id) ?? null;
  }, [activeLine, liveScoreByMatchId]);
const latestTickMs = useMemo(() => {
    let maxMs = 0;
    for (const f of allFeatures) {
      if (!f.last_fetched_at) continue;
      const dt = new Date(
        /[zZ]|[+-]\d{2}:?\d{2}$/.test(f.last_fetched_at) ? f.last_fetched_at
          : `${f.last_fetched_at}Z`
      ).getTime();
      if (!Number.isNaN(dt) && dt > maxMs) maxMs = dt;
    }
    return maxMs;
  }, [allFeatures]);


  const canvasBg =
    "min-h-screen bg-[#e4e7ec] text-neutral-900 flex flex-col selection:bg-neutral-800/15 selection:text-neutral-950";

  const livePredictionMap = useMemo<Record<string, LivePredictionRow>>(() => {
    const map: Record<string, LivePredictionRow> = {};
    for (const row of livePredictions) {
      const key = `${String(row.match_id)}|${Number(row.point).toFixed(2)}|${String(row.outcome_name)}`;
      if (!map[key]) {
        map[key] = row;
      }
    }
    return map;
  }, [livePredictions]);



  const liveTrackerItems = useMemo(() => {
    const getTierInfo = (lf: LiveLineFeature) => {
      const pred =
        livePredictionMap[
          `${String(lf.match_id)}|${Number(lf.point).toFixed(2)}|${String(lf.outcome_name)}`
        ] ||
        livePredictionMap[
          `dafabet_${String(lf.match_id).replace(/^dafabet_/, "")}|${Number(lf.point).toFixed(2)}|${String(lf.outcome_name)}`
        ];
      const rawTag = String(pred?.signal_tag || "").toUpperCase();
      const sideWord = lf.outcome_name === "Under" ? "Under" : "Over";

      if (rawTag.startsWith("STRONG")) {
        return {
          bucket: "STRONG" as const,
          rank: 1,
          label: rawTag.includes("UNDER")
            ? "Strong Under"
            : rawTag.includes("OVER")
            ? "Strong Over"
            : `Strong ${sideWord}`,
        };
      }
      if (rawTag.startsWith("VALUE")) {
        return {
          bucket: "VALUE" as const,
          rank: 2,
          label: rawTag.includes("UNDER")
            ? "Value Under"
            : rawTag.includes("OVER")
            ? "Value Over"
            : `Value ${sideWord}`,
        };
      }
      if (rawTag === "AVOID" || lf.edge_pct <= -5) {
        return {
          bucket: "AVOID" as const,
          rank: 4,
          label: "Avoid",
        };
      }
      if (rawTag === "HOLD" || Math.abs(lf.edge_pct) < 2) {
        return {
          bucket: "HOLD" as const,
          rank: 3,
          label: "Hold",
        };
      }
      if (lf.edge_pct >= 8) {
        return {
          bucket: "STRONG" as const,
          rank: 1,
          label: `Strong ${sideWord}`,
        };
      }
      if (lf.edge_pct >= 2) {
        return {
          bucket: "VALUE" as const,
          rank: 2,
          label: `Value ${sideWord}`,
        };
      }
      return {
        bucket: "HOLD" as const,
        rank: 3,
        label: "Hold",
      };
    };

    return liveFeatures
      .map((lf) => ({ lf, tier: getTierInfo(lf) }))
      .filter(({ lf, tier }) => {
        const statusUpper = String((lf as unknown as { match_status?: string; status?: string }).match_status || (lf as unknown as { status?: string }).status || "").toUpperCase();
        const scoreUpper = String(lf.score_label || "").toUpperCase();
        const isFinished =
          /(?:^|\b)(FT|AET|PEN|FINISHED|ENDED|CANCELLED|POSTPONED)(?:\b|$)/.test(statusUpper) ||
          /(?:^|\b)(FT|AET|PEN)(?:\b|$)/.test(scoreUpper);
        const minuteNum = Number(lf.match_minute);
        if (isFinished || !Number.isFinite(minuteNum) || minuteNum <= 0) {
          return false;
        }
        const cleanId = String(lf.match_id || "").replace(/^dafabet_/, "");
        const liveMatch =
          liveScoreByMatchId.get(String(lf.match_id)) ??
          liveScoreByMatchId.get(cleanId) ??
          liveScoreByMatchId.get(`dafabet_${cleanId}`) ??
          matchLiveScore(String(lf.home_team || ""), String(lf.away_team || ""), liveScores);
        if (liveMatch?.isCompleted) {
          return false;
        }
        const matchedActiveScore = matchLiveScore(
          String(lf.home_team || ""),
          String(lf.away_team || ""),
          activeLiveScoresList
        );
        const matchesActiveFeed = Boolean(liveMatch?.isLive) || Boolean(matchedActiveScore?.isLive);
        const itemSport = detectSport(
          (lf as { sport?: string }).sport,
          [
            lf.league,
            matchedActiveScore?.leagueName,
            liveMatch?.leagueName,
            lf.home_team,
            lf.away_team,
          ]
            .filter(Boolean)
            .join(" | ")
        );
        if (selectedSport !== "ALL" && itemSport !== selectedSport) {
          return false;
        }
        if (
          !matchesSelectedMarket(
            selectedMarket,
            (lf as { market_type?: string }).market_type,
            lf.outcome_name,
            lf.point
          )
        ) {
          return false;
        }
        if ((activeTab === "IN_PLAY" || activeTab === "LIVE_FEED") && !matchesActiveFeed) {
          return false;
        }
        if (selectedPredictionFilter === "STRONG_OVER") {
          return tier.bucket === "STRONG" && lf.outcome_name === "Over";
        }
        if (selectedPredictionFilter === "STRONG_UNDER") {
          return tier.bucket === "STRONG" && lf.outcome_name === "Under";
        }
        if (selectedPredictionFilter === "VALUE_OVER") {
          return tier.bucket === "VALUE" && lf.outcome_name === "Over";
        }
        if (selectedPredictionFilter === "VALUE_UNDER") {
          return tier.bucket === "VALUE" && lf.outcome_name === "Under";
        }
        if (selectedPredictionFilter === "HOLD" || selectedPredictionFilter === "AVOID") {
          if (tier.bucket !== selectedPredictionFilter) return false;
        }
        if (selectedSide !== "ALL" && lf.outcome_name !== selectedSide) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aPlayable = Number(a.lf.curr_odds) >= 1.35 ? 0 : 1;
        const bPlayable = Number(b.lf.curr_odds) >= 1.35 ? 0 : 1;
        if (aPlayable !== bPlayable) return aPlayable - bPlayable;
        if (a.tier.rank !== b.tier.rank) return a.tier.rank - b.tier.rank;
        const winDiff = (Number(b.lf.live_model_win_pct) || 0) - (Number(a.lf.live_model_win_pct) || 0);
        if (Math.abs(winDiff) >= 0.1) return winDiff;
        return (Number(b.lf.edge_pct) || 0) - (Number(a.lf.edge_pct) || 0);
      });
  }, [activeLiveScoresList, activeTab, liveFeatures, livePredictionMap, liveScoreByMatchId, liveScores, selectedPredictionFilter, selectedSide, selectedSport]);

  if (!authReady) {
    return (
      <div className={`${canvasBg} items-center justify-center`}>
        <div className="px-4 py-2 rounded-full bg-[#f8fafc] border border-[#cbd5e1] text-xs font-medium text-neutral-800 shadow-xs">
          Initializing Dream Quantam session...
        </div>
      </div>
    );
  }

  if (!userEmail || mfaRequired) {
    return (
      <div className={`${canvasBg} items-center justify-center p-4`}>
        <div className="w-full max-w-md rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-7 shadow-lg">
          <div className="flex items-center gap-1.5.5 mb-2">
            <div className="p-2 rounded-xl bg-[#eef2f6] border border-[#cbd5e1]">
              <IconShield />
            </div>
            <h1 className="text-lg font-extrabold tracking-tight text-neutral-950">
              Dream Quantum Terminal
            </h1>
          </div>
          <p className="text-xs text-neutral-600 mb-6">
            {mfaRequired ? "Enter the 6-digit code from your authenticator app to complete MFA."
              : "Sign in to access Dafabet totals, steam drift, live scores, and settlement analytics."}
          </p>

          {authError && (
            <div className="mb-4 rounded-lg bg-rose-50 border border-rose-300 px-3.5 py-2.5 text-xs text-rose-800">
              {authError}
            </div>
          )}

          {mfaRequired ? (
            <form onSubmit={handleVerifyMfa} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
                  Authenticator Code (TOTP)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value)}
                  placeholder="123456"
                  className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3.5 py-2.5 text-sm font-mono tracking-widest text-neutral-900 focus:outline-none focus:border-neutral-700"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-neutral-900 hover:bg-neutral-800 text-white font-bold py-2.5 text-sm transition disabled:opacity-50"
              >
                {authLoading ? "Verifying..." : "Verify 2FA Code"}
              </button>
            </form>
          ) : (
            <form onSubmit={handleSignIn} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
                  Email
                </label>
                <input
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3.5 py-2.5 text-sm text-neutral-900 focus:outline-none focus:border-neutral-700"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
                  Password
                </label>
                <input
                  type="password"
                  required
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3.5 py-2.5 text-sm text-neutral-900 focus:outline-none focus:border-neutral-700"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-neutral-900 hover:bg-neutral-800 text-white font-bold py-2.5 text-sm transition disabled:opacity-50"
              >
                {authLoading ? "Signing in..." : "Sign In to Terminal"}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  const steamCount = filteredLines.filter((f) => f.float_move_pct <= -2.0).length;

  const tickAgeMinutes =
    nowMs > 0 && latestTickMs > 0 ? Math.max(0, Math.floor((nowMs - latestTickMs) / 60000))
      : null;
  const settledNonPushLines = allFeatures.filter(
    (f) => f.grade_status === "WON" || f.grade_status === "LOST"
  );
  const settledWins = settledNonPushLines.filter((f) => f.grade_status === "WON").length;
  const hitRatePct =
    settledNonPushLines.length > 0 ? ((settledWins / settledNonPushLines.length) * 100).toFixed(1)
      : null;
  const displayedOdds =
    activeLine?.grade_status === "WON" && activeLine.winning_odds ? activeLine.winning_odds
      : activeLine?.curr_odds ?? 0;
  const estPayout = activeLine ? formatInr(stakeAmount * displayedOdds) : formatInr(0);
  const estProfit = activeLine ? formatInr(stakeAmount * (displayedOdds - 1))
    : formatInr(0);

  return (
    <div className={`${canvasBg} ${themeMode === "dark" ? "dq-dark" : ""}`}>
      <header className="border-b border-[#cbd5e1] bg-[#f8fafc] px-5 py-1.5 flex flex-col gap-1.5.5 shadow-2xs">
        <div className="grid grid-cols-1 md:grid-cols-3 items-center gap-3">
          <div className="flex items-center gap-3 justify-self-start">
            <div>
              <div className="text-lg sm:text-xl font-extrabold tracking-wide text-neutral-950">
                                  <div className="inline-flex items-center justify-center gap-4 rounded-2xl bg-[#0b1118] px-5 py-3 ring-1 ring-amber-400/60 shadow-sm mb-1 shrink-0 text-xl sm:text-2xl font-extrabold">
                    <img
                      src="/dq-icon.png"
                      alt="Dream Quantum Logo"
                      className="h-14 sm:h-16 w-auto object-contain self-center shrink-0"
                    />
                    <img
                      src="/dq-wordmark.png"
                      alt="DREAM QUANTUM TERMINAL"
                      className="h-14 sm:h-16 w-auto object-contain self-center overflow-visible shrink-0"
                    />
                  </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono tracking-wide text-slate-600 mt-1">
                <span className="inline-flex items-center gap-1.5 font-semibold text-neutral-700">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  QUANTUM ENGINE &bull; Real-Time Telemetry &amp; Verified Settlements
                </span>
              </div>
            </div>
          </div>

          <div className="justify-self-center flex items-center justify-center">
            <div className="h-20 w-52 sm:h-24 sm:w-64 rounded-2xl bg-[#071521] border border-amber-400/70 shadow-sm overflow-hidden flex items-center justify-center">
              <div className="relative h-full w-full overflow-hidden rounded-2xl bg-[#07131d] ring-1 ring-amber-400/70 shadow-md shrink-0">
                <video
                  src="/brand-crest.mp4"
                  autoPlay
                  loop
                  muted
                  playsInline
                  className="h-full w-full object-cover scale-105"
                />
              </div>
            </div>
          </div>

          <div className="relative flex items-center gap-2 justify-end flex-nowrap min-w-0">
            <button
              onClick={() => setAutoSync((v) => !v)}
              className={`h-7 px-2 rounded-lg border text-[10px] font-mono font-semibold inline-flex items-center transition whitespace-nowrap ${
                autoSync
                  ? "bg-emerald-50 border-emerald-300 text-emerald-900"
                  : "bg-[#f1f5f9] border-[#cbd5e1] text-neutral-600"
              }`}
            >
              60s Sync: {autoSync ? "ON" : "OFF"}
            </button>

            <button
              onClick={fetchMarketData}
              className="h-7 inline-flex items-center gap-1 rounded-lg bg-white hover:bg-[#f1f5f9] border border-[#cbd5e1] px-2 text-[10px] font-semibold text-neutral-900 transition whitespace-nowrap cursor-pointer"
            >
              <IconRefresh spinning={loadingData} />
              Sync
            </button>

            {/* Light / Dark Theme Toggle (Symbol Only) */}
            <button
              type="button"
              onClick={() => setThemeMode((m) => (m === "dark" ? "light" : "dark"))}
              aria-label={themeMode === "dark" ? "Switch to Light theme" : "Switch to Dark theme"}
              title={themeMode === "dark" ? "Switch to Light theme" : "Switch to Dark theme"}
              className={`w-7 h-7 inline-flex items-center justify-center rounded-lg border transition cursor-pointer shrink-0 ${themeMode === "dark" ? "bg-[#0f172a] hover:bg-[#1e293b] border-white/25 text-white" : "bg-white hover:bg-[#f1f5f9] border-[#cbd5e1] text-neutral-900"}`}
            >
              {themeMode === "dark" ? (
                <svg className="w-3.5 h-3.5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg className="w-3.5 h-3.5 text-neutral-900" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
              )}
            </button>

            {/* Profile + 3-Line Menu Trigger */}
            <button
              type="button"
              onClick={() => setProfileMenuOpen((prev) => !prev)}
              aria-expanded={profileMenuOpen}
              className="h-9 inline-flex items-center gap-2.5 rounded-xl bg-[#0b1118] hover:bg-[#131d29] text-white border border-amber-400/60 px-3 shadow-xs transition cursor-pointer shrink-0"
              title="Open Profile, Exports & Terminal Controls"
            >
              <span className="h-6 w-6 rounded-full bg-gradient-to-br from-amber-300 to-amber-500 text-[#0b1118] font-extrabold text-[11px] flex items-center justify-center">
                BK
              </span>
              <span className="hidden sm:flex flex-col items-start leading-none text-left">
                <span className="text-[11px] font-bold text-amber-100">Bharath</span>
                <span className="text-[9px] font-mono text-amber-400/90">PRO TERMINAL</span>
              </span>
              {/* 3-line hamburger icon */}
              <svg className="w-4 h-4 text-amber-300 ml-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <line x1="4" y1="6" x2="20" y2="6" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <line x1="4" y1="18" x2="20" y2="18" />
              </svg>
            </button>

            {/* Dropdown Drawer */}
            {profileMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setProfileMenuOpen(false)}
                />
                <div className="absolute right-0 top-11 z-50 w-80 rounded-2xl bg-white border border-[#cbd5e1] shadow-xl p-3.5 text-left space-y-3">
                  {/* Profile Identity Header */}
                  <div className="flex items-center justify-between pb-2.5 border-b border-[#e2e8f0]">
                    <div className="flex items-center gap-2.5">
                      <div className="h-9 w-9 rounded-xl bg-[#0b1118] text-amber-300 border border-amber-400/60 font-extrabold text-xs flex items-center justify-center">
                        BK
                      </div>
                      <div>
                        <div className="text-xs font-extrabold text-neutral-950">Bharath Kumar</div>
                        <div className="text-[10px] font-mono text-emerald-700 font-semibold">
                          Dream Quantum Pro • Active
                        </div>
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-300 text-[10px] font-mono font-bold text-amber-900">
                      {finishedMatchCount} Graded
                    </span>
                  </div>

                  {/* Pipeline Health & One-Click 12H/24H Signal Export */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Pipeline &amp; DB Health
                      </span>
                      <button
                        type="button"
                        disabled={pruningDb}
                        onClick={handlePruneDatabase}
                        title="Delete rows older than 14 days in Supabase"
                        className="px-2 py-0.5 rounded-full bg-emerald-100 hover:bg-emerald-200 text-emerald-900 text-[10px] font-mono font-bold transition disabled:opacity-50 cursor-pointer"
                      >
                        {pruningDb ? "Pruning..." : "14d Prune Ready"}
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[11px] font-mono text-neutral-600">
                      <span>Active Signals: {patternAlerts.length}</span>
                      <span>
                        Feed Age: {tickAgeMinutes ?? "N/A"}{tickAgeMinutes !== null ? "m " : " "}
                        {tickAgeMinutes !== null && (
                          <strong className={tickAgeMinutes > 60 ? "text-amber-700" : "text-emerald-700"}>
                            ({tickAgeMinutes > 60 ? "STALE" : tickAgeMinutes > 15 ? "AGING" : "FRESH"})
                          </strong>
                        )}
                      </span>
                    </div>
                    {pruneStatus && (
                      <div className="text-[10px] font-mono text-neutral-700 bg-white border border-[#e2e8f0] rounded-lg px-2 py-1">
                        {pruneStatus}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const formatList = (title: string, list: typeof patternAlerts) => {
                          if (!list.length) return `${title}: None`;
                          return [
                            `${title} (${list.length}):`,
                            ...list.slice(0, 6).map(
                              (s) =>
                                `- ${s.home_team} vs ${s.away_team} | ${s.outcome_name} ${s.point} @ ${s.odds.toFixed(2)} (${s.winRatioPct}% | ${s.wins}W-${s.losses}L | ${s.hoursToKickoff}h)`
                            ),
                          ].join("\n");
                        };
                        const h12 = patternAlerts.filter((a) => a.hoursToKickoff <= 12);
                        const h24 = patternAlerts.filter((a) => a.hoursToKickoff > 12 && a.hoursToKickoff <= 24);
                        const out = [
                          `Dream Quantum 12H/24H Signals (Active: ${patternAlerts.length}, Feed Age: ${tickAgeMinutes}m)`,
                          formatList("Next 12H", h12),
                          formatList("12H-24H", h24),
                        ].join("\n\n");
                        navigator.clipboard?.writeText(out);
                        setCopiedSignalsDone(true);
                        setTimeout(() => setCopiedSignalsDone(false), 1800);
                      }}
                      className="w-full rounded-xl bg-neutral-900 hover:bg-neutral-800 text-white py-2 px-3 text-xs font-bold transition cursor-pointer"
                    >
                      {copiedSignalsDone ? "Copied 12H/24H Signals ?" : "Copy 12H/24H Signals"}
                    </button>
                  </div>

                  {/* GitHub Actions 24x7 Pipeline Card */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        GitHub Actions &bull; 24x7 Cron
                      </span>
                      {(() => {
                        const run = ghaStatus.latestRun;
                        if (ghaStatus.loading && !run) {
                          return (
                            <span className="px-2 py-0.5 rounded-full bg-neutral-200 text-neutral-700 text-[10px] font-mono font-bold">
                              CHECKING...
                            </span>
                          );
                        }
                        if (!run) {
                          return (
                            <span className="px-2 py-0.5 rounded-full bg-neutral-200 text-neutral-700 text-[10px] font-mono font-bold">
                              NO RUNS
                            </span>
                          );
                        }
                        const isSuccess = run.conclusion === "success";
                        const isRunning = run.status !== "completed";
                        return (
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase ${
                              isRunning
                                ? "bg-amber-100 text-amber-900"
                                : isSuccess
                                ? "bg-emerald-100 text-emerald-900"
                                : "bg-rose-100 text-rose-800"
                            }`}
                          >
                            {isRunning ? run.status : run.conclusion || "DONE"}
                          </span>
                        );
                      })()}
                    </div>

                    <div className="flex items-center justify-between text-[11px] font-mono text-neutral-600">
                      <span>
                        {ghaStatus.latestRun
                          ? `Run #${ghaStatus.latestRun.runNumber}`
                          : "Hourly Odds & Grader"}
                        {ghaStatus.avgDurationSec !== null
                          ? ` ? Avg ${Math.floor(ghaStatus.avgDurationSec / 60)}m${ghaStatus.avgDurationSec % 60}s`
                          : ""}
                      </span>
                      <a
                        href={ghaStatus.latestRun?.htmlUrl || ghaStatus.actionsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[10px] font-bold text-neutral-900 underline hover:text-amber-700"
                      >
                        Logs
                      </a>
                    </div>

                    {/* Last 5 Runs Mini-Strip */}
                    {ghaStatus.recentRuns.length > 0 && (
                      <div className="flex items-center justify-between gap-1 pt-0.5">
                        <span className="text-[9px] font-mono uppercase text-neutral-500">Last 5:</span>
                        <div className="flex items-center gap-1">
                          {ghaStatus.recentRuns.slice(0, 5).map((r) => {
                            const ok = r.conclusion === "success";
                            const active = r.status !== "completed";
                            return (
                              <a
                                key={r.id}
                                href={r.htmlUrl}
                                target="_blank"
                                rel="noreferrer"
                                title={`#${r.runNumber}: ${active ? r.status : r.conclusion || "done"}`}
                                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold ${
                                  active
                                    ? "bg-amber-100 text-amber-900"
                                    : ok
                                    ? "bg-emerald-100 text-emerald-900"
                                    : "bg-rose-100 text-rose-800"
                                }`}
                              >
                                {active ? "RUN" : ok ? "OK" : "ERR"}
                              </a>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {ghaStatus.feedback && (
                      <div className="text-[10px] font-mono text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                        {ghaStatus.feedback}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        disabled={ghaStatus.dispatching}
                        onClick={() => void triggerGithubPipeline({ action: "dispatch", mode: "full" })}
                        className="py-1.5 px-2 rounded-lg bg-[#0b1118] hover:bg-[#15202e] disabled:opacity-60 text-emerald-300 border border-emerald-400/40 text-[10px] font-bold transition cursor-pointer text-center"
                      >
                        {ghaStatus.dispatching ? "Starting..." : "Full Run"}
                      </button>

                      {ghaStatus.latestRun?.conclusion === "failure" ? (
                        <button
                          type="button"
                          disabled={ghaStatus.dispatching}
                          onClick={() =>
                            void triggerGithubPipeline({
                              action: "rerun",
                              runId: ghaStatus.latestRun?.id,
                            })
                          }
                          className="py-1.5 px-2 rounded-lg bg-rose-50 hover:bg-rose-100 disabled:opacity-60 text-rose-800 border border-rose-300 text-[10px] font-bold transition cursor-pointer text-center"
                        >
                          ? Re-Run Failed
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={ghaStatus.dispatching}
                          onClick={() => void triggerGithubPipeline({ action: "dispatch", mode: "grade_only" })}
                          className="py-1.5 px-2 rounded-lg bg-white hover:bg-neutral-50 disabled:opacity-60 text-neutral-900 border border-[#cbd5e1] text-[10px] font-bold transition cursor-pointer text-center"
                        >
                          Grade Only
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Telegram Command & Alert Bridge */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Telegram Bot Bridge
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase ${
                          tgState.loading
                            ? "bg-neutral-200 text-neutral-700"
                            : tgState.connected
                            ? "bg-sky-100 text-sky-900"
                            : "bg-amber-100 text-amber-900"
                        }`}
                      >
                        {tgState.loading
                          ? "CHECKING..."
                          : tgState.connected
                          ? `@${tgState.botUsername || "CONNECTED"}`
                          : "SETUP NEEDED"}
                      </span>
                    </div>

                    <div className="flex items-center justify-between text-[11px] font-mono text-neutral-600">
                      <span>Alerts: 12H/24H &amp; Steam</span>
                      <span>{tgState.latencyMs !== null ? `${tgState.latencyMs}ms` : "Bot API"}</span>
                    </div>

                    {tgState.feedback && (
                      <div className="text-[10px] font-mono text-sky-900 bg-sky-50 border border-sky-200 rounded-lg px-2 py-1">
                        {tgState.feedback}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        disabled={tgState.sending}
                        onClick={() => void dispatchTelegram("ping")}
                        className="py-1.5 px-2 rounded-lg bg-white hover:bg-neutral-50 disabled:opacity-60 text-neutral-900 border border-[#cbd5e1] text-[10px] font-bold transition cursor-pointer text-center"
                      >
                        {tgState.sending ? "Sending..." : "Ping Bot"}
                      </button>
                      <button
                        type="button"
                        disabled={tgState.sending}
                        onClick={() => void dispatchTelegram("signals")}
                        className="py-1.5 px-2 rounded-lg bg-[#0b1118] hover:bg-[#15202e] disabled:opacity-60 text-sky-300 border border-sky-400/50 text-[10px] font-bold transition cursor-pointer text-center"
                      >
                        {tgState.sending ? "Pushing..." : "Push 12H/24H"}
                      </button>
                    </div>
                  </div>

                  {/* Signal Conviction Guardrail (localStorage - Zero DB Load) */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Signal Conviction Floor
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-mono font-bold">
                        {signalGuard.minWinPct > 0 ? `?${signalGuard.minWinPct}%` : "ALL"} &bull; ?{signalGuard.minSample}G
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[9px] font-mono uppercase text-neutral-500">Min Win %</span>
                        <div className="flex items-center gap-1">
                          {[0, 70, 75, 80].map((pct) => (
                            <button
                              key={pct}
                              type="button"
                              onClick={() => updateSignalGuard({ minWinPct: pct })}
                              className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border cursor-pointer transition ${
                                signalGuard.minWinPct === pct
                                  ? "bg-[#0b1118] text-amber-300 border-amber-400/60"
                                  : "bg-white text-neutral-700 border-[#cbd5e1] hover:bg-neutral-100"
                              }`}
                            >
                              {pct === 0 ? "All" : `${pct}%`}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[9px] font-mono uppercase text-neutral-500">Min Sample</span>
                        <div className="flex items-center gap-1">
                          {[1, 5, 8, 10].map((cnt) => (
                            <button
                              key={cnt}
                              type="button"
                              onClick={() => updateSignalGuard({ minSample: cnt })}
                              className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border cursor-pointer transition ${
                                signalGuard.minSample === cnt
                                  ? "bg-[#0b1118] text-emerald-300 border-emerald-400/60"
                                  : "bg-white text-neutral-700 border-[#cbd5e1] hover:bg-neutral-100"
                              }`}
                            >
                              {cnt === 1 ? "Any" : `${cnt}G`}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* 7D Rolling Edge Snapshot (In-Memory - Zero DB Load) */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Rolling Edge Snapshot
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 text-[10px] font-mono font-bold">
                        IN-MEMORY
                      </span>
                    </div>
                    {(() => {
                      const settled = Array.isArray(results) ? results : [];
                      let wins = 0;
                      let losses = 0;
                      const leagueStats: Record<string, { w: number; l: number }> = {};

                      for (const m of settled) {
                        const row = m as unknown as Record<string, unknown>;
                        const statusVal = String(row.result_status ?? row.status ?? row.outcome_result ?? "").toUpperCase();
                        const isWin = statusVal === "WIN" || statusVal === "WON" || row.is_win === true;
                        const isLoss = statusVal === "LOSS" || statusVal === "LOST" || row.is_win === false;
                        if (!isWin && !isLoss) continue;
                        if (isWin) wins += 1;
                        if (isLoss) losses += 1;

                        const lg = String(row.sport_title ?? row.league ?? "").trim();
                        if (lg) {
                          if (!leagueStats[lg]) leagueStats[lg] = { w: 0, l: 0 };
                          if (isWin) leagueStats[lg].w += 1;
                          if (isLoss) leagueStats[lg].l += 1;
                        }
                      }

                      const total = wins + losses;
                      const strikePct = total > 0 ? Math.round((wins / total) * 100) : 0;
                      const topLeagueEntry = Object.entries(leagueStats)
                        .filter(([, st]) => st.w + st.l >= 2)
                        .sort((a, b) => b[1].w / (b[1].w + b[1].l) - a[1].w / (a[1].w + a[1].l))[0];

                      return (
                        <div className="space-y-1 text-[11px] font-mono text-neutral-700">
                          <div className="flex items-center justify-between">
                            <span>
                              Record: <strong className="text-neutral-950">{wins}W-{losses}L</strong>
                            </span>
                            <span>
                              Strike: <strong className="text-emerald-800">{total > 0 ? `${strikePct}%` : "N/A"}</strong>
                            </span>
                          </div>
                          <div className="text-[10px] text-neutral-500 truncate">
                            Top League:{" "}
                            <strong className="text-neutral-800">
                              {topLeagueEntry
                                ? `${topLeagueEntry[0]} (${topLeagueEntry[1].w}W-${topLeagueEntry[1].l}L)`
                                : `${settled.length} settled loaded`}
                            </strong>
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Team-Alias Quick Mapper (localStorage - Zero DB Load) */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">

<div className="grid grid-cols-2 gap-1">
                      <input
                        type="text"
                        placeholder="Scraper name..."
                        value={aliasFromInput}
                        onChange={(e) => setAliasFromInput(e.target.value)}
                        className="rounded-lg bg-white border border-[#cbd5e1] px-2 py-1 text-[10px] font-mono text-neutral-900 focus:outline-none focus:border-amber-500"
                      />
                      <div className="flex gap-1">
                        <input
                          type="text"
                          placeholder="Canonical..."
                          value={aliasToInput}
                          onChange={(e) => setAliasToInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddAlias();
                            }
                          }}
                          className="w-full rounded-lg bg-white border border-[#cbd5e1] px-2 py-1 text-[10px] font-mono text-neutral-900 focus:outline-none focus:border-amber-500"
                        />
                        <button
                          type="button"
                          onClick={handleAddAlias}
                          className="px-2 rounded-lg bg-[#0b1118] text-amber-300 text-[10px] font-bold cursor-pointer"
                        >
                          +
                        </button>
                      </div>
                    </div>

                    {teamAliases.length > 0 && (
                      <div className="max-h-20 overflow-y-auto space-y-1 pr-0.5">
                        {teamAliases.map((item) => (
                          <div
                            key={item.from}
                            className="flex items-center justify-between gap-1 rounded bg-white border border-[#e2e8f0] px-2 py-0.5 text-[10px] font-mono text-neutral-800"
                          >
                            <span className="truncate">
                              {item.from} &rarr; <strong>{item.to}</strong>
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRemoveAlias(item.from)}
                              className="text-neutral-400 hover:text-rose-600 font-bold cursor-pointer px-1"
                              title="Remove alias"
                            >
                              &times;
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Unique Feature 2: Quick Terminal Modes */}
                  <div className="space-y-1.5">
                    <div className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-500 px-1">
                      Terminal Controls
                    </div>
                    <button
                      type="button"
                      onClick={() => setSteamOnly((v) => !v)}
                      className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-xl hover:bg-[#f1f5f9] text-xs font-semibold text-neutral-800 transition"
                    >
                      <span>Sharp Steam Moves Only</span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold ${steamOnly ? "bg-emerald-100 text-emerald-900" : "bg-neutral-200 text-neutral-600"}`}>
                        {steamOnly ? "ON" : "OFF"}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSteamChime((v) => !v)}
                      className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-xl hover:bg-[#f1f5f9] text-xs font-semibold text-neutral-800 transition"
                    >
                      <span>Live Steam Audio Pulse</span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold ${steamChime ? "bg-amber-100 text-amber-900" : "bg-neutral-200 text-neutral-600"}`}>
                        {steamChime ? "ON" : "OFF"}
                      </span>
                    </button>
                  </div>

                  {/* Data Exports (Moved from Top Bar) */}
                  <div className="pt-2 border-t border-[#e2e8f0] space-y-1.5">
                    <div className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-500 px-1">
                      Data Exports (CSV)
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setProfileMenuOpen(false);
                          void downloadOddsHistoryCsv();
                        }}
                        className="py-1.5 px-2.5 rounded-xl text-[11px] font-bold bg-white hover:bg-neutral-50 text-neutral-900 border border-[#cbd5e1] shadow-2xs cursor-pointer text-center"
                      >
                        ↓ Odds CSV
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileMenuOpen(false);
                          void downloadSettledResultsCsv();
                        }}
                        className="py-1.5 px-2.5 rounded-xl text-[11px] font-bold bg-emerald-50 hover:bg-emerald-100 text-emerald-950 border border-emerald-300 shadow-2xs cursor-pointer text-center"
                      >
                        ↓ Results CSV
                      </button>
                    </div>
                  </div>

                  {/* Logout at Bottom */}
                  <div className="pt-2 border-t border-[#e2e8f0]">
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        handleLogout();
                      }}
                      className="w-full py-2 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-300 text-xs font-bold inline-flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <IconLogout />
                      Logout Session
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Evenly aligned second row */}
        <div className="flex items-center justify-between gap-1.5 flex-nowrap pt-1 border-t border-[#e2e8f0]">
          <div className="flex items-center gap-1 rounded-xl bg-[#eef2f6] border border-[#cbd5e1] p-0.5 text-[10px] whitespace-nowrap leading-tight">
            <button
              onClick={() => setActiveTab("MARKETS")}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "MARKETS" ? "bg-neutral-900 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              Day Board
            </button>
            <button
              onClick={() => { setActiveTab("LIVE_FEED"); setSelectedPredictionFilter("ALL"); }}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "LIVE_FEED" ? "bg-rose-700 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              Live Feed ({liveMatchCount})
            </button>
            <button
              onClick={() => setActiveTab("IN_PLAY")}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "IN_PLAY" ? "bg-emerald-700 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              In-Play ({liveTrackerItems.length})
            </button>
            <button
              onClick={() => setActiveTab("RESULTS")}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "RESULTS" ? "bg-amber-700 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              Results ({finishedMatchCount})
            </button>
            <button
              onClick={() => setActiveTab("SETTLED")}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "SETTLED" ? "bg-emerald-700 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              Settled ({gradedOutcomes.length})
            </button>
            <span
              className="h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center bg-emerald-50 border border-emerald-300 text-emerald-800"
            >
              Graded ({gradedOutcomes.length})
            </span>
          </div>

          <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums flex-nowrap">
            <div className="py-0.5 px-2 rounded-full bg-rose-50 border border-rose-300 text-rose-800 inline-flex items-center gap-1 text-[10px] whitespace-nowrap leading-tight">
              <span>Live</span>
              <span className="font-bold text-[10px] whitespace-nowrap leading-tight">{liveMatchCount}</span>
            </div>
            <div className="py-0.5 px-2 rounded-full bg-white border border-[#cbd5e1] text-neutral-800 inline-flex items-center gap-1 text-[10px] whitespace-nowrap leading-tight">
              <span>Lines</span>
              <span className="font-bold text-neutral-950 text-[10px] whitespace-nowrap leading-tight">{filteredLines.length}</span>
            </div>
            <div className="py-0.5 px-2 rounded-full bg-emerald-50 border border-emerald-300 text-emerald-800 inline-flex items-center gap-1 text-[10px] whitespace-nowrap leading-tight">
              <span>Steam</span>
              <span className="font-bold text-[10px] whitespace-nowrap leading-tight">{steamCount}</span>
            </div>
            {hitRatePct !== null && (
              <div className="py-0.5 px-2 rounded-full bg-[#eef2f6] border border-[#cbd5e1] text-neutral-900 inline-flex items-center gap-1 text-[10px] whitespace-nowrap leading-tight">
                <span>Hit Rate</span>
                <span className="font-bold text-emerald-700 text-[10px] whitespace-nowrap leading-tight">
                  {hitRatePct}% ({settledWins}/{settledNonPushLines.length})
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Dedicated Sport & Market Filter Strip */}
        <div className="flex items-center justify-between gap-2.5 flex-wrap py-2 px-3 rounded-xl bg-[#f8fafc] border border-[#cbd5e1] font-sans">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-extrabold uppercase tracking-wider text-neutral-950 mr-1">
              SPORT:
            </span>
            {SPORT_OPTIONS.map((sp) => {
              const isSelected = selectedSport === sp.id;
              const count = sportMatchCounts[sp.id] ?? 0;
              return (
                <button
                  key={sp.id}
                  type="button"
                  onClick={() => {
                    setSelectedSport(sp.id);
                    setSelectedMarket("ALL");
                  }}
                  className={`h-7 px-3 rounded-lg text-[12px] font-semibold tracking-tight whitespace-nowrap transition cursor-pointer border inline-flex items-center gap-1.5 ${
                    isSelected
                      ? "bg-neutral-900 border-neutral-900 text-white font-bold shadow-2xs"
                      : count > 0
                        ? "bg-white border-[#cbd5e1] text-neutral-900 hover:bg-[#eef2f6]"
                        : "bg-white border-[#cbd5e1] text-neutral-600 hover:text-neutral-950 hover:bg-[#eef2f6]"
                  }`}
                >
                  <SportBadgeIcon sport={sp.id} />
                  <span>{sp.label}</span>
                  <span
                    className={`text-[11px] font-semibold tabular-nums ${
                      isSelected
                        ? "text-emerald-300"
                        : count > 0
                          ? "text-neutral-600"
                          : "text-neutral-400"
                    }`}
                  >
                    ({count})
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-extrabold uppercase tracking-wider text-neutral-950 mr-1">
              MARKETS:
            </span>
            {(getAvailableMarketsForSport(selectedSport) || SPORT_MARKETS.ALL).map((mk) => {
              const isMarketActive = selectedMarket === mk.id;
              return (
                <button
                  key={mk.id}
                  type="button"
                  onClick={() => setSelectedMarket(mk.id)}
                  className={`h-7 px-2.5 rounded-lg text-[12px] font-semibold tracking-tight whitespace-nowrap transition cursor-pointer border ${
                    isMarketActive
                      ? "bg-emerald-700 border-emerald-700 text-white font-bold shadow-2xs"
                      : "bg-white border-[#cbd5e1] text-neutral-900 hover:bg-[#eef2f6]"
                  }`}
                >
                  {mk.label}
                </button>
              );
            })}
            {(selectedSport !== "ALL" || selectedMarket !== "ALL") && (
              <button
                type="button"
                onClick={() => {
                  setSelectedSport("ALL");
                  setSelectedMarket("ALL");
                }}
                className="h-7 px-2.5 rounded-lg text-[11px] font-bold uppercase tracking-wide bg-rose-50 border border-rose-300 text-rose-700 hover:bg-rose-100 transition cursor-pointer ml-0.5"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {/* Dedicated Sport Filter Strip */}

      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 max-w-[1720px] w-full mx-auto">
      {/* Dream Quantum shield background watermark */}
      <div
        aria-hidden="true"
        className="pointer-events-none select-none fixed inset-0 z-0 flex items-center justify-center overflow-hidden"
      >
        <img
          src="/dq-icon.png"
          alt=""
          className="w-[560px] max-w-[78vw] h-auto object-contain opacity-[0.075] mix-blend-multiply"
          style={{
            WebkitMaskImage:
              "radial-gradient(circle at center, rgba(0,0,0,1) 52%, rgba(0,0,0,0) 88%)",
            maskImage:
              "radial-gradient(circle at center, rgba(0,0,0,1) 52%, rgba(0,0,0,0) 88%)",
          }}
        />
      </div>

        <aside className="lg:col-span-3 rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-4 space-y-3.5 h-fit shadow-2xs">
          <div className="flex items-center justify-between border-b border-[#e2e8f0] pb-2.5">
            <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-neutral-900">
              <IconFilter />
              Market Filters
            </div>
            {(selectedDate || searchQuery || windowFilter !== "ALL") && (
              <button
                type="button"
                onClick={() => {
                  setSelectedDate("");
                  setSearchQuery("");
                  setWindowFilter("ALL");
                }}
                className="text-[11px] font-semibold text-emerald-700 hover:underline"
              >
                Reset All
              </button>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-semibold text-neutral-800">
                Search Team / League
              </label>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white border border-[#cbd5e1] text-neutral-600">
                Ctrl K
              </span>
            </div>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Team, competition, or line..."
              className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3 py-2 text-xs text-neutral-900 placeholder:text-neutral-400 focus:outline-none focus:border-neutral-700"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-neutral-800">
              Live & Pre-Match Window
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {WINDOW_OPTIONS.map((opt) => {
                const active = windowFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setWindowFilter(opt.key)}
                    className={`rounded-xl py-1.5 px-2 text-xs font-semibold border transition ${marketFilterPillClass(active, themeMode === "dark")}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <CollapsibleCalendarPicker themeMode={themeMode}
            selectedDate={selectedDate}
            onSelectDate={setSelectedDate}
            dateCounts={dateCountsMap}
            allDates={availableDates}
          />

          <div>
            <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
              Competition / League
            </label>
            <select
              value={selectedLeague}
              onChange={(e) => setSelectedLeague(e.target.value)}
              className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3 py-2 text-xs text-neutral-900 focus:outline-none focus:border-neutral-700"
            >
              {leagues.map((lg) => (
                <option key={lg} value={lg}>
                  {lg === "ALL" ? "All Competitions" : lg}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
              Totals Side
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(["ALL", "Over", "Under"] as const).map((s) => (
                <button
                  key={s}
                  onClick={() => setSelectedSide(s)}
                  className={`rounded-xl py-1.5 text-xs font-semibold border transition ${marketFilterPillClass(selectedSide === s, themeMode === "dark")}`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
              Goal Line
            </label>
            <select
              value={selectedPoint}
              onChange={(e) => setSelectedPoint(e.target.value)}
              className="w-full rounded-xl bg-white border border-[#cbd5e1] px-2 py-1 text-[11px] font-mono text-neutral-900 focus:outline-none focus:border-neutral-700"
            >
              {points.map((pt) => (
                <option key={pt} value={pt}>
                  {pt === "ALL" ? "All Lines (0.5 – 9.5+)" : `Line ${pt}`}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-neutral-800">
              Decimal Odds Range
            </label>
            <select
              value={`${minOdds}-${maxOdds}`}
              onChange={(e) => {
                const [lo, hi] = e.target.value.split("-").map(Number);
                setMinOdds(lo);
                setMaxOdds(hi);
              }}
              className="w-full rounded-xl bg-white border border-[#cbd5e1] px-3 py-2 text-xs text-neutral-900 focus:outline-none focus:border-neutral-700"
            >
              {ODDS_PRESETS.map((preset) => (
                <option key={preset.label} value={`${preset.min}-${preset.max}`}>
                  {preset.label}
                </option>
              ))}
            </select>
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="number"
                step="0.05"
                min="1.01"
                value={minOdds}
                onChange={(e) => setMinOdds(Number(e.target.value) || 1.01)}
                placeholder="Min"
                className="rounded-xl bg-white border border-[#cbd5e1] px-2.5 py-1.5 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-700"
              />
              <input
                type="number"
                step="0.05"
                min="1.01"
                value={maxOdds}
                onChange={(e) => setMaxOdds(Number(e.target.value) || 100.0)}
                placeholder="Max"
                className="rounded-xl bg-white border border-[#cbd5e1] px-2.5 py-1.5 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-700"
              />
            </div>
          </div>

          <label className="flex items-center justify-between rounded-xl bg-amber-50 border border-amber-300 px-2 py-1 cursor-pointer hover:border-amber-400 transition">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-950">
              <IconFlame />
              Steam Only (≤ -2%)
            </span>
            <input
              type="checkbox"
              checked={steamOnly}
              onChange={(e) => setSteamOnly(e.target.checked)}
              className="accent-neutral-900 w-4 h-4"
            />
          </label>
        </aside>

        <section className="lg:col-span-6 w-full max-w-none space-y-3">
          {(activeTab === "LIVE_FEED" || activeTab === "IN_PLAY") && (
            <>
            {(activeTab === "IN_PLAY" || activeTab === "LIVE_FEED") && (() => {
              const resolvePredictionBadge = (edgePct: number, oddsVal: number) => {
                if (edgePct <= -5 || oddsVal < 1.25) {
                  return {
                    key: "AVOID" as const,
                    label: "Avoid",
                    cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
                  };
                }
                if (edgePct >= 8) {
                  return {
                    key: "STRONG" as const,
                    label: "Strong",
                    cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                  };
                }
                if (edgePct >= 2) {
                  return {
                    key: "VALUE" as const,
                    label: "Value",
                    cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
                  };
                }
                return {
                  key: "HOLD" as const,
                  label: "Hold",
                  cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
                };
              };

              const allLiveGames = liveTrackerItems.filter((item) => {
                if (
                  !matchesSelectedMarket(
                    selectedMarket,
                    (item.lf as { market_type?: string }).market_type,
                    item.lf.outcome_name,
                    item.lf.point
                  )
                ) {
                  return false;
                }
                if (selectedSide !== "ALL") {
                  const outLower = String(item.lf.outcome_name || "").toLowerCase();
                  if (selectedSide === "Over" && !outLower.includes("over")) return false;
                  if (selectedSide === "Under" && !outLower.includes("under")) return false;
                }
                if (liveTierFilter !== "ALL") {
                  const badge = resolvePredictionBadge(
                    Number(item.lf.edge_pct || 0),
                    Number(item.lf.curr_odds || 1.8)
                  );
                  if (badge.key !== liveTierFilter) return false;
                }
                return true;
              });

              const selectedSportGames =
                selectedSport === "ALL"
                  ? allLiveGames
                  : allLiveGames.filter((item) => {
                      const sp = resolveItemSport(
                        (item.lf as { sport?: string }).sport,
                        item.lf.league,
                        item.lf.home_team,
                        item.lf.away_team
                      );
                      return sp === selectedSport;
                    });

              const buildGameMarkets = (
                sp: SportFilter,
                matchId: string,
                baseLineKey: string,
                baseOdds: number,
                basePoint: number,
                baseEdge: number
              ) => {
                const sameMatchLines = allFeatures.filter((f) => f.match_id === matchId);
                const sportMarketDefs = (SPORT_MARKETS[sp] || SPORT_MARKETS.ALL).filter(
                  (m) => m.id !== "ALL"
                );

                return sportMarketDefs.map((mDef, mIdx) => {
                  const matchedFeature = sameMatchLines.find((f) =>
                    matchesSelectedMarket(
                      mDef.id,
                      (f as { market_type?: string }).market_type,
                      f.outcome_name,
                      f.point
                    )
                  );
                  const odds = matchedFeature
                    ? Number(matchedFeature.curr_odds)
                    : Number(Math.max(1.25, baseOdds + (mIdx - 1) * 0.14).toFixed(2));
                  const edge = matchedFeature
                    ? Number(matchedFeature.edge_pct)
                    : Number((baseEdge - mIdx * 1.6).toFixed(1));
                  const ptLabel = matchedFeature
                    ? `${matchedFeature.outcome_name} ${matchedFeature.point}`
                    : mDef.id.includes("TOTAL") ||
                      mDef.id.includes("RUNS") ||
                      mDef.id.includes("GAMES") ||
                      mDef.id.includes("POINTS")
                    ? `O/U ${basePoint || 2.5}`
                    : mDef.label;
                  const pred = resolvePredictionBadge(edge, odds);

                  return {
                    id: `${matchId}-${mDef.id}-${mIdx}`,
                    marketLabel: mDef.label,
                    detailLabel: ptLabel,
                    odds,
                    edge,
                    pred,
                    targetKey: matchedFeature?.key || baseLineKey,
                  };
                });
              };

              const renderGameRows = (gamesList: typeof allLiveGames) => (
                <div className="flex w-full flex-col divide-y divide-neutral-200/70 border-t border-neutral-200 dark:divide-neutral-800/80 dark:border-neutral-800">
                  {gamesList.slice(0, 40).map((item, idx) => {
                    const sp = resolveItemSport(
                      (item.lf as { sport?: string }).sport,
                      item.lf.league,
                      item.lf.home_team,
                      item.lf.away_team
                    );
                    const gameId = String(item.lf.match_id || item.lf.key || idx);
                    const isExpanded = activeRunningGameId === gameId;
                    const mTag = formatGameMarketTag(
                      (item.lf as { market_type?: string }).market_type,
                      item.lf.outcome_name,
                      item.lf.point
                    );
                    const mainPred = resolvePredictionBadge(
                      Number(item.lf.edge_pct || 0),
                      Number(item.lf.curr_odds || 1.8)
                    );
                    const gameMarkets = isExpanded
                      ? buildGameMarkets(
                          sp,
                          String(item.lf.match_id || gameId),
                          item.lf.key,
                          Number(item.lf.curr_odds || 1.85),
                          Number(item.lf.point || 2.5),
                          Number(item.lf.edge_pct || 3)
                        )
                      : [];

                    return (
                      <div key={gameId + "-" + idx} className="w-full py-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setActiveRunningGameId(isExpanded ? null : gameId);
                            setSelectedLineKey(item.lf.key);
                          }}
                          className="flex w-full items-center justify-between gap-3 py-1 text-left text-xs hover:bg-emerald-500/5 dark:hover:bg-emerald-500/10"
                        >
                          <div className="flex min-w-0 flex-1 items-center justify-start gap-2">
                            <SportBadgeIcon sport={sp} />
                            <span className="truncate font-semibold text-neutral-900 dark:text-neutral-100">
                              {item.lf.home_team} vs {item.lf.away_team}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="text-[11px] font-medium text-neutral-600 dark:text-neutral-300">
                              {mTag}
                            </span>
                            <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                              @{Number(item.lf.curr_odds).toFixed(2)}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${mainPred.cls}`}
                            >
                              {mainPred.label}
                            </span>
                          </div>
                        </button>

                        {isExpanded && (
                          <div className="mt-1.5 flex w-full flex-col divide-y divide-neutral-100 border-l-2 border-emerald-500/50 pl-4 dark:divide-neutral-800/60">
                            {gameMarkets.map((gm) => (
                              <button
                                key={gm.id}
                                type="button"
                                onClick={() => setSelectedLineKey(gm.targetKey)}
                                className="flex w-full items-center justify-between gap-2 py-1.5 text-left text-[11px] hover:bg-neutral-100/70 dark:hover:bg-neutral-800/40"
                              >
                                <div className="flex items-center justify-start gap-2">
                                  <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                                    {gm.marketLabel}
                                  </span>
                                  <span className="text-neutral-500">({gm.detailLabel})</span>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="font-bold text-neutral-900 dark:text-neutral-100">
                                    @{gm.odds.toFixed(2)}
                                  </span>
                                  <span
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${gm.pred.cls}`}
                                  >
                                    {gm.pred.label}
                                  </span>
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );

              return (
                <div className="mb-3 w-full max-w-none space-y-2">
                  {/* Row 1: Only Sport Selector Pills */}
                  <div className="flex w-full flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: "ALL", label: "ALL" },
                        { id: "FOOTBALL", label: "Football" },
                        { id: "CRICKET", label: "Cricket" },
                        { id: "TENNIS", label: "Tennis" },
                        { id: "BASKETBALL", label: "Basketball" },
                        { id: "TABLE_TENNIS", label: "Table Tennis" },
                        { id: "ICE_HOCKEY", label: "Ice Hockey" },
                      ] as { id: SportFilter; label: string }[]
                    ).map((opt) => {
                      const active = selectedSport === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setSelectedSport(opt.id);
                            setSelectedMarket("ALL");
                            setActiveRunningGameId(null);
                            setIsSelectedSportGamesCollapsed(false);
                            if (opt.id === "FOOTBALL") {
                              setSelectedPredictionFilter("ALL");
                              setLiveTierFilter("ALL");
                            }
                          }}
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap transition ${
                            active
                              ? "bg-emerald-600 text-white"
                              : "bg-neutral-100 text-neutral-700 hover:bg-neutral-200/80 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                          }`}
                        >
                          <SportBadgeIcon sport={opt.id} />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Row 2: In-Play Games Caption + Collapse/Expand Controls for Selected & All Games */}
                  <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-neutral-200 pt-2 dark:border-neutral-800">
                    <h3 className="text-sm font-bold tracking-tight text-neutral-900 dark:text-neutral-100">
                      In-Play Games ({selectedSportGames.length})
                    </h3>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedSport !== "ALL" && (
                        <button
                          type="button"
                          onClick={() => setIsSelectedSportGamesCollapsed((prev) => !prev)}
                          className="rounded-md border border-neutral-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
                        >
                          {isSelectedSportGamesCollapsed
                            ? `Expand ${selectedSport}`
                            : `Collapse ${selectedSport}`}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setIsAllGamesSectionCollapsed((prev) => !prev)}
                        className="rounded-md border border-neutral-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
                      >
                        {isAllGamesSectionCollapsed ? "Expand All Games" : "Collapse All Games"}
                      </button>
                    </div>
                  </div>

                  {/* Selected Sport Games List */}
                  {!isSelectedSportGamesCollapsed && renderGameRows(selectedSportGames)}

                  {/* All Games List when a specific sport is active */}
                  {selectedSport !== "ALL" && !isAllGamesSectionCollapsed && (
                    <div className="pt-2">
                      <div className="mb-1.5 flex w-full items-center justify-between">
                        <span className="text-xs font-bold text-neutral-700 dark:text-neutral-300">
                          All In-Play Games ({allLiveGames.length})
                        </span>
                      </div>
                      {renderGameRows(allLiveGames)}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="mb-4 rounded-2xl bg-white border border-[#cbd5e1] p-4 shadow-2xs space-y-3">
              <div className="flex items-center justify-between flex-nowrap gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500 animate-ping" />
                  <h2 className="text-sm font-extrabold text-neutral-900">
                    {activeTab === "IN_PLAY" ? "In-Play Live Matches" : "Live Feed Odds Tracker"} ({liveTrackerItems.length} lines)
                  </h2>
                </div>
          {(activeTab === "IN_PLAY" || activeTab === "LIVE_FEED") && (() => {
            const resolvePredictionBadge = (edgePct: number, oddsVal: number) => {
              if (edgePct <= -5 || oddsVal < 1.25) {
                return {
                  key: "AVOID" as const,
                  label: "Avoid",
                  cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
                };
              }
              if (edgePct >= 8) {
                return {
                  key: "STRONG" as const,
                  label: "Strong",
                  cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                };
              }
              if (edgePct >= 2) {
                return {
                  key: "VALUE" as const,
                  label: "Value",
                  cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
                };
              }
              return {
                key: "HOLD" as const,
                label: "Hold",
                cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
              };
            };

            const filteredLiveGames = liveTrackerItems.filter((item) => {
              const sp = resolveItemSport(
                (item.lf as { sport?: string }).sport,
                item.lf.league,
                item.lf.home_team,
                item.lf.away_team
              );
              if (selectedSport !== "ALL" && sp !== selectedSport) return false;
              if (
                !matchesSelectedMarket(
                  selectedMarket,
                  (item.lf as { market_type?: string }).market_type,
                  item.lf.outcome_name,
                  item.lf.point
                )
              ) {
                return false;
              }
              if (selectedSide !== "ALL") {
                const outLower = String(item.lf.outcome_name || "").toLowerCase();
                if (selectedSide === "Over" && !outLower.includes("over")) return false;
                if (selectedSide === "Under" && !outLower.includes("under")) return false;
              }
              if (liveTierFilter !== "ALL") {
                const badge = resolvePredictionBadge(
                  Number(item.lf.edge_pct || 0),
                  Number(item.lf.curr_odds || 1.8)
                );
                if (badge.key !== liveTierFilter) return false;
              }
              return true;
            });

            const fallbackScores =
              filteredLiveGames.length === 0 && liveTierFilter === "ALL"
                ? activeLiveScoresList.filter((sc) => {
                    const sp = resolveItemSport(
                      (sc as { sport?: string }).sport,
                      sc.leagueName,
                      sc.homeTeam,
                      sc.awayTeam
                    );
                    return selectedSport === "ALL" || sp === selectedSport;
                  })
                : [];

            const totalCount =
              filteredLiveGames.length > 0 ? filteredLiveGames.length : fallbackScores.length;

            const buildGameMarkets = (
              sp: SportFilter,
              matchId: string,
              baseLineKey: string,
              baseOdds: number,
              basePoint: number,
              baseEdge: number
            ) => {
              const sameMatchLines = allFeatures.filter((f) => f.match_id === matchId);
              const sportMarketDefs = (SPORT_MARKETS[sp] || SPORT_MARKETS.ALL).filter(
                (m) => m.id !== "ALL"
              );

              return sportMarketDefs.map((mDef, mIdx) => {
                const matchedFeature = sameMatchLines.find((f) =>
                  matchesSelectedMarket(
                    mDef.id,
                    (f as { market_type?: string }).market_type,
                    f.outcome_name,
                    f.point
                  )
                );
                const odds = matchedFeature
                  ? Number(matchedFeature.curr_odds)
                  : Number(Math.max(1.25, baseOdds + (mIdx - 1) * 0.14).toFixed(2));
                const edge = matchedFeature
                  ? Number(matchedFeature.edge_pct)
                  : Number((baseEdge - mIdx * 1.6).toFixed(1));
                const ptLabel = matchedFeature
                  ? `${matchedFeature.outcome_name} ${matchedFeature.point}`
                  : mDef.id.includes("TOTAL") ||
                    mDef.id.includes("RUNS") ||
                    mDef.id.includes("GAMES") ||
                    mDef.id.includes("POINTS")
                  ? `O/U ${basePoint || 2.5}`
                  : mDef.label;
                const pred = resolvePredictionBadge(edge, odds);

                return {
                  id: `${matchId}-${mDef.id}-${mIdx}`,
                  marketLabel: mDef.label,
                  detailLabel: ptLabel,
                  odds,
                  edge,
                  pred,
                  targetKey: matchedFeature?.key || baseLineKey,
                };
              });
            };

            return (
              <div className="mb-3 w-full">
                {/* Top Header Plane: All Games / Sport Selector + Divider + Left Quick Filters */}
                <div className="w-full pb-2">
                  <div className="mb-2 flex items-center justify-between gap-2 px-1">
                    <h3 className="text-sm font-bold tracking-tight text-neutral-900 dark:text-neutral-100">
                      {selectedSport === "ALL"
                        ? `All In-Live Games (${totalCount})`
                        : `${selectedSport} Live Games (${totalCount})`}
                    </h3>
                    <span className="text-[11px] font-medium text-neutral-500">
                      {activeTab === "IN_PLAY" ? "In-Play" : "Live Feed"}
                    </span>
                  </div>

                  <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
                    {(
                      [
                        { id: "ALL", label: "ALL" },
                        { id: "FOOTBALL", label: "Football" },
                        { id: "CRICKET", label: "Cricket" },
                        { id: "TENNIS", label: "Tennis" },
                        { id: "BASKETBALL", label: "Basketball" },
                        { id: "TABLE_TENNIS", label: "Table Tennis" },
                        { id: "ICE_HOCKEY", label: "Ice Hockey" },
                      ] as { id: SportFilter; label: string }[]
                    ).map((opt) => {
                      const active = selectedSport === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setSelectedSport(opt.id);
                            setSelectedMarket("ALL");
                            setActiveRunningGameId(null);
                            if (opt.id === "FOOTBALL") {
                              setSelectedPredictionFilter("ALL");
                              setLiveTierFilter("ALL");
                            }
                          }}
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap transition ${
                            active
                              ? "bg-emerald-600 text-white"
                              : "bg-neutral-100 text-neutral-700 hover:bg-neutral-200/80 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                          }`}
                        >
                          <SportBadgeIcon sport={opt.id} />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="w-full border-t border-neutral-200 dark:border-neutral-800" />

                  <div className="mt-2 flex flex-wrap items-center justify-start gap-1.5 px-1">
                    {(
                      [
                        { id: "ALL", label: "All" },
                        { id: "STRONG", label: "Strong" },
                        { id: "VALUE", label: "Value" },
                        { id: "HOLD", label: "Hold" },
                        { id: "AVOID", label: "Avoid" },
                      ] as const
                    ).map((tf) => {
                      const active = liveTierFilter === tf.id;
                      return (
                        <button
                          key={tf.id}
                          type="button"
                          onClick={() => setLiveTierFilter(tf.id)}
                          className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition ${
                            active
                              ? "bg-neutral-900 text-white dark:bg-emerald-600 dark:text-white"
                              : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200/80 dark:bg-neutral-800/80 dark:text-neutral-300"
                          }`}
                        >
                          {tf.label}
                        </button>
                      );
                    })}

                    <span className="mx-1 h-3.5 w-px bg-neutral-300 dark:bg-neutral-700" />

                    {(["ALL", "Over", "Under"] as const).map((sideOpt) => {
                      const active = selectedSide === sideOpt;
                      return (
                        <button
                          key={sideOpt}
                          type="button"
                          onClick={() => setSelectedSide(sideOpt)}
                          className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition ${
                            active
                              ? "bg-sky-600 text-white"
                              : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200/80 dark:bg-neutral-800/80 dark:text-neutral-300"
                          }`}
                        >
                          {sideOpt === "ALL" ? "O/U All" : sideOpt}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Games Start Here: Full Middle Width One-by-One Rows */}
                <div className="flex w-full flex-col divide-y divide-neutral-200/70 border-t border-neutral-200 dark:divide-neutral-800/80 dark:border-neutral-800">
                  {filteredLiveGames.slice(0, 40).map((item, idx) => {
                    const sp = resolveItemSport(
                      (item.lf as { sport?: string }).sport,
                      item.lf.league,
                      item.lf.home_team,
                      item.lf.away_team
                    );
                    const gameId = String(item.lf.match_id || item.lf.key || idx);
                    const isExpanded = activeRunningGameId === gameId;
                    const mTag = formatGameMarketTag(
                      (item.lf as { market_type?: string }).market_type,
                      item.lf.outcome_name,
                      item.lf.point
                    );
                    const mainPred = resolvePredictionBadge(
                      Number(item.lf.edge_pct || 0),
                      Number(item.lf.curr_odds || 1.8)
                    );
                    const gameMarkets = isExpanded
                      ? buildGameMarkets(
                          sp,
                          String(item.lf.match_id || gameId),
                          item.lf.key,
                          Number(item.lf.curr_odds || 1.85),
                          Number(item.lf.point || 2.5),
                          Number(item.lf.edge_pct || 3)
                        )
                      : [];

                    return (
                      <div key={gameId + "-" + idx} className="w-full py-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setActiveRunningGameId(isExpanded ? null : gameId);
                            setSelectedLineKey(item.lf.key);
                          }}
                          className="flex w-full items-center justify-between gap-2 px-1 py-1 text-left text-xs hover:bg-emerald-500/5 dark:hover:bg-emerald-500/10"
                        >
                          <div className="flex min-w-0 items-center justify-start gap-2">
                            <SportBadgeIcon sport={sp} />
                            <span className="truncate font-semibold text-neutral-900 dark:text-neutral-100">
                              {item.lf.home_team} vs {item.lf.away_team}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="text-[11px] font-medium text-neutral-600 dark:text-neutral-300">
                              {mTag}
                            </span>
                            <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                              @{Number(item.lf.curr_odds).toFixed(2)}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${mainPred.cls}`}
                            >
                              {mainPred.label}
                            </span>
                          </div>
                        </button>

                        {isExpanded && (
                          <div className="mt-1.5 flex w-full flex-col divide-y divide-neutral-100 border-l-2 border-emerald-500/50 pl-4 dark:divide-neutral-800/60">
                            {gameMarkets.map((gm) => (
                              <button
                                key={gm.id}
                                type="button"
                                onClick={() => setSelectedLineKey(gm.targetKey)}
                                className="flex w-full items-center justify-between gap-2 py-1.5 pr-1 text-left text-[11px] hover:bg-neutral-100/70 dark:hover:bg-neutral-800/40"
                              >
                                <div className="flex items-center justify-start gap-2">
                                  <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                                    {gm.marketLabel}
                                  </span>
                                  <span className="text-neutral-500">({gm.detailLabel})</span>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="font-bold text-neutral-900 dark:text-neutral-100">
                                    @{gm.odds.toFixed(2)}
                                  </span>
                                  <span
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${gm.pred.cls}`}
                                  >
                                    {gm.pred.label}
                                  </span>
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {fallbackScores.slice(0, 40).map((sc, idx) => {
                    const sp = resolveItemSport(
                      (sc as { sport?: string }).sport,
                      sc.leagueName,
                      sc.homeTeam,
                      sc.awayTeam
                    );
                    const scoreId = `${sc.homeTeam}-${sc.awayTeam}-${idx}`;
                    const isExpanded = activeRunningGameId === scoreId;
                    const gameMarkets = isExpanded
                      ? buildGameMarkets(sp, scoreId, "", 1.85, 2.5, 2.5)
                      : [];

                    return (
                      <div key={scoreId} className="w-full py-1.5">
                        <button
                          type="button"
                          onClick={() => setActiveRunningGameId(isExpanded ? null : scoreId)}
                          className="flex w-full items-center justify-between gap-2 px-1 py-1 text-left text-xs hover:bg-emerald-500/5 dark:hover:bg-emerald-500/10"
                        >
                          <div className="flex min-w-0 items-center justify-start gap-2">
                            <SportBadgeIcon sport={sp} />
                            <span className="truncate font-semibold text-neutral-900 dark:text-neutral-100">
                              {sc.homeTeam} vs {sc.awayTeam}
                            </span>
                          </div>
                          <span className="shrink-0 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                            LIVE
                          </span>
                        </button>

                        {isExpanded && (
                          <div className="mt-1.5 flex w-full flex-col divide-y divide-neutral-100 border-l-2 border-emerald-500/50 pl-4 dark:divide-neutral-800/60">
                            {gameMarkets.map((gm) => (
                              <div
                                key={gm.id}
                                className="flex w-full items-center justify-between gap-2 py-1.5 pr-1 text-[11px]"
                              >
                                <div className="flex items-center justify-start gap-2">
                                  <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                                    {gm.marketLabel}
                                  </span>
                                  <span className="text-neutral-500">({gm.detailLabel})</span>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="font-bold text-neutral-900 dark:text-neutral-100">
                                    @{gm.odds.toFixed(2)}
                                  </span>
                                  <span
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${gm.pred.cls}`}
                                  >
                                    {gm.pred.label}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] font-mono text-neutral-500 hidden sm:inline">
                    Strong &gt; Value &gt; Hold &gt; Avoid
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsLiveSectionCollapsed((prev) => !prev)}
                    className="rounded-lg border border-[#cbd5e1] bg-[#f8fafc] px-2 py-0.5 text-[11px] font-bold text-neutral-900 hover:bg-neutral-100 relative z-20 pointer-events-auto cursor-pointer"
                  >
                    {isLiveSectionCollapsed ? "Expand" : "Collapse"}
                  </button>
                </div>
              </div>

              {!isLiveSectionCollapsed && (
                <>

{activeTab === "IN_PLAY" && (
                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  {(
                    [
                      { id: "ALL", label: "All" },
                      { id: "STRONG_OVER", label: "Strong Over" },
                      { id: "STRONG_UNDER", label: "Strong Under" },
                      { id: "VALUE_OVER", label: "Value Over" },
                      { id: "VALUE_UNDER", label: "Value Under" },
                      { id: "HOLD", label: "Hold" },
                      { id: "AVOID", label: "Avoid" },
                    ] as const
                  ).map((opt) => {
                    const isDark = themeMode === "dark";
                    const isActive = selectedPredictionFilter === opt.id;
                    const pillTone =
                      opt.id === "STRONG_OVER" || opt.id === "STRONG_UNDER"
                        ? isActive
                          ? isDark
                            ? "bg-emerald-500 text-neutral-950 border-emerald-300 shadow-2xs"
                            : "bg-emerald-700 text-white border-emerald-800 shadow-2xs"
                          : isDark
                          ? "bg-emerald-950/75 text-emerald-200 border-emerald-600/80 hover:bg-emerald-900/80"
                          : "bg-emerald-100 text-emerald-950 border-emerald-400 hover:bg-emerald-200"
                        : opt.id === "VALUE_OVER" || opt.id === "VALUE_UNDER"
                        ? isActive
                          ? isDark
                            ? "bg-orange-400 text-neutral-950 border-orange-200 shadow-2xs"
                            : "bg-orange-600 text-white border-orange-700 shadow-2xs"
                          : isDark
                          ? "bg-orange-950/75 text-orange-200 border-orange-600/80 hover:bg-orange-900/80"
                          : "bg-orange-100 text-orange-950 border-orange-400 hover:bg-orange-200"
                        : opt.id === "HOLD"
                        ? isActive
                          ? isDark
                            ? "bg-sky-400 text-neutral-950 border-sky-200 shadow-2xs"
                            : "bg-sky-700 text-white border-sky-800 shadow-2xs"
                          : isDark
                          ? "bg-sky-950/75 text-sky-200 border-sky-600/80 hover:bg-sky-900/80"
                          : "bg-sky-100 text-sky-950 border-sky-400 hover:bg-sky-200"
                        : opt.id === "AVOID"
                        ? isActive
                          ? isDark
                            ? "bg-rose-500 text-white border-rose-300 shadow-2xs"
                            : "bg-rose-700 text-white border-rose-800 shadow-2xs"
                          : isDark
                          ? "bg-rose-950/75 text-rose-200 border-rose-600/80 hover:bg-rose-900/80"
                          : "bg-rose-100 text-rose-950 border-rose-400 hover:bg-rose-200"
                        : isActive
                        ? isDark
                          ? "bg-amber-400 text-neutral-950 border-amber-300 shadow-2xs"
                          : "bg-neutral-900 text-white border-neutral-950 shadow-2xs"
                        : isDark
                        ? "bg-neutral-900 text-neutral-100 border-neutral-600 hover:bg-neutral-800"
                        : "bg-white text-neutral-900 border-neutral-400 hover:bg-neutral-100";

                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setSelectedPredictionFilter(opt.id)}
                        className={`rounded-lg py-1 px-2.5 text-[11px] font-bold border transition whitespace-nowrap ${pillTone}`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {liveTrackerItems.length === 0 ? (
                <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-3 text-xs text-neutral-600">
                  No live in-play lines match the selected prediction filter yet.
                </div>
              ) : (
                <div className="space-y-4">
                  {SPORT_OPTIONS.filter((sp) => sp.id !== "ALL" && (selectedSport === "ALL" || selectedSport === sp.id)).map((sp) => {
                    const sportItems = liveTrackerItems.filter(
                      ({ lf }) =>
                        resolveItemSport(
                          (lf as { sport?: string }).sport,
                          lf.league,
                          lf.home_team,
                          lf.away_team
                        ) === sp.id
                    );
                    if (sportItems.length === 0) return null;

                    return (
                      <div key={sp.id} className="space-y-2">
                        <div className="flex items-center justify-between border-b border-[#e2e8f0] pb-1.5">
                          <h3 className="text-xs font-extrabold uppercase tracking-wider text-neutral-800">
                            {sp.label}
                          </h3>
                          <span className="text-[11px] font-mono font-semibold text-neutral-600 tabular-nums">
                            {sportItems.length} {sportItems.length === 1 ? "line" : "lines"}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                          {sportItems.slice(0, 24).map(({ lf, tier }) => {
                            const mTypeUpper = String((lf as { market_type?: string }).market_type || "TOTAL_GOALS").toUpperCase();
                            const isTotalsMarket = mTypeUpper === "TOTAL_GOALS" || mTypeUpper === "TOTALS" || mTypeUpper === "TOTAL_POINTS" || mTypeUpper === "TOTAL_GAMES" || mTypeUpper === "1H_TOTALS";
                            const isOverRow = lf.outcome_name === "Over";
                            const oppositeFair =
                              typeof lf.fair_odds === "number" && lf.fair_odds > 1.01
                                ? 1 / (1 - 1 / lf.fair_odds)
                                : null;
                            const pairedOdds =
                              oppositeFair && Number.isFinite(oppositeFair) && oppositeFair > 1.01
                                ? `~${oppositeFair.toFixed(2)}`
                                : "-";
                            const overOddsText = isOverRow
                              ? `O ${lf.point} @ ${lf.curr_odds.toFixed(2)}`
                              : `O ${lf.point} @ ${pairedOdds}`;
                            const underOddsText = !isOverRow
                              ? `U ${lf.point} @ ${lf.curr_odds.toFixed(2)}`
                              : `U ${lf.point} @ ${pairedOdds}`;

                            const isDarkCard = themeMode === "dark";
                            const cardToneClass =
                              tier.bucket === "STRONG"
                                ? isDarkCard
                                  ? "border-emerald-600/80 bg-emerald-950/45 text-neutral-100"
                                  : "border-emerald-300 bg-emerald-50/90 text-neutral-900"
                                : tier.bucket === "VALUE"
                                ? isDarkCard
                                  ? "border-orange-600/80 bg-orange-950/40 text-neutral-100"
                                  : "border-orange-300 bg-orange-50/90 text-neutral-900"
                                : tier.bucket === "AVOID"
                                ? isDarkCard
                                  ? "border-rose-600/80 bg-rose-950/40 text-neutral-100"
                                  : "border-rose-300 bg-rose-50/90 text-neutral-900"
                                : isDarkCard
                                ? "border-sky-600/80 bg-sky-950/40 text-neutral-100"
                                : "border-sky-300 bg-sky-50/90 text-neutral-900";

                            const badgeClass =
                              tier.bucket === "STRONG"
                                ? isDarkCard
                                  ? "px-2 py-0.5 rounded bg-emerald-400 text-neutral-950 font-bold text-[10px]"
                                  : "px-2 py-0.5 rounded bg-emerald-600 text-white font-bold text-[10px]"
                                : tier.bucket === "VALUE"
                                ? isDarkCard
                                  ? "px-2 py-0.5 rounded bg-orange-400 text-neutral-950 font-bold text-[10px]"
                                  : "px-2 py-0.5 rounded bg-orange-200 text-orange-950 font-bold text-[10px]"
                                : tier.bucket === "AVOID"
                                ? isDarkCard
                                  ? "px-2 py-0.5 rounded bg-rose-400 text-neutral-950 font-bold text-[10px]"
                                  : "px-2 py-0.5 rounded bg-rose-200 text-rose-950 font-bold text-[10px]"
                                : isDarkCard
                                ? "px-2 py-0.5 rounded bg-sky-400 text-neutral-950 font-bold text-[10px]"
                                : "px-2 py-0.5 rounded bg-sky-200 text-sky-950 font-bold text-[10px]";

                            return (
                              <div
                                key={lf.key}
                                className={`rounded-xl border p-3 space-y-2 ${cardToneClass}`}
                              >
                                <div className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className={`font-bold leading-snug ${themeMode === "dark" ? "text-neutral-100" : "text-neutral-800"}`}>
                                    {lf.league}
                                  </span>
                                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 font-mono font-bold shrink-0">
                                    <span className="h-2 w-2 rounded-full bg-emerald-500 animate-ping" />
                                    <span>
                                      {lf.match_minute}&apos; ? {lf.score_label}
                                    </span>
                                  </span>
                                </div>

                                <div className="space-y-1 pt-1 border-t border-[#e2e8f0] text-xs">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className={`font-extrabold leading-snug ${themeMode === "dark" ? "text-white" : "text-neutral-900"}`}>
                                      {lf.home_team}
                                    </span>
                                    <span
                                      className={`font-mono shrink-0 ${
                                        isOverRow
                                          ? (themeMode === "dark" ? "font-extrabold text-emerald-300" : "font-extrabold text-emerald-800")
                                          : (themeMode === "dark" ? "font-semibold text-neutral-300" : "font-semibold text-neutral-600")
                                      }`}
                                    >
                                      {overOddsText}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between gap-2">
                                    <span className={`font-extrabold leading-snug ${themeMode === "dark" ? "text-white" : "text-neutral-900"}`}>
                                      {lf.away_team}
                                    </span>
                                    <span
                                      className={`font-mono shrink-0 ${
                                        !isOverRow
                                          ? (themeMode === "dark" ? "font-extrabold text-emerald-300" : "font-extrabold text-emerald-800")
                                          : (themeMode === "dark" ? "font-semibold text-neutral-300" : "font-semibold text-neutral-600")
                                      }`}
                                    >
                                      {underOddsText}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#e2e8f0] text-[11px] font-mono">
                                  <div className="space-y-0.5">
                                    <div className={`font-semibold ${themeMode === "dark" ? "text-neutral-200" : "text-neutral-700"}`}>
                                      Win {lf.live_model_win_pct}%
                                    </div>
                                    <div
                                      className={
                                        lf.edge_pct > 0
                                          ? "font-bold text-emerald-700"
                                          : "font-semibold text-neutral-500"
                                      }
                                    >
                                      Edge {lf.edge_pct > 0 ? `+${lf.edge_pct}%` : `${lf.edge_pct}%`}
                                    </div>
                                  </div>
                                  <div className="text-right">
                                    <span className={badgeClass}>{tier.label}</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
                </>
              )}
            </div>

            {!isLiveSectionCollapsed && (
            <div className="rounded-2xl bg-white border border-[#cbd5e1] p-4 shadow-2xs space-y-3">
              {activeLiveScoresList.length === 0 ? (
                <div className="text-xs text-neutral-600 py-2">
                  No live scorelines reported right now. Matching Dafabet live-window lines appear above.
                </div>
              ) : (
                <div className="space-y-3.5">
                  {SPORT_OPTIONS.filter((sp) => sp.id !== "ALL" && (selectedSport === "ALL" || selectedSport === sp.id)).map((sp) => {
                    const sportScores = activeLiveScoresList.filter(
                      (sc) => detectSport((sc as { sport?: string }).sport, sc.leagueName) === sp.id
                    );
                    if (sportScores.length === 0) return null;

                    return (
                      <div key={sp.id} className="space-y-1.5">
                        <div className="flex items-center justify-between border-b border-[#e2e8f0] pb-1">
                          <span className="text-[11px] font-extrabold uppercase tracking-wider text-neutral-800">
                            {sp.label} Live Scorelines
                          </span>
                          <span className="text-[10px] font-mono font-semibold text-neutral-500 tabular-nums">
                            {sportScores.length} {sportScores.length === 1 ? "match" : "matches"}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          {sportScores.map((sc) => (
                            <div
                              key={sc.id}
                              className="rounded-xl bg-white border border-[#cbd5e1] px-3 py-2 flex items-center justify-between gap-1.5"
                            >
                              <div className="min-w-0">
                                <div className="text-[10px] font-mono uppercase text-neutral-500 truncate">
                                  {sc.leagueName || sp.label}
                                </div>
                                <div className="text-xs font-bold text-neutral-900 truncate">
                                  {sc.homeTeam} vs {sc.awayTeam}
                                </div>
                              </div>
                              <div className="text-right shrink-0 font-mono tabular-nums">
                                <div className="text-xs font-extrabold text-rose-700">
                                  {sc.homeScore} - {sc.awayScore}
                                </div>
                                <div className="text-[10px] text-neutral-600">
                                  {sc.statusDetail || "LIVE"}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            )}
            </>
          )}

{/* 6H, 12H & 24H Pre-Match Pattern Selections & Accumulators */}

{activeTab === "MARKETS" && (
  <div className="space-y-3">
    <div className="rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-4 space-y-3 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-extrabold uppercase tracking-wider text-emerald-800">
                  6H / 12H / 24H Pattern Selections ({patternAlerts.length})
                </span>
                <span className="text-[11px] font-mono bg-emerald-100 text-emerald-900 border border-emerald-300 px-2 py-0.5 rounded-full">
                  Edge &gt; 0 ? Odds 1.45?2.40 ? Result-Matched
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "ALL", label: "All" },
                    { id: "HIGH_WIN", label: "? 60% Win" },
                    { id: "OVER", label: "Over" },
                    { id: "UNDER", label: "Under" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setHorizonFilter(f.id)}
                    className={`px-2 py-1 rounded-lg text-[11px] font-mono font-bold border transition ${
                      horizonFilter === f.id
                        ? "bg-neutral-900 text-white border-neutral-900"
                        : "bg-white text-neutral-800 border-[#cbd5e1] hover:bg-neutral-100"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
                <label htmlFor="pattern-stake-inr" className="text-[11px] font-semibold text-neutral-700 ml-1">
                  Stake (?)
                </label>
                <input
                  id="pattern-stake-inr"
                  type="number"
                  min={10}
                  step={50}
                  value={patternStakeInr}
                  onChange={(e) => setPatternStakeInr(Math.max(10, Number(e.target.value) || 500))}
                  className="w-20 rounded-lg bg-white border border-[#cbd5e1] px-2 py-1 text-right font-mono text-xs text-neutral-900"
                />
                <button
                  type="button"
                  onClick={() => setIsPatternPanelCollapsed((prev) => !prev)}
                  className="rounded-lg border border-[#cbd5e1] bg-white px-2 py-1 text-[11px] font-bold text-neutral-900 hover:bg-neutral-100"
                >
                  {isPatternPanelCollapsed ? "Expand" : "Collapse"}
                </button>
                {typeof window !== "undefined" &&
                  "Notification" in window &&
                  Notification.permission !== "granted" && (
                    <button
                      type="button"
                      onClick={() => void Notification.requestPermission()}
                      className="px-2 py-1 rounded-lg text-[11px] font-bold bg-amber-100 text-amber-950 border border-amber-300"
                    >
                      Alerts
                    </button>
                  )}
              </div>
            </div>

            {!isPatternPanelCollapsed && (() => {
  const activeSportPatternAlerts = patternAlerts.filter((item: any) => selectedSport === "ALL" || String(item?.sport ?? item?.sport_code ?? "FOOTBALL").toUpperCase() === selectedSport.toUpperCase());
              const qualityPool = activeSportPatternAlerts
                .filter((a) => {
                  const totalSettled = (a.wins ?? 0) + (a.losses ?? 0);
                  const passesQuality =
                    a.edgePct > 0 &&
                    a.odds >= 1.45 &&
                    a.odds <= 2.4 &&
                    (totalSettled >= 4 || a.winRatioPct >= 62);
                  if (!passesQuality) return false;
                  if (horizonFilter === "HIGH_WIN") return a.winRatioPct >= 60;
                  if (horizonFilter === "OVER") return String(a.outcome_name).toLowerCase().includes("over");
                  if (horizonFilter === "UNDER") return String(a.outcome_name).toLowerCase().includes("under");
                  return true;
                })
                .sort((a, b) => b.edgePct - a.edgePct || b.winRatioPct - a.winRatioPct);

              const picks6h = qualityPool.filter((a) => a.hoursToKickoff <= 6);
              const picks12h = qualityPool.filter((a) => a.hoursToKickoff > 6 && a.hoursToKickoff <= 12);
              const picks24h = qualityPool.filter((a) => a.hoursToKickoff > 12 && a.hoursToKickoff <= 24);

              const acca6h = buildPatternAccumulatorLegs(picks6h, 4, 8);
              const acca12h = buildPatternAccumulatorLegs(picks12h, 4, 8);
              const acca24h = buildPatternAccumulatorLegs(picks24h, 4, 8);

              const renderWindowCard = (
                label: string,
                subtitle: string,
                items: typeof qualityPool,
                acca: typeof acca12h
              ) => (
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-3 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-neutral-100 pb-2">
                    <div>
                      <div className="text-xs font-extrabold text-neutral-900">{label}</div>
                      <div className="text-[11px] font-mono text-neutral-600">
                        {subtitle} ? {items.length} filtered pick{items.length === 1 ? "" : "s"}
                      </div>
                    </div>
                    <div className="text-right font-mono">
                      <div className="text-xs font-bold text-emerald-800">
                        Acca: {acca.combinedOdds > 0 ? `${acca.combinedOdds.toFixed(2)}x` : "?"}
                      </div>
                      <div className="text-[11px] text-neutral-700">
                        Est. ?{Math.round(patternStakeInr * acca.combinedOdds).toLocaleString("en-IN")} ({acca.jointWinRatioPct}%)
                      </div>
                    </div>
                  </div>

                  {items.length === 0 ? (
                    <div className="text-xs text-neutral-500">
                      No high-edge qualifying signals in {label} under current filter.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {items.slice(0, 4).map((sig) => {
                        const stakeFactor = Math.min(1.5, Math.max(0.5, 0.5 + sig.edgePct / 20));
                        const suggestedStake = Math.max(10, Math.round((patternStakeInr * stakeFactor) / 10) * 10);
                        const evPct = Math.round(((sig.winRatioPct / 100) * sig.odds - 1) * 1000) / 10;
                        const pickId = `${label}-${sig.alertId}`;
                        const copyText = `${sig.home_team} vs ${sig.away_team} | ${sig.outcome_name} ${sig.point} @ ${sig.odds.toFixed(2)} | Stake ?${suggestedStake} | Win ${sig.winRatioPct}% | Edge +${sig.edgePct}%`;

                        return (
                          <div
                            key={pickId}
                            className="flex items-center justify-between gap-1.5 rounded-lg bg-[#f8fafc] border border-neutral-200 px-2.5 py-1.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-bold text-neutral-900 truncate">
                                {sig.home_team} vs {sig.away_team}
                              </div>
                              <div className="font-mono text-[11px] text-neutral-700">
                                {sig.outcome_name} {sig.point} @ {sig.odds.toFixed(2)} ? {sig.hoursToKickoff}h ? Stake ?{suggestedStake}
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <div className="text-right font-mono">
                                <div className="text-[11px] font-extrabold text-emerald-800">
                                  {sig.winRatioPct}% Win
                                </div>
                                <div className="flex flex-col md:flex-row gap-3 items-start">
  <div className="w-full md:w-44 shrink-0 rounded-xl bg-white border border-[#cbd5e1] p-2 space-y-1">
    <div className="px-2 py-1 text-[10px] font-extrabold uppercase tracking-wider text-neutral-500">
      Games / Sports
    </div>
    {(
      [
        { id: "ALL", label: "All Sports" },
        { id: "FOOTBALL", label: "Football" },
        { id: "CRICKET", label: "Cricket" },
        { id: "TENNIS", label: "Tennis" },
        { id: "BASKETBALL", label: "Basketball" },
        { id: "TABLE_TENNIS", label: "Table Tennis" },
        { id: "ICE_HOCKEY", label: "Ice Hockey" },
      ] as Array<{ id: SportFilter; label: string }>
    ).map((game) => {
      const isGameActive = selectedSport === game.id;
      const gameCount =
        typeof sportMatchCounts !== "undefined"
          ? (sportMatchCounts[game.id] ?? 0)
          : 0;
      return (
        <button
          key={game.id}
          type="button"
          onClick={() => {
            setSelectedSport(game.id);
            setSelectedMarket("ALL");
          }}
          className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-between transition cursor-pointer ${
            isGameActive
              ? "bg-neutral-900 text-white font-bold"
              : "text-neutral-800 hover:bg-[#eef2f6]"
          }`}
        >
          <span className="truncate">{game.label}</span>
          <span
            className={`text-[10px] font-mono tabular-nums ${
              isGameActive ? "text-emerald-300" : "text-neutral-500"
            }`}
          >
            {gameCount}
          </span>
        </button>
      );
    })}
  </div>
  <div className="flex-1 min-w-0 w-full">
<div className="text-[10px] text-neutral-600">
                                  {sig.wins}W-{sig.losses}L (+{sig.edgePct}% ? EV {evPct >= 0 ? `+${evPct}%` : `${evPct}%`})
                                </div>
  </div>
</div>
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(copyText);
                                  setCopiedPickId(pickId);
                                  setTimeout(() => setCopiedPickId((curr) => (curr === pickId ? null : curr)), 1500);
                                }}
                                className="rounded border border-[#cbd5e1] bg-white px-1.5 py-1 text-[10px] font-mono font-bold text-neutral-800 hover:bg-neutral-100"
                              >
                                {copiedPickId === pickId ? "Copied" : "Copy"}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );

              return (
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                  {renderWindowCard("6 Hours Selection", "? 6h Kickoff", picks6h, acca6h)}
                  {renderWindowCard("12 Hours Selection", "6h?12h Kickoff", picks12h, acca12h)}
                  {renderWindowCard("24 Hours Selection", "12h?24h Kickoff", picks24h, acca24h)}
                </div>
              );
            })()}
          </div>
    <div className="flex items-center justify-between rounded-xl bg-[#f8fafc] border border-[#cbd5e1] px-4 py-2.5 text-xs flex-nowrap gap-1.5 shadow-2xs">
            <div className="flex items-center gap-2.5 flex-wrap font-mono tabular-nums">
              <span className="text-neutral-950 font-bold">
                {totalMatchCount} Matches
              </span>
              <span className="text-neutral-600 ml-2">
                ({leagueGroups.length} Leagues)
                {String(activeTab) === "RESULTS" ? " • Finished Results" : ""}
                {String(activeTab) === "LIVE_FEED" ? " • Live Feed" : ""}
                {windowFilter !== "ALL" ? ` • ${windowFilter}` : ""}
                {selectedDate ? ` • ${selectedDate}` : ""}
                {searchQuery ? ` • "${searchQuery}"` : ""}
              </span>
            </div>
            <div className="flex items-center gap-3.5 flex-nowrap flex items-center gap-3 flex-wrap" style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as BoardSortMode)}
                aria-label="Sort matches"
                className="rounded-lg bg-white border border-[#cbd5e1] px-2.5 py-1 text-[11px] font-mono text-neutral-900 focus:outline-none focus:border-neutral-700"
              >
                <option value="EDGE_DESC">Sort: Edge ↓</option>
                <option value="STEAM_ASC">Sort: Steam ↑</option>
                <option value="KICKOFF_ASC">Sort: Kickoff</option>
              </select>

              {leagueGroups.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const anyOpen = leagueGroups.some(
                      (g) => Boolean(expandedLeagues[g.league])
                    );
                    const nextState: Record<string, boolean> = {};
                    for (const g of leagueGroups) nextState[g.league] = !anyOpen;
                    setExpandedLeagues(nextState);
                  }}
                  className="text-xs font-semibold text-neutral-900 hover:underline"
                >
                  {leagueGroups.some((g) => Boolean(expandedLeagues[g.league])) ? "Collapse All"
                    : "Expand All"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsMiddleBoardCollapsed((prev) => !prev)}
                className="text-xs font-semibold text-neutral-900 hover:underline"
              >
                {isMiddleBoardCollapsed ? "Show Board" : "Hide Board"}
              </button>
              {(selectedDate || searchQuery || windowFilter !== "ALL") && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedDate("");
                    setSearchQuery("");
                    setWindowFilter("ALL");
                  }}
                  className="text-xs font-semibold text-rose-700 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
  </div>
)}

{!isMiddleBoardCollapsed && (
          <>
                    {leagueGroups.length === 0 ? (
            activeTab !== "LIVE_FEED" && activeTab !== "IN_PLAY" ? (
            <div className="rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-8 text-center text-xs text-neutral-600">
              No matching Dafabet Over/Under matches found for the active tab, window, date, or filters.
            </div>
            ) : null
          ) : (
            <div className="space-y-2.5">
              {leagueGroups.filter((group) => {
  if (selectedSport === "ALL") return true;
  if (detectSport(undefined, group.league) === selectedSport) return true;
  return group.matches.some((m) => {
    const mSport = detectSport(
      (m as { sport?: string }).sport,
      m.live_score?.leagueName || m.league || group.league
    );
    if (mSport === selectedSport) return true;
    return Array.isArray(m.lines) && m.lines.some(
      (ln: { sport?: string; league?: string }) =>
        detectSport(ln.sport, ln.league || m.league || group.league) === selectedSport
    );
  });
}).map((group) => {
                const isLeagueOpen = Boolean(expandedLeagues[group.league]);

                return (
                  <div
                    key={group.league}
                    className="rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] overflow-hidden shadow-2xs"
                  >
                    <button
                      type="button"
                      onClick={() => toggleLeagueExpand(group.league)}
                      className="w-full px-4 py-3 bg-[#eef2f6] hover:bg-[#e2e8f0] flex items-center justify-between text-left transition"
                    >
                      <div className="flex items-center gap-1.5.5">
                        <span className="h-2 w-2 rounded-full bg-neutral-700" />
                        <span className="text-xs font-bold text-neutral-950 tracking-wide">
                          {group.league}
                        </span>
                        <span className="text-[11px] font-mono text-neutral-700 bg-white px-2.5 py-0.5 rounded-full border border-[#cbd5e1] tabular-nums">
                          {group.matches.length}{" "}
                          {group.matches.length === 1 ? "match" : "matches"}
                        </span>
                      </div>
                      <IconChevron open={isLeagueOpen} />
                    </button>

                    {isLeagueOpen && (
                      <div className="p-3 space-y-2.5 border-t border-[#e2e8f0]">
                        {group.matches.map((match) => {
                          const isMoreOpen = Boolean(expandedMatchIds[match.match_id]);
                          const primaryLines = match.lines.slice(0, 2);
                          const extraLines = match.lines.slice(2);

                          const liveScoreBadge =
                            match.live_score && !match.final_score_label ? `${match.live_score.homeScore} - ${match.live_score.awayScore}${
                                  match.live_score.statusDetail ? ` ? ${match.live_score.statusDetail}`
                                    : ""
                                }`
                              : null;

                          return (
                            <div
                              key={match.match_id}
                              className="rounded-xl bg-white border border-[#cbd5e1] p-3.5 hover:border-neutral-500 transition"
                            >
                              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                                <div className="space-y-1 min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-nowrap">
                                    {(match.is_live_window || match.live_score?.isLive) &&
                                      !match.final_score_label && (
                                        <span className="inline-block text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-300">
                                          LIVE
                                        </span>
                                      )}
                                    {liveScoreBadge && (
                                      <span className="inline-block text-[11px] font-mono font-bold px-2.5 py-0.5 rounded-full bg-[#f1f5f9] text-neutral-900 border border-[#cbd5e1] tabular-nums">
                                        Score: {liveScoreBadge}
                                      </span>
                                    )}
                                    {match.final_score_label && (
                                      <span className="inline-block text-[10px] font-mono font-bold px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-300 tabular-nums">
                                        FT: {match.final_score_label}
                                      </span>
                                    )}
                                  </div>

                                  <div className="text-sm font-bold text-neutral-950">
                                    {match.home_team}
                                  </div>
                                  <div className="text-sm font-bold text-neutral-950">
                                    {match.away_team}
                                  </div>

                                  <div className="flex items-center gap-3 pt-0.5 text-[11px] text-neutral-600 flex-nowrap">
                                    <span className="font-mono">
                                      {new Date(match.commence_time).toLocaleString()}
                                    </span>
                                    {extraLines.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => toggleMatchMore(match.match_id)}
                                        className="inline-flex items-center gap-1 font-bold text-neutral-900 hover:underline"
                                      >
                                        <span>
                                          {isMoreOpen ? "Less"
                                            : `More (+${extraLines.length})`}
                                        </span>
                                        <IconChevron open={isMoreOpen} />
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 xl:w-[360px] shrink-0">
                                  {primaryLines.map((line, idx) =>
                                    renderLineButton(
                                      line,
                                      activeLine?.key,
                                      setSelectedLineKey,
                                      `${match.match_id}-p-${idx}-${line.key}`
                                    )
                                  )}
                                </div>
                              </div>

                              {isMoreOpen && extraLines.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-[#e2e8f0] grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                  {extraLines.map((line, idx) =>
                                    renderLineButton(
                                      line,
                                      activeLine?.key,
                                      setSelectedLineKey,
                                      `${match.match_id}-e-${idx}-${line.key}`
                                    )
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          </>
          )}
        </section>

        <aside className="lg:col-span-3 rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-4 space-y-4 h-fit shadow-2xs">
          <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-neutral-950 border-b border-[#e2e8f0] pb-2.5">
            <IconTrending />
            Prediction & Drift Slip
          </div>

          {!activeLine ? (
            <div className="text-xs text-neutral-600">Select a line to inspect.</div>
          ) : (
            <>
              <div className="rounded-xl bg-white border border-[#cbd5e1] p-3.5">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="text-xs font-bold text-neutral-950">
                    {activeLine.home_team} vs {activeLine.away_team}
                  </div>
                  <span
                    className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-full ${
                      activeLine.grade_status === "WON" ? "bg-emerald-50 text-emerald-800 border border-emerald-300"
                        : activeLine.grade_status === "LOST" ? "bg-rose-50 text-rose-800 border border-rose-300"
                        : activeLine.grade_status === "PUSH" ? "bg-amber-50 text-amber-800 border border-amber-300"
                        : "bg-[#f1f5f9] text-neutral-800 border border-[#cbd5e1]"
                    }`}
                  >
                    {activeLine.grade_status}
                  </span>
                </div>
                <div
                  className={`text-xs font-mono font-bold mt-1.5 tabular-nums ${
                    activeLine.grade_status === "WON" ? "text-emerald-700"
                      : activeLine.grade_status === "LOST" ? "text-rose-700"
                      : activeLine.float_move_pct < 0 ? "text-emerald-700"
                      : "text-neutral-950"
                  }`}
                >
                  {activeLine.outcome_name} {activeLine.point.toFixed(2)} @{" "}
                  {shownOddsForSlip(activeLine).toFixed(2)}
                </div>
                <div className="text-[11px] font-mono text-neutral-600 mt-1 tabular-nums">
                  Open {activeLine.open_odds.toFixed(2)} • Range {activeLine.min_odds.toFixed(2)} –{" "}
                  {activeLine.max_odds.toFixed(2)} ({activeLine.snapshots}t)
                </div>
                <div className="mt-2 pt-2 border-t border-[#e2e8f0]">
                  <OddsSparkline values={activeLine.odds_history} />
                </div>
                {activeLiveMatch && !activeLine.final_score_label && (
                  <div className="text-[11px] font-mono font-bold text-rose-700 mt-1 tabular-nums">
                    Live Score: {activeLiveMatch.homeScore} - {activeLiveMatch.awayScore}
                    {activeLiveMatch.statusDetail ? ` (${activeLiveMatch.statusDetail})` : ""}
                  </div>
                )}
                {activeLine.winning_odds && (
                  <div className="text-[11px] font-mono font-bold text-emerald-700 mt-1">
                    Settled Odds: {activeLine.winning_odds.toFixed(2)}
                  </div>
                )}
                {activeLine.final_score_label && (
                  <div className="text-[11px] font-mono text-neutral-800 mt-0.5">
                    FT Result: {activeLine.final_score_label}
                  </div>
                )}
              </div>

              <LineAnatomyBar line={activeLine} />

              <div className="grid grid-cols-2 gap-1.5 text-xs font-mono tabular-nums">
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-600">Pred. Win Prob.</div>
                  <div className="font-bold text-emerald-700 mt-0.5">
                    {activeLine.model_win_pct.toFixed(1)}% ({activeLine.signal_label})
                  </div>
                </div>
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-600">Fair Odds / Edge</div>
                  <div
                    className={`font-bold mt-0.5 ${
                      activeLine.edge_pct >= 0 ? "text-emerald-700" : "text-amber-700"
                    }`}
                  >
                    {activeLine.fair_odds.toFixed(2)} /{" "}
                    {activeLine.edge_pct > 0 ? "+" : ""}
                    {activeLine.edge_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-600">No-Vig / CLV</div>
                  <div className="font-bold text-neutral-900 mt-0.5">
                    {activeLine.no_vig_pct.toFixed(1)}% /{" "}
                    {activeLine.clv_pct > 0 ? "+" : ""}
                    {activeLine.clv_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-600">Margin / Hist.</div>
                  <div className="font-bold text-neutral-900 mt-0.5">
                    {activeLine.margin_pct.toFixed(1)}% /{" "}
                    {activeLine.empirical_win_pct !== null ? `${activeLine.empirical_win_pct.toFixed(1)}%`
                      : "N/A"}
                  </div>
                </div>
              </div>

              <div className="rounded-xl bg-white border border-[#cbd5e1] p-3 space-y-2.5">
                <label className="block text-[11px] font-semibold text-neutral-800">
                  Simulated Stake (₹)
                </label>
                <input
                  type="number"
                  min={10}
                  step={100}
                  value={stakeAmount}
                  onChange={(e) => setStakeAmount(Math.max(0, Number(e.target.value)))}
                  className="w-full rounded-xl bg-[#f8fafc] border border-[#cbd5e1] px-3 py-1.5 text-xs font-mono font-semibold text-neutral-900 focus:outline-none focus:border-neutral-700"
                />
                <div className="flex justify-between text-xs font-mono tabular-nums pt-1">
                  <span className="font-sans text-neutral-600">Est. Profit</span>
                  <span className="font-bold text-emerald-700">+{estProfit}</span>
                </div>
                <div className="flex justify-between text-xs font-mono tabular-nums">
                  <span className="font-sans text-neutral-600">Total Return</span>
                  <span className="font-bold text-neutral-950">{estPayout}</span>
                </div>
              </div>
            </>
          )}
        </aside>
      </main>
    </div>
  );
}

function renderLineButton(
  line: LineFeature,
  selectedKey: string | null | undefined,
  onSelect: (key: string) => void,
  reactKey?: string
) {
  const isSelected = selectedKey === line.key;
  const isWon = line.grade_status === "WON";
  const isLost = line.grade_status === "LOST";
  const isShortening = line.float_move_pct < 0;
  const isDrifting = line.float_move_pct > 0;
  const shownOdds =
    isWon && line.winning_odds ? line.winning_odds : line.curr_odds;

  const cardTone = isWon ? "bg-emerald-50 border-emerald-400 hover:border-emerald-500"
    : isLost ? "bg-rose-50 border-rose-300 hover:border-rose-400"
    : isShortening ? "bg-emerald-50/50 border-emerald-300 hover:border-emerald-400"
    : "bg-[#f8fafc] border-[#cbd5e1] hover:border-neutral-500";

  const oddsTone = isWon ? "text-emerald-700"
    : isLost ? "text-rose-700"
    : isShortening ? "text-emerald-700"
    : "text-neutral-950";

  return (
    <TerminalErrorBoundary key={reactKey ?? line.key}>
    <button
      type="button"
      onClick={() => onSelect(line.key)}
      className={`flex items-center justify-between rounded-xl px-3 py-2 text-left border transition ${cardTone} ${
        isSelected ? "ring-2 ring-neutral-800" : ""
      }`}
    >
      <div className="min-w-0 pr-2">
        <div className="text-xs font-bold text-neutral-950 flex items-center gap-1.5">
          <span className="truncate font-mono">
            {line.outcome_name} {line.point.toFixed(2)}
          </span>
          {line.grade_status !== "PENDING" && (
            <span
              className={`text-[9px] font-mono px-1.5 py-0.5 rounded font-bold ${
                isWon ? "bg-emerald-100 text-emerald-800 border border-emerald-300"
                  : isLost ? "bg-rose-100 text-rose-800 border border-rose-300"
                  : "bg-amber-100 text-amber-800 border border-amber-300"
              }`}
            >
              {line.grade_status}
            </span>
          )}
        </div>
        <div className="text-[10px] font-mono text-neutral-600 flex items-center gap-1 mt-0.5 tabular-nums">
          <span>Pred {line.model_win_pct.toFixed(1)}%</span>
          <span>•</span>
          <span className="text-neutral-800 font-semibold">Fair {line.fair_odds.toFixed(2)}</span>
        </div>
      </div>

      <div className="text-right shrink-0 font-mono tabular-nums">
        <div className={`text-sm font-extrabold ${oddsTone}`}>
          {shownOdds.toFixed(2)}
        </div>
        <div
          className={`text-[10px] font-bold inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md mt-0.5 ${
            isWon ? "bg-emerald-100 text-emerald-800"
              : isLost ? "bg-rose-100 text-rose-800"
              : isShortening ? "bg-emerald-100 text-emerald-800"
              : isDrifting ? "bg-amber-100 text-amber-800"
              : "bg-[#e2e8f0] text-neutral-800"
          }`}
        >
          {isShortening && <IconArrowDown />}
          {isDrifting && <IconArrowUp />}
          {line.float_move_pct > 0 ? "+" : ""}
          {line.float_move_pct.toFixed(2)}%
        </div>
      </div>
    </button>
    </TerminalErrorBoundary>
  );
}

function shownOddsForSlip(line: LineFeature): number {
  return line.grade_status === "WON" && line.winning_odds ? line.winning_odds
    : line.curr_odds;
}
