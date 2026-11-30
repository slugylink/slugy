import "dotenv/config";
import { defineConfig } from "prisma/config";

/**
 * Commands that never open a database connection. They only read the schema,
 * so they must not require a real `DATABASE_URL` — `prisma generate` runs from
 * the `postinstall` hook, which also fires in CI (Cloudflare Workers Builds)
 * where the database credentials are deliberately not available.
 */
const OFFLINE_COMMANDS = new Set(["generate", "validate", "format"]);

/** Obvious placeholder: nothing can connect to it by accident. */
const PLACEHOLDER_URL =
  "postgresql://placeholder:placeholder@localhost:5432/placeholder";

const command = process.argv[2] ?? "";
const databaseUrl = process.env.DATABASE_URL?.trim();

const datasourceUrl =
  databaseUrl || (OFFLINE_COMMANDS.has(command) ? PLACEHOLDER_URL : undefined);

if (!datasourceUrl) {
  throw new Error(
    `DATABASE_URL is not set, so \`prisma ${command}\` cannot run.\n` +
      "Set it in .env (local) or in the build/worker environment " +
      "(CI, Cloudflare). Only `prisma generate|validate|format` work " +
      "without it.",
  );
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: datasourceUrl,
  },
});
