import { runAnthropicProvider } from "../../providers/anthropic.mjs";
import { runOpenAiCompatibleProvider } from "../../providers/openai-compatible.mjs";
import { runOpenAiChatGptProvider } from "../../providers/openai-chatgpt.mjs";
import { hydrateImageRefs } from "../../providers/image-hydration.mjs";

export function hostProvider({ protocol, model, vision, reasoningEffort, request }) {
  if (protocol === "openai-chatgpt") {
    return async ({ messages, cwd, ...args }) => runOpenAiChatGptProvider({
      ...args, messages: vision ? await hydrateImageRefs(messages, { cwd }) : messages,
      provider: { reasoningEffort }, model, request
    });
  }
  const run = protocol === "anthropic" ? runAnthropicProvider : runOpenAiCompatibleProvider;
  return async ({ messages, cwd, ...args }) => run({
    ...args,
    messages: vision ? await hydrateImageRefs(messages, { cwd }) : messages,
    provider: { baseUrl: "https://host.invalid", maxRetries: 0, requireCompletion: true, reasoningEffort, supportsVision: vision === true },
    model,
    apiKey: "provided-by-host",
    fetchImpl: (_url, { body, signal }) => request(JSON.parse(body), signal)
  });
}
