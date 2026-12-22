import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { patchTargets } from "../../tools/filesystem.mjs";
import { McpToolRegistry } from "../../mcp/registry.mjs";

export const READ_TOOLS = ["list_files", "read_file", "search_files", "view_image"];
const FILE_TOOLS = ["write_file", "apply_patch", "Edit"];
export const HOST_TOOLS = [...READ_TOOLS, ...FILE_TOOLS, "request_user_action"];
export const MODES = new Set(["readonly", "plan", "default", "auto", "acceptEdits", "bypass"]);
export const readOnly = mode => mode === "readonly" || mode === "plan";

export async function validateWrite(tool, args, cwd = process.cwd()) {
  const paths = tool === "apply_patch" ? patchTargets(args.patch) : [args.filePath];
  let realCwd;
  for (const file of paths) {
    if (typeof file !== "string" || !file || file.includes("\0")) throw new Error("Invalid workspace path");
    const relative = path.relative(cwd, path.resolve(cwd, file));
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
      throw new Error("Write outside workspace");
    }
    const segments = relative.split(path.sep);
    if (process.platform === "win32" && segments.some(segment =>
      /[:. ]$|:|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment))) {
      throw new Error("Invalid Windows workspace path");
    }
    let target = cwd;
    for (const [index, segment] of segments.entries()) {
      target = path.join(target, segment);
      const stat = await lstat(target).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!stat) break;
      const isFile = index === segments.length - 1;
      // The workspace itself can be a junction, symlink, or Windows short name.
      realCwd ??= await realpath(cwd);
      const actual = path.relative(realCwd, await realpath(target));
      if (stat.isSymbolicLink() || path.isAbsolute(actual) || actual === ".." || actual.startsWith(".." + path.sep) ||
          (isFile ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
        throw new Error("Write through a linked or special path");
      }
    }
  }
}

export function hostMcpServers(entries = {}) {
  if (!entries || typeof entries !== "object" || Array.isArray(entries) || Object.keys(entries).length > 16) {
    throw new Error("Invalid host MCP servers");
  }
  return Object.fromEntries(Object.entries(entries).map(([name, entry]) => {
    const url = new URL(entry.url);
    const authorization = entry.headers?.Authorization ?? entry.headers?.authorization;
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(name) || name.includes("__") ||
        url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.hash || !/^Bearer \S+$/.test(authorization ?? "")) {
      throw new Error("Invalid authenticated loopback MCP server");
    }
    return [name, { transport: "http", baseUrl: url.href, headers: { Authorization: authorization }, timeoutMs: 610_000 }];
  }));
}

export function hostRegistry(servers, addTool, turnSignal, sessionId) {
  const registry = new McpToolRegistry({
    sessionId,
    settings: { mcpServers: servers },
    fetchImpl(url, options) {
      const signals = [options?.signal, turnSignal(), AbortSignal.timeout(610_000)].filter(Boolean);
      return fetch(url, { ...options, redirect: "error", signal: AbortSignal.any(signals) });
    }
  });
  // Open the protocol before discovery so the host can bind its authenticated
  // endpoints to the session ID. AgentSession re-reads definitions per turn.
  let started = false;
  return {
    start() {},
    async discover() {
      if (started) return;
      started = true;
      await registry.start();
      for (const def of registry.getToolDefinitions()) addTool(def.function.name);
    },
    getToolDefinitions: () => registry.getToolDefinitions(),
    isMcpTool: name => registry.isMcpTool(name),
    callTool: (name, args) => registry.callTool(name, args),
    close: () => registry.close()
  };
}

export const fileTool = name => FILE_TOOLS.includes(name);
