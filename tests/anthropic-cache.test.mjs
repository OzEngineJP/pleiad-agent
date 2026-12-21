import { expect, it } from "vitest";
import { condenseStaleToolResults } from "../src/providers/stale-tool-results.mjs";
import { applyPromptCacheBreakpoints, toAnthropicMessages, toAnthropicTools } from "../src/providers/format/anthropic.mjs";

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

function conversation() {
  const cache = promptCache();
  const tools = toAnthropicTools([{ function: { name: "read", parameters: { type: "object" } } }]);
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
    const { system, anthropicMessages } = toAnthropicMessages(condenseStaleToolResults(history));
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
