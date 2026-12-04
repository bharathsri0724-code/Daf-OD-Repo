"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import {
  buildLineFeatures,
  LineFeature,
  RawGradedOutcome,
  RawResult,
  RawTick,
} from "@/lib/analytics";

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

function matchLiveScore(
  homeTeam: string,
  awayTeam: string,
  scores: LiveScoreItem[]
): LiveScoreItem | null {
  const hNorm = normalizeTeamName(homeTeam);
  const aNorm = normalizeTeamName(awayTeam);
  if (!hNorm || !aNorm) return null;

  for (const s of scores) {
    const sh = normalizeTeamName(s.homeTeam);
    const sa = normalizeTeamName(s.awayTeam);
    const direct =
      (sh.includes(hNorm) || hNorm.includes(sh)) &&
      (sa.includes(aNorm) || aNorm.includes(sa));
    const swapped =
      (sh.includes(aNorm) || aNorm.includes(sh)) &&
      (sa.includes(hNorm) || hNorm.includes(sa));
    if (direct || swapped) {
      return s;
    }
  }
  return null;
}

function matchesWindow(
  line: LineFeature,
  windowFilter: WindowFilter,
  liveMatch: LiveScoreItem | null
): boolean {
  if (windowFilter === "ALL") return true;
  if (windowFilter === "LIVE") return Boolean(line.is_live_window || liveMatch?.isLive);
  const maxMins =
    windowFilter === "PRE_3H"
      ? 180
      : windowFilter === "PRE_6H"
      ? 360
      : windowFilter === "PRE_12H"
      ? 720
      : 1440;
  return line.minutes_to_kickoff > 0 && line.minutes_to_kickoff <= maxMins;
}

function clampPct(val: number): number {
  return Math.max(4, Math.min(96, val));
}

function FullCalendarPicker({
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
    <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-neutral-200">
          Calendar & All Dates
        </span>
        {selectedDate && (
          <button
            type="button"
            onClick={() => onSelectDate("")}
            className="text-[10px] font-mono text-emerald-400 hover:underline"
          >
            All Days ({selectedDate})
          </button>
        )}
      </div>

      <input
        type="date"
        value={selectedDate}
        onChange={(e) => onSelectDate(e.target.value)}
        aria-label="Pick exact calendar date"
        className="w-full rounded-lg bg-[#1c2027] border border-[#343a46] px-2.5 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-neutral-400"
      />

      <div className="flex items-center justify-between pt-1">
        <button
          type="button"
          onClick={() => stepMonth(-1)}
          aria-label="Previous month"
          className="px-2 py-1 rounded-md bg-[#1c2027] hover:bg-[#262b35] border border-[#2f3542] text-xs font-mono text-neutral-200"
        >
          ‹
        </button>
        <span className="text-xs font-semibold text-neutral-100">
          {monthLabel} ({formatMonthKey(viewYear, viewMonth)})
        </span>
        <button
          type="button"
          onClick={() => stepMonth(1)}
          aria-label="Next month"
          className="px-2 py-1 rounded-md bg-[#1c2027] hover:bg-[#262b35] border border-[#2f3542] text-xs font-mono text-neutral-200"
        >
          ›
        </button>
      </div>

      <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-mono text-neutral-400">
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
                isSelected
                  ? "bg-neutral-100 text-neutral-950 border-white font-bold"
                  : count > 0
                  ? "bg-[#20252f] text-neutral-100 border-neutral-500/50 hover:border-neutral-300"
                  : "bg-[#171a20] text-neutral-500 border-[#242832] hover:border-[#373d4b]"
              }`}
            >
              <span className="leading-none">{cell.day}</span>
              {count > 0 && (
                <span
                  className={`text-[8px] leading-none mt-0.5 ${
                    isSelected ? "text-neutral-800 font-bold" : "text-emerald-400"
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
        <div className="pt-1 border-t border-[#262b35]">
          <div className="text-[10px] font-mono text-neutral-400 mb-1.5">
            All Active Dates ({allDates.length}):
          </div>
          <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto pr-0.5">
            {allDates.map(([dKey, count]) => {
              const active = selectedDate === dKey;
              return (
                <button
                  key={dKey}
                  type="button"
                  onClick={() => onSelectDate(active ? "" : dKey)}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-mono border transition ${
                    active
                      ? "bg-neutral-100 text-neutral-950 border-white font-bold"
                      : "bg-[#1c2027] text-neutral-300 border-[#2e3440] hover:border-neutral-400"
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
    <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-3 space-y-2">
      <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-neutral-400">
        <span>Price Anatomy · Open → Now</span>
        <span className="text-emerald-400">{confidenceLabel}</span>
      </div>

      <div className="relative h-2 rounded-full bg-[#242832] overflow-visible my-2">
        <div
          className="h-full rounded-full bg-gradient-to-r from-neutral-400 to-emerald-400"
          style={{ width: `${nowPos}%` }}
        />
        <div
          title={`Fair Odds ${line.fair_odds.toFixed(2)}`}
          className="absolute -top-1 h-4 w-1 rounded-full bg-amber-300"
          style={{ left: `calc(${fairPos}% - 2px)` }}
        />
        <div
          title={`Current Odds ${line.curr_odds.toFixed(2)}`}
          className="absolute -top-1 h-4 w-1.5 rounded-full bg-white"
          style={{ left: `calc(${nowPos}% - 3px)` }}
        />
      </div>

      <div className="flex items-center justify-between text-[10px] font-mono text-neutral-400 tabular-nums">
        <span>Min {low.toFixed(2)}</span>
        <span className="text-emerald-400 font-semibold">
          Now {line.curr_odds.toFixed(2)}
        </span>
        <span className="text-amber-300 font-semibold">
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
      <div className="text-[11px] text-neutral-400">
        Single snapshot captured — more ticks plot drift curve.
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
        className="text-emerald-400"
        points={pts}
      />
    </svg>
  );
}

function IconShield() {
  return (
    <svg className="w-5 h-5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function IconRefresh({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={`w-3.5 h-3.5 text-neutral-200 ${spinning ? "animate-spin" : ""}`}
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
    <svg className="w-3.5 h-3.5 text-neutral-200" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}

function IconFlame() {
  return (
    <svg className="w-3.5 h-3.5 text-amber-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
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
    <svg className="w-3.5 h-3.5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
      <polyline points="16 7 22 7 22 13" />
    </svg>
  );
}

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`w-4 h-4 text-neutral-400 transition-transform ${open ? "rotate-180" : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export default function SportsbookTerminalPage() {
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
  const [liveScores, setLiveScores] = useState<LiveScoreItem[]>([]);
  const [expandedLeagues, setExpandedLeagues] = useState<Record<string, boolean>>({});
  const [expandedMatchIds, setExpandedMatchIds] = useState<Record<string, boolean>>({});
  const [loadingData, setLoadingData] = useState(false);
  const [autoSync, setAutoSync] = useState(true);
  const [activeTab, setActiveTab] = useState<"MARKETS" | "RESULTS" | "SETTLED">("MARKETS");
  const [sortMode, setSortMode] = useState<BoardSortMode>("EDGE_DESC");

  const [searchQuery, setSearchQuery] = useState("");
  const [windowFilter, setWindowFilter] = useState<WindowFilter>("ALL");
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedLeague, setSelectedLeague] = useState("ALL");
  const [selectedSide, setSelectedSide] = useState<"ALL" | "Over" | "Under">("ALL");
  const [selectedPoint, setSelectedPoint] = useState<string>("ALL");
  const [minOdds, setMinOdds] = useState<number>(1.01);
  const [maxOdds, setMaxOdds] = useState<number>(100.0);
  const [steamOnly, setSteamOnly] = useState(false);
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

  async function fetchMarketData() {
    setLoadingData(true);
    try {
      const [{ data: tickRows }, { data: resultRows }, { data: gradedRows }] =
        await Promise.all([
          supabase
            .from("prematch_totals")
            .select(
              "match_id,sport,home_team,away_team,commence_time,bookmaker,outcome_name,point,odds,fetched_at"
            )
            .eq("bookmaker", "Dafabet")
            .order("fetched_at", { ascending: true })
            .limit(5000),
          supabase
            .from("prematch_results")
            .select("match_id,home_goals,away_goals,total_goals"),
          supabase
            .from("graded_line_outcomes")
            .select(
              "match_id,outcome_name,point,float_move_pct,grade_status,is_winner,winning_odds"
            )
            .limit(2000),
        ]);

      setTicks((tickRows as RawTick[]) ?? []);
      setResults((resultRows as RawResult[]) ?? []);
      setGradedOutcomes((gradedRows as RawGradedOutcome[]) ?? []);
      setNowMs(Date.now());
      await fetchLiveScores();
    } finally {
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
  }, [allFeatures]);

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

  const filteredLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allFeatures.filter((line) => {
      const liveMatch = liveScoreByMatchId.get(line.match_id) ?? null;
      if (q) {
        const hay = `${line.home_team} ${line.away_team} ${line.league} ${line.point}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (!matchesWindow(line, windowFilter, liveMatch)) return false;
      if (selectedDate && !toDateKeys(line.commence_time).includes(selectedDate)) {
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

  const leagueGroups = useMemo(() => {
    const matchMap = new Map<string, MatchGroup>();

    for (const line of filteredLines) {
      const liveMatch = liveScoreByMatchId.get(line.match_id) ?? null;
      const derivedFinal =
        line.final_score_label ??
        (liveMatch?.isCompleted
          ? `${liveMatch.homeScore}-${liveMatch.awayScore} (${liveMatch.totalGoals} goals)`
          : null);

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
  }, [filteredLines, liveScoreByMatchId, sortMode]);

  const totalMatchCount = useMemo(
    () => leagueGroups.reduce((acc, g) => acc + g.matches.length, 0),
    [leagueGroups]
  );

  const liveMatchCount = useMemo(
    () =>
      Array.from(liveScoreByMatchId.values()).filter((s) => Boolean(s?.isLive))
        .length,
    [liveScoreByMatchId]
  );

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

  const canvasBg =
    "min-h-screen bg-[#111317] text-neutral-100 flex flex-col selection:bg-neutral-400/25 selection:text-white";

  if (!authReady) {
    return (
      <div className={`${canvasBg} items-center justify-center`}>
        <div className="px-4 py-2 rounded-full bg-[#181b20] border border-[#2c313c] text-xs font-medium text-neutral-200 shadow-lg">
          Initializing Dream Quantam session...
        </div>
      </div>
    );
  }

  if (!userEmail || mfaRequired) {
    return (
      <div className={`${canvasBg} items-center justify-center p-4`}>
        <div className="w-full max-w-md rounded-2xl bg-[#181b20] border border-[#2c313c] p-7 shadow-2xl">
          <div className="flex items-center gap-2.5 mb-2">
            <div className="p-2 rounded-xl bg-[#20242c] border border-[#343a46]">
              <IconShield />
            </div>
            <h1 className="text-lg font-extrabold tracking-tight text-white">
              Dream Quantam Terminal
            </h1>
          </div>
          <p className="text-xs text-neutral-400 mb-6">
            {mfaRequired
              ? "Enter the 6-digit code from your authenticator app to complete MFA."
              : "Sign in to access Dafabet totals, steam drift, live scores, and settlement analytics."}
          </p>

          {authError && (
            <div className="mb-4 rounded-lg bg-rose-950/70 border border-rose-500/40 px-3.5 py-2.5 text-xs text-rose-200">
              {authError}
            </div>
          )}

          {mfaRequired ? (
            <form onSubmit={handleVerifyMfa} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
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
                  className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3.5 py-2.5 text-sm font-mono tracking-widest text-white focus:outline-none focus:border-neutral-400"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-neutral-100 hover:bg-white text-neutral-950 font-bold py-2.5 text-sm transition disabled:opacity-50"
              >
                {authLoading ? "Verifying..." : "Verify 2FA Code"}
              </button>
            </form>
          ) : (
            <form onSubmit={handleSignIn} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
                  Email
                </label>
                <input
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-neutral-400"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
                  Password
                </label>
                <input
                  type="password"
                  required
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-neutral-400"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-neutral-100 hover:bg-white text-neutral-950 font-bold py-2.5 text-sm transition disabled:opacity-50"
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
  const displayedOdds =
    activeLine?.grade_status === "WON" && activeLine.winning_odds
      ? activeLine.winning_odds
      : activeLine?.curr_odds ?? 0;
  const estPayout = activeLine ? formatInr(stakeAmount * displayedOdds) : formatInr(0);
  const estProfit = activeLine
    ? formatInr(stakeAmount * (displayedOdds - 1))
    : formatInr(0);

  return (
    <div className={canvasBg}>
      <header className="border-b border-[#2c313c] bg-[#16191f]/95 backdrop-blur px-5 py-3 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-[#222630] border border-[#3a404e] flex items-center justify-center text-neutral-100 font-mono font-bold text-xs">
            DQ
          </div>
          <div>
            <div className="text-sm font-extrabold tracking-wide text-white">
              DREAM QUANTAM TERMINAL
            </div>
            <div className="text-[11px] text-neutral-400">
              Dafabet Totals, Live Scores & Results •{" "}
              <span className="text-emerald-400 font-mono font-semibold tabular-nums">
                {gradedOutcomes.length} Settled
              </span>{" "}
              •{" "}
              <span className="text-neutral-200 font-mono font-semibold tabular-nums">
                {results.length} Results
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs flex-wrap">
          <div className="flex rounded-xl bg-[#111317] border border-[#2c313c] p-0.5">
            <button
              onClick={() => setActiveTab("MARKETS")}
              className={`px-3 py-1 rounded-lg font-semibold transition ${
                activeTab === "MARKETS"
                  ? "bg-[#262b35] text-white border border-[#3c4352]"
                  : "text-neutral-400 hover:text-white"
              }`}
            >
              Day Board
            </button>
            <button
              onClick={() => setActiveTab("RESULTS")}
              className={`px-3 py-1 rounded-lg font-semibold transition ${
                activeTab === "RESULTS"
                  ? "bg-amber-950/70 text-amber-300 border border-amber-500/40"
                  : "text-neutral-400 hover:text-white"
              }`}
            >
              Results ({results.length})
            </button>
            <button
              onClick={() => setActiveTab("SETTLED")}
              className={`px-3 py-1 rounded-lg font-semibold transition ${
                activeTab === "SETTLED"
                  ? "bg-emerald-950/70 text-emerald-300 border border-emerald-500/40"
                  : "text-neutral-400 hover:text-white"
              }`}
            >
              Settled Ledger ({gradedOutcomes.length})
            </button>
          </div>

          <div className="px-3 py-1 rounded-full bg-rose-950/70 border border-rose-500/35 text-rose-300 font-mono tabular-nums">
            <span>Live </span>
            <span className="font-bold">{liveMatchCount}</span>
          </div>
          <div className="px-3 py-1 rounded-full bg-[#1c2027] border border-[#2f3542] text-neutral-200 font-mono tabular-nums">
            <span>Lines </span>
            <span className="font-bold text-white">{filteredLines.length}</span>
          </div>
          <div className="px-3 py-1 rounded-full bg-emerald-950/70 border border-emerald-500/30 text-emerald-300 font-mono tabular-nums">
            <span>Steam </span>
            <span className="font-bold">{steamCount}</span>
          </div>
          <button
            onClick={() => setAutoSync((v) => !v)}
            className={`px-3 py-1 rounded-full border text-xs font-mono font-semibold transition ${
              autoSync
                ? "bg-[#20252f] border-[#3a404e] text-neutral-100"
                : "bg-[#181b20] border-[#282d37] text-neutral-500"
            }`}
          >
            60s Sync: {autoSync ? "ON" : "OFF"}
          </button>
          <button
            onClick={fetchMarketData}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#1c2027] hover:bg-[#262b35] border border-[#343a46] px-3 py-1.5 text-xs font-semibold text-neutral-100 transition"
          >
            <IconRefresh spinning={loadingData} />
            Sync
          </button>
          <button
            onClick={handleLogout}
            className="inline-flex items-center gap-1.5 rounded-xl bg-rose-950/60 hover:bg-rose-900/60 text-rose-300 border border-rose-500/35 px-3 py-1.5 text-xs font-semibold transition"
          >
            <IconLogout />
            Logout
          </button>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 max-w-[1720px] w-full mx-auto">
        <aside className="lg:col-span-3 rounded-2xl bg-[#181b20] border border-[#2c313c] p-4 space-y-4 h-fit">
          <div className="flex items-center justify-between border-b border-[#282d37] pb-2.5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-neutral-100">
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
                className="text-[11px] font-semibold text-emerald-400 hover:underline"
              >
                Reset All
              </button>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-semibold text-neutral-300">
                Search Team / League
              </label>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#111317] border border-[#2c313c] text-neutral-400">
                Ctrl K
              </span>
            </div>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Team, competition, or line..."
              className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3 py-2 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-400"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-neutral-300">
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
                      active
                        ? "bg-neutral-100 text-neutral-950 border-white font-bold"
                        : "bg-[#111317] text-neutral-300 border-[#282d37] hover:border-[#3d4452]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <FullCalendarPicker
            selectedDate={selectedDate}
            onSelectDate={setSelectedDate}
            dateCounts={dateCountsMap}
            allDates={availableDates}
          />

          <div>
            <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
              Competition / League
            </label>
            <select
              value={selectedLeague}
              onChange={(e) => setSelectedLeague(e.target.value)}
              className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3 py-2 text-xs text-white focus:outline-none focus:border-neutral-400"
            >
              {leagues.map((lg) => (
                <option key={lg} value={lg}>
                  {lg === "ALL" ? "All Competitions" : lg}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
              Totals Side
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(["ALL", "Over", "Under"] as const).map((s) => (
                <button
                  key={s}
                  onClick={() => setSelectedSide(s)}
                  className={`rounded-xl py-1.5 text-xs font-semibold border transition ${
                    selectedSide === s
                      ? "bg-neutral-100 text-neutral-950 border-white font-bold"
                      : "bg-[#111317] text-neutral-300 border-[#282d37] hover:border-[#3d4452]"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
              Goal Line
            </label>
            <select
              value={selectedPoint}
              onChange={(e) => setSelectedPoint(e.target.value)}
              className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-neutral-400"
            >
              {points.map((pt) => (
                <option key={pt} value={pt}>
                  {pt === "ALL" ? "All Lines (0.5 – 9.5+)" : `Line ${pt}`}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-neutral-300">
              Decimal Odds Range
            </label>
            <select
              value={`${minOdds}-${maxOdds}`}
              onChange={(e) => {
                const [lo, hi] = e.target.value.split("-").map(Number);
                setMinOdds(lo);
                setMaxOdds(hi);
              }}
              className="w-full rounded-xl bg-[#111317] border border-[#343a46] px-3 py-2 text-xs text-white focus:outline-none focus:border-neutral-400"
            >
              {ODDS_PRESETS.map((preset) => (
                <option key={preset.label} value={`${preset.min}-${preset.max}`}>
                  {preset.label}
                </option>
              ))}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                step="0.05"
                min="1.01"
                value={minOdds}
                onChange={(e) => setMinOdds(Number(e.target.value) || 1.01)}
                placeholder="Min"
                className="rounded-xl bg-[#111317] border border-[#343a46] px-2.5 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-neutral-400"
              />
              <input
                type="number"
                step="0.05"
                min="1.01"
                value={maxOdds}
                onChange={(e) => setMaxOdds(Number(e.target.value) || 100.0)}
                placeholder="Max"
                className="rounded-xl bg-[#111317] border border-[#343a46] px-2.5 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-neutral-400"
              />
            </div>
          </div>

          <label className="flex items-center justify-between rounded-xl bg-[#20242c] border border-[#343a46] px-3 py-2.5 cursor-pointer hover:border-neutral-400 transition">
            <span className="flex items-center gap-2 text-xs font-semibold text-amber-200">
              <IconFlame />
              Steam Only (≤ -2%)
            </span>
            <input
              type="checkbox"
              checked={steamOnly}
              onChange={(e) => setSteamOnly(e.target.checked)}
              className="accent-emerald-400 w-4 h-4"
            />
          </label>
        </aside>

        <section className="lg:col-span-6 space-y-3">
          <div className="flex items-center justify-between rounded-xl bg-[#181b20] border border-[#2c313c] px-4 py-2.5 text-xs flex-wrap gap-2">
            <div className="font-mono tabular-nums">
              <span className="text-white font-bold">
                {totalMatchCount} Matches
              </span>
              <span className="text-neutral-400 ml-2">
                ({leagueGroups.length} Leagues)
                {activeTab === "RESULTS" ? " • Results View" : ""}
                {windowFilter !== "ALL" ? ` • ${windowFilter}` : ""}
                {selectedDate ? ` • ${selectedDate}` : ""}
                {searchQuery ? ` • "${searchQuery}"` : ""}
              </span>
            </div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as BoardSortMode)}
                aria-label="Sort matches"
                className="rounded-lg bg-[#111317] border border-[#343a46] px-2.5 py-1 text-[11px] font-mono text-neutral-200 focus:outline-none focus:border-neutral-400"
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
                  className="text-xs font-semibold text-neutral-200 hover:underline"
                >
                  {leagueGroups.some((g) => Boolean(expandedLeagues[g.league]))
                    ? "Collapse All"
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
                  className="text-xs font-semibold text-rose-300 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {leagueGroups.length === 0 ? (
            <div className="rounded-2xl bg-[#181b20] border border-[#2c313c] p-8 text-center text-xs text-neutral-400">
              No matching Dafabet Over/Under matches found for the active tab, window, date, or filters.
            </div>
          ) : (
            <div className="space-y-2.5">
              {leagueGroups.map((group) => {
                const isLeagueOpen = Boolean(expandedLeagues[group.league]);

                return (
                  <div
                    key={group.league}
                    className="rounded-2xl bg-[#181b20] border border-[#2c313c] overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() => toggleLeagueExpand(group.league)}
                      className="w-full px-4 py-3 bg-[#20242c] hover:bg-[#272c36] flex items-center justify-between text-left transition"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="h-2 w-2 rounded-full bg-neutral-300" />
                        <span className="text-xs font-bold text-white tracking-wide">
                          {group.league}
                        </span>
                        <span className="text-[11px] font-mono text-neutral-300 bg-[#14171c] px-2.5 py-0.5 rounded-full border border-[#303642] tabular-nums">
                          {group.matches.length}{" "}
                          {group.matches.length === 1 ? "match" : "matches"}
                        </span>
                      </div>
                      <IconChevron open={isLeagueOpen} />
                    </button>

                    {isLeagueOpen && (
                      <div className="p-3 space-y-2.5 border-t border-[#282d37]">
                        {group.matches.map((match) => {
                          const isMoreOpen = Boolean(expandedMatchIds[match.match_id]);
                          const primaryLines = match.lines.slice(0, 2);
                          const extraLines = match.lines.slice(2);

                          const liveScoreBadge =
                            match.live_score && !match.final_score_label
                              ? `${match.live_score.homeScore} - ${match.live_score.awayScore}${
                                  match.live_score.statusDetail
                                    ? ` · ${match.live_score.statusDetail}`
                                    : ""
                                }`
                              : null;

                          return (
                            <div
                              key={match.match_id}
                              className="rounded-xl bg-[#14171c] border border-[#2a2f3a] p-3.5 hover:border-[#3c4352] transition"
                            >
                              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                                <div className="space-y-1 min-w-0 flex-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    {(match.is_live_window || match.live_score?.isLive) &&
                                      !match.final_score_label && (
                                        <span className="inline-block text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-rose-950 text-rose-300 border border-rose-500/40">
                                          LIVE
                                        </span>
                                      )}
                                    {liveScoreBadge && (
                                      <span className="inline-block text-[11px] font-mono font-bold px-2.5 py-0.5 rounded-full bg-[#222630] text-neutral-100 border border-[#3a404e] tabular-nums">
                                        Score: {liveScoreBadge}
                                      </span>
                                    )}
                                    {match.final_score_label && (
                                      <span className="inline-block text-[10px] font-mono font-bold px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-500/40 tabular-nums">
                                        FT: {match.final_score_label}
                                      </span>
                                    )}
                                  </div>

                                  <div className="text-sm font-bold text-white">
                                    {match.home_team}
                                  </div>
                                  <div className="text-sm font-bold text-white">
                                    {match.away_team}
                                  </div>

                                  <div className="flex items-center gap-3 pt-0.5 text-[11px] text-neutral-400 flex-wrap">
                                    <span className="font-mono">
                                      {new Date(match.commence_time).toLocaleString()}
                                    </span>
                                    {extraLines.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => toggleMatchMore(match.match_id)}
                                        className="inline-flex items-center gap-1 font-semibold text-neutral-200 hover:text-white"
                                      >
                                        <span>
                                          {isMoreOpen
                                            ? "Less"
                                            : `More (+${extraLines.length})`}
                                        </span>
                                        <IconChevron open={isMoreOpen} />
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 xl:w-[360px] shrink-0">
                                  {primaryLines.map((line) =>
                                    renderLineButton(line, activeLine?.key, setSelectedLineKey)
                                  )}
                                </div>
                              </div>

                              {isMoreOpen && extraLines.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-[#282d37] grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  {extraLines.map((line) =>
                                    renderLineButton(line, activeLine?.key, setSelectedLineKey)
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

        <aside className="lg:col-span-3 rounded-2xl bg-[#181b20] border border-[#2c313c] p-4 space-y-4 h-fit">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-neutral-100 border-b border-[#282d37] pb-2.5">
            <IconTrending />
            Prediction & Drift Slip
          </div>

          {!activeLine ? (
            <div className="text-xs text-neutral-400">Select a line to inspect.</div>
          ) : (
            <>
              <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-bold text-white">
                    {activeLine.home_team} vs {activeLine.away_team}
                  </div>
                  <span
                    className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-full ${
                      activeLine.grade_status === "WON"
                        ? "bg-emerald-950 text-emerald-300 border border-emerald-500/40"
                        : activeLine.grade_status === "LOST"
                        ? "bg-rose-950 text-rose-300 border border-rose-500/40"
                        : activeLine.grade_status === "PUSH"
                        ? "bg-amber-950 text-amber-300 border border-amber-500/40"
                        : "bg-[#20242c] text-neutral-200 border border-[#343a46]"
                    }`}
                  >
                    {activeLine.grade_status}
                  </span>
                </div>
                <div
                  className={`text-xs font-mono font-bold mt-1.5 tabular-nums ${
                    activeLine.grade_status === "WON"
                      ? "text-emerald-400"
                      : activeLine.grade_status === "LOST"
                      ? "text-rose-400"
                      : activeLine.float_move_pct < 0
                      ? "text-emerald-300"
                      : "text-white"
                  }`}
                >
                  {activeLine.outcome_name} {activeLine.point.toFixed(2)} @{" "}
                  {shownOddsForSlip(activeLine).toFixed(2)}
                </div>
                <div className="text-[11px] font-mono text-neutral-400 mt-1 tabular-nums">
                  Open {activeLine.open_odds.toFixed(2)} • Range {activeLine.min_odds.toFixed(2)} –{" "}
                  {activeLine.max_odds.toFixed(2)} ({activeLine.snapshots}t)
                </div>
                <div className="mt-2 pt-2 border-t border-[#262b35]">
                  <OddsSparkline values={activeLine.odds_history} />
                </div>
                {activeLiveMatch && !activeLine.final_score_label && (
                  <div className="text-[11px] font-mono font-semibold text-neutral-200 mt-1 tabular-nums">
                    Live Score: {activeLiveMatch.homeScore} - {activeLiveMatch.awayScore}
                    {activeLiveMatch.statusDetail ? ` (${activeLiveMatch.statusDetail})` : ""}
                  </div>
                )}
                {activeLine.winning_odds && (
                  <div className="text-[11px] font-mono font-bold text-emerald-400 mt-1">
                    Settled Odds: {activeLine.winning_odds.toFixed(2)}
                  </div>
                )}
                {activeLine.final_score_label && (
                  <div className="text-[11px] font-mono text-neutral-300 mt-0.5">
                    FT Result: {activeLine.final_score_label}
                  </div>
                )}
              </div>

              <LineAnatomyBar line={activeLine} />

              <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
                <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-400">Pred. Win Prob.</div>
                  <div className="font-bold text-emerald-400 mt-0.5">
                    {activeLine.model_win_pct.toFixed(1)}% ({activeLine.signal_label})
                  </div>
                </div>
                <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-400">Fair Odds / Edge</div>
                  <div
                    className={`font-bold mt-0.5 ${
                      activeLine.edge_pct >= 0 ? "text-emerald-400" : "text-amber-300"
                    }`}
                  >
                    {activeLine.fair_odds.toFixed(2)} /{" "}
                    {activeLine.edge_pct > 0 ? "+" : ""}
                    {activeLine.edge_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-400">No-Vig / CLV</div>
                  <div className="font-bold text-neutral-100 mt-0.5">
                    {activeLine.no_vig_pct.toFixed(1)}% /{" "}
                    {activeLine.clv_pct > 0 ? "+" : ""}
                    {activeLine.clv_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-2.5">
                  <div className="text-[11px] font-sans text-neutral-400">Margin / Hist.</div>
                  <div className="font-bold text-neutral-200 mt-0.5">
                    {activeLine.margin_pct.toFixed(1)}% /{" "}
                    {activeLine.empirical_win_pct !== null
                      ? `${activeLine.empirical_win_pct.toFixed(1)}%`
                      : "N/A"}
                  </div>
                </div>
              </div>

              <div className="rounded-xl bg-[#14171c] border border-[#2c313c] p-3 space-y-2.5">
                <label className="block text-[11px] font-semibold text-neutral-300">
                  Simulated Stake (₹)
                </label>
                <input
                  type="number"
                  min={10}
                  step={100}
                  value={stakeAmount}
                  onChange={(e) => setStakeAmount(Math.max(0, Number(e.target.value)))}
                  className="w-full rounded-xl bg-[#1c2027] border border-[#343a46] px-3 py-1.5 text-xs font-mono font-semibold text-white focus:outline-none focus:border-neutral-400"
                />
                <div className="flex justify-between text-xs font-mono tabular-nums pt-1">
                  <span className="font-sans text-neutral-400">Est. Profit</span>
                  <span className="font-bold text-emerald-400">+{estProfit}</span>
                </div>
                <div className="flex justify-between text-xs font-mono tabular-nums">
                  <span className="font-sans text-neutral-400">Total Return</span>
                  <span className="font-bold text-white">{estPayout}</span>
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
  onSelect: (key: string) => void
) {
  const isSelected = selectedKey === line.key;
  const isWon = line.grade_status === "WON";
  const isLost = line.grade_status === "LOST";
  const isShortening = line.float_move_pct < 0;
  const isDrifting = line.float_move_pct > 0;
  const shownOdds =
    isWon && line.winning_odds ? line.winning_odds : line.curr_odds;

  const cardTone = isWon
    ? "bg-emerald-950/60 border-emerald-500/50 hover:border-emerald-400"
    : isLost
    ? "bg-rose-950/60 border-rose-500/45 hover:border-rose-400"
    : isShortening
    ? "bg-[#192222] border-emerald-500/30 hover:border-emerald-400/60"
    : "bg-[#1c2027] border-[#2e3440] hover:border-neutral-400";

  const oddsTone = isWon
    ? "text-emerald-400"
    : isLost
    ? "text-rose-400"
    : isShortening
    ? "text-emerald-300"
    : "text-white";

  return (
    <button
      key={line.key}
      type="button"
      onClick={() => onSelect(line.key)}
      className={`flex items-center justify-between rounded-xl px-3 py-2 text-left border transition ${cardTone} ${
        isSelected ? "ring-1 ring-neutral-200" : ""
      }`}
    >
      <div className="min-w-0 pr-2">
        <div className="text-xs font-bold text-white flex items-center gap-1.5">
          <span className="truncate font-mono">
            {line.outcome_name} {line.point.toFixed(2)}
          </span>
          {line.grade_status !== "PENDING" && (
            <span
              className={`text-[9px] font-mono px-1.5 py-0.5 rounded font-bold ${
                isWon
                  ? "bg-emerald-900/80 text-emerald-300 border border-emerald-500/40"
                  : isLost
                  ? "bg-rose-900/80 text-rose-300 border border-rose-500/40"
                  : "bg-amber-900/80 text-amber-300 border border-amber-500/40"
              }`}
            >
              {line.grade_status}
            </span>
          )}
        </div>
        <div className="text-[10px] font-mono text-neutral-400 flex items-center gap-1 mt-0.5 tabular-nums">
          <span>Pred {line.model_win_pct.toFixed(1)}%</span>
          <span>•</span>
          <span className="text-neutral-200">Fair {line.fair_odds.toFixed(2)}</span>
        </div>
      </div>

      <div className="text-right shrink-0 font-mono tabular-nums">
        <div className={`text-sm font-bold ${oddsTone}`}>
          {shownOdds.toFixed(2)}
        </div>
        <div
          className={`text-[10px] font-bold inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md mt-0.5 ${
            isWon
              ? "bg-emerald-950 text-emerald-300"
              : isLost
              ? "bg-rose-950 text-rose-300"
              : isShortening
              ? "bg-emerald-950/80 text-emerald-300"
              : isDrifting
              ? "bg-amber-950/80 text-amber-300"
              : "bg-[#262b35] text-neutral-300"
          }`}
        >
          {isShortening && <IconArrowDown />}
          {isDrifting && <IconArrowUp />}
          {line.float_move_pct > 0 ? "+" : ""}
          {line.float_move_pct.toFixed(2)}%
        </div>
      </div>
    </button>
  );
}

function shownOddsForSlip(line: LineFeature): number {
  return line.grade_status === "WON" && line.winning_odds
    ? line.winning_odds
    : line.curr_odds;
}
