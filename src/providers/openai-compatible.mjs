import { setTimeout as delay } from "node:timers/promises";
import { normalizeOpenAiContent, normalizeOpenAiToolCalls, toOpenAiMessages } from "./format/openai.mjs";
import { parseSseStream } from "./sse.mjs";
import { normalizeReasoningEffort } from "./reasoning.mjs";
import { llmFetch } from "./llm-fetch.mjs";

const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0 });

export async function runOpenAiCompatibleProvider({
  provider,
  apiKey = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined,
  model,
  prompt,
  messages,
  tools,
  fetchImpl = llmFetch,
  sleepImpl = sleep,
  stream = true,
  // The turn's AbortSignal (session.abort() / idle watchdog). Threaded into
  // every fetch AND the SSE read loop so a Stop tears the HTTP request down
  // instead of leaving the model streaming (and billing) to nobody.
  signal
}) {
  if (!fetchImpl) {
    throw new Error("fetch is not available in this Node.js runtime");
  }
  if (!apiKey) {
    throw new Error(`Missing API key environment variable: ${provider.apiKeyEnv}`);
  }

  const sourceMessages = messages ?? [{ role: "user", content: prompt }];
  const openAiMessages = toOpenAiMessages(sourceMessages, {
    promptCaching: provider.promptCaching,
    echoReasoning: provider.echoReasoning === true,
    includeMcpImages: provider.supportsVision !== false
  });
  const endpoint = `${provider.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    ...(provider.httpReferer ? { "HTTP-Referer": provider.httpReferer } : {}),
    ...(provider.title ? { "X-Title": provider.title } : {})
  };
  const reasoningEffort = normalizeReasoningEffort(provider.reasoningEffort);
  const body = {
    model,
    messages: openAiMessages,
    // OpenAI gpt-5 / o-series and most compatible gateways (OpenRouter,
    // Cerebras) accept the top-level `reasoning_effort` knob. Omitted when
    // unset so non-reasoning models aren't rejected.
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools?.length ? { tools, tool_choice: "auto" } : {})
  };

  if (stream && provider.stream !== false) {
    return runStreaming({ endpoint, headers, body, fetchImpl, sleepImpl, provider, signal });
  }
  return runNonStreaming({ endpoint, headers, body, fetchImpl, sleepImpl, provider, signal });
}

async function runNonStreaming({ endpoint, headers, body, fetchImpl, sleepImpl, provider, signal }) {
  const request = { method: "POST", headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
  const { text } = await fetchWithRetry({
    endpoint,
    request,
    fetchImpl,
    sleepImpl,
    signal,
    maxRetries: provider.maxRetries ?? 2,
    retryBaseDelayMs: provider.retryBaseDelayMs ?? 1000
  });
  const data = JSON.parse(text);
  return responseFromOpenAiData(data);
}

async function runStreaming({ endpoint, headers, body, fetchImpl, sleepImpl, provider, signal }) {
  const request = {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    ...(signal ? { signal } : {})
  };
  const budget = createStreamRetryBudget(provider);
  const openResponse = () => fetchStreamingWithRetry({
    endpoint,
    request,
    fetchImpl,
    sleepImpl,
    signal,
    budget
  });
  const response = await openResponse();

  const sseEvents = [];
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
          lastError = sse?.error;
          if (lastError) break;
          sseEvents.push(sse);
          const reasoningText = extractOpenAiReasoningDeltaText(sse);
          if (reasoningText) {
            emittedDelta = true;
            chunkBuffer.push({ deltaText: reasoningText, kind: "reasoning", raw: sse });
            if (chunkResolver) {
              const r = chunkResolver;
              chunkResolver = null;
              r();
            }
          }
          const deltaText = extractOpenAiDeltaText(sse);
          if (deltaText) {
            emittedDelta = true;
            chunkBuffer.push({ deltaText, raw: sse });
            if (chunkResolver) {
              const r = chunkResolver;
              chunkResolver = null;
              r();
            }
          }
        }

        if (!lastError) {
          if (provider.requireCompletion && !sseEvents.some(event => event?.type === "done")) {
            throw new Error("OpenAI-compatible stream ended before completion");
          }
          break;
        }
        if (emittedDelta || signal?.aborted || budget.spent >= budget.max || !isTransientStreamError(lastError)) {
          throw streamFrameError(lastError, "openai-compatible");
        }
        console.error(`[openai-compatible] stream failed after HTTP 200 (${streamFrameError(lastError, "openai-compatible").message}); retrying`);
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
      const aggregated = aggregateOpenAiStream(sseEvents);
      return responseFromOpenAiData(aggregated);
    }
  };
}

function responseFromOpenAiData(data) {
  const message = data?.choices?.[0]?.message;
  if (!message) {
    throw new Error("Provider response did not include choices[0].message");
  }
  const usage = normalizeUsage(data?.usage);
  // finish_reason "length" = output truncated at max tokens; a tool call's
  // arguments JSON is the likely casualty, so tag the parse so the retry
  // message can name the cause.
  const truncated = data?.choices?.[0]?.finish_reason === "length";
  const toolCalls = normalizeOpenAiToolCalls(message.tool_calls, { truncated });
  // DeepSeek thinking-mode reasoning_content (also exposed under `reasoning`
  // by some upstream proxies). Bubble it up so callers can persist + echo.
  const reasoningContent = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string"
      ? message.reasoning
      : null;
  if (toolCalls.length > 0) {
    return { message, toolCalls, usage, reasoningContent };
  }
  const normalizedContent = normalizeOpenAiContent(message.content, message);
  return {
    message: { ...message, content: normalizedContent },
    toolCalls: [],
    usage,
    reasoningContent,
    raw: data
  };
}

function extractOpenAiDeltaText(sse) {
  if (!sse || typeof sse !== "object") return "";
  const delta = sse.choices?.[0]?.delta;
  if (!delta) return "";
  const content = delta.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : typeof part === "string" ? part : ""))
      .join("");
  }
  return "";
}

function extractOpenAiReasoningDeltaText(sse) {
  if (!sse || typeof sse !== "object") return "";
  const delta = sse.choices?.[0]?.delta;
  if (!delta) return "";
  // DeepSeek/SiliconFlow expose `reasoning_content`; OpenRouter and some
  // proxies expose `reasoning`. Either is the chain-of-thought stream.
  const reasoning = delta.reasoning_content ?? delta.reasoning;
  return typeof reasoning === "string" ? reasoning : "";
}

function aggregateOpenAiStream(sseEvents) {
  const message = { role: "assistant", content: "" };
  const toolCallsByIndex = new Map();
  let usage = null;
  // Carry the terminal finish_reason through so responseFromOpenAiData can flag
  // a truncated ("length") response — without this, streaming (the default
  // path) never detected truncation and tool-arg cut-offs went unlabeled.
  let finishReason = null;
  for (const event of sseEvents) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "done") continue;
    if (event.usage) {
      usage = { ...(usage ?? {}), ...event.usage };
    }
    const choice = event.choices?.[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta ?? {};
    if (typeof delta.role === "string") message.role = delta.role;
    const content = delta.content;
    if (typeof content === "string") {
      message.content += content;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") message.content += part;
        else if (typeof part?.text === "string") message.content += part.text;
      }
    }
    // DeepSeek / SiliconFlow "thinking mode" emits reasoning content out of
    // band; the API requires it to be echoed back on the next turn (error
    // code 20015 otherwise). Accumulate the streamed reasoning so we can
    // surface it on the resulting Message.
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning.length > 0) {
      message.reasoning_content = (message.reasoning_content ?? "") + reasoning;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const idx = typeof tc.index === "number" ? tc.index : toolCallsByIndex.size;
        let entry = toolCallsByIndex.get(idx);
        if (!entry) {
          entry = { id: tc.id ?? "", type: "function", function: { name: "", arguments: "" } };
          toolCallsByIndex.set(idx, entry);
        }
        if (typeof tc.id === "string" && tc.id.length > 0) entry.id = tc.id;
        if (tc.function?.name) entry.function.name = (entry.function.name ?? "") + tc.function.name;
        if (typeof tc.function?.arguments === "string") {
          entry.function.arguments = (entry.function.arguments ?? "") + tc.function.arguments;
        }
      }
    }
  }
  if (toolCallsByIndex.size > 0) {
    message.tool_calls = [...toolCallsByIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry);
    message.content = null;
  }
  return {
    choices: [{ message, ...(finishReason ? { finish_reason: finishReason } : {}) }],
    usage
  };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return { ...ZERO_USAGE };
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens ?? 0);
  const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens ?? 0);
  // Cache accounting: OpenAI reports prompt_tokens_details.cached_tokens,
  // DeepSeek reports prompt_cache_hit_tokens (automatic disk cache). Both
  // surface as cacheReadTokens so measure-token-usage.mjs sees hit rates.
  const cacheReadTokens = Number(
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cacheReadTokens ?? 0
  );
  const costUsd = usage.cost ?? usage.cost_usd ?? usage.costUsd;
  return {
    ...(Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {}),
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? { cacheReadTokens } : {})
  };
}

export class ProviderRequestError extends Error {
  constructor({ status, statusText, body, retryable }) {
    super(`Provider request failed: ${status} ${statusText}\n${body}`);
    this.name = "ProviderRequestError";
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.retryable = retryable;
  }
}

async function fetchWithRetry({ endpoint, request, fetchImpl, sleepImpl, maxRetries, retryBaseDelayMs, signal = null }) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    // A Stop must never be re-dialed: without this an abort that surfaced as a
    // transient-looking network error would be retried, re-opening the very
    // request the user just cancelled.
    throwIfAborted(signal);
    let response;
    try {
      response = await fetchImpl(endpoint, request);
    } catch (err) {
      throwIfAborted(signal);
      // Transient network failures ("fetch failed", ECONNRESET, ENOTFOUND, …)
      // throw before producing a Response. Treat them the same as HTTP 5xx —
      // back off and retry until exhausted.
      lastError = err;
      if (!isRetryableNetworkError(err) || attempt >= maxRetries) break;
      await sleepImpl(getRetryDelayMs({ response: null, attempt, retryBaseDelayMs }));
      continue;
    }
    const text = await response.text();
    if (response.ok) return { response, text, attempt };

    const retryable = isRetryableStatus(response.status);
    lastError = new ProviderRequestError({
      status: response.status,
      statusText: response.statusText,
      body: text,
      retryable
    });
    if (!retryable || attempt >= maxRetries) break;
    await sleepImpl(getRetryDelayMs({ response, attempt, retryBaseDelayMs }));
  }
  throw lastError;
}

/** HTTP failures and SSE error frames consume the same bounded retry budget. */
export function createStreamRetryBudget(provider) {
  return { spent: 0, max: Math.max(0, Number(provider.maxRetries ?? 2) || 0),
    baseDelayMs: provider.retryBaseDelayMs ?? 1000 };
}

export async function chargeStreamRetry(budget, sleepImpl = sleep, signal, response = null) {
  throwIfAborted(signal);
  await sleepImpl(getRetryDelayMs({ response, attempt: budget.spent, retryBaseDelayMs: budget.baseDelayMs }), signal);
  throwIfAborted(signal);
  budget.spent += 1;
}

export function streamFrameError(payload, provider) {
  const description = typeof payload?.message === "string" ? payload.message : JSON.stringify(payload);
  const error = new Error(`${provider} provider stream error: ${description}`);
  // Keep the one code the turn loop acts on; the message may not repeat it.
  if (payload?.code === "context_length_exceeded") error.code = payload.code;
  return error;
}

export async function fetchStreamingWithRetry({ endpoint, request, fetchImpl, sleepImpl = sleep, budget, signal = null }) {
  for (;;) {
    throwIfAborted(signal);
    let response;
    try {
      response = await fetchImpl(endpoint, request);
    } catch (err) {
      throwIfAborted(signal);
      if (!isRetryableNetworkError(err) || budget.spent >= budget.max) throw err;
      await chargeStreamRetry(budget, sleepImpl, signal);
      continue;
    }
    if (response.ok) return response;
    const text = typeof response.text === "function" ? await response.text() : "";
    const retryable = isRetryableStatus(response.status);
    if (!retryable || budget.spent >= budget.max) {
      throw new ProviderRequestError({ status: response.status, statusText: response.statusText, body: text, retryable });
    }
    await chargeStreamRetry(budget, sleepImpl, signal, response);
  }
}

/** Rethrow the abort reason (the unified interrupt Error) when the turn was
 *  cancelled, so no retry loop re-issues a request the user stopped. */
function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
}

function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

// Caught errors thrown by Node's global fetch (undici) on transient network
// failures. Codes vary by failure mode; the wrapper Error usually carries a
// `code` or a `cause.code`. We treat the common transient set as retryable.
const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
]);

export function isRetryableNetworkError(err) {
  if (err == null) return false;
  if (err.name === "ProviderRequestError") return false;
  if (err.name === "AbortError") return false;
  const code = err.code ?? err.cause?.code;
  if (code && RETRYABLE_NETWORK_CODES.has(code)) return true;
  // undici exposes `cause: new TypeError('fetch failed')` when the underlying
  // request layer threw without a recognized errno. The TypeError itself is
  // the only signal we have for this case — assume transient.
  if (err.name === "TypeError" && /fetch failed/i.test(err.message ?? "")) return true;
  if (err.cause?.name === "TypeError" && /fetch failed/i.test(err.cause.message ?? "")) return true;
  return false;
}

/**
 * Error payloads that arrive INSIDE an already-open SSE stream (HTTP 200 was
 * returned, then the provider gave up mid-response). These never reach the
 * HTTP-level retry paths above — `fetchWithRetry` / `fetchStreamingWithRetry`
 * only see status codes, and by the time the body says
 * "Our servers are currently overloaded. Please try again later." the response
 * has long since been accepted.
 *
 * The classification is deliberately conservative: a wrong "transient" verdict
 * re-sends a whole (billed) request, so we require a POSITIVE match on a known
 * transient marker AND the absence of any known permanent marker. Anything
 * unrecognized is treated as permanent and surfaces to the caller as before.
 *
 * @param {unknown} payload  The `error` object from the stream frame — e.g.
 *   `{ code, type, message, status }` from an OpenAI Responses
 *   `response.failed` / `error` event, or an Anthropic `error` event's
 *   `{ type, message }`.
 * @returns {boolean}
 */
export function isTransientStreamError(payload) {
  if (payload == null || typeof payload !== "object") return false;

  const code = typeof payload.code === "string" ? payload.code.toLowerCase() : "";
  const type = typeof payload.type === "string" ? payload.type.toLowerCase() : "";
  const message = typeof payload.message === "string" ? payload.message : "";

  // Permanent wins over everything: a 400 whose prose happens to say
  // "try again" must not be re-sent.
  if (PERMANENT_STREAM_ERROR_MARKERS.has(code)) return false;
  if (PERMANENT_STREAM_ERROR_MARKERS.has(type)) return false;

  if (TRANSIENT_STREAM_ERROR_MARKERS.has(code)) return true;
  if (TRANSIENT_STREAM_ERROR_MARKERS.has(type)) return true;

  const status = Number(payload.status ?? payload.status_code ?? payload.statusCode);
  if (Number.isFinite(status) && (status === 429 || (status >= 500 && status <= 599))) return true;

  return TRANSIENT_STREAM_MESSAGE_RE.test(message);
}

// Positive markers. `overloaded` is the one observed in production against
// chatgpt.com/backend-api/codex; the rest are the sibling codes the same
// families emit (OpenAI `server_error` / `rate_limit_exceeded`, Anthropic
// `overloaded_error` / `api_error`-adjacent service errors).
const TRANSIENT_STREAM_ERROR_MARKERS = new Set([
  "server_error",
  "server_error_type",
  "internal_error",
  "internal_server_error",
  "service_unavailable",
  "service_unavailable_error",
  "overloaded",
  "overloaded_error",
  "rate_limit",
  "rate_limited",
  "rate_limit_error",
  "rate_limit_exceeded",
  "slow_down",
  "timeout",
  "gateway_timeout"
]);

// Negative markers. Re-sending any of these burns tokens for the same failure:
// the request is malformed, too long, or not permitted, and will be until the
// caller changes something.
const PERMANENT_STREAM_ERROR_MARKERS = new Set([
  "invalid_request",
  "invalid_request_error",
  "invalid_prompt",
  "invalid_value",
  "invalid_api_key",
  "context_length_exceeded",
  "string_above_max_length",
  "authentication_error",
  "permission_error",
  "permission_denied",
  "not_found_error",
  "model_not_found",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "content_policy_violation",
  "content_filter",
  "unsupported_value",
  "unsupported_parameter",
  "unsupported_country_region_territory"
]);

// Prose fallback for providers that ship a bare message with no machine code —
// which is exactly the shape of the production `overloaded` failure.
const TRANSIENT_STREAM_MESSAGE_RE =
  /(overloaded|try again (?:later|in a|shortly)|temporarily|please retry|service is unavailable|at capacity)/i;

function getRetryDelayMs({ response, attempt, retryBaseDelayMs }) {
  // Network failures (no response yet) skip Retry-After parsing and go
  // straight to exponential backoff.
  if (response == null) return retryBaseDelayMs * 2 ** attempt;
  const retryAfter = response.headers?.get?.("retry-after");
  const retryAfterSeconds = Number(retryAfter);
  if (retryAfter != null && retryAfter !== "" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return retryAfterSeconds * 1000;
  }
  return retryBaseDelayMs * 2 ** attempt;
}

function sleep(ms, signal) {
  return delay(ms, undefined, { signal });
}
