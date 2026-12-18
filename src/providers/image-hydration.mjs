/** Resolve local file references to inline images for model requests. */
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import path from "node:path";
import { IMAGE_KEEP_RECENT, IMAGE_MAX_BYTES, IMAGE_RETIRE_BATCH } from "../execution-limits.mjs";


const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp"
});

const SUPPORTED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME_BY_EXT));

/** Default cap per image (bytes). Larger files degrade to a text note.
 *  Defined in src/execution-limits.mjs; re-exported here for existing callers. */
export const DEFAULT_MAX_IMAGE_BYTES = IMAGE_MAX_BYTES;

export function isImageMime(mime) {
  return typeof mime === "string" && SUPPORTED_IMAGE_MIMES.has(mime.toLowerCase());
}

/**
 * Resolve the image mime for a file_ref: prefer an explicit (supported) mime,
 * else infer from the file extension. Returns null for non-images.
 */
export function inferImageMime(filePath, explicit) {
  if (isImageMime(explicit)) return explicit.toLowerCase();
  const ext = path.extname(typeof filePath === "string" ? filePath : "").toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

export function isImageFileRef(block) {
  return Boolean(block)
    && block.kind === "file_ref"
    && typeof block.path === "string"
    && inferImageMime(block.path, block.mime) != null;
}
export function messageHasImageRef(message) {
  return Array.isArray(message?.content)
    && message.content.some(isImageFileRef);
}

function messageHasInlineImage(message) {
  return Array.isArray(message?.content)
    && message.content.some(isInlineImageBlock);
}

function mcpImageItems(block) {
  if (block?.kind !== "tool_result" || block.result?.kind !== "mcp") return [];
  const content = block.result?.data?.response?.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (let index = 0; index < content.length; index += 1) {
    const item = content[index];
    if (item?.type === "image" && isImageMime(item.mimeType) && typeof item.data === "string" && item.data.length > 0) {
      out.push({ index, item });
    }
  }
  return out;
}

function messageHasMcpImage(message) {
  return Array.isArray(message?.content)
    && message.content.some((block) => mcpImageItems(block).length > 0);
}

/**
 * Replace every image `file_ref` block with an inline `image` block by
 * reading the referenced file and base64-encoding it. Pure with respect to
 * the input: returns a new array (and shallow-copies only the messages that
 * change). Non-image file_refs and all other blocks pass through untouched.
 *
 * On a read error or oversize file the block degrades to a `text` note so the
 * provider request still succeeds and the model is told an image was meant to
 * be there (instead of silently going blind or crashing the turn).
 *
 * Two independent egress bounds apply:
 *
 * - `maxTotalBytes` bounds the CUMULATIVE on-the-wire image payload across the
 *   whole conversation (`file_ref`s hydrated here, already-inline image
 *   blocks, and image items embedded in MCP tool results). When set, the
 *   NEWEST images are kept within budget and older ones degrade to text. A
 *   `file_ref` note names the file path so the model can call `view_image`
 *   again if it still needs one.
 * - `keepRecentImages` bounds the COUNT of images accumulated in tool results
 *   because model token cost is incurred per image rather than per byte.
 *   User/assistant-message images are intentional prompt input, so count
 *   retirement does not remove them (the byte budget still applies to every
 *   image). Retirement is quantized by
 *   `imageRetireBatch`: the oldest cohort is dropped only when a whole batch
 *   has aged out, so the rewritten position does not move on every round and
 *   the long prompt-cache prefix is usually byte-stable. The boundary is
 *   monotonic — once an image is omitted it never returns in a later round.
 *
 * Dropped file_refs become text notes naming their path. Default
 * `maxTotalBytes` (undefined) preserves the old unbounded byte behavior, but
 * count retirement is always on because bytes alone cannot represent the
 * per-image token cost.
 *
 * @param {Array<object>} messages
 * @param {{
 *   cwd?: string,
 *   readFile?: typeof fsReadFile,
 *   stat?: typeof fsStat,
 *   maxBytes?: number,
 *   maxTotalBytes?: number,
 *   keepRecentImages?: number,
 *   imageRetireBatch?: number
 * }} [opts]
 * @returns {Promise<Array<object>>}
 */
export async function hydrateImageRefs(messages, {
  cwd = process.cwd(),
  readFile = fsReadFile,
  stat = fsStat,
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxTotalBytes,
  keepRecentImages = IMAGE_KEEP_RECENT,
  imageRetireBatch = IMAGE_RETIRE_BATCH
} = {}) {
  if (!Array.isArray(messages)) return messages;
  const hasRefs = messages.some(messageHasImageRef);
  const hasBudget = Number.isFinite(maxTotalBytes) && maxTotalBytes > 0;
  const hasInline = messages.some(messageHasInlineImage);
  const hasMcpImages = messages.some(messageHasMcpImage);
  const countWillDrop = imageRetentionDropCount(countImageBlocks(messages), keepRecentImages, imageRetireBatch) > 0;
  const hasBudgetedStoredImages = hasBudget && (hasInline || hasMcpImages);
  // Fast path: nothing to hydrate or drop, return the original array unchanged.
  if (!hasRefs && !hasBudgetedStoredImages && !countWillDrop) return messages;

  // Decide up front which images to keep. Count retirement is deterministic
  // from the message order alone. Byte budgeting then walks newest→oldest over
  // the remaining images, summing sizes (cheap stat, no read for file_refs).
  // Keys are "msgIdx:blockIdx".
  const droppedBlocks = await selectDroppedImageBlocks(messages, {
    cwd,
    stat,
    maxTotalBytes,
    keepRecentImages,
    imageRetireBatch
  });

  const out = [];
  for (let mi = 0; mi < messages.length; mi += 1) {
    const message = messages[mi];
    const hasRef = messageHasImageRef(message);
    const hasInline = messageHasInlineImage(message);
    const hasMcp = messageHasMcpImage(message);
    if (!hasRef && !hasInline && !hasMcp) {
      out.push(message);
      continue;
    }
    const content = [];
    for (let bi = 0; bi < message.content.length; bi += 1) {
      const block = message.content[bi];
      const droppedMcpIndexes = droppedBlocks
        ? droppedMcpImageIndexes(`${mi}:${bi}`, droppedBlocks)
        : new Set();
      if (droppedMcpIndexes.size > 0) {
        content.push(replaceDroppedMcpImages(block, droppedMcpIndexes));
        continue;
      }
      if (isInlineImageBlock(block)) {
        if (droppedBlocks && droppedBlocks.has(`${mi}:${bi}`)) {
          content.push({
            kind: "text",
            text: "[earlier image omitted to bound multimodal request size]"
          });
        } else {
          content.push(block);
        }
        continue;
      }
      if (!isImageFileRef(block)) {
        content.push(block);
        continue;
      }
      if (droppedBlocks && droppedBlocks.has(`${mi}:${bi}`)) {
        content.push({
          kind: "text",
          text: `[earlier image ${block.path} omitted to bound multimodal request size; call view_image on it again if still needed]`
        });
        continue;
      }
      const mime = inferImageMime(block.path, block.mime);
      const resolved = path.isAbsolute(block.path) ? block.path : path.resolve(cwd, block.path);
      try {
        const buf = await readFile(resolved);
        if (buf.length > maxBytes) {
          content.push({
            kind: "text",
            text: `[image ${block.path} omitted: ${buf.length} bytes exceeds ${maxBytes} byte limit]`
          });
          continue;
        }
        content.push({ kind: "image", mime, dataBase64: Buffer.from(buf).toString("base64") });
      } catch (err) {
        const reason = err && typeof err.message === "string" ? err.message : String(err);
        content.push({ kind: "text", text: `[image ${block.path} unavailable: ${reason}]` });
      }
    }
    out.push({ ...message, content });
  }
  return out;
}

/**
 * Count of oldest images to retire for a history containing `totalImages`.
 * A batch size of 1 is a strict sliding window (keep exactly the newest
 * `keepRecent`). Larger batches intentionally let the count oscillate between
 * `keepRecent` and `keepRecent + batch - 1`; in exchange, old request blocks
 * are rewritten once per cohort instead of once per newly added image. This
 * pure function is exported for the benchmark tests that compare cache
 * stability and token weight across window shapes.
 */
export function imageRetentionDropCount(
  totalImages,
  keepRecent = IMAGE_KEEP_RECENT,
  retireBatch = IMAGE_RETIRE_BATCH
) {
  if (!Number.isInteger(totalImages) || totalImages <= 0) return 0;
  if (!Number.isInteger(keepRecent)) return 0; // Infinity disables count retirement.
  const keep = Math.max(1, keepRecent);
  const excess = totalImages - keep;
  if (excess <= 0) return 0;
  const batch = Number.isInteger(retireBatch) && retireBatch > 0 ? retireBatch : 1;
  return Math.floor(excess / batch) * batch;
}

function countImageBlocks(messages) {
  let count = 0;
  for (const message of messages) {
    if (message?.role !== "tool") continue;
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isImageFileRef(block) || isInlineImageBlock(block)) count += 1;
      count += mcpImageItems(block).length;
    }
  }
  return count;
}

/**
 * Decide which image blocks (file_ref, inline image, or embedded MCP image)
 * to drop. Count retirement is applied first and is independent of any byte
 * budget; the byte budget then protects request-body size among the images
 * that remain. Returns a Set of image keys ("msgIdx:blockIdx", with
 * ":mcp:contentIdx" appended for MCP items), or null when nothing is dropped.
 */
async function selectDroppedImageBlocks(messages, {
  cwd,
  stat,
  maxTotalBytes,
  keepRecentImages,
  imageRetireBatch
}) {
  const refs = [];
  for (let mi = 0; mi < messages.length; mi += 1) {
    const content = messages[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let bi = 0; bi < content.length; bi += 1) {
      const block = content[bi];
      const countEligible = messages[mi]?.role === "tool";
      if (isImageFileRef(block)) {
        refs.push({ key: `${mi}:${bi}`, path: block.path, countEligible });
      } else if (isInlineImageBlock(block)) {
        // Approximate the raw bytes a base64 payload stands for.
        refs.push({ key: `${mi}:${bi}`, inlineBytes: Math.floor(block.dataBase64.length * 3 / 4), countEligible });
      } else {
        for (const { index, item } of mcpImageItems(block)) {
          refs.push({
            key: `${mi}:${bi}:mcp:${index}`,
            inlineBytes: Math.floor(item.data.length * 3 / 4),
            countEligible
          });
        }
      }
    }
  }
  if (refs.length === 0) return null;

  const dropped = new Set();
  const countableRefs = refs.filter((ref) => ref.countEligible);
  const retiredByCount = imageRetentionDropCount(countableRefs.length, keepRecentImages, imageRetireBatch);
  for (let i = 0; i < retiredByCount; i += 1) dropped.add(countableRefs[i].key);

  if (Number.isFinite(maxTotalBytes) && maxTotalBytes > 0) {
    let total = 0;
    for (let i = refs.length - 1; i >= 0; i -= 1) {
      const ref = refs[i];
      if (dropped.has(ref.key)) continue;
      let size = ref.inlineBytes ?? 0;
      if (ref.path !== undefined) {
        const resolved = path.isAbsolute(ref.path) ? ref.path : path.resolve(cwd, ref.path);
        try { size = (await stat(resolved)).size; } catch { size = 0; }
      }
      // Always keep at least the single newest non-retired image, even if it
      // alone exceeds the budget — dropping the very thing the model just
      // asked to look at is worse than a one-off large request.
      if (total > 0 && total + size > maxTotalBytes) {
        dropped.add(ref.key);
      } else {
        total += size;
      }
    }
  }
  return dropped.size > 0 ? dropped : null;
}

function droppedMcpImageIndexes(blockKey, droppedBlocks) {
  const out = new Set();
  const prefix = `${blockKey}:mcp:`;
  for (const key of droppedBlocks) {
    if (!key.startsWith(prefix)) continue;
    const index = Number.parseInt(key.slice(prefix.length), 10);
    if (Number.isInteger(index)) out.add(index);
  }
  return out;
}

function replaceDroppedMcpImages(block, indexes) {
  const result = block?.result;
  const data = result?.data;
  const response = data?.response;
  const responseContent = response?.content;
  if (!Array.isArray(responseContent)) return block;
  const content = responseContent.map((item, index) => {
    if (!indexes.has(index)) return item;
    return {
      type: "text",
      text: "[earlier image from this MCP tool result omitted to bound multimodal request size]"
    };
  });
  return {
    ...block,
    result: {
      ...result,
      data: {
        ...data,
        response: { ...response, content }
      }
    }
  };
}

/** True for a hydrated inline image block. */
export function isInlineImageBlock(block) {
  return Boolean(block)
    && block.kind === "image"
    && typeof block.dataBase64 === "string"
    && typeof block.mime === "string";
}

/** Build a `data:` URL from a hydrated image block (OpenAI-family adapters). */
export function imageBlockToDataUrl(block) {
  return `data:${block.mime};base64,${block.dataBase64}`;
}
