import { Resend } from "resend";
import { lazyObject } from "@/lib/lazy";

/**
 * Constructed on first send, not at import time.
 *
 * `next build` evaluates every route module to collect page data, and
 * `new Resend()` throws when `RESEND_API_KEY` is missing — which is the case on
 * CI builds where only public build variables are provided.
 */
export const resend = lazyObject(() => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error(
      "RESEND_API_KEY is not set — email sending is unavailable until it is configured.",
    );
  }
  return new Resend(apiKey);
});
