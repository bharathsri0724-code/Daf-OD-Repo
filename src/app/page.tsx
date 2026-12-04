"use client";

import React, { useEffect, useMemo, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import {
  buildLineFeatures,
  LineFeature,
  RawGradedOutcome,
  RawResult,
  RawTick,
} from "@/lib/analytics";

type WindowFilter = "ALL" | "LIVE" | "PRE_3H" | "PRE_6H" | "PRE_12H" | "PRE_24H";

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

function formatInr(amount: number): string {
  return `₹${amount.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function toLocalDateKey(isoString: string): string {
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleDateString("en-CA");
}

function matchesWindow(line: LineFeature, windowFilter: WindowFilter): boolean {
  if (windowFilter === "ALL") return true;
  if (windowFilter === "LIVE") return line.is_live_window;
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

function OddsSparkline({ values }: { values: number[] }) {
  if (!values || values.length < 2) {
    return (
      <div className="text-[11px] text-indigo-200/60">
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
        strokeWidth="2"
        className="text-emerald-300"
        points={pts}
      />
    </svg>
  );
}

function IconShield() {
  return (
    <svg className="w-6 h-6 text-cyan-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function IconRefresh({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={`w-3.5 h-3.5 text-cyan-300 ${spinning ? "animate-spin" : ""}`}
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
    <svg className="w-3.5 h-3.5 text-fuchsia-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}

function IconFlame() {
  return (
    <svg className="w-3.5 h-3.5 text-amber-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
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
    <svg className="w-3.5 h-3.5 text-cyan-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
      <polyline points="16 7 22 7 22 13" />
    </svg>
  );
}

export default function SportsbookTerminalPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);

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
  const [loadingData, setLoadingData] = useState(false);
  const [autoSync, setAutoSync] = useState(true);
  const [activeTab, setActiveTab] = useState<"MARKETS" | "SETTLED">("MARKETS");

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

  const availableDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of allFeatures) {
      const key = toLocalDateKey(f.commence_time);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 7);
  }, [allFeatures]);

  const leagues = useMemo(() => {
    const set = new Set(allFeatures.map((f) => f.league));
    return ["ALL", ...Array.from(set).sort()];
  }, [allFeatures]);

  const points = useMemo(() => {
    const set = new Set(allFeatures.map((f) => f.point.toFixed(2)));
    return ["ALL", ...Array.from(set).sort((a, b) => Number(a) - Number(b))];
  }, [allFeatures]);

  const filteredLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allFeatures.filter((line) => {
      if (q) {
        const hay = `${line.home_team} ${line.away_team} ${line.league} ${line.point}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (!matchesWindow(line, windowFilter)) return false;
      if (selectedDate && toLocalDateKey(line.commence_time) !== selectedDate) {
        return false;
      }
      if (activeTab === "SETTLED" && line.grade_status === "PENDING") return false;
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

  const matchCards = useMemo(() => {
    const map = new Map<
      string,
      {
        match_id: string;
        league: string;
        home_team: string;
        away_team: string;
        commence_time: string;
        is_live_window: boolean;
        final_score_label: string | null;
        lines: LineFeature[];
      }
    >();

    for (const line of filteredLines) {
      const existing = map.get(line.match_id);
      if (existing) {
        existing.lines.push(line);
        if (!existing.final_score_label && line.final_score_label) {
          existing.final_score_label = line.final_score_label;
        }
      } else {
        map.set(line.match_id, {
          match_id: line.match_id,
          league: line.league,
          home_team: line.home_team,
          away_team: line.away_team,
          commence_time: line.commence_time,
          is_live_window: line.is_live_window,
          final_score_label: line.final_score_label,
          lines: [line],
        });
      }
    }

    return Array.from(map.values());
  }, [filteredLines]);

  const activeLine = useMemo(() => {
    if (!allFeatures.length) return null;
    if (selectedLineKey) {
      const found = allFeatures.find((x) => x.key === selectedLineKey);
      if (found) return found;
    }
    return filteredLines[0] ?? allFeatures[0];
  }, [allFeatures, filteredLines, selectedLineKey]);

  const canvasBg =
    "min-h-screen bg-[radial-gradient(ellipse_at_top_left,_#1e1b4b_0%,_#0b132b_48%,_#070c1b_100%)] text-slate-100 flex flex-col";

  if (!authReady) {
    return (
      <div className={`${canvasBg} items-center justify-center`}>
        <div className="px-4 py-2 rounded-full bg-indigo-950/80 border border-cyan-400/30 text-sm text-cyan-200 shadow-lg shadow-cyan-500/10">
          Initializing secure session...
        </div>
      </div>
    );
  }

  if (!userEmail || mfaRequired) {
    return (
      <div className={`${canvasBg} items-center justify-center p-4`}>
        <div className="w-full max-w-md rounded-2xl bg-gradient-to-b from-[#172142] to-[#101830] border border-cyan-400/25 p-7 shadow-2xl shadow-indigo-950/80">
          <div className="flex items-center gap-2.5 mb-2">
            <div className="p-2 rounded-xl bg-gradient-to-br from-cyan-500/20 to-fuchsia-500/20 border border-cyan-400/30">
              <IconShield />
            </div>
            <h1 className="text-xl font-bold tracking-tight bg-gradient-to-r from-cyan-300 via-emerald-300 to-fuchsia-300 bg-clip-text text-transparent">
              OvrLine Terminal Auth
            </h1>
          </div>
          <p className="text-xs text-slate-300/80 mb-6">
            {mfaRequired
              ? "Enter the 6-digit code from your authenticator app to complete MFA."
              : "Sign in with your Supabase account to access pre-match odds & drift intelligence."}
          </p>

          {authError && (
            <div className="mb-4 rounded-lg bg-rose-500/15 border border-rose-400/40 px-3.5 py-2.5 text-xs text-rose-200">
              {authError}
            </div>
          )}

          {mfaRequired ? (
            <form onSubmit={handleVerifyMfa} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-cyan-200 mb-1.5">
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
                  className="w-full rounded-xl bg-[#0a1022] border border-indigo-400/30 px-3.5 py-2.5 text-sm tracking-widest text-white focus:outline-none focus:border-cyan-400"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-gradient-to-r from-cyan-400 via-emerald-400 to-teal-300 hover:brightness-110 text-slate-950 font-bold py-2.5 text-sm shadow-lg shadow-cyan-500/20 transition disabled:opacity-50"
              >
                {authLoading ? "Verifying..." : "Verify 2FA Code"}
              </button>
            </form>
          ) : (
            <form onSubmit={handleSignIn} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-cyan-200 mb-1.5">
                  Email
                </label>
                <input
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full rounded-xl bg-[#0a1022] border border-indigo-400/30 px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-cyan-400"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-cyan-200 mb-1.5">
                  Password
                </label>
                <input
                  type="password"
                  required
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl bg-[#0a1022] border border-indigo-400/30 px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-cyan-400"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-gradient-to-r from-cyan-400 via-emerald-400 to-teal-300 hover:brightness-110 text-slate-950 font-bold py-2.5 text-sm shadow-lg shadow-cyan-500/20 transition disabled:opacity-50"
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
      <header className="border-b border-indigo-400/20 bg-gradient-to-r from-[#131b36] via-[#172042] to-[#11243b] px-5 py-3 flex flex-wrap items-center justify-between gap-4 shadow-lg shadow-indigo-950/60">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-cyan-400 via-emerald-400 to-fuchsia-500 p-[1.5px] shadow-md shadow-cyan-500/20">
            <div className="h-full w-full rounded-[10px] bg-[#0b1226] flex items-center justify-center text-cyan-300 font-extrabold text-xs">
              O/U
            </div>
          </div>
          <div>
            <div className="text-sm font-extrabold tracking-wide bg-gradient-to-r from-cyan-300 via-emerald-200 to-fuchsia-300 bg-clip-text text-transparent">
              OVRLINE QUANT TERMINAL
            </div>
            <div className="text-[11px] text-indigo-200/75">
              Dafabet Day-Wise Matches, Results & Odds •{" "}
              <span className="text-emerald-300 font-medium">
                {gradedOutcomes.length} Settled Outcomes
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5 text-xs flex-wrap">
          <div className="flex rounded-xl bg-[#090f21] border border-indigo-400/25 p-0.5">
            <button
              onClick={() => setActiveTab("MARKETS")}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                activeTab === "MARKETS"
                  ? "bg-cyan-500/25 text-cyan-200 border border-cyan-400/40"
                  : "text-indigo-200/70 hover:text-white"
              }`}
            >
              Day Board
            </button>
            <button
              onClick={() => setActiveTab("SETTLED")}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                activeTab === "SETTLED"
                  ? "bg-emerald-500/25 text-emerald-200 border border-emerald-400/40"
                  : "text-indigo-200/70 hover:text-white"
              }`}
            >
              Settled Ledger ({gradedOutcomes.length})
            </button>
          </div>

          <div className="px-3 py-1 rounded-full bg-indigo-950/90 border border-indigo-400/25">
            <span className="text-indigo-200/75">Showing Lines: </span>
            <span className="font-bold text-cyan-300">{filteredLines.length}</span>
          </div>
          <div className="px-3 py-1 rounded-full bg-emerald-950/60 border border-emerald-400/35">
            <span className="text-emerald-200/80">Steam (≤-2%): </span>
            <span className="font-extrabold text-emerald-300">{steamCount}</span>
          </div>
          <button
            onClick={() => setAutoSync((v) => !v)}
            className={`px-3 py-1 rounded-full border text-xs font-semibold transition ${
              autoSync
                ? "bg-cyan-500/20 border-cyan-400/40 text-cyan-200"
                : "bg-slate-900/80 border-slate-700 text-slate-400"
            }`}
          >
            Auto-Sync 60s: {autoSync ? "ON" : "OFF"}
          </button>
          <button
            onClick={fetchMarketData}
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-600/70 to-cyan-600/70 hover:from-indigo-500/80 hover:to-cyan-500/80 border border-cyan-400/30 px-3 py-1.5 text-xs font-semibold text-white transition"
          >
            <IconRefresh spinning={loadingData} />
            Sync
          </button>
          <button
            onClick={handleLogout}
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-rose-500/25 to-orange-500/25 hover:from-rose-500/35 hover:to-orange-500/35 text-rose-200 border border-rose-400/40 px-3 py-1.5 text-xs font-semibold transition"
          >
            <IconLogout />
            Logout
          </button>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 max-w-[1600px] w-full mx-auto">
        <aside className="lg:col-span-3 rounded-2xl bg-gradient-to-b from-[#151f3d] to-[#0f172e] border border-indigo-400/20 p-4 space-y-5 h-fit shadow-xl shadow-indigo-950/50">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-fuchsia-200">
              <IconFilter />
              Search & Filters
            </div>
            {(selectedDate || searchQuery || windowFilter !== "ALL") && (
              <button
                type="button"
                onClick={() => {
                  setSelectedDate("");
                  setSearchQuery("");
                  setWindowFilter("ALL");
                }}
                className="text-[11px] font-semibold text-cyan-300 hover:underline"
              >
                Reset
              </button>
            )}
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-cyan-200">
              Search Team / League
            </label>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="e.g. Arsenal, J-League, 2.5..."
              className="w-full rounded-xl bg-[#090f21] border border-cyan-400/35 px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-300"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-cyan-200">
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
                    className={`rounded-xl py-1.5 px-2 text-xs font-bold border transition ${
                      active
                        ? "bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 border-cyan-200 shadow-md shadow-cyan-500/20"
                        : "bg-[#090f21] text-indigo-100 border-indigo-400/20 hover:border-cyan-400/40"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-cyan-200">
              Match Date Calendar
            </label>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="w-full rounded-xl bg-[#090f21] border border-cyan-400/35 px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-300"
            />
            {availableDates.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {availableDates.map(([dKey, count]) => {
                  const active = selectedDate === dKey;
                  return (
                    <button
                      key={dKey}
                      type="button"
                      onClick={() => setSelectedDate(active ? "" : dKey)}
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold border transition ${
                        active
                          ? "bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 border-cyan-200"
                          : "bg-[#090f21] text-indigo-200 border-indigo-400/25 hover:border-cyan-400/50"
                      }`}
                    >
                      {dKey.slice(5)} ({count})
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-indigo-200/80 mb-1.5">
              League
            </label>
            <select
              value={selectedLeague}
              onChange={(e) => setSelectedLeague(e.target.value)}
              className="w-full rounded-xl bg-[#090f21] border border-indigo-400/30 px-3 py-2 text-xs text-cyan-100 focus:outline-none focus:border-cyan-400"
            >
              {leagues.map((lg) => (
                <option key={lg} value={lg}>
                  {lg === "ALL" ? "All Competitions" : lg}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-indigo-200/80 mb-1.5">
              Side
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(["ALL", "Over", "Under"] as const).map((s) => (
                <button
                  key={s}
                  onClick={() => setSelectedSide(s)}
                  className={`rounded-xl py-1.5 text-xs font-bold border transition ${
                    selectedSide === s
                      ? "bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 border-cyan-200 shadow-md shadow-cyan-500/20"
                      : "bg-[#090f21] text-indigo-100 border-indigo-400/20 hover:border-cyan-400/40"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-indigo-200/80 mb-1.5">
              Goal Line
            </label>
            <select
              value={selectedPoint}
              onChange={(e) => setSelectedPoint(e.target.value)}
              className="w-full rounded-xl bg-[#090f21] border border-indigo-400/30 px-3 py-2 text-xs text-cyan-100 focus:outline-none focus:border-cyan-400"
            >
              {points.map((pt) => (
                <option key={pt} value={pt}>
                  {pt === "ALL" ? "All Lines (0.5 – 9.5+)" : `Line ${pt}`}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-indigo-200/80">
              Odds Range
            </label>
            <select
              value={`${minOdds}-${maxOdds}`}
              onChange={(e) => {
                const [lo, hi] = e.target.value.split("-").map(Number);
                setMinOdds(lo);
                setMaxOdds(hi);
              }}
              className="w-full rounded-xl bg-[#090f21] border border-indigo-400/30 px-3 py-2 text-xs text-cyan-100 focus:outline-none focus:border-cyan-400"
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
                placeholder="Min Odds"
                className="rounded-xl bg-[#090f21] border border-indigo-400/30 px-2.5 py-1.5 text-xs text-cyan-100 focus:outline-none focus:border-cyan-400"
              />
              <input
                type="number"
                step="0.05"
                min="1.01"
                value={maxOdds}
                onChange={(e) => setMaxOdds(Number(e.target.value) || 100.0)}
                placeholder="Max Odds"
                className="rounded-xl bg-[#090f21] border border-indigo-400/30 px-2.5 py-1.5 text-xs text-cyan-100 focus:outline-none focus:border-cyan-400"
              />
            </div>
          </div>

          <label className="flex items-center justify-between rounded-xl bg-gradient-to-r from-amber-500/15 via-fuchsia-500/10 to-indigo-950/60 border border-amber-400/35 px-3 py-2.5 cursor-pointer hover:border-amber-300/60 transition">
            <span className="flex items-center gap-2 text-xs font-semibold text-amber-200">
              <IconFlame />
              Steam Moves Only (≤ -2%)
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
          {(selectedDate || searchQuery || windowFilter !== "ALL") && (
            <div className="flex items-center justify-between rounded-xl bg-indigo-950/80 border border-cyan-400/30 px-4 py-2 text-xs flex-wrap gap-2">
              <div>
                <span className="text-cyan-300 font-bold">
                  {windowFilter !== "ALL" ? `Window: ${windowFilter}` : "All Windows"}
                  {selectedDate ? ` • Date: ${selectedDate}` : ""}
                  {searchQuery ? ` • Query: "${searchQuery}"` : ""}
                </span>
                <span className="text-indigo-200/75 ml-2">
                  • {matchCards.length} matches shown
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedDate("");
                  setSearchQuery("");
                  setWindowFilter("ALL");
                }}
                className="text-cyan-200 hover:text-white font-semibold"
              >
                Clear
              </button>
            </div>
          )}

          {matchCards.length === 0 ? (
            <div className="rounded-2xl bg-[#131c38] border border-indigo-400/20 p-8 text-center text-xs text-indigo-200/80">
              No matching Dafabet Over/Under lines found for the active search, window, date, or filters.
            </div>
          ) : (
            matchCards.map((match, idx) => {
              const leagueAccents = [
                "text-cyan-300 bg-cyan-500/15 border-cyan-400/30",
                "text-fuchsia-300 bg-fuchsia-500/15 border-fuchsia-400/30",
                "text-amber-300 bg-amber-500/15 border-amber-400/30",
                "text-emerald-300 bg-emerald-500/15 border-emerald-400/30",
              ];
              const badgeStyle = leagueAccents[idx % leagueAccents.length];

              return (
                <div
                  key={match.match_id}
                  className="rounded-2xl bg-gradient-to-br from-[#162040] via-[#121b36] to-[#0e152b] border border-indigo-400/20 p-4 hover:border-cyan-400/45 shadow-lg shadow-indigo-950/50 transition"
                >
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`inline-block text-[10px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full border ${badgeStyle}`}
                        >
                          {match.league}
                        </span>
                        {match.is_live_window && !match.final_score_label && (
                          <span className="inline-block text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-200 border border-rose-400/40">
                            LIVE WINDOW
                          </span>
                        )}
                        {match.final_score_label && (
                          <span className="inline-block text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/40">
                            Result: {match.final_score_label}
                          </span>
                        )}
                      </div>
                      <h2 className="text-sm font-bold text-white mt-1.5">
                        {match.home_team}{" "}
                        <span className="text-fuchsia-400 font-semibold">vs</span>{" "}
                        {match.away_team}
                      </h2>
                    </div>
                    <div className="text-right text-[11px] text-indigo-200/70 bg-indigo-950/70 border border-indigo-400/15 px-2.5 py-1 rounded-lg">
                      {new Date(match.commence_time).toLocaleString()}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {match.lines.map((line) => {
                      const isSelected = activeLine?.key === line.key;
                      const isWon = line.grade_status === "WON";
                      const isLost = line.grade_status === "LOST";
                      const isShortening = line.float_move_pct < 0;
                      const isDrifting = line.float_move_pct > 0;
                      const shownOdds =
                        isWon && line.winning_odds ? line.winning_odds : line.curr_odds;

                      const cardTone = isWon
                        ? "bg-gradient-to-r from-emerald-950/80 to-emerald-900/25 border-emerald-400/55 hover:border-emerald-300"
                        : isLost
                        ? "bg-gradient-to-r from-rose-950/80 to-rose-900/25 border-rose-400/55 hover:border-rose-300"
                        : isShortening
                        ? "bg-gradient-to-r from-emerald-950/55 to-[#0a1226] border-emerald-500/25 hover:border-emerald-400/60"
                        : "bg-gradient-to-r from-indigo-950/60 to-[#0a1226] border-indigo-400/20 hover:border-cyan-400/45";

                      const oddsTone = isWon
                        ? "text-emerald-300"
                        : isLost
                        ? "text-rose-400"
                        : isShortening
                        ? "text-emerald-300"
                        : "text-cyan-200";

                      return (
                        <button
                          key={line.key}
                          onClick={() => setSelectedLineKey(line.key)}
                          className={`flex items-center justify-between rounded-xl px-3.5 py-2.5 text-left border transition ${cardTone} ${
                            isSelected ? "ring-1 ring-cyan-300/70" : ""
                          }`}
                        >
                          <div>
                            <div className="text-xs font-bold text-white flex items-center gap-1.5">
                              <span>
                                {line.outcome_name} {line.point.toFixed(2)}
                              </span>
                              {line.grade_status !== "PENDING" && (
                                <span
                                  className={`text-[9px] px-1.5 py-0.5 rounded font-extrabold ${
                                    isWon
                                      ? "bg-emerald-500/30 text-emerald-200 border border-emerald-400/40"
                                      : isLost
                                      ? "bg-rose-500/30 text-rose-200 border border-rose-400/40"
                                      : "bg-amber-500/25 text-amber-300 border border-amber-400/40"
                                  }`}
                                >
                                  {line.grade_status}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-indigo-200/75 flex items-center gap-1 mt-0.5">
                              <span>Pred {line.model_win_pct.toFixed(1)}%</span>
                              <span>•</span>
                              <span className="text-cyan-300/90">
                                Fair {line.fair_odds.toFixed(2)}
                              </span>
                            </div>
                          </div>

                          <div className="text-right">
                            <div className={`text-sm font-extrabold ${oddsTone}`}>
                              {shownOdds.toFixed(2)}
                            </div>
                            <div
                              className={`text-[11px] font-bold inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md mt-0.5 ${
                                isWon
                                  ? "bg-emerald-500/25 text-emerald-200"
                                  : isLost
                                  ? "bg-rose-500/25 text-rose-200"
                                  : isShortening
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : isDrifting
                                  ? "bg-amber-500/20 text-amber-300"
                                  : "bg-slate-800 text-slate-300"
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
                    })}
                  </div>
                </div>
              );
            })
          )}
        </section>

        <aside className="lg:col-span-3 rounded-2xl bg-gradient-to-b from-[#172142] via-[#121a34] to-[#0d1428] border border-cyan-400/25 p-4 space-y-4 h-fit shadow-xl shadow-indigo-950/60">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-cyan-200">
            <IconTrending />
            Prediction & Drift Slip
          </div>

          {!activeLine ? (
            <div className="text-xs text-indigo-200/75">Select a line to inspect.</div>
          ) : (
            <>
              <div className="rounded-xl bg-[#090f21] border border-indigo-400/25 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-bold text-white">
                    {activeLine.home_team} vs {activeLine.away_team}
                  </div>
                  <span
                    className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full ${
                      activeLine.grade_status === "WON"
                        ? "bg-emerald-500/25 text-emerald-300 border border-emerald-400/40"
                        : activeLine.grade_status === "LOST"
                        ? "bg-rose-500/25 text-rose-300 border border-rose-400/40"
                        : activeLine.grade_status === "PUSH"
                        ? "bg-amber-500/25 text-amber-300 border border-amber-400/40"
                        : "bg-indigo-500/20 text-indigo-200 border border-indigo-400/30"
                    }`}
                  >
                    {activeLine.grade_status}
                  </span>
                </div>
                <div
                  className={`text-xs font-bold mt-1.5 ${
                    activeLine.grade_status === "WON"
                      ? "text-emerald-300"
                      : activeLine.grade_status === "LOST"
                      ? "text-rose-400"
                      : activeLine.float_move_pct < 0
                      ? "text-emerald-300"
                      : "text-cyan-300"
                  }`}
                >
                  {activeLine.outcome_name} {activeLine.point.toFixed(2)} @{" "}
                  {shownOddsForSlip(activeLine).toFixed(2)}
                </div>
                <div className="text-[11px] text-indigo-200/75 mt-1">
                  Open {activeLine.open_odds.toFixed(2)} • Range {activeLine.min_odds.toFixed(2)} –{" "}
                  {activeLine.max_odds.toFixed(2)} ({activeLine.snapshots} ticks)
                </div>
                <div className="mt-2 pt-2 border-t border-indigo-400/15">
                  <OddsSparkline values={activeLine.odds_history} />
                </div>
                {activeLine.winning_odds && (
                  <div className="text-[11px] font-bold text-emerald-300 mt-1">
                    Winning Odds: {activeLine.winning_odds.toFixed(2)}
                  </div>
                )}
                {activeLine.final_score_label && (
                  <div className="text-[11px] text-indigo-200 mt-0.5">
                    Result: {activeLine.final_score_label}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl bg-[#090f21] border border-fuchsia-400/30 p-2.5">
                  <div className="text-[11px] text-fuchsia-200/75">Pred. Win Prob.</div>
                  <div className="font-extrabold text-fuchsia-300 mt-0.5">
                    {activeLine.model_win_pct.toFixed(1)}% ({activeLine.signal_label})
                  </div>
                </div>
                <div className="rounded-xl bg-[#090f21] border border-indigo-400/25 p-2.5">
                  <div className="text-[11px] text-indigo-200/70">Fair Odds / Edge</div>
                  <div
                    className={`font-extrabold mt-0.5 ${
                      activeLine.edge_pct >= 0 ? "text-emerald-300" : "text-amber-300"
                    }`}
                  >
                    {activeLine.fair_odds.toFixed(2)} /{" "}
                    {activeLine.edge_pct > 0 ? "+" : ""}
                    {activeLine.edge_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-[#090f21] border border-indigo-400/25 p-2.5">
                  <div className="text-[11px] text-indigo-200/70">No-Vig / CLV</div>
                  <div className="font-extrabold text-cyan-200 mt-0.5">
                    {activeLine.no_vig_pct.toFixed(1)}% /{" "}
                    {activeLine.clv_pct > 0 ? "+" : ""}
                    {activeLine.clv_pct.toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-xl bg-[#090f21] border border-emerald-400/25 p-2.5">
                  <div className="text-[11px] text-emerald-200/75">Book Margin / Hist.</div>
                  <div className="font-extrabold text-cyan-200 mt-0.5">
                    {activeLine.margin_pct.toFixed(1)}% /{" "}
                    {activeLine.empirical_win_pct !== null
                      ? `${activeLine.empirical_win_pct.toFixed(1)}%`
                      : "N/A"}
                  </div>
                </div>
              </div>

              <div className="rounded-xl bg-gradient-to-br from-[#0a1126] to-[#111c3a] border border-cyan-400/25 p-3 space-y-2.5">
                <label className="block text-[11px] font-medium text-cyan-200/85">
                  Simulated Stake (₹)
                </label>
                <input
                  type="number"
                  min={10}
                  step={100}
                  value={stakeAmount}
                  onChange={(e) => setStakeAmount(Math.max(0, Number(e.target.value)))}
                  className="w-full rounded-xl bg-[#162244] border border-cyan-400/35 px-3 py-1.5 text-xs font-semibold text-white focus:outline-none focus:border-emerald-300"
                />
                <div className="flex justify-between text-xs pt-1">
                  <span className="text-indigo-200/75">Est. Profit</span>
                  <span className="font-bold text-emerald-300">+{estProfit}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-indigo-200/75">Total Return</span>
                  <span className="font-extrabold text-cyan-200">{estPayout}</span>
                </div>
              </div>
            </>
          )}
        </aside>
      </main>
    </div>
  );
}

function shownOddsForSlip(line: LineFeature): number {
  return line.grade_status === "WON" && line.winning_odds
    ? line.winning_odds
    : line.curr_odds;
}
