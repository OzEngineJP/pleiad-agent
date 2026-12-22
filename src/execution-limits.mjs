// Ledger of the fixed limits that bound what pleiad-agent sends to providers.
// Mirrors Pleiad's core/execution-limits.mjs: each limit is declared once here
// with limit(name, value, { protects, shown, lastResort }) and imported by the
// code that enforces it.
//
//   protects   … what the limit protects (what goes wrong without it)
//   shown      … whether the value is shown to the running agent (this package
//                has no budget line yet, so every entry is false)
//   lastResort … whether it is a final backstop (tunable settings apply first)
//
// This module imports nothing, so every layer can read it.

/** name → { value, protects, shown, lastResort } (tests and tooling read this) */
export const LEDGER = {};

function limit(name, value, { protects, shown, lastResort }) {
  LEDGER[name] = Object.freeze({ value, protects, shown, lastResort });
  return value;
}

// ---- keeping the prompt cache alive while tools run ------------------------------------------

// What a prompt token costs against a base input token on Anthropic's 5-minute
// cache: 1.25 to write, at most 0.1 to read (some newer models read for less).
const CACHE_WRITE_PRICE = 1.25;
const CACHE_READ_PRICE = 0.1;

/** Refreshes during one wait on tools. Each one reads the prefix; letting it
 *  expire costs a write instead of a read, so n × read ≤ write − read. */
export const PROMPT_CACHE_MAX_REFRESHES = limit(
  "PROMPT_CACHE_MAX_REFRESHES",
  Math.floor((CACHE_WRITE_PRICE - CACHE_READ_PRICE) / CACHE_READ_PRICE),
  {
    protects: "a tool that runs for hours from spending more on refreshes than writing the prefix again would cost",
    shown: false,
    lastResort: true
  }
);

/** Smallest cached prefix worth refreshing: below it a rewrite costs cents. */
export const PROMPT_CACHE_REFRESH_MIN_TOKENS = limit("PROMPT_CACHE_REFRESH_MIN_TOKENS", 20_000, {
  protects: "short conversations from sending extra requests that save next to nothing",
  shown: false,
  lastResort: false
});

/** How long before the cached prefix expires the refresh is sent. */
export const PROMPT_CACHE_REFRESH_MARGIN_MS = limit("PROMPT_CACHE_REFRESH_MARGIN_MS", 30_000, {
  protects: "the refresh from reaching the API after the entry has already expired, which would write it again",
  shown: false,
  lastResort: false
});

/** How long a refresh may take before it is given up. */
export const PROMPT_CACHE_REFRESH_TIMEOUT_MS = limit("PROMPT_CACHE_REFRESH_TIMEOUT_MS", 60_000, {
  protects: "a finished tool round from waiting on a refresh that never answers",
  shown: false,
  lastResort: true
});

// ---- images sent to vision providers ---------------------------------------------------------

/** Largest single image (raw bytes, before base64) inlined into a request.
 *  Larger files degrade to a text note instead of failing the request. */
export const IMAGE_MAX_BYTES = limit("IMAGE_MAX_BYTES", 5 * 1024 * 1024, {
  protects: "one oversized image from exceeding the provider's per-image limit and failing every round of the conversation",
  shown: false,
  lastResort: false
});

/** Cumulative raw image bytes (before base64) inlined into one request across
 *  the whole conversation. The newest images are kept within this budget; older
 *  ones become a text note naming the file path so the model can call
 *  view_image again when it still needs them. Override with
 *  settings.attachments.maxTotalImageBytes.
 *
 *  4 MiB raw ≈ 5.3 MiB base64, which leaves room under the common 10 MB
 *  request-body caps of OpenAI-compatible gateways while still fitting several
 *  full screenshots. Without it, a long PC-operation session re-sent every old
 *  screenshot on every round (33 MB observed in a measurement). */
export const IMAGE_TOTAL_BYTES = limit("IMAGE_TOTAL_BYTES", 4 * 1024 * 1024, {
  protects: "a long session's request from growing with every screenshot until it hits provider/gateway request-size limits (all old screenshots were re-sent on every round)",
  shown: false,
  lastResort: false
});

/** Number of newest images kept inline regardless of age. Older cohorts become
 *  path notes because vision token cost is incurred per image, not per byte:
 *  small screenshots can fit the byte budget while still dominating the
 *  model's input tokens. Three keeps the current screenshot plus a small
 *  before/after pair. */
export const IMAGE_KEEP_RECENT = limit("IMAGE_KEEP_RECENT", 3, {
  protects: "per-round input tokens and latency in long image-heavy sessions, where every accumulated screenshot otherwise participates in the model request even though only the latest screen is normally relevant",
  shown: false,
  lastResort: false
});

/** Number of images retired together when the newest-image boundary advances.
 *  Retiring one image per round would rewrite one old block on every round and
 *  repeatedly invalidate the prompt-cache prefix. Retiring a small cohort
 *  bounds the inline count to IMAGE_KEEP_RECENT through
 *  IMAGE_KEEP_RECENT + IMAGE_RETIRE_BATCH - 1 while making the boundary move in
 *  discrete steps. */
export const IMAGE_RETIRE_BATCH = limit("IMAGE_RETIRE_BATCH", 4, {
  protects: "prompt-cache reuse across consecutive model rounds while still bounding the number of accumulated images sent inline",
  shown: false,
  lastResort: false
});

// The count and byte bounds above are for connections that pay for the whole
// request every time. Where a cached prefix is reused (reusesPromptCache),
// taking out an image already sent rewrites everything after it, which costs
// far more than sending it again, so only the limits below retire images, half
// of them at a time.

/** Images in one request. The API takes 100 on 200k-context models (600 on the others). */
export const IMAGE_CACHED_MAX_COUNT = limit("IMAGE_CACHED_MAX_COUNT", 100, {
  protects: "the request from exceeding the provider's images-per-request limit",
  shown: false,
  lastResort: true
});

/** Above this many images, the API refuses any image with an edge over IMAGE_MANY_MAX_EDGE. */
export const IMAGE_MANY_COUNT = limit("IMAGE_MANY_COUNT", 20, {
  protects: "a conversation holding a large image from being rejected as a many-image request",
  shown: false,
  lastResort: true
});

export const IMAGE_MANY_MAX_EDGE = limit("IMAGE_MANY_MAX_EDGE", 3000, {
  protects: "a conversation holding a large image from being rejected as a many-image request",
  shown: false,
  lastResort: true
});

/** Raw image bytes in one request: 12 MiB is 16 MiB of base64, under the 20 MB
 *  request cap of the strictest platform serving these models.
 *  settings.attachments.maxTotalImageBytes overrides it. */
export const IMAGE_CACHED_TOTAL_BYTES = limit("IMAGE_CACHED_TOTAL_BYTES", 12 * 1024 * 1024, {
  protects: "the request from exceeding the provider's request-size limit",
  shown: false,
  lastResort: false
});

/** Cumulative raw image bytes for the openai-chatgpt provider, which buffers
 *  the whole multimodal request before answering. Override with
 *  settings.attachments.codexMaxTotalImageBytes. */
export const CODEX_IMAGE_TOTAL_BYTES = limit("CODEX_IMAGE_TOTAL_BYTES", 512 * 1024, {
  protects: "the ChatGPT backend hanging until the headers timeout when a request with many screenshots grows too large",
  shown: false,
  lastResort: false
});
