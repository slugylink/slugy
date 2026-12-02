import { runCron } from "../lib/cron.mjs";

/**
 * Certificate sweep: re-verifies pending customer domains and asks Netlify to
 * re-issue the site certificate once their DNS resolves. Site certificates are
 * issued per site, not per domain, so a new alias only lands in the cert after
 * a re-issue — see src/app/api/cron/domain-ssl/route.ts.
 */
export const config = { schedule: "0 * * * *" };

export default async () => runCron("/api/cron/domain-ssl");
