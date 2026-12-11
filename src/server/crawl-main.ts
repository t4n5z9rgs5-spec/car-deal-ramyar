import { resolve } from "node:path";
import { ensurePassword } from "./auth.js";
import { BlocketClient } from "./blocket.js";
import { CarinfoClient } from "./carinfo.js";
import { shouldChainCrawl } from "./chain.js";
import { openDatabase } from "./db.js";
import { crawlUntil } from "./jobs.js";
import { loadVapid } from "./push.js";

// Ett oväntat fel i en bakgrundsuppgift får inte fälla processen. Loggas, och jobbet fortsätter.
process.on("unhandledRejection", (reason) => console.log(`obehandlat fel: ${String((reason as Error)?.message ?? reason).slice(0, 300)}`));
process.on("uncaughtException", (error) => console.log(`oväntat fel: ${String(error?.message ?? error).slice(0, 300)}`));

const budgetMs = Number(process.env.CRAWL_BUDGET_MS ?? 5.5 * 60 * 60 * 1000);
const started = Date.now();
const dataDir = resolve(process.env.CARDEAL_DATA_DIR ?? "./data");
/** Starten får också ett tillfälligt fel. Försök igen i upp till tio minuter innan jobbet ger upp. */
async function startup<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 10) throw error;
      console.log(`start: ${label} misslyckades (${attempt}/10): ${String((error as Error)?.message ?? error).slice(0, 160)}`);
      await new Promise((r) => setTimeout(r, Math.min(60_000, 5000 * attempt)));
    }
  }
}
const db = await startup("databasen", () => openDatabase(resolve(dataDir, "cardeal.db")));
await startup("lösenord", () => ensurePassword(db, dataDir, process.env.CARDEAL_PASSWORD));
await startup("vapid", () => loadVapid(db, process.env.PUBLIC_URL ?? "https://car-deal.example"));
const blocket = new BlocketClient(Number(process.env.BLOCKET_GAP_MS ?? 450));
const carinfo = new CarinfoClient(dataDir, process.env.CARINFO_USERNAME ?? "", process.env.CARINFO_PASSWORD ?? "");

await crawlUntil(db, blocket, carinfo, started + budgetMs);

try {
const ranLongEnough = Date.now() - started > budgetMs * 0.8;
  let queued = 0;
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (repo && token) {
    const listed = await fetch(`https://api.github.com/repos/${repo}/actions/runs?status=queued&per_page=5`, {
      signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (listed.ok) {
      const body = (await listed.json()) as { total_count?: number };
      queued = body.total_count ?? 0;
    }
  }
  if (shouldChainCrawl({ ranLongEnough, queued }) && repo && token && process.env.CRAWL_CHAIN !== "0") {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/crawl.yml/dispatches`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME ?? "main" }),
    });
    console.log(`kedja ${response.status}`);
  } else {
    console.log(`ingen kedja, tid=${ranLongEnough} kö=${queued}`);
  }
} catch (error) {
  console.log(`kedja: fel ${String((error as Error)?.message ?? error).slice(0, 200)}`);
}
