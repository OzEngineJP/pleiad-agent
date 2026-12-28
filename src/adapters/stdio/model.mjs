import { runAnthropicProvider } from "../../providers/anthropic.mjs";
import { runOpenAiCompatibleProvider } from "../../providers/openai-compatible.mjs";
import { runOpenAiChatGptProvider } from "../../providers/openai-chatgpt.mjs";
import { hydrateImageRefs } from "../../providers/image-hydration.mjs";
import { totalImageBytesForProvider } from "../../providers/image-budget.mjs";

/**
 * Re-runs a model round when the host asks for a fresh answer (`model.retry`).
 * `scope.restarts` counts the streams the host broke that way. A failure that
 * follows such a break is not a real failure: the round starts again, and a
 * `reset` chunk tells the orchestrator to drop the text it already streamed.
 */
export function restartable(provider, scope) {
  return async args => {
    const start = async () => {
      for (;;) {
        const epoch = scope.restarts;
        try {
          return { response: await provider(args), epoch };
        } catch (error) {
          if (scope.restarts === epoch || args.signal?.aborted) throw error;
        }
      }
    };
    const first = await start();
    if (!first.response?.deltaStream || typeof first.response.finalize !== "function") return first.response;
    let result, failure;
    async function* run() {
      let attempt = first;
      try {
        for (;;) {
          try {
            yield* attempt.response.deltaStream;
            result = await attempt.response.finalize();
            return;
          } catch (error) {
            if (scope.restarts === attempt.epoch || args.signal?.aborted) throw error;
          }
          yield { kind: "reset" };
          attempt = await start();
        }
      } catch (error) {
        failure = error;
        throw error;
      }
    }
    const deltaStream = run();
    return {
      deltaStream,
      finalize: async () => {
        for await (const _ of deltaStream) { /* drain if the caller did not stream */ }
        if (failure) throw failure;
        return result;
      }
    };
  };
}

export function hostProvider({ protocol, model, vision, reasoningEffort, request }) {
  const maxTotalBytes = totalImageBytesForProvider({ type: protocol });
  if (protocol === "openai-chatgpt") {
    return async ({ messages, cwd, ...args }) => runOpenAiChatGptProvider({
      ...args, messages: vision ? await hydrateImageRefs(messages, { cwd, maxTotalBytes }) : messages,
      provider: { reasoningEffort }, model, request
    });
  }
  const run = protocol === "anthropic" ? runAnthropicProvider : runOpenAiCompatibleProvider;
  return async ({ messages, cwd, ...args }) => run({
    ...args,
    messages: vision ? await hydrateImageRefs(messages, { cwd, maxTotalBytes }) : messages,
    provider: { baseUrl: "https://host.invalid", maxRetries: 0, requireCompletion: true, reasoningEffort, supportsVision: vision === true },
    model,
    apiKey: "provided-by-host",
    fetchImpl: (_url, { body, signal }) => request(JSON.parse(body), signal)
  });
}
