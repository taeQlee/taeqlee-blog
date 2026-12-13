import "server-only";

import Anthropic from "@anthropic-ai/sdk";

/** Largest request body accepted from the browser. A full 12-message history fits easily. */
export const MAX_BODY_BYTES = 32 * 1024;

/**
 * Accepts only requests sent by pages of this same site.
 *
 * Browsers always attach `Origin` to a cross-site or same-site POST and other websites
 * cannot forge it, so this stops other sites from using Sophie as a free Claude proxy
 * from their visitors' browsers. A script outside a browser can still fake the header;
 * the Vercel firewall rate limit and the Anthropic spend limit cover that case.
 */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host) return false;

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Reads a JSON body, refusing anything larger than `maxBytes`. Returns null when invalid. */
export async function readJsonBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  const text = await request.text().catch(() => null);
  if (text === null || new TextEncoder().encode(text).length > maxBytes) return null;

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** True when the API refused because the organization's monthly budget is used up. */
export function isSpendLimitError(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError)) return false;

  // Tier cap: 429 with a dedicated error code (and no retry-after).
  const details = (error.error as { error?: { details?: { error_code?: string } } } | undefined)?.error
    ?.details;
  if (error.status === 429 && details?.error_code === "enforced_spend_limit_reached") return true;

  // A limit the owner set in the Console: 400 invalid_request_error. The API gives no
  // error code for this one, so the documented message prefix is the only signal.
  return error.status === 400 && /reached your specified (workspace )?API usage limits/i.test(error.message);
}
