import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Emotion } from "@/lib/sophie/protocol";
import { STRINGS } from "@/components/sophie/i18n";

// Sophie's voice, synthesized on the server so the provider's key never reaches the
// browser. Azure AI Speech for now (free tier: 500k characters a month). To switch
// provider later, replace `synthesize`; the route and the browser don't change.
//
// Environment:
//   AZURE_SPEECH_KEY     resource key (Azure portal → the Speech resource → Keys and Endpoint)
//   AZURE_SPEECH_REGION  its region, e.g. japaneast or koreacentral
//   AZURE_SPEECH_VOICE   optional voice name; default ja-JP-NanamiNeural

const DEFAULT_VOICE = "ja-JP-NanamiNeural";
/** A little brighter and quicker than the voice's default, for a livelier character. */
const PITCH = "+6%";
const RATE = "+4%";
/** Longest sentence accepted; Sophie's lines are short. */
export const MAX_TTS_CHARS = 200;

/** Speaking style per mood. A voice that lacks a style reads the line in its default style. */
const STYLE_FOR_MOOD: Partial<Record<Emotion, string>> = {
  happy: "cheerful",
  relaxed: "chat",
  neutral: "chat",
  sad: "sad",
  angry: "angry",
};

type Config = { key: string; region: string; voice: string };

function config(): Config | null {
  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION;
  if (!key || !region || !/^[a-z0-9]+$/.test(region)) return null;
  return { key, region, voice: process.env.AZURE_SPEECH_VOICE || DEFAULT_VOICE };
}

export const ttsConfigured = () => config() !== null;

// ── Which sentences may be spoken ────────────────────────────────────────────────
// The voice route speaks only Sophie's own words, so it can't be used as a free TTS
// service by anyone else: a sentence must either carry a signature that /api/sophie
// added when Sophie said it, or be one of the fixed lines (greeting, error messages).

function signature(text: string, key: string) {
  return createHmac("sha256", `sophie-tts:${key}`).update(text).digest("base64url").slice(0, 32);
}

/** Signs a sentence Sophie just said; undefined when no voice is configured. */
export function signLine(text: string): string | undefined {
  const settings = config();
  return settings && text ? signature(text, settings.key) : undefined;
}

const FIXED_LINES = new Set(
  Object.values(STRINGS).flatMap((strings) => [
    ...strings.greeting.map((line) => line.ja),
    ...Object.values(strings.errors).map((line) => line.ja),
  ]),
);

export function maySpeak(text: string, sig: string | null): boolean {
  if (FIXED_LINES.has(text)) return true;
  const settings = config();
  if (!settings || !sig) return false;
  const expected = Buffer.from(signature(text, settings.key));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ── Synthesis ─────────────────────────────────────────────────────────────────────

const escapeXml = (text: string) =>
  text.replace(/[<>&'"]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[char]!);

export type TtsResult =
  | { ok: true; audio: ArrayBuffer; contentType: string }
  | { ok: false; reason: "unconfigured" | "quota" | "failed" };

export async function synthesize(text: string, mood: Emotion): Promise<TtsResult> {
  const settings = config();
  if (!settings) return { ok: false, reason: "unconfigured" };

  const style = STYLE_FOR_MOOD[mood];
  const spoken = `<prosody pitch="${PITCH}" rate="${RATE}">${escapeXml(text)}</prosody>`;
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="ja-JP">` +
    `<voice name="${escapeXml(settings.voice)}">` +
    (style ? `<mstts:express-as style="${style}">${spoken}</mstts:express-as>` : spoken) +
    `</voice></speak>`;

  const response = await fetch(`https://${settings.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": settings.key,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "sophie-blog-guide",
    },
    body: ssml,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);

  if (!response) return { ok: false, reason: "failed" };
  // 429: the free tier's monthly characters or its requests-per-minute are used up.
  if (response.status === 429) return { ok: false, reason: "quota" };
  if (!response.ok) {
    if (process.env.SOPHIE_DEBUG === "1") console.warn("[sophie tts]", response.status, await response.text());
    return { ok: false, reason: "failed" };
  }
  return { ok: true, audio: await response.arrayBuffer(), contentType: "audio/mpeg" };
}
