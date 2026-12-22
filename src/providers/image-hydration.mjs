/** Resolve local file references to inline images for model requests. */
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import path from "node:path";
import {
  IMAGE_CACHED_MAX_COUNT,
  IMAGE_KEEP_RECENT,
  IMAGE_MANY_COUNT,
  IMAGE_MANY_MAX_EDGE,
  IMAGE_MAX_BYTES,
  IMAGE_RETIRE_BATCH
} from "../execution-limits.mjs";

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
 * With `keepSentImages` (connections that reuse a cached prefix) neither rule
 * above applies: what was sent stays until the request would break a provider
 * limit, and then half of the images go at once (see `retireAtLimits`).
 *
 * @param {Array<object>} messages
 * @param {{
 *   cwd?: string,
 *   readFile?: typeof fsReadFile,
 *   stat?: typeof fsStat,
 *   maxBytes?: number,
 *   maxTotalBytes?: number,
 *   keepRecentImages?: number,
 *   imageRetireBatch?: number,
 *   keepSentImages?: boolean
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
  imageRetireBatch = IMAGE_RETIRE_BATCH,
  keepSentImages = false
} = {}) {
  if (!Array.isArray(messages)) return messages;
  const hasRefs = messages.some(messageHasImageRef);
  const hasBudget = Number.isFinite(maxTotalBytes) && maxTotalBytes > 0;
  const hasInline = messages.some(messageHasInlineImage);
  const hasMcpImages = messages.some(messageHasMcpImage);
  const countWillDrop = !keepSentImages
    && imageRetentionDropCount(countImageBlocks(messages), keepRecentImages, imageRetireBatch) > 0;
  const hasBudgetedStoredImages = (hasBudget || keepSentImages) && (hasInline || hasMcpImages);
  // Fast path: nothing to hydrate or drop, return the original array unchanged.
  if (!hasRefs && !hasBudgetedStoredImages && !countWillDrop) return messages;

  // Decide up front which images to keep. Both rules are deterministic from the
  // message order (sizes of file_refs come from a cheap stat).
  // Keys are "msgIdx:blockIdx".
  const droppedBlocks = keepSentImages
    ? await retireAtLimits(imageRefs(messages), { cwd, readFile, stat, maxBytes, maxTotalBytes })
    : await selectDroppedImageBlocks(messages, {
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
/**
 * Every image in send order. `round` counts the answers before it: images with
 * the same number are first sent in the same request.
 */
function imageRefs(messages) {
  const refs = [];
  let round = 0;
  for (let mi = 0; mi < messages.length; mi += 1) {
    if (messages[mi]?.role === "assistant") round += 1;
    const content = messages[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let bi = 0; bi < content.length; bi += 1) {
      const block = content[bi];
      const countEligible = messages[mi]?.role === "tool";
      if (isImageFileRef(block)) {
        refs.push({ key: `${mi}:${bi}`, path: block.path, countEligible, round });
      } else if (isInlineImageBlock(block)) {
        // Approximate the raw bytes a base64 payload stands for.
        const data = block.dataBase64;
        refs.push({ key: `${mi}:${bi}`, data, inlineBytes: Math.floor(data.length * 3 / 4), countEligible, round });
      } else {
        for (const { index, item } of mcpImageItems(block)) {
          refs.push({
            key: `${mi}:${bi}:mcp:${index}`,
            data: item.data,
            inlineBytes: Math.floor(item.data.length * 3 / 4),
            countEligible,
            round
          });
        }
      }
    }
  }
  return refs;
}

/**
 * Retire images only when a request would break a provider limit, and then
 * down to half of it, so the next rewrite is far away. The history is replayed
 * in the order it was first sent, so a later request repeats the earlier
 * decisions byte for byte. The newest round's images go only when they do not
 * fit by themselves: the model has not seen them yet.
 */
async function retireAtLimits(refs, { cwd, readFile, stat, maxBytes, maxTotalBytes }) {
  if (refs.length === 0) return null;
  const budget = Number.isFinite(maxTotalBytes) && maxTotalBytes > 0 ? maxTotalBytes : Infinity;
  const resolve = (file) => path.isAbsolute(file) ? file : path.resolve(cwd, file);
  const sizeOf = async (ref) => {
    if (ref.path === undefined) return ref.inlineBytes;
    try { return (await stat(resolve(ref.path))).size; } catch { return 0; }
  };
  const isLarge = async (ref) => {
    try {
      // The header is near the start; a JPEG with a big EXIF block needs more.
      let size = ref.data === undefined
        ? imageSize(await readFile(resolve(ref.path)))
        : imageSize(Buffer.from(ref.data.slice(0, 256 * 1024), "base64"));
      if (!size && ref.data !== undefined) size = imageSize(Buffer.from(ref.data, "base64"));
      return Boolean(size) && Math.max(size.width, size.height) > IMAGE_MANY_MAX_EDGE;
    } catch {
      return false;
    }
  };

  const dropped = new Set();
  const kept = [];
  let bytes = 0;
  let maxCount = IMAGE_CACHED_MAX_COUNT;
  const retire = () => {
    const ref = kept.shift();
    bytes -= ref.bytes;
    dropped.add(ref.key);
  };
  for (let start = 0, end = 0; start < refs.length; start = end) {
    let older = kept.length;
    for (; end < refs.length && refs[end].round === refs[start].round; end += 1) {
      const ref = refs[end];
      let size = await sizeOf(ref);
      // A file over the per-image cap is sent as a note, not as an image.
      if (ref.path !== undefined && size > maxBytes) size = 0;
      // Only matters once there are more images than IMAGE_MANY_COUNT.
      if (refs.length > IMAGE_MANY_COUNT && maxCount > IMAGE_MANY_COUNT && await isLarge(ref)) {
        maxCount = IMAGE_MANY_COUNT;
      }
      kept.push({ key: ref.key, bytes: size });
      bytes += size;
    }
    if (kept.length <= maxCount && bytes <= budget) continue;
    for (; older > 0 && (kept.length > maxCount / 2 || bytes > budget / 2); older -= 1) retire();
    while (kept.length > 1 && (kept.length > maxCount || bytes > budget)) retire();
  }
  return dropped.size > 0 ? dropped : null;
}

/** Pixel size from the header of a PNG, JPEG, GIF or WebP, else null. */
export function imageSize(buffer) {
  if (buffer.length < 30) return null;
  if (buffer.readUInt32BE(0) === 0x89504e47) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (buffer.toString("latin1", 0, 3) === "GIF") return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    const chunk = buffer.toString("latin1", 12, 16);
    if (chunk === "VP8X") return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    if (chunk === "VP8L") {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < buffer.length;) {
    if (buffer[i] !== 0xff) return null;
    const marker = buffer[i + 1];
    // Start of frame, except the table markers that share the range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
    }
    i += marker === 0xff ? 1 : 2 + buffer.readUInt16BE(i + 2);
  }
  return null;
}

async function selectDroppedImageBlocks(messages, {
  cwd,
  stat,
  maxTotalBytes,
  keepRecentImages,
  imageRetireBatch
}) {
  const refs = imageRefs(messages);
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
