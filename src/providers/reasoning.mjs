
export const REASONING_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high"]);

/**
 * Validate and normalize a configured effort value. Returns the lowercased
 * effort string when valid, or `null` when unset/invalid (callers then omit
 * the parameter entirely, preserving each upstream's own default).
 *
 * `"none"` is a real value, not "unset": providers that accept it (e.g.
 * Fireworks / OpenAI-compatible gateways) must receive `reasoning_effort:
 * "none"` verbatim so thinking is actually turned off, rather than falling
 * back to the model's default (which thinks).
 *
 * @param {unknown} value
 * @returns {"none"|"minimal"|"low"|"medium"|"high"|null}
 */
export function normalizeReasoningEffort(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return REASONING_EFFORTS.includes(v) ? /** @type {any} */ (v) : null;
}

// Anthropic exposes extended thinking as a token budget rather than discrete
// effort levels. Map our common knob onto sensible budgets. Numbers chosen to
// stay well under typical max_tokens while scaling with effort.
const ANTHROPIC_BUDGET_BY_EFFORT = Object.freeze({
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384
});

/**
 * Map a reasoning effort to an Anthropic extended-thinking `budget_tokens`.
 * Returns `null` when effort is unset/invalid so the caller leaves thinking
 * disabled.
 *
 * @param {unknown} effort
 * @returns {number|null}
 */
export function reasoningEffortToAnthropicBudget(effort) {
  const normalized = normalizeReasoningEffort(effort);
  // Anthropic has no "none" knob — thinking is off when no budget is sent, so
  // "none" maps to null just like unset.
  return normalized && normalized !== "none" ? ANTHROPIC_BUDGET_BY_EFFORT[normalized] : null;
}
