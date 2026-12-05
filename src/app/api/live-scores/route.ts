import { NextResponse } from "next/server";

export interface LiveScoreItem {
  id: string;
  homeTeam: string;
  awayTeam: string;
  homeScore: string;
  awayScore: string;
  totalGoals: number;
  statusDetail: string;
  isLive: boolean;
  leagueName: string;
  source?: "Sofascore" | "ESPN";
}

const TEAM_ALIASES: Record<string, string> = {
  "tochigi uva": "tochigi city",
  "tochigi uva fc": "tochigi city",
  "tochigi city fc": "tochigi city",
};

function normalizeTeam(name: string): string {
  const raw = (name || "").toLowerCase().trim();
  const aliased = TEAM_ALIASES[raw] ?? raw;
  return aliased
    .replace(/\b(fc|cf|sc|ac|as|bk|fk|afc|ssc|ud|cd|sd|nk|gnk|b|u21|u23|ii)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function pairKey(home: string, away: string): string {
  return `${normalizeTeam(home)}__${normalizeTeam(away)}`;
}

async function fetchSofascoreScores(): Promise<LiveScoreItem[]> {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const urls = [
    "https://api.sofascore.com/api/v1/sport/football/events/live",
    `https://api.sofascore.com/api/v1/sport/football/scheduled-events/${todayUtc}`,
  ];

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    Referer: "https://www.sofascore.com/",
    Origin: "https://www.sofascore.com",
  };

  const out: LiveScoreItem[] = [];
  const seenIds = new Set<string>();

  for (const url of urls) {
    try {
      const res = await fetch(url, { headers, cache: "no-store" });
      if (!res.ok) continue;
      const data = await res.json();
      const events = Array.isArray(data?.events) ? data.events : [];

      for (const ev of events) {
        const id = String(ev?.id ?? "");
        if (!id || seenIds.has(id)) continue;

        const homeTeam = String(ev?.homeTeam?.name ?? "").trim();
        const awayTeam = String(ev?.awayTeam?.name ?? "").trim();
        const homeCur = ev?.homeScore?.current;
        const awayCur = ev?.awayScore?.current;
        if (!homeTeam || !awayTeam || homeCur === undefined || awayCur === undefined) {
          continue;
        }

        const statusType = String(ev?.status?.type ?? "").toLowerCase();
        const statusDesc = String(ev?.status?.description ?? "").trim();
        const isLive = statusType === "inprogress";
        const isFinished = statusType === "finished";
        if (!isLive && !isFinished) continue;

        seenIds.add(id);
        const homeScore = String(homeCur);
        const awayScore = String(awayCur);
        const totalGoals = (Number(homeCur) || 0) + (Number(awayCur) || 0);
        const leagueName = String(
          ev?.tournament?.uniqueTournament?.name ?? ev?.tournament?.name ?? "Football"
        );

        out.push({
          id: `sofa-${id}`,
          homeTeam,
          awayTeam,
          homeScore,
          awayScore,
          totalGoals,
          statusDetail: statusDesc || (isLive ? "LIVE" : "FT"),
          isLive,
          leagueName,
          source: "Sofascore",
        });
      }
    } catch {
      // Sofascore may block serverless IP occasionally; ESPN fallback still runs
    }
  }

  return out;
}

async function fetchEspnScores(): Promise<LiveScoreItem[]> {
  try {
    const res = await fetch(
      "https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?limit=200",
      { cache: "no-store" }
    );
    if (!res.ok) return [];

    const data = await res.json();
    const events: unknown[] = Array.isArray(data?.events) ? data.events : [];
    const scores: LiveScoreItem[] = [];

    for (const ev of events) {
      const eventObj = ev as Record<string, unknown>;
      const competitions = Array.isArray(eventObj?.competitions)
        ? eventObj.competitions
        : [];
      const comp = (competitions[0] ?? {}) as Record<string, unknown>;
      const competitors = Array.isArray(comp?.competitors)
        ? comp.competitors
        : [];

      const homeComp = competitors.find(
        (c) => (c as Record<string, unknown>)?.homeAway === "home"
      ) as Record<string, unknown> | undefined;
      const awayComp = competitors.find(
        (c) => (c as Record<string, unknown>)?.homeAway === "away"
      ) as Record<string, unknown> | undefined;

      const homeTeamObj = (homeComp?.team ?? {}) as Record<string, unknown>;
      const awayTeamObj = (awayComp?.team ?? {}) as Record<string, unknown>;

      const homeTeam = String(homeTeamObj?.displayName ?? homeTeamObj?.name ?? "");
      const awayTeam = String(awayTeamObj?.displayName ?? awayTeamObj?.name ?? "");
      if (!homeTeam || !awayTeam) continue;

      const homeScore = String(homeComp?.score ?? "0");
      const awayScore = String(awayComp?.score ?? "0");
      const totalGoals =
        (Number.parseInt(homeScore, 10) || 0) +
        (Number.parseInt(awayScore, 10) || 0);

      const statusObj = (comp?.status ?? eventObj?.status ?? {}) as Record<
        string,
        unknown
      >;
      const statusType = (statusObj?.type ?? {}) as Record<string, unknown>;
      const state = String(statusType?.state ?? "").toLowerCase();
      const statusDetail = String(
        statusType?.shortDetail ?? statusType?.detail ?? (state === "in" ? "LIVE" : "FT")
      );
      const isLive = state === "in";
      const isFinished = state === "post";
      if (!isLive && !isFinished) continue;

      const leagueObj = (eventObj?.season ?? {}) as Record<string, unknown>;
      const leagueName = String(leagueObj?.slug ?? "ESPN Soccer");

      scores.push({
        id: `espn-${String(eventObj?.id ?? `${homeTeam}-${awayTeam}`)}`,
        homeTeam,
        awayTeam,
        homeScore,
        awayScore,
        totalGoals,
        statusDetail,
        isLive,
        leagueName,
        source: "ESPN",
      });
    }

    return scores;
  } catch {
    return [];
  }
}

export async function GET() {
  const [sofaScores, espnScores] = await Promise.all([
    fetchSofascoreScores(),
    fetchEspnScores(),
  ]);

  const merged: LiveScoreItem[] = [...sofaScores];
  const seenPairs = new Set(sofaScores.map((s) => pairKey(s.homeTeam, s.awayTeam)));

  for (const item of espnScores) {
    const key = pairKey(item.homeTeam, item.awayTeam);
    if (!seenPairs.has(key)) {
      seenPairs.add(key);
      merged.push(item);
    }
  }

  return NextResponse.json(
    {
      scores: merged,
      counts: {
        sofascore: sofaScores.length,
        espn: espnScores.length,
        total: merged.length,
      },
    },
    { status: 200 }
  );
}
