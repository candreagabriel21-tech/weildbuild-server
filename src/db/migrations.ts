// WeildBuild server, schema application.
// Whoever holds a SQL connection applies db/schema.sql. The file is idempotent, so this is
// safe on a brand-new database and on one created by the previous version (its tables are
// left exactly as they are; only missing tables/columns are added).

import type { Pool } from "pg";
import { createLogger } from "../core/logger";

const log = createLogger("db");

let schemaSql: string | null = null;
export function getSchemaSql(): string {
  if (!schemaSql) {
    schemaSql = require("fs").readFileSync(require("path").join(__dirname, "schema.sql"), "utf8") as string;
  }
  return schemaSql;
}

/** Split SQL into statements, dropping comment lines first (so a leading comment never hides a statement). */
export function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Apply the schema. Returns the number of statements executed. */
export async function applySchema(run: (sql: string) => Promise<unknown>): Promise<number> {
  const statements = splitStatements(getSchemaSql());
  for (const statement of statements) await run(statement);
  log.info("schema is up to date", { statements: statements.length });
  return statements.length;
}

export async function applySchemaWithPool(pool: Pool): Promise<number> {
  return applySchema((sql) => pool.query(sql));
}
