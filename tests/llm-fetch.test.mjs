import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import { llmFetch } from "../src/providers/llm-fetch.mjs";

describe("llm-fetch", () => {
  // Importing this module statically imports `undici`. If undici is not an
  // installed dependency the import throws (no fallback by design) — so this
  // test doubling as a presence check is intentional.
  it("loads (undici resolved) and exports a fetch function", () => {
    expect(typeof llmFetch).toBe("function");
  });

  it("reuses a pooled keep-alive connection across sequential requests", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    server.on("connection", () => { connections += 1; });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const url = `http://127.0.0.1:${port}/`;
      const first = await llmFetch(url);
      expect(await first.text()).toBe("ok");
      // undici returns the socket to the pool on a later tick after the body
      // ends; a real agent loop awaits between rounds, so wait one tick here.
      await new Promise((resolve) => setImmediate(resolve));
      const second = await llmFetch(url);
      expect(await second.text()).toBe("ok");
      expect(connections).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
