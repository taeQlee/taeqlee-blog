import type { Emotion } from "@/lib/sophie/protocol";

/** VRM mouth-shape presets, one per vowel. */
export type Viseme = "aa" | "ih" | "ou" | "ee" | "oh";
export const VISEMES: Viseme[] = ["aa", "ih", "ou", "ee", "oh"];

export type Gesture = "wave" | "nod";

/**
 * What the chat UI wants the avatar to do. The UI writes these fields; the 3D stage reads
 * them every frame. A plain mutable object (held in a ref) rather than React state, so a
 * change never re-renders the page: the stage just sees it on its next frame.
 */
export type AvatarControl = {
  /** A line is being spoken. */
  speaking: boolean;
  /**
   * The syllables of the line being spoken and when it started, so the stage can open and
   * close the mouth once per syllable at its own frame rate. The player moves `startedAt`
   * to stay in step when the voice reports where it is.
   */
  speech: SpeechTrack | null;
  /** Loudness of the voice right now, when the audio can be measured (cloud voice). */
  voiceLevel: (() => number) | null;
  /** Waiting for the first line of an answer. */
  thinking: boolean;
  emotion: Emotion;
  /** performance.now() when the emotion was last set, so it can fade back to neutral. */
  emotionAt: number;
  gesture: { name: Gesture; at: number } | null;
};

export type SpeechTrack = {
  morae: Mora[];
  /** performance.now() at which mora 0 began. */
  startedAt: number;
  /** Length of one mora in milliseconds. */
  moraMs: number;
};

export function createAvatarControl(): AvatarControl {
  return {
    speaking: false,
    speech: null,
    voiceLevel: null,
    thinking: false,
    emotion: "neutral",
    emotionAt: 0,
    gesture: null,
  };
}

// ── Japanese text → syllables (morae) ──────────────────────────────────────────────
// Japanese is spoken in morae of nearly equal length, and every kana ends in one of the
// five vowels a/i/u/e/o, which are exactly the VRM mouth presets.

const KANA_BY_VOWEL: [Viseme, string][] = [
  ["aa", "あかさたなはまやらわがざだばぱ"],
  ["ih", "いきしちにひみりぎじぢびぴ"],
  ["ou", "うくすつぬふむゆるぐずづぶぷゔ"],
  ["ee", "えけせてねへめれげぜでべぺ"],
  ["oh", "おこそとのほもよろをごぞどぼぽ"],
];
/** Small kana that merge into the syllable before them (きゃ is one mora, sounding "a"). */
const SMALL_KANA: Record<string, Viseme> = {
  ぁ: "aa", ゃ: "aa", ゎ: "aa", ぃ: "ih", ぅ: "ou", ゅ: "ou", ぇ: "ee", ぉ: "oh", ょ: "oh",
};
const toKatakana = (kana: string) => String.fromCodePoint(kana.codePointAt(0)! + 0x60);

const KANA_VISEME = new Map<string, Viseme>();
const SMALL_VISEME = new Map<string, Viseme>();
for (const [viseme, row] of KANA_BY_VOWEL) {
  for (const kana of row) {
    KANA_VISEME.set(kana, viseme);
    KANA_VISEME.set(toKatakana(kana), viseme);
  }
}
for (const [kana, viseme] of Object.entries(SMALL_KANA)) {
  SMALL_VISEME.set(kana, viseme);
  SMALL_VISEME.set(toKatakana(kana), viseme);
}

const LATIN_VISEMES: Record<string, Viseme> = { a: "aa", e: "ee", i: "ih", o: "oh", u: "ou", y: "ih" };
/** Kanji readings aren't known here; most are two morae, so give each a plausible pair. */
const KANJI_PAIRS: [Viseme, Viseme][] = [
  ["aa", "ih"], ["oh", "ou"], ["ee", "ih"], ["ih", "aa"], ["ou", "oh"], ["aa", "oh"], ["oh", "ih"],
];

export type Mora = {
  /** Vowel shape; null keeps the mouth closed (ん, っ, pauses at punctuation). */
  viseme: Viseme | null;
  /** Index into the text (in code points) of the character this mora belongs to. */
  char: number;
};

/**
 * Splits a Japanese sentence into its morae, each with a mouth shape, so the mouth can
 * open and close once per syllable in rhythm with the voice.
 */
export function japaneseMorae(text: string): Mora[] {
  const morae: Mora[] = [];
  const chars = [...text];
  chars.forEach((char, index) => {
    const push = (viseme: Viseme | null, count = 1) => {
      for (let i = 0; i < count; i++) morae.push({ viseme, char: index });
    };
    const previous = morae.at(-1);

    if (KANA_VISEME.has(char)) push(KANA_VISEME.get(char)!);
    else if (SMALL_VISEME.has(char)) {
      // Merges into the syllable before it: change that syllable's vowel.
      if (previous && previous.viseme) previous.viseme = SMALL_VISEME.get(char)!;
      else push(SMALL_VISEME.get(char)!);
    } else if (char === "ー") push(previous?.viseme ?? "aa"); // holds the vowel
    else if (char === "ん" || char === "ン" || char === "っ" || char === "ッ") push(null);
    else if (/\p{Script=Han}/u.test(char)) {
      const pair = KANJI_PAIRS[char.codePointAt(0)! % KANJI_PAIRS.length];
      push(pair[0]);
      push(pair[1]);
    } else if (/[a-zA-Z]/.test(char)) {
      const vowel = LATIN_VISEMES[char.toLowerCase()];
      if (vowel) push(vowel);
    } else if (/\p{N}/u.test(char)) push("aa", 2);
    else if (/[、，,]/.test(char)) push(null, 2); // short pause
    else if (/[。．！？!?…]/.test(char)) push(null, 3); // end of a phrase
  });
  return morae;
}
