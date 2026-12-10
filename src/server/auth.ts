import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.js";

type Stored = { salt: string; hash: string };

export function ensurePassword(dir: string, fromEnv: string | undefined): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "password.json");
  if (fromEnv) {
    writeFileSync(file, JSON.stringify(hashPassword(fromEnv)), { mode: 0o600 });
    return;
  }
  if (existsSync(file)) return;
  const generated = randomBytes(9).toString("base64url");
  writeFileSync(file, JSON.stringify(hashPassword(generated)), { mode: 0o600 });
  writeFileSync(join(dir, "generated-password.txt"), `${generated}\n`, { mode: 0o600 });
  console.log(`Inget CARDEAL_PASSWORD satt. Ett lösenord skrevs till ${join(dir, "generated-password.txt")}`);
}

export function checkPassword(dir: string, password: string): boolean {
  const stored = JSON.parse(readFileSync(join(dir, "password.json"), "utf8")) as Stored;
  const actual = scryptSync(password, Buffer.from(stored.salt, "hex"), 32);
  const expected = Buffer.from(stored.hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createSession(db: Db): string {
  const token = randomBytes(24).toString("base64url");
  const expires = Date.now() + 30 * 86_400_000;
  db.prepare("INSERT INTO sessions(token, expires_at) VALUES(?, ?)").run(token, expires);
  return token;
}

export function validSession(db: Db, token: string | undefined): boolean {
  if (!token) return false;
  const row = db.prepare("SELECT expires_at FROM sessions WHERE token = ?").get(token) as
    | { expires_at: number }
    | undefined;
  if (!row) return false;
  if (row.expires_at < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    return false;
  }
  return true;
}

export function dropSession(db: Db, token: string | undefined) {
  if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

function hashPassword(password: string): Stored {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, Buffer.from(salt, "hex"), 32).toString("hex");
  return { salt, hash };
}
