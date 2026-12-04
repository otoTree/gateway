import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { AppConfig } from "../config/env.js";
import { schema, type DatabaseSchema } from "./schema.js";

export type AppDatabase = PgDatabase<any, DatabaseSchema>;

export interface DatabaseConnection {
  db: AppDatabase;
  close(): Promise<void>;
}

export async function openDatabase(config: Pick<AppConfig, "databaseUrl" | "databaseMaxConnections" | "autoMigrate">): Promise<DatabaseConnection> {
  if (config.databaseUrl.startsWith("pglite://")) {
    const [{ PGlite }, { drizzle }, { migrate }] = await Promise.all([
      import("@electric-sql/pglite"),
      import("drizzle-orm/pglite"),
      import("drizzle-orm/pglite/migrator")
    ]);
    const target = config.databaseUrl.slice("pglite://".length);
    const client = target === "memory" || !target ? new PGlite() : new PGlite(resolve(target));
    const db = drizzle(client, { schema });
    if (config.autoMigrate) await migrate(db, { migrationsFolder: migrationsFolder() });
    return { db, close: () => client.close() };
  }

  const [{ default: postgres }, { drizzle }, { migrate }] = await Promise.all([
    import("postgres"),
    import("drizzle-orm/postgres-js"),
    import("drizzle-orm/postgres-js/migrator")
  ]);
  const client = postgres(config.databaseUrl, {
    max: config.databaseMaxConnections,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false
  });
  const db = drizzle(client, { schema });
  if (config.autoMigrate) await migrate(db, { migrationsFolder: migrationsFolder() });
  return { db, close: () => client.end({ timeout: 5 }) };
}

function migrationsFolder(): string {
  const candidates = [resolve(process.cwd(), "drizzle"), resolve(process.cwd(), "dist", "drizzle")];
  const folder = candidates.find((candidate) => existsSync(candidate));
  if (!folder) throw new Error("Database migration directory was not found.");
  return folder;
}
