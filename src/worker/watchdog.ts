/**
 * Vakthund. Körs var femte minut på Cloudflare. Ser till att det alltid finns en crawl-körning
 * på GitHub, så att ingen annons missas även om kedjan bryts.
 */
export interface RunInfo {
  id: number;
  status: string;
  created_at: string;
  run_started_at?: string;
}

export interface WatchdogInput {
  now: number;
  lastPollOkAt: number | null;
  blockedUntil: number | null;
  runs: RunInfo[];
}

export type WatchdogAction =
  | { kind: "ok"; reason: string }
  | { kind: "dispatch"; reason: string; cancel?: number[] };

const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const STALE_POLL_MS = 5 * 60_000;
/** Först när avläsningen stått stilla så här länge och körningen är minst lika gammal avbryts den. */
const HUNG_MS = 12 * 60_000;
/** Pausen mot Blocket får vara högst så här länge utan lyckad avläsning. Därefter startas en ny körning (på en annan körare), annars kan en körare som får 403 stå fast i timmar. */
const BLOCKED_GIVE_UP_MS = 45 * 60_000;

export function decideWatchdog(input: WatchdogInput): WatchdogAction {
  const active = input.runs.filter((run) => ACTIVE.has(run.status));
  const inProgress = active.filter((run) => run.status === "in_progress");
  const queued = active.filter((run) => run.status !== "in_progress");
  const pollAge = input.lastPollOkAt ? input.now - input.lastPollOkAt : Infinity;
  const blocked = input.blockedUntil != null && input.blockedUntil > input.now - 5 * 60_000;
  if (!active.length) return { kind: "dispatch", reason: "ingen körning pågår" };
  if (pollAge <= STALE_POLL_MS) return { kind: "ok", reason: "avläsningen är färsk" };
  if (blocked && pollAge <= BLOCKED_GIVE_UP_MS) return { kind: "ok", reason: "Blocket har pausat oss, vi väntar utan att byta identitet" };
  if (inProgress.length && pollAge > HUNG_MS) {
    const oldEnough = inProgress.every((run) => input.now - Date.parse(run.run_started_at ?? run.created_at) > HUNG_MS);
    if (oldEnough) {
      // Körningen lever men gör inget. Avbryt den och starta en ny. Är en redan köad kvar tar den över.
      return { kind: "dispatch", reason: "körningen har hängt sig", cancel: inProgress.map((run) => run.id) };
    }
  }
  return { kind: "ok", reason: queued.length ? "en körning väntar på sin tur" : "avläsningen sen, körning pågår" };
}

export interface WatchdogEnv {
  GH_TOKEN?: string;
  GITHUB_REPO?: string;
}

export async function runWatchdog(
  env: WatchdogEnv,
  read: (key: string) => Promise<string | null>,
  doFetch: typeof fetch = fetch,
  now = Date.now(),
): Promise<string> {
  const repo = env.GITHUB_REPO ?? "t4n5z9rgs5-spec/car-deal-ramyar";
  if (!env.GH_TOKEN) return "vakthund: GH_TOKEN saknas";
  const headers = {
    authorization: `Bearer ${env.GH_TOKEN}`,
    accept: "application/vnd.github+json",
    "user-agent": "car-deal-watchdog",
    "x-github-api-version": "2022-11-28",
  };
  const listed = await doFetch(`https://api.github.com/repos/${repo}/actions/workflows/crawl.yml/runs?per_page=10`, { headers });
  if (!listed.ok) return `vakthund: kunde inte lista körningar (${listed.status})`;
  const body = (await listed.json()) as { workflow_runs?: RunInfo[] };
  const pollRaw = await read("last_poll_ok_at");
  const blockedRaw = await read("blocket_blocked_until");
  const action = decideWatchdog({
    now,
    lastPollOkAt: pollRaw ? Number(pollRaw) : null,
    blockedUntil: blockedRaw ? Number(blockedRaw) : null,
    runs: body.workflow_runs ?? [],
  });
  if (action.kind === "ok") return `vakthund: inget att göra (${action.reason})`;
  for (const id of action.cancel ?? []) {
    await doFetch(`https://api.github.com/repos/${repo}/actions/runs/${id}/cancel`, { method: "POST", headers });
  }
  if (action.cancel?.length) await new Promise((resolve) => setTimeout(resolve, 5000));
  const response = await doFetch(`https://api.github.com/repos/${repo}/actions/workflows/crawl.yml/dispatches`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ ref: "main" }),
  });
  return `vakthund: startade ny körning (${action.reason}), GitHub ${response.status}`;
}
