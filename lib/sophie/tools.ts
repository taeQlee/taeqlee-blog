import "server-only";

import type Anthropic from "@anthropic-ai/sdk";
import { getPost, getPostBody, postCategories } from "@/lib/posts";
import { cleanPostForModel } from "./knowledge";
import type { PostCard } from "./protocol";

const postRefSchema = {
  type: "object",
  properties: {
    category: { type: "string", enum: [...postCategories] },
    slug: { type: "string", description: "글 목록의 [카테고리/slug]에서 slug 부분" },
  },
  required: ["category", "slug"],
  additionalProperties: false,
} as const;

/** Tool definitions sent to Claude. Claude reads only these descriptions to decide. */
export const sophieTools: Anthropic.Beta.BetaTool[] = [
  {
    name: "read_post",
    description:
      "블로그 글의 본문 전체를 읽는다. 글을 요약하거나, 글의 내용·세부 사항에 대한 질문에 답할 때 사용한다. 긴 코드 블록은 일부만 포함된다.",
    input_schema: postRefSchema,
    strict: true,
  },
  {
    name: "open_post",
    description:
      "방문자 화면에 블로그 글 카드를 띄운다. 방문자가 글을 보고 싶어 하거나, 특정 글을 추천·소개할 때 사용한다.",
    input_schema: postRefSchema,
    strict: true,
  },
];

export type ToolOutcome = {
  /** Text returned to Claude as the tool_result. */
  content: string;
  isError?: boolean;
  /** Set when the browser should open a post card. */
  opened?: PostCard;
};

function parsePostRef(input: unknown): { category: string; slug: string } | null {
  if (typeof input !== "object" || input === null) return null;
  const { category, slug } = input as Record<string, unknown>;
  return typeof category === "string" && typeof slug === "string" ? { category, slug } : null;
}

/** Runs a tool Claude asked for. Inputs are untrusted model output: validated here. */
export function runSophieTool(name: string, input: unknown): ToolOutcome {
  const ref = parsePostRef(input);
  // getPost rejects unknown categories and path tricks such as "../".
  const post = ref ? getPost(ref.category, ref.slug) : undefined;
  if (!post) {
    return { content: "그런 글은 없어요. 글 목록에 있는 category와 slug만 쓸 수 있어요.", isError: true };
  }

  switch (name) {
    case "read_post": {
      const body = cleanPostForModel(getPostBody(post.category, post.slug) ?? "");
      return {
        content: `# ${post.title}\n(${post.category}, ${post.date}) ${post.description}\n\n${body || "(본문이 비어 있어요)"}`,
      };
    }
    case "open_post":
      return {
        content: `"${post.title}" 글 카드를 방문자 화면에 띄웠어요.`,
        opened: {
          category: post.category,
          slug: post.slug,
          title: post.title,
          description: post.description,
          date: post.date,
          readingTimeMinutes: post.readingTimeMinutes,
          thumbnailUrl: post.thumbnailUrl,
          url: `/${post.category}/${post.slug}`,
        },
      };
    default:
      return { content: `알 수 없는 도구예요: ${name}`, isError: true };
  }
}
