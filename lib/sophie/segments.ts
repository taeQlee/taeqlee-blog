import { EMOTIONS, type Emotion, type Line } from "./protocol";

const KNOWN = new Set<string>(EMOTIONS);
const SEGMENT = /<s>([\s\S]*?)<\/s>/;

function pick(tag: string, body: string) {
  return new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body)?.[1].trim() ?? "";
}

/** Removes markup and mood tags, for text that didn't follow the format. */
function plain(text: string) {
  return text
    .replace(/<\/?(s|ja|t)>/g, " ")
    .replace(/\[[a-z]{3,10}\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Turns Sophie's streamed reply into lines as each sentence completes.
 *
 * She writes one segment per sentence:
 *   <s>[happy]<ja>ようこそ！</ja><t>환영해요!</t></s>
 * Text arrives in arbitrary chunks, so input is buffered until a whole `<s>…</s>` is in.
 * Anything outside segments (the model drifting from the format) is shown, cleaned of
 * markup, as a subtitle-only line when the reply ends.
 */
export function createSegmentParser(onLine: (line: Line) => void) {
  let buffer = "";
  let stray = "";

  return {
    push(chunk: string) {
      buffer += chunk;
      for (let match = SEGMENT.exec(buffer); match; match = SEGMENT.exec(buffer)) {
        stray += buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);

        const body = match[1];
        const moods = [...body.matchAll(/\[([a-z]{3,10})\]/g)].map((m) => m[1]).filter((m) => KNOWN.has(m));
        const ja = plain(pick("ja", body));
        const sub = plain(pick("t", body)) || plain(body.replace(/<ja>[\s\S]*?<\/ja>/, ""));
        if (ja || sub) onLine({ ja, sub, emotion: moods.at(-1) as Emotion | undefined });
      }
    },
    /** Call when the reply ends: releases anything that never formed a segment. */
    flush() {
      const rest = plain(stray + buffer);
      buffer = stray = "";
      if (rest) onLine({ ja: "", sub: rest });
    },
  };
}
