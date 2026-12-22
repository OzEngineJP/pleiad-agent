// What a connection that reuses cached prefixes must keep true: each request
// can read the whole previous one, and history is only rewritten when it has
// to be (a provider limit) or costs nothing extra (the cache has expired).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createMessage as newMessage } from "../src/core/types/message.mjs";
import { AgentSession } from "../src/agent/conversation.mjs";
import { runProvider } from "../src/providers/index.mjs";
import { condenseStaleToolResults, resolveStaleToolResultSettings, staleToolCount } from "../src/providers/stale-tool-results.mjs";
import { hydrateImageRefs, imageSize } from "../src/providers/image-hydration.mjs";
import { reusesPromptCache } from "../src/providers/format/prompt-cache.mjs";

beforeEach(() => { vi.stubEnv("FAKE_KEY", "fake"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const createMessage = (message) => newMessage({ sessionId: "s", ...message });

function png(width, height, bytes = 64) {
  const buffer = Buffer.alloc(bytes);
  buffer.writeUInt32BE(0x89504e47, 0);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer.toString("base64");
}

/**
 * The API's prompt cache: an entry is written at each marked block, and a
 * marked block finds one at most 20 positions back, a run of tool_use or of
 * tool_result blocks counting as one position.
 */
function cachingApi() {
  const entries = new Set();
  const api = { requests: [] };
  api.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const blocks = [
      ...(body.tools ?? []),
      ...(body.system ? [{ type: "system", text: body.system }] : []),
      ...body.messages.flatMap(({ role, content }) =>
        (typeof content === "string" ? [{ type: "text", text: content }] : content).map((block) => ({ role, ...block })))
    ];
    const hash = createHash("sha256");
    const keys = [];
    const positions = [];
    const marks = [];
    let position = 0;
    blocks.forEach(({ cache_control: marker, ...block }, index) => {
      hash.update(JSON.stringify(block));
      keys.push(hash.copy().digest("hex"));
      const sameRun = (block.type === "tool_use" || block.type === "tool_result") && block.type === blocks[index - 1]?.type;
      positions.push(sameRun ? position : position += 1);
      if (marker) marks.push(index);
    });
    expect(marks.length).toBeLessThanOrEqual(4);
    let read = -1;
    for (const mark of marks) {
      for (let index = mark; index > read && positions[mark] - positions[index] < 20; index -= 1) {
        if (entries.has(keys[index])) { read = index; break; }
      }
    }
    for (const mark of marks) entries.add(keys[mark]);
    const count = api.requests.length;
    api.requests.push({ body, keys, read: keys[read], end: keys.at(-1), images: countImages(body) });
    const content = [
      { type: "thinking", thinking: "", signature: `sig-${count}` },
      { type: "text", text: `round ${count}` },
      ...Array.from({ length: 16 }, (_, i) => ({ type: "tool_use", id: `call-${count}-${i}`, name: "frame", input: {} }))
    ];
    return new Response(JSON.stringify({ content, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  };
  return api;
}

const countImages = (body) => JSON.stringify(body.messages).split('"type":"image"').length - 1;

// The loop of executeModelRound, with 16 tool results of which 10 carry an image.
async function playRounds(provider, rounds) {
  const api = cachingApi();
  vi.stubGlobal("fetch", api.fetch);
  const settings = { defaultProvider: "main", providers: { main: provider } };
  const stale = resolveStaleToolResultSettings(settings);
  const tools = [{ type: "function", function: { name: "frame", parameters: { type: "object" } } }];
  const messages = [createMessage({ role: "user", content: [{ kind: "text", text: "make the video" }] })];
  for (let round = 0; round < rounds; round += 1) {
    const condensedTools = staleToolCount(messages, stale);
    const response = await runProvider({ settings, tools, stream: false, messages: condenseStaleToolResults(messages, stale) });
    const calls = response.toolCalls;
    messages.push(createMessage({
      role: "assistant",
      content: calls.map((call) => ({ kind: "tool_use", toolCallId: call.id, name: call.name, args: call.args })),
      meta: { providerContent: { ...response.providerContent, condensedTools } }
    }));
    calls.forEach(({ id }, i) => {
      const image = i < 10 ? [{ type: "image", mimeType: "image/png", data: png(824, 1392, 64 + round * 16 + i) }] : [];
      messages.push(createMessage({
        role: "tool",
        toolCallId: id,
        content: [{ kind: "tool_result", toolCallId: id, ok: true, result: {
          kind: "mcp",
          data: { response: { content: [{ type: "text", text: "x".repeat(i === 0 ? 9000 : 100) }, ...image] } }
        } }]
      }));
    });
  }
  return api.requests;
}

const anthropic = { type: "anthropic", baseUrl: "https://api.test", apiKeyEnv: "FAKE_KEY", defaultModel: "claude-test" };

it("reads the whole previous request back after rounds of 16 tools and 10 images", async () => {
  const requests = await playRounds(anthropic, 8);
  expect(requests.map((request) => request.images)).toEqual([0, 10, 20, 30, 40, 50, 60, 70]);
  for (let i = 1; i < requests.length; i += 1) expect(requests[i].read).toBe(requests[i - 1].end);
});

it("rewrites once when the image limit is reached, then reads the previous request again", async () => {
  const requests = await playRounds(anthropic, 18);
  expect(Math.max(...requests.map((request) => request.images))).toBe(100);
  const misses = requests.flatMap((request, i) => i > 0 && request.read !== requests[i - 1].end ? [i] : []);
  // 110 images: down to 50 once, then room for five more rounds.
  expect(misses).toEqual([11, 17]);
  expect(requests[11].images).toBe(50);
});

it("keeps the newest few images where the whole request is paid every time", async () => {
  const requests = await playRounds({ ...anthropic, promptCaching: false }, 3);
  expect(requests.map((request) => request.images)).toEqual([0, 6, 4]);
});

it("treats only connections known to cache as reusing a prefix", () => {
  expect(reusesPromptCache(anthropic)).toBe(true);
  expect(reusesPromptCache({ ...anthropic, promptCaching: false })).toBe(false);
  expect(reusesPromptCache({ type: "anthropic-compatible" })).toBe(false);
  expect(reusesPromptCache({ type: "openai-compatible" })).toBe(false);
  expect(reusesPromptCache({ type: "openai-compatible", promptCaching: true })).toBe(true);
  expect(reusesPromptCache({ type: "openai-chatgpt", promptCaching: true })).toBe(false);
});

const imageMessages = (images) => images.map((dataBase64, i) => createMessage({
  role: "tool", toolCallId: String(i), content: [{ kind: "image", mime: "image/png", dataBase64 }]
}));
const inlineCount = (messages) => messages.filter((message) => message.content[0]?.kind === "image").length;
const turns = (messages) => messages.flatMap((message) => [createMessage({ role: "assistant", content: [] }), message]);

it("holds a request with a large image to 20 images", async () => {
  expect(imageSize(Buffer.from(png(3840, 2160), "base64"))).toEqual({ width: 3840, height: 2160 });
  const small = Array.from({ length: 30 }, () => png(824, 1392));
  const large = [png(3840, 2160), ...small];
  const send = async (images) => inlineCount(await hydrateImageRefs(turns(imageMessages(images)), { keepSentImages: true }));
  expect(await send(small)).toBe(30);
  expect(await send(large.slice(0, 20))).toBe(20);
  expect(await send(large.slice(0, 21))).toBe(10);
  expect(await send(large)).toBe(20);
});

it("retires half of a byte budget at once and never an image of the newest round that fits", async () => {
  const history = turns(imageMessages(Array.from({ length: 12 }, () => png(824, 1392, 3000))));
  const kept = async (length) => {
    const out = await hydrateImageRefs(history.slice(0, length * 2), { keepSentImages: true, maxTotalBytes: 30_000 });
    return out.filter((m) => m.role === "tool").map((m) => m.content[0].kind === "image" ? 1 : 0).join("");
  };
  expect(await kept(10)).toBe("1111111111");
  expect(await kept(11)).toBe("00000011111");
  expect(await kept(12)).toBe("000000111111");
  // One round larger than half the budget is still sent whole.
  const round = [createMessage({ role: "assistant", content: [] }), ...imageMessages(Array.from({ length: 8 }, () => png(824, 1392, 3000)))];
  const out = await hydrateImageRefs([...history.slice(0, 4), ...round], { keepSentImages: true, maxTotalBytes: 30_000 });
  expect(inlineCount(out.slice(-8))).toBe(8);
});

// ---- compaction --------------------------------------------------------------

function cachedSession({ promptCaching, cachedContextTokens, answeredMinutesAgo = 0 } = {}) {
  return new AgentSession({
    settings: {
      defaultProvider: "main",
      providers: { main: { ...anthropic, ...(promptCaching === false ? { promptCaching } : {}) } },
      session: { enabled: false, autoCompact: { enabled: true, estimatedTokens: 1, keepLastMessages: 1, ...(cachedContextTokens ? { cachedContextTokens } : {}) } },
      tools: {},
      agents: {}
    },
    messages: [
      createMessage({ role: "user", content: [{ kind: "text", text: "old request" }] }),
      createMessage({
        role: "assistant",
        content: [{ kind: "text", text: "old answer" }],
        createdAt: new Date(Date.now() - answeredMinutesAgo * 60_000).toISOString()
      })
    ]
  });
}

async function turn(session) {
  await session.initialize();
  const calls = [];
  await session.runTurn("next", {
    runProviderImpl: async ({ settings, stream }) => {
      if (stream === false) {
        calls.push(`summary promptCaching=${settings.providers.main.promptCaching}`);
        return { text: "summary" };
      }
      calls.push("model");
      return { message: { role: "assistant", content: "done" }, usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 500 } };
    }
  });
  return calls;
}

it("leaves a live cache alone", async () => {
  expect(await turn(cachedSession())).toEqual(["model"]);
});

it("compacts a very large history even while the cache is alive", async () => {
  expect(await turn(cachedSession({ cachedContextTokens: 400 }))).toEqual(["model", "summary promptCaching=false"]);
});

it("compacts before the first request once the cache has expired", async () => {
  expect(await turn(cachedSession({ answeredMinutesAgo: 6 }))).toEqual(["summary promptCaching=false", "model"]);
});

it("compacts at the end of the turn, as before, without a cache", async () => {
  expect(await turn(cachedSession({ promptCaching: false, answeredMinutesAgo: 6 }))).toEqual(["model", "summary promptCaching=false"]);
});
