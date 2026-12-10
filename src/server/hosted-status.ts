import { coverageSnapshot, delayStats } from "./catalog.js";
import { kvGet, type Db } from "./kv.js";
import { cached } from "./ui-cache.js";

/** Status från databasen, så webben på Cloudflare ser avläsningen som körs på GitHub. */
export async function hostedStatus(db: Db) {
  // Allt som inte hänger på varandra hämtas samtidigt. Varje fråga till Turso tar ett par hundra millisekunder.
  const [snap, running, gaps, lastPoll, lastNew, overlap, delays, lastSweep, ever] = await Promise.all([
    coverageSnapshot(db),
    db.get<{ pages: number; cursor_json: string }>("SELECT pages, cursor_json FROM sweeps WHERE status = 'running' ORDER BY id DESC LIMIT 1"),
    db.all("SELECT id, kind, detail, detected_at FROM gaps WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 12"),
    kvGet(db, "last_poll_ok_at"),
    kvGet(db, "last_poll_new"),
    kvGet(db, "seen_overlap"),
    cached(db, "delay_stats", 10 * 60_000, () => delayStats(db)),
    kvGet(db, "last_sweep_done_at"),
    kvGet(db, "ever_completed_sweep"),
  ]);
  const cursor = running ? (JSON.parse(running.cursor_json) as { index: number; slices: Array<{ label: string }>; pass: number }) : null;
  return {
    runtime: {
      phase: cursor ? "avläsning på GitHub" : "väntar på GitHub Actions",
      lastPollOkAt: Number(lastPoll ?? 0) || null,
      lastPollNew: Number(lastNew ?? 0),
      lastPollOverlap: overlap === "1",
      lastError: null,
      requests: 0,
    },
    coverage: snap,
    ratio: snap.blocketTotal ? snap.active / snap.blocketTotal : null,
    delays,
    sweep: cursor
      ? { running: true, index: cursor.index, total: cursor.slices.length, pages: running?.pages ?? 0, label: cursor.slices[cursor.index]?.label ?? "", pass: cursor.pass }
      : { running: false, pages: 0, index: 0, total: 0, label: "", pass: 0 },
    gaps,
    lastSweepDoneAt: Number(lastSweep ?? 0) || null,
    everCompletedSweep: ever === "1",
  };
}
