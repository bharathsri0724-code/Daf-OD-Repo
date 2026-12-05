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
  selectedDate,
  onSelectDate,
  dateCounts,
  allDates,
}: {
  selectedDate: string;
  onSelectDate: (next: string) => void;
  dateCounts: Map<string, number>;
  allDates: [string, number][];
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
          className="flex items-center justify-between w-full text-left text-xs font-bold text-slate-900"
        >
          <span>Calendar & Dates</span>
          <span>{isOpen ? "Hide ?" : "Expand ?"}</span>
        </button>
          </div>
            </div>
          </div>

          <div className="justify-self-center flex items-center justify-center">
            <div className="h-12 w-28 rounded-xl bg-[#071521] border border-amber-400/70 shadow-xs overflow-hidden flex items-center justify-center">
                                                        <div className="relative h-28 w-72 sm:h-32 sm:w-80 overflow-hidden rounded-2xl bg-[#07131d] ring-1 ring-amber-400/70 shadow-md shrink-0">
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
              className="w-7 h-7 inline-flex items-center justify-center rounded-lg bg-white hover:bg-[#f1f5f9] border border-[#cbd5e1] text-neutral-900 transition cursor-pointer shrink-0"
            >
              {themeMode === "dark" ? (
                <svg className="w-3.5 h-3.5 text-amber-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg className="w-3.5 h-3.5 text-slate-800" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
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
                    </div>
                    <div className="mt-1.5 flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-300 text-[10px] font-mono font-bold text-amber-900"> {finishedMatchCount} Graded </span>
                    </div>

                  {/* Pipeline Health & One-Click 12H/24H Signal Export */}
                  <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-2.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Pipeline & DB Health
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 text-[10px] font-mono font-bold">
                        14d Prune Ready
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] font-mono text-neutral-600">
                      <span>Active Signals: {patternAlerts.length}</span>
                      <span>Feed Age: {tickAgeMinutes}m</span>
                    </div>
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
                        const p12 = patternAlerts.filter((a) => a.hoursToKickoff <= 12);
                        const p24 = patternAlerts.filter((a) => a.hoursToKickoff > 12 && a.hoursToKickoff <= 24);
                        const payload = [
                          "Dream Quantum Terminal ? 12H/24H Signals",
                          formatList("12H Window", p12),
                          formatList("24H Window", p24),
                        ].join("\n\n");
                        if (typeof navigator !== "undefined" && navigator.clipboard) {
                          void navigator.clipboard.writeText(payload);
                          setCopiedSignals(true);
                          window.setTimeout(() => setCopiedSignals(false), 2000);
                        }
                      }}
                      className="w-full py-1.5 px-2.5 rounded-lg bg-[#0b1118] hover:bg-[#15202e] text-amber-300 border border-amber-400/50 text-[11px] font-bold transition cursor-pointer"
                    >
                      {copiedSignals ? "✓ Copied 12H/24H Signals" : "Copy 12H/24H Signals"}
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
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-neutral-700">
                        Team-Alias Resolver ({teamAliases.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyAliasJson()}
                        className="px-2 py-0.5 rounded bg-white hover:bg-neutral-100 border border-[#cbd5e1] text-[9px] font-mono font-bold text-neutral-800 cursor-pointer"
                      >
                        {aliasCopied ? "COPIED JSON" : "COPY JSON"}
                      </button>
                    </div>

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
              onClick={() => setActiveTab("LIVE_FEED")}
              className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center transition ${
                activeTab === "LIVE_FEED" ? "bg-rose-700 text-white shadow-2xs"
                  : "text-neutral-700 hover:text-neutral-950"
              }`}
            >
              Live Feed ({liveMatchCount})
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
                    className={`rounded-xl py-1.5 px-2 text-xs font-semibold border transition ${
                      active ? "bg-neutral-900 text-white border-neutral-900 font-bold"
                        : "bg-white text-neutral-800 border-[#cbd5e1] hover:border-neutral-500"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <CollapsibleCalendarPicker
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
                  className={`rounded-xl py-1.5 text-xs font-semibold border transition ${
                    selectedSide === s ? "bg-neutral-900 text-white border-neutral-900 font-bold"
                      : "bg-white text-neutral-800 border-[#cbd5e1] hover:border-neutral-500"
                  }`}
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

          <div>
            <label className="block text-xs font-semibold text-neutral-800 mb-1.5">
              Prediction Priority
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "ALL", label: "All" },
                  { id: "STRONG", label: "Strong" },
                  { id: "VALUE", label: "Value" },
                  { id: "HOLD", label: "Hold" },
                  { id: "AVOID", label: "Avoid" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSelectedPredictionFilter(opt.id)}
                  className={`rounded-xl py-1.5 px-2 text-xs font-semibold border transition ${
                    selectedPredictionFilter === opt.id
                      ? "bg-neutral-900 text-white border-neutral-900 font-bold"
                      : "bg-white text-neutral-800 border-[#cbd5e1] hover:border-neutral-500"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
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

        <section className="lg:col-span-6 space-y-3">
          {activeTab === "LIVE_FEED" && (
            <>
            <div className="mb-4 rounded-2xl bg-white border border-[#cbd5e1] p-4 shadow-2xs space-y-3">
              <div className="flex items-center justify-between flex-nowrap gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500 animate-ping" />
                  <h2 className="text-sm font-extrabold text-neutral-900">
                    In-Play Live Totals Tracker ({liveTrackerItems.length} lines)
                  </h2>
                </div>
                <span className="text-[11px] font-mono text-neutral-500">
                  Strong &gt; Value &gt; Hold &gt; Avoid
                </span>
              </div>

              {liveTrackerItems.length === 0 ? (
                <div className="rounded-xl bg-[#f8fafc] border border-[#e2e8f0] p-3 text-xs text-neutral-600">
                  No live in-play lines match the selected prediction filter yet.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                  {liveTrackerItems.slice(0, 24).map(({ lf, tier }) => {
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

                    const badgeClass =
                      tier.bucket === "STRONG"
                        ? "px-2 py-0.5 rounded bg-emerald-600 text-white font-bold text-[10px]"
                        : tier.bucket === "VALUE"
                        ? "px-2 py-0.5 rounded bg-sky-100 text-sky-900 font-bold text-[10px]"
                        : tier.bucket === "AVOID"
                        ? "px-2 py-0.5 rounded bg-rose-100 text-rose-800 font-bold text-[10px]"
                        : "px-2 py-0.5 rounded bg-neutral-200 text-neutral-700 font-semibold text-[10px]";

                    return (
                      <div
                        key={lf.key}
                        className="rounded-xl border border-[#cbd5e1] bg-[#f8fafc] p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-bold text-neutral-800 leading-snug">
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
                            <span className="font-extrabold text-neutral-900 leading-snug">
                              {lf.home_team}
                            </span>
                            <span
                              className={`font-mono shrink-0 ${
                                isOverRow
                                  ? "font-extrabold text-emerald-800"
                                  : "font-semibold text-neutral-600"
                              }`}
                            >
                              {overOddsText}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-extrabold text-neutral-900 leading-snug">
                              {lf.away_team}
                            </span>
                            <span
                              className={`font-mono shrink-0 ${
                                !isOverRow
                                  ? "font-extrabold text-emerald-800"
                                  : "font-semibold text-neutral-600"
                              }`}
                            >
                              {underOddsText}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#e2e8f0] text-[11px] font-mono">
                          <div className="space-y-0.5">
                            <div className="text-neutral-700 font-semibold">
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
              )}
            </div>

            <div className="rounded-2xl bg-white border border-[#cbd5e1] p-4 shadow-2xs space-y-2.5">
              {activeLiveScoresList.length === 0 ? (
                <div className="text-xs text-neutral-600 py-2">
                  No live soccer scorelines reported right now. Matching Dafabet live-window lines appear below.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {activeLiveScoresList.map((sc) => (
                    <div
                      key={sc.id}
                      className="rounded-xl bg-white border border-[#cbd5e1] px-3 py-2 flex items-center justify-between gap-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[10px] font-mono uppercase text-neutral-500 truncate">
                          {sc.leagueName || "Soccer"}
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
              )}
            </div>
            </>
          )}

          {tickAgeMinutes !== null && tickAgeMinutes > 5 && (
            <div className="rounded-xl bg-amber-50 border border-amber-300 px-4 py-2 text-xs text-amber-950 flex items-center justify-between gap-2 overflow-hidden">
              <span className="font-semibold min-w-0 flex-1 leading-snug">
                Feed Warning: Latest Dafabet tick is {tickAgeMinutes}m old. Check your ingestion worker or click Sync.
              </span>
              <span className="font-mono text-[11px] font-bold shrink-0 whitespace-nowrap px-2 py-0.5 rounded bg-amber-200/90 text-amber-950">STALE</span>
            </div>
          )}

          <div className="flex items-center justify-between rounded-xl bg-[#f8fafc] border border-[#cbd5e1] px-4 py-2.5 text-xs flex-nowrap gap-1.5 shadow-2xs">
            <div className="font-mono tabular-nums">
              <span className="text-neutral-950 font-bold">
                {totalMatchCount} Matches
              </span>
              <span className="text-neutral-600 ml-2">
                ({leagueGroups.length} Leagues)
                {activeTab === "RESULTS" ? " • Finished Results" : ""}
                {activeTab === "LIVE_FEED" ? " • Live Feed" : ""}
                {windowFilter !== "ALL" ? ` • ${windowFilter}` : ""}
                {selectedDate ? ` • ${selectedDate}` : ""}
                {searchQuery ? ` • "${searchQuery}"` : ""}
              </span>
            </div>
            <div className="flex items-center gap-1.5.5 flex-nowrap">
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

                    {/* Simultaneous 12H & 24H Pre-Match Pattern Selections & Accumulators */}
          <div className="rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-4 space-y-3 shadow-2xs">
            <div className="flex flex-nowrap items-center justify-between gap-1.5">
              <div className="flex flex-nowrap items-center gap-1.5">
                <span className="text-xs font-extrabold uppercase tracking-wider text-emerald-800">
                  12H & 24H Pattern Predictions ({patternAlerts.length})
                </span>
                <span className="text-[11px] font-mono bg-emerald-100 text-emerald-900 border border-emerald-300 px-2 py-0.5 rounded-full">
                  All Odds Stored • Result-Matched Win Ratios
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <label htmlFor="pattern-stake-inr" className="text-[11px] font-semibold text-neutral-700">
                  Stake (₹)
                </label>
                <input
                  id="pattern-stake-inr"
                  type="number"
                  min={10}
                  step={50}
                  value={patternStakeInr}
                  onChange={(e) => setPatternStakeInr(Math.max(10, Number(e.target.value) || 500))}
                  className="w-24 rounded-lg bg-white border border-[#cbd5e1] px-2 py-1 text-right font-mono text-xs text-neutral-900"
                />
                {typeof window !== "undefined" &&
                  "Notification" in window &&
                  Notification.permission !== "granted" && (
                    <button
                      type="button"
                      onClick={() => void Notification.requestPermission()}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-100 text-amber-950 border border-amber-300"
                    >
                      Enable Browser Alerts
                    </button>
                  )}
              </div>
            </div>

            {(() => {
              const picks12h = patternAlerts.filter((a) => a.hoursToKickoff <= 12);
              const picks24h = patternAlerts.filter((a) => a.hoursToKickoff > 12 && a.hoursToKickoff <= 24);
              const acca12h = buildPatternAccumulatorLegs(picks12h, 6, 10);
              const acca24h = buildPatternAccumulatorLegs(picks24h, 6, 10);

              const renderWindowCard = (
                label: string,
                items: typeof patternAlerts,
                acca: typeof acca12h
              ) => (
                <div className="rounded-xl bg-white border border-[#cbd5e1] p-3 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-neutral-100 pb-2">
                    <div>
                      <div className="text-xs font-extrabold text-neutral-900">{label}</div>
                      <div className="text-[11px] font-mono text-neutral-600">
                        {items.length} matching signal{items.length === 1 ? "" : "s"}
                      </div>
                    </div>
                    <div className="text-right font-mono">
                      <div className="text-xs font-bold text-emerald-800">
                        Acca: {acca.combinedOdds > 0 ? `${acca.combinedOdds.toFixed(2)}x` : "?"}
                      </div>
                      <div className="text-[11px] text-neutral-700">
                        Est. ₹{Math.round(patternStakeInr * acca.combinedOdds).toLocaleString("en-IN")} ({acca.jointWinRatioPct}%)
                      </div>
                    </div>
                  </div>

                  {items.length === 0 ? (
                    <div className="text-xs text-neutral-500">
                      No matching winning-odds signature inside {label} yet.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {items.slice(0, 4).map((sig) => (
                        <div
                          key={`${label}-${sig.alertId}`}
                          className="flex items-center justify-between gap-1.5 rounded-lg bg-[#f8fafc] border border-neutral-200 px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-neutral-900 truncate">
                              {sig.home_team} vs {sig.away_team}
                            </div>
                            <div className="font-mono text-[11px] text-neutral-700">
                              {sig.outcome_name} {sig.point} @ {sig.odds.toFixed(2)} • {sig.hoursToKickoff}h
                            </div>
                          </div>
                          <div className="text-right shrink-0 font-mono">
                            <div className="text-[11px] font-extrabold text-emerald-800">
                              {sig.winRatioPct}% Win
                            </div>
                            <div className="text-[10px] text-neutral-600">
                              {sig.wins}W-{sig.losses}L ({sig.edgePct >= 0 ? `+${sig.edgePct}%` : `${sig.edgePct}%`})
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );

              return (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  {renderWindowCard("12 Hours Selection", picks12h, acca12h)}
                  {renderWindowCard("24 Hours Selection", picks24h, acca24h)}
                </div>
              );
            })()}
          </div>

          {leagueGroups.length === 0 ? (
            <div className="rounded-2xl bg-[#f8fafc] border border-[#cbd5e1] p-8 text-center text-xs text-neutral-600 shadow-2xs">
              No matching Dafabet Over/Under matches found for the active tab, window, date, or filters.
            </div>
          ) : (
            <div className="space-y-2.5">
              {leagueGroups.map((group) => {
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
                                    renderLineButton(line, activeLine?.key, setSelectedLineKey, `primary-${idx}-${line.key}`)
                                  )}
                                </div>
                              </div>

                              {isMoreOpen && extraLines.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-[#e2e8f0] grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                  {extraLines.map((line, idx) =>
                                    renderLineButton(line, activeLine?.key, setSelectedLineKey, `extra-${idx}-${line.key}`)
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
