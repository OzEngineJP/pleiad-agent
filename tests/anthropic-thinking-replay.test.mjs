import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentSession } from "../src/agent/conversation.mjs";
import { staleToolCount } from "../src/providers/stale-tool-results.mjs";
import { toAnthropicMessages } from "../src/providers/format/anthropic.mjs";

const json = (value) => JSON.stringify(value);
const isThinking = (block) => block.type === "thinking" || block.type === "redacted_thinking";

// How the API compares history: parsed content, without cache markers.
function normalize(messages) {
  return messages.map((message) => ({
    role: message.role,
    content: (typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content)
      .map(({ cache_control: _marker, ...block }) => block)
  }));
}

/**
 * A stand-in for the Messages API that runs the prefix check: each thinking
 * block is bound to system, tools, earlier messages and the thinking before it.
 */
function fakeApi(script) {
  const bound = new Map();
  const api = { requests: [], rejected: 0, rejectNext: false };
  const keyOf = (block) => block.signature ?? block.data;

  function check(body) {
    const messages = normalize(body.messages);
    const tools = (body.tools ?? []).map(({ cache_control: _marker, ...tool }) => tool);
    const seen = [];
    const prefixAt = (index) => json([
      body.system ?? "", tools,
      messages.slice(0, index).map((m) => ({ ...m, content: m.content.filter((b) => !isThinking(b)) })),
      seen
    ]);
    for (const [index, message] of messages.entries()) {
      const thinking = message.content.filter(isThinking);
      if (thinking.length === 0) continue;
      const prefix = prefixAt(index);
      for (const block of thinking) {
        expect(body.messages[index].content.some((b) => isThinking(b) && b.cache_control)).toBe(false);
        if (bound.get(keyOf(block)) !== prefix) return false;
      }
      seen.push(...thinking.map(keyOf));
    }
    return { record: (content) => {
      const next = prefixAt(messages.length);
      for (const block of content.filter(isThinking)) bound.set(keyOf(block), next);
    } };
  }

  api.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    api.requests.push(body);
    const verdict = api.rejectNext ? false : check(body);
    api.rejectNext = false;
    if (!verdict) {
      api.rejected += 1;
      return new Response(json({ type: "error", error: { type: "invalid_request_error",
        message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation." } }),
        { status: 400, statusText: "Bad Request" });
    }
    const content = script[Math.min(api.requests.length - api.rejected - 1, script.length - 1)](api.requests.length);
    verdict.record(content);
    if (!body.stream) return new Response(json({ content, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    return new Response(sse(content), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return api;
}

// The same response as a stream: text, signature and tool input arrive as deltas.
function sse(content) {
  const events = [{ type: "message_start", message: { usage: { input_tokens: 1 } } }];
  content.forEach((block, index) => {
    const start = { ...block };
    const deltas = [];
    if (block.type === "thinking") {
      start.thinking = "";
      start.signature = "";
      deltas.push({ type: "thinking_delta", thinking: block.thinking }, { type: "signature_delta", signature: block.signature });
    } else if (block.type === "text") {
      start.text = "";
      deltas.push({ type: "text_delta", text: block.text });
    } else if (block.type === "tool_use") {
      start.input = {};
      deltas.push({ type: "input_json_delta", partial_json: json(block.input) });
    }
    events.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
  return events.map((event) => `event: ${event.type}\ndata: ${json(event)}\n\n`).join("");
}

let serial = 0;
const thinking = () => ({ type: "thinking", thinking: "", signature: `sig-${++serial}` });
const redacted = () => ({ type: "redacted_thinking", data: `redacted-${++serial}` });
const read = (n) => ({ type: "tool_use", id: `toolu_${n}`, name: "read_file", input: { filePath: "note.md" } });
const readRound = (n) => () => [thinking(), redacted(), { type: "text", text: `reading ${n}` }, read(n)];
const answer = (text) => () => [thinking(), { type: "text", text }];

const settings = ({ model = "claude-opus-5-6", stream = true, session = false, keepRecent = 10 } = {}) => ({
  defaultProvider: "fake",
  defaultModel: model,
  approvalMode: "full-auto",
  providers: { fake: { type: "anthropic", baseUrl: "http://fake.invalid", apiKeyEnv: "FAKE_ANTHROPIC_KEY", defaultModel: model, stream } },
  tools: { staleToolResults: { keepRecent, maxChars: 100, headChars: 20, tailChars: 20 } },
  agents: {},
  session: { enabled: session }
});

const assistantContent = (request) => request.messages
  .filter((message) => message.role === "assistant")
  .map((message) => message.content.map(({ cache_control: _marker, ...block }) => block));

describe("replaying Anthropic content blocks", () => {
  let cwd;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
    vi.stubEnv("FAKE_ANTHROPIC_KEY", "test-value");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });

  async function open(api, options = {}, extra = {}) {
    vi.stubGlobal("fetch", api.fetch);
    const session = new AgentSession({ settings: settings(options), cwd, ...extra });
    await session.initialize();
    return session;
  }

  async function writeNote(session, content = "a note line\n".repeat(50)) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(session.cwd, "note.md"), content);
  }

  it.each([true, false])("sends each response back block for block (stream: %s)", async (stream) => {
    const returned = [];
    const keep = (make) => () => {
      const content = make();
      returned.push(content);
      return content;
    };
    const api = fakeApi([readRound(1), readRound(2), answer("done"), answer("again")].map(keep));
    const session = await open(api, { stream });
    await writeNote(session);

    await session.runTurn("read the note", {});
    await session.runTurn("and once more", {});

    expect(api.rejected).toBe(0);
    expect(assistantContent(api.requests.at(-1))).toEqual(returned.slice(0, 3));
    // Each request only appends to the one before, so the prompt cache holds.
    for (const [index, request] of api.requests.slice(1).entries()) {
      const previous = normalize(api.requests[index].messages);
      expect(normalize(request.messages).slice(0, previous.length)).toEqual(previous);
    }
  });

  it("keeps the blocks across a reopen of the saved session", async () => {
    const api = fakeApi([readRound(1), answer("done"), answer("welcome back")]);
    const first = await open(api, { session: true });
    await writeNote(first);
    await first.runTurn("read the note", {});

    const reopened = await open(api, { session: true }, { sessionId: first.sessionId });
    await reopened.runTurn("continue", {});

    expect(api.rejected).toBe(0);
    const [tool, final] = assistantContent(api.requests.at(-1));
    expect(tool.map((block) => block.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);
    expect(final.map((block) => block.type)).toEqual(["thinking", "text"]);
  });

  it("does not condense results that stored thinking is bound to", async () => {
    const api = fakeApi([readRound(1), readRound(2), readRound(3), readRound(4), answer("done")]);
    const session = await open(api, { keepRecent: 1 });
    await writeNote(session);

    await session.runTurn("read the note", {});

    expect(api.rejected).toBe(0);
    for (const request of api.requests.slice(1)) {
      // Every earlier block still goes out, so the history only grew.
      expect(assistantContent(request).every((content) => content[0].type === "thinking")).toBe(true);
      expect(json(request.messages)).not.toContain("condensed");
    }
  });

  it("condenses as before when the conversation holds no thinking", () => {
    const messages = [{ role: "assistant", content: [] }, ...Array.from({ length: 3 }, () => ({ role: "tool", content: [] }))];
    expect(staleToolCount(messages, { keepRecent: 1 })).toBe(2);
  });

  it("leaves thinking out after the history before it changed, without an error", async () => {
    const api = fakeApi([readRound(1), answer("done"), answer("after summary"), answer("next")]);
    const session = await open(api);
    await writeNote(session);
    await session.runTurn("read the note", {});

    // As compaction does: earlier messages are replaced by a summary.
    await session.compact({ strategy: "summarize-context", keepLastMessages: 2 });
    await session.runTurn("continue", {});
    await session.runTurn("and on", {});

    expect(api.rejected).toBe(0);
    // The kept turns go without thinking; thinking produced after the change is sent again.
    expect(assistantContent(api.requests.at(-1)).map((content) => content.map((block) => block.type)))
      .toEqual([["text", "tool_use"], ["text"], ["thinking", "text"]]);
  });

  it("drops thinking when the system prompt changes and keeps text and tool calls", async () => {
    const api = fakeApi([readRound(1), answer("done"), answer("ok")]);
    const session = await open(api);
    await writeNote(session);
    await session.runTurn("read the note", {});
    session.messages[0].content[0].text += "\nA rule added later.";

    await session.runTurn("continue", {});

    expect(api.rejected).toBe(0);
    expect(assistantContent(api.requests.at(-1)).flat().map((block) => block.type))
      .toEqual(["text", "tool_use", "text"]);
  });

  it("keeps sending the blocks after switching to another Claude model and back", async () => {
    const api = fakeApi([answer("one"), answer("two"), answer("three")]);
    const session = await open(api);
    await session.runTurn("first", {});
    session.settings.providers.fake.defaultModel = "claude-sonnet-5-6";
    await session.runTurn("second", {});
    session.settings.providers.fake.defaultModel = "claude-opus-5-6";
    await session.runTurn("third", {});

    expect(api.rejected).toBe(0);
    expect(assistantContent(api.requests.at(-1)).map((content) => content[0].type)).toEqual(["thinking", "thinking"]);
  });

  it("does not send Claude's thinking to a model of another family", async () => {
    const api = fakeApi([answer("one"), answer("two")]);
    const session = await open(api);
    await session.runTurn("first", {});
    session.settings.providers.fake.defaultModel = "other-model";
    await session.runTurn("second", {});

    expect(assistantContent(api.requests.at(-1)).flat().map((block) => block.type)).toEqual(["text"]);
  });

  it("retries without thinking when the API rejects it, and stays usable", async () => {
    const api = fakeApi([answer("one"), answer("two"), answer("three")]);
    const session = await open(api);
    await session.runTurn("first", {});
    api.rejectNext = true;
    await session.runTurn("second", {});
    await session.runTurn("third", {});

    expect(api.rejected).toBe(1);
    expect(api.requests).toHaveLength(4);
    // Only the answer produced after the rejection sends its thinking again.
    expect(assistantContent(api.requests.at(-1)).map((content) => content.map((block) => block.type)))
      .toEqual([["text"], ["thinking", "text"]]);
  });

  it("recovers from a context overflow without the API rejecting the kept turns", async () => {
    const api = fakeApi([readRound(1), answer("done"), answer("recovered"), answer("next")]);
    const session = await open(api);
    await writeNote(session);
    await session.runTurn("read the note", {});
    session.settings.session.autoCompact = { keepLastMessages: 2, strategy: "llm-summary" };

    const real = api.fetch;
    let overflowed = false;
    vi.stubGlobal("fetch", async (url, init) => {
      const main = JSON.parse(init.body).tools?.length > 0;
      if (main && !overflowed) {
        overflowed = true;
        return new Response(json({ type: "error", error: { message: "prompt is too long: 1200000 tokens > 1000000 maximum" } }),
          { status: 400, statusText: "Bad Request" });
      }
      if (!main) return new Response(json({ content: [{ type: "text", text: "summary" }], usage: {} }), { status: 200 });
      return real(url, init);
    });
    await session.runTurn("continue", {});
    await session.runTurn("and on", {});

    expect(overflowed).toBe(true);
    expect(api.rejected).toBe(0);
    expect(assistantContent(api.requests.at(-1)).at(-1).map((block) => block.type)).toEqual(["thinking", "text"]);
  });

  it("falls back to the stored message when its tool calls were cut", () => {
    const { anthropicMessages } = toAnthropicMessages([{
      role: "assistant",
      content: [{ kind: "text", text: "kept" }],
      meta: { providerContent: { model: "claude-opus-5-6", prefix: "p", blocks: [thinking(), read(9)] } }
    }]);
    expect(anthropicMessages.map((message) => message.content)).toEqual(["kept"]);
  });
});
