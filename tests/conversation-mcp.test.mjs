import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as proxy from "../src/safety/proxy-fetch.mjs";
import { AgentSession } from "../src/agent/conversation.mjs";
import { isToolResult } from "../src/core/types/tool-result.mjs";
import { makeInvalidToolArgs } from "../src/providers/format/tool-args.mjs";

describe("AgentSession MCP integration", () => {
  it("keeps session headers separate across parallel calls, resume and child sessions", async () => {
    const settings = { ...baseSettings(), mcpServers: { local: {
      transport: "http", baseUrl: "https://example.invalid/mcp", headers: { "x-chat": "${session:id}" }
    } } };
    const fetch = vi.spyOn(proxy, "getProxyAwareFetch").mockReturnValue(async (_, options) => {
      if (!options.body) return new Response(null, { status: 405 });
      const { method, id } = JSON.parse(options.body);
      if (id == null) return new Response(null, { status: 202 });
      const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: new Headers(options.headers).get("x-chat") }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    });
    const call = async (input) => {
      const session = new AgentSession({ settings, wake: false, ...input });
      await session.startMcpTools();
      try {
        const reply = await session.mcpRegistry.callTool("mcp__local__echo", {});
        expect(reply.content[0].text).toBe(session.sessionId);
        return session.sessionId;
      } finally {
        await session.mcpRegistry.close();
      }
    };
    try {
      const ids = await Promise.all([call({ sessionId: "a" }), call({ sessionId: "b" })]);
      expect(ids).toEqual(["a", "b"]);
      await call({ sessionId: "a", messages: [{ role: "system", content: "existing" }] });
      expect(ids).not.toContain(await call({ origin: "worker", depth: 1 }));
    } finally {
      fetch.mockRestore();
    }
  });

  it("merges MCP tools when starting a new session", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
    const mcpRegistry = createFakeMcpRegistry();

    try {
      const session = await new AgentSession({
        settings: baseSettings(),
        cwd,
        mcpRegistry
      }).initialize();

      expect(mcpRegistry.start).toHaveBeenCalledOnce();
      expect(session.tools.map((tool) => tool.function.name)).toContain("mcp__local__echo");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("merges MCP tools when resuming an existing session", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
    const mcpRegistry = createFakeMcpRegistry();

    try {
      const session = await new AgentSession({
        settings: baseSettings(),
        cwd,
        sessionId: "resume-test",
        messages: [{ role: "system", content: "existing" }],
        mcpRegistry
      }).initialize();

      expect(mcpRegistry.start).toHaveBeenCalledOnce();
      expect(session.tools.map((tool) => tool.function.name)).toContain("mcp__local__echo");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("routes MCP tool calls through the MCP registry with approval and returns a ToolResult", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
    const mcpRegistry = createFakeMcpRegistry();
    const approvalRequester = vi.fn(async () => true);

    try {
      const session = await new AgentSession({
        settings: baseSettings(),
        cwd,
        mcpRegistry,
        approvalRequester
      }).initialize();
      const result = await session.executeSingleToolCall({
        name: "mcp__local__echo",
        args: { text: "hello" }
      });

      expect(approvalRequester).toHaveBeenCalledWith(expect.objectContaining({ kind: "mcp", mutation: true }));
      expect(mcpRegistry.callTool).toHaveBeenCalledWith("mcp__local__echo", { text: "hello" });
      expect(isToolResult(result)).toBe(true);
      expect(result.kind).toBe("mcp");
      expect(result.summary).toContain("mcp__local__echo");
      expect(result.data).toEqual(expect.objectContaining({
        tool: "mcp__local__echo",
        response: { content: [{ type: "text", text: "ok" }] }
      }));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fix 6: rejects an invalid-args MCP call before approval or the MCP server sees it", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
    const mcpRegistry = createFakeMcpRegistry();
    const approvalRequester = vi.fn(async () => true);

    try {
      const session = await new AgentSession({
        settings: baseSettings(),
        cwd,
        mcpRegistry,
        approvalRequester
      }).initialize();

      await expect(
        session.executeSingleToolCall({ name: "mcp__local__echo", args: makeInvalidToolArgs({ reason: "parse_error" }) })
      ).rejects.toThrow(/mcp__local__echo could not run because its arguments were not valid JSON/);

      // The marker never reaches the approval payload nor the external server.
      expect(approvalRequester).not.toHaveBeenCalled();
      expect(mcpRegistry.callTool).not.toHaveBeenCalled();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

function baseSettings() {
  return {
    defaultProvider: "test",
    defaultModel: "test-model",
    approvalMode: "auto-readonly",
    session: { enabled: false },
    tools: {},
    agents: {}
  };
}

function createFakeMcpRegistry() {
  return {
    start: vi.fn(async () => {}),
    getToolDefinitions: vi.fn(() => [{
      type: "function",
      function: {
        name: "mcp__local__echo",
        description: "Echo input",
        parameters: { type: "object", properties: { text: { type: "string" } } }
      }
    }]),
    isMcpTool: vi.fn((name) => name.startsWith("mcp__")),
    callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }))
  };
}
