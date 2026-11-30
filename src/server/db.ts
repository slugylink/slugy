import { PrismaClient } from "@prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { neonConfig } from "@neondatabase/serverless";
import { readReplicas } from "@prisma/extension-read-replicas";

// Query over HTTP instead of opening a WebSocket per invocation. This works
// unchanged in Node.js and in Cloudflare Workers (no `ws` polyfill needed).
neonConfig.poolQueryViaFetch = true;
// Workers and Node.js 22+ expose a global WebSocket. Set it explicitly so
// interactive transactions do not fall back to the Node-only `ws` package.
if (typeof WebSocket !== "undefined") {
  neonConfig.webSocketConstructor = WebSocket;
}

declare global {
  var prisma: PrismaClient | undefined;
}

function createPrismaClient(): PrismaClient {
  const adapter = new PrismaNeon({
    connectionString: process.env.DATABASE_URL!,
  });

  let client = new PrismaClient({ adapter, log: ["error"] });

  if (process.env.DATABASE_REPLICA_URL) {
    const replicaAdapter = new PrismaNeon({
      connectionString: process.env.DATABASE_REPLICA_URL,
    });
    const replicaClient = new PrismaClient({
      adapter: replicaAdapter,
      log: ["error"],
    });

    client = client.$extends(
      readReplicas({ replicas: [replicaClient] }),
    ) as unknown as PrismaClient;
  }

  return client;
}

export const db: PrismaClient = globalThis.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalThis.prisma = db;
}

export async function safeQuery<T>(
  queryFn: () => Promise<T>,
): Promise<T | null> {
  try {
    return await queryFn();
  } catch (error) {
    console.error("Database query error:", error);
    return null;
  }
}
