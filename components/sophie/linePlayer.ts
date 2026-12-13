import type { Line } from "@/lib/sophie/protocol";
import { createAvatarControl, japaneseMorae, type AvatarControl, type SpeechTrack } from "./avatarControl";
import type { Speaker } from "./voice";

/** Length of one Japanese syllable (mora) at the voice's speaking rate: about 8 per second. */
const MORA_MS = 125;
/** Reading pace for a subtitle with nothing to speak. */
const SUB_CHARS_PER_SECOND = 14;
const PAUSE_BETWEEN_LINES_MS = 250;
const TICK_MS = 40;

export type PlayerView = {
  /** Lines already finished, oldest first. */
  said: Line[];
  /** The line being spoken, with how many subtitle characters are visible so far. */
  current: { line: Line; shown: number } | null;
};

export type PlayerConnections = {
  avatar: () => AvatarControl;
  speaker: () => Speaker | null;
  soundOn: () => boolean;
  onLineStart?: (line: Line) => void;
};

export type LinePlayer = {
  /** Hooks the player up to the avatar and the voice; until then it plays silently. */
  connect(connections: PlayerConnections): void;
  subscribe(listener: () => void): () => void;
  getView(): PlayerView;
  /** Adds lines to the end of what Sophie is saying. */
  enqueue(...lines: Line[]): void;
  /** Stops talking at once and clears everything said so far. */
  reset(): void;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const EMPTY_VIEW: PlayerView = { said: [], current: null };

/**
 * Plays Sophie's lines one after another: speaks the Japanese, reveals the subtitle at
 * the pace of the speech, and moves the avatar's mouth through the sentence's vowels.
 *
 * When the voice can't play (sound off, no Japanese voice, or the browser blocks audio
 * before the visitor's first click), the line is paced by an estimate instead, so
 * subtitles and mouth still move together.
 *
 * Lives outside React: the page reads `getView()` through useSyncExternalStore.
 */
export function createLinePlayer(): LinePlayer {
  const unconnected = createAvatarControl();
  let options: PlayerConnections = { avatar: () => unconnected, speaker: () => null, soundOn: () => false };
  const listeners = new Set<() => void>();
  let view = EMPTY_VIEW;
  let queue: Line[] = [];
  let running = false;
  /** Bumped by reset(); a playback loop from an older generation stops at its next check. */
  let generation = 0;

  const update = (next: Partial<PlayerView>) => {
    view = { ...view, ...next };
    listeners.forEach((listener) => listener());
  };

  async function playLine(line: Line, gen: number) {
    options.onLineStart?.(line);
    const avatar = options.avatar();
    const speaker = options.speaker();

    // Time the line by its syllables; trailing punctuation pauses don't count.
    const morae = japaneseMorae(line.ja);
    while (morae.length > 0 && morae.at(-1)!.viseme === null) morae.pop();
    const durationMs =
      morae.length > 0
        ? Math.max(900, morae.length * MORA_MS)
        : Math.max(1500, (line.sub.length / SUB_CHARS_PER_SECOND) * 1000);
    const track: SpeechTrack = { morae, startedAt: performance.now(), moraMs: MORA_MS };

    let speechDone = true;
    let spoke = false;
    let totalMs = durationMs;
    if (options.soundOn() && line.ja && speaker?.available) {
      speechDone = false;
      // Hold the mouth and subtitle until the voice actually starts (the audio may still
      // be downloading), then follow it.
      track.startedAt = Number.POSITIVE_INFINITY;
      void speaker
        .speak(line, {
          onStart: ({ durationMs: audioMs, level }) => {
            track.startedAt = performance.now();
            if (audioMs && morae.length > 0) {
              // The real length is known: fit the syllables to it exactly.
              track.moraMs = audioMs / morae.length;
              totalMs = audioMs;
            }
            avatar.voiceLevel = level ?? null;
          },
          // Where the voice says it is (a character index), re-align the syllable clock.
          onBoundary: (charIndex) => {
            const mora = morae.findIndex((m) => m.char >= charIndex);
            if (mora >= 0) track.startedAt = performance.now() - mora * track.moraMs;
          },
        })
        .then((result) => {
          spoke = result;
          speechDone = true;
          // Never started (blocked or failed): pace the line on the estimate instead.
          if (track.startedAt === Number.POSITIVE_INFINITY) track.startedAt = performance.now();
        });
    }

    const start = performance.now();
    avatar.speaking = true;
    avatar.speech = track;
    let lastShown = -1;

    while (gen === generation) {
      const elapsed = performance.now() - start;
      const progress = Math.min(1, Math.max(0, (performance.now() - track.startedAt) / totalMs));
      // Real speech finished: show the whole subtitle. Otherwise follow the syllable clock.
      const shown = speechDone && spoke ? line.sub.length : Math.floor(progress * line.sub.length);
      if (shown !== lastShown) {
        lastShown = shown;
        update({ current: { line, shown } });
      }

      // Some browsers never report the end of speech they blocked; don't wait forever.
      if (!speechDone && elapsed > totalMs * 2 + 4000) {
        speaker?.cancel();
        speechDone = true;
        spoke = false;
      }
      if (speechDone && (spoke || progress >= 1)) break;
      await wait(TICK_MS);
    }

    if (avatar.speech === track) {
      avatar.speech = null;
      avatar.voiceLevel = null;
    }
    avatar.speaking = false;
    if (gen === generation) update({ said: [...view.said, line], current: null });
  }

  async function pump() {
    if (running) return;
    running = true;
    const gen = generation;
    while (queue.length > 0 && gen === generation) {
      await playLine(queue.shift()!, gen);
      if (queue.length > 0) await wait(PAUSE_BETWEEN_LINES_MS);
    }
    if (gen === generation) running = false;
  }

  return {
    connect(connections) {
      options = connections;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getView: () => view,
    enqueue(...lines) {
      queue.push(...lines);
      // Fetch the audio of upcoming lines while the current one plays.
      if (options.soundOn()) for (const line of lines) options.speaker()?.prepare?.(line);
      void pump();
    },
    reset() {
      generation++;
      queue = [];
      running = false;
      options.speaker()?.cancel();
      const avatar = options.avatar();
      avatar.speaking = false;
      avatar.speech = null;
      avatar.voiceLevel = null;
      update(EMPTY_VIEW);
    },
  };
}
