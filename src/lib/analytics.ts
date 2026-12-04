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

function normalizeMatchId(id: string): string {
  return (id || "").trim().replace(/^dafabet_/i, "");
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)
    ? trimmed
    : `${trimmed}Z`;
  const ms = new Date(normalized).getTime();
  return Number.isNaN(ms) ? new Date(trimmed).getTime() : ms;
}

export function buildLineFeatures(
  ticks: RawTick[],
  results: RawResult[],
  gradedOutcomes: RawGradedOutcome[] = [],
  nowMs: number = 0
): LineFeature[] {
  const effectiveNow = nowMs > 0 ? nowMs : 0;

  const sorted = [...ticks]
    .filter((row) => row.bookmaker === "Dafabet" && Number(row.odds) > 1.0)
    .sort((a, b) => {
      const diff = parseTimestampMs(a.fetched_at) - parseTimestampMs(b.fetched_at);
      if (diff !== 0) return diff;
      return `${a.match_id}_${a.outcome_name}_${a.point}`.localeCompare(
        `${b.match_id}_${b.outcome_name}_${b.point}`
      );
    });

  const grouped = new Map<string, RawTick[]>();
  const latestPairOdds = new Map<string, { over?: number; under?: number }>();

  for (const row of sorted) {
    const pointNum = Number(row.point);
    const pointKey = Number.isFinite(pointNum) ? pointNum.toFixed(2) : "0.00";
    const key = `${row.match_id}__${pointKey}__${row.outcome_name}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);

    const oddsVal = Number(row.odds);
    const pairKey = `${row.match_id}__${pointKey}`;
    const pair = latestPairOdds.get(pairKey) ?? {};
    if (row.outcome_name === "Over") pair.over = oddsVal;
    if (row.outcome_name === "Under") pair.under = oddsVal;
    latestPairOdds.set(pairKey, pair);
  }

  const resultByMatchId = new Map<string, RawResult>();
  for (const r of results) {
    resultByMatchId.set(r.match_id, r);
    resultByMatchId.set(normalizeMatchId(r.match_id), r);
  }

  const outcomeByLineKey = new Map<string, RawGradedOutcome>();
  for (const g of gradedOutcomes) {
    const gPoint = Number.isFinite(Number(g.point))
      ? Number(g.point).toFixed(2)
      : "0.00";
    outcomeByLineKey.set(`${g.match_id}__${gPoint}__${g.outcome_name}`, g);
    outcomeByLineKey.set(
      `${normalizeMatchId(g.match_id)}__${gPoint}__${g.outcome_name}`,
      g
    );
  }

  const settledNonPush = gradedOutcomes.filter((g) => g.grade_status !== "PUSH");
  const totalSettledWinners = settledNonPush.filter((g) => g.is_winner).length;
  const hasReliableSample = settledNonPush.length >= 15;
  const overallEmpiricalWinRate = hasReliableSample
    ? Number(((totalSettledWinners / settledNonPush.length) * 100).toFixed(1))
    : null;

  const features: LineFeature[] = [];

  for (const [key, list] of grouped.entries()) {
    if (list.length === 0) continue;

    const last = list[list.length - 1];
    const kickoffMs = parseTimestampMs(last.commence_time);
    const preKickoffTicks = Number.isFinite(kickoffMs)
      ? list.filter((t) => {
          const fMs = parseTimestampMs(t.fetched_at);
          return Number.isFinite(fMs) && fMs <= kickoffMs;
        })
      : list;

    const openTick = preKickoffTicks[0] ?? list[0];
    const openOdds = Number(openTick.odds);
    const currOdds = Number(last.odds);

    const oddsValues = list.map((x) => Number(x.odds));
    const minOdds = Math.min(...oddsValues);
    const maxOdds = Math.max(...oddsValues);

    const floatMove = currOdds - openOdds;
    const floatMovePct =
      openOdds > 1.0 ? ((currOdds - openOdds) / openOdds) * 100 : 0;

    const pointNum = Number(last.point);
    const pointKey = Number.isFinite(pointNum) ? pointNum.toFixed(2) : "0.00";
    const pair = latestPairOdds.get(`${last.match_id}__${pointKey}`) ?? {};

    const rawImpliedPct = currOdds > 1.0 ? (1 / currOdds) * 100 : 0;
    const hasBothSides =
      typeof pair.over === "number" &&
      pair.over > 1.0 &&
      typeof pair.under === "number" &&
      pair.under > 1.0;

    let marginPct = 0;
    let noVigPct = rawImpliedPct;

    if (hasBothSides) {
      const invOver = 1 / (pair.over as number);
      const invUnder = 1 / (pair.under as number);
      const totalInv = invOver + invUnder;
      marginPct = Math.max(0, (totalInv - 1) * 100);
      const sideInv = 1 / currOdds;
      noVigPct = totalInv > 0 ? (sideInv / totalInv) * 100 : rawImpliedPct;
    }

    const driftAdjustment =
      list.length >= 3 ? Math.max(-4, Math.min(4, -floatMovePct * 0.35)) : 0;

    let modelWinPct = Math.max(1, Math.min(99, noVigPct + driftAdjustment));
    if (overallEmpiricalWinRate !== null) {
      modelWinPct = Number(
        (modelWinPct * 0.8 + overallEmpiricalWinRate * 0.2).toFixed(1)
      );
    } else {
      modelWinPct = Number(modelWinPct.toFixed(1));
    }

    const fairOdds =
      modelWinPct > 0 ? Number((100 / modelWinPct).toFixed(2)) : currOdds;
    const edgePct =
      fairOdds > 0 ? Number((((currOdds - fairOdds) / fairOdds) * 100).toFixed(1)) : 0;
    const clvPct =
      openOdds > 1.0
        ? Number((((openOdds - currOdds) / currOdds) * 100).toFixed(1))
        : 0;

    let signalLabel: "LEAN" | "STEAM" | "NEUTRAL" = "NEUTRAL";
    if (list.length >= 3 && floatMovePct <= -2.0) {
      signalLabel = "STEAM";
    } else if (list.length >= 3 && edgePct >= 2.0) {
      signalLabel = "LEAN";
    }

    const minutesToKickoff =
      effectiveNow > 0 && Number.isFinite(kickoffMs)
        ? Math.round((kickoffMs - effectiveNow) / 60000)
        : 9999;

    const normId = normalizeMatchId(last.match_id);
    const matchResult =
      resultByMatchId.get(last.match_id) ?? resultByMatchId.get(normId);
    const graded =
      outcomeByLineKey.get(key) ??
      outcomeByLineKey.get(`${normId}__${pointKey}__${last.outcome_name}`);

    const finalScoreLabel = matchResult
      ? `${matchResult.home_goals}-${matchResult.away_goals} (${matchResult.total_goals} goals)`
      : null;

    const isLiveWindow =
      !finalScoreLabel && minutesToKickoff <= 0 && minutesToKickoff >= -150;

    features.push({
      key,
      match_id: last.match_id,
      league: last.sport?.trim() || "Football",
      home_team: last.home_team,
      away_team: last.away_team,
      commence_time: last.commence_time,
      is_live_window: isLiveWindow,
      minutes_to_kickoff: minutesToKickoff,
      point: Number.isFinite(pointNum) ? pointNum : 0,
      outcome_name: last.outcome_name,
      open_odds: openOdds,
      curr_odds: currOdds,
      min_odds: minOdds,
      max_odds: maxOdds,
      float_move: floatMove,
      float_move_pct: floatMovePct,
      clv_pct: clvPct,
      snapshots: list.length,
      odds_history: oddsValues.slice(-12),
      raw_implied_pct: Number(rawImpliedPct.toFixed(1)),
      no_vig_pct: Number(noVigPct.toFixed(1)),
      margin_pct: Number(marginPct.toFixed(1)),
      model_win_pct: modelWinPct,
      fair_odds: fairOdds,
      edge_pct: edgePct,
      signal_label: signalLabel,
      empirical_win_pct: overallEmpiricalWinRate,
      last_fetched_at: last.fetched_at,
      grade_status: graded?.grade_status ?? "PENDING",
      winning_odds: graded?.winning_odds ?? null,
      final_score_label: finalScoreLabel,
    });
  }

  return features;
}
