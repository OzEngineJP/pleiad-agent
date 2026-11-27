import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readFrames, writeFrame } from "../src/adapters/stdio/frames.mjs";
import { readHistory } from "../src/adapters/stdio/history.mjs";
import { startScriptedModel } from "../src/adapters/stdio/fixtures/model.mjs";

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
  const closed = once(child, "close");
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
  async function open(sessionId) {
    expect(await until("hello")).toMatchObject({ version: 1 });
    await send({ type: "open", id: "open", version: 1, protocol: "openai", model: "fixture",
      ...(sessionId ? { resume: true, sessionId } : {}) });
    return (await until("opened")).sessionId;
  }
  return { ...client, until, open, send, events };
}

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
