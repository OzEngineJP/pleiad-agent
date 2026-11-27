/**
 * WebSocket bridge protocol shapes.
 *
 * The bridge speaks five top-level message kinds:
 *   - "ready"    server → client, sent immediately after upgrade
 *   - "event"    server → client, broadcast of every AgentSession event
 *   - "command"  client → server, request to invoke a session method
 *   - "response" server → client, reply to a previous command
 *   - "error"    server → client, fatal or non-fatal error notification
 */

export const SERVER_KINDS = Object.freeze(["ready", "event", "response", "error"]);
export const CLIENT_KINDS = Object.freeze(["command"]);

/**
 * Serve-protocol version, negotiated via the `ready` frame (ADR 0030 D4).
 * Independent of the package version (`version` on `ready` stays the package
 * version, informational only). Compat policy: backward-compatible additions
 * (new commands, new fields on existing messages) keep this number; breaking
 * changes (message shapes, semantics of existing COMMANDS) bump it. Hosts
 * treat a `ready` without `protocolVersion` (pre-ADR-0030 agents) as 1.
 */
// v2: terminal turn events with continuing:true are intermediate; worker
// hosts must wait for the final event before advancing or destroying a Pod.
export const PROTOCOL_VERSION = 2;

export const COMMANDS = Object.freeze([
  "runTurn",
  "prompt.enqueue",
  "prompt.sendNow",
  "prompt.remove",
  "prompt.list",
  "approve",
  "interaction.resolve",
  "compact",
  "history",
  "abort",
  "listSessions",
  "loadSession",
  "wake",
  "steer"
]);

export function isServerMessage(value) {
  return value && typeof value === "object" && SERVER_KINDS.includes(value.kind);
}

export function isClientMessage(value) {
  return value && typeof value === "object" && CLIENT_KINDS.includes(value.kind);
}

export function makeReady({ sessionId, version }) {
  // `commands` is the capability list. A command this agent does not know is
  // dropped at the parse layer (parseClientMessage returns null), so the client
  // gets NO response frame and its request hangs — there is no other way to
  // tell "unsupported" from "slow". Hosts that use commands added after the
  // first release (e.g. `steer`) must gate on this list and treat its ABSENCE
  // (pre-capability agents) as "only the original COMMANDS exist".
  return { kind: "ready", sessionId, version, protocolVersion: PROTOCOL_VERSION, capabilities: ["prompt-queue"], commands: COMMANDS };
}

export function makeEvent(event) {
  return { kind: "event", event };
}

export function makeResponse({ id, ok, result, error }) {
  if (ok) return { kind: "response", id, ok: true, result: result ?? null };
  if (error && typeof error === "object" && !Array.isArray(error)) {
    return { kind: "response", id, ok: false, error };
  }
  return { kind: "response", id, ok: false, error: String(error ?? "unknown") };
}

export function makeErrorMessage({ error, fatal = false }) {
  return { kind: "error", error: String(error ?? "unknown"), fatal: fatal === true };
}

/**
 * Parse a Buffer or string into a client message. Returns null when the
 * payload is not valid JSON or the shape is unrecognised.
 *
 * @param {Buffer | string} raw
 * @returns {{ kind: "command", command: string, id?: string, args?: object } | null}
 */
export function parseClientMessage(raw) {
  let text;
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw.toString === "function") text = raw.toString("utf8");
  else return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || value.kind !== "command") return null;
  if (typeof value.command !== "string" || !COMMANDS.includes(value.command)) return null;
  return value;
}

/**
 * Validate `listSessions` args. `args` may be undefined; otherwise `limit` must
 * be an integer in [1, 200] and `cursor` must be a string. Throws with a
 * message that includes the offending field name.
 */
export function validateListSessionsArgs(args) {
  if (args === undefined || args === null) return;
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Error("listSessions: args must be an object");
  }
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
      throw new Error("listSessions: limit must be an integer in [1, 200]");
    }
  }
  if (args.cursor !== undefined && args.cursor !== null) {
    if (typeof args.cursor !== "string") {
      throw new Error("listSessions: cursor must be a string");
    }
  }
}

/** Max wake items accepted on a single `wake` push. */
export const MAX_WAKE_ITEMS = 32;

/** String fields copied through onto a wake item (trimmed; empties dropped). */
const WAKE_STRING_FIELDS = Object.freeze([
  "status", "project", "ticket", "inputKind", "hearing", "runSessionId", "error", "task", "text"
]);
/**
 * Structured fields copied through verbatim (never stringified, never dropped).
 * Validation here is deliberately loose — an object OR a string is accepted,
 * because the host's own shapes differ per field (`interaction` is a widget
 * payload, `pendingTask` is a task id in the reference host) and the supervisor
 * treats all of them as opaque. Rejecting a shape we merely did not expect
 * would sink the whole push, i.e. LOSE the settle — the precise failure
 * event-wake exists to remove.
 */
const WAKE_STRUCTURED_FIELDS = Object.freeze(["interaction", "pendingTask", "result"]);

/**
 * Validate + normalize the `wake` command's args (event-wake, issue #143).
 *
 * `wake` is the host's push channel for "a background run this conversation
 * started has settled". It is deliberately NOT `runTurn`: a runTurn that races
 * a live turn is rejected with `turn_in_progress` and the settle is simply
 * lost, whereas a wake is always ACCEPTED — coalescing, holding it until the
 * current turn ends, and de-duplicating it are the wake supervisor's job
 * (agent/wake-supervisor.mjs), not the caller's.
 *
 * Shape: `{ source?, items: [{ jobId, kind?, status?, project?, ticket?, … }] }`.
 * An item WITHOUT a jobId is dropped rather than rejected — the supervisor keys
 * dedupe/tombstones/collect by jobId, so an anonymous item could never be
 * reconciled, and one malformed row must not sink the whole push. A push where
 * NO item carries a jobId is an `invalid_args` error (nothing was pushed).
 *
 * @param {object} args
 * @returns {Array<object>} normalized wake items (never empty)
 */
export function normalizeWakeItems(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("wake: args must be an object");
  }
  if (args.source !== undefined && args.source !== null && typeof args.source !== "string") {
    throw new Error("wake: source must be a string");
  }
  const items = args.items;
  if (!Array.isArray(items)) throw new Error("wake: items must be an array");
  if (items.length === 0) throw new Error("wake: items must not be empty");
  if (items.length > MAX_WAKE_ITEMS) {
    throw new Error(`wake: too many items (max ${MAX_WAKE_ITEMS})`);
  }
  const normalized = [];
  items.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`wake: item[${i}] must be an object`);
    }
    if (item.jobId !== undefined && item.jobId !== null && typeof item.jobId !== "string") {
      throw new Error(`wake: item[${i}].jobId must be a string`);
    }
    const jobId = typeof item.jobId === "string" ? item.jobId.trim() : "";
    if (!jobId) return;
    const out = { jobId, kind: item.kind === "agent" ? "agent" : "run" };
    for (const field of WAKE_STRING_FIELDS) {
      const value = item[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") throw new Error(`wake: item[${i}].${field} must be a string`);
      const trimmed = value.trim();
      if (trimmed) out[field] = trimmed;
    }
    for (const field of WAKE_STRUCTURED_FIELDS) {
      const value = item[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "object" && typeof value !== "string") {
        throw new Error(`wake: item[${i}].${field} must be an object or a string`);
      }
      out[field] = value;
    }
    normalized.push(out);
  });
  if (normalized.length === 0) throw new Error("wake: no item carries a jobId");
  return normalized;
}

/**
 * Validate + normalize the `steer` command's args (mid-turn user message).
 *
 * `steer` hands a message the user typed WHILE a turn is running to that same
 * turn: it is parked on the session and folded in at the next round boundary,
 * so the model answers it inside the turn instead of after it. Unlike `wake`
 * this is a real user utterance, so `prompt` is validated exactly like
 * `runTurn`'s (a non-empty string). `clientMessageId` is the caller's own id
 * for the message, echoed back on the `user.prompt.submitted` event that
 * announces the fold — that echo is the only "the agent has READ it" signal
 * (the command's own ack only means "parked").
 *
 * @param {object} args
 * @returns {{ prompt: string, clientMessageId: string | null }}
 */
export function normalizeSteerArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("steer: args must be an object");
  }
  if (typeof args.prompt !== "string" || args.prompt.length === 0) {
    throw new Error("steer: prompt is required");
  }
  if (args.clientMessageId !== undefined && args.clientMessageId !== null
      && typeof args.clientMessageId !== "string") {
    throw new Error("steer: clientMessageId must be a string");
  }
  const clientMessageId = typeof args.clientMessageId === "string" ? args.clientMessageId.trim() : "";
  return { prompt: args.prompt, clientMessageId: clientMessageId || null };
}

/**
 * Validate `loadSession` args. `args.sessionId` must be a non-empty string.
 * Throws with a message that includes the offending field name.
 */
export function validateLoadSessionArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("loadSession: sessionId is required");
  }
  if (typeof args.sessionId !== "string" || args.sessionId.length === 0) {
    throw new Error("loadSession: sessionId is required");
  }
}
