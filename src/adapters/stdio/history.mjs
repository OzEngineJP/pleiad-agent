import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSessionPaths, listSessions, readMeta, saveSessionState } from "../../session/store.mjs";
import { readSnapshot, writeSnapshot } from "../../session/snapshot.mjs";
import { readEventLog } from "../../session/event-log.mjs";
import { messagesFromEvents } from "../../core/projections/messages.mjs";

export const validSessionId = id => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/.test(id);

export async function listHistory({ homeDir, limit }) {
  const { sessions } = await listSessions({ homeDir, cwd: null, limit });
  return sessions.map(session => ({ ...session, lastModified: session.updatedAt }));
}

async function historyState({ homeDir, sessionId }) {
  if (!validSessionId(sessionId)) return null;
  const options = { homeDir, sessionId };
  const meta = await readMeta(options);
  const snapshot = await readSnapshot(options);
  if (!meta || !snapshot) return null;
  const events = await readEventLog(options);
  const base = snapshot.historyBase;
  const logged = messagesFromEvents(events.slice(base?.eventCount ?? 0));
  const ids = new Set(logged.map(message => message.id));
  const toolCalls = new Set(logged.map(message => message.toolCallId).filter(Boolean));
  // Older branches can have inherited messages that never entered their event log.
  const inherited = base?.messages ?? snapshot.messages.filter(message => message.role !== "system" &&
    (message.role === "tool" ? !toolCalls.has(message.toolCallId) : !ids.has(message.id)));
  const messages = [...inherited, ...logged];
  const context = [...snapshot.messages, ...messagesFromEvents(events.slice(snapshot.eventCount))];
  return { meta, snapshot, messages, context, eventCount: events.length };
}

export async function readHistory({ before, after, limit, scope = "transcript", ...options }) {
  const state = await historyState(options);
  if (!state) return null;
  if (!["transcript", "context"].includes(scope) || (limit != null && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new Error("Invalid history range");
  }
  const rows = scope === "context" ? state.context : state.messages;
  const index = (id, fallback) => {
    if (id == null) return fallback;
    const offset = rows.findIndex(row => row.id === id);
    if (offset < 0) throw new Error("History message not found");
    return offset;
  };
  const messages = rows.slice(index(after, -1) + 1, index(before, rows.length));
  return { meta: state.meta, messages: limit == null ? messages : messages.slice(0, limit) };
}

function historyPrefix(state, { before, through }) {
  const { messages } = state;
  const anchor = before ?? through;
  const index = anchor == null ? messages.length : messages.findIndex(message => message.id === anchor);
  if (index < 0 || (before != null && messages[index].role !== "user")) throw new Error("Invalid history boundary");
  let end = index + (through == null ? 0 : 1);
  // An assistant message and its contiguous tool results form one group.
  if (through != null) while (messages[end]?.role === "tool") end++;
  const prefix = messages.slice(0, end);
  const completed = new Set(prefix.filter(message => message.role === "tool").map(message => message.toolCallId));
  const context = prefix.map(message => message.role === "assistant" ? { ...message,
    content: message.content.filter(block => block.kind !== "tool_use" || completed.has(block.toolCallId)) } : message);
  return { prefix, context: [...state.context.filter(message => message.role === "system" && !message.compacted), ...context] };
}

// Hosts serialize mutations with turns on the same session.
export async function forkHistory({ homeDir, sessionId, before, through, title }) {
  const state = await historyState({ homeDir, sessionId });
  if (!state) throw new Error("Session not found");
  const { prefix, context } = historyPrefix(state, { before, through });
  const childId = randomUUID();
  await saveSessionState({ homeDir, sessionId: childId, state: {
    cwd: state.meta.cwd, title: title ?? state.meta.title, provider: state.meta.provider, model: state.meta.model,
    messages: context, historyBase: { eventCount: 0, messages: prefix }
  } });
  return { sessionId: childId };
}

export async function rewindHistory({ homeDir, sessionId, before }) {
  if (before == null) throw new Error("Rewind requires a user message");
  const options = { homeDir, sessionId };
  const state = await historyState(options);
  if (!state) throw new Error("Session not found");
  const { prefix, context } = historyPrefix(state, { before });
  // A saved decision belongs to the old tail. Retire it before changing that tail.
  await clearPendingDecision(options);
  await writeSnapshot({ ...options, snapshot: { ...state.snapshot, messages: context,
    eventCount: state.eventCount, historyBase: { eventCount: state.eventCount, messages: prefix },
    pendingPrompts: [], parkedApprovals: [], planMode: undefined
  } });
  return { sessionId };
}

function jobPath(sessionId, id) {
  const key = createHash("sha256").update(id).digest("hex");
  return path.join(getSessionPaths({ sessionId }).dir, "stdio-job-" + key + ".json");
}

export async function readJob(sessionId, id) {
  return readFile(jobPath(sessionId, id), "utf8").then(JSON.parse).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export async function writeJob(sessionId, { id, ...job }) {
  const file = jobPath(sessionId, id);
  const temp = file + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify({ id, ...job }), { mode: 0o600, flag: "wx" });
  try { await rename(temp, file); }
  finally { await unlink(temp).catch(() => {}); }
}

function decisionPath({ homeDir, sessionId }) {
  if (!validSessionId(sessionId)) throw new Error("Invalid session ID");
  return path.join(getSessionPaths({ homeDir, sessionId }).dir, "host-decision.json");
}

export async function readPendingDecision(options) {
  if (!validSessionId(options.sessionId)) return null;
  try {
    const value = JSON.parse(await readFile(decisionPath(options), "utf8"));
    const id = value => typeof value === "string" && /^[a-zA-Z0-9:_-]{1,128}$/.test(value);
    return id(value.id) && id(value.turnId) && typeof value.toolCallId === "string" &&
      ["approval.request", "interaction.request"].includes(value.type) &&
      Number.isSafeInteger(value.messageCount) && value.messageCount > 0 ? value : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function savePendingDecision(options, decision) {
  const file = decisionPath(options);
  const temp = file + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify(decision), { mode: 0o600, flag: "wx" });
  try { await rename(temp, file); }
  catch (error) { await unlink(temp).catch(() => {}); throw error; }
}

export async function clearPendingDecision(options) {
  await unlink(decisionPath(options)).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}
