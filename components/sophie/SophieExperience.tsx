"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type {
  ChatMessage,
  Emotion,
  ErrorCode,
  Line,
  PostCard,
  SophieEvent,
  SophieRequest,
  SubtitleLang,
} from "@/lib/sophie/protocol";
import { createAvatarControl, type Gesture } from "./avatarControl";
import { STRINGS } from "./i18n";
import type { AvatarStatus } from "./SophieStage";
import { createLinePlayer, type PlayerView } from "./linePlayer";
import { canRecognizeSpeech, createBrowserSpeaker, createCloudSpeaker, listenOnce, type Speaker } from "./voice";

const SophieStage = dynamic(() => import("./SophieStage"), { ssr: false });

const CATEGORY_LABELS: Record<PostCard["category"], string> = {
  essay: "Essay",
  study: "Study",
  project: "Project",
};

// ── Visitor settings, kept in localStorage ─────────────────────────────────────────
// Read through useSyncExternalStore so the server render (defaults) and the first client
// render agree, and the saved values apply right after hydration.

const LANG_KEY = "sophie.subtitleLang";
const SOUND_KEY = "sophie.sound";
const settingListeners = new Set<() => void>();

function subscribeSettings(listener: () => void) {
  settingListeners.add(listener);
  return () => settingListeners.delete(listener);
}
function saveSetting(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode or storage disabled: the setting just won't persist.
  }
  settingListeners.forEach((listener) => listener());
}
function readSetting(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
const getLang = (): SubtitleLang => (readSetting(LANG_KEY) === "en" ? "en" : "ko");
const getSound = () => readSetting(SOUND_KEY) !== "off";

// ── One speaker for the page ───────────────────────────────────────────────────────

let speakerInstance: Speaker | null = null;
const voiceListeners = new Set<() => void>();
function getSpeaker() {
  const notify = () => voiceListeners.forEach((listener) => listener());
  // The server's voice (Azure) first; the device's own Japanese voice when it can't speak.
  speakerInstance ??= createCloudSpeaker(createBrowserSpeaker(notify), notify);
  return speakerInstance;
}
function subscribeVoices(listener: () => void) {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
}
const noSubscribe = () => () => {};

/** Reads the server's NDJSON stream and hands each event to `onEvent`. */
async function readEvents(response: Response, onEvent: (event: SophieEvent) => void) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as SophieEvent);
  }
}

function SpokenLine({ line, shown }: { line: Line; shown?: number }) {
  const sub = shown === undefined ? line.sub : line.sub.slice(0, shown);
  return (
    <p className="sophie-line">
      {line.ja && (
        <span className="sophie-ja" lang="ja">
          {line.ja}
        </span>
      )}
      <span className="sophie-sub">
        {sub}
        {shown !== undefined && <span className="sophie-caret" />}
      </span>
    </p>
  );
}

export function SophieExperience() {
  const avatar = useRef(createAvatarControl());
  const speaker = useRef<Speaker | null>(null);
  const soundRef = useRef(true);
  const historyRef = useRef<ChatMessage[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const stopListening = useRef<(() => void) | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const greeted = useRef(false);

  const lang = useSyncExternalStore(subscribeSettings, getLang, () => "ko" as const);
  const soundOn = useSyncExternalStore(subscribeSettings, getSound, () => true);
  const voiceAvailable = useSyncExternalStore(subscribeVoices, () => getSpeaker().available, () => false);
  const micAvailable = useSyncExternalStore(noSubscribe, canRecognizeSpeech, () => false);
  const t = STRINGS[lang];

  const [status, setStatus] = useState<AvatarStatus>("loading");
  const [progress, setProgress] = useState<number | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [lastQuestion, setLastQuestion] = useState<string | null>(null);
  const [card, setCard] = useState<PostCard | null>(null);
  const [input, setInput] = useState("");

  const feel = useCallback((emotion: Emotion) => {
    avatar.current.emotion = emotion;
    avatar.current.emotionAt = performance.now();
  }, []);
  const gesture = (name: Gesture) => {
    avatar.current.gesture = { name, at: performance.now() };
  };

  const [player] = useState(createLinePlayer);
  const { enqueue, reset } = player;
  const view: PlayerView = useSyncExternalStore(player.subscribe, player.getView, player.getView);

  useEffect(() => {
    speaker.current = getSpeaker();
    player.connect({
      avatar: () => avatar.current,
      speaker: () => speaker.current,
      soundOn: () => soundRef.current,
      // A neutral sentence keeps the mood of the one before, so the face doesn't flick
      // between expressions sentence by sentence.
      onLineStart: (line) => {
        if (line.emotion && line.emotion !== "neutral") feel(line.emotion);
        else avatar.current.emotionAt = performance.now();
      },
    });
  }, [player, feel]);

  useEffect(() => {
    soundRef.current = soundOn;
    if (!soundOn) speaker.current?.cancel();
  }, [soundOn]);

  // The avatar shows up: greet the visitor with a smile and a wave.
  useEffect(() => {
    if (status === "loading" || greeted.current) return;
    greeted.current = true;
    gesture("wave");
    enqueue(...STRINGS[lang].greeting);
  }, [status, lang, enqueue]);

  // While waiting for the first line, Sophie looks like she's thinking.
  useEffect(() => {
    avatar.current.thinking = waiting;
  }, [waiting]);

  // Keep the newest words in view when an answer is longer than the bubble.
  useEffect(() => {
    const bubble = bubbleRef.current;
    if (bubble) bubble.scrollTop = bubble.scrollHeight;
  }, [view]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      stopListening.current?.();
      speaker.current?.cancel();
    },
    [],
  );

  const ask = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (!trimmed) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const strings = STRINGS[lang];
      const sayError = (code: ErrorCode | "too_many" | "network") => {
        setWaiting(false);
        enqueue(strings.errors[code]);
      };

      const messages: ChatMessage[] = [...historyRef.current, { role: "user", content: trimmed }];
      historyRef.current = messages;
      reset();
      feel("neutral");
      setLastQuestion(trimmed);
      setInput("");
      setWaiting(true);
      setBusy(true);

      let reply: string | null = null;
      let started = false;

      try {
        const body: SophieRequest = {
          messages,
          subtitleLang: lang,
          openPost: card ? { category: card.category, slug: card.slug } : undefined,
        };
        const response = await fetch("/api/sophie", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          // The Vercel firewall answers 429 too, with its own page rather than our JSON.
          sayError(response.status === 429 ? "too_many" : response.status === 503 ? "unavailable" : "unknown");
          return;
        }

        await readEvents(response, (event) => {
          if (controller.signal.aborted) return;
          if (event.type === "line") {
            if (!started) {
              started = true;
              setWaiting(false);
              gesture("nod");
            }
            enqueue(event.line);
          } else if (event.type === "reply") {
            reply = event.content;
          } else if (event.type === "open") {
            setCard(event.post);
          } else if (event.type === "error") {
            sayError(event.code);
          }
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error(error);
        sayError("network");
      } finally {
        if (abortRef.current === controller) {
          // Keep the conversation alternating: drop a question that got no answer.
          historyRef.current = reply
            ? [...historyRef.current, { role: "assistant", content: reply }]
            : historyRef.current.slice(0, -1);
          setWaiting(false);
          setBusy(false);
        }
      }
    },
    [card, lang, enqueue, reset, feel],
  );

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy) void ask(input);
  };

  const toggleMic = () => {
    if (listening) {
      stopListening.current?.();
      return;
    }
    speaker.current?.cancel(); // don't let the microphone hear Sophie
    setListening(true);
    setInput("");
    stopListening.current = listenOnce(t.recognitionLang, setInput, (text) => {
      stopListening.current = null;
      setListening(false);
      if (text) void ask(text);
    });
  };

  const changeLang = (next: SubtitleLang) => {
    if (next === lang) return;
    saveSetting(LANG_KEY, next);
    // Before the first question, say the greeting again in the new language.
    if (!lastQuestion && status !== "loading") {
      reset();
      enqueue(...STRINGS[next].greeting);
    }
  };

  const onStatusChange = useCallback((next: AvatarStatus) => setStatus(next), []);
  const onProgress = useCallback((percent: number | null) => setProgress(percent), []);

  return (
    <div className="sophie-root">
      <div className="sophie-stage" aria-hidden="true">
        <SophieStage control={avatar} onStatusChange={onStatusChange} onProgress={onProgress} />
        {status === "loading" && (
          <p className="sophie-stage-note">
            {t.loading}
            {progress !== null && ` ${progress}%`}
          </p>
        )}
        {status === "missing" && (
          <div className="sophie-placeholder">
            <div className="sophie-placeholder-orb" />
          </div>
        )}
      </div>

      <div className="sophie-toolbar">
        <div className="sophie-langs" role="group" aria-label="Subtitles">
          {(["ko", "en"] as const).map((code) => (
            <button key={code} type="button" aria-pressed={lang === code} onClick={() => changeLang(code)}>
              {code === "ko" ? "한" : "EN"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="sophie-tool"
          aria-pressed={soundOn && voiceAvailable}
          aria-label={soundOn ? t.soundOn : t.soundOff}
          title={soundOn ? t.soundOn : t.soundOff}
          disabled={!voiceAvailable}
          onClick={() => saveSetting(SOUND_KEY, soundOn ? "off" : "on")}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M11 5 6 9H2v6h4l5 4V5z" />
            {soundOn && voiceAvailable ? (
              <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
            ) : (
              <path d="m22 9-6 6M16 9l6 6" />
            )}
          </svg>
        </button>
      </div>

      <section className="sophie-dialogue">
        {card && (
          <article className="sophie-card">
            {card.thumbnailUrl && (
              // eslint-disable-next-line @next/next/no-img-element -- small decorative thumbnail
              <img src={card.thumbnailUrl} alt="" className="sophie-card-thumb" />
            )}
            <div className="sophie-card-body">
              <p className="sophie-card-meta">
                {CATEGORY_LABELS[card.category]} · {card.date} · {card.readingTimeMinutes} min
              </p>
              <h2>{card.title}</h2>
              <p className="sophie-card-desc">{card.description}</p>
              <Link href={card.url} className="sophie-card-link">
                {t.readPost}
              </Link>
            </div>
            <button type="button" className="sophie-card-close" aria-label={t.closeCard} onClick={() => setCard(null)}>
              ×
            </button>
          </article>
        )}
        {lastQuestion && <p className="sophie-question">{lastQuestion}</p>}
        <div className="sophie-bubble" ref={bubbleRef} aria-live="polite">
          <span className="sophie-name">Sophie</span>
          {status === "loading" && <p>…</p>}
          {view.said.map((line, index) => (
            <SpokenLine key={index} line={line} />
          ))}
          {view.current && <SpokenLine line={view.current.line} shown={view.current.shown} />}
          {waiting && (
            <span className="sophie-thinking" aria-label={t.thinking}>
              <i />
              <i />
              <i />
            </span>
          )}
        </div>
      </section>

      <div className="sophie-controls">
        {!lastQuestion && (
          <ul className="sophie-suggestions">
            {t.suggestions.map((suggestion) => (
              <li key={suggestion}>
                <button type="button" onClick={() => void ask(suggestion)}>
                  {suggestion}
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className="sophie-prompt" onSubmit={onSubmit}>
          <input
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={listening ? t.placeholderListening : busy ? t.placeholderBusy : t.placeholder}
            aria-label={t.placeholder}
            autoComplete="off"
            maxLength={500}
          />
          {micAvailable && (
            <button
              type="button"
              className={listening ? "sophie-mic is-listening" : "sophie-mic"}
              aria-label={listening ? t.micStop : t.micStart}
              title={listening ? t.micStop : t.micStart}
              disabled={busy}
              onClick={toggleMic}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              </svg>
            </button>
          )}
          <button type="submit" aria-label={t.send} disabled={busy || listening || !input.trim()}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </form>
      </div>
    </div>
  );
}
