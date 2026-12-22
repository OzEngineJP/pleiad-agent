/**
 * Stale tool-result condensation — token reduction (2026-06-07 audit ②Step2).
 *
 * Without this, every tool result (a read_file can be 64KB, shell output
 * ~400KB) is re-serialized IN FULL into every subsequent provider request for
 * the life of the session (format/openai.mjs / format/anthropic.mjs both
 * JSON.stringify the whole `result`), and autoCompact is off by default — so
 * one big read early in a task is re-billed on every later round.
 *
 * This module condenses OLD tool results at EGRESS time only:
 *   - the last `keepRecent` tool messages are always passed through intact
 *     (the model's working set for the current round is never touched);
 *   - older results whose serialized `data` exceeds `maxChars` are replaced
 *     by a head+tail window plus an explicit re-derivation note.
 *
 * Invariants:
 *   - PURE / egress-only: returns shallow copies; `session.messages`, the
 *     snapshot, events.jsonl and transcript.md keep the full payload.
 *   - Deterministic: a given message condenses to the same bytes every time,
 *     and once a message is older than the keepRecent boundary it stays
 *     condensed. Each newly condensed result invalidates later cache entries.
 *   - Errors are never condensed (`ok: false` results stay intact): failure
 *     details are exactly what the model may need much later.
 */
import { isThinkingBlock } from "./format/thinking-replay.mjs";

// Survives shallow copies during image hydration, but never enters JSON.
export const staleToolBoundary = Symbol("staleToolBoundary");

export const STALE_TOOL_RESULT_DEFAULTS = Object.freeze({
  enabled: true,
  // Tool messages (not rounds): parallel tool calls produce one tool message
  // each, so 10 covers roughly the last 2-4 rounds of activity.
  keepRecent: 10,
  // Serialized-data threshold; results at or below pass through untouched.
  maxChars: 6000,
  headChars: 2000,
  tailChars: 500
});

export function resolveStaleToolResultSettings(settings) {
  const raw = settings?.tools?.staleToolResults;
  if (raw === false) return { ...STALE_TOOL_RESULT_DEFAULTS, enabled: false };
  return { ...STALE_TOOL_RESULT_DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
}

/**
 * How many of the oldest tool messages this request condenses.
 *
 * Stored thinking blocks are bound to the history before them, so condensing
 * one more result would invalidate them (and the prompt cache). While the
 * conversation holds any and the last answer came from that API, the count
 * stays where that answer saw it; compaction bounds the history instead.
 */
export function staleToolCount(messages, options = {}) {
  const opts = { ...STALE_TOOL_RESULT_DEFAULTS, ...options };
  if (!opts.enabled || !Array.isArray(messages)) return 0;
  const tools = messages.reduce((count, message) => count + (message?.role === "tool" ? 1 : 0), 0);
  const count = Math.max(0, tools - opts.keepRecent);
  const last = messages.findLast((message) => message?.role === "assistant")?.meta?.providerContent;
  if (!last || !messages.some(holdsThinking)) return count;
  return Math.min(count, last.condensedTools ?? 0);
}

function holdsThinking(message) {
  return message?.meta?.providerContent?.blocks?.some(isThinkingBlock) === true;
}

/**
 * @param {Array<object>} messages session history (provider-agnostic shape)
 * @returns {Array<object>} Shallow copies for condensed results and the
 *   last stale message, which marks the stable prefix even for small results.
 */
export function condenseStaleToolResults(messages, options = {}) {
  const opts = { ...STALE_TOOL_RESULT_DEFAULTS, ...options };
  if (!opts.enabled || !Array.isArray(messages) || messages.length === 0) return messages ?? [];

  const toolIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "tool") toolIndices.push(i);
  }
  const staleCount = staleToolCount(messages, opts);
  if (staleCount <= 0) return messages;

  let result = messages;
  for (let n = 0; n < staleCount; n += 1) {
    const index = toolIndices[n];
    let condensed = condenseToolMessage(messages[index], opts);
    if (n === staleCount - 1) condensed = { ...condensed, [staleToolBoundary]: true };
    if (condensed === messages[index]) continue;
    if (result === messages) result = messages.slice();
    result[index] = condensed;
  }
  return result;
}

function condenseToolMessage(message, opts) {
  if (!Array.isArray(message?.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    if (block?.kind !== "tool_result" || block.ok === false) return block;
    const condensedResult = condenseToolResult(block.result, opts);
    if (condensedResult === block.result) return block;
    changed = true;
    return { ...block, result: condensedResult };
  });
  return changed ? { ...message, content } : message;
}

function mcpDataWithoutImageItems(data) {
  const response = data?.response;
  if (!Array.isArray(response?.content)) return data;
  return {
    ...data,
    response: {
      ...response,
      content: response.content.filter((item) => item?.type !== "image")
    }
  };
}

function hasMcpImagePayload(result) {
  const content = result?.data?.response?.content;
  return result?.kind === "mcp" && Array.isArray(content)
    && content.some((item) => item?.type === "image" && typeof item.data === "string" && item.data.length > 0);
}

const STALE_NOTE = "Stale tool result condensed to save context. Head/tail of the serialized payload preserved below; re-run the tool (e.g. read_file with offset, or the same shell command) if you need the full content again.";

export function condenseToolResult(result, opts) {
  if (!result || typeof result !== "object") return result;
  if (result.data?.condensed === true) return result;
  // Image bytes in MCP payloads are bounded by image-hydration's per-image
  // retention, which keeps the newest few screenshots regardless of how many
  // unrelated text tools ran afterwards. Measure the size for condensation
  // with those bytes elided; otherwise the image payload would delete its own
  // structured image before hydration can make the deterministic decision.
  // Oversized TEXT around an image still condenses normally.
  const hasImage = hasMcpImagePayload(result);
  let serialized;
  try {
    const dataForSize = hasImage ? mcpDataWithoutImageItems(result.data) : result.data;
    serialized = JSON.stringify(dataForSize ?? null);
  } catch {
    return result;
  }
  if (typeof serialized !== "string" || serialized.length <= opts.maxChars) return result;
  return {
    ...result,
    data: {
      condensed: true,
      originalChars: serialized.length,
      note: opts.note ?? STALE_NOTE,
      ...headTail(serialized, opts.headChars, opts.tailChars)
    }
  };
}

/** The start and the end of a long serialized payload. */
export function headTail(text, headChars, tailChars) {
  return { head: text.slice(0, headChars), tail: text.slice(-tailChars) };
}
