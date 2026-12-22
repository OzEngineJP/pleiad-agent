import { createStreamRetryBudget, chargeStreamRetry, fetchStreamingWithRetry, isTransientStreamError, streamFrameError } from "./openai-compatible.mjs";
import { applyPromptCacheBreakpoints, fromAnthropicContent, toAnthropicMessages, toAnthropicTools } from "./format/anthropic.mjs";
import { isThinkingBlock, isThinkingRejection, replayContentBlocks } from "./format/thinking-replay.mjs";
import { reusesPromptCache } from "./format/prompt-cache.mjs";
import { parseToolArgs } from "./format/tool-args.mjs";
import { parseSseStream } from "./sse.mjs";
import { reasoningEffortToAnthropicBudget } from "./reasoning.mjs";

const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0 });

export async function runAnthropicProvider({
  provider,
  apiKey = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined,
  model,
  messages,
  tools,
  prompt,
  fetchImpl = globalThis.fetch,
  sleepImpl,
  stream = true,
  // The turn's AbortSignal (session.abort() / idle watchdog). Threaded into the
  // fetch AND the SSE read loop so a Stop tears the HTTP request down instead
  // of leaving the model streaming (and billing) to nobody.
  signal
}) {
  if (!fetchImpl) throw new Error("fetch is not available in this Node.js runtime");
  if (!apiKey) throw new Error(`Missing API key environment variable: ${provider.apiKeyEnv}`);

  const sourceMessages = messages ?? [{ role: "user", content: prompt }];
  const { system, anthropicMessages } = toAnthropicMessages(sourceMessages, { includeMcpImages: provider.supportsVision !== false });
  const endpoint = `${provider.baseUrl.replace(/\/$/, "")}/v1/messages`;
  const headers = {
    "x-api-key": apiKey,
    "anthropic-version": provider.version ?? "2023-06-01",
    "content-type": "application/json"
  };
  // Extended thinking is a token budget rather than an effort level. When
  // enabled, Anthropic requires max_tokens > budget_tokens, so grow the output
  // ceiling to leave room for the visible answer on top of the thinking budget.
  const thinkingBudget = reasoningEffortToAnthropicBudget(provider.reasoningEffort);
  const baseMaxTokens = provider.maxTokens ?? 2048;
  const maxTokens = thinkingBudget ? Math.max(baseMaxTokens, thinkingBudget + 1024) : baseMaxTokens;
  const toolDefinitions = tools?.length ? toAnthropicTools(tools, { cacheControl: false }) : [];
  // The cache can be kept alive only where its lifetime is Anthropic's own, and
  // not with a thinking budget: the refresh asks for no output, which the API
  // refuses then, and changing the thinking settings would miss the cache.
  const refreshable = provider.type === "anthropic" && reusesPromptCache(provider) && !thinkingBudget;
  const send = async ({ stripThinking = false } = {}) => {
    const replay = replayContentBlocks(anthropicMessages, {
      system, tools: toolDefinitions, model, stripThinking
    });
    const body = {
      model,
      max_tokens: maxTokens,
      ...(thinkingBudget ? { thinking: { type: "enabled", budget_tokens: thinkingBudget } } : {}),
      ...(system ? { system } : {}),
      // Cache the last tool definition, first user message, stale tool
      // boundary and rolling conversation end.
      // Opt out per provider with promptCaching:false.
      messages: provider.promptCaching === false
        ? replay.messages
        : applyPromptCacheBreakpoints(replay.messages),
      ...(tools?.length
        ? { tools: toAnthropicTools(tools, { cacheControl: provider.promptCaching !== false }) }
        : {})
    };
    // What the thinking in the response will be bound to.
    const binding = { model, prefix: replay.prefix, ...(stripThinking ? { unboundBefore: true } : {}) };
    let sentAt = 0;
    const timedFetch = (url, init) => {
      sentAt = Date.now();
      return fetchImpl(url, init);
    };
    const result = stream && provider.stream !== false
      ? await runStreaming({ endpoint, headers, body, binding, fetchImpl: timedFetch, sleepImpl, provider, signal })
      : await runNonStreaming({ endpoint, headers, body, binding, fetchImpl: timedFetch, signal });
    if (!refreshable) return result;
    // Only a response with tool calls is followed by a wait.
    const withRefresh = (response) => response.toolCalls.length === 0 ? response : {
      ...response,
      cacheRefresh: cacheRefresh({ endpoint, headers, body, fetchImpl, sentAt, usage: response.usage })
    };
    return result.finalize
      ? { ...result, finalize: async () => withRefresh(await result.finalize()) }
      : withRefresh(result);
  };

  try {
    return await send();
  } catch (error) {
    // A change the digest cannot see (a gateway rewriting requests, another
    // account) would otherwise leave the conversation failing for good.
    if (signal?.aborted || !isThinkingRejection(error)) throw error;
    console.warn("[anthropic] the API rejected earlier thinking blocks; sending the conversation without them");
    return send({ stripThinking: true });
  }
}

/**
 * The request just answered, sent again with `max_tokens: 0`: the API reads the
 * prompt, which restarts the life of the cached prefix, and generates nothing.
 * Everything that is part of the prompt stays as it was.
 */
function cacheRefresh({ endpoint, headers, body, fetchImpl, sentAt, usage }) {
  return {
    sentAt,
    tokens: (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    async send(signal) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, max_tokens: 0 }),
        signal
      });
      const text = await response.text();
      if (!response.ok) throw Object.assign(new Error("Cache refresh failed"), { status: response.status });
      return normalizeUsage(JSON.parse(text).usage);
    }
  };
}

async function runNonStreaming({ endpoint, headers, body, binding, fetchImpl, signal }) {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Provider request failed: ${response.status} ${response.statusText}\n${text}`);
  }
  const data = JSON.parse(text);
  const { text: contentText, toolCalls } = fromAnthropicContent(data.content);
  const { text: reasoningContent, signature: reasoningSignature } = extractThinking(data.content);
  const usage = normalizeUsage(data.usage);
  const reasoning = thinkingFields(reasoningContent, reasoningSignature);
  const providerContent = keptContent(data.content, binding);
  if (toolCalls.length > 0) {
    return {
      message: assistantToolMessage(toolCalls),
      toolCalls,
      usage,
      providerContent,
      ...reasoning
    };
  }
  return {
    message: { role: "assistant", content: contentText },
    toolCalls: [],
    usage,
    providerContent,
    ...reasoning
  };
}

/**
 * What to remember of a response. The blocks themselves are kept, unchanged and
 * in order, only when the text and tool calls stored on the message cannot
 * rebuild them: thinking (empty text included, the signature holds it), or text
 * written alongside tool calls.
 */
function keptContent(contentBlocks, binding) {
  const blocks = (Array.isArray(contentBlocks) ? contentBlocks : [])
    // The API rejects an empty text block sent back.
    .filter((block) => block && !(block.type === "text" && !block.text));
  const has = (type) => blocks.some((block) => block.type === type);
  const needed = blocks.some(isThinkingBlock) || (has("tool_use") && has("text"));
  return { ...binding, ...(needed ? { blocks } : {}) };
}

async function runStreaming({ endpoint, headers, body, binding, fetchImpl, sleepImpl, provider, signal }) {
  const budget = createStreamRetryBudget(provider);
  const request = { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }), ...(signal ? { signal } : {}) };
  const openResponse = () => fetchStreamingWithRetry({ endpoint, request, fetchImpl, sleepImpl, budget, signal });
  const response = await openResponse();

  const sseEvents = [];
  /** @type {Array<{deltaText: string, raw: object}>} */
  const chunkBuffer = [];
  let chunkResolver = null;
  let streamDone = false;
  let streamError = null;

  const consumePromise = (async () => {
    try {
      let current = response;
      for (;;) {
        sseEvents.length = 0;
        let lastError = null;
        let emittedDelta = false;
        for await (const sse of parseSseStream(current.body, { signal })) {
          lastError = sse?.type === "error" ? (sse.error ?? sse) : null;
          if (lastError) break;
          sseEvents.push(sse);
          if (sse?.type === "content_block_delta" && typeof sse?.delta?.type === "string") {
            // Extended-thinking deltas stream as `thinking_delta` (text in
            // `delta.thinking`) ahead of the visible answer. Tag them
            // kind:"reasoning" so the orchestrator routes them to the live
            // thinking view, matching the openai-codex contract.
            if (sse.delta.type === "thinking_delta" && typeof sse.delta.thinking === "string" && sse.delta.thinking.length > 0) {
              emittedDelta = true;
              chunkBuffer.push({ deltaText: sse.delta.thinking, kind: "reasoning", raw: sse });
              if (chunkResolver) {
                const r = chunkResolver;
                chunkResolver = null;
                r();
              }
            } else if (sse.delta.type === "text_delta" && typeof sse.delta.text === "string" && sse.delta.text.length > 0) {
              emittedDelta = true;
              chunkBuffer.push({ deltaText: sse.delta.text, raw: sse });
              if (chunkResolver) {
                const r = chunkResolver;
                chunkResolver = null;
                r();
              }
            }
          }
        }

        if (!lastError) break;
        if (emittedDelta || signal?.aborted || budget.spent >= budget.max || !isTransientStreamError(lastError)) {
          throw streamFrameError(lastError, "anthropic");
        }
        console.error(`[anthropic] stream failed after HTTP 200 (${streamFrameError(lastError, "anthropic").message}); retrying`);
        await chargeStreamRetry(budget, sleepImpl, signal);
        current = await openResponse();
      }
    } catch (error) {
      streamError = error;
    } finally {
      streamDone = true;
      if (chunkResolver) {
        const r = chunkResolver;
        chunkResolver = null;
        r();
      }
    }
  })();

  async function* deltaStream() {
    while (true) {
      if (chunkBuffer.length > 0) {
        yield chunkBuffer.shift();
        continue;
      }
      if (streamDone) {
        if (streamError) throw streamError;
        return;
      }
      await new Promise((resolve) => { chunkResolver = resolve; });
    }
  }

  return {
    deltaStream: deltaStream(),
    finalize: async () => {
      await consumePromise;
      if (streamError) throw streamError;
      const aggregated = aggregateAnthropicSseEvents(sseEvents);
      const { text: contentText, toolCalls } = fromAnthropicContent(aggregated.contentBlocks);
      const { text: reasoningContent, signature: reasoningSignature } = extractThinking(aggregated.contentBlocks);
      const usage = normalizeUsage(aggregated.usage);
      const reasoning = thinkingFields(reasoningContent, reasoningSignature);
      const providerContent = keptContent(aggregated.contentBlocks, binding);
      if (toolCalls.length > 0) {
        return {
          message: assistantToolMessage(toolCalls),
          toolCalls,
          usage,
          providerContent,
          ...reasoning
        };
      }
      return {
        message: { role: "assistant", content: contentText },
        toolCalls: [],
        usage,
        providerContent,
        ...reasoning
      };
    }
  };
}

function assistantToolMessage(toolCalls) {
  return {
    role: "assistant",
    content: null,
    tool_calls: toolCalls.map((toolCall) => ({
      id: toolCall.id,
      type: "function",
      function: {
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.args ?? {})
      }
    }))
  };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return { ...ZERO_USAGE };
  const inputTokens = Number(usage.input_tokens ?? usage.inputTokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? usage.outputTokens ?? 0);
  // Prompt-cache accounting (audit ④): without these the cache savings are
  // invisible — input_tokens EXCLUDES cached reads on Anthropic, so a
  // cache-hitting session would look implausibly cheap instead of measurably
  // cached. Flows into usage.recorded → events.jsonl →
  // scripts/measure-token-usage.mjs.
  const cacheReadTokens = Number(usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Number(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0);
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0 ? { cacheWriteTokens } : {})
  };
}

function aggregateAnthropicSseEvents(sseEvents) {
  const blocks = [];
  let usage = null;
  // stop_reason arrives on the terminal message_delta, AFTER every
  // content_block_stop — so tool_use input buffers are parsed in a second pass
  // below, once we know whether the turn was truncated (max_tokens).
  let stopReason = null;
  for (const event of sseEvents) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "content_block_start") {
      const index = event.index ?? blocks.length;
      const block = event.content_block ?? {};
      blocks[index] = cloneAnthropicBlock(block);
      continue;
    }
    if (event.type === "content_block_delta") {
      const index = event.index ?? blocks.length - 1;
      const target = blocks[index] ?? (blocks[index] = { type: "text", text: "" });
      if (event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
        target.type = "text";
        target.text = (target.text ?? "") + event.delta.text;
      } else if (event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string") {
        target.type = "thinking";
        target.thinking = (target.thinking ?? "") + event.delta.thinking;
      } else if (event.delta?.type === "signature_delta" && typeof event.delta.signature === "string") {
        // Extended-thinking blocks carry a signature that must be echoed back
        // verbatim on the next request (Anthropic rejects tool-use turns whose
        // thinking block lost its signature).
        target.type = "thinking";
        target.signature = (target.signature ?? "") + event.delta.signature;
      } else if (event.delta?.type === "input_json_delta" && typeof event.delta.partial_json === "string") {
        target.type = "tool_use";
        target.input_buffer = (target.input_buffer ?? "") + event.delta.partial_json;
      }
      continue;
    }
    if (event.type === "content_block_stop") {
      // Defer input_buffer parsing to the post-loop pass (stopReason not known yet).
      continue;
    }
    if (event.type === "message_delta") {
      if (event.usage) usage = { ...(usage ?? {}), ...event.usage };
      if (typeof event.delta?.stop_reason === "string") stopReason = event.delta.stop_reason;
      continue;
    }
    if (event.type === "message_start" && event.message?.usage) {
      usage = { ...(usage ?? {}), ...event.message.usage };
    }
  }
  // Second pass: finalize tool_use inputs now that stop_reason is known. A
  // buffer that fails to parse is marked invalid (truncated when the turn hit
  // max_tokens) rather than silently coerced to `{}`.
  for (const block of blocks) {
    if (!block || block.type !== "tool_use" || typeof block.input_buffer !== "string") continue;
    block.input = parseToolArgs(block.input_buffer, { truncated: stopReason === "max_tokens" });
    delete block.input_buffer;
  }
  return {
    contentBlocks: blocks.filter(Boolean),
    usage
  };
}

// Fields this code does not know are kept: the block goes back as it came.
function cloneAnthropicBlock(block) {
  if (block.type === "tool_use") {
    return { ...block, input: block.input ?? {}, input_buffer: "" };
  }
  if (block.type === "text") {
    return { ...block, text: typeof block.text === "string" ? block.text : "" };
  }
  if (block.type === "thinking") {
    return {
      ...block,
      thinking: typeof block.thinking === "string" ? block.thinking : "",
      signature: typeof block.signature === "string" ? block.signature : ""
    };
  }
  return { ...block };
}

/**
 * Pull the aggregated thinking text + signature out of Anthropic content
 * blocks (streaming or non-streaming). Returns empty strings when extended
 * thinking was not used.
 *
 * @param {Array<object> | null | undefined} contentBlocks
 * @returns {{ text: string, signature: string }}
 */
function extractThinking(contentBlocks) {
  const blocks = Array.isArray(contentBlocks) ? contentBlocks : [];
  let text = "";
  let signature = "";
  for (const block of blocks) {
    if (block?.type === "thinking") {
      if (typeof block.thinking === "string") text += block.thinking;
      if (typeof block.signature === "string" && block.signature.length > 0) signature = block.signature;
    }
  }
  return { text, signature };
}

/**
 * Build the `{ reasoningContent, reasoningSignature }` slice of a provider
 * response, omitting empty fields. The orchestrator persists these on the
 * assistant message's meta so toAnthropicMessages can re-attach the thinking
 * block (with signature) on the follow-up request.
 */
function thinkingFields(text, signature) {
  const out = {};
  if (typeof text === "string" && text.length > 0) out.reasoningContent = text;
  if (typeof signature === "string" && signature.length > 0) out.reasoningSignature = signature;
  return out;
}
