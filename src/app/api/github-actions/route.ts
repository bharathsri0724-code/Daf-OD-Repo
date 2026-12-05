import { NextRequest, NextResponse } from "next/server";

const REPO = process.env.GITHUB_REPO || "bharathsri0724-code/Daf-OD-Repo";
const WORKFLOW_FILE = "dafabet-24x7-pipeline.yml";

function buildHeaders() {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

export async function GET() {
  try {
    const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=5`;
    const res = await fetch(url, {
      headers: buildHeaders(),
      cache: "no-store",
    });

    if (!res.ok) {
      return NextResponse.json({
        ok: false,
        repo: REPO,
        error: `GitHub API returned ${res.status}`,
        actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
        recentRuns: [],
        avgDurationSec: null,
      });
    }

    const data = await res.json();
    const rawRuns = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];

    const recentRuns = rawRuns.map((run: Record<string, unknown>) => {
      const startedMs = run.run_started_at ? Date.parse(String(run.run_started_at)) : NaN;
      const updatedMs = run.updated_at ? Date.parse(String(run.updated_at)) : NaN;
      const durationSec =
        Number.isFinite(startedMs) && Number.isFinite(updatedMs) && updatedMs >= startedMs
          ? Math.round((updatedMs - startedMs) / 1000)
          : null;
      return {
        id: run.id,
        runNumber: run.run_number,
        status: run.status,
        conclusion: run.conclusion,
        event: run.event,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        htmlUrl: run.html_url,
        durationSec,
      };
    });

    const completedDurations = recentRuns
      .filter((r: { status: unknown; durationSec: number | null }) => r.status === "completed" && typeof r.durationSec === "number")
      .map((r: { durationSec: number }) => r.durationSec);

    const avgDurationSec =
      completedDurations.length > 0
        ? Math.round(completedDurations.reduce((a: number, b: number) => a + b, 0) / completedDurations.length)
        : null;

    return NextResponse.json({
      ok: true,
      repo: REPO,
      actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
      hasToken: Boolean(process.env.GITHUB_TOKEN),
      latestRun: recentRuns[0] || null,
      recentRuns,
      avgDurationSec,
    });
  } catch (err) {
    return NextResponse.json({
      ok: false,
      repo: REPO,
      error: err instanceof Error ? err.message : "Failed to fetch GitHub Actions",
      actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
      recentRuns: [],
      avgDurationSec: null,
    });
  }
}

export async function POST(req: NextRequest) {
  if (!process.env.GITHUB_TOKEN) {
    return NextResponse.json(
      {
        ok: false,
        needsToken: true,
        message: "Add GITHUB_TOKEN (actions:write) in Vercel env vars to trigger runs remotely.",
        actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
      },
      { status: 400 }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action === "rerun" ? "rerun" : "dispatch";

    if (action === "rerun" && body?.runId) {
      const rerunUrl = `https://api.github.com/repos/${REPO}/actions/runs/${Number(body.runId)}/rerun-failed-jobs`;
      const res = await fetch(rerunUrl, {
        method: "POST",
        headers: buildHeaders(),
      });
      if (!res.ok) {
        const txt = await res.text();
        return NextResponse.json(
          { ok: false, message: `Re-run failed (${res.status}): ${txt.slice(0, 100)}` },
          { status: 400 }
        );
      }
      return NextResponse.json({ ok: true, message: "Re-running failed jobs..." });
    }

    const mode = body?.mode === "grade_only" ? "grade_only" : "full";
    const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        ...buildHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: "main",
        ...(mode === "grade_only" ? { inputs: { mode: "grade_only" } } : {}),
      }),
    });

    if (!res.ok) {
      // Fallback without inputs if workflow YAML hasn't defined workflow_dispatch.inputs yet
      const fallbackRes = await fetch(url, {
        method: "POST",
        headers: {
          ...buildHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main" }),
      });
      if (!fallbackRes.ok) {
        const txt = await fallbackRes.text();
        return NextResponse.json(
          { ok: false, message: `Dispatch failed (${fallbackRes.status}): ${txt.slice(0, 100)}` },
          { status: 400 }
        );
      }
    }

    return NextResponse.json({
      ok: true,
      message: mode === "grade_only" ? "Dispatched Grade-Only sweep!" : "Dispatched Full 24x7 Pipeline!",
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, message: err instanceof Error ? err.message : "Dispatch error" },
      { status: 500 }
    );
  }
}
