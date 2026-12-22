import { capText, messageText, SUMMARY_MAX_CHARS, toolNamesById } from "./compaction-content.mjs";

const DEFAULT_AUTO_COMPACT = {
  enabled: false,
  messageCount: 40,
  estimatedTokens: 60000,
  // Connections that reuse a cached prefix only: the request size (as the
  // provider counted it) above which compaction runs even while the cache is
  // alive. Below it, resending history costs less than rewriting it.
  cachedContextTokens: 400_000,
  keepLastMessages: 10,
  strategy: "llm-summary",
  // Orthogonal to `strategy`: when true, tool-result messages in the
  // compactable region are dropped before the strategy runs. Mainly a cost
  // lever for `llm-summary` (the summarizer sees fewer tokens); a no-op for
  // `truncate-oldest`, which deletes the region regardless.
  dropToolResults: false
};

const COMPACT_STRATEGIES = new Set([
  "summarize-context",
  "summarize-aggressive",
  "truncate-oldest",
  "llm-summary"
]);

export function getCompactConfig(settings = {}) {
  const merged = {
    ...DEFAULT_AUTO_COMPACT,
    ...(settings.session?.autoCompact ?? {})
  };
  // Legacy migration: the old "drop-tool-results" strategy becomes the
  // deterministic summary plus the new orthogonal toggle, so existing
  // settings keep dropping tool noise without an LLM call.
  if (merged.strategy === "drop-tool-results") {
    merged.strategy = "summarize-context";
    merged.dropToolResults = true;
  }
  return merged;
}

export function getCompactStatus({ messages, settings = {} }) {
  const config = getCompactConfig(settings);
  const estimatedTokens = estimateTokens(messages);
  return {
    enabled: config.enabled,
    messageCount: messages.length,
    estimatedTokens,
    messageCountThreshold: config.messageCount,
    estimatedTokensThreshold: config.estimatedTokens,
    keepLastMessages: config.keepLastMessages,
    strategy: config.strategy,
    dropToolResults: config.dropToolResults === true,
    shouldCompact: shouldAutoCompact({ messages, settings })
  };
}

export function shouldAutoCompact({ messages, settings = {} }) {
  const config = getCompactConfig(settings);
  if (!config.enabled) return false;
  // Auto-compaction is triggered solely by the estimated token count
  // (issue #106). `messageCount` is no longer a trigger — it is retained in
  // settings/status only as an informational figure for backward compat.
  return estimateTokens(messages) > config.estimatedTokens;
}

export function compactMessages({
  messages,
  strategy = "summarize-context",
  keepLastMessages = 10,
  dropToolResults = false,
  now = new Date()
}) {
  if (!COMPACT_STRATEGIES.has(strategy)) {
    throw new Error(`Unknown compact strategy: ${strategy}`);
  }
  if (strategy === "llm-summary") {
    // Synchronous variant: fall through to summarize-context. Async callers
    // use compactMessagesLlm in compactor/llm-summary.mjs instead.
    strategy = "summarize-context";
  }
  const normalizedKeepLast = Math.max(1, Number(keepLastMessages) || DEFAULT_AUTO_COMPACT.keepLastMessages);
  const notCompacted = {
    compacted: false,
    messages,
    summary: "",
    removedMessages: 0,
    strategy,
    keepLastMessages: normalizedKeepLast
  };
  if (messages.length <= normalizedKeepLast + 1) return notCompacted;

  const { head, compactable, tail } = splitMessages(messages, normalizedKeepLast);
  if (compactable.length === 0) return notCompacted;

  if (strategy === "truncate-oldest") {
    // The whole compactable region is dropped; dropToolResults is moot here.
    return {
      compacted: true,
      messages: [...head, ...tail],
      summary: "",
      removedMessages: compactable.length,
      strategy,
      keepLastMessages: normalizedKeepLast
    };
  }

  // Orthogonal toggle: feed the summarizer only non-tool messages from the
  // compactable region so verbose tool output doesn't dominate (or inflate)
  // the summary. The region collapses to a single summary message either way,
  // so this never changes the surrounding transcript — only the summary body.
  const summarizable = dropToolResults
    ? compactable.filter((message) => message.role !== "tool")
    : compactable;
  if (summarizable.length === 0) {
    // Region was nothing but tool results and we dropped them — collapse to
    // nothing rather than minting an empty summary.
    return {
      compacted: true,
      messages: [...head, ...tail],
      summary: "",
      removedMessages: compactable.length,
      strategy,
      keepLastMessages: normalizedKeepLast
    };
  }

  const summary = strategy === "summarize-aggressive"
    ? buildAggressiveSummary(summarizable, now)
    : buildContextSummary(summarizable, now);
  return {
    compacted: true,
    messages: [
      ...head,
      {
        role: "system",
        content: summary,
        compacted: true,
        compactedAt: now.toISOString(),
        compactStrategy: strategy,
        originalMessageCount: compactable.length
      },
      ...tail
    ],
    summary,
    removedMessages: compactable.length - 1,
    strategy,
    keepLastMessages: normalizedKeepLast
  };
}

// A provider charges an image by its pixels, not by the length of its base64;
// a large screenshot lands around this many tokens.
const IMAGE_TOKEN_ESTIMATE = 1600;

export function estimateTokens(messages) {
  let chars = 0;
  let images = 0;
  for (const message of messages) {
    const rendered = messageText(message);
    chars += rendered.text.length;
    images += rendered.images;
  }
  return Math.ceil(chars / 4) + images * IMAGE_TOKEN_ESTIMATE;
}

function splitMessages(messages, keepLastMessages) {
  const firstSystem = messages[0]?.role === "system" ? [messages[0]] : [];
  const bodyStart = firstSystem.length;
  const tailStart = resolveTailStart(messages, keepLastMessages, bodyStart);
  return {
    head: firstSystem,
    compactable: messages.slice(bodyStart, tailStart),
    tail: messages.slice(tailStart)
  };
}

/**
 * Resolve the index where the kept "tail" begins.
 *
 * The naive boundary `messages.length - keepLast` can land *between* an
 * assistant `tool_use` message and its `tool_result`: the assistant half is
 * swept into the summarized/truncated region while the orphaned tool result
 * survives in the kept tail. On the next request the provider then emits a
 * `function_call_output` (OpenAI Responses) / `role:"tool"` message (Chat
 * Completions) with no preceding tool call, and the upstream rejects the
 * whole request with 400 "No tool call found for function call output with
 * call_id <id>".
 *
 * Walking the boundary backwards over any leading tool-result messages pulls
 * the originating assistant message back into the tail, keeping every
 * tool_use/tool_result pair together. `bodyStart` (the index just past a
 * leading system message) is the floor — we never reach into `head`.
 *
 * Exported so the session-level merge (agent/conversation.mjs) derives the
 * identical boundary; the two must agree or the summary body and the kept
 * tail would describe overlapping or disjoint message ranges.
 */
export function resolveTailStart(messages, keepLastMessages, bodyStart = 0) {
  let tailStart = Math.max(bodyStart, messages.length - keepLastMessages);
  while (tailStart > bodyStart && messages[tailStart]?.role === "tool") {
    tailStart -= 1;
  }
  return tailStart;
}

// Each section has its own budget so one long entry cannot crowd out the rest;
// SUMMARY_MAX_CHARS is the final guard.
function buildContextSummary(messages, now) {
  const entries = renderEntries(messages);
  const previous = previousSummaries(entries);
  const requests = entries.filter((entry) => entry.role === "user" && entry.text);
  // The first request states the task; keep it along with the latest ones.
  const users = requests.length > 8 ? [requests[0], ...requests.slice(-7)] : requests;
  const assistants = entries.filter((entry) => entry.role === "assistant" && !entry.calls && entry.text).slice(-8);
  const toolCalls = [...new Set(messages.flatMap(extractToolCallNames))];
  const toolResults = entries.filter((entry) => entry.role === "tool" && !entry.error).slice(-8);
  const errors = entries.filter((entry) => entry.error).slice(-5);
  const ids = extractIds(entries).slice(-20);
  const paths = extractPaths(entries).slice(0, 20);
  const list = (items, max) => items.map((entry) => shorten(entry.text, max)).join(" / ");
  const lines = [
    "【コンパクトサマリー】",
    `作成日時: ${now.toISOString()}`,
    `圧縮対象メッセージ数: ${messages.length}`,
    previous ? `これまでの要約: ${capText(previous, 4000)}` : null,
    users.length ? `ユーザー要求: ${list(users, 500)}` : null,
    assistants.length ? `アシスタント応答: ${list(assistants, 240)}` : null,
    toolCalls.length ? `ツール呼び出し: ${shorten(toolCalls.join(", "), 500)}` : null,
    toolResults.length ? `ツール結果: ${list(toolResults, 240)}` : null,
    errors.length ? `誤り: ${list(errors, 300)}` : null,
    ids.length ? `id: ${ids.join(", ")}` : null,
    paths.length ? `関連パス: ${paths.join(", ")}` : null
  ].filter(Boolean);
  return capText(`${lines.join("\n")}\n`, SUMMARY_MAX_CHARS);
}

function buildAggressiveSummary(messages, now) {
  const entries = renderEntries(messages);
  const previous = previousSummaries(entries);
  const paths = extractPaths(entries).slice(0, 12);
  const latestUser = entries.findLast((entry) => entry.role === "user");
  const toolCalls = [...new Set(messages.flatMap(extractToolCallNames))].slice(0, 12);
  const errors = entries.filter((entry) => entry.error).slice(-2);
  const ids = extractIds(entries).slice(-10);
  const summary = [
    "【コンパクトサマリー】",
    `作成日時: ${now.toISOString()}`,
    `圧縮対象メッセージ数: ${messages.length}`,
    previous ? `これまでの要約: ${capText(previous, 2000)}` : null,
    latestUser ? `最新の主要要求: ${shorten(latestUser.text, 500)}` : null,
    toolCalls.length ? `使用ツール: ${toolCalls.join(", ")}` : null,
    errors.length ? `誤り: ${errors.map((entry) => shorten(entry.text, 200)).join(" / ")}` : null,
    ids.length ? `id: ${ids.join(", ")}` : null,
    paths.length ? `関連パス: ${paths.join(", ")}` : null
  ].filter(Boolean).join("\n") + "\n";
  return capText(summary, SUMMARY_MAX_CHARS);
}

function renderEntries(messages) {
  const names = toolNamesById(messages);
  return messages.map((message) => {
    const { text } = messageText(message, names.get(message.tool_call_id));
    return {
      role: message.role,
      text,
      compacted: message.compacted === true,
      calls: (message.tool_calls?.length ?? 0) > 0,
      // messageToRawShape wraps a failed result as {"error": …}.
      error: message.role === "tool" && /^\{"error":|"summary":"Error:/.test(text)
    };
  });
}

function previousSummaries(entries) {
  return entries.filter((entry) => entry.compacted && entry.text).map((entry) => entry.text).join("\n");
}

const ID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|"(?:id|[A-Za-z_]*(?:Id|_id))"\s*:\s*"([\w.:-]{4,80})"/g;

function extractIds(entries) {
  const ids = new Set();
  for (const entry of entries) {
    if (entry.calls) continue; // tool-call ids are protocol noise
    for (const match of entry.text.matchAll(ID_PATTERN)) ids.add(match[1] ?? match[0]);
  }
  return [...ids];
}

function extractToolCallNames(message) {
  return (message.tool_calls ?? [])
    .map((toolCall) => toolCall.function?.name ?? toolCall.name)
    .filter(Boolean);
}

function extractPaths(entries) {
  const text = entries.map((entry) => entry.text).join("\n");
  const paths = text.match(/[A-Za-z]:\\[^\s"'`<>|]+|(?<![\w.-])(?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+/g) ?? [];
  return [...new Set(paths.map((path) => shorten(path, 200)))];
}

function shorten(value, max = 240) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 3)}...`;
}
