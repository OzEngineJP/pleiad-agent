import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readFrames, writeFrame } from "../src/adapters/stdio/frames.mjs";
import { forkHistory, readHistory, readPendingDecision, rewindHistory } from "../src/adapters/stdio/history.mjs";
import { startScriptedModel } from "../src/adapters/stdio/fixtures/model.mjs";
import { validateWrite } from "../src/adapters/stdio/tools.mjs";

import { toAnthropicMessages } from "../src/providers/format/anthropic.mjs";
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
let model, homeDir, cwd;
let children;

beforeEach(async () => {
  children = new Set();
  homeDir = await mkdtemp(path.join(os.tmpdir(), "stdio-test-"));
  cwd = path.join(homeDir, "日本語 の作業場所");
  await mkdir(cwd);
  await writeFile(path.join(cwd, "添付 ファイル.txt"), "添付の内容");
  model = await startScriptedModel();
});

afterEach(async () => {
  await model.close();
  await Promise.all([...children].map(async ({ child, closed }) => {
    child.kill();
    await closed;
  }));
  await rm(homeDir, { recursive: true, force: true });
});

function connect(workspace = cwd) {
  const child = spawn(process.execPath, [cli, "stdio"], {
    cwd: workspace, env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }, stdio: ["pipe", "pipe", "pipe"]
  });
  // Resolve on "exit", not "close". A test stops reading frames once it has what
  // it asserts on, and a frame left unread in the paused stdout buffer keeps the
  // stream from ending, so "close" never fires (resume() does not help while the
  // frame reader holds a "readable" listener). Nothing reads the pipes after the
  // process is gone, so drop them.
  const closed = once(child, "exit").then(result => {
    child.stdout.destroy();
    child.stderr.destroy();
    return result;
  });
  const client = { child, closed };
  children.add(client);
  const read = readFrames(child.stdout);
  const send = frame => writeFrame(child.stdin, frame);
  const events = [];
  async function until(type, predicate = () => true) {
    for (;;) {
      const { value: frame, done } = await read.next();
      if (done) throw new Error("Unexpected EOF waiting for " + type);
      if (frame.type === "event") events.push(frame.event);
      if (frame.type === "model.request" && type !== "unrelayedModelRequest") {
        void (async () => {
          const response = await fetch(model.baseUrl + "/chat/completions", {
            method: "POST", body: JSON.stringify(frame.body)
          });
          await send({ type: "model.headers", id: frame.id, status: response.status, headers: { "content-type": "text/event-stream" } });
          for await (const chunk of response.body) {
            await send({ type: "model.chunk", id: frame.id, data: Buffer.from(chunk).toString("base64") });
          }
          await send({ type: "model.end", id: frame.id });
        })().catch(() => {});
      }
      if ((frame.type === type || (type === "unrelayedModelRequest" && frame.type === "model.request")) && predicate(frame)) return frame;
      if (frame.type === "error" || frame.type === "fatal") throw new Error(frame.code);
    }
  }
  async function open(sessionId, options = {}) {
    expect(await until("hello")).toMatchObject({ version: 1 });
    await send({ type: "open", id: "open", version: 1, protocol: "openai", model: "fixture",
      ...(sessionId ? { resume: true, sessionId } : {}), ...options });
    return (await until("opened")).sessionId;
  }
  return { ...client, until, open, send, events };
}

test("checks writes relative to the real workspace when its path is a link", async () => {
  const workspace = path.join(homeDir, "workspace-link");
  const outside = path.join(homeDir, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "existing.txt"), "outside");
  await symlink(cwd, workspace, "junction");
  await symlink(outside, path.join(cwd, "outside-link"), "junction");

  await expect(validateWrite("write_file", { filePath: "添付 ファイル.txt" }, workspace)).resolves.toBeUndefined();
  await expect(validateWrite("write_file", { filePath: "missing.txt" }, workspace)).resolves.toBeUndefined();
  await expect(validateWrite("write_file", { filePath: "new/missing.txt" }, workspace)).resolves.toBeUndefined();
  await expect(validateWrite("write_file", { filePath: "../outside/existing.txt" }, workspace)).rejects.toThrow("Write outside workspace");
  for (const filePath of ["outside-link/existing.txt", "outside-link/new.txt"]) {
    await expect(validateWrite("write_file", { filePath }, workspace)).rejects.toThrow("Write through a linked or special path");
  }
});

test("runs an isolated completion and discards a response that arrives after stop", async () => {
  const client = connect();
  await client.until("hello");
  const complete = { type: "complete", protocol: "openai", model: "fixture" };
  await client.send({ ...complete, id: "stopped-title", prompt: "first title" });
  const late = await client.until("unrelayedModelRequest");
  await client.send({ type: "interrupt", id: "stop-title", turnId: "stopped-title" });
  expect(await client.until("finished")).toMatchObject({ turnId: "stopped-title", outcome: "aborted" });
  await client.send({ type: "model.error", id: late.id });
  await client.send({ ...complete, id: "title", prompt: "second title" });
  expect(await client.until("completion")).toMatchObject({ id: "title", text: "Echo: second title" });
  expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  expect(model.calls[0]).not.toHaveProperty("tools");
  expect(client.events).toEqual([]);
});

test("recovers a background job after a forced exit and replays its wake with a stable cursor", async () => {
  const client = connect();
  const sessionId = await client.open();
  const jobId = "job:child";
  await client.send({ type: "job.start", id: "start", jobId, prompt: "background report" });
  await client.until("unrelayedModelRequest");
  client.child.kill();
  await client.closed;

  const resumed = connect();
  await resumed.open(sessionId);
  await resumed.send({ type: "job.status", id: "status", jobId });
  expect(await resumed.until("job.status")).toMatchObject({ jobId, recoverable: true });
  await resumed.send({ type: "job.start", id: "retry", jobId });
  expect(await resumed.until("job.settled")).toMatchObject({ id: jobId, status: "completed", text: "Echo: background report" });
  await resumed.send({ type: "job.start", id: "repeat", jobId });
  await resumed.until("accepted", frame => frame.id === "repeat");
  expect(model.calls).toHaveLength(1);

  const wake = { type: "wake", id: "wake-child", items: [{ jobId, status: "completed", summary: "background report" }] };
  await resumed.send(wake);
  expect(await resumed.until("finished")).toMatchObject({ outcome: "ok" });
  await resumed.send(wake);
  expect(await resumed.until("finished")).toMatchObject({ outcome: "duplicate" });
  await resumed.send({ type: "events.replay", id: "replay", after: 0, limit: 1 });
  const first = await resumed.until("replay.event");
  expect(first.sequence).toBe(1);
  expect(await resumed.until("replay.end")).toMatchObject({ cursor: 1, more: true });
  resumed.child.stdin.end();
  await resumed.closed;

  const keeper = connect();
  await keeper.open(sessionId);
  await keeper.send({ type: "events.replay", id: "replay", after: 0, limit: 1 });
  expect(await keeper.until("replay.event")).toEqual(first);
  await keeper.send({ type: "events.replay", id: "resume", after: 1 });
  expect(await keeper.until("replay.event", frame => frame.id === "resume")).toMatchObject({ sequence: 2 });
  expect(await keeper.until("replay.event", frame => frame.event.type === "user.prompt.submitted"))
    .toMatchObject({ event: { wake: true, clientMessageId: "wake-child" } });
});

test("stops a background job once and ignores a late model result", async () => {
  const client = connect();
  await client.open();
  const jobId = "job:stop";
  await client.send({ type: "job.start", id: "start", jobId, prompt: "discard me" });
  const late = await client.until("unrelayedModelRequest");
  await client.send({ type: "job.stop", id: "stop", jobId });
  expect(await client.until("job.settled")).toMatchObject({ id: jobId, status: "stopped" });
  await client.send({ type: "job.stop", id: "again", jobId });
  await client.send({ type: "model.error", id: late.id });
  await client.send({ type: "turn", id: "next", prompt: "next turn only" });
  expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  expect(JSON.stringify(model.calls)).not.toContain("discard me");
});

test("retains transcript and stable IDs through compaction, branching and rewind", async () => {
  const client = connect();
  const sessionId = await client.open();
  for (let index = 0; index < 7; index++) {
    await client.send({ type: "turn", id: "msg-" + index, prompt: index ? "message " + index : "[fixture:read]",
      ...(index ? {} : { attachments: [{ path: "添付 ファイル.txt" }] }) });
    expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  }
  const options = { homeDir, sessionId };
  const original = (await readHistory(options)).messages;
  expect(original[0].content[0].text).toContain("添付 ファイル.txt");
  expect(original.some(message => message.role === "tool" && message.id && message.createdAt)).toBe(true);
  expect((await readHistory({ ...options, after: "host:msg-0", before: "host:msg-3", limit: 2 })).messages)
    .toEqual(original.slice(1, 3));

  await client.send({ type: "compact", id: "cancelled-compact" });
  await client.until("unrelayedModelRequest");
  await client.send({ type: "interrupt", id: "stop-compact", turnId: "cancelled-compact" });
  expect(await client.until("finished")).toMatchObject({ outcome: "aborted" });
  const intact = (await readHistory({ ...options, scope: "context" })).messages;
  expect(intact.some(message => message.compacted)).toBe(false);

  await client.send({ type: "compact", id: "compact" });
  const { id } = await client.until("unrelayedModelRequest");
  const body = JSON.stringify({
    choices: [{ message: { role: "assistant", content: "summary" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 30, completion_tokens: 5, cost: 0.01 }
  });
  await client.send({ type: "model.headers", id, status: 200, headers: { "content-type": "application/json" } });
  await client.send({ type: "model.chunk", id, data: Buffer.from(body).toString("base64") });
  await client.send({ type: "model.end", id });
  expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  expect(client.events.filter(event => event.source === "compact")).toMatchObject([{
    type: "usage.recorded", sessionId, inputTokens: 30, outputTokens: 5, costUsd: 0.01
  }]);
  expect(client.events).toContainEqual(expect.objectContaining({ type: "compact.applied", summary: expect.any(String) }));
  expect((await readHistory({ ...options, scope: "context" })).messages.length).toBeLessThan(intact.length);
  expect((await readHistory(options)).messages).toEqual(original);
  client.child.stdin.end();
  await client.closed;

  const { sessionId: branch } = await forkHistory({ ...options, before: "host:msg-2" });
  const prefix = (await readHistory({ ...options, before: "host:msg-2" })).messages;
  expect((await readHistory({ homeDir, sessionId: branch })).messages).toEqual(prefix);
  const childBranch = connect();
  await childBranch.open(branch);
  await childBranch.send({ type: "turn", id: "branch-1", prompt: "branch only" });
  expect(await childBranch.until("finished")).toMatchObject({ outcome: "ok" });
  expect(JSON.stringify(model.calls.at(-1).messages)).not.toContain("message 2");
  expect((await readHistory(options)).messages).toEqual(original);

  await rewindHistory({ ...options, before: "host:msg-2" });
  expect((await readHistory(options)).messages).toEqual(prefix);
  const resumed = connect();
  await resumed.open(sessionId);
  await resumed.send({ type: "turn", id: "replacement", prompt: "replacement only" });
  expect(await resumed.until("finished")).toMatchObject({ outcome: "ok" });
  expect((await readHistory(options)).messages.slice(0, prefix.length)).toEqual(prefix);
  expect(JSON.stringify(model.calls.at(-1).messages)).not.toContain("message 2");
  expect(await readFile(path.join(cwd, "添付 ファイル.txt"), "utf8")).toBe("添付の内容");
}, 20_000);

test("reads the chosen instruction source and waits for each host hook once", async () => {
  await writeFile(path.join(cwd, "CLAUDE.md"), "native-source-token");
  const native = connect();
  const sessionId = await native.open(null, { settingsSources: { instructions: "native" } });
  await native.send({ type: "turn", id: "native", prompt: "test instructions" });
  expect(await native.until("finished")).toMatchObject({ outcome: "ok" });
  expect(JSON.stringify(model.calls.at(-1).messages).match(/native-source-token/g)).toHaveLength(1);

  native.child.stdin.end();
  await native.closed;
  const hosted = connect();
  await hosted.open(sessionId, { mode: "default", instructions: "host-source-token", hostHooks: true });
  await hosted.send({ type: "turn", id: "host", prompt: "[fixture:read]" });
  for (const phase of ["runUserPromptSubmit", "runPreToolUse", "runPostToolUse"]) {
    const hook = await hosted.until("hook.request");
    expect(hook.phase).toBe(phase);
    await hosted.send({ type: "hook.resolve", id: hook.id, turnId: "host", blocked: false,
      ...(phase === "runUserPromptSubmit" ? { additionalContext: "host-hook-token" } : {}) });
  }
  expect(await hosted.until("finished")).toMatchObject({ outcome: "ok" });
  const wire = JSON.stringify(model.calls.at(-1).messages);
  expect(wire.match(/host-source-token/g)).toHaveLength(1);
  expect(wire.match(/host-hook-token/g)).toHaveLength(1);
  expect(wire).not.toContain("native-source-token");
}, 10_000);

test("authenticates host MCP calls and delivers structured results and images", async () => {
  const token = "test-mcp-secret";
  const image = "aW1hZ2U=";
  const received = [];
  const toolName = "mcp__fixture__picture";
  const server = http.createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer " + token) return response.writeHead(401).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks));
    received.push(rpc.method);
    if (!Object.hasOwn(rpc, "id")) return response.writeHead(202).end();
    const result = {
      initialize: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
      "tools/list": { tools: [{ name: "picture", inputSchema: { type: "object" } }] },
      "tools/call": { content: [{ type: "image", mimeType: "image/png", data: image }], structuredContent: { caption: "test caption" } }
    }[rpc.method];
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = connect();
    const sessionId = await client.open(null, { mode: "default", vision: true,
      mcpServers: { fixture: { url: "http://127.0.0.1:" + server.address().port,
        headers: { Authorization: "Bearer " + token } } } });
    await client.send({ type: "turn", id: "mcp", prompt: "[fixture:mcp:" + toolName + "]" });
    const request = await client.until("approval.request");
    expect(request.toolName).toBe(toolName);
    expect(received).not.toContain("tools/call");
    await client.send({ type: "approval.resolve", id: "answer", requestId: request.id, turnId: "mcp", allow: true });
    expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
    expect(received.filter(method => method === "tools/call")).toHaveLength(1);
    const messages = model.calls.at(-1).messages;
    expect(messages.findLast(message => message.role === "tool").content).toContain("test caption");
    expect(messages.at(-1).content).toContainEqual({ type: "image_url", image_url: { url: "data:image/png;base64," + image } });
    expect(JSON.stringify(messages)).not.toContain(token);
    const history = await readHistory({ homeDir, sessionId });
    const { anthropicMessages } = toAnthropicMessages(history.messages);
    expect(JSON.stringify(anthropicMessages)).toContain(image);
    expect(JSON.stringify(anthropicMessages)).toContain("test caption");
    expect(JSON.stringify(toAnthropicMessages(history.messages, { includeMcpImages: false }))).not.toContain(image);
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}, 15_000);

test("uses a file, interrupts, and resumes saved context without a duplicate model call", async () => {
  const client = connect();
  const sessionId = await client.open();
  await client.send({ type: "turn", id: "start", prompt: "[fixture:read]", attachments: [{ path: "添付 ファイル.txt" }] });
  expect(await client.until("accepted")).toMatchObject({ id: "start" });
  expect(await client.until("delivered")).toMatchObject({ id: "start" });
  expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  expect(client.events).toContainEqual(expect.objectContaining({ type: "tool.call.completed", ok: true }));
  expect(JSON.stringify(client.events)).toContain("添付の内容");
  expect(model.calls[0].tools.map(tool => tool.function.name).sort()).toEqual(["list_files", "read_file", "search_files"]);

  await client.send({ type: "turn", id: "interrupt-me", prompt: "[fixture:hold]" });
  await client.until("event", ({ event }) => event.deltaText?.includes("Waiting"));
  await client.send({ type: "interrupt", id: "stop", turnId: "interrupt-me" });
  expect(await client.until("finished")).toMatchObject({ outcome: "aborted" });
  client.child.stdin.end();
  expect((await client.closed)[0]).toBe(0);

  const resumed = connect();
  expect(await resumed.open(sessionId)).toBe(sessionId);
  const count = model.calls.length;
  await resumed.send({ type: "turn", id: "interrupt-me", prompt: "[fixture:hold]" });
  expect(await resumed.until("finished")).toMatchObject({ outcome: "duplicate" });
  expect(model.calls).toHaveLength(count);
  await resumed.send({ type: "turn", id: "again", prompt: "[fixture:again]" });
  expect(await resumed.until("finished")).toMatchObject({ outcome: "ok" });
  expect(JSON.stringify(resumed.events)).toContain("Resumed:");
  expect(JSON.stringify(resumed.events)).toContain("添付の内容");
  expect((await readHistory({ homeDir, sessionId })).messages.filter(message => message.id === "host:interrupt-me")).toHaveLength(1);
});

async function relayAll(client, frame) {
  const response = await fetch(model.baseUrl + "/chat/completions", { method: "POST", body: JSON.stringify(frame.body) });
  await client.send({ type: "model.headers", id: frame.id, status: response.status, headers: { "content-type": "text/event-stream" } });
  for await (const chunk of response.body) {
    await client.send({ type: "model.chunk", id: frame.id, data: Buffer.from(chunk).toString("base64") });
  }
  await client.send({ type: "model.end", id: frame.id });
}

test("a host that took over asks again for a model answer that was cut off partway", async () => {
  const client = connect();
  await client.open();
  await client.send({ type: "turn", id: "cut", prompt: "continue after a host swap" });
  const first = await client.until("unrelayedModelRequest");
  await client.send({ type: "model.headers", id: first.id, status: 200, headers: { "content-type": "text/event-stream" } });
  const half = "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "Half an answer" } }] }) + "\n\n";
  await client.send({ type: "model.chunk", id: first.id, data: Buffer.from(half).toString("base64") });
  await client.until("event", ({ event }) => event.deltaText === "Half an answer");

  await client.send({ type: "model.retry", id: "not-a-request" });
  await client.send({ type: "model.retry", id: first.id });
  expect(await client.until("model.cancel")).toMatchObject({ id: first.id });
  const again = await client.until("unrelayedModelRequest");
  expect(again.id).not.toBe(first.id);
  expect(again.body).toEqual(first.body);
  await relayAll(client, again);
  expect(await client.until("finished")).toMatchObject({ turnId: "cut", outcome: "ok" });

  const kinds = client.events.map(event => event.type);
  expect(kinds.indexOf("assistant.message.reset")).toBeGreaterThan(kinds.indexOf("assistant.message.delta"));
  expect(kinds.filter(type => type === "assistant.message.reset")).toHaveLength(1);
  const reset = client.events.find(event => event.type === "assistant.message.reset");
  const completed = client.events.find(event => event.type === "assistant.message.completed");
  expect(reset.messageId).toBe(completed.messageId);
  const shown = client.events.slice(client.events.indexOf(reset) + 1)
    .filter(event => event.type === "assistant.message.delta").map(event => event.deltaText).join("");
  expect(shown).toBe("Echo: continue after a host swap");
  expect(completed.content).toEqual([{ kind: "text", text: shown }]);
  const { messages } = await readHistory({ homeDir, sessionId: reset.sessionId });
  expect(messages.filter(message => message.role === "assistant").map(message => JSON.stringify(message.content)).join()).not.toContain("Half an answer");
});

test("a host that took over asks again for a model request nobody answered", async () => {
  const client = connect();
  await client.open();
  await client.send({ type: "turn", id: "unanswered", prompt: "ask once more" });
  const first = await client.until("unrelayedModelRequest");
  await client.send({ type: "model.retry", id: first.id });
  const again = await client.until("unrelayedModelRequest");
  expect(again).toMatchObject({ id: first.id, turnId: "unanswered", body: first.body });
  await relayAll(client, again);
  expect(await client.until("finished")).toMatchObject({ outcome: "ok" });
  expect(client.events.map(event => event.type)).not.toContain("assistant.message.reset");
  expect(model.calls).toHaveLength(1);
});

test("rejects the wrong version, missing session, wrong workspace and unknown command", async () => {
  const session = connect();
  const sessionId = await session.open();
  await session.send({ type: "unsupported", id: "unknown" });
  expect(await session.until("error")).toMatchObject({ id: "unknown", code: "unsupported_request" });
  session.child.stdin.end();
  await session.closed;

  const client = connect(homeDir);
  await client.until("hello");
  const open = { type: "open", id: "resume", version: 1, protocol: "openai", model: "fixture", resume: true };
  await client.send({ ...open, version: 2, sessionId });
  expect(await client.until("error")).toMatchObject({ id: open.id, code: "version_mismatch" });
  await client.send({ ...open, sessionId: "00000000-0000-4000-8000-000000000001" });
  expect(await client.until("error")).toMatchObject({ id: open.id, code: "session_missing" });
  await client.send({ ...open, sessionId });
  expect(await client.until("error")).toMatchObject({ id: open.id, code: "workspace_mismatch" });
  expect(model.calls).toHaveLength(0);
});

test("rejects a malformed frame and exits", async () => {
  const client = connect();
  await client.until("hello");
  client.child.stdin.write("{broken\n");
  expect(await client.until("fatal")).toMatchObject({ code: "invalid_frame" });
  expect((await client.closed)[0]).toBe(1);
});

test("recovers delivered input after a forced exit", async () => {
  const client = connect();
  const sessionId = await client.open();
  await client.send({ type: "turn", id: "crash", prompt: "[fixture:hold]" });
  await client.until("delivered");
  client.child.kill();
  await client.closed;
  const resumed = connect();
  await resumed.open(sessionId);
  await resumed.send({ type: "turn", id: "crash", prompt: "[fixture:hold]" });
  expect(await resumed.until("finished")).toMatchObject({ outcome: "duplicate" });
  expect(model.calls).toHaveLength(0);
});

test("recovers the same approval, applies the approved edit, and never inserts a second prompt", async () => {
  const first = connect();
  const sessionId = await first.open(undefined, { mode: "default" });
  await first.send({ type: "turn", id: "recover", prompt: "[fixture:write]" });
  const request = await first.until("approval.request");
  expect(request.input.content).toBe("proposed text");
  const file = path.join(cwd, "結果 ファイル.txt");
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  first.child.stdin.end();
  await first.closed;
  expect(await readPendingDecision({ homeDir, sessionId })).toMatchObject({ id: request.id, turnId: "recover" });
  const resumed = connect();
  await resumed.open(sessionId, { mode: "acceptEdits" });
  await resumed.send({ type: "turn.resume", id: "recover", requestId: request.id });
  expect(await resumed.until("approval.request")).toMatchObject({ id: request.id });
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  await resumed.send({ type: "approval.resolve", id: "answer", requestId: request.id, turnId: "recover", allow: true, content: "edited text" });
  expect(await resumed.until("finished")).toMatchObject({ outcome: "ok" });
  expect(await readFile(file, "utf8")).toBe("edited text");
  expect(await readPendingDecision({ homeDir, sessionId })).toBeNull();
  const { messages } = await readHistory({ homeDir, sessionId });
  expect(messages.filter(message => message.id === "host:recover")).toHaveLength(1);
}, 15000);

test("plan rejects writes, mode changes cancel approvals, and Stop cancels questions", async () => {
  const client = connect();
  const sessionId = await client.open(undefined, { mode: "plan" });
  await client.send({ type: "turn", id: "plan", prompt: "[fixture:write]" });
  await client.until("finished");
  expect(model.calls[0].tools.map(tool => tool.function.name)).not.toContain("write_file");
  await expect(readFile(path.join(cwd, "結果 ファイル.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await client.send({ type: "turn", id: "survey", prompt: "[fixture:survey]" });
  const ask = await client.until("interaction.request");
  await client.send({ type: "interrupt", id: "stop", turnId: "survey" });
  expect(await client.until("decision.cancel")).toMatchObject({ id: ask.id });
  expect(await client.until("finished")).toMatchObject({ outcome: "aborted" });
  expect(await readPendingDecision({ homeDir, sessionId })).toBeNull();
  client.child.stdin.end();
  await client.closed;

  const writable = connect();
  await writable.open(sessionId, { mode: "default" });
  await writable.send({ type: "turn", id: "write", prompt: "[fixture:write]" });
  const request = await writable.until("approval.request");
  await writable.send({ type: "mode.set", id: "restrict", turnId: "write", mode: "plan" });
  expect(await writable.until("decision.cancel")).toMatchObject({ id: request.id });
  await writable.until("finished");
  await expect(readFile(path.join(cwd, "結果 ファイル.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await writable.send({ type: "open", id: "retry-open" });
  expect(await writable.until("error")).toMatchObject({ code: "already_open" });
}, 15000);

test("delivers an accepted steer at the next model round", async () => {
  const client = connect();
  await client.open();
  model.hold();
  await client.send({ type: "turn", id: "read", prompt: "[fixture:read]" });
  await client.until("model.request");
  await client.send({ type: "steer", turnId: "read", id: "extra", prompt: "Next instruction" });
  expect(await client.until("accepted", frame => frame.id === "extra")).toMatchObject({ id: "extra" });
  model.release();
  // The following request must include the parked input.
  const pending = client.until("finished");
  await expect(pending).resolves.toMatchObject({ outcome: "ok" });
  expect(JSON.stringify(model.calls.at(-1))).toContain("Next instruction");
});
