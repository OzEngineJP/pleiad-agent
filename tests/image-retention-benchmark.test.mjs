import { describe, expect, it } from "vitest";
import {
  hydrateImageRefs,
  imageRetentionDropCount,
  isInlineImageBlock
} from "../src/providers/image-hydration.mjs";
import {
  IMAGE_KEEP_RECENT,
  IMAGE_RETIRE_BATCH,
  IMAGE_TOTAL_BYTES
} from "../src/execution-limits.mjs";
import { mcpResultImages } from "../src/providers/format/mcp-result.mjs";
import { condenseStaleToolResults } from "../src/providers/stale-tool-results.mjs";

// Shape modeled on the measured PC-operation failure: 105 tool calls with 60
// accumulated screenshots. 68 KiB per screenshot puts all 60 just inside the
// existing 4 MiB byte budget, reproducing why byte-only accounting dropped
// nothing even though every image costs model tokens.
const TOOL_CALLS = 105;
const SCREENSHOT_BYTES = 68 * 1024;
const EXPECTED_SCREENSHOTS = 60;
// Anthropic's approximate vision cost for the observed 1385x866 screenshots:
// width * height / 750 ≈ 1.6k tokens. The exact provider accounting varies;
// this fixed estimate is only for comparing request shapes.
const ESTIMATED_TOKENS_PER_IMAGE = 1600;
const SCREENSHOT_BASE64 = Buffer.alloc(SCREENSHOT_BYTES, 65).toString("base64");

function screenshotIndexForTool(toolIndex) {
  // Four screenshots in every seven tools: exactly 60 across 105 calls, spread
  // through the session instead of clustered at the end.
  return toolIndex % 7 <= 3;
}

function buildToolMessage(toolIndex, screenshotNumber) {
  const text = screenshotNumber != null
    ? `screenshot ${screenshotNumber} captured`
    : `shell output ${toolIndex}\n${"x".repeat(500)}`;
  const responseContent = [{ type: "text", text }];
  if (screenshotNumber != null) {
    // The observed session carried screenshots as MCP image content, not as
    // file_ref blocks. Keep the real base64 size so the byte budget alone is
    // again just large enough to fit all 60 images.
    responseContent.push({ type: "image", mimeType: "image/jpeg", data: SCREENSHOT_BASE64 });
  }
  return {
    role: "tool",
    content: [{
      kind: "tool_result",
      toolCallId: `tool-${toolIndex}`,
      ok: true,
      result: {
        kind: "mcp",
        summary: `mcp__computer__${screenshotNumber != null ? "screenshot" : "shell"} ok`,
        data: {
          tool: `mcp__computer__${screenshotNumber != null ? "screenshot" : "shell"}`,
          response: { content: responseContent }
        }
      }
    }]
  };
}

function measureMessage(message) {
  let images = 0;
  let textChars = 0;
  if (!Array.isArray(message.content)) return { images, textChars };
  images += mcpResultImages(message).length;
  for (const block of message.content) {
    if (isInlineImageBlock(block)) images += 1;
    if (block?.kind === "text" && typeof block.text === "string") textChars += block.text.length;
    if (block?.kind === "tool_result" && block.result?.kind === "mcp") {
      textChars += block.result.summary?.length ?? 0;
      const responseContent = block.result.data?.response?.content;
      if (!Array.isArray(responseContent)) continue;
      for (const item of responseContent) {
        if (item?.type === "text" && typeof item.text === "string") textChars += item.text.length;
      }
    }
  }
  return { images, textChars };
}

function estimateMessageTokens(message) {
  const measured = measureMessage(message);
  return Math.ceil(measured.textChars / 4) + measured.images * ESTIMATED_TOKENS_PER_IMAGE;
}

function measureHydrated(messages) {
  let images = 0;
  let textChars = 0;
  for (const message of messages) {
    const measured = measureMessage(message);
    images += measured.images;
    textChars += measured.textChars;
  }
  return {
    images,
    estimatedTokens: Math.ceil(textChars / 4) + images * ESTIMATED_TOKENS_PER_IMAGE
  };
}

function estimatePrefixTokens(messages, endExclusive) {
  let total = 0;
  for (let i = 0; i < endExclusive; i += 1) total += estimateMessageTokens(messages[i]);
  return total;
}

function firstChangedMessageIndex(before, after) {
  const length = Math.min(before.length, after.length);
  for (let i = 0; i < length; i += 1) {
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) return i;
  }
  return -1;
}

async function measureSession(options) {
  const history = [{ role: "user", content: [{ kind: "text", text: "operate Paint" }] }];
  let screenshots = 0;
  let previous = null;
  const metrics = {
    rounds: 0,
    maxImages: 0,
    maxEstimatedTokens: 0,
    mutationRounds: 0,
    mutationRatios: [],
    cachePreservedRatios: [],
    estimatedTokenTotal: 0,
    reprocessedEstimatedTokens: 0
  };

  for (let toolIndex = 1; toolIndex <= TOOL_CALLS; toolIndex += 1) {
    if (screenshotIndexForTool(toolIndex)) screenshots += 1;
    history.push(buildToolMessage(toolIndex, screenshotIndexForTool(toolIndex) ? screenshots : null));
    const hydrated = await hydrateImageRefs(history, {
      maxTotalBytes: IMAGE_TOTAL_BYTES,
      ...options
    });
    const round = measureHydrated(hydrated);
    metrics.rounds += 1;
    metrics.maxImages = Math.max(metrics.maxImages, round.images);
    metrics.maxEstimatedTokens = Math.max(metrics.maxEstimatedTokens, round.estimatedTokens);
    metrics.estimatedTokenTotal += round.estimatedTokens;
    if (previous) {
      const changed = firstChangedMessageIndex(previous, hydrated);
      if (changed !== -1) {
        metrics.mutationRounds += 1;
        metrics.mutationRatios.push(changed / previous.length);
        const previousTokens = measureHydrated(previous).estimatedTokens;
        const preservedRatio = estimatePrefixTokens(previous, changed) / previousTokens;
        metrics.cachePreservedRatios.push(preservedRatio);
        metrics.reprocessedEstimatedTokens += (1 - preservedRatio) * previousTokens;
      } else {
        metrics.cachePreservedRatios.push(1);
      }
    }
    previous = hydrated;
    history.push({ role: "assistant", content: [{ kind: "text", text: "next action" }] });
  }

  expect(screenshots).toBe(EXPECTED_SCREENSHOTS);
  metrics.cachePreservedRatio = metrics.cachePreservedRatios.reduce((sum, ratio) => sum + ratio, 0)
    / metrics.cachePreservedRatios.length;
  return metrics;
}

describe("image retention count shape", () => {
  it("retires in quantized cohorts instead of moving the boundary every image", () => {
    expect(imageRetentionDropCount(6, 3, 4)).toBe(0);
    expect(imageRetentionDropCount(7, 3, 4)).toBe(4);
    expect(imageRetentionDropCount(10, 3, 4)).toBe(4);
    expect(imageRetentionDropCount(11, 3, 4)).toBe(8);
    expect(imageRetentionDropCount(10, 3, 1)).toBe(7);
    expect(imageRetentionDropCount(10, Number.POSITIVE_INFINITY, 4)).toBe(0);
  });

  it("keeps all images until the first full cohort has aged out, then keeps the newest few", async () => {
    const files = {
      "/ws/a.png": "a",
      "/ws/b.png": "b",
      "/ws/c.png": "c",
      "/ws/d.png": "d",
      "/ws/e.png": "e",
      "/ws/f.png": "f",
      "/ws/g.png": "g"
    };
    const reader = async (resolved) => Buffer.from(files[resolved] ?? "x");
    const stat = async () => ({ size: 1 });
    const make = (count) => Array.from({ length: count }, (_, i) => ({
      role: "tool",
      content: [{ kind: "file_ref", path: `/ws/${"abcdefg"[i]}.png` }]
    }));

    const six = await hydrateImageRefs(make(6), { readFile: reader, stat });
    expect(six.every((message) => isInlineImageBlock(message.content[0]))).toBe(true);

    const seven = await hydrateImageRefs(make(7), { readFile: reader, stat });
    expect(seven.slice(0, 4).every((message) => message.content[0].kind === "text")).toBe(true);
    expect(seven.slice(4).every((message) => isInlineImageBlock(message.content[0]))).toBe(true);
    expect(seven[0].content[0].text).toContain("view_image");
  });
});

describe("image retention in the provider pipeline", () => {
  it("keeps the newest few screenshots even after unrelated tools pass the stale-result boundary", async () => {
    const history = [];
    for (let shot = 1; shot <= 7; shot += 1) history.push(buildToolMessage(shot, shot));
    for (let tool = 8; tool <= 20; tool += 1) history.push(buildToolMessage(tool, null));

    const condensed = condenseStaleToolResults(history, {
      enabled: true,
      keepRecent: 10,
      maxChars: 1000,
      headChars: 30,
      tailChars: 10
    });
    const hydrated = await hydrateImageRefs(condensed);
    const visible = hydrated.reduce((count, message) => count + mcpResultImages(message).length, 0);

    expect(visible).toBe(IMAGE_KEEP_RECENT);
    for (const message of hydrated.slice(0, 4)) expect(mcpResultImages(message)).toHaveLength(0);
    for (const message of hydrated.slice(4, 7)) expect(mcpResultImages(message)).toHaveLength(1);
  });
});

describe("105-tool / 60-screenshot synthetic benchmark", () => {
  it("bounds per-round image token weight and rewrites old cache prefixes far less often", async () => {
    const legacy = await measureSession({
      keepRecentImages: Number.POSITIVE_INFINITY,
      imageRetireBatch: 1
    });
    const strict = await measureSession({
      keepRecentImages: IMAGE_KEEP_RECENT,
      imageRetireBatch: 1
    });
    const batched = await measureSession({
      keepRecentImages: IMAGE_KEEP_RECENT,
      imageRetireBatch: IMAGE_RETIRE_BATCH
    });
    const widerBatch = await measureSession({
      keepRecentImages: IMAGE_KEEP_RECENT,
      imageRetireBatch: 8
    });

    // Byte-only behavior reproduces the incident: all 60 screenshots fit inside
    // IMAGE_TOTAL_BYTES, so the final rounds carry every accumulated image.
    expect(legacy.maxImages).toBe(EXPECTED_SCREENSHOTS);
    expect(strict.maxImages).toBe(IMAGE_KEEP_RECENT);
    expect(batched.maxImages).toBeLessThanOrEqual(IMAGE_KEEP_RECENT + IMAGE_RETIRE_BATCH - 1);

    // The token reduction is large even after including all ordinary tool text.
    expect(batched.maxEstimatedTokens).toBeLessThan(legacy.maxEstimatedTokens * 0.35);

    // A strict sliding window rewrites one old image block for nearly every new
    // screenshot. The quantized cohort does so once per four-image cohort.
    expect(strict.mutationRounds).toBeGreaterThanOrEqual(50);
    expect(batched.mutationRounds).toBeLessThanOrEqual(15);
    expect(batched.mutationRounds).toBeLessThan(strict.mutationRounds / 3);

    // Once the session is long, cohort retirement happens in the recent tail.
    // More importantly, most rounds have no old-block rewrite at all: the mean
    // preserved prefix is higher than with a strict per-image sliding window.
    const lateRatios = batched.mutationRatios.slice(Math.floor(batched.mutationRatios.length / 2));
    for (const ratio of lateRatios) expect(ratio).toBeGreaterThan(0.8);
    expect(batched.cachePreservedRatio).toBeGreaterThan(0.85);
    expect(batched.cachePreservedRatio).toBeGreaterThan(strict.cachePreservedRatio + 0.15);
    expect(batched.reprocessedEstimatedTokens).toBeLessThan(strict.reprocessedEstimatedTokens * 0.5);

    // Batch 8 is the diminishing-returns comparison used to choose batch 4:
    // it raises the maximum image count substantially while recovering only a
    // small additional fraction of repeated prefix computation.
    expect(widerBatch.maxImages).toBe(IMAGE_KEEP_RECENT + 8 - 1);
    expect(batched.reprocessedEstimatedTokens).toBeLessThan(widerBatch.reprocessedEstimatedTokens * 1.25);
    expect(batched.maxEstimatedTokens).toBeLessThan(widerBatch.maxEstimatedTokens * 0.8);
  });
});
