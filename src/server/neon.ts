import { neon } from "@neondatabase/serverless";
import { lazyFunction } from "@/lib/lazy";

function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  return url;
}

// Deferred so importing a route module during `next build` does not need a
// database URL. The first query still fails fast when it is missing.
export const primarySql = lazyFunction(() => neon(requireDatabaseUrl()));

export const replicaSql = lazyFunction(() =>
  process.env.DATABASE_REPLICA_URL
    ? neon(process.env.DATABASE_REPLICA_URL)
    : primarySql,
);

export const sql = replicaSql;
