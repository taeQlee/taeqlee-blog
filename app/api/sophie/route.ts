import Anthropic from "@anthropic-ai/sdk";
import { getAllPosts, getPost } from "@/lib/posts";
import { buildSystemPrompt } from "@/lib/sophie/knowledge";
import { isSameOrigin, isSpendLimitError, readJsonBody } from "@/lib/sophie/guard";
import { checkRateLimit } from "@/lib/sophie/rateLimit";
import { runSophieTool, sophieTools } from "@/lib/sophie/tools";
import { SUBTITLE_LANGS, type ErrorCode, type SophieEvent, type SophieRequest, type SubtitleLang } from "@/lib/sophie/protocol";
import { createSegmentParser } from "@/lib/sophie/segments";
import { signLine } from "@/lib/sophie/tts";

// A tool-using answer takes a few model round trips; give the function room.
export const maxDuration = 60;

const MODEL = process.env.SOPHIE_MODEL ?? "claude-sonnet-5-5";
const DEBUG = process.env.SOPHIE_DEBUG === "1";

/** Most model round trips per visitor question (each tool use adds one). */
const MAX_STEPS = 4;
/** Only the latest turns are sent; older ones are dropped to keep requests small. */
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 1000;

const SUBTITLE_NOTE: Record<SubtitleLang, string> = { ko: "[자막: 한국어]", en: "[자막: English]" };

let client: Anthropic | undefined;

/** Refusals carry only a code; the browser shows the message in the visitor's language. */
function fail(status: number, error: ErrorCode | "forbidden" | "bad_request" | "too_many") {
  return Response.json({ error }, { status });
}

/** Validates the browser's body. Everything in it is untrusted visitor input. */
function parseRequest(body: unknown): SophieRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const { messages, openPost, subtitleLang } = body as Record<string, unknown>;
  if (!Array.isArray(messages) || messages.length === 0) return null;

  const valid = messages.every(
    (m) =>
      typeof m === "object" &&
      m !== null &&
      (m.role === "user" || m.role === "assistant") &&
      typeof m.content === "string" &&
      m.content.trim().length > 0 &&
      m.content.length <= MAX_MESSAGE_CHARS * 6,
  );
  if (!valid) return null;

  const last = messages.at(-1);
  if (last.role !== "user" || last.content.length > MAX_MESSAGE_CHARS) return null;

  let ref: SophieRequest["openPost"];
  if (typeof openPost === "object" && openPost !== null) {
    const { category, slug } = openPost as Record<string, unknown>;
    if (typeof category === "string" && typeof slug === "string") ref = { category, slug };
  }
  const lang = SUBTITLE_LANGS.find((l) => l === subtitleLang) ?? "ko";
  return { messages, openPost: ref, subtitleLang: lang };
}

/** Turns the visitor's chat history into API messages (text only, latest turns). */
function toApiMessages(request: SophieRequest): Anthropic.Beta.BetaMessageParam[] {
  let history = request.messages.slice(-MAX_HISTORY_MESSAGES);
  // The API needs the first message to be the user's.
  while (history.length > 0 && history[0].role !== "user") history = history.slice(1);

  const opened = request.openPost ? getPost(request.openPost.category, request.openPost.slug) : undefined;

  return history.map((message, index) => {
    const isLast = index === history.length - 1;
    if (!isLast) return { role: message.role, content: message.content };
    // Per-turn context goes on the newest message, not in the system prompt, so the
    // system prompt stays identical between requests and keeps hitting the cache.
    const notes = [SUBTITLE_NOTE[request.subtitleLang]];
    if (opened) notes.push(`[현재 화면에 열린 글: ${opened.category}/${opened.slug} "${opened.title}"]`);
    return { role: message.role, content: `${notes.join(" ")}\n${message.content}` };
  });
}

export async function POST(request: Request) {
  // Cheapest checks first: nothing below runs for a request we refuse here.
  if (!isSameOrigin(request)) {
    return fail(403, "forbidden");
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("[sophie] ANTHROPIC_API_KEY is not set");
    return fail(503, "unavailable");
  }

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const limit = checkRateLimit(ip);
  if (!limit.ok) {
    return fail(429, "too_many");
  }

  const parsed = parseRequest(await readJsonBody(request));
  if (!parsed) return fail(400, "bad_request");

  client ??= new Anthropic();
  const anthropic = client;
  const system: Anthropic.Beta.BetaTextBlockParam[] = [
    // Identical for every request until a post changes, so it is cached:
    // later requests read it at a tenth of the input price.
    { type: "text", text: buildSystemPrompt(getAllPosts()), cache_control: { type: "ephemeral" } },
  ];
  const messages = toApiMessages(parsed);

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: SophieEvent) => controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      let sentLine = false;
      let reply = ""; // Sophie's raw text across all steps, kept in the visitor's history

      try {
        for (let step = 0; step < MAX_STEPS; step++) {
          const params = {
            model: MODEL,
            max_tokens: 3000, // a cost cap: short answers, written twice (Japanese + subtitles)
            system,
            tools: sophieTools,
            messages,
            // Chat: keep thinking short so the first word arrives quickly.
            output_config: { effort: "low" as const },
            // If the model declines on a safety classifier, the API retries on a fallback model.
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default" as const,
          };
          if (DEBUG) console.log(`\n[sophie] ── request ${step + 1} ──\n${JSON.stringify({ ...params, system: "(system prompt, cached)", tools: params.tools.map((t) => t.name) }, null, 2)}`);

          const stream = anthropic.beta.messages.stream(params, { signal: request.signal });
          // Each finished sentence goes to the browser at once, to be spoken and subtitled
          // while Claude is still writing the next one.
          const parser = createSegmentParser((line) => {
            sentLine = true;
            send({ type: "line", line: { ...line, sig: signLine(line.ja) } });
          });
          stream.on("text", (delta) => {
            reply += delta;
            parser.push(delta);
          });
          const message = await stream.finalMessage();
          parser.flush();
          reply += "\n";

          if (DEBUG) console.log(`[sophie] ── response ${step + 1} (stop_reason: ${message.stop_reason}) ──\n${JSON.stringify({ content: message.content, usage: message.usage }, null, 2)}`);

          if (message.stop_reason === "refusal") {
            if (!sentLine) send({ type: "error", code: "refusal" });
            break;
          }

          const toolUses = message.content.filter((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
          if (message.stop_reason !== "tool_use" || toolUses.length === 0) break;

          // Pass the assistant turn back unchanged (thinking blocks included), then the results.
          messages.push({ role: "assistant", content: message.content });
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = toolUses.map((toolUse) => {
            const outcome = runSophieTool(toolUse.name, toolUse.input);
            if (outcome.opened) send({ type: "open", post: outcome.opened });
            if (DEBUG) console.log(`[sophie] tool ${toolUse.name}(${JSON.stringify(toolUse.input)}) → ${outcome.content.length} chars${outcome.isError ? " (error)" : ""}`);
            return { type: "tool_result", tool_use_id: toolUse.id, content: outcome.content, is_error: outcome.isError };
          });
          messages.push({ role: "user", content: results });
        }
        if (sentLine) send({ type: "reply", content: reply.trim() });
        else send({ type: "error", code: "empty" });
        send({ type: "done" });
      } catch (error) {
        if (request.signal.aborted) {
          // The visitor left or asked something new; nothing to report.
        } else if (isSpendLimitError(error)) {
          console.error("[sophie] monthly spend limit reached");
          send({ type: "error", code: "spend_limit" });
        } else if (error instanceof Anthropic.RateLimitError) {
          send({ type: "error", code: "busy" });
        } else if (error instanceof Anthropic.AuthenticationError) {
          console.error("[sophie] API key rejected", error.message);
          send({ type: "error", code: "unavailable" });
        } else {
          console.error("[sophie] error", error instanceof Anthropic.APIError ? `${error.status} ${error.message}` : error);
          send({ type: "error", code: "unknown" });
        }
      } finally {
        controller.close();
      }
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
