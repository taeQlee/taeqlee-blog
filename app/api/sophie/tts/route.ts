import { EMOTIONS, type Emotion } from "@/lib/sophie/protocol";
import { createRateLimiter } from "@/lib/sophie/rateLimit";
import { MAX_TTS_CHARS, maySpeak, synthesize, ttsConfigured } from "@/lib/sophie/tts";

// GET /api/sophie/tts?t=<Japanese sentence>&s=<signature>&m=<mood>  →  audio/mpeg
//
// A GET with everything in the URL so the CDN can cache it: the same sentence (the
// greeting above all) is synthesized once and then served from the edge, which saves
// the free tier's characters. Only Sophie's own sentences are spoken (see maySpeak).

/** Sentences per visitor: one answer is about 4, so this is generous for real use. */
const checkVoiceLimit = createRateLimiter([
  { ms: 60_000, max: 40 },
  { ms: 24 * 60 * 60_000, max: 600 },
]);

const noStore = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  // Not configured: the browser falls back to its own voice for the rest of the visit.
  if (!ttsConfigured()) return noStore(503);

  // Only pages of this site (a cached response never reaches this point, which is fine:
  // serving a cached copy costs nothing).
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return noStore(403);

  const url = new URL(request.url);
  const text = (url.searchParams.get("t") ?? "").trim();
  const mood = (url.searchParams.get("m") ?? "neutral") as Emotion;
  if (!text || text.length > MAX_TTS_CHARS || !EMOTIONS.includes(mood)) return noStore(400);
  if (!maySpeak(text, url.searchParams.get("s"))) return noStore(403);

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (!checkVoiceLimit(ip).ok) return noStore(429);

  const result = await synthesize(text, mood);
  if (!result.ok) return noStore(result.reason === "quota" ? 429 : result.reason === "unconfigured" ? 503 : 502);

  return new Response(result.audio, {
    headers: {
      "Content-Type": result.contentType,
      // A sentence always sounds the same: cache it at the edge for a year, in the
      // browser for a day. A new deployment (e.g. after changing the voice) starts fresh.
      "Cache-Control": "public, max-age=86400, s-maxage=31536000, immutable",
    },
  });
}
