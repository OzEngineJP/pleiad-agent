import { randomUUID } from "node:crypto";
import { createEvent } from "../core/events/types.mjs";

export class InteractionCoordinator {
  constructor({ events } = {}) {
    if (!events || typeof events.emit !== "function") {
      throw new TypeError("InteractionCoordinator: events bus is required");
    }
    this.events = events;
  }

  /**
   * Record a structured-action request and return immediately (terminal
   * semantics — ADR 0037 D1). Resolves to `{ requestId, blocking: false }`;
   * the caller (session requester) decides whether the turn winds down
   * (deferred hand-off) or continues (fire-and-forget nudge).
   *
   * @param {{ kind: string, summary?: string, spec?: object, blocking?: boolean, sessionId?: string }} args
   * @returns {Promise<{ requestId: string, blocking: false }>}
   */
  async request({ kind, summary = "", spec, blocking, sessionId } = {}) {
    void blocking; // terminal model: nothing ever blocks in-process
    const requestId = randomUUID();
    this.events.emit(createEvent("interaction.requested", {
      sessionId,
      requestId,
      kind,
      summary,
      spec,
      blocking: false
    }));
    return { requestId, blocking: false };
  }

  /**
   * Broadcast a resolution for a previously requested interaction. Surfaces /
   * the host call this so every attached listener (other tabs, DB taps,
   * mirrors) observes `interaction.resolved` and clears its pending widget or
   * row. Always returns true — there is no in-memory pending entry to miss
   * (the durable row's own CAS is the authoritative double-resolve guard).
   *
   * @param {string} requestId
   * @param {object} response
   * @param {{ sessionId?: string }} [meta]
   */
  resolveInteraction(requestId, response, { sessionId } = {}) {
    if (typeof requestId !== "string" || requestId.length === 0) return false;
    this.events.emit(createEvent("interaction.resolved", { sessionId, requestId, response }));
    return true;
  }
}
