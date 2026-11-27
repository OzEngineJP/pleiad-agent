import { randomUUID } from "node:crypto";
import { Console } from "node:console";
import { createRequire } from "node:module";
import { createAgentSession } from "../../core/index.mjs";
import { DEFAULT_SETTINGS } from "../../config/default-settings.mjs";
import { VERSION, readFrames, writeFrame, encodeFrame } from "./frames.mjs";
import { readHistory, validSessionId } from "./history.mjs";
import { hostProvider } from "./model.mjs";

const pkg = createRequire(import.meta.url)('../../../package.json');
const TOOLS = ["list_files", "read_file", "search_files", "view_image"];
const LIVE_EVENTS = new Set([
  "assistant.message.delta", "assistant.message.completed", "assistant.reasoning.delta",
  "tool.call.scheduled", "tool.call.started", "tool.call.completed", "usage.recorded",
  "approval.requested", "interaction.requested", "steer.dropped"
]);
const validId = id => typeof id === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
const validPrompt = prompt => typeof prompt === "string" && prompt.trim().length > 0;

function promptWithAttachments({ prompt, attachments = [] }) {
  if (typeof prompt !== "string" || !Array.isArray(attachments) || attachments.length > 50 ||
      attachments.some(file => !validPrompt(file?.path) || /[\r\n\0]/.test(file.path))) return null;
  const paths = attachments.map(file => JSON.stringify(file.path));
  return paths.length ? prompt + "\n\nAttached files (local paths):\n" + paths.join("\n") : prompt;
}

// The stdio surface starts with a small, explicit read-only catalog.
// Both advertisement and invocation run through the AgentSession allowlist.
export async function runStdio({ input = process.stdin, output = process.stdout, runProviderImpl } = {}) {
  const send = frame => output.write(encodeFrame(frame));
  let session, connection, turn, task;
  let opening = false;
  const requests = new Map();

  function requestModel(body, signal) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      let stream;
      const abort = () => {
        finish();
        if (stream) stream.error(signal.reason);
        else reject(signal.reason);
        send({ type: "model.cancel", id });
      };
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      const finish = () => {
        requests.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      requests.set(id, frame => {
        if (frame.type === "model.headers" && !stream) {
          const bodyStream = new ReadableStream({ start(controller) { stream = controller; }, cancel() { finish(); send({ type: "model.cancel", id }); } });
          resolve(new Response(bodyStream, { status: frame.status, headers: frame.headers }));
        } else if (frame.type === "model.chunk" && stream) {
          stream.enqueue(Buffer.from(frame.data, "base64"));
        } else if (frame.type === "model.end" && stream) {
          finish();
          stream.close();
        } else {
          finish();
          const error = new Error("Model connection failed");
          if (stream) stream.error(error);
          else reject(error);
        }
      });
      try { send({ type: "model.request", id, turnId: turn.id, body }); }
      catch (error) { finish(); reject(error); }
    });
  }

  async function open(frame) {
    if (opening || session) return fail(frame, "already_open");
    if (frame.version !== VERSION) return fail(frame, "version_mismatch");
    const { sessionId, resume, model, protocol, vision } = frame;
    if ((resume && !validSessionId(sessionId)) || (!resume && sessionId !== undefined) ||
        !["openai", "anthropic"].includes(protocol) || !validPrompt(model)) return fail(frame, "invalid_open");
    opening = true;
    try {
      const saved = resume ? await readHistory({ sessionId }) : null;
      if (resume && !saved) return fail(frame, "session_missing");
      if (saved && saved.meta.cwd !== process.cwd()) return fail(frame, "workspace_mismatch");
      connection = { protocol, model, vision: vision === true };
      const settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        defaultProvider: "host",
        providers: { host: { type: protocol, defaultModel: model, supportsVision: vision === true } },
        hooks: {}, mcpServers: {}, context: { instructionScanners: [], skillScanners: [] },
        memory: { enabled: false },
        tools: { ...DEFAULT_SETTINGS.tools, deferredLoading: false }
      };
      session = await createAgentSession({
        settings, sessionId: sessionId ?? randomUUID(), title: saved?.meta.title,
        wake: false, allowedTools: TOOLS, stableClientMessageIds: true
      });
      await session.save({ force: true });
      session.events.on("*", event => {
        if (!turn) return;
        if (event.type === "user.prompt.submitted" && event.clientMessageId) {
          turn.deliveries.set(event.clientMessageId, event.messageId);
        } else if (LIVE_EVENTS.has(event.type)) {
          send({ type: "event", turnId: turn.id, event });
        }
      });
      send({ type: "opened", id: frame.id, sessionId: session.sessionId });
    } catch {
      session = null;
      fail(frame, "open_failed");
    } finally {
      opening = false;
    }
  }

  function fail(frame, code) {
    send({ type: "error", id: typeof frame.id === "string" ? frame.id : null, code });
  }

  const delivered = (id, messageId) => send({ type: "delivered", turnId: turn.id, id, messageId });
  const existing = id => session.messages.find(message => message.role === "user" && message.id === "host:" + id);

  async function execute(frame) {
    let outcome = "error";
    try {
      send({ type: "accepted", id: frame.id });
      const previous = existing(frame.id);
      if (previous) {
        delivered(frame.id, previous.id);
        outcome = "duplicate";
        return;
      }
      const provider = runProviderImpl ?? hostProvider({ ...connection, request: requestModel });
      const result = await session.runTurn(frame.prompt, {
        clientMessageId: frame.id,
        toolPolicy: "read-only",
        runProviderImpl: async args => {
          // The engine saves the input before invoking the provider seam.
          for (const [id, messageId] of turn.deliveries) delivered(id, messageId);
          turn.deliveries.clear();
          return provider(args);
        }
      });
      outcome = turn.interrupted ? "aborted" : result?.error || result?.paused ? "error" : "ok";
    } catch {
      outcome = turn.interrupted ? "aborted" : "error";
    } finally {
      // If the turn stopped between saving input and requesting the model,
      // reconcile it on explicit retry by the same client message ID.
      send({ type: "finished", turnId: frame.id, outcome });
      turn = null;
    }
  }

  try {
    await writeFrame(output, { type: "hello", version: VERSION, packageVersion: pkg.version,
      capabilities: ["resume", "steer", "interrupt", "host-model"] });
    for await (const frame of readFrames(input)) {
      if (frame.type.startsWith("model.")) {
        requests.get(frame.id)?.(frame);
      } else if (!validId(frame.id)) {
        fail(frame, "invalid_id");
      } else if (frame.type === "open") {
        if (opening) fail(frame, "already_open");
        else task = open(frame);
      } else if (!session || opening) {
        fail(frame, "session_not_open");
      } else if (frame.type === "turn") {
        if (turn) fail(frame, "turn_in_progress");
        else if (!validPrompt(promptWithAttachments(frame))) fail(frame, "invalid_prompt");
        else {
          turn = { id: frame.id, deliveries: new Map(), steers: new Set(), interrupted: false };
          task = execute({ ...frame, prompt: promptWithAttachments(frame) });
        }
      } else if (frame.type === "steer") {
        if (!turn || turn.interrupted || frame.turnId !== turn.id || !validPrompt(frame.prompt) || frame.id === turn.id) {
          fail(frame, "steer_unavailable");
        } else if (existing(frame.id)) {
          send({ type: "accepted", id: frame.id });
          delivered(frame.id, existing(frame.id).id);
        } else if (turn.steers.has(frame.id) || session.steer(frame.prompt, { clientMessageId: frame.id })) {
          turn.steers.add(frame.id);
          send({ type: "accepted", id: frame.id });
        } else fail(frame, "steer_unavailable");
      } else if (frame.type === "interrupt") {
        if (!turn || frame.turnId !== turn.id) fail(frame, "turn_missing");
        else {
          turn.interrupted = true;
          session.abort();
          send({ type: "accepted", id: frame.id });
        }
      } else {
        fail(frame, "unsupported_request");
      }
    }
  } catch {
    await writeFrame(output, { type: "fatal", code: "invalid_frame" });
    return 1;
  } finally {
    session?.abort();
    if (task) await task;
  }
  return 0;
}

export async function stdioMain() {
  globalThis.console = new Console(process.stderr);
  process.exitCode = await runStdio();
}
