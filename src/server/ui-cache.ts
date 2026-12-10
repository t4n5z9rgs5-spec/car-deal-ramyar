import { kvGet, kvSet, type Db } from "./kv.js";

const memory = new Map<string, { at: number; value: unknown }>();

/**
 * Sparar ett dyrt svar en stund, i minnet och i kv. Statussidan läser annars hela annonstabellen
 * varje gång den hämtas, vilket både går långsamt och äter radläsningar i Turso.
 */
export async function cached<T>(db: Db, key: string, ttlMs: number, compute: () => Promise<T>, now = Date.now()): Promise<T> {
  const hit = memory.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as T;
  const raw = await kvGet(db, `ui_cache_${key}`);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { at: number; value: T };
      if (now - parsed.at < ttlMs) {
        memory.set(key, parsed);
        return parsed.value;
      }
    } catch {
      // räkna om nedan
    }
  }
  const value = await compute();
  const entry = { at: now, value };
  memory.set(key, entry);
  await kvSet(db, `ui_cache_${key}`, JSON.stringify(entry)).catch(() => undefined);
  return value;
}

export function clearUiCache() {
  memory.clear();
}
