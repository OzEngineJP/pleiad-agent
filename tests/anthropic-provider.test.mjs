import { describe, expect, it, vi } from "vitest";
import { runAnthropicProvider } from "../src/providers/anthropic.mjs";

describe("runAnthropicProvider", () => {
  it("posts a Messages API request and returns text (non-streaming)", async () => {
    process.env.TEST_ANTHROPIC_KEY = "test-key";
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({
        content: [{ type: "text", text: "hello" }],
        usage: { input_tokens: 4, output_tokens: 2 }
      })
    }));

    const result = await runAnthropicProvider({
      provider: {
        baseUrl: "https://api.anthropic.com",
        apiKeyEnv: "TEST_ANTHROPIC_KEY"
      },
      model: "claude-sonnet-test",
      messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "hi" }
      ],
      tools: [{ type: "function", function: { name: "list_files", description: "list", parameters: { type: "object" } } }],
      fetchImpl,
      stream: false
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/messages",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "x-api-key": "test-key",
          "anthropic-version": "2023-06-01"
        })
      })
    );
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.system).toBe("system prompt");
    // Prompt caching (audit ④): the first user message (here also the last)
    // carries a cache breakpoint, which requires block-shaped content.
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }
    ]);
    expect(body.tools).toEqual([
      { name: "list_files", description: "list", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }
    ]);
    expect(body.stream).toBeUndefined();
    expect(result.message.content).toBe("hello");
    expect(result.toolCalls).toEqual([]);
    expect(result.usage).toEqual({ inputTokens: 4, outputTokens: 2 });
    expect(result).not.toHaveProperty("stdout");
    expect(result).not.toHaveProperty("stderr");
    expect(result).not.toHaveProperty("exitCode");
  });

  it("normalizes tool_use blocks", async () => {
    process.env.TEST_ANTHROPIC_KEY = "test-key";
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({
        content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { filePath: "README.md" } }]
      })
    }));

    const result = await runAnthropicProvider({
      provider: {
        baseUrl: "https://api.anthropic.com",
        apiKeyEnv: "TEST_ANTHROPIC_KEY"
      },
      model: "claude-sonnet-test",
      prompt: "inspect",
      fetchImpl,
      stream: false
    });

    expect(result.toolCalls).toEqual([{
      id: "toolu_1",
      name: "read_file",
      args: { filePath: "README.md" }
    }]);
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

});
