import { expect, it } from "vitest";
import { condenseStaleToolResults } from "../src/providers/stale-tool-results.mjs";
import { validateSettings } from "../src/config/schema.mjs";
import { runOpenAiCompatibleProvider } from "../src/providers/openai-compatible.mjs";
import { applyPromptCacheBreakpoints } from "../src/providers/format/prompt-cache.mjs";
import { toAnthropicMessages, toAnthropicTools } from "../src/providers/format/anthropic.mjs";

// Count blocks, not tokens. Breakpoints select prefixes but aren't prompt bytes.
function promptCache() {
  const saved = new Map();
  return (blocks) => {
    const ends = [];
    const bytes = blocks.map(({ cache_control, ...block }, i) => {
      if (cache_control) ends.push(i + 1);
      return JSON.stringify(block);
    });
    expect(ends.length).toBeLessThanOrEqual(4);
    let read = 0;
    for (const end of ends) {
      for (let n = end; n > Math.max(read, end - 20); n--) {
        if (saved.get(n)?.every((value, i) => value === bytes[i])) {
          read = n;
          break;
        }
      }
    }
    for (const end of ends) saved.set(end, bytes.slice(0, end));
    return { read, write: blocks.length - read, total: blocks.length };
  };
}

const definitions = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];

function toolHistory() {
  const history = [{ role: "system", content: "rules" }, { role: "user", content: "start" }];
  let count = 0;
  return (batch = 1, size = 7000) => {
    const calls = Array.from({ length: batch }, () => ({
      kind: "tool_use", name: "read", toolCallId: String(++count), args: {}
    }));
    history.push({ role: "assistant", content: calls });
    for (const { toolCallId } of calls) {
      history.push({ role: "tool", content: [
        { kind: "tool_result", toolCallId, ok: true, result: { data: "x".repeat(size) } }
      ] });
    }
    return condenseStaleToolResults(history);
  };
}

function conversation() {
  const cache = promptCache();
  const tools = toAnthropicTools(definitions);
  const append = toolHistory();
  return (batch, size) => {
    const { system, anthropicMessages } = toAnthropicMessages(append(batch, size));
    // Model adjacent user messages as one turn, including parallel results.
    const turns = [];
    for (const message of anthropicMessages) {
      if (message.role === "user" && turns.at(-1)?.role === "user") {
        turns.at(-1).content.push(...message.content);
      } else turns.push(message);
    }
    const blocks = applyPromptCacheBreakpoints(turns).flatMap(({ role, content }) =>
      content.map((block) => ({ role, ...block })));
    const results = blocks.filter((block) => block.type === "tool_result");
    return {
      ...cache([...tools, { system }, ...blocks]),
      marked: results.filter((block) => block.cache_control).map((block) => block.tool_use_id),
      condensed: results.filter((block) => block.content.includes('"condensed":true')).length
    };
  };
}

it("reuses the previous stale prefix on successive oversized results", () => {
  const round = conversation();
  for (let i = 1; i <= 10; i++) expect(round().marked).toEqual([String(i)]);
  const first = round();
  expect(first.condensed).toBe(1);
  for (let i = 2; i <= 6; i++) {
    const next = round();
    expect(next.condensed).toBe(i);
    expect(next.read).toBe(3 + 2 * (i - 1));
    expect(next.write).toBe(22);
  }
});

it("reads the full previous request while results stay unchanged", () => {
  const round = conversation();
  let previous = round(1, 10);
  for (let i = 2; i <= 13; i++) {
    const next = round(1, 10);
    expect(next.read).toBe(previous.total);
    expect(next.write).toBe(2);
    previous = next;
  }
  expect(previous.marked).toEqual(["3", "13"]);
});

it("reads through a small boundary when the first large result changes", () => {
  const round = conversation();
  round(1, 10);
  for (let i = 0; i < 10; i++) round();
  const next = round();
  expect(next.condensed).toBe(1);
  expect(next.read).toBe(5);
});

it("reuses a boundary inside a parallel batch of results", () => {
  const round = conversation();
  round(3);
  for (let i = 0; i < 7; i++) round();
  const first = round();
  const next = round();
  expect(next.read).toBe(3 + 3 + 1);
  expect(first.marked).toEqual(["1", "11"]);
  expect(next.marked).toEqual(["2", "12"]);
});

const provider = {
  type: "openai-compatible", baseUrl: "https://example.invalid",
  apiKeyEnv: "TEST_KEY", defaultModel: "anthropic/test"
};

async function chatBody(messages, options = {}) {
  let body;
  await runOpenAiCompatibleProvider({
    provider: { ...provider, ...options }, model: provider.defaultModel,
    apiKey: "test", messages, tools: definitions, stream: false,
    fetchImpl: async (_, request) => {
      body = JSON.parse(request.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }
  });
  return body;
}

// The relay adds automatic caching and a system marker only for unmarked requests.
function relay(body) {
  if (body.cache_control || body.tools.some((tool) => tool.cache_control)
    || body.messages.some(({ content }) => Array.isArray(content) && content.some((part) => part.cache_control))) return;
  body.cache_control = { type: "ephemeral" };
  const first = body.messages[0];
  if (first.role === "system" && typeof first.content === "string") {
    first.content = [{ type: "text", text: first.content, cache_control: body.cache_control }];
  }
}

it("reuses the stale prefix on opted-in Chat Completions requests through a relay", async () => {
  const options = { promptCaching: true };
  expect(validateSettings({ providers: { chat: { ...provider, ...options } } })).toEqual([]);
  const append = toolHistory();
  const cache = promptCache();
  for (let i = 1; i <= 16; i++) {
    const body = await chatBody(append(), options);
    relay(body);
    expect(body.cache_control).toBeUndefined();
    // Treat marked text parts as breakpoints on their corresponding result.
    const blocks = body.messages.flatMap(({ role, content, tool_calls, tool_call_id }) => {
      if (tool_calls) return tool_calls;
      const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
      return parts.map((part) => ({ role, tool_call_id, ...part }));
    });
    const marked = blocks.filter((b) => b.cache_control).map((b) => b.tool_call_id ?? b.role);
    expect(marked).toEqual(i <= 10 ? ["system", String(i)] : ["system", String(i - 10), String(i)]);
    const { read, write } = cache([...body.tools, ...blocks]);
    if (i > 1 && i <= 10) expect(write).toBe(2);
    if (i > 11) {
      expect(read).toBe(3 + 2 * (i - 11));
      expect(write).toBe(22);
    }
  }
});

it("leaves Chat Completions unmarked unless explicitly enabled", async () => {
  const history = toolHistory()(12);
  for (const options of [{}, { promptCaching: false }]) {
    const body = await chatBody(history, options);
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(typeof body.messages.at(-1).content).toBe("string");
    relay(body);
    expect(body.cache_control).toBeDefined();
    expect(body.messages[0].content[0].cache_control).toBeDefined();
  }
});

it("marks the first user when Chat Completions has no system message", async () => {
  const body = await chatBody(toolHistory()().slice(1), { promptCaching: true });
  expect(body.messages[0].content).toEqual([{ type: "text", text: "start", cache_control: { type: "ephemeral" } }]);
});
