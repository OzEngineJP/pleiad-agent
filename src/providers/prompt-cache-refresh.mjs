import {
  PROMPT_CACHE_MAX_REFRESHES,
  PROMPT_CACHE_REFRESH_MARGIN_MS,
  PROMPT_CACHE_REFRESH_MIN_TOKENS,
  PROMPT_CACHE_REFRESH_TIMEOUT_MS
} from "../execution-limits.mjs";
import { PROMPT_CACHE_TTL_MS } from "./format/prompt-cache.mjs";

/**
 * While tools run, read the last request's cached prefix again shortly before
 * it expires, so the next request does not have to write all of it anew.
 *
 * `refresh` comes with the provider's response: `sentAt` (when its request was
 * sent; the entry lives from then), `tokens` (the size of the cached prefix) and
 * `send(signal)`, which reads the prefix without generating and returns usage.
 * `canSend` is asked before each one. A failure ends the refreshing and nothing
 * else.
 *
 * Returns `stop()`: no further refresh is sent, and one already in flight is
 * waited for so that its usage is recorded before the round goes on.
 */
export function keepPromptCacheWarm({ refresh, signal = null, canSend = () => true, onUsage }) {
  if (!refresh || !(refresh.tokens >= PROMPT_CACHE_REFRESH_MIN_TOKENS)) return async () => {};
  let timer = null;
  let inFlight = null;
  let stopped = false;
  let count = 0;

  const run = async (liveSince) => {
    // Too late (the machine slept, say): it would only write the entry again.
    if (stopped || signal?.aborted || Date.now() - liveSince >= PROMPT_CACHE_TTL_MS || !canSend()) return;
    const sentAt = Date.now();
    count += 1;
    try {
      const timeout = AbortSignal.timeout(PROMPT_CACHE_REFRESH_TIMEOUT_MS);
      const usage = await refresh.send(signal ? AbortSignal.any([signal, timeout]) : timeout);
      onUsage(usage);
      // The prefix was not read back: this connection does not keep it.
      if (!((usage.cacheReadTokens ?? 0) >= refresh.tokens / 2)) return;
      schedule(sentAt);
    } catch (error) {
      // Status or error name only: a response body can repeat the request.
      if (!signal?.aborted) console.warn(`[prompt-cache] refresh failed (${error?.status ?? error?.name})`);
    }
  };

  const schedule = (liveSince) => {
    if (stopped || count >= PROMPT_CACHE_MAX_REFRESHES) return;
    const delay = liveSince + PROMPT_CACHE_TTL_MS - PROMPT_CACHE_REFRESH_MARGIN_MS - Date.now();
    timer = setTimeout(() => { inFlight = run(liveSince); }, Math.max(0, delay));
  };

  schedule(refresh.sentAt);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}
