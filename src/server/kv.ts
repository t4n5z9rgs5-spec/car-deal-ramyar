import { DEFAULT_SETTINGS, type Settings } from "../shared/types.js";
import type { Sql } from "./sql-client.js";

export type Db = Sql;

export async function kvGet(db: Db, key: string): Promise<string | null> {
  const row = await db.get<{ value: string }>("SELECT value FROM kv WHERE key = ?", key);
  return row?.value ?? null;
}

/** Nycklar som ofta får samma värde igen. Skrivs bara när värdet ändrats, så att Turso slipper en skrivning per minut. */
const SKIP_UNCHANGED = new Set(["blocket_total", "last_poll_pages", "last_poll_new", "incremental_cap", "seen_overlap", "blocket_blocked_until", "ever_completed_sweep"]);
const lastWritten = new WeakMap<object, Map<string, string>>();

export async function kvSet(db: Db, key: string, value: string) {
  if (SKIP_UNCHANGED.has(key)) {
    let seen = lastWritten.get(db);
    if (!seen) lastWritten.set(db, (seen = new Map()));
    if (seen.get(key) === value) return;
    await db.run(
      "INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value != excluded.value",
      key,
      value,
    );
    seen.set(key, value);
    return;
  }
  await db.run(
    "INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

const settingsCache = new WeakMap<object, { at: number; raw: string | null }>();
const SETTINGS_TTL_MS = 15_000;

/** Inställningarna ändras sällan. Mitt i ett svep räcker det att läsa dem var 15:e sekund. */
export async function getSettings(db: Db): Promise<Settings> {
  const cached = settingsCache.get(db);
  let raw: string | null;
  if (cached && Date.now() - cached.at < SETTINGS_TTL_MS) {
    raw = cached.raw;
  } else {
    raw = await kvGet(db, "settings");
    settingsCache.set(db, { at: Date.now(), raw });
  }
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  try {
    return { ...structuredClone(DEFAULT_SETTINGS), ...JSON.parse(raw) };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export async function saveSettings(db: Db, settings: Settings) {
  settingsCache.delete(db);
  await kvSet(db, "settings", JSON.stringify(settings));
}
