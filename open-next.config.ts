import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";

export default defineCloudflareConfig({
  // Requires the NEXT_INC_CACHE_R2_BUCKET binding in wrangler.jsonc.
  // Create it once with: wrangler r2 bucket create slugy-next-cache
  incrementalCache: r2IncrementalCache,
});
