import { parseFilter, filterToParams } from "../shared/filters.js";
import type { DealCard, FavoriteInfo } from "../shared/types.js";
import { toCard } from "./catalog.js";
import { CARD_COLUMNS, favoriteInfo } from "./deals-query.js";
import { getSettings, type Db } from "./kv.js";
import { UI_TABLES } from "./ui-schema.js";

const ready = new WeakSet<object>();

/** Skapar favorit- och filtertabellerna om de saknas. Körs en gång per databas och instans. */
export async function ensureUiTables(db: Db): Promise<void> {
  if (ready.has(db)) return;
  await db.exec(UI_TABLES);
  ready.add(db);
}

export const MAX_FAVORITES = 500;
export const MAX_SAVED_FILTERS = 30;

/** Sparar en bil som favorit. Returnerar false om annonsen inte finns. */
export async function addFavorite(db: Db, id: string, now = Date.now()): Promise<boolean> {
  const row = await db.get<{ id: string; price: number | null; heading: string | null; url: string | null; image: string | null }>(
    "SELECT id, price, heading, url, image FROM listings WHERE id = ?", id,
  );
  if (!row) return false;
  const count = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM favorites");
  const exists = await db.get("SELECT 1 AS x FROM favorites WHERE listing_id = ?", id);
  if (!exists && Number(count?.n ?? 0) >= MAX_FAVORITES) throw new Error(`Du kan ha högst ${MAX_FAVORITES} favoriter`);
  await db.run(
    `INSERT INTO favorites(listing_id, added_at, price_at_add, heading, url, image) VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(listing_id) DO NOTHING`,
    row.id, now, row.price ?? null, row.heading ?? null, row.url ?? null, row.image ?? null,
  );
  return true;
}

export async function removeFavorite(db: Db, id: string): Promise<void> {
  await db.run("DELETE FROM favorites WHERE listing_id = ?", id);
}

export async function favoriteFor(db: Db, id: string): Promise<FavoriteInfo | null> {
  const row = await db.get<Record<string, any>>(
    `SELECT f.added_at, f.price_at_add, l.price, l.status, l.gone_at
     FROM favorites f LEFT JOIN listings l ON l.id = f.listing_id WHERE f.listing_id = ?`, id,
  );
  return row ? favoriteInfo(row) : null;
}

/**
 * Alla favoriter, nyast sparad först. Bilens kort hämtas från listings, så pris och värdering är aktuella.
 * Om annonsraden mot förmodan saknas visas det som sparades när hjärtat trycktes.
 */
export async function listFavorites(db: Db): Promise<DealCard[]> {
  const settings = await getSettings(db);
  const rows = await db.all<Record<string, any>>(
    `SELECT f.listing_id AS fav_id, f.added_at, f.price_at_add, f.heading AS fav_heading, f.url AS fav_url, f.image AS fav_image,
            l.status, l.gone_at, ${CARD_COLUMNS.split(", ").map((c) => `l.${c} AS ${c}`).join(", ")}
     FROM favorites f LEFT JOIN listings l ON l.id = f.listing_id
     ORDER BY f.added_at DESC LIMIT ?`,
    MAX_FAVORITES,
  );
  return rows.map((row) => {
    const missing = row.id == null;
    const base: Record<string, any> = missing
      ? { id: row.fav_id, heading: row.fav_heading ?? "Annonsen finns inte längre", url: row.fav_url, image: row.fav_image, price: row.price_at_add, needs_value: 0, status: "gone" }
      : row;
    return { ...toCard(base, settings.taxModel), isFavorite: true, favorite: favoriteInfo({ ...row, price: missing ? null : row.price, status: missing ? "gone" : row.status }) };
  });
}

// ---------- Sparade filter ----------

export type SavedFilter = { id: number; name: string; query: string; createdAt: number };

export async function listSavedFilters(db: Db): Promise<SavedFilter[]> {
  const rows = await db.all<{ id: number; name: string; query: string; created_at: number }>(
    "SELECT id, name, query, created_at FROM saved_filters ORDER BY created_at ASC",
  );
  return rows.map((row) => ({ id: Number(row.id), name: row.name, query: row.query, createdAt: Number(row.created_at) }));
}

/** Sparar eller ersätter ett filter med samma namn. Frågesträngen rensas via samma tolkning som API:t använder. */
export async function saveFilter(db: Db, name: string, query: string, now = Date.now()): Promise<SavedFilter> {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!clean) throw new Error("Ge filtret ett namn");
  const normalized = filterToParams(parseFilter(new URLSearchParams(query))).toString();
  const exists = await db.get("SELECT 1 AS x FROM saved_filters WHERE name = ?", clean);
  if (!exists) {
    const count = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM saved_filters");
    if (Number(count?.n ?? 0) >= MAX_SAVED_FILTERS) throw new Error(`Du kan spara högst ${MAX_SAVED_FILTERS} filter`);
  }
  await db.run(
    `INSERT INTO saved_filters(name, query, created_at) VALUES(?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET query = excluded.query`,
    clean, normalized, now,
  );
  const row = await db.get<{ id: number; name: string; query: string; created_at: number }>(
    "SELECT id, name, query, created_at FROM saved_filters WHERE name = ?", clean,
  );
  return { id: Number(row!.id), name: row!.name, query: row!.query, createdAt: Number(row!.created_at) };
}

export async function deleteSavedFilter(db: Db, id: number): Promise<void> {
  await db.run("DELETE FROM saved_filters WHERE id = ?", id);
}
