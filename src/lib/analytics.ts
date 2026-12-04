export interface RawTick {
  match_id: string;
  sport: string | null;
  home_team: string;
  away_team: string;
  commence_time: string;
  bookmaker: string;
  outcome_name: string;
  point: number;
  odds: number;
  fetched_at: string;
}

export interface RawResult {
  match_id: string;
  home_goals: number;
  away_goals: number;
  total_goals: number;
}

export interface RawGradedOutcome {
  match_id: string;
  outcome_name: string;
  point: number;
  float_move_pct: number;
  grade_status: "WON" | "LOST" | "PUSH";
  is_winner: boolean;
  winning_odds: number | null;
}

export type GradeStatus = "WON" | "LOST" | "PUSH" | "PENDING";

export interface LineFeature {
  key: string;
  match_id: string;
  league: string;
  home_team: string;
  away_team: string;
  commence_time: string;
  is_live_window: boolean;
  minutes_to_kickoff: number;
  point: number;
  outcome_name: string;
  open_odds: number;
  curr_odds: number;
  min_odds: number;
  max_odds: number;
  float_move: number;
  float_move_pct: number;
  clv_pct: number;
  snapshots: number;
  odds_history: number[];
  raw_implied_pct: number;
  no_vig_pct: number;
  margin_pct: number;
  model_win_pct: number;
  fair_odds: number;
  edge_pct: number;
  signal_label: "LEAN" | "STEAM" | "NEUTRAL";
  empirical_win_pct: number | null;
  last_fetched_at: string;
  grade_status: GradeStatus;
  winning_odds: number | null;
  final_score_label: string | null;
}

export function buildLineFeatures(
  ticks: RawTick[],
  results: RawResult[],
  gradedOutcomes: RawGradedOutcome[] = [],
  nowMs: number = 0
): LineFeature[] {
  const sorted = [...ticks].sort(
    (a, b) => new Date(a.fetched_at).getTime() - new Date(b.fetched_at).getTime()
  );

  const grouped = new Map<string, RawTick[]>();
  const latestPairOdds = new Map<string, { over?: number; under?: number }>();

  for (const row of sorted) {
    if (row.bookmaker !== "Dafabet") continue;
    const key = `${row.match_id}__${Number(row.point).toFixed(2)}__${row.outcome_name}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);

    const pairKey = `${row.match_id}__${Number(row.point).toFixed(2)}`;
    const pair = latestPairOdds.get(pairKey) ?? {};
    if (row.outcome_name === "Over") pair.over = Number(row.odds);
    if (row.outcome_name === "Under") pair.under = Number(row.odds);
    latestPairOdds.set(pairKey, pair);
  }

  const gradedMap = new Map<string, RawResult>();
  for (const r of results) {
    gradedMap.set(r.match_id, r);
  }

  const outcomeByLineKey = new Map<string, RawGradedOutcome>();
  for (const g of gradedOutcomes) {
    outcomeByLineKey.set(
      `${g.match_id}__${Number(g.point).toFixed(2)}__${g.outcome_name}`,
      g
    );
  }

  const settledNonPush = gradedOutcomes.filter((g) => g.grade_status !== "PUSH");
  const totalSettledWinners = settledNonPush.filter((g) => g.is_winner).length;
  const overallEmpiricalWinRate =
    settledNonPush.length > 0
      ? Number(((totalSettledWinners / settledNonPush.length) * 100).toFixed(1))
      : null;

  const features: LineFeature[] = [];
  for (const [key, list] of grouped.entries()) {
    const first = list[0];
    const last = list[list.length - 1];
    const oddsValues = list.map((x) => Number(x.odds));
    const openOdds = Number(first.odds);
    const currOdds = Number(last.odds);
    const minOdds = Math.min(...oddsValues);
    const maxOdds = Math.max(...oddsValues);
    const floatMove = Number((currOdds - openOdds).toFixed(3));
    const floatMovePct =
      openOdds > 0 ? Number((((currOdds - openOdds) / openOdds) * 100).toFixed(2)) : 0;
    const clvPct =
      currOdds > 0 ? Number((((openOdds - currOdds) / currOdds) * 100).toFixed(2)) : 0;
    const rawImpliedPct = currOdds > 0 ? Number((100 / currOdds).toFixed(1)) : 0;

    const commenceMs = new Date(first.commence_time).getTime();
    const hasClientClock = nowMs > 0 && !Number.isNaN(commenceMs);
    const minutesToKickoff = hasClientClock
      ? Math.round((commenceMs - nowMs) / 60000)
      : 9999;
    const isLiveWindow =
      hasClientClock && minutesToKickoff <= 0 && minutesToKickoff >= -150;

    const pairKey = `${first.match_id}__${Number(first.point).toFixed(2)}`;
    const pair = latestPairOdds.get(pairKey);
    let noVigPct = rawImpliedPct;
    let marginPct = 0;

    if (pair?.over && pair?.under && pair.over > 1 && pair.under > 1) {
      const impOver = 1 / pair.over;
      const impUnder = 1 / pair.under;
      const sumImp = impOver + impUnder;
      marginPct = Number(((sumImp - 1) * 100).toFixed(2));
      const sideImp = first.outcome_name === "Over" ? impOver : impUnder;
      noVigPct = Number(((sideImp / sumImp) * 100).toFixed(1));
    }

    const driftShift = Math.max(-5, Math.min(6, -floatMovePct * 0.75));
    const historyWeight =
      overallEmpiricalWinRate !== null && settledNonPush.length >= 10 ? 0.2 : 0;
    const baseAnchor =
      historyWeight > 0 && overallEmpiricalWinRate !== null
        ? noVigPct * (1 - historyWeight) + overallEmpiricalWinRate * historyWeight
        : noVigPct;
    const modelWinPct = Number(
      Math.max(5, Math.min(95, baseAnchor + driftShift)).toFixed(1)
    );
    const fairOdds = Number((100 / modelWinPct).toFixed(2));
    const edgePct = Number((modelWinPct - noVigPct).toFixed(1));
    const signalLabel: "LEAN" | "STEAM" | "NEUTRAL" =
      floatMovePct <= -2.0 ? "STEAM" : edgePct >= 2.0 ? "LEAN" : "NEUTRAL";

    const lookupKey = `${first.match_id}__${Number(first.point).toFixed(2)}__${first.outcome_name}`;
    const storedOutcome = outcomeByLineKey.get(lookupKey);
    const res = gradedMap.get(first.match_id);

    let gradeStatus: GradeStatus = "PENDING";
    let winningOdds: number | null = null;
    let finalScoreLabel: string | null = null;

    if (storedOutcome) {
      gradeStatus = storedOutcome.grade_status;
      winningOdds = storedOutcome.is_winner ? Number(storedOutcome.winning_odds) : null;
    }

    if (res) {
      finalScoreLabel = `${res.home_goals}-${res.away_goals} (${res.total_goals} goals)`;
      if (!storedOutcome) {
        const diff =
          first.outcome_name === "Over"
            ? Number(res.total_goals) - Number(first.point)
            : Number(first.point) - Number(res.total_goals);
        if (diff > 0) {
          gradeStatus = "WON";
          winningOdds = currOdds;
        } else if (diff < 0) {
          gradeStatus = "LOST";
        } else {
          gradeStatus = "PUSH";
        }
      }
    }

    features.push({
      key,
      match_id: first.match_id,
      league: first.sport || "Football",
      home_team: first.home_team,
      away_team: first.away_team,
      commence_time: first.commence_time,
      is_live_window: isLiveWindow,
      minutes_to_kickoff: minutesToKickoff,
      point: Number(first.point),
      outcome_name: first.outcome_name,
      open_odds: openOdds,
      curr_odds: currOdds,
      min_odds: minOdds,
      max_odds: maxOdds,
      float_move: floatMove,
      float_move_pct: floatMovePct,
      clv_pct: clvPct,
      snapshots: list.length,
      odds_history: oddsValues.slice(-12),
      raw_implied_pct: rawImpliedPct,
      no_vig_pct: noVigPct,
      margin_pct: marginPct,
      model_win_pct: modelWinPct,
      fair_odds: fairOdds,
      edge_pct: edgePct,
      signal_label: signalLabel,
      empirical_win_pct: overallEmpiricalWinRate,
      last_fetched_at: last.fetched_at,
      grade_status: gradeStatus,
      winning_odds: winningOdds,
      final_score_label: finalScoreLabel,
    });
  }

  return features.sort((a, b) => a.float_move_pct - b.float_move_pct);
}
