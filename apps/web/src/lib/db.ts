import { newId, nowMs } from "@aiwork/core";
import postgres from "postgres";
import { assertProdEnv } from "./env";

export type SqlClient = ReturnType<typeof postgres>;

const g = globalThis as unknown as {
  __aiworkSql?: SqlClient;
};

export function getSql(): SqlClient {
  assertProdEnv();
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set");
  }
  if (!g.__aiworkSql) {
    g.__aiworkSql = postgres(process.env.DATABASE_URL, {
      max: 10,
      ssl: "require",
      connect_timeout: 10,
      idle_timeout: 20,
      prepare: false,
    });
  }
  return g.__aiworkSql;
}

export async function withTenantTx<T>(
  orgId: string,
  fn: (tx: SqlClient) => Promise<T>,
  sqlOverride?: SqlClient
): Promise<T> {
  const db = sqlOverride ?? getSql();
  return db.begin(async (tx) => {
    await tx`SELECT set_config('app.org_id', ${orgId}, true)`;
    return fn(tx as unknown as SqlClient);
  }) as Promise<T>;
}

export { newId, nowMs };
