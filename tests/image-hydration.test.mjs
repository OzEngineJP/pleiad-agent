import { describe, expect, it, vi } from "vitest";
import {
  hydrateImageRefs,
  isImageMime,
  inferImageMime,
  isInlineImageBlock,
  imageBlockToDataUrl
} from "../src/providers/image-hydration.mjs";
import { LEDGER } from "../src/execution-limits.mjs";

function fakeReader(map) {
  return async (resolved) => {
    for (const [key, value] of Object.entries(map)) {
      if (resolved === key || resolved.endsWith(key)) return Buffer.from(value);
    }
    const err = new Error(`ENOENT: ${resolved}`);
    err.code = "ENOENT";
    throw err;
  };
}

function fakeStat(map) {
  return async (resolved) => {
    for (const [key, value] of Object.entries(map)) {
      if (resolved === key || resolved.endsWith(key)) return { size: Buffer.from(value).length };
    }
    const err = new Error(`ENOENT: ${resolved}`);
    err.code = "ENOENT";
    throw err;
  };
}

describe("image-hydration", () => {
  it("infers image mime from extension and honors explicit mime", () => {
    expect(inferImageMime("/a/b.png")).toBe("image/png");
    expect(inferImageMime("/a/b.JPG")).toBe("image/jpeg");
    expect(inferImageMime("/a/b.webp")).toBe("image/webp");
    expect(inferImageMime("/a/b.txt")).toBeNull();
    expect(inferImageMime("/a/b.bin", "image/png")).toBe("image/png");
    expect(isImageMime("image/gif")).toBe(true);
    expect(isImageMime("application/pdf")).toBe(false);
  });

  it("returns the same array (no copy) when there is nothing to hydrate", async () => {
    const messages = [{ role: "user", content: [{ kind: "text", text: "hi" }] }];
    const out = await hydrateImageRefs(messages, { readFile: fakeReader({}) });
    expect(out).toBe(messages);
  });

  it("replaces an image file_ref with an inline base64 image block", async () => {
    const messages = [{
      role: "user",
      content: [
        { kind: "text", text: "look" },
        { kind: "file_ref", path: "/ws/shot.png" }
      ]
    }];
    const out = await hydrateImageRefs(messages, { readFile: fakeReader({ "/ws/shot.png": "PNGBYTES" }) });
    expect(out).not.toBe(messages); // copied
    expect(out[0].content[0]).toEqual({ kind: "text", text: "look" });
    const img = out[0].content[1];
    expect(isInlineImageBlock(img)).toBe(true);
    expect(img.mime).toBe("image/png");
    expect(img.dataBase64).toBe(Buffer.from("PNGBYTES").toString("base64"));
    expect(imageBlockToDataUrl(img)).toBe(`data:image/png;base64,${img.dataBase64}`);
  });

  it("leaves non-image file_refs untouched", async () => {
    const messages = [{
      role: "user",
      content: [{ kind: "file_ref", path: "/ws/notes.txt" }]
    }];
    const out = await hydrateImageRefs(messages, { readFile: fakeReader({ "/ws/notes.txt": "x" }) });
    expect(out).toBe(messages);
  });

  it("degrades to a text note when the file cannot be read", async () => {
    const messages = [{
      role: "tool",
      content: [
        { kind: "tool_result", toolCallId: "t1", ok: true, result: { kind: "view_image", summary: "s", data: {} } },
        { kind: "file_ref", path: "/ws/missing.png" }
      ]
    }];
    const out = await hydrateImageRefs(messages, { readFile: fakeReader({}) });
    const note = out[0].content[1];
    expect(note.kind).toBe("text");
    expect(note.text).toContain("missing.png");
    expect(note.text).toContain("unavailable");
  });

  it("degrades to a text note when the image exceeds the byte cap", async () => {
    const messages = [{ role: "user", content: [{ kind: "file_ref", path: "/ws/big.png" }] }];
    const out = await hydrateImageRefs(messages, {
      readFile: fakeReader({ "/ws/big.png": "abcdef" }),
      maxBytes: 3
    });
    const note = out[0].content[0];
    expect(note.kind).toBe("text");
    expect(note.text).toContain("exceeds");
  });

  it("bounds cumulative image bytes: keeps the newest, degrades older to text", async () => {
    const messages = [
      { role: "user", content: [{ kind: "file_ref", path: "/ws/a.png" }] }, // oldest
      { role: "user", content: [{ kind: "file_ref", path: "/ws/b.png" }] },
      { role: "user", content: [{ kind: "file_ref", path: "/ws/c.png" }] } // newest
    ];
    const files = { "/ws/a.png": "AAAA", "/ws/b.png": "BBBB", "/ws/c.png": "CCCC" }; // 4 bytes each
    const out = await hydrateImageRefs(messages, {
      readFile: fakeReader(files),
      stat: fakeStat(files),
      maxTotalBytes: 9 // fits the two newest (8 bytes); the oldest is dropped
    });
    expect(out[0].content[0].kind).toBe("text"); // a.png degraded
    expect(out[0].content[0].text).toContain("a.png");
    expect(out[0].content[0].text).toContain("omitted to bound");
    expect(isInlineImageBlock(out[1].content[0])).toBe(true); // b.png kept
    expect(isInlineImageBlock(out[2].content[0])).toBe(true); // c.png kept
  });

  it("keeps the single newest image even if it alone exceeds the cumulative budget", async () => {
    const messages = [{ role: "user", content: [{ kind: "file_ref", path: "/ws/huge.png" }] }];
    const files = { "/ws/huge.png": "ABCDEFGHIJ" }; // 10 bytes
    const out = await hydrateImageRefs(messages, {
      readFile: fakeReader(files),
      stat: fakeStat(files),
      maxTotalBytes: 3
    });
    expect(isInlineImageBlock(out[0].content[0])).toBe(true);
  });

  it("no cumulative cap by default (unbounded, prior behavior)", async () => {
    const messages = [
      { role: "user", content: [{ kind: "file_ref", path: "/ws/a.png" }] },
      { role: "user", content: [{ kind: "file_ref", path: "/ws/b.png" }] }
    ];
    const files = { "/ws/a.png": "AAAA", "/ws/b.png": "BBBB" };
    const out = await hydrateImageRefs(messages, { readFile: fakeReader(files), stat: fakeStat(files) });
    expect(isInlineImageBlock(out[0].content[0])).toBe(true);
    expect(isInlineImageBlock(out[1].content[0])).toBe(true);
  });

  it("bounds cumulative bytes for already-inline image blocks too", async () => {
    const img = { kind: "image", mime: "image/png", dataBase64: "AAAAAAAA" }; // ≈6 raw bytes
    const messages = [
      { role: "user", content: [img] }, // oldest
      { role: "user", content: [img] },
      { role: "user", content: [img] } // newest
    ];
    const out = await hydrateImageRefs(messages, { maxTotalBytes: 13 }); // fits the two newest
    expect(out[0].content[0]).toEqual({ kind: "text", text: "[earlier image omitted to bound multimodal request size]" });
    expect(isInlineImageBlock(out[1].content[0])).toBe(true);
    expect(isInlineImageBlock(out[2].content[0])).toBe(true);
  });

  it("counts file_refs and inline images against the same cumulative budget", async () => {
    const messages = [
      { role: "tool", content: [{ kind: "file_ref", path: "/ws/old.png" }] }, // 6 bytes
      { role: "user", content: [{ kind: "image", mime: "image/png", dataBase64: "AAAAAAAA" }] } // ≈6 bytes, newest
    ];
    const files = { "/ws/old.png": "OLDIMG" };
    const out = await hydrateImageRefs(messages, {
      readFile: fakeReader(files),
      stat: fakeStat(files),
      maxTotalBytes: 8
    });
    expect(out[0].content[0].kind).toBe("text");
    expect(out[0].content[0].text).toContain("/ws/old.png");
    expect(out[0].content[0].text).toContain("view_image");
    expect(isInlineImageBlock(out[1].content[0])).toBe(true);
  });
});

describe("image limits ledger", () => {
  it("records each image limit with the reason it exists", () => {
    for (const name of ["IMAGE_MAX_BYTES", "IMAGE_TOTAL_BYTES", "CODEX_IMAGE_TOTAL_BYTES"]) {
      const entry = LEDGER[name];
      expect(entry).toBeTruthy();
      expect(entry.value).toBeGreaterThan(0);
      expect(entry.protects.length).toBeGreaterThan(0);
      expect(typeof entry.shown).toBe("boolean");
      expect(typeof entry.lastResort).toBe("boolean");
    }
  });
});

describe("runProvider: image budget applies to every vision provider", () => {
  it("drops old images for openai-compatible using settings.attachments.maxTotalImageBytes", async () => {
    vi.resetModules();
    const seen = { messages: null };
    vi.doMock("../src/providers/openai-compatible.mjs", () => ({
      runOpenAiCompatibleProvider: vi.fn(async ({ messages }) => {
        seen.messages = messages;
        return { message: { role: "assistant", content: [{ kind: "text", text: "ok" }] }, toolCalls: [], usage: {} };
      })
    }));
    const { runProvider } = await import("../src/providers/index.mjs");
    const settings = {
      defaultProvider: "fireworks",
      providers: {
        fireworks: {
          type: "openai-compatible",
          apiKeyEnv: "TEST_FIREWORKS_KEY",
          baseUrl: "https://api.example.com/v1",
          defaultModel: "m",
          supportsVision: true
        }
      },
      attachments: { maxTotalImageBytes: 13 }
    };
    const img = { kind: "image", mime: "image/png", dataBase64: "AAAAAAAA" }; // ≈6 raw bytes
    const messages = [
      { role: "user", content: [img] },
      { role: "user", content: [img] },
      { role: "user", content: [img] }
    ];
    await runProvider({ settings, messages, tools: [], stream: false });
    expect(seen.messages[0].content[0].kind).toBe("text");
    expect(isInlineImageBlock(seen.messages[1].content[0])).toBe(true);
    expect(isInlineImageBlock(seen.messages[2].content[0])).toBe(true);
    vi.doUnmock("../src/providers/openai-compatible.mjs");
    vi.resetModules();
  });
});

// attachment_ref hydration: bytes come from the dashboard over HTTP — the
// single attachment transport. No shared-volume path is ever consulted.
