import { runCron } from "../lib/cron.mjs";

/** Webhook retry sweep — mirrors `vercel.json` (02:30 UTC). */
export const config = { schedule: "30 2 * * *" };

export default async () => runCron("/api/cron/webhook-deliveries");
