/**
 * Sending the model's own content blocks back.
 *
 * With preserved thinking, a thinking block is bound to everything before it
 * (system, tools, earlier messages): sending it after any of that changed is a
 * 400 on some models. History here does change (compaction, image eviction,
 * newly loaded tools, a refreshed system prompt), so each response remembers a
 * digest of the request that produced it, and its thinking is sent back only
 * while a new request still begins with exactly that. Text and tool_use blocks
 * are always sent. Blocks another Claude model cannot read are dropped by the
 * API itself, so a model switch needs no filtering.
 */
import { createHash } from "node:crypto";

/** Carries a stored response on a converted message; never enters JSON. */
export const replaySource = Symbol("replaySource");

export const isThinkingBlock = (block) => block?.type === "thinking" || block?.type === "redacted_thinking";

/** Thinking can go to the model that wrote it, or between Claude models. */
function sameFamily(stored, current) {
  return stored === current || (/claude/i.test(stored ?? "") && /claude/i.test(current ?? ""));
}

/**
 * @param {Array<object>} messages converted messages, before cache markers
 * @param {{ system?: string, tools?: Array<object>, model: string, stripThinking?: boolean }} request
 *   `tools` without cache markers, which are not part of the conversation
 * @returns {{ messages: Array<object>, prefix: string }} copies that are safe to
 *   mark for caching, and the digest a response to this request is bound to
 */
export function replayContentBlocks(messages, { system = "", tools = [], model, stripThinking = false }) {
  const hash = createHash("sha256").update(JSON.stringify([system, tools]));
  // After a rejected request, only thinking produced since is sent again.
  const floor = stripThinking
    ? messages.length
    : messages.findLastIndex((message) => message[replaySource]?.unboundBefore);
  const out = messages.map((message, index) => {
    const source = message[replaySource];
    let content = message.content;
    if (source?.blocks) {
      const bound = sameFamily(source.model, model) && source.prefix === hash.copy().digest("base64url");
      content = bound ? source.blocks : source.blocks.filter((block) => !isThinkingBlock(block));
      if (content.length === 0) content = message.content;
    }
    if (index < floor && Array.isArray(content)) content = content.filter((block) => !isThinkingBlock(block));
    const next = { ...message, content: Array.isArray(content) ? content.slice() : content };
    hash.update(JSON.stringify(next));
    return next;
  });
  return { messages: out, prefix: hash.digest("base64url") };
}

/** The API refused the thinking it was sent. */
export function isThinkingRejection(error) {
  return /Provider request failed: 400[\s\S]*(?:bound to a different conversation|Invalid `signature`|thinking[^\n]{0,80}cannot be modified)/i
    .test(String(error?.message ?? ""));
}
