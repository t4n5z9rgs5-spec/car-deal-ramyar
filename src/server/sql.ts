import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "@libsql/client";
import { Sql } from "./sql-client.js";

export { Sql } from "./sql-client.js";
export type { SqlValue } from "./sql-client.js";

export async function openSql(target: string, schema: string): Promise<Sql> {
  const url = resolveUrl(target);
  if (url.startsWith("file:")) {
    const path = filePath(url);
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  }
  const client = createClient(
    url.startsWith("libsql:")
      ? { url, authToken: process.env.TURSO_AUTH_TOKEN }
      : { url },
  );
  const db = new Sql(client);
  if (url.startsWith("file:")) await db.exec("PRAGMA foreign_keys = ON");
  await db.exec(schema);
  return db;
}

function resolveUrl(target: string): string {
  if (target.startsWith("libsql:") || target.startsWith("file:")) return target;
  if (target === ":memory:") return `file:${join(tmpdir(), `cardeal-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`)}`;
  return `file:${target}`;
}

function filePath(url: string): string {
  return url.slice("file:".length);
}
