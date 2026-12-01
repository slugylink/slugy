import { runCron } from "../lib/cron.mjs";

/** Daily subscription renewal sweep — mirrors `vercel.json` (02:00 UTC). */
export const config = { schedule: "0 2 * * *" };

export default async () => runCron("/api/cron/subscription-renewal");
