import { CODEX_IMAGE_TOTAL_BYTES, IMAGE_CACHED_TOTAL_BYTES, IMAGE_TOTAL_BYTES } from "../execution-limits.mjs";

export function totalImageBytesForProvider({ type, attachments, keepSentImages = false }) {
  if (type === "openai-chatgpt") {
    return attachments?.codexMaxTotalImageBytes ?? attachments?.maxTotalImageBytes ?? CODEX_IMAGE_TOTAL_BYTES;
  }
  return attachments?.maxTotalImageBytes ?? (keepSentImages ? IMAGE_CACHED_TOTAL_BYTES : IMAGE_TOTAL_BYTES);
}
