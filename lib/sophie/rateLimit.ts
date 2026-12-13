import "server-only";

// Second line of defence, in memory, per visitor IP. On Vercel each function instance keeps
// its own counters and loses them on cold start, so this is best effort. The layers that hold:
//   1. Vercel Firewall rate-limit rule on /api/sophie (blocks before the function runs)
//   2. this file (adds a daily cap, which the firewall's 10-minute maximum window can't)
//   3. the monthly spend limit in the Anthropic Console (the hard ceiling on cost)
type Window = { ms: number; max: number };

/** A per-key limiter over one or more sliding windows (e.g. per minute and per day). */
export function createRateLimiter(windows: Window[]) {
  const hits = new Map<string, number[]>();
  const longest = Math.max(...windows.map((window) => window.ms));

  return function check(key: string): { ok: boolean } {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((time) => now - time < longest);

    for (const window of windows) {
      if (recent.filter((time) => now - time < window.ms).length >= window.max) {
        hits.set(key, recent);
        return { ok: false };
      }
    }

    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear(); // keep memory bounded
    return { ok: true };
  };
}

/** Questions to Sophie: 8 a minute, 100 a day per visitor. */
export const checkRateLimit = createRateLimiter([
  { ms: 60_000, max: 8 },
  { ms: 24 * 60 * 60_000, max: 100 },
]);
