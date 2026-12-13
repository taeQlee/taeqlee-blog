// Sophie's voice. Two speakers share one interface:
//   - the cloud speaker plays audio synthesized by /api/sophie/tts (Azure for now), and
//     reports how loud it is at every moment so the mouth can follow the real sound;
//   - the browser speaker uses the device's own Japanese voice (Web Speech API).
// The cloud speaker falls back to the browser one whenever it can't speak a line.

import type { Emotion } from "@/lib/sophie/protocol";

export type SpeakableLine = { ja: string; sig?: string; emotion?: Emotion };

export type SpeechStarted = {
  /** Length of the audio, when known: the mouth's syllable clock is stretched to fit it. */
  durationMs?: number;
  /** Loudness right now, 0 to about 0.3, when the audio can be measured. */
  level?: () => number;
};

export type SpeakHooks = {
  onStart?: (started: SpeechStarted) => void;
  /** Where the voice is in the text, for voices that report it. */
  onBoundary?: (charIndex: number) => void;
};

export type Speaker = {
  /** Whether this speaker can produce a voice at all on this device. */
  readonly available: boolean;
  /** Starts fetching a line's audio ahead of time, so it plays without a gap. */
  prepare?(line: SpeakableLine): void;
  /**
   * Speaks the line and resolves when it ends. Resolves `false` if nothing was spoken
   * (no voice, blocked by the browser's autoplay rules, or cancelled); the caller then
   * paces the subtitle on its own.
   */
  speak(line: SpeakableLine, hooks?: SpeakHooks): Promise<boolean>;
  cancel(): void;
};

// ── Browser voice ────────────────────────────────────────────────────────────────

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

export function createBrowserSpeaker(onChange?: () => void): Speaker {
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  let voice = supported ? pickJapaneseVoice() : null;
  let finish: ((spoke: boolean) => void) | null = null;

  // Most browsers load their voice list asynchronously.
  if (supported) {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      voice = pickJapaneseVoice();
      onChange?.();
    });
  }

  return {
    get available() {
      return voice !== null;
    },
    speak(line, hooks) {
      if (!supported || !voice || !line.ja.trim()) return Promise.resolve(false);
      window.speechSynthesis.cancel();
      return new Promise((resolve) => {
        const utterance = new SpeechSynthesisUtterance(line.ja);
        utterance.voice = voice;
        utterance.lang = voice!.lang;
        utterance.rate = 1.05;
        utterance.pitch = 1.25; // a little brighter than the default voice
        let started = false;
        finish = (spoke) => {
          finish = null;
          resolve(spoke);
        };
        utterance.onstart = () => {
          started = true;
          hooks?.onStart?.({});
        };
        utterance.onend = () => finish?.(started);
        utterance.onerror = () => finish?.(false); // includes "not-allowed" before any click
        if (hooks?.onBoundary) utterance.onboundary = (event) => hooks.onBoundary!(event.charIndex);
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

// ── Cloud voice ──────────────────────────────────────────────────────────────────

const CACHE_SIZE = 24;

export function createCloudSpeaker(fallback: Speaker, onChange?: () => void): Speaker {
  const AudioContextClass =
    typeof window === "undefined"
      ? undefined
      : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!AudioContextClass) return fallback;

  let context: AudioContext | null = null;
  /** Set when the server has no voice configured: use the browser voice from then on. */
  let disabled = false;
  const cache = new Map<string, Promise<AudioBuffer | null>>();
  let playing: { source: AudioBufferSourceNode; finish: (spoke: boolean) => void } | null = null;

  const audio = () => (context ??= new AudioContextClass());

  // Browsers keep audio paused until the visitor interacts with the page once.
  const unlock = () => void audio().resume().catch(() => {});
  for (const type of ["pointerdown", "keydown", "touchstart"]) {
    window.addEventListener(type, unlock, { passive: true });
  }

  const keyOf = (line: SpeakableLine) => `${line.emotion ?? "neutral"}|${line.ja}`;

  function load(line: SpeakableLine): Promise<AudioBuffer | null> {
    const key = keyOf(line);
    const cached = cache.get(key);
    if (cached) return cached;

    const params = new URLSearchParams({ t: line.ja, m: line.emotion ?? "neutral" });
    if (line.sig) params.set("s", line.sig);
    const loading = fetch(`/api/sophie/tts?${params}`)
      .then(async (response) => {
        if (response.status === 503) {
          disabled = true;
          onChange?.();
        }
        if (!response.ok) return null;
        return audio().decodeAudioData(await response.arrayBuffer());
      })
      .catch(() => null);
    cache.set(key, loading);
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
    return loading;
  }

  return {
    get available() {
      return !disabled || fallback.available;
    },
    prepare(line) {
      if (!disabled && line.ja.trim()) void load(line);
    },
    async speak(line, hooks) {
      if (disabled || !line.ja.trim()) return fallback.speak(line, hooks);
      const buffer = await load(line);
      if (!buffer) return fallback.speak(line, hooks);

      const ctx = audio();
      if (ctx.state !== "running") {
        await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
        // TypeScript narrowed `state` above; resume() may have changed it since.
        if ((ctx.state as AudioContextState) !== "running") return false; // still blocked: subtitles only
      }

      this.cancel();
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser).connect(ctx.destination);
      const samples = new Float32Array(analyser.fftSize);
      const level = () => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        return Math.sqrt(sum / samples.length);
      };

      return new Promise<boolean>((resolve) => {
        const finish = (spoke: boolean) => {
          if (playing?.source === source) playing = null;
          resolve(spoke);
        };
        playing = { source, finish };
        source.onended = () => finish(true);
        source.start();
        hooks?.onStart?.({ durationMs: buffer.duration * 1000, level });
      });
    },
    cancel() {
      fallback.cancel();
      if (!playing) return;
      const { source, finish } = playing;
      playing = null;
      source.onended = null;
      try {
        source.stop();
      } catch {
        // already stopped
      }
      finish(false);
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
