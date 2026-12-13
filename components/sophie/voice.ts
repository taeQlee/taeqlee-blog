// Speech in and out, using the browser's built-in Web Speech API (free, no server).
//
// Speaker is the seam for a better voice later: a cloud TTS (an anime-style Japanese voice)
// would implement the same interface by fetching audio and playing it.

export type Speaker = {
  /** Whether a Japanese voice exists on this device. */
  readonly available: boolean;
  /**
   * Speaks `text` and resolves when it ends. Resolves `false` if nothing was spoken (no
   * voice, blocked by the browser's autoplay rules, or cancelled); the caller then
   * paces the subtitle on its own.
   */
  speak(text: string, onBoundary?: (charIndex: number) => void): Promise<boolean>;
  cancel(): void;
};

/** Preferred Japanese voices, best first: natural-sounding female voices on each OS. */
const PREFERRED = ["Nanami", "Google 日本語", "Kyoko", "O-ren", "Haruka", "Ayumi", "Mizuki"];

function pickJapaneseVoice(): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices().filter((v) => v.lang.replace("_", "-").startsWith("ja"));
  for (const name of PREFERRED) {
    const voice = voices.find((v) => v.name.includes(name));
    if (voice) return voice;
  }
  return voices[0] ?? null;
}

export function createBrowserSpeaker(onVoicesChanged?: () => void): Speaker {
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  let voice = supported ? pickJapaneseVoice() : null;
  let finish: ((spoke: boolean) => void) | null = null;

  // Most browsers load their voice list asynchronously.
  if (supported) {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      voice = pickJapaneseVoice();
      onVoicesChanged?.();
    });
  }

  return {
    get available() {
      return voice !== null;
    },
    speak(text, onBoundary) {
      if (!supported || !voice || !text.trim()) return Promise.resolve(false);
      window.speechSynthesis.cancel();
      return new Promise((resolve) => {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.voice = voice;
        utterance.lang = voice!.lang;
        utterance.rate = 1.05;
        utterance.pitch = 1.25; // a little brighter than the default voice
        let started = false;
        finish = (spoke) => {
          finish = null;
          resolve(spoke);
        };
        utterance.onstart = () => (started = true);
        utterance.onend = () => finish?.(started);
        utterance.onerror = () => finish?.(false); // includes "not-allowed" before any click
        if (onBoundary) utterance.onboundary = (event) => onBoundary(event.charIndex);
        window.speechSynthesis.speak(utterance);
      });
    },
    cancel() {
      if (!supported) return;
      window.speechSynthesis.cancel();
      finish?.(false);
    },
  };
}

// ── Voice input ────────────────────────────────────────────────────────────────────
// SpeechRecognition is prefixed in Chrome and Safari and missing in Firefox; these are
// the few members used here.

type RecognitionResultList = ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: { results: RecognitionResultList }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};
type RecognitionConstructor = new () => Recognition;

function recognitionClass(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function canRecognizeSpeech() {
  return recognitionClass() !== null;
}

/**
 * Listens for one spoken question. Calls `onText` with the words so far while the
 * visitor speaks, and `onDone` once with the final text ("" if nothing was understood).
 * Note: Chrome sends the audio to Google's servers for recognition.
 */
export function listenOnce(lang: string, onText: (text: string) => void, onDone: (text: string) => void) {
  const Recognition = recognitionClass();
  if (!Recognition) {
    onDone("");
    return () => {};
  }
  const recognition = new Recognition();
  recognition.lang = lang;
  recognition.interimResults = true;
  recognition.continuous = false;

  let text = "";
  recognition.onresult = (event) => {
    text = Array.from(event.results, (result) => result[0].transcript).join("");
    onText(text);
  };
  recognition.onerror = () => {};
  recognition.onend = () => onDone(text.trim());
  recognition.start();
  return () => recognition.stop();
}
