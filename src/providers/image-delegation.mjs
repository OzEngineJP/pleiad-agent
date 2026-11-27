/**
 * Image delegation for TEXT-ONLY main providers (supportsVision: false).
 *
 * Counterpart of image-hydration.mjs: where hydration inlines image bytes for
 * a vision-capable model, delegation makes sure NO image part ever reaches a
 * text-only model (which would 400 the whole turn). Per ref kind:
 *
 *  - `file_ref` (view_image / web_browser / desktop screenshots) — degrade to
 *    a text note pointing the model at the `ask_image` tool. No automatic
 *    vision call: screenshot loops are high-volume, and a targeted question
 *    through ask_image beats a generic caption on both cost and quality.
 *
 *  - inline `image` (already-hydrated block, transient edge case) — degrade
 *    to a text note; persisted messages only ever carry refs.
 *
 * When no vision provider is configured every image degrades to an
 * explanatory note (still a strict improvement over the previous behavior:
 * the provider request used to fail outright).
 */
import {
  isImageFileRef,
  isInlineImageBlock,
  messageHasImageRef
} from "./image-hydration.mjs";
import { resolveVisionProviderId } from "./vision.mjs";

function messageHasImagePart(message) {
  return messageHasImageRef(message)
    || (Array.isArray(message?.content) && message.content.some(isInlineImageBlock));
}

/**
 * Replace every image block with text a text-only model can consume. Pure
 * with respect to the returned array (changed messages are shallow-copied).
 *
 * Never throws for a single bad image — each block degrades independently to
 * a text note, mirroring hydration's failure behavior.
 *
 * @param {Array<object>} messages
 * @param {{
 *   settings: object,
 *   runProviderImpl: Function,
 * }} opts
 * @returns {Promise<Array<object>>}
 */
export async function delegateImageRefsForTextOnly(messages, {
  settings,
  runProviderImpl,
} = {}) {
  if (!Array.isArray(messages) || !messages.some(messageHasImagePart)) return messages;

  const visionAvailable = resolveVisionProviderId(settings) != null && typeof runProviderImpl === "function";

  const out = [];
  for (const message of messages) {
    if (!messageHasImagePart(message)) {
      out.push(message);
      continue;
    }
    const content = [];
    for (const block of message.content) {
      if (isImageFileRef(block)) {
        content.push({
          kind: "text",
          text: visionAvailable
            ? `[image saved at ${block.path} — the current model cannot view images directly; call the ask_image tool with this path and a specific question to inspect it]`
            : `[image saved at ${block.path} — the current model cannot view images and no vision provider is configured]`
        });
        continue;
      }
      if (isInlineImageBlock(block)) {
        content.push({ kind: "text", text: "[inline image omitted: the current model cannot view images]" });
        continue;
      }
      content.push(block);
    }
    out.push({ ...message, content });
  }
  return out;
}
