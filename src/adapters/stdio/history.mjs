import { listSessions, readMeta } from "../../session/store.mjs";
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
