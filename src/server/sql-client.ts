import { createClient, type Client, type InArgs, type Transaction } from "@libsql/client";

export type SqlValue = string | number | bigint | null;
type Runner = Pick<Client, "execute"> | Transaction;

/**
 * En tunn SQLite-yta. Lokalt är det en fil. Med TURSO_DATABASE_URL
 * är det samma SQL mot Turso, så omstart och sömn inte tappar tillstånd.
 */
export class Sql {
  constructor(private readonly runner: Runner) {}

  async exec(sql: string): Promise<void> {
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await this.runner.execute(statement);
    }
  }

  async get<T>(sql: string, ...args: SqlValue[]): Promise<T | undefined> {
    const result = await this.runner.execute({ sql, args: args as InArgs });
    return result.rows[0] as T | undefined;
  }

  async all<T>(sql: string, ...args: SqlValue[]): Promise<T[]> {
    const result = await this.runner.execute({ sql, args: args as InArgs });
    return result.rows as T[];
  }

  async run(sql: string, ...args: SqlValue[]): Promise<{ changes: number; lastInsertRowid: number }> {
    const result = await this.runner.execute({ sql, args: args as InArgs });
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
      await client.batch(
        statements.slice(i, i + chunk).map((statement) => ({ sql: statement.sql, args: statement.args as InArgs })),
        "write",
      );
    }
  }

  async transaction<T>(fn: (db: Sql) => Promise<T>): Promise<T> {
    const client = this.runner as Client;
    if (typeof client.transaction !== "function") return fn(this);
    const tx = await client.transaction("write");
    try {
      const result = await fn(new Sql(tx));
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }
}

