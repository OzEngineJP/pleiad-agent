/**
 * What compaction is allowed to read and keep from a message.
 *
 * Compaction turns messages into TEXT (the summarizer's transcript, the
 * deterministic summary, the token estimate). Image and other binary payloads
 * must never travel that way: a few screenshots are millions of base64
 * characters, more than any context window. Every text path goes through
 * {@link messageText}, which replaces binaries with a short marker.
 */
import { condenseToolResult, STALE_TOOL_RESULT_DEFAULTS } from "../providers/stale-tool-results.mjs";
import { isImageMime } from "../providers/image-hydration.mjs";

/** Upper bound of a compaction summary, whichever strategy wrote it. */
export const SUMMARY_MAX_CHARS = 12_000;

// Caps used when a request no longer fits the model (recovery only).
const RECOVERY_USER_CHARS = 40_000;
const RECOVERY_ASSISTANT_CHARS = 30_000;
const RECOVERY_NOTE = "Tool result condensed because the conversation exceeded the model's context window. Head/tail of the serialized payload preserved below; re-run the tool with a narrower request if you need more.";

const DATA_URL = /data:([\w.+-]+\/[\w.+-]+)?(?:;[\w-]+=[^;,"'\s]+)*;base64,[A-Za-z0-9+/]{64,}={0,2}/g;
// Both only start at the beginning of a run: retrying from every offset inside
// a long run takes quadratic time.
const BASE64_RUN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{512,}={0,2}/g;
// `base64` command output: the same payload wrapped into lines.
const BASE64_LINES = /(?<![A-Za-z0-9+/])(?:[A-Za-z0-9+/]{60,}\r?\n){8,}[A-Za-z0-9+/]*={0,2}/g;

function marker(mime, chars, tool) {
  const kb = Math.max(1, Math.round(chars * 3 / 4 / 1024));
  return `[binary omitted: ${mime || "base64 data"}, ${chars} base64 chars (~${kb} KB)${tool ? `, from tool ${tool}` : ""}]`;
}

// Long unbroken runs are only treated as base64 when they mix cases and digits,
// so repeated characters and hex dumps survive.
function looksEncoded(run) {
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
}

function stripText(text, ctx) {
  if (text.length < 64) return text;
  return text
    .replace(DATA_URL, (match, mime) => {
      if (mime?.startsWith("image/")) ctx.images += 1;
      return marker(mime, match.length - match.indexOf(",") - 1, ctx.tool);
    })
    .replace(BASE64_LINES, (match) => looksEncoded(match) ? marker("", match.length, ctx.tool) : match)
    .replace(BASE64_RUN, (match) => looksEncoded(match) ? marker("", match.length, ctx.tool) : match);
}

/** A typed binary item (MCP, Anthropic or internal shape), else null. */
function binaryItem(value) {
  if (value.kind === "image" && typeof value.dataBase64 === "string") {
    return { mime: value.mime ?? "image", data: value.dataBase64 };
  }
  if ((value.type === "image" || value.type === "audio") && typeof value.data === "string") {
    return { mime: value.mimeType ?? value.type, data: value.data };
  }
  if (value.source?.type === "base64" && typeof value.source.data === "string") {
    return { mime: value.source.media_type ?? value.type, data: value.source.data };
  }
  if (typeof value.blob === "string") return { mime: value.mimeType ?? "resource", data: value.blob };
  return null;
}

function strip(value, ctx) {
  if (typeof value === "string") return stripText(value, ctx);
  if (Array.isArray(value)) return value.map((entry) => strip(entry, ctx));
  if (!value || typeof value !== "object") return value;
  const binary = binaryItem(value);
  if (binary) {
    if (String(binary.mime).startsWith("image")) ctx.images += 1;
    return marker(binary.mime, binary.data.length, ctx.tool);
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, strip(entry, ctx)]));
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Text form of a raw-shape (`role` / `content` / `tool_calls`) or block-shape
 * message, with binaries replaced by markers.
 *
 * @returns {{ text: string, images: number }} `images` counts the replaced
 *   images so token estimates can charge them as images.
 */
export function messageText(message, toolName) {
  let content = message.content;
  if (message.role === "tool" && typeof content === "string") content = parseJson(content) ?? content;
  if (content == null && message.tool_calls) content = message.tool_calls;
  const ctx = { images: 0, tool: toolName ?? content?.data?.tool };
  const stripped = strip(content ?? "", ctx);
  return { text: typeof stripped === "string" ? stripped : JSON.stringify(stripped), images: ctx.images };
}

/** `tool_call_id` to tool name, from the assistant messages that made the calls. */
export function toolNamesById(messages) {
  const names = new Map();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      const name = call.function?.name ?? call.name;
      if (call.id && name) names.set(call.id, name);
    }
  }
  return names;
}

/** Keep the head and the tail of an oversized string. */
export function capText(text, max) {
  if (text.length <= max) return text;
  const note = `\n…[${text.length - max} or more chars omitted]…\n`;
  const room = Math.max(0, max - note.length);
  const head = Math.ceil(room * 0.7);
  return `${text.slice(0, head)}${note}${text.slice(text.length - (room - head))}`;
}

/** Cap a string only when it is oversized, dropping binaries first. */
function shrinkText(text, max) {
  if (typeof text !== "string" || text.length <= max) return text;
  return capText(stripText(text, { images: 0 }), max);
}

function shrinkArgs(value, max) {
  if (typeof value === "string") return shrinkText(value, max);
  if (Array.isArray(value)) return mapChanged(value, (entry) => shrinkArgs(entry, max));
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const next = entries.map(([key, entry]) => [key, shrinkArgs(entry, max)]);
  return next.some(([, entry], index) => entry !== entries[index][1]) ? Object.fromEntries(next) : value;
}

function mapChanged(list, fn) {
  const next = list.map(fn);
  return next.some((entry, index) => entry !== list[index]) ? next : list;
}

function shrinkToolResult(result) {
  if (!result || typeof result !== "object") return result;
  let next = result;
  const content = next.data?.response?.content;
  if (Array.isArray(content)) {
    // Images the provider adapters send as images stay; any other binary would
    // be serialized as text.
    const cleaned = mapChanged(content, (item) => {
      if (!item || typeof item !== "object" || (item.type === "image" && isImageMime(item.mimeType))) return item;
      const binary = binaryItem(item.resource ?? item);
      return binary ? { type: "text", text: marker(binary.mime, binary.data.length, next.data.tool) } : item;
    });
    if (cleaned !== content) {
      next = { ...next, data: { ...next.data, response: { ...next.data.response, content: cleaned } } };
    }
  }
  const { maxChars } = STALE_TOOL_RESULT_DEFAULTS;
  const summary = shrinkText(next.summary, maxChars);
  if (summary !== next.summary) next = { ...next, summary };
  const condensed = condenseToolResult(next, { ...STALE_TOOL_RESULT_DEFAULTS, note: RECOVERY_NOTE });
  if (condensed === next) return next;
  // The turn loop reads which tool ran from the payload; keep that.
  const tool = next.data?.tool;
  return tool ? { ...condensed, data: { ...condensed.data, tool } } : condensed;
}

function shrinkBlock(block, role, compacted) {
  if (block?.kind === "text") {
    const max = compacted ? SUMMARY_MAX_CHARS : role === "assistant" ? RECOVERY_ASSISTANT_CHARS : RECOVERY_USER_CHARS;
    const text = shrinkText(block.text, max);
    return text === block.text ? block : { ...block, text };
  }
  if (block?.kind === "tool_use") {
    const args = shrinkArgs(block.args, STALE_TOOL_RESULT_DEFAULTS.maxChars);
    return args === block.args ? block : { ...block, args };
  }
  if (block?.kind === "tool_result") {
    const result = shrinkToolResult(block.result);
    return result === block.result ? block : { ...block, result };
  }
  return block;
}

/**
 * Cap the oversized parts of the messages compaction keeps verbatim: recent
 * tool results and arguments, huge texts, and summaries written by older
 * versions. The instruction prompt is never touched. Pairs of tool call and
 * result stay as they are; only their payloads get smaller.
 *
 * @returns {Array<object>} the same array when nothing was oversized.
 */
export function shrinkMessages(messages) {
  return mapChanged(messages, (message) => {
    const compacted = message?.compacted === true;
    if (!message || (message.role === "system" && !compacted)) return message;
    if (typeof message.content === "string") {
      const text = shrinkText(message.content, compacted ? SUMMARY_MAX_CHARS : RECOVERY_USER_CHARS);
      return text === message.content ? message : { ...message, content: text };
    }
    if (!Array.isArray(message.content)) return message;
    const content = mapChanged(message.content, (block) => shrinkBlock(block, message.role, compacted));
    return content === message.content ? message : { ...message, content };
  });
}
