/**
 * How often lead scrapes check on their Apify run, and how many checks they make.
 *
 * Every step in an Inngest function is its own Vercel invocation, so each poll cycle costs
 * several invocations. Polling every 60 seconds for 10 cycles covers the same ~10 minutes the
 * old 15-second loop did, at a fraction of the invocations.
 */
export const APIFY_POLL_INTERVAL = "60s";
export const APIFY_MAX_POLLS = 10;
