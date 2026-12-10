import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvGet, kvSet, type Db } from "./db.js";

type Stored = { salt: string; hash: string };

/** Lösenordet ligger i databasen, så en omstart på en tom disk behåller inloggningen. */
export async function ensurePassword(db: Db, dir: string, fromEnv: string | undefined): Promise<void> {
  mkdirSync(dir, { recursive: true });
  if (fromEnv) {
    await kvSet(db, "password", JSON.stringify(hashPassword(fromEnv)));
    return;
  }
  if (await kvGet(db, "password")) return;
  const generated = randomBytes(9).toString("base64url");
  await kvSet(db, "password", JSON.stringify(hashPassword(generated)));
  writeFileSync(join(dir, "generated-password.txt"), `${generated}\n`, { mode: 0o600 });
  console.log(`Inget CARDEAL_PASSWORD satt. Ett lösenord skrevs till ${join(dir, "generated-password.txt")}`);
}

export async function checkPassword(db: Db, password: string): Promise<boolean> {
  const raw = await kvGet(db, "password");
  if (!raw) return false;
  const stored = JSON.parse(raw) as Stored;
  const actual = scryptSync(password, Buffer.from(stored.salt, "hex"), 32);
  const expected = Buffer.from(stored.hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createSession(db: Db): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const expires = Date.now() + 30 * 86_400_000;
  await db.run("INSERT INTO sessions(token, expires_at) VALUES(?, ?)", token, expires);
  return token;
}

export async function validSession(db: Db, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const row = await db.get<{ expires_at: number }>("SELECT expires_at FROM sessions WHERE token = ?", token);
  if (!row) return false;
  if (row.expires_at < Date.now()) {
    await db.run("DELETE FROM sessions WHERE token = ?", token);
    return false;
  }
  return true;
}

export async function dropSession(db: Db, token: string | undefined) {
  if (token) await db.run("DELETE FROM sessions WHERE token = ?", token);
}

function hashPassword(password: string): Stored {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, Buffer.from(salt, "hex"), 32).toString("hex");
  return { salt, hash };
}
