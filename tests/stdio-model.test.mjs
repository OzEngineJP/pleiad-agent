import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hostProvider } from "../src/adapters/stdio/model.mjs";
import { IMAGE_TOTAL_BYTES } from "../src/execution-limits.mjs";

function completionResponse() {
  return new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 }
  }), { status: 200, headers: { "content-type": "application/json" } });
}

describe("stdio hostProvider", () => {
  it("bounds cumulative image bytes, replacing older images with notes and keeping the newest", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "stdio-image-budget-"));
    try {
      const size = Math.floor(IMAGE_TOTAL_BYTES * 3 / 4);
      await writeFile(path.join(cwd, "old.png"), Buffer.alloc(size, 1));
      await writeFile(path.join(cwd, "new.png"), Buffer.alloc(size, 2));
      const requests = [];
      const provider = hostProvider({
        protocol: "openai",
        model: "fixture",
        vision: true,
        request: async body => {
          requests.push(body);
          return completionResponse();
        }
      });
      await provider({
        cwd,
        stream: false,
        messages: [
          { role: "user", content: [{ kind: "file_ref", path: "old.png", mime: "image/png" }] },
          { role: "user", content: [{ kind: "file_ref", path: "new.png", mime: "image/png" }] }
        ]
      });

      expect(requests).toHaveLength(1);
      const wire = JSON.stringify(requests[0].messages);
      expect(wire).toContain("old.png omitted to bound multimodal request size");
      expect(wire).not.toContain("new.png omitted to bound multimodal request size");
      const imageParts = requests[0].messages.flatMap(message =>
        Array.isArray(message.content) ? message.content.filter(part => part.type === "image_url") : []);
      expect(imageParts).toHaveLength(1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
