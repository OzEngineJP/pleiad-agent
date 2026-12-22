// While tools run, the cached prefix of the last request is read again before it
// expires: only then, only where it pays, and without touching the conversation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/agent/conversation.mjs";
import { runAnthropicProvider } from "../src/providers/anthropic.mjs";
import { keepPromptCacheWarm } from "../src/providers/prompt-cache-refresh.mjs";
import {
  LEDGER,
  PROMPT_CACHE_MAX_REFRESHES,
  PROMPT_CACHE_REFRESH_MIN_TOKENS
} from "../src/execution-limits.mjs";

const MINUTE = 60_000;
// Sent 30 s before the 5 minutes the entry lives.
const INTERVAL = 4.5 * MINUTE;

beforeEach(() => {
  vi.stubEnv("FAKE_KEY", "fake");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const advance = (ms) => vi.advanceTimersByTimeAsync(ms);

function fakeRefresh({ tokens = 300_000, usage = { cacheReadTokens: tokens }, send } = {}) {
  const sentAfter = [];
  const sentAt = Date.now();
  return {
    sentAt,
    tokens,
    sentAfter,
    send: send ?? (async () => {
      sentAfter.push(Date.now() - sentAt);
      return { inputTokens: 0, outputTokens: 0, ...usage };
    })
  };
}

describe("keepPromptCacheWarm", () => {
  it("reads the prefix before it expires, again and again, until the tools are done", async () => {
    const refresh = fakeRefresh();
    const recorded = [];
    const stop = keepPromptCacheWarm({ refresh, onUsage: (usage) => recorded.push(usage) });
    await advance(INTERVAL - 1);
    expect(refresh.sentAfter).toEqual([]);
    await advance(INTERVAL + 1);
    expect(refresh.sentAfter).toEqual([INTERVAL, 2 * INTERVAL]);
    expect(recorded).toHaveLength(2);
    await stop();
    await advance(60 * MINUTE);
    expect(refresh.sentAfter).toHaveLength(2);
  });

  it("sends nothing when the tools finish while the entry is still alive", async () => {
    const refresh = fakeRefresh();
    const stop = keepPromptCacheWarm({ refresh, onUsage: () => {} });
    await advance(INTERVAL - MINUTE);
    await stop();
    await advance(60 * MINUTE);
    expect(refresh.sentAfter).toEqual([]);
  });

  it("stops before the reads cost more than writing the prefix again", async () => {
    // Writing costs 1.25 and reading 0.1: eleven reads, a twelfth would not pay.
    expect(PROMPT_CACHE_MAX_REFRESHES).toBe(11);
    expect(PROMPT_CACHE_MAX_REFRESHES * 0.1).toBeLessThanOrEqual(1.25 - 0.1);
    expect((PROMPT_CACHE_MAX_REFRESHES + 1) * 0.1).toBeGreaterThan(1.25 - 0.1);
    const refresh = fakeRefresh();
    const stop = keepPromptCacheWarm({ refresh, onUsage: () => {} });
    await advance(24 * 60 * MINUTE);
    expect(refresh.sentAfter).toHaveLength(PROMPT_CACHE_MAX_REFRESHES);
    await stop();
  });

  it.each([
    ["the conversation is small", { tokens: PROMPT_CACHE_REFRESH_MIN_TOKENS - 1 }, {}],
    ["the entry has already expired", { expired: true }, {}],
    ["a person is being waited for", {}, { canSend: () => false }],
    ["the turn was stopped", {}, { signal: AbortSignal.abort() }]
  ])("sends nothing when %s", async (_name, { expired, ...of }, options) => {
    const refresh = fakeRefresh(of);
    if (expired) refresh.sentAt -= 5 * MINUTE;
    const stop = keepPromptCacheWarm({ refresh, onUsage: () => {}, ...options });
    await advance(60 * MINUTE);
    expect(refresh.sentAfter).toEqual([]);
    await stop();
  });

  it("gives up when the prefix is not read back", async () => {
    const refresh = fakeRefresh({ usage: { cacheWriteTokens: 300_000 } });
    const recorded = [];
    const stop = keepPromptCacheWarm({ refresh, onUsage: (usage) => recorded.push(usage) });
    await advance(60 * MINUTE);
    expect(refresh.sentAfter).toHaveLength(1);
    // It was still paid for.
    expect(recorded).toHaveLength(1);
    await stop();
  });

  it("gives up after a failure, logging no more than the status", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi.fn(async () => {
      throw Object.assign(new Error("the request said: secret text"), { status: 529 });
    });
    const stop = keepPromptCacheWarm({ refresh: fakeRefresh({ send }), onUsage: () => {} });
    await advance(60 * MINUTE);
    await expect(stop()).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([["[prompt-cache] refresh failed (529)"]]);
  });

  it("waits for a refresh in flight so that its usage is recorded first", async () => {
    let answer;
    const send = () => new Promise((resolve) => { answer = resolve; });
    const recorded = [];
    const stop = keepPromptCacheWarm({ refresh: fakeRefresh({ send }), onUsage: (usage) => recorded.push(usage) });
    await advance(INTERVAL);
    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await advance(0);
    expect(stopped).toBe(false);
    answer({ cacheReadTokens: 300_000 });
    await stopping;
    expect(recorded).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---- the request that is sent ------------------------------------------------

const anthropic = { type: "anthropic", baseUrl: "https://api.test", apiKeyEnv: "FAKE_KEY", defaultModel: "claude-test" };
const toolUse = { type: "tool_use", id: "call-1", name: "render", input: {} };
const usage = { input_tokens: 2, output_tokens: 9, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 5_000 };
const json = (content, of = usage) => new Response(JSON.stringify({ content, usage: of }), { status: 200 });
const sse = (frames) => new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
  status: 200,
  headers: { "content-type": "text/event-stream" }
});

async function answer({ provider = anthropic, reply = () => json([toolUse]), stream = false } = {}) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, ...init, body: JSON.parse(init.body) });
    return reply(sent.length);
  };
  const result = await runAnthropicProvider({
    provider,
    model: "claude-test",
    messages: [{ role: "system", content: "rules" }, { role: "user", content: "go" }],
    tools: [{ type: "function", function: { name: "render", parameters: { type: "object" } } }],
    fetchImpl,
    stream
  });
  return { response: result.finalize ? await result.finalize() : result, sent };
}

describe("the refresh request", () => {
  it("is the request just sent, asking for no output", async () => {
    const { response, sent } = await answer({
      reply: (count) => count === 1
        ? json([toolUse])
        : json([], { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 45_000 })
    });
    expect(response.cacheRefresh.tokens).toBe(45_000);
    expect(response.cacheRefresh.sentAt).toBe(Date.now());
    await expect(response.cacheRefresh.send(new AbortController().signal))
      .resolves.toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 45_000 });
    expect(sent[1].url).toBe(sent[0].url);
    expect(sent[1].headers).toEqual(sent[0].headers);
    expect(sent[1].body).toEqual({ ...sent[0].body, max_tokens: 0 });
  });

  it("drops the streaming flag, which the API refuses with no output", async () => {
    const reply = (count) => count === 1
      ? sse([
        { type: "message_start", message: { usage } },
        { type: "content_block_start", index: 0, content_block: toolUse },
        { type: "content_block_stop", index: 0 },
        { type: "message_stop" }
      ])
      : json([]);
    const { response, sent } = await answer({ reply, stream: true });
    await response.cacheRefresh.send();
    const { stream, ...first } = sent[0].body;
    expect(stream).toBe(true);
    expect(sent[1].body).toEqual({ ...first, max_tokens: 0 });
  });

  it("fails with the status alone", async () => {
    const { response } = await answer({
      reply: (count) => count === 1 ? json([toolUse]) : new Response("echo of the request", { status: 400 })
    });
    const error = await response.cacheRefresh.send().catch((thrown) => thrown);
    expect(error.status).toBe(400);
    expect(error.message).not.toContain("echo");
  });

  it.each([
    ["caching is off", { ...anthropic, promptCaching: false }],
    ["the endpoint only resembles the API", { ...anthropic, type: "anthropic-compatible", promptCaching: true }],
    ["a thinking budget is set", { ...anthropic, reasoningEffort: "high" }],
    ["the host sends the request", { baseUrl: "https://host.invalid" }]
  ])("is not offered when %s", async (_name, provider) => {
    const { response } = await answer({ provider: { apiKeyEnv: "FAKE_KEY", ...provider } });
    expect(response.toolCalls).toHaveLength(1);
    expect(response.cacheRefresh).toBeUndefined();
  });

  it("is not offered for an answer that ends the turn", async () => {
    const { response } = await answer({ reply: () => json([{ type: "text", text: "done" }]) });
    expect(response.cacheRefresh).toBeUndefined();
  });
});

// ---- a whole turn ------------------------------------------------------------

/** A turn whose one tool runs until `finish()`. */
async function longToolTurn() {
  const requests = [];
  vi.stubGlobal("fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.max_tokens === 0) return json([], { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 45_000 });
    return requests.filter((request) => request.max_tokens > 0).length === 1
      ? json([toolUse])
      : json([{ type: "text", text: "done" }]);
  });
  const session = new AgentSession({
    settings: {
      defaultProvider: "main",
      providers: { main: { ...anthropic, stream: false } },
      session: { enabled: false },
      tools: { toolTimeoutMs: 24 * 60 * MINUTE, turnIdleTimeoutMs: 0 },
      agents: {}
    }
  });
  await session.initialize();
  let finish;
  let running;
  const started = new Promise((resolve) => { running = resolve; });
  session.executeSingleToolCall = () => new Promise((resolve) => {
    finish = () => resolve({ kind: "run_shell", summary: "rendered", data: {} });
    running();
  });
  const recorded = [];
  session.events.on("usage.recorded", (event) => recorded.push(event));
  const done = session.runTurn("render the video");
  await started;
  const refreshes = () => requests.filter((request) => request.max_tokens === 0);
  return { session, requests, refreshes, recorded, done, finish: () => finish() };
}

describe("a turn with a long tool", () => {
  it("keeps the cache alive, records what that cost and leaves the history alone", async () => {
    const run = await longToolTurn();
    await advance(6 * MINUTE);
    expect(run.refreshes()).toHaveLength(1);
    expect(run.refreshes()[0]).toEqual({ ...run.requests[0], max_tokens: 0 });
    run.finish();
    await run.done;
    await advance(60 * MINUTE);
    expect(run.requests.map((request) => request.max_tokens > 0)).toEqual([true, false, true]);
    expect(run.recorded.map(({ source, round, cacheReadTokens }) => ({ source, round, cacheReadTokens }))).toEqual([
      { source: undefined, round: 0, cacheReadTokens: 40_000 },
      { source: "cache_refresh", round: 0, cacheReadTokens: 45_000 },
      { source: undefined, round: 1, cacheReadTokens: 40_000 }
    ]);
    expect(run.session.messages.filter((message) => message.role !== "system").map((message) => message.role))
      .toEqual(["user", "assistant", "tool", "assistant"]);
    // The request after the tools continues the one before them.
    expect(run.requests[2].messages).toHaveLength(run.requests[0].messages.length + 2);
  });

  it("sends nothing after an interrupt", async () => {
    const run = await longToolTurn();
    await advance(MINUTE);
    run.session.abort();
    await run.done;
    await advance(60 * MINUTE);
    expect(run.refreshes()).toEqual([]);
  });

  it("sends nothing while the turn holds for a person", async () => {
    const run = await longToolTurn();
    await run.session.requestUserInteraction({ kind: "question", summary: "which one?" });
    await advance(20 * MINUTE);
    expect(run.refreshes()).toEqual([]);
    run.finish();
    await run.done;
  });
});

it("records why each refresh limit exists", () => {
  for (const name of ["PROMPT_CACHE_MAX_REFRESHES", "PROMPT_CACHE_REFRESH_MIN_TOKENS",
    "PROMPT_CACHE_REFRESH_MARGIN_MS", "PROMPT_CACHE_REFRESH_TIMEOUT_MS"]) {
    expect(LEDGER[name].value).toBeGreaterThan(0);
    expect(LEDGER[name].protects.length).toBeGreaterThan(0);
  }
});
