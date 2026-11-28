import { messageContentToText } from "../core/types/message.mjs";
import { parseSseStream } from "./sse.mjs";
import { normalizeReasoningEffort } from "./reasoning.mjs";
import { isInlineImageBlock, imageBlockToDataUrl } from "./image-hydration.mjs";
import { parseToolArgs } from "./format/tool-args.mjs";
import { chatGptResponseError } from "../auth/chatgpt-session.mjs";
import { openChatGptResponse } from "./chatgpt-api.mjs";
import { assertLocal } from "../auth/oauth/openai-chatgpt.mjs";

const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0 });

export async function runOpenAiChatGptProvider({
  provider, model, prompt, messages, tools, request, signal, stream = true
}) {
  assertLocal();
  const resolvedModel = model || provider.defaultModel;
  if (!resolvedModel) throw new Error("Select a ChatGPT model.");
  const sourceMessages = messages?.length ? messages : [{ role: "user", content: prompt ?? "" }];
  const { instructions, input } = toResponsesPayload(sourceMessages);
  const functions = toResponsesTools(tools, { strict: provider.strictTools === true });
  const reasoningEffort = normalizeReasoningEffort(provider.reasoningEffort);
  const body = { model: resolvedModel, instructions, input, store: false, stream: true,
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    ...(functions.length ? { tools: [{ type: "namespace", name: "pleiad", description: "Pleiad Agent tools", tools: functions }] } : {}) };
  const response = request ? await request(body, signal)
    : await openChatGptResponse(body, { id: provider.authProfile, signal });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw chatGptResponseError(response.status, error?.error?.code);
  }
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new Error("ChatGPT returned an invalid response stream.");
  }
  const state = createAggregator();
  let completed = false;
  let lastActivity = 0;
  async function* consume() {
    try {
      for await (const event of parseSseStream(response.body, { signal })) {
        if (event.type === "response.failed" || event.type === "response.error" || event.type === "error") {
          throw chatGptResponseError(null, event.response?.error?.code ?? event.error?.code ?? event.code);
        }
        if (event.type === "response.incomplete") {
          if (event.code) throw chatGptResponseError(null, event.code);
          throw new Error("ChatGPT returned an incomplete response.");
        }
        if (typeof event.type !== "string" || Object.hasOwn(event, "data")) {
          throw new Error("ChatGPT returned an invalid response stream.");
        }
        const delta = applyEvent(state, event);
        if (event.type === "response.completed") {
          if (!event.response || event.response.status !== "completed") throw new Error("ChatGPT returned an invalid completion.");
          completed = true;
          return;
        }
        if (delta || Date.now() - lastActivity >= 5000) {
          lastActivity = Date.now();
          yield delta ?? { kind: "heartbeat" };
        }
      }
    } catch (error) {
      if (signal?.aborted || error.name !== "TypeError") throw error;
      // The transport exception can include upstream data.
      // eslint-disable-next-line preserve-caught-error
      throw new Error("The ChatGPT response stream was interrupted.");
    }
    throw new Error("The ChatGPT response ended before completion.");
  }
  const deltaStream = consume();
  const finalize = async () => {
    for await (const _ of deltaStream) { /* drain if the caller did not stream */ }
    if (!completed) throw new Error("The ChatGPT response ended before completion.");
    return buildFinalResult(state);
  };
  return stream ? { deltaStream, finalize } : finalize();
}

function createAggregator() {
  return {
    aggregatedText: "",
    reasoningSummary: "",
    usage: null,
    toolCallsByIndex: new Map()
  };
}

/** Extract final assistant text from a Responses API `response.output[]` — used
 *  as a fallback when the stream delivered no `response.output_text.delta`. */
function extractOutputText(response) {
  const output = Array.isArray(response?.output) ? response.output : [];
  let text = "";
  for (const item of output) {
    if (item?.type !== "message") continue;
    const content = Array.isArray(item.content) ? item.content : [];
    for (const block of content) {
      if (block?.type === "output_text" && typeof block.text === "string") text += block.text;
    }
  }
  return text;
}

function applyEvent(state, event) {
  if (!event || typeof event !== "object") return null;
  switch (event.type) {
    case "response.output_item.added": {
      const item = event.item;
      if (item?.type === "function_call" && typeof event.output_index === "number") {
        state.toolCallsByIndex.set(event.output_index, {
          id: item.call_id ?? item.id ?? `tc_${event.output_index}`,
          name: item.name ?? "",
          argumentsRaw: typeof item.arguments === "string" ? item.arguments : ""
        });
      }
      return null;
    }
    case "response.function_call_arguments.delta": {
      if (typeof event.delta !== "string" || typeof event.output_index !== "number") return null;
      const entry = state.toolCallsByIndex.get(event.output_index);
      if (entry) entry.argumentsRaw += event.delta;
      return null;
    }
    case "response.function_call_arguments.done": {
      if (typeof event.output_index !== "number") return null;
      const entry = state.toolCallsByIndex.get(event.output_index);
      if (entry && typeof event.arguments === "string") entry.argumentsRaw = event.arguments;
      return null;
    }
    case "response.output_text.delta": {
      if (typeof event.delta !== "string" || event.delta.length === 0) return null;
      state.aggregatedText += event.delta;
      return { kind: "text", deltaText: event.delta };
    }
    case "response.reasoning_summary_text.delta": {
      if (typeof event.delta !== "string" || event.delta.length === 0) return null;
      state.reasoningSummary += event.delta;
      return { kind: "reasoning", deltaText: event.delta };
    }
    case "response.completed": {
      const u = event.response?.usage;
      if (u) state.usage = u;
      // Fallback: a response that streamed NO output_text.delta (e.g. a long
      // reasoning turn that emitted only keepalive + a final message) carries
      // its text on the completed frame's response.output[]. Without this the
      // assistant message would be empty. Only fill if we got no deltas.
      if (!state.aggregatedText) {
        const finalText = extractOutputText(event.response);
        if (finalText) state.aggregatedText = finalText;
      }
      return null;
    }
    default:
      return null;
  }
}

function buildFinalResult(state) {
  const toolCalls = [...state.toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      args: parseToolArgs(entry.argumentsRaw)
    }));

  if (toolCalls.length > 0) {
    return {
      message: {
        role: "assistant",
        content: state.aggregatedText || null,
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {})
          }
        }))
      },
      toolCalls,
      usage: normalizeUsage(state.usage),
      reasoningContent: state.reasoningSummary || null
    };
  }

  return {
    message: { role: "assistant", content: state.aggregatedText },
    toolCalls: [],
    usage: normalizeUsage(state.usage),
    reasoningContent: state.reasoningSummary || null
  };
}

function toResponsesPayload(messages) {
  const instructionsParts = [];
  const input = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = message.role;

    if (role === "system") {
      const text = extractText(message);
      if (text) instructionsParts.push(text);
      continue;
    }

    if (role === "tool") {
      const block = Array.isArray(message.content)
        ? message.content.find((b) => b?.kind === "tool_result")
        : null;
      const callId = block?.toolCallId ?? message.toolCallId ?? message.tool_call_id;
      if (!callId) continue;
      const payload = block
        ? (block.ok === false ? { error: block.result?.error ?? block.result } : block.result)
        : extractToolOutput(message);
      // Match the openai-compatible adapter (messageToRawShape): always
      // JSON-stringify the payload so consumers can parse the output
      // uniformly. Plain strings end up quoted; the model handles both.
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(payload ?? null)
      });
      // The Responses API has no way to attach an image to a
      // function_call_output, so images surfaced by a tool (e.g. view_image)
      // are delivered as a following user item with input_image parts. This
      // sits after the output, satisfying the call→output ordering invariant.
      const toolImages = collectInlineImages(message);
      if (toolImages.length > 0) {
        input.push({
          role: "user",
          content: [
            { type: "input_text", text: "[view_image] image(s) from the preceding tool result:" },
            ...toolImages.map(toResponsesImagePart)
          ]
        });
      }
      continue;
    }

    if (role === "assistant") {
      const toolCalls = extractAssistantToolCalls(message);
      const text = extractText(message);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      for (const call of toolCalls) {
        input.push({
          type: "function_call",
          namespace: "pleiad",
          call_id: call.id,
          name: call.name,
          arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.args ?? {})
        });
      }
      continue;
    }

    if (role === "user") {
      const text = extractText(message);
      const images = collectInlineImages(message);
      const content = [];
      if (text || images.length === 0) content.push({ type: "input_text", text });
      for (const img of images) content.push(toResponsesImagePart(img));
      input.push({ role: "user", content });
      continue;
    }
  }

  const repaired = repairOrphanFunctionCalls(input);

  if (repaired.length === 0) {
    repaired.push({ role: "user", content: [{ type: "input_text", text: "" }] });
  }

  return {
    instructions: instructionsParts.join("\n\n"),
    input: repaired
  };
}

function repairOrphanFunctionCalls(input) {
  const seenOutputs = new Set();
  const seenCalls = new Set();
  for (const item of input) {
    if (!item || typeof item.call_id !== "string") continue;
    if (item.type === "function_call_output") seenOutputs.add(item.call_id);
    else if (item.type === "function_call") seenCalls.add(item.call_id);
  }

  const out = [];
  for (const item of input) {
    // Orphan output (call_id with no originating function_call): drop it.
    if (item && item.type === "function_call_output"
        && typeof item.call_id === "string" && !seenCalls.has(item.call_id)) {
      continue;
    }
    out.push(item);
    // Orphan call (no output): synthesize a placeholder result right after it.
    if (item && item.type === "function_call" && typeof item.call_id === "string" && !seenOutputs.has(item.call_id)) {
      out.push({
        type: "function_call_output",
        call_id: item.call_id,
        output: JSON.stringify({
          error: "tool result missing (worker reaped or interrupted before completion)",
          tool: item.name ?? null,
          synthesized: true
        })
      });
      // Mark as covered so a duplicate function_call with the same id later
      // in the stream doesn't double-fill.
      seenOutputs.add(item.call_id);
    }
  }
  return out;
}

/**
 * Convert Chat Completions-style tool definitions to Responses-API shape.
 *
 * Chat Completions: `{ type: "function", function: { name, description, parameters } }`
 * Responses:        `{ type: "function", name, description, parameters, strict? }`
 *
 * `strict` is opt-in (provider.strictTools=true). Strict mode demands the
 * JSON Schema list every property in `required` and set
 * `additionalProperties: false` on every object — ai-agent's built-in tools
 * (list_files, run_shell, etc.) don't satisfy that, so we default to off.
 */
function toResponsesTools(tools, { strict = false } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type && tool.type !== "function") continue;
    const fn = tool.function ?? tool;
    const name = fn.name;
    if (!name) continue;
    const parameters = strict
      ? ensureStrictParameters(fn.parameters)
      : (fn.parameters ?? { type: "object", properties: {} });
    const entry = {
      type: "function",
      name,
      description: fn.description ?? "",
      parameters
    };
    entry.strict = strict;
    out.push(entry);
  }
  return out;
}

function ensureStrictParameters(parameters) {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return { type: "object", properties: {}, required: [], additionalProperties: false };
  }
  return injectAdditionalPropertiesFalse(parameters);
}

function injectAdditionalPropertiesFalse(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const next = { ...schema };
  if (next.type === "object") {
    if (next.additionalProperties === undefined) next.additionalProperties = false;
    if (next.properties && typeof next.properties === "object") {
      const props = {};
      for (const [key, value] of Object.entries(next.properties)) {
        props[key] = injectAdditionalPropertiesFalse(value);
      }
      next.properties = props;
    }
  } else if (next.type === "array" && next.items) {
    next.items = injectAdditionalPropertiesFalse(next.items);
  }
  return next;
}

function collectInlineImages(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter(isInlineImageBlock);
}

function toResponsesImagePart(block) {
  return { type: "input_image", image_url: imageBlockToDataUrl(block) };
}

function extractText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    const text = messageContentToText(message);
    if (text) return text;
  }
  return "";
}

function extractToolOutput(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    const text = messageContentToText(message);
    if (text) return text;
    return JSON.stringify(message.content);
  }
  return JSON.stringify(message.content ?? "");
}

function extractAssistantToolCalls(message) {
  // Canonical ai-agent shape: content blocks with kind: "tool_use" carrying
  // `toolCallId` + `args`. See core/types/message.mjs and the equivalent
  // adapter in agent/conversation.mjs (messageToRawShape).
  if (Array.isArray(message.content)) {
    const blocks = message.content.filter((b) => b?.kind === "tool_use");
    if (blocks.length > 0) {
      return blocks.map((block) => ({
        id: block.toolCallId,
        name: block.name,
        args: block.args,
        arguments: JSON.stringify(block.args ?? {})
      }));
    }
  }
  // OpenAI Chat Completions shape (when callers hand us the openai-compatible
  // return value directly without normalizing to ContentBlock form).
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return message.tool_calls.map((tc) => ({
      id: tc.id,
      name: tc.function?.name ?? tc.name ?? "",
      arguments: tc.function?.arguments ?? tc.arguments,
      args: tc.args
    }));
  }
  return [];
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return { ...ZERO_USAGE };
  const inputTokens = Number(
    usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? 0
  );
  const outputTokens = Number(
    usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? 0
  );
  // Responses API reports cached prompt reads under input_tokens_details.
  const cacheReadTokens = Number(
    usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cacheReadTokens ?? 0
  );
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? { cacheReadTokens } : {})
  };
}
