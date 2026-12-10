import { coverageSnapshot, delayStats } from "./catalog.js";
import { kvGet, type Db } from "./kv.js";
import { cached } from "./ui-cache.js";

/** Status från databasen, så webben på Cloudflare ser avläsningen som körs på GitHub. */
export async function hostedStatus(db: Db) {
  const snap = await coverageSnapshot(db);
  const running = await db.get<{ pages: number; cursor_json: string }>(
    "SELECT pages, cursor_json FROM sweeps WHERE status = 'running' ORDER BY id DESC LIMIT 1",
  );
  const cursor = running ? (JSON.parse(running.cursor_json) as { index: number; slices: Array<{ label: string }>; pass: number }) : null;
  const gaps = await db.all("SELECT id, kind, detail, detected_at FROM gaps WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 12");
  const lastPoll = Number((await kvGet(db, "last_poll_ok_at")) ?? 0) || null;
  return {
    runtime: {
      phase: cursor ? "avläsning på GitHub" : "väntar på GitHub Actions",
      lastPollOkAt: lastPoll,
      lastPollNew: Number((await kvGet(db, "last_poll_new")) ?? 0),
      lastPollOverlap: (await kvGet(db, "seen_overlap")) === "1",
      lastError: null,
      requests: 0,
    },
    coverage: snap,
    ratio: snap.blocketTotal ? snap.active / snap.blocketTotal : null,
    delays: await cached(db, "delay_stats", 10 * 60_000, () => delayStats(db)),
    sweep: cursor
      ? { running: true, index: cursor.index, total: cursor.slices.length, pages: running?.pages ?? 0, label: cursor.slices[cursor.index]?.label ?? "", pass: cursor.pass }
      : { running: false, pages: 0, index: 0, total: 0, label: "", pass: 0 },
    gaps,
    lastSweepDoneAt: Number((await kvGet(db, "last_sweep_done_at")) ?? 0) || null,
    everCompletedSweep: (await kvGet(db, "ever_completed_sweep")) === "1",
  };
}
