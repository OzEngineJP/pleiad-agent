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

/** Cumulative raw image bytes for the openai-chatgpt provider, which buffers
 *  the whole multimodal request before answering. Override with
 *  settings.attachments.codexMaxTotalImageBytes. */
export const CODEX_IMAGE_TOTAL_BYTES = limit("CODEX_IMAGE_TOTAL_BYTES", 512 * 1024, {
  protects: "the ChatGPT backend hanging until the headers timeout when a request with many screenshots grows too large",
  shown: false,
  lastResort: false
});
