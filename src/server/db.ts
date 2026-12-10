import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SETTINGS, type Settings } from "../shared/types.js";

export type Db = DatabaseSync;

export function openDatabase(file: string): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,
  regno TEXT,
  heading TEXT,
  make TEXT,
  model TEXT,
  make_key TEXT,
  model_key TEXT,
  spec TEXT,
  year INTEGER,
  mileage_mil INTEGER,
  fuel TEXT,
  transmission TEXT,
  drive TEXT,
  engine_liters REAL,
  engine_token TEXT,
  power_hp INTEGER,
  facts_hp INTEGER,
  facts_liters REAL,
  facts_drive TEXT,
  facts_gearbox TEXT,
  facts_model TEXT,
  price INTEGER,
  price_ex_vat INTEGER,
  segment TEXT,
  location TEXT,
  org_name TEXT,
  url TEXT,
  image TEXT,
  published_at INTEGER,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  origin TEXT,
  slice_key TEXT,
  last_sweep_id INTEGER,
  miss_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  gone_at INTEGER,
  needs_value INTEGER DEFAULT 1,
  valued_at INTEGER,
  comp_count INTEGER,
  comp_private INTEGER,
  comp_dealer INTEGER,
  blocket_value INTEGER,
  private_median INTEGER,
  dealer_median INTEGER,
  p25 INTEGER,
  p75 INTEGER,
  mileage_slope REAL,
  regression_used INTEGER,
  carinfo_private INTEGER,
  carinfo_company INTEGER,
  carinfo_accuracy TEXT,
  carinfo_at INTEGER,
  blended_value INTEGER,
  spread_pct REAL,
  confidence INTEGER,
  unvalued_reason TEXT,
  suspicious INTEGER DEFAULT 0,
  expected_sale INTEGER,
  net_profit INTEGER,
  margin_pct REAL,
  risk INTEGER,
  moms INTEGER,
  haircut_used REAL,
  engine_note TEXT,
  cost_rekond INTEGER,
  cost_reparationer INTEGER,
  cost_transport INTEGER,
  cost_garanti INTEGER,
  cost_forsaljning INTEGER,
  cost_ovrigt INTEGER,
  costs_custom INTEGER DEFAULT 0,
  haircut_override REAL,
  tax_override TEXT,
  notified_at INTEGER
);

CREATE TABLE IF NOT EXISTS price_history (
  listing_id TEXT,
  price INTEGER,
  seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS sweeps (
  id INTEGER PRIMARY KEY,
  status TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  blocket_total INTEGER,
  cursor_json TEXT,
  pages INTEGER DEFAULT 0,
  gaps INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS gaps (
  id INTEGER PRIMARY KEY,
  detected_at INTEGER,
  resolved_at INTEGER,
  kind TEXT,
  detail TEXT,
  slice_key TEXT
);

CREATE TABLE IF NOT EXISTS backtests (
  id INTEGER PRIMARY KEY,
  listing_id TEXT,
  gone_at INTEGER,
  last_price INTEGER,
  estimate INTEGER,
  abs_pct REAL,
  signed_pct REAL,
  days_listed INTEGER,
  segment TEXT,
  comp_count INTEGER,
  confidence INTEGER
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT,
  auth TEXT,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  code TEXT,
  text TEXT,
  created_at INTEGER,
  resolved_at INTEGER,
  pushed INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS carinfo_cache (
  regno TEXT PRIMARY KEY,
  facts_json TEXT,
  facts_at INTEGER,
  company INTEGER,
  private INTEGER,
  accuracy TEXT,
  similar_count INTEGER,
  valued_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS carinfo_queue (
  regno TEXT PRIMARY KEY,
  listing_id TEXT,
  reason TEXT,
  created_at INTEGER,
  published_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_pool ON listings(status, make_key, model_key, year);
CREATE INDEX IF NOT EXISTS ix_profit ON listings(status, net_profit, published_at);
CREATE INDEX IF NOT EXISTS ix_needs ON listings(needs_value, published_at);
CREATE INDEX IF NOT EXISTS ix_regno ON listings(regno);
CREATE INDEX IF NOT EXISTS ix_reason ON listings(status, unvalued_reason, published_at);
CREATE INDEX IF NOT EXISTS ix_price_hist ON price_history(listing_id, seen_at);
`;

export function kvGet(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function kvSet(db: Db, key: string, value: string) {
  db.prepare(
    "INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function getSettings(db: Db): Settings {
  const raw = kvGet(db, "settings");
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  try {
    return { ...structuredClone(DEFAULT_SETTINGS), ...JSON.parse(raw) };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(db: Db, settings: Settings) {
  kvSet(db, "settings", JSON.stringify(settings));
}
