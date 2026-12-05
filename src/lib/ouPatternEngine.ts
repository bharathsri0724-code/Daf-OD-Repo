export interface SettledOutcomeInput {
  match_id: string;
  outcome_name: string; // "Over" | "Under"
  point: number;
  closing_odds?: number | null;
  winning_odds?: number | null;
  grade_status: string; // "WON" | "LOST" | "PUSH" | "PENDING"
  is_winner?: boolean | null;
}

export interface UpcomingLineInput {
  match_id: string;
  sport?: string | null;
  home_team: string;
  away_team: string;
  commence_time: string;
  outcome_name: string; // "Over" | "Under"
  point: number;
  odds: number;
  paired_odds?: number | null;
}

export interface SignatureStat {
  signatureKey: string;
  outcome_name: string;
  point: number;
  odds: number;
  wins: number;
  losses: number;
  totalSettled: number;
  winRatioPct: number;
  impliedPct: number;
  edgePct: number;
}

export interface PatternMatchAlert {
  alertId: string;
  match_id: string;
  home_team: string;
  away_team: string;
  commence_time: string;
  hoursToKickoff: number;
  windowTag: "PRE_12H" | "PRE_24H";
  outcome_name: string;
  point: number;
  odds: number;
  paired_odds?: number | null;
  wins: number;
  losses: number;
  totalSettled: number;
  winRatioPct: number;
  edgePct: number;
}

export function makeSignatureKey(outcomeName: string, point: number, odds: number): string {
  const normSide = outcomeName.toLowerCase() === "under" ? "Under" : "Over";
  return `${normSide}|${Number(point).toFixed(2)}|${Number(odds).toFixed(2)}`;
}

export function computeSignatureStats(
  settledRows: SettledOutcomeInput[],
  minSettled = 3,
  minWinRatioPct = 58
): Map<string, SignatureStat> {
  const tally = new Map<
    string,
    { outcome_name: string; point: number; odds: number; wins: number; losses: number }
  >();

  for (const row of settledRows) {
    const status = (row.grade_status || "").toUpperCase();
    if (status !== "WON" && status !== "LOST") continue;
    const rawOdds = Number(row.closing_odds ?? row.winning_odds ?? 0);
    if (!Number.isFinite(rawOdds) || rawOdds <= 1) continue;

    const normSide = row.outcome_name?.toLowerCase() === "under" ? "Under" : "Over";
    const normPoint = Number(row.point);
    const normOdds = Number(rawOdds.toFixed(2));
    const key = makeSignatureKey(normSide, normPoint, normOdds);

    const cur = tally.get(key) ?? {
      outcome_name: normSide,
      point: normPoint,
      odds: normOdds,
      wins: 0,
      losses: 0,
    };
    if (status === "WON" || row.is_winner) {
      cur.wins += 1;
    } else {
      cur.losses += 1;
    }
    tally.set(key, cur);
  }

  const statsMap = new Map<string, SignatureStat>();
  for (const [key, item] of tally.entries()) {
    const totalSettled = item.wins + item.losses;
    if (totalSettled < minSettled) continue;
    const winRatioPct = Number(((100 * item.wins) / totalSettled).toFixed(1));
    if (winRatioPct < minWinRatioPct) continue;
    const impliedPct = Number((100 / item.odds).toFixed(1));
    const edgePct = Number((winRatioPct - impliedPct).toFixed(1));
    statsMap.set(key, {
      signatureKey: key,
      outcome_name: item.outcome_name,
      point: item.point,
      odds: item.odds,
      wins: item.wins,
      losses: item.losses,
      totalSettled,
      winRatioPct,
      impliedPct,
      edgePct,
    });
  }

  return statsMap;
}

export function findPrematchPatternAlerts(
  upcomingLines: UpcomingLineInput[],
  settledRows: SettledOutcomeInput[],
  nowMs: number,
  windowHours: 12 | 24 = 24,
  minSettled = 3,
  minWinRatioPct = 58
): PatternMatchAlert[] {
  const statsMap = computeSignatureStats(settledRows, minSettled, minWinRatioPct);
  const alerts: PatternMatchAlert[] = [];
  const seen = new Set<string>();

  for (const line of upcomingLines) {
    const kickoffMs = new Date(line.commence_time).getTime();
    if (Number.isNaN(kickoffMs)) continue;
    const diffMs = kickoffMs - nowMs;
    if (diffMs <= 0 || diffMs > windowHours * 3600 * 1000) continue;

    const normSide = line.outcome_name?.toLowerCase() === "under" ? "Under" : "Over";
    const normOdds = Number(Number(line.odds).toFixed(2));
    const key = makeSignatureKey(normSide, Number(line.point), normOdds);
    const stat = statsMap.get(key);
    if (!stat) continue;

    const alertId = `${line.match_id}:${key}`;
    if (seen.has(alertId)) continue;
    seen.add(alertId);

    const hoursToKickoff = Number((diffMs / 3600000).toFixed(1));
    alerts.push({
      alertId,
      match_id: line.match_id,
      home_team: line.home_team,
      away_team: line.away_team,
      commence_time: line.commence_time,
      hoursToKickoff,
      windowTag: hoursToKickoff <= 12 ? "PRE_12H" : "PRE_24H",
      outcome_name: normSide,
      point: Number(line.point),
      odds: normOdds,
      paired_odds: line.paired_odds ?? null,
      wins: stat.wins,
      losses: stat.losses,
      totalSettled: stat.totalSettled,
      winRatioPct: stat.winRatioPct,
      edgePct: stat.edgePct,
    });
  }

  return alerts.sort(
    (a, b) => b.winRatioPct - a.winRatioPct || a.hoursToKickoff - b.hoursToKickoff
  );
}

export function buildPatternAccumulatorLegs(
  alerts: PatternMatchAlert[],
  maxLegs = 6,
  minTargetOdds = 10
) {
  const chosen: PatternMatchAlert[] = [];
  const usedMatches = new Set<string>();
  let runningOdds = 1;

  for (const a of alerts) {
    if (usedMatches.has(a.match_id)) continue;
    if (!Number.isFinite(a.odds) || a.odds <= 1) continue;
    usedMatches.add(a.match_id);
    chosen.push(a);
    runningOdds *= a.odds;
    if (runningOdds >= minTargetOdds || chosen.length >= maxLegs) break;
  }

  const combinedOdds =
    chosen.length === 0 ? 0 : Number(runningOdds.toFixed(2));
  const jointWinRatioPct =
    chosen.length === 0
      ? 0
      : Number(
          (chosen.reduce((acc, x) => acc * (x.winRatioPct / 100), 1) * 100).toFixed(1)
        );

  return { legs: chosen, combinedOdds, jointWinRatioPct };
}
