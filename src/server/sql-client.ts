import { createClient, type Client, type InArgs, type Transaction } from "@libsql/client";

export type SqlValue = string | number | bigint | null;
type Runner = Pick<Client, "execute"> | Transaction;

/** Fel som går över av sig själva: nätverk, serverfel och Turso som tillfälligt tappar disken. */
export function isTransient(error: unknown): boolean {
  const e = error as { code?: string; message?: string; cause?: unknown } | undefined;
  const text = `${e?.code ?? ""} ${e?.message ?? ""} ${(e?.cause as { code?: string; message?: string } | undefined)?.code ?? ""} ${
    (e?.cause as { message?: string } | undefined)?.message ?? ""
  }`;
  return /SQLITE_IOERR|SQLITE_BUSY|SQLITE_PROTOCOL|SQLITE_NOMEM|SQLITE_CANTOPEN|fetch failed|other side closed|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|STREAM_EXPIRED|SERVER_ERROR|HRANA|WebSocket|network|timed? ?out|timeout|aborted|status 5\d\d|HTTP 5\d\d|Bad Gateway|Service Unavailable|Gateway Time-?out|overloaded|too many requests|status 429|database is locked/i.test(
    text,
  );
}

export const retryPolicy = { delaysMs: [500, 1000, 2000, 4000, 8000, 15000, 30000, 30000], sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
export const dbStats = { calls: 0, ms: 0, retries: 0, timeouts: 0 };
/**
 * Ett anrop som aldrig får svar (tappad anslutning utan fel) får inte hänga avläsningen för alltid.
 * Efter tidsgränsen räknas det som ett tillfälligt fel och görs om.
 */
export const dbTimeout = { ms: Number(process.env.DB_CALL_TIMEOUT_MS ?? 60_000) };

export function withTimeout<T>(label: string, promise: Promise<T>, ms = dbTimeout.ms): Promise<T> {
  if (!(ms > 0)) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      dbStats.timeouts += 1;
      reject(new Error(`timeout: databasen svarade inte inom ${Math.round(ms / 1000)} s (${label})`));
    }, ms);
  });
  // Det övergivna anropet kan falla senare; det får inte bli ett obehandlat fel.
  promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Kör om vid tillfälliga fel, med växande paus. Andra fel kastas direkt. */
export async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      const result = await fn();
      dbStats.calls += 1;
      dbStats.ms += Date.now() - started;
      return result;
    } catch (error) {
      dbStats.ms += Date.now() - started;
      if (!isTransient(error) || attempt >= retryPolicy.delaysMs.length) throw error;
      dbStats.retries += 1;
      const wait = retryPolicy.delaysMs[attempt];
      console.log(`databasen: tillfälligt fel i ${label}, försöker igen om ${wait} ms (${attempt + 1}): ${String((error as Error)?.message ?? error).slice(0, 120)}`);
      await retryPolicy.sleep(wait);
    }
  }
}

/**
 * En tunn SQLite-yta. Lokalt är det en fil. Med TURSO_DATABASE_URL
 * är det samma SQL mot Turso, så omstart och sömn inte tappar tillstånd.
 */
export class Sql {
  constructor(private readonly runner: Runner) {}

  async exec(sql: string): Promise<void> {
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await withRetry("exec", () => withTimeout("exec", this.runner.execute(statement)));
    }
  }

  async get<T>(sql: string, ...args: SqlValue[]): Promise<T | undefined> {
    const result = await withRetry("sql", () => withTimeout("sql", this.runner.execute({ sql, args: args as InArgs })));
    return result.rows[0] as T | undefined;
  }

  async all<T>(sql: string, ...args: SqlValue[]): Promise<T[]> {
    const result = await withRetry("sql", () => withTimeout("sql", this.runner.execute({ sql, args: args as InArgs })));
    return result.rows as T[];
  }

  async run(sql: string, ...args: SqlValue[]): Promise<{ changes: number; lastInsertRowid: number }> {
    const result = await withRetry("sql", () => withTimeout("sql", this.runner.execute({ sql, args: args as InArgs })));
    return { changes: Number(result.rowsAffected ?? 0), lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
  }

  async batch(statements: Array<{ sql: string; args: SqlValue[] }>): Promise<void> {
    if (!statements.length) return;
    const client = this.runner as Client;
    if (typeof client.batch !== "function") {
      for (const statement of statements) await this.run(statement.sql, ...statement.args);
      return;
    }
    const chunk = 150;
    for (let i = 0; i < statements.length; i += chunk) {
      const part = statements.slice(i, i + chunk).map((statement) => ({ sql: statement.sql, args: statement.args as InArgs }));
      // En batch kan ha 150 skrivningar och tar längre tid. Ge den tre gånger så lång tid.
      await withRetry("batch", () => withTimeout("batch", client.batch(part, "write"), dbTimeout.ms * 3));
    }
  }

  async transaction<T>(fn: (db: Sql) => Promise<T>): Promise<T> {
    const client = this.runner as Client;
    if (typeof client.transaction !== "function") return fn(this);
    return withRetry("transaction", () =>
      withTimeout("transaction", this.runTransaction(client, fn), dbTimeout.ms * 3),
    );
  }

  private async runTransaction<T>(client: Client, fn: (db: Sql) => Promise<T>): Promise<T> {
    {
      const tx = await client.transaction("write");
      try {
        const result = await fn(new Sql(tx));
        await tx.commit();
        return result;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    }
  }
}

