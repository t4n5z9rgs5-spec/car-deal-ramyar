import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { finishSweepRemovals, upsertListings } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";
import { DEFAULT_FILTER } from "../src/shared/filters.js";
import { queryDeals } from "../src/server/deals-query.js";
import {
  addFavorite, deleteSavedFilter, ensureUiTables, favoriteFor, listFavorites, listSavedFilters, MAX_SAVED_FILTERS, removeFavorite, saveFilter,
} from "../src/server/favorites.js";

function car(id: string, price = 150_000): MappedListing {
  return {
    id, regno: null, heading: `Volvo ${id}`, make: "Volvo", model: "V60", makeKey: "volvo", modelKey: "v60", spec: "2.0", year: 2018,
    mileageMil: 10_000, fuel: "Diesel", transmission: "Automatisk", drive: "awd", engineLiters: 2, engineToken: "d4", powerHp: 190,
    price, priceExVat: null, segment: "Privat", location: "Göteborg", orgName: null, url: `https://www.blocket.se/item/${id}`,
    image: null, publishedAt: Date.now() - 60_000, salesForm: 1,
  } as MappedListing;
}
const meta = (now = Date.now()) => ({ origin: "incremental" as const, sweepId: null, sliceKey: null, now });

test("favorit sparas, syns på kortet och kan tas bort", async () => {
  const db = await openDatabase(":memory:");
  await ensureUiTables(db);
  await upsertListings(db, [car("a"), car("b")], meta());
  await db.run("UPDATE listings SET needs_value = 0, unvalued_reason = NULL, net_profit = 20000, confidence = 80");
  assert.equal(await addFavorite(db, "a"), true);
  assert.equal(await addFavorite(db, "a"), true, "att spara två gånger är ofarligt");
  assert.equal(await addFavorite(db, "finnsinte"), false);
  const page = await queryDeals(db, DEFAULT_FILTER, 1);
  assert.equal(page.deals.find((d) => d.id === "a")?.isFavorite, true);
  assert.equal(page.deals.find((d) => d.id === "b")?.isFavorite, false);
  assert.equal((await listFavorites(db)).length, 1);
  await removeFavorite(db, "a");
  assert.equal((await listFavorites(db)).length, 0);
  assert.equal(await favoriteFor(db, "a"), null);
});

test("favoriter överlever omläsning av annonsen och visar prisändring", async () => {
  const db = await openDatabase(":memory:");
  await upsertListings(db, [car("a", 150_000)], meta(1_000_000));
  await addFavorite(db, "a", 1_100_000);
  await upsertListings(db, [car("a", 135_000)], meta(2_000_000));
  const [fav] = await listFavorites(db);
  assert.equal(fav.id, "a");
  assert.equal(fav.price, 135_000);
  assert.equal(fav.favorite?.priceAtAdd, 150_000);
  assert.equal(fav.favorite?.priceDelta, -15_000);
  assert.equal(fav.favorite?.gone, false);
  assert.equal(fav.favorite?.addedAt, 1_100_000, "tidpunkten ändras inte av omläsning");
});

test("favorit visar att annonsen är såld eller borttagen och finns kvar", async () => {
  const db = await openDatabase(":memory:");
  await upsertListings(db, [car("a")], { ...meta(1_000), sweepId: 1 });
  await addFavorite(db, "a");
  await db.run("UPDATE listings SET miss_count = 3, last_sweep_id = 0");
  const gone = await finishSweepRemovals(db, 2, Date.now() + 1000, 5_000);
  assert.equal(gone, 1);
  const [fav] = await listFavorites(db);
  assert.equal(fav.favorite?.gone, true);
  assert.equal(fav.favorite?.goneAt, 5_000);
  assert.equal(fav.isFavorite, true);
  assert.equal((await queryDeals(db, { ...DEFAULT_FILTER, view: "all" }, 1)).deals.length, 0, "borttagna syns inte i listan, men väl bland favoriter");
});

test("saknas annonsraden helt visas sparad rubrik i stället för att favoriten försvinner", async () => {
  const db = await openDatabase(":memory:");
  await upsertListings(db, [car("a")], meta());
  await addFavorite(db, "a");
  await db.run("DELETE FROM listings WHERE id = 'a'");
  const [fav] = await listFavorites(db);
  assert.equal(fav.id, "a");
  assert.equal(fav.heading, "Volvo a");
  assert.equal(fav.favorite?.gone, true);
});

test("sparade filter: spara, ersätta, lista, ta bort, och rensa frågesträngen", async () => {
  const db = await openDatabase(":memory:");
  const saved = await saveFilter(db, "  Under 20 000 mil ", "mileMax=20000&minProfit=20000&sort=drop&evil=1");
  assert.equal(saved.name, "Under 20 000 mil");
  assert.equal(saved.query, "minProfit=20000&mileMax=20000", "okända och ogiltiga delar tas bort");
  await saveFilter(db, "Under 20 000 mil", "mileMax=10000");
  const list = await listSavedFilters(db);
  assert.equal(list.length, 1);
  assert.equal(list[0].query, "mileMax=10000");
  await assert.rejects(() => saveFilter(db, "   ", "mileMax=1"));
  await deleteSavedFilter(db, list[0].id);
  assert.equal((await listSavedFilters(db)).length, 0);
  for (let i = 0; i < MAX_SAVED_FILTERS; i += 1) await saveFilter(db, `f${i}`, "");
  await assert.rejects(() => saveFilter(db, "ett till", ""), /högst/);
});
