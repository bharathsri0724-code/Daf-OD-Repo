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
}

function normalizeTeam(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as|bk|fk|afc|ssc|ud|cd|sd|nk|gnk|b|u21|u23|ii)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function GET() {
  try {
    const res = await fetch(
      "https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?limit=200",
      { next: { revalidate: 30 } }
    );

    if (!res.ok) {
      return NextResponse.json({ scores: [] }, { status: 200 });
    }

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
        statusType?.shortDetail ?? statusType?.detail ?? statusType?.description ?? ""
      );

      const leagueObj = (eventObj?.league ?? {}) as Record<string, unknown>;
      const leagueName = String(leagueObj?.name ?? leagueObj?.abbreviation ?? "");

      scores.push({
        id: String(eventObj?.id ?? `${normalizeTeam(homeTeam)}_${normalizeTeam(awayTeam)}`),
        homeTeam,
        awayTeam,
        homeScore,
        awayScore,
        totalGoals,
        statusDetail,
        isLive: state === "in",
        leagueName,
      });
    }

    return NextResponse.json({ scores }, { status: 200 });
  } catch {
    return NextResponse.json({ scores: [] }, { status: 200 });
  }
}
