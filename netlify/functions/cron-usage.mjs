import { runCron } from "../lib/cron.mjs";

/** Daily usage rollover — mirrors `vercel.json` (02:15 UTC). */
export const config = { schedule: "15 2 * * *" };

export default async () => runCron("/api/cron/usage");
