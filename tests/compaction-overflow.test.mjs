import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { AgentSession } from "../src/agent/conversation.mjs";
import { EventBus } from "../src/core/events/bus.mjs";
import { compactMessagesLlm } from "../src/compactor/llm-summary.mjs";
import { estimateTokens } from "../src/session/compactor.mjs";
import { SUMMARY_MAX_CHARS } from "../src/session/compaction-content.mjs";
import { isContextOverflowError } from "../src/providers/context-overflow.mjs";

const BASE64 = randomBytes(120_000).toString("base64");
const BASE64_PART = BASE64.slice(1000, 1100);

const overflow = () => new Error("Provider request failed: 400 Bad Request\n"
  + "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 1000500 tokens > 1000000 maximum\"}}");

const size = (value) => JSON.stringify(value).length;

function imageResult(index) {
  return {
    kind: "mcp",
    summary: `attachment ${index} read`,
    data: {
      tool: "read_attachment",
      response: {
        content: [
          { type: "text", text: `attachment id a-${index}` },
          { type: "image", mimeType: "image/png", data: BASE64 }
        ]
      }
    }
  };
}

function toolPair(index, result) {
  return [
    { role: "assistant", content: [{ kind: "tool_use", toolCallId: `call-${index}`, name: "read_attachment", args: { id: `a-${index}` } }] },
    { role: "tool", toolCallId: `call-${index}`, content: [{ kind: "tool_result", toolCallId: `call-${index}`, ok: true, result }] }
  ];
}

function imageConversation() {
  return [
    { role: "system", content: "system" },
    { role: "user", content: "review the designs in docs/design/top.md" },
    ...[1, 2, 3].flatMap((index) => toolPair(index, imageResult(index))),
    { role: "assistant", content: "the second design is approved" },
    { role: "user", content: "continue" }
  ];
}

function expectPairs(messages) {
  const open = new Set();
  for (const message of messages) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.kind === "tool_use") open.add(block.toolCallId);
      if (block.kind === "tool_result") {
        expect(open.has(block.toolCallId)).toBe(true);
        open.delete(block.toolCallId);
      }
    }
  }
  expect(open.size).toBe(0);
}

const settings = (overrides = {}) => ({
  defaultProvider: "scripted",
  defaultModel: "m",
  approvalMode: "full-auto",
  providers: { scripted: { type: "openai-compatible" } },
  tools: {},
  agents: {},
  session: { enabled: false, autoCompact: { keepLastMessages: 2, strategy: "llm-summary" } },
  ...overrides
});

async function withSession(options, run) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
  try {
    const events = new EventBus();
    const session = new AgentSession({ settings: settings(), cwd, events, ...options });
    await session.initialize();
    return await run({ session, events, cwd });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

const summaryOf = (session) => session.messages.find((message) => message.compacted === true);
const summaryText = (session) => summaryOf(session).content[0].text;
const answer = (content) => ({ message: { role: "assistant", content }, toolCalls: [], usage: {} });

describe("compaction of binary content", () => {
  it.each(["summarize-context", "summarize-aggressive", "truncate-oldest", "llm-summary"])(
    "%s never turns image data into text",
    async (strategy) => {
      await withSession({ messages: imageConversation() }, async ({ session }) => {
        let sent = "";
        const result = await session.compact({
          strategy,
          runProviderImpl: async ({ messages }) => {
            sent = messages[1].content;
            return { text: "S".repeat(50_000) };
          }
        });
        expect(result.compacted).toBe(true);
        expect(size(session.messages)).toBeLessThan(20_000);
        expect(JSON.stringify(session.messages)).not.toContain(BASE64_PART);
        expectPairs(session.messages);
        if (strategy === "truncate-oldest") return;
        expect(summaryText(session).length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
        if (strategy === "summarize-context") {
          expect(summaryText(session)).toContain("binary omitted: image/png");
          expect(summaryText(session)).toContain("docs/design/top.md");
        }
        if (strategy === "llm-summary") {
          expect(sent).toContain("binary omitted: image/png");
          expect(sent).toContain("from tool read_attachment");
          expect(sent).not.toContain(BASE64_PART);
        }
      });
    }
  );

  it("counts an image as an image, not as its base64 text", () => {
    const tokens = estimateTokens([{ role: "tool", content: JSON.stringify(imageResult(1)) }]);
    expect(tokens).toBeGreaterThan(1000);
    expect(tokens).toBeLessThan(2500);
  });

  it("strips base64 printed by a shell command and data URLs", async () => {
    const wrapped = BASE64.match(/.{1,76}/g).join("\n");
    const result = await compactMessagesLlm({
      messages: [
        { role: "user", content: `see data:image/png;base64,${BASE64}` },
        { role: "tool", content: JSON.stringify({ stdout: wrapped }) },
        { role: "user", content: "next" }
      ],
      keepLastMessages: 1,
      fallbackStrategy: "summarize-context"
    });
    expect(result.summary).toContain("binary omitted");
    expect(result.summary).not.toContain(BASE64.slice(0, 60));
  });
});

describe("summarizer request size", () => {
  const long = () => Array.from({ length: 60 }, (_, index) => ({ role: "user", content: `${index} ${"word ".repeat(2000)}` }));

  it("asks again with a smaller transcript when the model says it is too long", async () => {
    const lengths = [];
    const result = await compactMessagesLlm({
      messages: long(),
      keepLastMessages: 1,
      runProviderImpl: async ({ messages }) => {
        lengths.push(messages[1].content.length);
        if (messages[1].content.length > 30_000) throw overflow();
        return { text: "short summary" };
      }
    });
    expect(result).toMatchObject({ summary: "short summary", llmFallback: false });
    expect(lengths[0]).toBeLessThan(210_000);
    expect(lengths.length).toBeGreaterThan(1);
    expect(lengths.at(-1)).toBeLessThanOrEqual(30_000);
  });

  it("falls back to a capped deterministic summary when no size is accepted", async () => {
    let calls = 0;
    const result = await compactMessagesLlm({
      messages: long(),
      keepLastMessages: 1,
      runProviderImpl: async () => {
        calls += 1;
        throw overflow();
      }
    });
    expect(result.llmFallback).toBe(true);
    expect(result.fallbackReason).toContain("prompt is too long");
    expect(result.summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(calls).toBeLessThanOrEqual(4);
  });
});

describe("recovery from a context overflow", () => {
  // Rejects any conversation request above the limit, as the provider would.
  function provider(limit = 60_000) {
    const calls = { main: 0, summary: 0, accepted: null };
    const run = async ({ messages, stream }) => {
      if (stream === false) {
        calls.summary += 1;
        return { text: "recovered summary" };
      }
      calls.main += 1;
      if (size(messages) > limit) throw overflow();
      calls.accepted = messages;
      return answer("done");
    };
    return { calls, run };
  }

  // What an older version left behind: a summary made mostly of image data.
  const brokenSummary = () => ({
    role: "system",
    compacted: true,
    compactStrategy: "llm-summary",
    content: `【コンパクトサマリー】\nユーザー要求: build the page\nツール結果: {"data":"${BASE64.repeat(6)}"}\n関連パス: src/top.mjs`
  });

  it.each([
    ["a short conversation", 10],
    ["a compactable conversation", 2]
  ])("repairs %s holding a huge old summary and finishes the turn", async (_, keepLastMessages) => {
    const messages = [
      { role: "system", content: "system" },
      brokenSummary(),
      { role: "user", content: "approve" },
      { role: "assistant", content: "approved" }
    ];
    await withSession({
      messages,
      settings: settings({ session: { enabled: false, autoCompact: { keepLastMessages, strategy: "llm-summary" } } })
    }, async ({ session }) => {
      const { calls, run } = provider();
      const result = await session.runTurn("continue", { runProviderImpl: run });
      expect(result.error).toBeUndefined();
      expect(calls.main).toBe(2);
      expect(JSON.stringify(calls.accepted)).not.toContain(BASE64_PART);
      expect(summaryText(session).length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
      expect(session.messages.filter((message) => message.role === "user").at(-1).content[0].text).toBe("continue");
    });
  });

  it("condenses huge payloads inside the kept tail without splitting tool pairs", async () => {
    const huge = { kind: "shell", summary: "ran", data: { stdout: "line of output\n".repeat(20_000) } };
    const messages = [
      { role: "system", content: "system" },
      { role: "user", content: "run it" },
      ...toolPair(1, huge),
      ...toolPair(2, huge),
      { role: "assistant", content: "ran twice" }
    ];
    await withSession({
      messages,
      settings: settings({ session: { enabled: false, autoCompact: { keepLastMessages: 10, strategy: "llm-summary" } } })
    }, async ({ session }) => {
      const { calls, run } = provider();
      const result = await session.runTurn("continue", { runProviderImpl: run });
      expect(result.error).toBeUndefined();
      expect(calls.main).toBe(2);
      expect(size(session.messages)).toBeLessThan(20_000);
      expectPairs(session.messages);
      expectPairs(calls.accepted);
    });
  });

  it("retries only once, then reports the overflow", async () => {
    await withSession({ messages: imageConversation() }, async ({ session, events }) => {
      const failed = [];
      events.on("turn.failed", (event) => failed.push(event));
      let main = 0;
      const run = async ({ stream }) => {
        if (stream === false) return { text: "summary" };
        main += 1;
        throw overflow();
      };
      await expect(session.runTurn("continue", { runProviderImpl: run })).rejects.toThrow("prompt is too long");
      expect(main).toBe(2);
      expect(failed).toHaveLength(1);
      expect(session.runningTurn).toBe(false);
    });
  });

  it("does not compact or retry for other errors", async () => {
    await withSession({ messages: imageConversation() }, async ({ session, events }) => {
      const compactions = [];
      events.on("compact.started", (event) => compactions.push(event));
      let calls = 0;
      await expect(session.runTurn("continue", {
        runProviderImpl: async () => {
          calls += 1;
          throw new Error("Provider request failed: 500 Internal Server Error");
        }
      })).rejects.toThrow("500");
      expect(calls).toBe(1);
      expect(compactions).toHaveLength(0);
    });
  });

  it("repeats only the model call: finished tools do not run again", async () => {
    await withSession({
      settings: settings({ session: { enabled: false, autoCompact: { keepLastMessages: 1, strategy: "llm-summary" } } })
    }, async ({ session, events }) => {
      const executed = [];
      events.on("tool.call.completed", (event) => executed.push(event.toolCallId));
      const call = (id, name, args) => ({ message: { role: "assistant" }, toolCalls: [{ id, name, args }], usage: {} });
      let main = 0;
      const run = async ({ stream }) => {
        if (stream === false) return { text: "wrote plan.md" };
        main += 1;
        if (main === 1) return call("w1", "write_file", { filePath: "plan.md", content: "outline" });
        // A failed read: its result must not stand in for the write above.
        if (main === 2) return call("r1", "read_file", { filePath: "missing.md" });
        if (main === 3) throw overflow();
        return answer("plan.md is written");
      };
      const result = await session.runTurn("Please create plan.md with the outline.", { runProviderImpl: run });
      expect(result.error).toBeUndefined();
      // The write was summarized away; that must not read as "nothing written".
      expect(main).toBe(4);
      expect(executed).toEqual(["w1", "r1"]);
      expect(summaryOf(session)).toBeDefined();
      expectPairs(session.messages);
    });
  });
});

describe("overflow detection", () => {
  it.each([
    "prompt is too long: 1200000 tokens > 1000000 maximum",
    "Provider request failed: 400 {\"error\":{\"code\":\"context_length_exceeded\"}}",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
    "The input token count (1200000) exceeds the maximum number of tokens allowed"
  ])("recognizes %s", (message) => {
    expect(isContextOverflowError(new Error(message))).toBe(true);
  });

  it("recognizes an error code and ignores rate limits", () => {
    expect(isContextOverflowError(Object.assign(new Error("rejected"), { code: "context_length_exceeded" }))).toBe(true);
    expect(isContextOverflowError(new Error("Provider request failed: 429 input token count exceeds the limit"))).toBe(false);
    expect(isContextOverflowError(new Error("invalid api key"))).toBe(false);
  });
});
