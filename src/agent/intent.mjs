const WRITE_INTENT_PATTERNS = [
  /作成/,
  /保存/,
  /書い/,
  /生成/,
  /改修/,
  /更新/,
  /編集/,
  /create/i,
  /write/i,
  /save/i,
  /generate/i,
  /update/i,
  /edit/i
];

const FILE_HINT_PATTERNS = [
  /\.md\b/i,
  /\.html\b/i,
  /\.json\b/i,
  /\.mjs\b/i,
  /\.js\b/i,
  /\.ts\b/i,
  /ファイル/,
  /temporary/,
  /plan/i
];

export function requiresFileMutation(prompt) {
  return WRITE_INTENT_PATTERNS.some((pattern) => pattern.test(prompt))
    && FILE_HINT_PATTERNS.some((pattern) => pattern.test(prompt));
}

/**
 * Detect whether the message stream from `startIndex` onward contains a
 * successful mutation tool result. Accepts both the Phase 2 internal
 * Message[] (with `content: ContentBlock[]`) and the legacy raw shape
 * (string content) so that persisted state.json files written before the
 * Phase 2 migration still report intent correctly.
 */
export function hasMutationToolResult(messages, startIndex = 0) {
  return messages.slice(startIndex).some((message) => {
    if (message.role !== "tool") return false;
    if (typeof message.content === "string") {
      return /"path"\s*:|"bytes"\s*:|"hunks"\s*:/.test(message.content)
        && !/"skipped"\s*:\s*true/.test(message.content);
    }
    if (!Array.isArray(message.content)) return false;
    return message.content.some(isSuccessfulMutationBlock);
  });
}

function isSuccessfulMutationBlock(block) {
  if (!block || block.kind !== "tool_result") return false;
  if (block.ok === false) return false;
  const data = block.result?.data;
  if (data == null) return false;
  if (Array.isArray(data)) {
    return data.some((entry) => entry && (entry.path != null || entry.bytes != null || entry.hunks != null) && entry.skipped !== true);
  }
  if (data.skipped === true) return false;
  return data.path != null || data.bytes != null || data.hunks != null;
}

// --- Pleiad Agent runner task-completion enforcement ---------------------------
//
// The pleiad-agent runner spawns pleiad-agent with a prompt that ends with a
// `## Meta` JSON block listing role / ticket / task / project. A worker
