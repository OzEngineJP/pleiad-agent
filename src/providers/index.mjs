import { runCliAgentProvider } from "./cli-agent.mjs";
import { runOpenAiCompatibleProvider } from "./openai-compatible.mjs";
import { runOpenAiChatGptProvider } from "./openai-chatgpt.mjs";
import { runAnthropicProvider } from "./anthropic.mjs";
import { messageContentToText } from "../core/types/message.mjs";
import { hydrateImageRefs } from "./image-hydration.mjs";
import { delegateImageRefsForTextOnly } from "./image-delegation.mjs";
import { providerSupportsVision } from "./vision.mjs";
import { CODEX_IMAGE_TOTAL_BYTES, IMAGE_CACHED_TOTAL_BYTES, IMAGE_TOTAL_BYTES } from "../execution-limits.mjs";
import { reusesPromptCache } from "./format/prompt-cache.mjs";

export { listModels, ListModelsError } from "./list-models.mjs";

/**
 * Phase 4: returns one of two shapes — a fully-resolved response
 * `{ message, toolCalls, usage }` or a streaming response
 * `{ deltaStream, finalize }` whose `finalize()` returns the same fully
 * resolved shape after the stream completes. Streaming may be disabled by
 * passing `stream: false` (used e.g. by cli-agent and tests).
 */
export async function runProvider({ settings, prompt, messages, tools, cwd = process.cwd(), stream = true, signal }) {
  const providerId = settings.defaultProvider;
  const provider = settings.providers?.[providerId];
  if (!provider) {
    throw new Error(`Provider not found: ${providerId}`);
  }
  if (provider.type === "cli-agent") {
    // cli-agent flattens to plain text and shells out to an external CLI —
    // it can't accept inline images, so attachments are intentionally dropped
    // here (image input is out of scope for this provider type).
    return runCliAgentProvider({
      provider,
      prompt: prompt ?? flattenMessagesForCli(messages),
      cwd,
      timeoutMs: settings.agents?.defaultTimeoutMs,
      signal
    });
  }
  // Vision-capable providers: resolve any image `file_ref` blocks to inline
  // base64 just before the request is built. This is the single egress point
  // for attachment bytes (see image-hydration.mjs).
  //
  // Every vision provider gets a cumulative image budget, not just the
  // ChatGPT backend: a long PC-operation session accumulates screenshots in
  // tool results, and re-sending all of them on every round ballooned a
  // measured request to 33 MB. The newest images stay inline within the
  // budget; older ones become text notes (naming the file path where one
  // exists), so the model can call view_image again when it still needs one
  // (Claude Code hides old pictures the same way — "[Image not shown, read it
  // from <path>]" — and
  // Pleiad keeps screenshots as files referenced by path instead of
  // re-inlining them). Defaults live in src/execution-limits.mjs; tunable via
  // settings.attachments.
  // With a reusable cached prefix, dropping an old image costs more than
  // resending it, so only the provider's limits retire any.
  const keepSentImages = reusesPromptCache(provider);
  const totalImageBytes = provider.type === "openai-chatgpt"
    ? (settings.attachments?.codexMaxTotalImageBytes ?? settings.attachments?.maxTotalImageBytes ?? CODEX_IMAGE_TOTAL_BYTES)
    : (settings.attachments?.maxTotalImageBytes ?? (keepSentImages ? IMAGE_CACHED_TOTAL_BYTES : IMAGE_TOTAL_BYTES));
  // Text-only main providers (supportsVision: false) must never receive an
  // image part — image-delegation substitutes vision-model descriptions /
  // ask_image pointer notes instead, so the request can't 400 on images.
  const hydratedMessages = providerSupportsVision(provider)
    ? await hydrateImageRefs(messages, {
        cwd,
        maxBytes: settings.attachments?.maxImageBytes,
        maxTotalBytes: totalImageBytes,
        keepSentImages
      })
    : await delegateImageRefsForTextOnly(messages, {
        settings,
        runProviderImpl: runProvider
      });
  if (provider.type === "openai-compatible" || provider.type === "openai") {
    return runOpenAiCompatibleProvider({
      provider,
      model: provider.defaultModel,
      prompt,
      messages: hydratedMessages,
      tools,
      stream,
      // Without this the user's Stop reached the orchestrator but never the
      // socket: the model kept streaming (and billing) to a turn nobody was
      // listening to any more.
      signal
    });
  }
  if (provider.type === "openai-chatgpt") {
    return runOpenAiChatGptProvider({
      provider,
      model: provider.defaultModel,
      prompt,
      messages: hydratedMessages,
      tools,
      stream,
      signal
    });
  }
  if (provider.type === "anthropic" || provider.type === "anthropic-compatible") {
    return runAnthropicProvider({
      provider,
      model: provider.defaultModel,
      prompt,
      messages: hydratedMessages,
      tools,
      stream,
      signal
    });
  }
  throw new Error(`Provider type is configured but not implemented yet: ${provider.type}`);
}

function flattenMessagesForCli(messages = []) {
  return messages
    .map((message) => `${message.role}: ${flattenContent(message)}`)
    .join("\n\n");
}

function flattenContent(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    const text = messageContentToText(message);
    if (text) return text;
    return JSON.stringify(message.content);
  }
  return JSON.stringify(message.content ?? "");
}
