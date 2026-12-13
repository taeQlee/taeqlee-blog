// Shared by the browser and the /api/sophie route: no server-only imports here.
import type { PostCategory } from "@/lib/posts";

/** Sophie's moods. Each maps to a VRM expression preset on the avatar. */
export const EMOTIONS = ["neutral", "happy", "relaxed", "surprised", "sad", "angry"] as const;
export type Emotion = (typeof EMOTIONS)[number];

/** Sophie always speaks Japanese; the visitor picks the subtitle language. */
export const SUBTITLE_LANGS = ["ko", "en"] as const;
export type SubtitleLang = (typeof SUBTITLE_LANGS)[number];

/**
 * One sentence of Sophie's answer: what she says aloud (Japanese) and its subtitle.
 * `ja` is empty when the model failed to follow the format; then there is nothing to speak.
 */
export type Line = {
  ja: string;
  sub: string;
  emotion?: Emotion;
  /** Lets /api/sophie/tts speak this sentence; added by the server when a voice is set up. */
  sig?: string;
};

/**
 * A chat turn. Sophie's turns keep her own markup (`<s><ja>…</ja><t>…</t></s>`) so that,
 * when the history is sent back, she sees the format she is expected to continue.
 */
export type ChatMessage = { role: "user" | "assistant"; content: string };

/** Browser → server. */
export type SophieRequest = {
  messages: ChatMessage[];
  subtitleLang: SubtitleLang;
  /** The post card currently shown, so "this post" can be resolved. */
  openPost?: { category: string; slug: string };
};

export type PostCard = {
  category: PostCategory;
  slug: string;
  title: string;
  description: string;
  date: string;
  readingTimeMinutes: number;
  thumbnailUrl?: string;
  url: string;
};

/** Why an answer failed; the browser shows a message in the visitor's language. */
export type ErrorCode = "spend_limit" | "busy" | "unavailable" | "refusal" | "empty" | "unknown";

/** Server → browser, one JSON object per line (NDJSON). */
export type SophieEvent =
  | { type: "line"; line: Line }
  /** Sophie's raw reply for this turn, to keep in the history. */
  | { type: "reply"; content: string }
  | { type: "open"; post: PostCard }
  | { type: "error"; code: ErrorCode }
  | { type: "done" };
