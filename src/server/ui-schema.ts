/**
 * Tabeller för appens egna delar: favoriter och sparade filter.
 * Bara additivt (CREATE ... IF NOT EXISTS). Avläsningen rör inte dessa tabeller,
 * så favoriter finns kvar även när annonser läses om, prissätts om eller försvinner.
 */
export const UI_TABLES = `
CREATE TABLE IF NOT EXISTS favorites (
  listing_id TEXT PRIMARY KEY,
  added_at INTEGER NOT NULL,
  price_at_add INTEGER,
  heading TEXT,
  url TEXT,
  image TEXT
);

CREATE TABLE IF NOT EXISTS saved_filters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  query TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_fav_added ON favorites(added_at)
`;

/**
 * Index för sortering på stabila kolumner. Pris, miltal och årsmodell ändras sällan,
 * så de kostar nästan ingenting att underhålla under avläsningen.
 */
export const UI_INDEXES = `
CREATE INDEX IF NOT EXISTS ix_ui_newest ON listings(status, published_at);
CREATE INDEX IF NOT EXISTS ix_ui_price ON listings(status, price);
CREATE INDEX IF NOT EXISTS ix_ui_mileage ON listings(status, mileage_mil);
CREATE INDEX IF NOT EXISTS ix_ui_year ON listings(status, year)
`;
