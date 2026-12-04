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

export type GradeStatus = "WON" | "LOST" | "PUSH" | "PENDING";

export interface LineFeature {
  key: string;
  match_id: string;
  league: string;
  home_team: string;
  away_team: string;
  commence_time: string;
  point: number;
  outcome_name: string;
  open_odds: number;
  curr_odds: number;
  min_odds: number;
  max_odds: number;
  float_move: number;
  float_move_pct: number;
  snapshots: number;
  implied_pct: number;
  ai_win_pct: number;
  edge_pct: number;
  last_fetched_at: string;
  grade_status: GradeStatus;
  final_score_label: string | null;
}

export function buildLineFeatures(
  ticks: RawTick[],
  results: RawResult[]
): LineFeature[] {
  const sorted = [...ticks].sort(
    (a, b) => new Date(a.fetched_at).getTime() - new Date(b.fetched_at).getTime()
  );

  const grouped = new Map<string, RawTick[]>();
  for (const row of sorted) {
    if (row.bookmaker !== "Dafabet") continue;
    const key = `${row.match_id}__${row.point}__${row.outcome_name}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const gradedMap = new Map<string, RawResult>();
  for (const r of results) {
    gradedMap.set(r.match_id, r);
  }

  let wins = 0;
  let totalGraded = 0;
  for (const [, list] of grouped.entries()) {
    const first = list[0];
    const res = gradedMap.get(first.match_id);
    if (!res) continue;
    const diff =
      first.outcome_name === "Over"
        ? Number(res.total_goals) - Number(first.point)
        : Number(first.point) - Number(res.total_goals);
    if (diff > 0) {
      wins += 1;
      totalGraded += 1;
    } else if (diff < 0) {
      totalGraded += 1;
    }
  }

  const empiricalBaseRate = totalGraded >= 10 ? wins / totalGraded : 0.5;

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
    const impliedPct = currOdds > 0 ? Number((100 / currOdds).toFixed(1)) : 0;

    const steamBoost = Math.max(-8, Math.min(12, -floatMovePct * 1.15));
    const depthBoost = Math.min(3, list.length * 0.25);
    const rawAiWin = Math.max(
      15,
      Math.min(85, empiricalBaseRate * 100 + steamBoost + depthBoost)
    );
    const aiWinPct = Number(rawAiWin.toFixed(1));
    const edgePct = Number((aiWinPct - impliedPct).toFixed(1));

    const res = gradedMap.get(first.match_id);
    let gradeStatus: GradeStatus = "PENDING";
    let finalScoreLabel: string | null = null;
    if (res) {
      finalScoreLabel = `${res.home_goals}-${res.away_goals} (${res.total_goals} goals)`;
      const diff =
        first.outcome_name === "Over"
          ? Number(res.total_goals) - Number(first.point)
          : Number(first.point) - Number(res.total_goals);
      if (diff > 0) gradeStatus = "WON";
      else if (diff < 0) gradeStatus = "LOST";
      else gradeStatus = "PUSH";
    }

    features.push({
      key,
      match_id: first.match_id,
      league: first.sport || "Football",
      home_team: first.home_team,
      away_team: first.away_team,
      commence_time: first.commence_time,
      point: Number(first.point),
      outcome_name: first.outcome_name,
      open_odds: openOdds,
      curr_odds: currOdds,
      min_odds: minOdds,
      max_odds: maxOdds,
      float_move: floatMove,
      float_move_pct: floatMovePct,
      snapshots: list.length,
      implied_pct: impliedPct,
      ai_win_pct: aiWinPct,
      edge_pct: edgePct,
      last_fetched_at: last.fetched_at,
      grade_status: gradeStatus,
      final_score_label: finalScoreLabel,
    });
  }

  return features.sort((a, b) => a.float_move_pct - b.float_move_pct);
}
