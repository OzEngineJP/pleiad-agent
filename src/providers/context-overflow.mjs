/**
 * Does this error say the request was larger than the model accepts?
 *
 * Providers word it differently and only some carry a machine code:
 * Anthropic "prompt is too long: N tokens > M maximum", OpenAI
 * `context_length_exceeded`, OpenRouter and most compatible servers "maximum
 * context length is N tokens", Gemini "input token count … exceeds".
 */
const OVERFLOW_MESSAGE = /prompt is too long|context_length_exceeded|request_too_large|maximum context length|input is too long|input token count[^\n]{0,60}exceeds|context[ _](?:window|length|limit)[^\n]{0,60}exceed|exceed[^\n]{0,60}context[ _](?:window|length|limit)/i;

export function isContextOverflowError(error) {
  if (!error) return false;
  const message = String(error.message ?? "");
  // A rate limit can mention a too-large request; shrinking the history is not the fix.
  if (error.status === 429 || message.startsWith("Provider request failed: 429")) return false;
  return error.code === "context_length_exceeded" || OVERFLOW_MESSAGE.test(message);
}
