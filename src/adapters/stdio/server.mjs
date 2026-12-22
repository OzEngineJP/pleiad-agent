import { randomUUID } from "node:crypto";
import { Console } from "node:console";
import { createRequire } from "node:module";
import path from "node:path";
import { createAgentSession } from "../../core/index.mjs";
import { DEFAULT_SETTINGS } from "../../config/default-settings.mjs";
import { loadSettings } from "../../config/load-settings.mjs";
import { HookRunner } from "../../hooks/runner.mjs";
import { buildWakePrompt } from "../../agent/wake-supervisor.mjs";
import { normalizeWakeItems } from "../serve/protocol.mjs";
import { VERSION, readFrames, writeFrame, encodeFrame } from "./frames.mjs";
import { clearPendingDecision, readHistory, readJob, readPendingDecision, savePendingDecision, validSessionId, writeJob } from "./history.mjs";
import { hostProvider, restartable } from "./model.mjs";
import { HOST_TOOLS, MODES, READ_TOOLS, fileTool, hostMcpServers, hostRegistry, readOnly, validateWrite } from "./tools.mjs";

const pkg = createRequire(import.meta.url)('../../../package.json');
const LIVE_EVENTS = new Set([
  "assistant.message.delta", "assistant.message.reset", "assistant.message.completed", "assistant.reasoning.delta",
  "tool.call.scheduled", "tool.call.started", "tool.call.completed", "usage.recorded",
  "approval.requested", "interaction.requested", "steer.dropped", "compact.started", "compact.applied"
]);
const validId = id => typeof id === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
const validPrompt = prompt => typeof prompt === "string" && prompt.trim().length > 0;

function promptWithAttachments({ prompt, attachments = [] }) {
  if (typeof prompt !== "string" || !Array.isArray(attachments) || attachments.length > 50 ||
      attachments.some(file => !validPrompt(file?.path) || /[\r\n\0]/.test(file.path))) return null;
  const paths = attachments.map(file => JSON.stringify(file.path));
  return paths.length ? prompt + "\n\nAttached files (local paths):\n" + paths.join("\n") : prompt;
}

export async function runStdio({ input = process.stdin, output = process.stdout, runProviderImpl } = {}) {
  let disconnected = false;
  const send = frame => { if (!disconnected) output.write(encodeFrame(frame)); };
  let session, connection, turn, task;
  const completions = new Map();
  const jobs = new Map();
  let opening = false;
  let mode = "readonly", registry;
  const requests = new Map();
  const waits = new Map();
  const hookWaits = new Map();
  const deliveredUsers = new Set();

  async function runHook(phase, payload, nativeHooks) {
    if (!turn || turn.interrupted || readOnly(mode)) return { blocked: false };
    if (nativeHooks) return nativeHooks[phase](payload);
    const id = randomUUID();
    const { abort } = turn;
    const { signal: _signal, ...input } = payload;
    return new Promise(resolve => {
      const settle = result => {
        hookWaits.delete(id);
        abort.signal.removeEventListener("abort", cancel);
        clearTimeout(timer);
        resolve(result);
      };
      const cancel = () => settle({ blocked: true, exitCode: 1 });
      const timer = setTimeout(cancel, 120_000);
      hookWaits.set(id, { turnId: turn.id, settle });
      abort.signal.addEventListener("abort", cancel, { once: true });
      send({ type: "hook.request", id, turnId: turn.id, phase, input });
    });
  }

  async function requestDecision(type, { signal, toolCallId, toolName, ...request }) {
    const current = turn;
    if (signal?.aborted || current.interrupted) return null;
    const recovery = current.recovery;
    if (recovery && (recovery.type !== type || recovery.toolCallId !== toolCallId)) return null;
    const id = recovery?.id ?? randomUUID();
    const turnId = current.id;
    const options = { sessionId: session.sessionId };
    const checkpoint = (async () => {
      await session.save({ force: true });
      await savePendingDecision(options, { id, type, turnId, toolCallId, messageCount: session.messages.length });
    })();
    return new Promise(resolve => {
      let settled = false;
      const settle = async frame => {
        if (settled) return;
        settled = true;
        waits.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        try {
          await checkpoint;
          if (!disconnected) await clearPendingDecision(options);
          resolve(disconnected ? null : frame);
        } catch {
          resolve(null);
        }
      };
      const cancel = () => {
        void settle(null);
        send({ type: "decision.cancel", id, turnId });
      };
      const timer = setTimeout(cancel, 10 * 60_000);
      waits.set(id, { type, turnId, settle, cancel });
      signal?.addEventListener("abort", cancel, { once: true });
      void checkpoint.then(() => {
        if (!settled) send({ type, id, turnId, toolCallId, toolName, ...request });
      }).catch(cancel);
    });
  }

  function setMode(next) {
    if (!MODES.has(next)) return false;
    if (mode !== next) {
      mode = next;
      session.activeToolPolicy = readOnly(mode) ? "read-only" : null;
      for (const wait of waits.values()) wait.cancel();
    }
    return true;
  }

  async function approve({ kind, summary, payload, mutation, toolName, toolCallId, signal }) {
    if (signal?.aborted || turn?.interrupted) return false;
    if (!mutation) return true;
    if (readOnly(mode)) return false;
    const current = mode;
    const automatic = !turn.recovery && (current === "bypass" || (current === "acceptEdits" && fileTool(toolName)));
    if (!automatic) {
      const decision = await requestDecision("approval.request", { kind, summary, input: payload, toolName, toolCallId, signal });
      if (!decision?.allow || signal?.aborted || turn?.interrupted || mode !== current) return false;
      if (toolName === "write_file" && typeof decision.content === "string") payload.content = decision.content;
      if (toolName === "apply_patch" && typeof decision.patch === "string") payload.patch = decision.patch;
    }
    if (fileTool(toolName)) await validateWrite(toolName, payload);
    return !signal?.aborted && !turn?.interrupted && mode === current;
  }

  async function interact({ kind, summary, spec, toolName, toolCallId, signal }) {
    if (!["survey", "input", "approval"].includes(kind)) return { cancelled: true };
    const decision = await requestDecision("interaction.request", { kind, summary, spec, toolName, toolCallId, signal });
    if (kind === "approval") return { approved: decision?.allow === true && decision.answers?.approval === "approved" };
    return decision?.allow && Object.keys(decision.answers ?? {}).length ? { answers: decision.answers } : { cancelled: true };
  }

  function requestModel(body, signal, turnId, scope) {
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
        if (frame.type === "model.retry") {
          // A host that took over the connection cannot tell how much of the answer
          // the previous host relayed. Ask again; drop what was received.
          if (!stream) {
            try { send({ type: "model.request", id, turnId, body }); } catch { /* the connection is gone */ }
            return;
          }
          finish();
          scope.restarts++;
          stream.error(new Error("Model response restarted"));
          send({ type: "model.cancel", id });
        } else if (frame.type === "model.headers" && !stream) {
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
      try { send({ type: "model.request", id, turnId, body }); }
      catch (error) { finish(); reject(error); }
    });
  }

  function modelProvider(settings, turnId) {
    const scope = { restarts: 0 };
    return restartable(hostProvider({ ...settings, request: (body, signal) => requestModel(body, signal, turnId, scope) }), scope);
  }

  async function independentModel(frame, signal) {
    const provider = runProviderImpl ?? modelProvider({
      protocol: frame.protocol, model: frame.model, reasoningEffort: frame.reasoningEffort
    }, frame.id);
    const response = await provider({ prompt: frame.prompt, tools: [], signal });
    const result = response.finalize ? await response.finalize() : response;
    signal.throwIfAborted();
    if (result.toolCalls?.length || typeof result.message?.content !== "string") throw new Error("Expected only text");
    return { text: result.message.content, usage: result.usage };
  }

  async function complete(frame, controller) {
    const { signal } = controller;
    let outcome = "error";
    try {
      const result = await independentModel(frame, signal);
      send({ type: "completion", id: frame.id, ...result });
      outcome = "ok";
    } catch {
      // Provider diagnostics can contain request text.
    } finally {
      completions.delete(frame.id);
      send({ type: "finished", turnId: frame.id, outcome: signal.aborted ? "aborted" : outcome });
    }
  }

  async function runJob(job, signal) {
    const { id } = job;
    let result;
    try {
      result = { id, status: "completed", ...await independentModel({ ...connection, id, prompt: job.prompt }, signal) };
    } catch {
      result = { id, status: signal.aborted ? "stopped" : "failed" };
    }
    job.finishing = true;
    try {
      if (disconnected && !job.stopRequested) return;
      await writeJob(session.sessionId, result);
      send({ type: "job.settled", ...result });
    } catch {
      fail(job, "job_save_failed");
    } finally {
      jobs.delete(id);
    }
  }

  async function jobCommand(frame) {
    const id = frame.jobId;
    if (!validId(id) || !id.startsWith("job:")) return fail(frame, "invalid_job");
    try {
      const wasLive = jobs.has(id);
      const saved = await readJob(session.sessionId, id);
      const live = jobs.get(id);
      if (frame.type === "job.status") {
        if (!saved) return fail(frame, "job_missing");
        const { prompt: _prompt, stopRequested: _stopRequested, ...status } = saved;
        send({ ...status, type: "job.status", id: frame.id, jobId: id, recoverable: status.status === "running" && !live });
        return;
      }
      if (frame.type === "job.stop") {
        if (!saved) return fail(frame, "job_missing");
        if (live && !live.stopRequested && !live.finishing) {
          live.stopRequested = true;
          live.controller.abort();
          await live.task;
        } else if (!live && !wasLive && saved.status === "running") {
          const stopped = { id, status: "stopped" };
          await writeJob(session.sessionId, stopped);
          send({ type: "job.settled", ...stopped });
        }
      } else if (!live && !wasLive && (!saved || saved.status === "running")) {
        if (jobs.size >= 4 || (!saved && !validPrompt(frame.prompt))) return fail(frame, "job_unavailable");
        const job = saved ?? { id, status: "running", prompt: frame.prompt };
        if (!saved) await writeJob(session.sessionId, job);
        job.controller = new AbortController();
        jobs.set(id, job);
        job.task = runJob(job, job.controller.signal);
      }
      send({ type: "accepted", id: frame.id });
    } catch {
      fail(frame, "job_unavailable");
    }
  }

  async function replay(frame) {
    const { after = 0, limit = 100 } = frame;
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return fail(frame, "invalid_cursor");
    }
    try {
      const events = await session.eventLog.readAll();
      if (after > events.length) return fail(frame, "invalid_cursor");
      const end = Math.min(after + limit, events.length);
      for (let index = after; index < end; index++) {
        send({ type: "replay.event", id: frame.id, sequence: index + 1, event: events[index] });
      }
      send({ type: "replay.end", id: frame.id, cursor: end, more: end < events.length });
    } catch {
      fail(frame, "replay_failed");
    }
  }

  async function open(frame) {
    if (opening || session) return fail(frame, "already_open");
    if (frame.version !== VERSION) return fail(frame, "version_mismatch");
    const { sessionId, resume, model, protocol, vision, reasoningEffort, mode: requestedMode = "readonly", settingsSources = {} } = frame;
    const kinds = ["instructions", "skills", "hooks"];
    if (!settingsSources || typeof settingsSources !== "object" || Array.isArray(settingsSources) ||
        Object.entries(settingsSources).some(([key, source]) => !kinds.includes(key) || !["host", "native"].includes(source))) {
      return fail(frame, "invalid_open");
    }
    if ((resume && !validSessionId(sessionId)) || (!resume && sessionId !== undefined) ||
        !["openai", "anthropic", "openai-chatgpt"].includes(protocol) || !validPrompt(model) || !MODES.has(requestedMode) ||
        (frame.settingsHome != null && (typeof frame.settingsHome !== "string" || !path.isAbsolute(frame.settingsHome)))) return fail(frame, "invalid_open");
    opening = true;
    try {
      const saved = resume ? await readHistory({ sessionId }) : null;
      if (resume && !saved) return fail(frame, "session_missing");
      if (saved && saved.meta.cwd !== process.cwd()) return fail(frame, "workspace_mismatch");
      for (const message of saved?.messages ?? []) if (message.role === "user") deliveredUsers.add(message.id);
      connection = { protocol, model, reasoningEffort, vision: vision === true,
        instructions: typeof frame.instructions === "string" ? frame.instructions : undefined };
      mode = requestedMode;
      const tools = frame.mode === undefined ? READ_TOOLS : HOST_TOOLS;
      const openedId = sessionId ?? randomUUID();
      registry = hostRegistry(hostMcpServers(frame.mcpServers), name => session.allowedTools.add(name), () => turn?.abort.signal, openedId);
      const native = kinds.some(key => settingsSources[key] === "native") ? (await loadSettings({ homeDir: frame.settingsHome })).settings : null;
      const hooks = settingsSources.hooks === "native" ? new HookRunner({ hooks: native.hooks }) : null;
      const phases = ["runUserPromptSubmit", "runPreToolUse", "runPostToolUse"];
      const hooksRunner = hooks || frame.hostHooks === true ? Object.fromEntries(phases.map(phase => [phase, input => runHook(phase, input, hooks)])) : null;
      const settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        defaultProvider: "host",
        providers: { host: { type: protocol, defaultModel: model, supportsVision: vision === true } },
        hooks: {}, mcpServers: {}, rules: settingsSources.instructions === "native" ? native.rules : undefined, context: {
          ...(native?.context ?? {}),
          homeDir: frame.settingsHome,
          instructionScanners: settingsSources.instructions === "native" ? native.context?.instructionScanners : [],
          skillScanners: settingsSources.skills === "native" ? native.context?.skillScanners : []
        },
        memory: { enabled: false },
        tools: { ...DEFAULT_SETTINGS.tools, deferredLoading: false, checkpointEachCall: true, turnIdleTimeoutMs: 12 * 60_000, toolTimeoutMs: 12 * 60_000 }
      };
      session = await createAgentSession({
        settings, sessionId: openedId, title: saved?.meta.title,
        wake: false, allowedTools: tools, stableClientMessageIds: true, refreshSystemPromptOnResume: true,
        mcpRegistry: registry, approvalRequester: approve, interactionRequester: interact, hooksRunner,
        toolGuard: ({ name, args }) => fileTool(name) ? validateWrite(name, args) : undefined
      });
      await session.save({ force: true });
      session.events.on("*", event => {
        if (!turn) return;
        if (event.type === "user.prompt.submitted" && event.clientMessageId) {
          deliveredUsers.add(event.messageId);
          turn.deliveries.set(event.clientMessageId, event.messageId);
        } else if (event.type === "compact.applied" && turn.compacting) {
          turn.compacted = event;
        } else if (LIVE_EVENTS.has(event.type)) {
          // The replay blocks are the session's own record; hosts render `content`.
          const { providerContent: _replayOnly, ...visible } = event;
          send({ type: "event", turnId: turn.id, event: visible });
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
  const existing = id => deliveredUsers.has("host:" + id) ? "host:" + id : null;

  async function execute(frame) {
    let outcome = "error";
    try {
      send({ type: "accepted", id: frame.id });
      const provider = runProviderImpl ?? modelProvider(connection, frame.id);
      if (frame.type === "compact") {
        if (await readPendingDecision({ sessionId: session.sessionId })) return;
        turn.compacting = true;
        const result = await session.compact({ strategy: "llm-summary", runProviderImpl: provider, signal: turn.abort.signal });
        if (turn.compacted) send({ type: "event", turnId: frame.id, event: turn.compacted });
        outcome = "ok";
        send({ type: "context", turnId: frame.id, ...session.compactStatus(), compacted: result.compacted });
        return;
      }
      if (frame.type === "turn.resume") {
        const candidate = await readPendingDecision({ sessionId: session.sessionId });
        if (candidate?.id !== frame.requestId || candidate.turnId !== frame.id) return;
        turn.recovery = candidate;
      } else {
        const pending = await readPendingDecision({ sessionId: session.sessionId });
        if (pending?.turnId === frame.id) return;
        if (pending) await clearPendingDecision({ sessionId: session.sessionId });
      }
      const previous = !turn.recovery && existing(frame.id);
      if (previous && !turn.recovery) {
        delivered(frame.id, previous);
        outcome = "duplicate";
        return;
      }
      await registry.discover();
      await session.startMcpTools();
      if (turn.interrupted) { outcome = "aborted"; return; }
      const options = {
        toolPolicy: readOnly(mode) ? "read-only" : null,
        systemPromptAppend: connection.instructions,
        runProviderImpl: async args => {
          // The engine saves the input before invoking the provider seam.
          for (const [id, messageId] of turn.deliveries) delivered(id, messageId);
          turn.deliveries.clear();
          return provider(args);
        }
      };
      const recovery = turn.recovery;
      const result = recovery ? await session.resumeToolTurn({
        ...options, turnMessageId: "host:" + frame.id,
        messageCount: recovery.messageCount, toolCallId: recovery.toolCallId,
        toolPolicy: options.toolPolicy,
        runProviderImpl: args => { turn.recovery = null; return options.runProviderImpl(args); }
      }) : await session.runTurn(frame.prompt, { ...options, clientMessageId: frame.id, wake: frame.type === "wake" });
      outcome = turn.interrupted ? "aborted" : result?.error || result?.paused ? "error" : "ok";
      if (outcome === "ok") send({ type: "context", turnId: frame.id, ...session.compactStatus() });
    } catch {
      outcome = turn.interrupted ? "aborted" : "error";
    } finally {
      // If the turn stopped between saving input and requesting the model,
      // reconcile it on explicit retry by the same client message ID.
      for (const wait of waits.values()) wait.cancel();
      if (!disconnected && turn.recovery) {
        await clearPendingDecision({ sessionId: session.sessionId }).catch(() => {});
      }
      send({ type: "finished", turnId: frame.id, outcome });
      turn = null;
    }
  }

  try {
    await writeFrame(output, { type: "hello", version: VERSION, packageVersion: pkg.version,
      capabilities: ["resume", "steer", "interrupt", "host-model", "host-tools", "resume-decision", "compact", "settings-sources", "host-hooks",
        "completion", "event-replay", "wake", "background-jobs", "openai-chatgpt", "model-retry"] });
    for await (const frame of readFrames(input)) {
      if (frame.type.startsWith("model.")) {
        requests.get(frame.id)?.(frame);
      } else if (!validId(frame.id)) {
        fail(frame, "invalid_id");
      } else if (frame.type === "complete") {
        if (session || opening || completions.size || !["openai", "anthropic"].includes(frame.protocol) ||
            !validPrompt(frame.model) || !validPrompt(frame.prompt)) {
          fail(frame, "invalid_completion");
        } else {
          const controller = new AbortController();
          completions.set(frame.id, controller);
          task = complete(frame, controller);
        }
      } else if (frame.type === "interrupt" && completions.has(frame.turnId)) {
        completions.get(frame.turnId).abort();
        send({ type: "accepted", id: frame.id });
      } else if (frame.type === "open") {
        if (opening || completions.size) fail(frame, "already_open");
        else task = open(frame);
      } else if (!session || opening) {
        fail(frame, "session_not_open");
      } else if (frame.type === "events.replay") {
        await replay(frame);
      } else if (["job.start", "job.status", "job.stop"].includes(frame.type)) {
        if (connection.protocol === "openai-chatgpt") fail(frame, "chatgpt_background_unavailable");
        else await jobCommand(frame);
      } else if (["turn", "turn.resume", "compact", "wake"].includes(frame.type)) {
        if (turn) fail(frame, "turn_in_progress");
        else if (connection.protocol === "openai-chatgpt" && frame.type === "wake") fail(frame, "chatgpt_background_unavailable");
        else if (frame.id.startsWith("job:")) fail(frame, "invalid_id");
        else if (frame.type === "turn" && !validPrompt(promptWithAttachments(frame))) fail(frame, "invalid_prompt");
        else if (frame.type === "turn.resume" && !validId(frame.requestId)) fail(frame, "invalid_decision");
        else {
          let prompt = promptWithAttachments(frame);
          if (frame.type === "wake") {
            try {
              prompt = buildWakePrompt(normalizeWakeItems({ items: frame.items, source: frame.source }));
            } catch {
              fail(frame, "invalid_wake");
              continue;
            }
          }
          turn = { id: frame.id, deliveries: new Map(), steers: new Set(), interrupted: false, abort: new AbortController() };
          task = execute({ ...frame, prompt });
        }
      } else if (frame.type === "steer") {
        if (!turn || !session.runningTurn || turn.interrupted || frame.turnId !== turn.id || !validPrompt(frame.prompt) || frame.id === turn.id) {
          fail(frame, "steer_unavailable");
        } else if (existing(frame.id)) {
          send({ type: "accepted", id: frame.id });
          delivered(frame.id, existing(frame.id));
        } else if (turn.steers.has(frame.id) || session.steer(frame.prompt, { clientMessageId: frame.id })) {
          turn.steers.add(frame.id);
          send({ type: "accepted", id: frame.id });
        } else fail(frame, "steer_unavailable");
      } else if (frame.type === "approval.resolve" || frame.type === "interaction.resolve") {
        const wait = waits.get(frame.requestId);
        if (!wait || wait.turnId !== frame.turnId || wait.type !== frame.type.replace(".resolve", ".request") || typeof frame.allow !== "boolean") {
          fail(frame, "decision_unavailable");
        } else {
          wait.settle(frame);
          send({ type: "accepted", id: frame.id });
        }
      } else if (frame.type === "hook.resolve") {
        const wait = hookWaits.get(frame.id);
        if (!wait || wait.turnId !== frame.turnId || typeof frame.blocked !== "boolean") fail(frame, "hook_unavailable");
        else wait.settle({ blocked: frame.blocked, exitCode: frame.blocked ? 2 : 0,
          updatedInput: frame.updatedInput && typeof frame.updatedInput === "object" && !Array.isArray(frame.updatedInput) ? frame.updatedInput : undefined,
          additionalContext: typeof frame.additionalContext === "string" ? frame.additionalContext.slice(0, 10_000) : undefined });
      } else if (frame.type === "mode.set") {
        if (!turn || turn.id !== frame.turnId || !setMode(frame.mode)) fail(frame, "mode_unavailable");
        else send({ type: "accepted", id: frame.id });
      } else if (frame.type === "interrupt") {
        if (!turn || frame.turnId !== turn.id) fail(frame, "turn_missing");
        else {
          turn.interrupted = true;
          turn.abort.abort();
          for (const wait of waits.values()) wait.cancel();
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
    disconnected = true;
    for (const controller of completions.values()) controller.abort();
    const background = [...jobs.values()];
    for (const job of background) job.controller.abort();
    if (turn) { turn.interrupted = true; turn.abort.abort(); }
    for (const wait of waits.values()) wait.cancel();
    session?.abort();
    if (task) await task;
    await Promise.all(background.map(job => job.task));
    await registry?.close();
  }
  return 0;
}

export async function stdioMain() {
  globalThis.console = new Console(process.stderr);
  process.stdout.on("error", error => {
    if (error.code === "EPIPE") process.stdin.destroy();
    else process.exitCode = 1;
  });
  process.exitCode = await runStdio();
}
