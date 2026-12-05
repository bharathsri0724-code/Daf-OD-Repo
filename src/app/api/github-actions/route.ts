import { NextResponse } from "next/server";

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
    const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`;
    const res = await fetch(url, {
      headers: buildHeaders(),
      cache: "no-store",
    });

    if (!res.ok) {
      return NextResponse.json(
        {
          ok: false,
          repo: REPO,
          error: `GitHub API returned ${res.status}`,
          actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
        },
        { status: 200 }
      );
    }

    const data = await res.json();
    const run = Array.isArray(data?.workflow_runs) ? data.workflow_runs[0] : null;

    return NextResponse.json({
      ok: true,
      repo: REPO,
      actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
      hasToken: Boolean(process.env.GITHUB_TOKEN),
      latestRun: run
        ? {
            id: run.id,
            runNumber: run.run_number,
            status: run.status,
            conclusion: run.conclusion,
            event: run.event,
            createdAt: run.created_at,
            updatedAt: run.updated_at,
            htmlUrl: run.html_url,
          }
        : null,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        repo: REPO,
        error: err instanceof Error ? err.message : "Failed to fetch GitHub Actions",
        actionsUrl: `https://github.com/${REPO}/actions/workflows/${WORKFLOW_FILE}`,
      },
      { status: 200 }
    );
  }
}

export async function POST() {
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
    const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        ...buildHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });

    if (!res.ok) {
      const txt = await res.text();
      return NextResponse.json(
        { ok: false, message: `Dispatch failed (${res.status}): ${txt.slice(0, 120)}` },
        { status: 400 }
      );
    }

    return NextResponse.json({
      ok: true,
      message: "Dispatched Dafabet 24x7 Pipeline on main.",
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, message: err instanceof Error ? err.message : "Dispatch error" },
      { status: 500 }
    );
  }
}
