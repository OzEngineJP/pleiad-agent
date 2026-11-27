import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSessionPaths, listSessions, readMeta } from "../../session/store.mjs";
import { readSnapshot } from "../../session/snapshot.mjs";
import { readEventLog } from "../../session/event-log.mjs";
import { messagesFromEvents } from "../../core/projections/messages.mjs";

export const validSessionId = id => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/.test(id);

export async function listHistory({ homeDir, limit }) {
  const { sessions } = await listSessions({ homeDir, cwd: null, limit });
  return sessions.map(session => ({ ...session, lastModified: session.updatedAt }));
}

export async function readHistory({ homeDir, sessionId }) {
  if (!validSessionId(sessionId)) return null;
  const meta = await readMeta({ homeDir, sessionId });
  const snapshot = await readSnapshot({ homeDir, sessionId });
  if (!meta || !snapshot) return null;
  const events = await readEventLog({ homeDir, sessionId });
  const messages = [...snapshot.messages, ...messagesFromEvents(events.slice(snapshot.eventCount))];
  return { meta, messages };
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
