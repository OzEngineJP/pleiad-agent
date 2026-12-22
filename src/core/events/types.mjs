import { ulid } from "./ulid.mjs";

/**
 * @typedef {(
 *   | "session.created"
 *   | "session.resumed"
 *   | "user.prompt.submitted"
 *   | "prompt.queue.updated"
 *   | "assistant.message.started"
 *   | "assistant.message.delta"
 *   | "assistant.message.reset"
 *   | "assistant.reasoning.delta"
 *   | "assistant.message.completed"
 *   | "tool.call.scheduled"
 *   | "tool.call.started"
 *   | "tool.call.completed"
 *   | "approval.requested"
 *   | "approval.resolved"
 *   | "interaction.requested"
 *   | "interaction.resolved"
 *   | "activity.started"
 *   | "activity.tick"
 *   | "activity.stopped"
 *   | "compact.started"
 *   | "compact.applied"
 *   | "usage.recorded"
 *   | "attachment.produced"
 *   | "turn.completed"
 *   | "turn.failed"
 *   | "steer.dropped"
 * )} AgentEventType
 */


export const EVENT_TYPES = Object.freeze([
  "prompt.queue.updated",
  "session.created",
  "session.resumed",
  "user.prompt.submitted",
  "assistant.message.started",
  "assistant.message.delta",
  "assistant.message.reset",
  "assistant.reasoning.delta",
  "assistant.message.completed",
  "tool.call.scheduled",
  "tool.call.started",
  "tool.call.completed",
  "approval.requested",
  "approval.resolved",
  "interaction.requested",
  "interaction.resolved",
  "task.started",
  "task.completed",
  "flow.advanced",
  "activity.started",
  "activity.tick",
  "activity.stopped",
  "compact.started",
  "compact.applied",
  "usage.recorded",
  "attachment.produced",
  "turn.completed",
  "turn.failed",
  "steer.dropped",
  "todos.updated",
  "memory.loaded",
  "memory.written",
  "plan.queued",
  "plan.applied",
  "plan.discarded",
  "session.branched",
  "hook.executed"
]);

const EVENT_TYPE_SET = new Set(EVENT_TYPES);

export function isKnownEventType(type) {
  return typeof type === "string" && EVENT_TYPE_SET.has(type);
}

/**
 * Build an AgentEvent envelope, auto-filling `eventId` and `time` when absent.
 * For usage.recorded, optional source "compact" identifies a summary request.
 * Its round is the triggering model round or 0 for an explicit command.
 * Source "cache_refresh" is a request that only kept the prompt cache alive
 * while that round's tools ran.
 * Phase 8: switched from `crypto.randomUUID()` to ULID so multiple WebSocket
 * clients can sort and de-duplicate the event stream lexicographically.
 *
 * @param {AgentEventType} type
 * @param {Record<string, unknown>} [payload]
 * @returns {AgentEvent}
 */
export function createEvent(type, payload = {}) {
  if (!isKnownEventType(type)) {
    throw new Error(`createEvent: unknown event type "${String(type)}"`);
  }
  const envelope = {
    eventId: typeof payload.eventId === "string" ? payload.eventId : ulid(),
    time: typeof payload.time === "string" ? payload.time : new Date().toISOString()
  };
  return { ...payload, ...envelope, type };
}

/**
 * Shallow validator: confirms `value` looks like an AgentEvent envelope with
 * a known `type`. Does not enforce per-type payload shape.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAgentEvent(value) {
  if (!value || typeof value !== "object") return false;
  const candidate = /** @type {{ type?: unknown }} */ (value);
  return isKnownEventType(candidate.type);
}
