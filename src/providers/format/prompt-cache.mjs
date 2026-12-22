import { staleToolBoundary } from "../stale-tool-results.mjs";

/** The default life of a cached prefix; each read restarts it. */
export const PROMPT_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Whether this connection is known to reuse a cached prefix. There a resent
 * byte costs a small fraction of a rewritten one, so request shaping leaves
 * what was already sent alone. Anthropic's API does unless turned off; other
 * endpoints only when `promptCaching: true` says so.
 */
export function reusesPromptCache(provider) {
  if (provider?.type === "anthropic") return provider.promptCaching !== false;
  return provider?.promptCaching === true
    && ["anthropic-compatible", "openai-compatible", "openai"].includes(provider.type);
}

/**
 * Cache the first system (otherwise first user) message and the rolling end of the conversation.
 * When a newly condensed result invalidates the previous end, the last stale
 * result gives the 20-block lookup a chance to find the previous boundary.
 * Mark that exact block even when parallel results share a user message.
 * Anthropic also marks the last tool definition separately.
 * Operates on the final message array; blocks are converted from
 * string form where needed. Mutates the (freshly built) array in place.
 */
export function applyPromptCacheBreakpoints(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const first = messages.find((m) => m?.role === "system") ?? messages.find((m) => m?.role === "user");
  for (const message of messages) {
    const markEnd = message === first || message === messages.at(-1) || message[staleToolBoundary];
    if (markEnd && typeof message.content === "string") {
      message.content = [{ type: "text", text: message.content }];
    }
    if (!Array.isArray(message.content)) continue;
    for (const [index, block] of message.content.entries()) {
      if (!block || typeof block !== "object" || block.type === "thinking" || block.type === "redacted_thinking") continue;
      if (block[staleToolBoundary] || (markEnd && index === message.content.length - 1)) {
        message.content[index] = { ...block, cache_control: { type: "ephemeral" } };
      }
    }
  }
  return messages;
}
