export interface LiveRawTick {
  match_id: string;
  sport: string | null;
  home_team: string;
  away_team: string;
  commence_time: string | null;
  match_minute: number;
  current_home_goals: number;
  current_away_goals: number;
  bookmaker: string;
  outcome_name: string;
  point: number;
  odds: number;
  fetched_at: string;
}

export interface LiveLineFeature {
  key: string;
  match_id: string;
  league: string;
  home_team: string;
  away_team: string;
  match_minute: number;
  score_label: string;
  current_total_goals: number;
  goals_needed_to_win: number;
  point: number;
  outcome_name: string;
  first_live_odds: number;
  curr_odds: number;
  live_move_pct: number;
  no_vig_pct: number;
  margin_pct: number;
  live_model_win_pct: number;
  fair_odds: number;
  edge_pct: number;
  volatility_flag: "NORMAL" | "HIGH_VIG" | "GOAL_SHOCK";
  snapshots: number;
  odds_history: number[];
  last_fetched_at: string;
}

function poissonPmf(k: number, lambda: number): number {
  if (k < 0 || lambda <= 0) return 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) {
    logP -= Math.log(i);
  }
  return Math.exp(logP);
}

function inPlayOverWinProb(
  point: number,
  currentGoals: number,
  lambdaRemaining: number
): number {
  const maxAdd = Math.max(15, Math.ceil(lambdaRemaining + 8 * Math.sqrt(Math.max(0.2, lambdaRemaining))));
  const singleProb = (pt: number): number => {
    const isWhole = Math.abs(pt - Math.floor(pt)) < 1e-6;
    let winProb = 0;
    for (let add = 0; add <= maxAdd; add++) {
      const finalGoals = currentGoals + add;
      if (isWhole ? finalGoals > Math.floor(pt) : finalGoals > pt) {
        winProb += poissonPmf(add, lambdaRemaining);
      }
    }
    return winProb;
  };

  const frac = Number((point % 1).toFixed(2));
  if (Math.abs(frac - 0.25) < 1e-6 || Math.abs(frac - 0.75) < 1e-6) {
    return 0.5 * (singleProb(point - 0.25) + singleProb(point + 0.25));
  }
  return singleProb(point);
}

export function buildLiveLineFeatures(ticks: LiveRawTick[]): LiveLineFeature[] {
  const sorted = [...ticks]
    .filter((t) => t.bookmaker?.toLowerCase() === "dafabet" && Number(t.odds) > 1.0)
    .sort((a, b) => new Date(a.fetched_at).getTime() - new Date(b.fetched_at).getTime());

  const grouped = new Map<string, LiveRawTick[]>();
  const latestPair = new Map<string, { over?: number; under?: number }>();

  for (const row of sorted) {
    const pt = Number(row.point);
    const ptKey = Number.isFinite(pt) ? pt.toFixed(2) : "0.00";
    const key = `${row.match_id}__${ptKey}__${row.outcome_name}`;
    const arr = grouped.get(key) ?? [];
    arr.push(row);
    grouped.set(key, arr);

    const pairKey = `${row.match_id}__${ptKey}`;
    const pair = latestPair.get(pairKey) ?? {};
    if (row.outcome_name === "Over") pair.over = Number(row.odds);
    if (row.outcome_name === "Under") pair.under = Number(row.odds);
    latestPair.set(pairKey, pair);
  }

  const out: LiveLineFeature[] = [];

  for (const [key, list] of grouped.entries()) {
    const first = list[0];
    const last = list[list.length - 1];
    const prev = list.length >= 2 ? list[list.length - 2] : last;

    const firstOdds = Number(first.odds);
    const currOdds = Number(last.odds);
    const prevOdds = Number(prev.odds);
    const liveMovePct = firstOdds > 1 ? ((currOdds - firstOdds) / firstOdds) * 100 : 0;
    const stepJumpPct = prevOdds > 1 ? Math.abs((currOdds - prevOdds) / prevOdds) * 100 : 0;

    const pt = Number(last.point);
    const ptKey = Number.isFinite(pt) ? pt.toFixed(2) : "0.00";
    const pair = latestPair.get(`${last.match_id}__${ptKey}`) ?? {};

    const rawImplied = (1 / currOdds) * 100;
    let noVigPct = rawImplied;
    let marginPct = 0;

    if (pair.over && pair.under && pair.over > 1 && pair.under > 1) {
      const invSum = 1 / pair.over + 1 / pair.under;
      marginPct = Math.max(0, (invSum - 1) * 100);
      noVigPct = ((1 / currOdds) / invSum) * 100;
    }

    const minute = Math.max(0, Math.min(95, Number(last.match_minute) || 0));
    const homeGoals = Number(last.current_home_goals) || 0;
    const awayGoals = Number(last.current_away_goals) || 0;
    const currentTotal = homeGoals + awayGoals;

    const remainingFraction = Math.max(0.04, (90 - Math.min(minute, 89)) / 90);
    const baseExpectedTotal = Math.max(pt, currentTotal + 1.2 * remainingFraction);
    const lambdaRemaining = Math.max(0.08, baseExpectedTotal * remainingFraction);

    const overProb = inPlayOverWinProb(pt, currentTotal, lambdaRemaining);
    const poissonSidePct =
      last.outcome_name === "Over" ? overProb * 100 : (1 - overProb) * 100;

    const blendedPct = Number(
      Math.max(2, Math.min(98, noVigPct * 0.7 + poissonSidePct * 0.3)).toFixed(1)
    );
    const fairOdds = Number((100 / blendedPct).toFixed(2));
    const edgePct = Number((((currOdds - fairOdds) / fairOdds) * 100).toFixed(1));

    let volatilityFlag: "NORMAL" | "HIGH_VIG" | "GOAL_SHOCK" = "NORMAL";
    if (stepJumpPct >= 20) volatilityFlag = "GOAL_SHOCK";
    else if (marginPct >= 13.5) volatilityFlag = "HIGH_VIG";

    const goalsNeededToWin =
      last.outcome_name === "Over"
        ? Math.max(0, Math.floor(pt) + 1 - currentTotal)
        : 0;

    out.push({
      key,
      match_id: last.match_id,
      league: last.sport?.trim() || "Football",
      home_team: last.home_team,
      away_team: last.away_team,
      match_minute: minute,
      score_label: `${homeGoals}-${awayGoals}`,
      current_total_goals: currentTotal,
      goals_needed_to_win: goalsNeededToWin,
      point: pt,
      outcome_name: last.outcome_name,
      first_live_odds: firstOdds,
      curr_odds: currOdds,
      live_move_pct: Number(liveMovePct.toFixed(1)),
      no_vig_pct: Number(noVigPct.toFixed(1)),
      margin_pct: Number(marginPct.toFixed(1)),
      live_model_win_pct: blendedPct,
      fair_odds: fairOdds,
      edge_pct: edgePct,
      volatility_flag: volatilityFlag,
      snapshots: list.length,
      odds_history: list.map((x) => Number(x.odds)).slice(-15),
      last_fetched_at: last.fetched_at,
    });
  }

  return out;
}
